use crate::error::{VaultError, VaultResult};
use crate::models::KdfParams;
use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::Sha256;
use std::fs::OpenOptions;
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;
use zeroize::Zeroizing;

pub const MK_AAD: &[u8] = b"rust-vault:mk:v1";
pub const RECOVERY_MK_AAD: &[u8] = b"rust-vault:recovery-mk:v1";
pub const INDEX_MAGIC: &[u8; 8] = b"RVIDX001";
pub const INDEX_AAD: &[u8] = b"rust-vault:index:v1";

/// 32-character unambiguous alphabet (omits 0, 1, I, O to eliminate paper-transcription mistakes).
const RECOVERY_ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

pub fn encode_recovery_key(raw: &[u8; 32]) -> String {
    let mut chars = Vec::with_capacity(52);
    let mut bit_buf: u32 = 0;
    let mut bit_len: u32 = 0;
    for &b in raw {
        bit_buf = (bit_buf << 8) | (b as u32);
        bit_len += 8;
        while bit_len >= 5 {
            bit_len -= 5;
            let idx = ((bit_buf >> bit_len) & 0x1F) as usize;
            chars.push(RECOVERY_ALPHABET[idx] as char);
        }
    }
    if bit_len > 0 {
        let idx = ((bit_buf << (5 - bit_len)) & 0x1F) as usize;
        chars.push(RECOVERY_ALPHABET[idx] as char);
    }
    debug_assert_eq!(chars.len(), 52);

    let mut out = String::from("RVK1");
    for chunk in chars.chunks(4) {
        out.push('-');
        for &c in chunk {
            out.push(c);
        }
    }
    out
}

pub fn decode_recovery_key(input: &str) -> VaultResult<Zeroizing<[u8; 32]>> {
    let trimmed = input.trim();
    // Accept either raw JSON from a `.rvkey` keyfile OR the `RVK1-...` text string directly
    let key_str = if trimmed.starts_with('{') {
        let val: serde_json::Value = serde_json::from_str(trimmed)
            .map_err(|_| VaultError::InvalidInput("应急密钥文件 JSON 格式无效".to_string()))?;
        val.get("recovery_key")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                VaultError::InvalidInput("应急密钥文件缺少 recovery_key 字段".to_string())
            })?
            .to_string()
    } else {
        trimmed.to_string()
    };

    let upper = key_str.to_ascii_uppercase();
    let body = upper.strip_prefix("RVK1").unwrap_or(&upper);
    let cleaned: Vec<u8> = body
        .bytes()
        .filter(|b| !matches!(b, b'-' | b' ' | b'\t' | b'\r' | b'\n'))
        .collect();

    if cleaned.len() != 52 {
        return Err(VaultError::InvalidInput(
            "恢复密钥格式无效（应为 RVK1- 开头共 13 组 4 位字符，或有效 .rvkey 文件）".to_string(),
        ));
    }

    let mut raw = Zeroizing::new([0u8; 32]);
    let mut bit_buf: u32 = 0;
    let mut bit_len: u32 = 0;
    let mut out_idx = 0usize;

    for ch in cleaned {
        let val = RECOVERY_ALPHABET
            .iter()
            .position(|&c| c == ch)
            .ok_or_else(|| VaultError::InvalidInput("恢复密钥包含无效字符".to_string()))?
            as u32;
        bit_buf = (bit_buf << 5) | val;
        bit_len += 5;
        if bit_len >= 8 {
            bit_len -= 8;
            if out_idx < 32 {
                raw[out_idx] = ((bit_buf >> bit_len) & 0xFF) as u8;
                out_idx += 1;
            }
        }
    }
    if out_idx != 32 {
        return Err(VaultError::InvalidInput("恢复密钥解码长度异常".to_string()));
    }
    Ok(raw)
}

pub fn derive_recovery_wrap_key(
    raw_recovery: &[u8; 32],
    vault_id: &str,
) -> VaultResult<Zeroizing<[u8; 32]>> {
    let hk = Hkdf::<Sha256>::new(Some(vault_id.as_bytes()), raw_recovery);
    let mut out = Zeroizing::new([0u8; 32]);
    hk.expand(b"rust-vault:recovery-wrap:v1", &mut *out)
        .map_err(|e| VaultError::Crypto(format!("恢复密钥派生失败: {e}")))?;
    Ok(out)
}

pub fn wrap_master_key_with_recovery(
    raw_recovery: &[u8; 32],
    vault_id: &str,
    master_key: &[u8; 32],
) -> VaultResult<([u8; 24], Vec<u8>)> {
    let wrap_key = derive_recovery_wrap_key(raw_recovery, vault_id)?;
    let nonce = random_bytes::<24>();
    let ct = encrypt_aead(&wrap_key, &nonce, master_key, RECOVERY_MK_AAD)?;
    Ok((nonce, ct))
}

pub fn unwrap_master_key_with_recovery(
    raw_recovery: &[u8; 32],
    vault_id: &str,
    nonce: &[u8; 24],
    ciphertext: &[u8],
) -> VaultResult<Zeroizing<[u8; 32]>> {
    let wrap_key = derive_recovery_wrap_key(raw_recovery, vault_id)?;
    let pt = decrypt_aead(&wrap_key, nonce, ciphertext, RECOVERY_MK_AAD)
        .map_err(|_| VaultError::InvalidPassword)?;
    if pt.len() != 32 {
        return Err(VaultError::Crypto("主密钥长度异常".to_string()));
    }
    let mut mk = Zeroizing::new([0u8; 32]);
    mk.copy_from_slice(&pt);
    Ok(mk)
}

pub struct MasterKeys {
    pub master_key: Zeroizing<[u8; 32]>,
    pub index_key: Zeroizing<[u8; 32]>,
    pub file_wrap_key: Zeroizing<[u8; 32]>,
}

impl MasterKeys {
    pub fn from_master_key(master_key: Zeroizing<[u8; 32]>) -> VaultResult<Self> {
        let hk = Hkdf::<Sha256>::new(None, &*master_key);

        let mut index_key = Zeroizing::new([0u8; 32]);
        hk.expand(b"rust-vault:index:v1", &mut *index_key)
            .map_err(|e| VaultError::Crypto(format!("HKDF index_key 派生失败: {e}")))?;

        let mut file_wrap_key = Zeroizing::new([0u8; 32]);
        hk.expand(b"rust-vault:file-wrap:v1", &mut *file_wrap_key)
            .map_err(|e| VaultError::Crypto(format!("HKDF file_wrap_key 派生失败: {e}")))?;

        Ok(Self {
            master_key,
            index_key,
            file_wrap_key,
        })
    }
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    OsRng.fill_bytes(&mut buf);
    buf
}

pub fn random_token_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn derive_kek(
    password: &str,
    salt: &[u8],
    kdf: &KdfParams,
) -> VaultResult<Zeroizing<[u8; 32]>> {
    if kdf.algorithm != "argon2id" {
        return Err(VaultError::Crypto(format!(
            "不支持的 KDF 算法: {}",
            kdf.algorithm
        )));
    }
    let params = Params::new(kdf.m_cost_kib, kdf.t_cost, kdf.p_cost, Some(32))
        .map_err(|e| VaultError::Crypto(format!("无效的 Argon2 参数: {e}")))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(password.as_bytes(), salt, &mut *out)
        .map_err(|e| VaultError::Crypto(format!("Argon2id 密钥派生失败: {e}")))?;
    Ok(out)
}

pub fn encrypt_aead(
    key: &[u8; 32],
    nonce: &[u8; 24],
    plaintext: &[u8],
    aad: &[u8],
) -> VaultResult<Vec<u8>> {
    let cipher = XChaCha20Poly1305::new(key.into());
    cipher
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|e| VaultError::Crypto(format!("AEAD 加密失败: {e}")))
}

pub fn decrypt_aead(
    key: &[u8; 32],
    nonce: &[u8; 24],
    ciphertext: &[u8],
    aad: &[u8],
) -> VaultResult<Vec<u8>> {
    let cipher = XChaCha20Poly1305::new(key.into());
    cipher
        .decrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| VaultError::Crypto("AEAD 解密或认证校验失败".to_string()))
}

pub fn wrap_master_key(kek: &[u8; 32], master_key: &[u8; 32]) -> VaultResult<([u8; 24], Vec<u8>)> {
    let nonce = random_bytes::<24>();
    let ct = encrypt_aead(kek, &nonce, master_key, MK_AAD)?;
    Ok((nonce, ct))
}

pub fn unwrap_master_key(
    kek: &[u8; 32],
    nonce: &[u8; 24],
    ciphertext: &[u8],
) -> VaultResult<Zeroizing<[u8; 32]>> {
    let pt =
        decrypt_aead(kek, nonce, ciphertext, MK_AAD).map_err(|_| VaultError::InvalidPassword)?;
    if pt.len() != 32 {
        return Err(VaultError::Crypto("主密钥长度异常".to_string()));
    }
    let mut mk = Zeroizing::new([0u8; 32]);
    mk.copy_from_slice(&pt);
    Ok(mk)
}

pub fn encrypt_index_bytes(index_key: &[u8; 32], plaintext: &[u8]) -> VaultResult<Vec<u8>> {
    let nonce = random_bytes::<24>();
    let ct = encrypt_aead(index_key, &nonce, plaintext, INDEX_AAD)?;
    let mut out = Vec::with_capacity(INDEX_MAGIC.len() + 24 + ct.len());
    out.extend_from_slice(INDEX_MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

pub fn decrypt_index_bytes(index_key: &[u8; 32], data: &[u8]) -> VaultResult<Vec<u8>> {
    if data.len() < INDEX_MAGIC.len() + 24 + 16 {
        return Err(VaultError::Crypto("索引文件过短或已损坏".to_string()));
    }
    if &data[..8] != INDEX_MAGIC {
        return Err(VaultError::Crypto("索引文件魔数不匹配".to_string()));
    }
    let mut nonce = [0u8; 24];
    nonce.copy_from_slice(&data[8..32]);
    decrypt_aead(index_key, &nonce, &data[32..], INDEX_AAD)
}

/// Best-effort secure file deletion: overwrites file bytes with random data before unlinking.
/// Note: On SSDs with wear leveling, overwrite is best-effort rather than hardware-guaranteed.
pub fn secure_delete_file(path: &Path) -> VaultResult<()> {
    if !path.exists() {
        return Ok(());
    }
    let meta = std::fs::metadata(path)?;
    let len = meta.len();
    if len > 0 {
        if let Ok(mut file) = OpenOptions::new().write(true).open(path) {
            let _ = file.seek(SeekFrom::Start(0));
            let mut remaining = len;
            let mut buf = vec![0u8; 64 * 1024];
            while remaining > 0 {
                let n = remaining.min(buf.len() as u64) as usize;
                OsRng.fill_bytes(&mut buf[..n]);
                if file.write_all(&buf[..n]).is_err() {
                    break;
                }
                remaining -= n as u64;
            }
            let _ = file.sync_all();
        }
    }
    std::fs::remove_file(path)?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifiedShredOutcome {
    Deleted,
    SkippedChanged,
    SkippedLinked,
    Failed(String),
}

/// Device and file ID of the actual read handle. A file replaced with an
/// identical copy between import and cleanup is still a different original.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SourceIdentity {
    volume: u64,
    id: u64,
    linked: bool,
}

pub(crate) fn source_identity(file: &std::fs::File) -> std::io::Result<SourceIdentity> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the handle is borrowed from a live File and info is a valid writable buffer.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(SourceIdentity {
            volume: u64::from(info.dwVolumeSerialNumber),
            id: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            linked: info.nNumberOfLinks != 1
                || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0,
        })
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = file.metadata()?;
        Ok(SourceIdentity {
            volume: meta.dev(),
            id: meta.ino(),
            linked: meta.nlink() != 1,
        })
    }
    #[cfg(not(any(windows, unix)))]
    {
        Err(std::io::ErrorKind::Unsupported.into())
    }
}

pub fn verified_secure_delete_file(
    path: &Path,
    expected_len: u64,
    expected_sha256: &[u8; 32],
) -> VerifiedShredOutcome {
    verified_delete_original(path, expected_len, expected_sha256, None, || Ok(()))
}

// Keep both handles live until deletion. The caller can protect and verify the
// committed copy after checking the source, before any destructive operation.
pub(crate) fn verified_delete_original<G>(
    path: &Path,
    expected_len: u64,
    expected_sha256: &[u8; 32],
    expected_identity: Option<SourceIdentity>,
    protect_copy: impl FnOnce() -> Result<G, String>,
) -> VerifiedShredOutcome {
    use sha2::{Digest, Sha256};
    use std::io::Read;

    #[cfg(windows)]
    let open_res = {
        use std::os::windows::fs::OpenOptionsExt;
        // GENERIC_READ (0x80000000) | GENERIC_WRITE (0x40000000) | DELETE (0x00010000)
        // share_mode(0) = exclusive lock so no concurrent writer/renamer can swap content between verify and unlink.
        OpenOptions::new()
            .read(true)
            .write(true)
            .access_mode(0x8000_0000 | 0x4000_0000 | 0x0001_0000)
            .custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(0)
            .open(path)
    };

    #[cfg(not(windows))]
    let open_res = OpenOptions::new().read(true).write(true).open(path);

    let mut file = match open_res {
        Ok(f) => f,
        Err(e) => {
            return VerifiedShredOutcome::Failed(format!(
                "无法独占打开原文件（可能只读或被占用）: {e}"
            ));
        }
    };

    let identity = match source_identity(&file) {
        Ok(identity) => identity,
        Err(e) => return VerifiedShredOutcome::Failed(format!("无法核实原文件身份，已保留: {e}")),
    };
    if identity.linked
        || expected_identity.is_some_and(|original| original.linked)
        || std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_symlink())
    {
        return VerifiedShredOutcome::SkippedLinked;
    }
    if expected_identity.is_some_and(|original| original != identity) {
        return VerifiedShredOutcome::SkippedChanged;
    }

    let actual_len = match file.metadata() {
        Ok(m) => m.len(),
        Err(e) => return VerifiedShredOutcome::Failed(format!("读取原文件信息失败: {e}")),
    };
    if actual_len != expected_len {
        return VerifiedShredOutcome::SkippedChanged;
    }

    // Re-hash the exact open handle bytes to detect in-place edits, same-size overwrites, or temp-file swaps
    if let Err(e) = file.seek(SeekFrom::Start(0)) {
        return VerifiedShredOutcome::Failed(format!("定位原文件失败: {e}"));
    }
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total_read = 0u64;
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                hasher.update(&buf[..n]);
                total_read += n as u64;
            }
            Err(e) => return VerifiedShredOutcome::Failed(format!("校验原文件内容失败: {e}")),
        }
    }
    if total_read != expected_len {
        return VerifiedShredOutcome::SkippedChanged;
    }
    let actual_sha: [u8; 32] = hasher.finalize().into();
    if actual_sha != *expected_sha256 {
        return VerifiedShredOutcome::SkippedChanged;
    }

    let _copy_guard = match protect_copy() {
        Ok(guard) => guard,
        Err(message) => return VerifiedShredOutcome::Failed(message),
    };

    // Do not report a successful shred if an overwrite failed.
    if expected_len > 0 {
        if let Err(e) = file.seek(SeekFrom::Start(0)) {
            return VerifiedShredOutcome::Failed(format!("无法定位原文件: {e}"));
        }
        let mut remaining = expected_len;
        while remaining > 0 {
            let n = remaining.min(buf.len() as u64) as usize;
            OsRng.fill_bytes(&mut buf[..n]);
            if let Err(e) = file.write_all(&buf[..n]) {
                return VerifiedShredOutcome::Failed(format!("原件覆写未完成: {e}"));
            }
            remaining -= n as u64;
        }
        if let Err(e) = file.sync_all() {
            return VerifiedShredOutcome::Failed(format!("原件覆写未能同步: {e}"));
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
        };
        let info = FILE_DISPOSITION_INFO { DeleteFile: true };
        // SAFETY: both the handle and the correctly sized disposition request
        // stay alive for the call. Do not retry by path after closing this handle.
        let ok = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                (&info as *const FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of_val(&info) as u32,
            )
        };
        if ok != 0 {
            VerifiedShredOutcome::Deleted
        } else {
            VerifiedShredOutcome::Failed(format!(
                "删除原文件失败: {}",
                std::io::Error::last_os_error()
            ))
        }
    }

    #[cfg(not(windows))]
    {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if !std::fs::symlink_metadata(path)
                .is_ok_and(|m| m.is_file() && m.dev() == identity.volume && m.ino() == identity.id)
            {
                return VerifiedShredOutcome::SkippedChanged;
            }
        }
        match std::fs::remove_file(path) {
            Ok(()) => VerifiedShredOutcome::Deleted,
            Err(e) => VerifiedShredOutcome::Failed(format!("删除原文件失败: {e}")),
        }
    }
}

/// Checks whether a file on disk can currently be exclusively opened for deletion
/// (used before committing a purge so locked blobs fail fast without leaving ghost entries).
pub fn check_file_removable(path: &Path) -> std::io::Result<()> {
    if !path.exists() {
        return Ok(());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // DELETE (0x00010000) with share_mode(0) detects any open handle that prevents deletion on Windows
        let _f = OpenOptions::new()
            .access_mode(0x0001_0000)
            .share_mode(0)
            .open(path)?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = std::fs::metadata(path)?;
        Ok(())
    }
}

/// Cross-process / cross-instance exclusive file lock for `<vault_dir>/.vault.lock`.
pub struct VaultDirLock {
    #[allow(dead_code)]
    file: std::fs::File,
}

impl VaultDirLock {
    pub fn acquire(vault_dir: &Path) -> VaultResult<Self> {
        std::fs::create_dir_all(vault_dir)?;
        let lock_path = vault_dir.join(".vault.lock");
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)?;

        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::os::windows::io::AsRawHandle;

            #[repr(C)]
            struct Overlapped {
                internal: usize,
                internal_high: usize,
                offset: u32,
                offset_high: u32,
                h_event: *mut c_void,
            }

            #[link(name = "kernel32")]
            extern "system" {
                fn LockFileEx(
                    hFile: *mut c_void,
                    dwFlags: u32,
                    dwReserved: u32,
                    nNumberOfBytesToLockLow: u32,
                    nNumberOfBytesToLockHigh: u32,
                    lpOverlapped: *mut Overlapped,
                ) -> i32;
            }

            const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x0000_0002;
            const LOCKFILE_FAIL_IMMEDIATELY: u32 = 0x0000_0001;

            let mut locked = false;
            for attempt in 0..100 {
                let mut ov = Overlapped {
                    internal: 0,
                    internal_high: 0,
                    offset: 0,
                    offset_high: 0,
                    h_event: std::ptr::null_mut(),
                };
                let ok = unsafe {
                    LockFileEx(
                        file.as_raw_handle(),
                        LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                        0,
                        1,
                        0,
                        &mut ov,
                    )
                };
                if ok != 0 {
                    locked = true;
                    break;
                }
                if attempt < 99 {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
            if !locked {
                return Err(VaultError::Conflict(
                    "保险箱正被另一个进程独占写入，请稍后重试".to_string(),
                ));
            }
        }

        Ok(Self { file })
    }
}

#[cfg(windows)]
impl Drop for VaultDirLock {
    fn drop(&mut self) {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;

        #[repr(C)]
        struct Overlapped {
            internal: usize,
            internal_high: usize,
            offset: u32,
            offset_high: u32,
            h_event: *mut c_void,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn UnlockFileEx(
                hFile: *mut c_void,
                dwReserved: u32,
                nNumberOfBytesToUnlockLow: u32,
                nNumberOfBytesToUnlockHigh: u32,
                lpOverlapped: *mut Overlapped,
            ) -> i32;
        }

        let mut ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: std::ptr::null_mut(),
        };
        unsafe {
            UnlockFileEx(self.file.as_raw_handle(), 0, 1, 0, &mut ov);
        }
    }
}
