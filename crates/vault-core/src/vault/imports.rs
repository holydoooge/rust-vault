use super::{ShredItem, VaultError, VaultManager, VaultResult, VaultState};
use crate::blob::{final_blob_path, open_blob_header, BlobRangeReader};
use crate::crypto::{verified_delete_original, VerifiedShredOutcome};
use crate::import_rules::{ImportFilter, ImportSettings, ImportSkip, SkipReason};
use crate::models::ShredReport;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

impl VaultManager {
    pub fn import_settings(&self) -> VaultResult<ImportSettings> {
        let state = self.read_state()?;
        let VaultState::Unlocked { unlocked, .. } = &*state else {
            return Err(VaultError::Locked);
        };
        Ok(unlocked.index.import_settings.clone())
    }

    pub async fn update_import_settings(
        &self,
        settings: ImportSettings,
    ) -> VaultResult<ImportSettings> {
        let settings = settings.normalized()?;
        let _guard = self.shared.io_mutex.lock().await;
        let mut state = self.write_state()?;
        let VaultState::Unlocked { unlocked, .. } = &mut *state else {
            return Err(VaultError::Locked);
        };
        if unlocked.index.import_settings != settings {
            let mut next = unlocked.index.clone();
            next.import_settings = settings.clone();
            self.commit_index_change(unlocked, next)?;
        }
        self.touch_activity();
        Ok(settings)
    }
}

pub(super) fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

pub(super) fn label(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

pub(super) fn selected_skip(
    path: &Path,
    meta: &fs::Metadata,
    filter: &ImportFilter,
) -> Option<ImportSkip> {
    let is_folder = meta.is_dir();
    let reason = if is_link(meta) {
        SkipReason::Link
    } else if !is_folder && !meta.is_file() {
        SkipReason::Unsupported
    } else if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        filter.reason(name, is_folder)?
    } else {
        SkipReason::InvalidName
    };
    Some(ImportSkip {
        path: label(path),
        is_folder,
        reason,
    })
}

#[derive(Default)]
pub(super) struct DirectoryScan {
    pub subdirs: Vec<Vec<String>>,
    pub files: Vec<(Vec<String>, PathBuf)>,
    pub skipped: Vec<ImportSkip>,
}

// List the source tree once. A filtered directory counts as one skip and is
// never opened. Track explicit names for failures instead of dropping read errors.
pub(super) fn scan(root: &Path, filter: &ImportFilter) -> VaultResult<DirectoryScan> {
    let mut scan = DirectoryScan::default();
    let mut pending = vec![(root.to_path_buf(), Vec::<String>::new())];
    let root_label = label(root);
    while let Some((dir, segments)) = pending.pop() {
        let relative = |child: &str| {
            std::iter::once(root_label.as_str())
                .chain(segments.iter().map(String::as_str))
                .chain(std::iter::once(child))
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("/")
        };
        let mut entries = Vec::new();
        let mut incomplete = false;
        let reader = match fs::read_dir(&dir) {
            Ok(reader) => reader,
            Err(e) if segments.is_empty() => return Err(e.into()),
            Err(_) => {
                scan.skipped.push(ImportSkip {
                    path: relative(""),
                    is_folder: true,
                    reason: SkipReason::Unreadable,
                });
                continue;
            }
        };
        for entry in reader {
            match entry {
                Ok(entry) => entries.push(entry),
                Err(_) => incomplete = true,
            }
        }
        if incomplete {
            scan.skipped.push(ImportSkip {
                path: relative(""),
                is_folder: true,
                reason: SkipReason::IncompleteFolder,
            });
        }
        if !segments.is_empty() {
            scan.subdirs.push(segments.clone());
        }
        entries.sort_by_key(|e| e.file_name());
        let mut children = Vec::new();
        for entry in entries {
            let path = entry.path();
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                Err(_) => {
                    scan.skipped.push(ImportSkip {
                        path: relative(&label(&path)),
                        is_folder: false,
                        reason: SkipReason::Unreadable,
                    });
                    continue;
                }
            };
            if let Some(mut item) = selected_skip(&path, &meta, filter) {
                item.path = relative(&item.path);
                scan.skipped.push(item);
                continue;
            }
            if meta.is_dir() {
                let mut nested = segments.clone();
                nested.push(label(&path));
                children.push((path, nested));
            } else {
                scan.files.push((segments.clone(), path));
            }
        }
        pending.extend(children.into_iter().rev());
    }
    Ok(scan)
}

/// Only directories successfully created in the vault are eligible. Never
/// enumerate the source again, remove files here, or descend into new folders.
pub(super) async fn remove_imported_empty_dirs(dirs: Vec<PathBuf>) {
    if dirs.is_empty() {
        return;
    }
    let _ = tokio::task::spawn_blocking(move || {
        for dir in dirs.into_iter().rev() {
            if fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir() && !is_link(&meta)) {
                // This fails harmlessly when a skipped or newly arrived file remains.
                let _ = fs::remove_dir(&dir);
            }
        }
    })
    .await;
}

impl ShredItem {
    /// Read the committed copy back in bounded chunks. A byte count alone
    /// cannot catch a damaged block or a different file of the same length.
    fn protect_copy(
        &self,
        blobs_dir: &Path,
        key: &[u8; 32],
        active: &impl Fn() -> bool,
    ) -> VaultResult<fs::File> {
        let path = final_blob_path(blobs_dir, &self.blob_id);
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            };
            // Prevent writes, renames and removal through the end of source cleanup.
            options
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        }
        let guard = options.open(&path)?;
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_file() || is_link(&meta) || !active() {
            return Err(VaultError::Conflict("入库副本不可用".into()));
        }
        let header = open_blob_header(&path, key)?;
        if header.plaintext_len != self.len
            || uuid::Uuid::from_bytes(header.file_id).to_string() != self.blob_id
        {
            return Err(VaultError::Conflict("入库副本不匹配".into()));
        }
        let mut reader = BlobRangeReader::open(path, header, 0, self.len.saturating_sub(1))?;
        let mut hash = Sha256::new();
        while let Some(bytes) = reader.next_bytes()? {
            if !active() {
                return Err(VaultError::Locked);
            }
            hash.update(bytes);
        }
        if <[u8; 32]>::from(hash.finalize()) != self.digest {
            return Err(VaultError::Conflict("入库副本校验失败".into()));
        }
        Ok(guard)
    }
}

impl VaultManager {
    pub(super) async fn execute_verified_shred_phase(
        &self,
        items: Vec<ShredItem>,
        captured_epoch: u64,
        captured_dir: &Path,
        backup_had_warning: bool,
    ) -> ShredReport {
        if items.is_empty() {
            return ShredReport {
                requested: true,
                ..Default::default()
            };
        }
        let active = self.session_guard();
        if !active()
            || self.current_session_epoch() != captured_epoch
            || self.vault_dir() != captured_dir
        {
            return ShredReport {
                requested: true,
                paused_reason: Some(
                    "保险箱已切换或锁定，已暂停清理源文件并保留全部原件".to_string(),
                ),
                ..Default::default()
            };
        }
        if backup_had_warning || self.shared.backup_warning.read().unwrap().is_some() {
            return ShredReport {
                requested: true,
                paused_reason: Some(
                    "元数据冗余备份写入异常，为保障安全已自动暂停删除原文件，全部原件已保留"
                        .to_string(),
                ),
                ..Default::default()
            };
        }

        let dir = captured_dir.to_path_buf();
        let blobs_dir = dir.join("blobs");
        let shared = Arc::clone(&self.shared);
        tokio::task::spawn_blocking(move || {
            let mut report = ShredReport {
                requested: true,
                ..Default::default()
            };
            let mut revision = None;
            let mut checked_header = None;
            let mut committed = HashSet::new();
            for item in items {
                // Index writes may have happened since an earlier batch checkpoint.
                // Do not keep the vault lock while hashing or overwriting large files.
                let key = {
                    let state = shared.state.read().unwrap();
                    let VaultState::Unlocked { unlocked, meta } = &*state else {
                        report.paused_reason = Some("保险箱已锁定，剩余原件已保留".into());
                        break;
                    };
                    if !active() || shared.backup_warning.read().unwrap().is_some() {
                        report.paused_reason = Some("会话已变更或备份异常，剩余原件已保留".into());
                        break;
                    }
                    if revision != Some(unlocked.index.revision) || checked_header.as_ref() != Some(meta) {
                        if Self::verify_cleanup_snapshot(&dir, meta, unlocked.disk_index_sha256).is_err() {
                            report.paused_reason = Some(
                                "无法核实保险箱头、索引或最新备份，已暂停清理并保留剩余原件。请先检查保险箱健康状态。".into(),
                            );
                            break;
                        }
                        checked_header = Some(meta.clone());
                        revision = Some(unlocked.index.revision);
                        committed.clear();
                        committed.extend(
                            unlocked
                                .index
                                .files
                                .iter()
                                .filter(|entry| entry.deleted_at.is_none())
                                .map(|entry| entry.blob_id.clone()),
                        );
                    }
                    unlocked.keys.file_wrap_key.clone()
                };
                let path = &item.source;
                let Some(identity) = item.identity else {
                    report
                        .failed_paths
                        .push(format!("{}（无法核实原文件身份）", path.display()));
                    continue;
                };
                let protect_copy = || {
                    if !committed.contains(&item.blob_id) {
                        return Err("入库记录已变更，原件已保留".into());
                    }
                    let guard = item
                        .protect_copy(&blobs_dir, &key, &active)
                        .map_err(|_| "无法确认入库副本，原件已保留".to_string())?;
                    // The vault may have changed while reading either large file.
                    let state = shared.state.read().unwrap();
                    if let VaultState::Unlocked { unlocked, meta } = &*state {
                        if revision == Some(unlocked.index.revision)
                            && checked_header.as_ref() == Some(meta)
                            && active()
                            && shared.backup_warning.read().unwrap().is_none()
                        {
                            return Ok(guard);
                        }
                    }
                    Err("保险箱状态已变化，原件已保留".into())
                };
                match verified_delete_original(
                    path,
                    item.len,
                    &item.digest,
                    Some(identity),
                    protect_copy,
                ) {
                    VerifiedShredOutcome::SkippedLinked => {
                        report
                            .skipped_linked
                            .push(path.to_string_lossy().into_owned());
                    }
                    VerifiedShredOutcome::Deleted => report.deleted_count += 1,
                    VerifiedShredOutcome::SkippedChanged => {
                        report
                            .skipped_changed
                            .push(path.to_string_lossy().to_string());
                    }
                    VerifiedShredOutcome::Failed(reason) => {
                        report.failed_paths.push(format!(
                            "{}（{}）",
                            path.to_string_lossy(),
                            reason
                        ));
                    }
                }
            }
            report
        })
        .await
        .unwrap_or_else(|e| ShredReport {
            requested: true,
            paused_reason: Some(format!("原件清理任务异常：{e}")),
            ..Default::default()
        })
    }
}
