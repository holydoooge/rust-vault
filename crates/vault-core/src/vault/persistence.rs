//! Disk snapshots and conflict checks for the installed and portable apps.
//! Compare after acquiring the directory lock, not when opening the dialog.
use super::{
    atomic_write_bytes, VaultConfig, VaultDirLock, VaultError, VaultManager, VaultMeta, VaultResult,
};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

/// All generations are siblings and the writer holds the directory lock.
/// Stage the complete new backup before moving any older copies. Renaming
/// avoids copying and syncing two whole indexes on every small edit.
fn publish_backup(paths: &[PathBuf], bytes: &[u8]) -> io::Result<()> {
    let latest = &paths[0];
    let parent = latest.parent().unwrap();
    fs::create_dir_all(parent)?;
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    staged.write_all(bytes)?;
    staged.as_file().sync_all()?;

    // A blocked older slot is a warning, but should never prevent a new
    // .bak1 from being published. Cleanup still pauses on any warning.
    let rotation = rotate_older_versions(paths);
    staged.persist(latest).map_err(|e| e.error)?;
    rotation.map_err(|e| io::Error::new(e.kind(), format!("历史备份轮换失败: {e}")))
}

fn rotate_older_versions(paths: &[PathBuf]) -> io::Result<()> {
    // If an intermediate generation is missing, older copies stay in
    // place. In particular a missing .bak1 must not evict a usable .bak3.
    let mut moves = 0;
    for path in paths.iter().take(paths.len() - 1) {
        match fs::symlink_metadata(path) {
            Ok(m) if m.is_file() => moves += 1,
            Ok(_) => return Err(io::Error::other("备份路径不是常规文件")),
            Err(e) if e.kind() == io::ErrorKind::NotFound => break,
            Err(e) => return Err(e),
        }
    }
    for i in (0..moves).rev() {
        fs::rename(&paths[i], &paths[i + 1])?;
    }
    Ok(())
}

fn read_header(path: &Path) -> io::Result<Option<VaultMeta>> {
    let bytes = match fs::read(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    Ok(serde_json::from_slice::<VaultMeta>(&bytes)
        .ok()
        .filter(|m| !m.vault_id.is_empty() && !m.mk_ciphertext_b64.is_empty()))
}

impl VaultManager {
    pub(super) fn meta_path(dir: &Path) -> PathBuf {
        dir.join("vault.meta.json")
    }

    pub(super) fn index_path(dir: &Path) -> PathBuf {
        dir.join("index.enc")
    }

    pub(super) fn backups_dir(dir: &Path) -> PathBuf {
        dir.join(".meta_backups")
    }

    pub(super) fn meta_backup_paths(dir: &Path) -> [PathBuf; 2] {
        let b = Self::backups_dir(dir);
        [
            b.join("vault.meta.bak1.json"),
            b.join("vault.meta.bak2.json"),
        ]
    }

    pub(super) fn index_backup_paths(dir: &Path) -> [PathBuf; 3] {
        let b = Self::backups_dir(dir);
        [
            b.join("index.enc.bak1"),
            b.join("index.enc.bak2"),
            b.join("index.enc.bak3"),
        ]
    }

    pub(super) fn config_path(dir: &Path) -> PathBuf {
        dir.join("vault.config.json")
    }

    /// Persists `vault.meta.json` atomically FIRST, then rotates & updates `.meta_backups/`.
    /// Returns `Ok(Some(warning))` if primary write succeeded but backup write failed (degraded mode).
    pub(super) fn persist_meta_with_backups(
        dir: &Path,
        meta: &VaultMeta,
    ) -> VaultResult<Option<String>> {
        let json =
            serde_json::to_string_pretty(meta).map_err(|e| VaultError::Internal(e.to_string()))?;
        let bytes = json.as_bytes();

        // Always persist primary file first so a failed primary write never pollutes backups!
        atomic_write_bytes(&Self::meta_path(dir), bytes)?;

        let backups = Self::meta_backup_paths(dir);
        // Never rotate a damaged or unchanged header over the last known-good copy.
        let rotate = Self::try_load_meta_file(&backups[0]).is_some_and(|old| old != *meta);
        let paths = if rotate { &backups[..] } else { &backups[..1] };
        Ok(publish_backup(paths, bytes)
            .err()
            .map(|e| format!("vault.meta.json 备份异常: {e}")))
    }

    /// Persists `index.enc` atomically FIRST, then rotates & updates `.meta_backups/index.enc.bak1..3`.
    /// Returns `Ok(Some(warning))` if primary write succeeded but rotation or backup publication failed.
    pub(super) fn persist_index_bytes_with_backups(
        dir: &Path,
        enc_bytes: &[u8],
    ) -> VaultResult<Option<String>> {
        // Primary index write FIRST so failed writes never taint existing healthy backups!
        atomic_write_bytes(&Self::index_path(dir), enc_bytes)?;

        Ok(publish_backup(&Self::index_backup_paths(dir), enc_bytes)
            .err()
            .map(|e| format!("index.enc 备份异常: {e}")))
    }

    pub(super) fn has_existing_encrypted_data(dir: &Path) -> bool {
        if Self::index_path(dir).exists() {
            return true;
        }
        for p in Self::index_backup_paths(dir) {
            if p.exists() {
                return true;
            }
        }
        let blobs = dir.join("blobs");
        if let Ok(entries) = std::fs::read_dir(&blobs) {
            for e in entries.flatten() {
                if e.path().extension().and_then(|s| s.to_str()) == Some("vblob") {
                    return true;
                }
            }
        }
        false
    }

    pub(super) fn try_load_meta_file(path: &Path) -> Option<VaultMeta> {
        read_header(path).ok().flatten()
    }

    pub(super) fn load_config(dir: &Path) -> VaultResult<(VaultConfig, Option<String>)> {
        let bytes = match fs::read(Self::config_path(dir)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Ok((VaultConfig::default(), None))
            }
            other => other?,
        };
        match serde_json::from_slice(&bytes) {
            Ok(cfg) => Ok((cfg, None)),
            Err(_) => {
                let config = VaultConfig {
                    lan_read_only: true,
                    allow_lan_unlock: false,
                    ..VaultConfig::default()
                };
                let notice = "vault.config.json 格式异常，内网已限制为只读并关闭锁定时登录。请核对设置后重新保存。";
                Ok((config, Some(notice.into())))
            }
        }
    }

    /// Before source cleanup, verify the actual files, including a backup that
    /// might have disappeared since the last successful write. Stream both
    /// indexes once per snapshot rather than once per imported file.
    pub(super) fn verify_cleanup_snapshot(
        dir: &Path,
        meta: &VaultMeta,
        index_sha: [u8; 32],
    ) -> VaultResult<()> {
        use sha2::{Digest, Sha256};

        let _lock = VaultDirLock::acquire(dir)?;
        for path in [
            Self::meta_path(dir),
            Self::meta_backup_paths(dir)[0].clone(),
        ] {
            if read_header(&path)?.as_ref() != Some(meta) {
                return Err(VaultError::Conflict("保险箱头或最新备份无法核实".into()));
            }
        }
        for path in [
            Self::index_path(dir),
            Self::index_backup_paths(dir)[0].clone(),
        ] {
            let mut file = fs::File::open(path)?;
            let mut digest = Sha256::new();
            io::copy(&mut file, &mut digest)?;
            if <[u8; 32]>::from(digest.finalize()) != index_sha {
                return Err(VaultError::Conflict("索引或最新备份无法核实".into()));
            }
        }
        Ok(())
    }

    /// Only the caller holding the directory lock may decide this is a new store.
    pub(super) fn require_uninitialized(dir: &Path) -> VaultResult<()> {
        for path in [Self::meta_path(dir), Self::index_path(dir)]
            .into_iter()
            .chain(Self::meta_backup_paths(dir))
            .chain(Self::index_backup_paths(dir))
        {
            if path.try_exists()? {
                return Err(VaultError::AlreadyInitialized);
            }
        }
        for entry in fs::read_dir(dir.join("blobs"))? {
            if entry?.path().extension().is_some_and(|e| e == "vblob") {
                return Err(VaultError::AlreadyInitialized);
            }
        }
        Ok(())
    }

    pub(super) fn write_initial_store(
        dir: &Path,
        meta: &VaultMeta,
        enc_index: &[u8],
    ) -> VaultResult<Option<String>> {
        // The directory lock is held and we verified no prior index exists.
        // Roll back only our own new empty index if publishing the header fails.
        let idx_warning = Self::persist_index_bytes_with_backups(dir, enc_index)?;
        match Self::persist_meta_with_backups(dir, meta) {
            Ok(warning) => Ok(warning.or(idx_warning)),
            Err(e) => {
                for path in [
                    Self::index_path(dir),
                    Self::index_backup_paths(dir)[0].clone(),
                ] {
                    if fs::read(&path).is_ok_and(|bytes| bytes == enc_index) {
                        fs::remove_file(&path)?;
                    }
                }
                Err(e)
            }
        }
    }

    /// Also used when only a locally restored header is available. Unexpected
    /// I/O errors are propagated instead of treating a busy file as missing.
    pub(super) fn require_current_header(
        dir: &Path,
        expected: Option<&VaultMeta>,
    ) -> VaultResult<()> {
        let mut current = read_header(&Self::meta_path(dir))?;
        if current.is_none() {
            for path in Self::meta_backup_paths(dir) {
                current = read_header(&path)?;
                if current.is_some() {
                    break;
                }
            }
        }
        if current.as_ref() != expected {
            return Err(VaultError::Conflict(
                "保险箱头已变更，请重新打开保险箱后再试".into(),
            ));
        }
        Ok(())
    }

    pub(super) fn update_header(
        dir: &Path,
        previous: &VaultMeta,
        updated: &VaultMeta,
    ) -> VaultResult<Option<String>> {
        let _lock = VaultDirLock::acquire(dir)?;
        Self::require_current_header(dir, Some(previous))?;
        Self::persist_meta_with_backups(dir, updated)
    }
}
