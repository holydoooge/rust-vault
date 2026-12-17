mod duplicates;
mod space;
use crate::blob::{
    cleanup_staged_blob, decrypt_all_to_vec, decrypt_to_path_atomic,
    encrypt_stream_to_staging_blob, final_blob_path, open_blob_header, promote_staged_blob,
    staging_blob_path, verify_blob_full_aead_with_progress, BlobHeader, BlobRangeReader,
};
use crate::crypto::{
    check_file_removable, decode_recovery_key, decrypt_index_bytes, derive_kek,
    encode_recovery_key, encrypt_index_bytes, random_bytes, random_token_hex, unwrap_master_key,
    unwrap_master_key_with_recovery, verified_secure_delete_file, wrap_master_key,
    wrap_master_key_with_recovery, MasterKeys, VaultDirLock, VerifiedShredOutcome,
};
use crate::error::{VaultError, VaultResult};
use crate::listing::{self, RevisionMetaSnapshot};
use crate::media_engine::{
    default_media_engine, looks_like_synced_lrc, sniff_image_mime, MediaEngine,
};
use crate::models::{
    detect_mime, detect_mime_with_sample, AudioPlaybackMeta, ClipboardImagePayload, ExportProgress,
    ExportSummary, FileDetailsResponse, FileEntry, FileKind, FilesImportSummary, FolderEntry,
    FolderImportSummary, GeneratedRecoveryKey, HealthCheckProgress, ImportProgress, KdfParams,
    LanSessionInfo, ListingResponse, PagedListingQuery, PagedListingResponse, PathsImportSummary,
    RecoveryKeySlot, SalvagedCandidate, ShredReport, TextReadResponse, TrashListingResponse,
    VaultConfig, VaultHealthReport, VaultIndex, VaultLockState, VaultMeta, VaultStats, VaultStatus,
    VideoQualitiesResponse,
};
use crate::models::{EntryKind, RenameChange, RenameIssue};
use crate::moves::{self, BatchMovePlan, SingleMovePlan};
use crate::names::{self, sanitize_name, Names};
use crate::text_codec::{decode_text_bytes, encode_text_bytes};
use crate::trash::{self, BatchMutationPlan};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chrono::Utc;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;
use zeroize::Zeroizing;

fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

pub const MAX_TEXT_PREVIEW_BYTES: u64 = 16 * 1024 * 1024; // 16 MiB
pub const MAX_IMAGE_THUMB_SOURCE_BYTES: u64 = 50 * 1024 * 1024; // 50 MiB
pub const MAX_THUMB_UPLOAD_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
pub const MAX_CLIPBOARD_IMAGE_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB compressed
pub const MAX_CLIPBOARD_IMAGE_PIXELS: u64 = 67_108_864; // 8192 x 8192 (~256 MiB RGBA)

fn generate_jpeg_thumbnail(raw_bytes: &[u8]) -> Option<Vec<u8>> {
    let img = image::load_from_memory(raw_bytes).ok()?;
    let thumb = img.thumbnail(480, 360);
    let rgb = thumb.to_rgb8();
    let mut out = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82);
    encoder.encode_image(&rgb).ok()?;
    Some(out)
}

struct UnlockedVault {
    /// Earliest revision whose sort keys and membership still match this list.
    /// Derived thumbnails change the stored index but not page boundaries.
    min_cursor_revision: u64,
    keys: MasterKeys,
    index: VaultIndex,
    /// SHA-256 of the raw `index.enc` ciphertext bytes last loaded or persisted by this instance.
    /// Used under the cross-instance directory lock to reject silent overwrites across instances.
    disk_index_sha256: [u8; 32],
}

enum VaultState {
    Uninitialized,
    /// `vault.meta.json` and all local meta backups are missing/corrupt, but encrypted vault data
    /// (`index.enc` or `blobs/*.vblob`) exists! Refuses `init_vault` to prevent overwriting data.
    HeaderMissing,
    Locked(Box<VaultMeta>),
    Unlocked {
        meta: Box<VaultMeta>,
        unlocked: Box<UnlockedVault>,
    },
}

type StagedEncryptedFile = (String, Option<String>, String, FileKind, u64, [u8; 32]);
type DirectoryTreeScan = (Vec<Vec<String>>, Vec<(Vec<String>, PathBuf)>, usize);

#[derive(Debug, Clone)]
pub struct LanSession {
    pub session_id: String,
    pub client_ip: String,
    pub user_agent: String,
    pub device_label: String,
    pub device_kind: String,
    pub seen_cookie: bool,
    pub seen_bearer: bool,
    pub created_at_utc: chrono::DateTime<Utc>,
    pub last_seen_utc: chrono::DateTime<Utc>,
    pub created_at: Instant,
    pub last_seen: Instant,
    pub request_count: u64,
}

fn parse_user_agent_device(ua: &str) -> (String, String) {
    let trimmed = ua.trim();
    if trimmed.is_empty() {
        return ("未知客户端".to_string(), "other".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();

    let (os_label, device_kind) = if lower.contains("iphone") {
        ("iPhone", "mobile")
    } else if lower.contains("ipad") {
        ("iPad", "tablet")
    } else if lower.contains("harmonyos") {
        ("HarmonyOS", "mobile")
    } else if lower.contains("android") {
        if lower.contains("mobile") {
            ("Android 手机", "mobile")
        } else {
            ("Android 平板", "tablet")
        }
    } else if lower.contains("windows") {
        ("Windows", "desktop")
    } else if lower.contains("macintosh") || lower.contains("mac os x") {
        ("macOS", "desktop")
    } else if lower.contains("linux") {
        ("Linux", "desktop")
    } else {
        ("未知设备", "other")
    };

    let browser_label =
        if lower.contains("edg/") || lower.contains("edga/") || lower.contains("edgios/") {
            "Edge"
        } else if lower.contains("micromessenger") {
            "微信内置浏览器"
        } else if lower.contains("quark") {
            "夸克浏览器"
        } else if lower.contains("ucbrowser") {
            "UC 浏览器"
        } else if lower.contains("firefox/") || lower.contains("fxios/") {
            "Firefox"
        } else if lower.contains("opr/") || lower.contains("opera") {
            "Opera"
        } else if lower.contains("chrome/") || lower.contains("crios/") {
            "Chrome"
        } else if lower.contains("safari/") {
            "Safari"
        } else if lower.contains("curl/") {
            "curl"
        } else {
            ""
        };

    let label = if browser_label.is_empty() {
        os_label.to_string()
    } else if os_label == "未知设备" {
        browser_label.to_string()
    } else {
        format!("{os_label} · {browser_label}")
    };
    (label, device_kind.to_string())
}

#[derive(Debug, Clone)]
pub struct StreamTicket {
    pub file_id: String,
    pub expires_at: Instant,
    /// `None` for local desktop loopback tickets; `Some(session_token)` for LAN fallback tickets
    /// bound to a specific LAN session so logout / force-kick revokes them immediately.
    pub lan_session_token: Option<String>,
}

#[derive(Debug, Clone)]
struct LoginThrottle {
    failures: u32,
    locked_until: Option<Instant>,
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub struct VaultManager {
    vault_dir: RwLock<PathBuf>,
    state: RwLock<VaultState>,
    config: RwLock<VaultConfig>,
    last_activity: Arc<AtomicU64>,
    sessions: RwLock<HashMap<String, LanSession>>,
    stream_tickets: RwLock<HashMap<String, StreamTicket>>,
    login_throttles: RwLock<HashMap<String, LoginThrottle>>,
    /// Per-launch secret token used exclusively by the local Tauri desktop WebView to talk to the local loopback server.
    local_token: String,
    /// Custom KDF override (mainly for fast unit tests).
    kdf_override: RwLock<Option<KdfParams>>,
    /// One-time informational notice (e.g. when a missing/corrupt header or index auto-healed from backup).
    recovery_notice: RwLock<Option<String>>,
    /// Latest backup persistence warning (non-None if `.meta_backups/` failed to write/sync).
    backup_warning: RwLock<Option<String>>,
    /// Monotonic generation bumped on every `lock()` and `reload_directory()` so long-running imports
    /// immediately cancel instead of committing into a different or locked vault.
    session_epoch: AtomicU64,
    /// Active cancellation flag for an in-flight integrity check / deep AEAD verification.
    health_check_cancel: RwLock<Option<Arc<AtomicBool>>>,
    duplicate_job: RwLock<Option<Arc<duplicates::Job>>>,
    /// Defense-in-depth registry of blob IDs currently being staged/imported.
    in_flight_blobs: RwLock<HashSet<String>>,
    /// Bounds concurrent lazy image thumbnail generation so scrolling through hundreds of legacy images never stalls CPU/RAM.
    thumb_gen_semaphore: tokio::sync::Semaphore,
    /// Memoizes audio blob IDs already probed and confirmed to contain no embedded cover art (cleared on lock).
    audio_no_cover_cache: RwLock<HashSet<String>>,
    /// Revision-keyed cache of derived stats, active folders, and recursive folder summaries (cleared on lock / revision change).
    listing_cache: RwLock<Option<Arc<RevisionMetaSnapshot>>>,
    /// Media processing port (real statically linked FFmpeg engine by default, or test/headless double).
    media_engine: Arc<dyn MediaEngine>,
    /// Optional desktop hook invoked whenever the vault locks (manual, idle timeout, switch, quit).
    on_lock_hook: RwLock<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// Serializes writes to index.enc / vault.meta.json.
    io_mutex: tokio::sync::Mutex<()>,
}

impl VaultManager {
    pub fn new(vault_dir: PathBuf) -> VaultResult<Arc<Self>> {
        Self::with_media_engine(vault_dir, default_media_engine())
    }

    pub fn with_media_engine(
        vault_dir: PathBuf,
        media_engine: Arc<dyn MediaEngine>,
    ) -> VaultResult<Arc<Self>> {
        let mgr = Arc::new(Self {
            vault_dir: RwLock::new(vault_dir.clone()),
            state: RwLock::new(VaultState::Uninitialized),
            config: RwLock::new(VaultConfig::default()),
            last_activity: Arc::new(AtomicU64::new(now_unix())),
            sessions: RwLock::new(HashMap::new()),
            stream_tickets: RwLock::new(HashMap::new()),
            login_throttles: RwLock::new(HashMap::new()),
            local_token: random_token_hex(32),
            kdf_override: RwLock::new(None),
            recovery_notice: RwLock::new(None),
            backup_warning: RwLock::new(None),
            session_epoch: AtomicU64::new(1),
            health_check_cancel: RwLock::new(None),
            duplicate_job: RwLock::new(None),
            in_flight_blobs: RwLock::new(HashSet::new()),
            thumb_gen_semaphore: tokio::sync::Semaphore::new(4),
            audio_no_cover_cache: RwLock::new(HashSet::new()),
            listing_cache: RwLock::new(None),
            media_engine,
            on_lock_hook: RwLock::new(None),
            io_mutex: tokio::sync::Mutex::new(()),
        });
        mgr.reload_directory(vault_dir)?;
        Ok(mgr)
    }

    pub fn set_on_lock_hook<F>(&self, hook: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
        *self.on_lock_hook.write().unwrap() = Some(Arc::new(hook));
    }

    pub fn set_kdf_override(&self, params: KdfParams) {
        *self.kdf_override.write().unwrap() = Some(params);
    }

    pub fn local_token(&self) -> &str {
        &self.local_token
    }

    pub fn vault_dir(&self) -> PathBuf {
        self.vault_dir.read().unwrap().clone()
    }

    pub fn blobs_dir(&self) -> PathBuf {
        self.vault_dir().join("blobs")
    }

    pub fn tls_dir(&self) -> PathBuf {
        self.vault_dir().join("tls")
    }

    fn meta_path(dir: &Path) -> PathBuf {
        dir.join("vault.meta.json")
    }

    fn index_path(dir: &Path) -> PathBuf {
        dir.join("index.enc")
    }

    fn backups_dir(dir: &Path) -> PathBuf {
        dir.join(".meta_backups")
    }

    fn meta_backup_paths(dir: &Path) -> [PathBuf; 2] {
        let b = Self::backups_dir(dir);
        [
            b.join("vault.meta.bak1.json"),
            b.join("vault.meta.bak2.json"),
        ]
    }

    fn index_backup_paths(dir: &Path) -> [PathBuf; 3] {
        let b = Self::backups_dir(dir);
        [
            b.join("index.enc.bak1"),
            b.join("index.enc.bak2"),
            b.join("index.enc.bak3"),
        ]
    }

    fn config_path(dir: &Path) -> PathBuf {
        dir.join("vault.config.json")
    }

    /// Persists `vault.meta.json` atomically FIRST, then rotates & updates `.meta_backups/`.
    /// Returns `Ok(Some(warning))` if primary write succeeded but backup write failed (degraded mode).
    fn persist_meta_with_backups(dir: &Path, meta: &VaultMeta) -> VaultResult<Option<String>> {
        let json =
            serde_json::to_string_pretty(meta).map_err(|e| VaultError::Internal(e.to_string()))?;
        let bytes = json.as_bytes();

        // Always persist primary file first so a failed primary write never pollutes backups!
        atomic_write_bytes(&Self::meta_path(dir), bytes)?;

        let bdir = Self::backups_dir(dir);
        if let Err(e) = std::fs::create_dir_all(&bdir) {
            return Ok(Some(format!("无法创建元数据备份目录 .meta_backups: {e}")));
        }
        let [bak1, bak2] = Self::meta_backup_paths(dir);

        if bak1.exists() {
            let _ = std::fs::copy(&bak1, &bak2);
        }
        if let Err(e) = atomic_write_bytes(&bak1, bytes) {
            return Ok(Some(format!("写入 vault.meta.json 备份失败: {e}")));
        }
        Ok(None)
    }

    /// Persists `index.enc` atomically FIRST, then rotates & updates `.meta_backups/index.enc.bak1..3`.
    /// Returns `Ok(Some(warning))` if primary write succeeded but latest backup failed to update.
    fn persist_index_bytes_with_backups(
        dir: &Path,
        enc_bytes: &[u8],
    ) -> VaultResult<Option<String>> {
        // Primary index write FIRST so failed writes never taint existing healthy backups!
        atomic_write_bytes(&Self::index_path(dir), enc_bytes)?;

        let bdir = Self::backups_dir(dir);
        if let Err(e) = std::fs::create_dir_all(&bdir) {
            return Ok(Some(format!("无法创建索引备份目录 .meta_backups: {e}")));
        }
        let [bak1, bak2, bak3] = Self::index_backup_paths(dir);

        if bak2.exists() {
            let _ = std::fs::copy(&bak2, &bak3);
        }
        if bak1.exists() {
            let _ = std::fs::copy(&bak1, &bak2);
        }
        if let Err(e) = atomic_write_bytes(&bak1, enc_bytes) {
            return Ok(Some(format!("更新最新索引备份 index.enc.bak1 失败: {e}")));
        }
        Ok(None)
    }

    fn has_existing_encrypted_data(dir: &Path) -> bool {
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

    fn try_load_meta_file(path: &Path) -> Option<VaultMeta> {
        let raw = std::fs::read_to_string(path).ok()?;
        let meta: VaultMeta = serde_json::from_str(&raw).ok()?;
        if meta.vault_id.is_empty() || meta.mk_ciphertext_b64.is_empty() {
            return None;
        }
        Some(meta)
    }

    fn decrypt_index_with_failover(
        dir: &Path,
        index_key: &[u8; 32],
    ) -> VaultResult<(VaultIndex, [u8; 32], Option<String>)> {
        let primary = Self::index_path(dir);
        if let Ok(enc) = std::fs::read(&primary) {
            if let Ok(pt) = decrypt_index_bytes(index_key, &enc) {
                if let Ok(idx) = serde_json::from_slice::<VaultIndex>(&pt) {
                    return Ok((idx, sha256_bytes(&enc), None));
                }
            }
        }

        // Primary index.enc is missing or damaged -> try rolling encrypted backups!
        let blobs_dir = dir.join("blobs");
        for (i, bak) in Self::index_backup_paths(dir).iter().enumerate() {
            if let Ok(enc) = std::fs::read(bak) {
                if let Ok(pt) = decrypt_index_bytes(index_key, &enc) {
                    if let Ok(idx) = serde_json::from_slice::<VaultIndex>(&pt) {
                        let writeback_res = atomic_write_bytes(&primary, &enc);
                        let writeback_ok = writeback_res.is_ok();
                        let disk_sha = if writeback_ok {
                            sha256_bytes(&enc)
                        } else if let Ok(raw_existing) = std::fs::read(&primary) {
                            sha256_bytes(&raw_existing)
                        } else {
                            [0u8; 32]
                        };

                        // Check whether any indexed files referenced by this backup are missing on disk
                        let missing_names: Vec<String> = idx
                            .files
                            .iter()
                            .filter(|f| !blobs_dir.join(format!("{}.vblob", f.blob_id)).is_file())
                            .map(|f| f.name.clone())
                            .collect();

                        let gen_num = i + 1;
                        let notice = if i == 0 && writeback_ok && missing_names.is_empty() {
                            "检测到主索引 index.enc 缺失或损坏，已自动从最新加密备份恢复！建议在「设置 → 安全与恢复」运行一次完整性体检确认状态。".to_string()
                        } else {
                            let mut parts = Vec::new();
                            if i == 0 {
                                parts.push(
                                    "检测到主索引 index.enc 缺失或损坏，已从第 1 份备份加载"
                                        .to_string(),
                                );
                            } else {
                                parts.push(format!(
                                    "检测到主索引 index.enc 缺失或损坏，已回退至第 {gen_num} 代历史索引备份（非最新版本，无法保证包含近期改动）"
                                ));
                            }
                            if !writeback_ok {
                                parts.push(format!(
                                    "主索引写回磁盘失败（{}），当前处于临时加载状态，请修复目录权限后重试",
                                    writeback_res.unwrap_err()
                                ));
                            }
                            if !missing_names.is_empty() {
                                let preview: Vec<&str> =
                                    missing_names.iter().take(5).map(|s| s.as_str()).collect();
                                let extra = if missing_names.len() > 5 {
                                    format!(" 等共 {} 个条目", missing_names.len())
                                } else {
                                    String::new()
                                };
                                parts.push(format!(
                                    "存在 {} 个条目对应的密文文件缺失（无法读取）：{}{}",
                                    missing_names.len(),
                                    preview.join("、"),
                                    extra
                                ));
                            }
                            parts.join("；")
                        };

                        return Ok((idx, disk_sha, Some(notice)));
                    }
                }
            }
        }

        // Even if ALL index copies are gone, allow unlocking into an empty index if blobs exist
        // so the user can immediately run "密文找回" to recover every `.vblob`!
        let has_blobs = std::fs::read_dir(&blobs_dir)
            .ok()
            .map(|mut it| {
                it.any(|e| {
                    e.ok()
                        .and_then(|en| en.path().extension().map(|x| x == "vblob"))
                        .unwrap_or(false)
                })
            })
            .unwrap_or(false);

        if has_blobs {
            let empty = VaultIndex::default();
            let json =
                serde_json::to_vec(&empty).map_err(|e| VaultError::Internal(e.to_string()))?;
            let enc = encrypt_index_bytes(index_key, &json)?;
            let persist_ok = Self::persist_index_bytes_with_backups(dir, &enc).is_ok();
            let disk_sha = if persist_ok {
                sha256_bytes(&enc)
            } else {
                [0u8; 32]
            };
            let suffix = if persist_ok {
                "请立即打开「设置 → 安全与恢复」点击「运行完整性体检 / 找回孤儿密文」。"
            } else {
                "且写回空索引失败（当前处于临时加载状态），请检查目录权限后运行密文找回。"
            };
            return Ok((
                empty,
                disk_sha,
                Some(format!(
                    "检测到所有索引文件（index.enc）均已丢失，但密文文件块仍在！已进入紧急模式，{suffix}"
                )),
            ));
        }

        Err(VaultError::Crypto(
            "索引文件 index.enc 缺失或已损坏，且无可用备份".to_string(),
        ))
    }

    pub fn reload_directory(&self, dir: PathBuf) -> VaultResult<()> {
        self.lock();
        std::fs::create_dir_all(&dir)?;

        let cfg_path = Self::config_path(&dir);
        let config = if cfg_path.exists() {
            let raw = std::fs::read_to_string(&cfg_path)?;
            serde_json::from_str::<VaultConfig>(&raw).unwrap_or_default()
        } else {
            VaultConfig::default()
        };

        let mut notice: Option<String> = None;
        let meta_path = Self::meta_path(&dir);

        let new_state = if let Some(meta) = Self::try_load_meta_file(&meta_path) {
            // Ensure local backup exists for legacy vaults upgrading seamlessly
            let [bak1, _] = Self::meta_backup_paths(&dir);
            if !bak1.exists() {
                let _ = Self::persist_meta_with_backups(&dir, &meta);
            }
            VaultState::Locked(Box::new(meta))
        } else {
            // Primary vault.meta.json is missing or corrupt -> attempt auto-heal from .meta_backups!
            let mut healed: Option<VaultMeta> = None;
            for bak in Self::meta_backup_paths(&dir) {
                if let Some(m) = Self::try_load_meta_file(&bak) {
                    healed = Some(m);
                    break;
                }
            }

            if let Some(meta) = healed {
                let wb = Self::persist_meta_with_backups(&dir, &meta);
                notice = Some(match wb {
                    Ok(None) => {
                        "检测到 vault.meta.json 缺失或损坏，已自动从本地加密备份恢复！".to_string()
                    }
                    Ok(Some(w)) => {
                        format!("检测到 vault.meta.json 缺失或损坏，已从本地备份恢复主头，但备份写入告警：{w}")
                    }
                    Err(e) => {
                        format!("检测到 vault.meta.json 缺失或损坏，已从本地备份临时加载，但写回主文件失败（{e}）")
                    }
                });
                VaultState::Locked(Box::new(meta))
            } else if Self::has_existing_encrypted_data(&dir) {
                // CRITICAL PROTECTION: Encrypted data exists! Refuse Uninitialized so data is never overwritten!
                VaultState::HeaderMissing
            } else {
                VaultState::Uninitialized
            }
        };

        self.session_epoch.fetch_add(1, Ordering::SeqCst);
        *self.vault_dir.write().unwrap() = dir;
        *self.config.write().unwrap() = config;
        *self.recovery_notice.write().unwrap() = notice;
        *self.backup_warning.write().unwrap() = None;
        *self.state.write().unwrap() = new_state;
        Ok(())
    }

    pub fn config(&self) -> VaultConfig {
        self.config.read().unwrap().clone()
    }

    pub fn update_config(&self, new_cfg: VaultConfig) -> VaultResult<VaultConfig> {
        let dir = self.vault_dir();
        std::fs::create_dir_all(&dir)?;
        let json = serde_json::to_string_pretty(&new_cfg)
            .map_err(|e| VaultError::Internal(e.to_string()))?;
        atomic_write_bytes(&Self::config_path(&dir), json.as_bytes())?;
        *self.config.write().unwrap() = new_cfg.clone();
        self.touch_activity();
        Ok(new_cfg)
    }

    pub fn touch_activity(&self) {
        self.last_activity.store(now_unix(), Ordering::Relaxed);
    }

    pub fn idle_remaining_secs(&self) -> Option<u64> {
        let is_unlocked = matches!(*self.state.read().unwrap(), VaultState::Unlocked { .. });
        if !is_unlocked {
            return None;
        }
        let mins = self.config.read().unwrap().idle_lock_minutes;
        if mins == 0 {
            return None;
        }
        let timeout_secs = mins.saturating_mul(60);
        let elapsed = now_unix().saturating_sub(self.last_activity.load(Ordering::Relaxed));
        Some(timeout_secs.saturating_sub(elapsed))
    }

    pub fn check_and_enforce_idle_lock(&self) -> bool {
        if let Some(0) = self.idle_remaining_secs() {
            self.lock();
            return true;
        }
        false
    }

    pub fn spawn_idle_watchdog(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let vault = Arc::clone(self);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(5));
            loop {
                interval.tick().await;
                if vault.check_and_enforce_idle_lock() {
                    tracing::info!("保险箱因空闲超时已自动锁定并清除内存密钥");
                }
                vault.prune_expired_tickets();
            }
        })
    }

    fn compute_stats(index: &VaultIndex) -> VaultStats {
        listing::compute_stats(index)
    }

    fn get_or_build_listing_meta(&self, index: &VaultIndex) -> Arc<RevisionMetaSnapshot> {
        let epoch = self.current_session_epoch();
        if let Some(cached) = self.listing_cache.read().unwrap().as_ref() {
            if cached.matches(epoch, index) {
                return Arc::clone(cached);
            }
        }
        let built = RevisionMetaSnapshot::build(epoch, index);
        *self.listing_cache.write().unwrap() = Some(Arc::clone(&built));
        built
    }

    pub fn status(&self) -> VaultStatus {
        let dir = self.vault_dir();
        let config = self.config();
        let active_lan_sessions = self.sessions.read().unwrap().len();
        let idle_remaining_secs = self.idle_remaining_secs();

        let state_guard = self.state.read().unwrap();
        let (state, stats, meta_ref) = match &*state_guard {
            VaultState::Uninitialized => (VaultLockState::Uninitialized, None, None),
            VaultState::HeaderMissing => (VaultLockState::HeaderMissing, None, None),
            VaultState::Locked(m) => (VaultLockState::Locked, None, Some(m)),
            VaultState::Unlocked { meta, unlocked } => (
                VaultLockState::Unlocked,
                Some(Self::compute_stats(&unlocked.index)),
                Some(meta),
            ),
        };

        let password_hint = meta_ref.and_then(|m| m.password_hint.clone());
        let has_recovery_key = meta_ref.and_then(|m| m.recovery_slot.as_ref()).is_some();
        let recovery_key_id = meta_ref
            .and_then(|m| m.recovery_slot.as_ref())
            .map(|r| r.key_id.clone());
        let recovery_created_at = meta_ref
            .and_then(|m| m.recovery_slot.as_ref())
            .map(|r| r.created_at);
        let recovery_notice = self.recovery_notice.read().unwrap().clone();

        VaultStatus {
            state,
            vault_dir: dir.to_string_lossy().to_string(),
            config,
            idle_remaining_secs,
            stats,
            active_lan_sessions,
            password_hint,
            has_recovery_key,
            recovery_key_id,
            recovery_created_at,
            recovery_notice,
            backup_warning: self.backup_warning.read().unwrap().clone(),
        }
    }

    pub fn is_unlocked(&self) -> bool {
        matches!(*self.state.read().unwrap(), VaultState::Unlocked { .. })
    }

    pub async fn init_vault(&self, password: &str) -> VaultResult<VaultStatus> {
        self.init_vault_with_hint(password, None).await
    }

    pub async fn init_vault_with_hint(
        &self,
        password: &str,
        password_hint: Option<String>,
    ) -> VaultResult<VaultStatus> {
        if password.chars().count() < 6 {
            return Err(VaultError::InvalidInput(
                "主密码长度至少为 6 个字符".to_string(),
            ));
        }
        let clean_hint = sanitize_hint(password_hint)?;

        let _guard = self.io_mutex.lock().await;
        {
            let st = self.state.read().unwrap();
            if !matches!(*st, VaultState::Uninitialized) {
                return Err(VaultError::AlreadyInitialized);
            }
        }

        let dir = self.vault_dir();
        let kdf = self
            .kdf_override
            .read()
            .unwrap()
            .clone()
            .unwrap_or_default();
        let pwd = password.to_string();

        let (meta, keys, index, disk_sha, backup_warn) =
            tokio::task::spawn_blocking(move || -> VaultResult<_> {
                std::fs::create_dir_all(&dir)?;
                std::fs::create_dir_all(dir.join("blobs"))?;
                std::fs::create_dir_all(dir.join("tls"))?;
                let _dir_lock = VaultDirLock::acquire(&dir)?;

                let salt = random_bytes::<32>();
                let kek = derive_kek(&pwd, &salt, &kdf)?;
                let master_key = Zeroizing::new(random_bytes::<32>());
                let (mk_nonce, mk_ct) = wrap_master_key(&kek, &master_key)?;
                let keys = MasterKeys::from_master_key(master_key)?;

                let meta = VaultMeta {
                    version: 1,
                    vault_id: Uuid::new_v4().to_string(),
                    kdf,
                    salt_b64: B64.encode(salt),
                    mk_nonce_b64: B64.encode(mk_nonce),
                    mk_ciphertext_b64: B64.encode(mk_ct),
                    created_at: Utc::now(),
                    password_hint: clean_hint,
                    recovery_slot: None,
                };

                let index = VaultIndex::default();
                let index_json =
                    serde_json::to_vec(&index).map_err(|e| VaultError::Internal(e.to_string()))?;
                let enc_index = encrypt_index_bytes(&keys.index_key, &index_json)?;

                let idx_warn = Self::persist_index_bytes_with_backups(&dir, &enc_index)?;
                let meta_warn = Self::persist_meta_with_backups(&dir, &meta)?;
                let combined_warn = meta_warn.or(idx_warn);

                Ok((meta, keys, index, sha256_bytes(&enc_index), combined_warn))
            })
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;

        self.session_epoch.fetch_add(1, Ordering::SeqCst);
        *self.backup_warning.write().unwrap() = backup_warn;
        *self.state.write().unwrap() = VaultState::Unlocked {
            meta: Box::new(meta),
            unlocked: Box::new(UnlockedVault {
                min_cursor_revision: index.revision,
                keys,
                index,
                disk_index_sha256: disk_sha,
            }),
        };
        self.touch_activity();
        Ok(self.status())
    }

    pub async fn unlock(&self, password: &str) -> VaultResult<VaultStatus> {
        let _guard = self.io_mutex.lock().await;
        let meta = {
            let st = self.state.read().unwrap();
            match &*st {
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
                VaultState::HeaderMissing => {
                    return Err(VaultError::Crypto(
                        "vault.meta.json 已缺失，请使用离线 .rvkey 应急恢复文件重建保险箱头"
                            .to_string(),
                    ));
                }
                VaultState::Locked(m) => m.as_ref().clone(),
                VaultState::Unlocked { meta, .. } => {
                    // Already unlocked; still verify password so callers get authentic feedback.
                    meta.as_ref().clone()
                }
            }
        };

        let dir = self.vault_dir();
        let pwd = password.to_string();
        let meta_clone = meta.clone();

        let (keys, index, disk_sha, index_notice, backup_warn) =
            tokio::task::spawn_blocking(move || -> VaultResult<_> {
                let _dir_lock = VaultDirLock::acquire(&dir)?;
                let salt = B64
                    .decode(&meta_clone.salt_b64)
                    .map_err(|_| VaultError::Crypto("盐值编码损坏".to_string()))?;
                let nonce_vec = B64
                    .decode(&meta_clone.mk_nonce_b64)
                    .map_err(|_| VaultError::Crypto("nonce 编码损坏".to_string()))?;
                if nonce_vec.len() != 24 {
                    return Err(VaultError::Crypto("nonce 长度无效".to_string()));
                }
                let mut mk_nonce = [0u8; 24];
                mk_nonce.copy_from_slice(&nonce_vec);
                let mk_ct = B64
                    .decode(&meta_clone.mk_ciphertext_b64)
                    .map_err(|_| VaultError::Crypto("主密钥密文编码损坏".to_string()))?;

                let kek = derive_kek(&pwd, &salt, &meta_clone.kdf)?;
                let master_key = unwrap_master_key(&kek, &mk_nonce, &mk_ct)?;
                let keys = MasterKeys::from_master_key(master_key)?;

                let (mut index, mut disk_sha, notice) =
                    Self::decrypt_index_with_failover(&dir, &keys.index_key)?;

                let mut backup_warn: Option<String> = None;

                // Opportunistically finish any leftover pending_purge_blobs from an earlier crash/lock
                if !index.pending_purge_blobs.is_empty() {
                    let blobs_dir = dir.join("blobs");
                    let mut remaining = Vec::new();
                    let mut cleaned = 0usize;
                    for bid in &index.pending_purge_blobs {
                        let p = blobs_dir.join(format!("{bid}.vblob"));
                        if !p.exists() || std::fs::remove_file(&p).is_ok() {
                            cleaned += 1;
                        } else {
                            remaining.push(bid.clone());
                        }
                    }
                    if cleaned > 0 {
                        index.pending_purge_blobs = remaining;
                        index.revision = index.revision.saturating_add(1);
                        if let Ok(json) = serde_json::to_vec(&index) {
                            if let Ok(enc) = encrypt_index_bytes(&keys.index_key, &json) {
                                if let Ok(w) = Self::persist_index_bytes_with_backups(&dir, &enc) {
                                    disk_sha = sha256_bytes(&enc);
                                    backup_warn = w;
                                }
                            }
                        }
                    }
                }

                // Ensure legacy vaults also get a fresh index backup on unlock
                let [idx_bak1, _, _] = Self::index_backup_paths(&dir);
                if !idx_bak1.exists() {
                    if let Ok(raw_idx) = std::fs::read(Self::index_path(&dir)) {
                        match Self::persist_index_bytes_with_backups(&dir, &raw_idx) {
                            Ok(w) => {
                                if backup_warn.is_none() {
                                    backup_warn = w;
                                }
                            }
                            Err(e) => {
                                backup_warn = Some(format!("初始化索引备份失败: {e}"));
                            }
                        }
                    }
                }

                Ok((keys, index, disk_sha, notice, backup_warn))
            })
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;

        if let Some(n) = index_notice {
            *self.recovery_notice.write().unwrap() = Some(n);
        }
        *self.backup_warning.write().unwrap() = backup_warn;
        self.session_epoch.fetch_add(1, Ordering::SeqCst);

        *self.state.write().unwrap() = VaultState::Unlocked {
            meta: Box::new(meta),
            unlocked: Box::new(UnlockedVault {
                min_cursor_revision: index.revision,
                keys,
                index,
                disk_index_sha256: disk_sha,
            }),
        };
        self.touch_activity();
        Ok(self.status())
    }

    pub async fn verify_password(&self, password: &str) -> VaultResult<bool> {
        let meta = {
            let st = self.state.read().unwrap();
            match &*st {
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
                VaultState::HeaderMissing => return Err(VaultError::Locked),
                VaultState::Locked(m) | VaultState::Unlocked { meta: m, .. } => m.as_ref().clone(),
            }
        };

        let pwd = password.to_string();
        tokio::task::spawn_blocking(move || -> VaultResult<bool> {
            let salt = B64
                .decode(&meta.salt_b64)
                .map_err(|_| VaultError::Crypto("盐值编码损坏".to_string()))?;
            let nonce_vec = B64
                .decode(&meta.mk_nonce_b64)
                .map_err(|_| VaultError::Crypto("nonce 编码损坏".to_string()))?;
            if nonce_vec.len() != 24 {
                return Err(VaultError::Crypto("nonce 长度无效".to_string()));
            }
            let mut mk_nonce = [0u8; 24];
            mk_nonce.copy_from_slice(&nonce_vec);
            let mk_ct = B64
                .decode(&meta.mk_ciphertext_b64)
                .map_err(|_| VaultError::Crypto("主密钥密文编码损坏".to_string()))?;

            let kek = derive_kek(&pwd, &salt, &meta.kdf)?;
            match unwrap_master_key(&kek, &mk_nonce, &mk_ct) {
                Ok(_) => Ok(true),
                Err(VaultError::InvalidPassword) => Ok(false),
                Err(e) => Err(e),
            }
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))?
    }

    /// Locks the vault: drops unlocked master keys (zeroizing memory) and revokes all sessions and tickets.
    pub fn lock(&self) {
        self.session_epoch.fetch_add(1, Ordering::SeqCst);
        self.cancel_health_check();
        let mut st = self.state.write().unwrap();
        // Registration checks state under the matching read lock. Cancel only
        // after taking the write lock so another scan cannot slip past us.
        self.stop_duplicate_job();
        if let VaultState::Unlocked { meta, .. } = &*st {
            let kept_meta = meta.clone();
            *st = VaultState::Locked(kept_meta);
        }
        drop(st);
        self.sessions.write().unwrap().clear();
        self.stream_tickets.write().unwrap().clear();
        self.audio_no_cover_cache.write().unwrap().clear();
        *self.listing_cache.write().unwrap() = None;
        self.media_engine.clear_all();
        let hook = self.on_lock_hook.read().unwrap().clone();
        if let Some(cb) = hook {
            cb();
        }
    }

    pub async fn change_password(&self, old_password: &str, new_password: &str) -> VaultResult<()> {
        if new_password.chars().count() < 6 {
            return Err(VaultError::InvalidInput(
                "新密码长度至少为 6 个字符".to_string(),
            ));
        }
        if !self.verify_password(old_password).await? {
            return Err(VaultError::InvalidPassword);
        }

        let _guard = self.io_mutex.lock().await;
        let (meta_old, mk_copy) = {
            let st = self.state.read().unwrap();
            match &*st {
                VaultState::Unlocked { meta, unlocked } => (
                    meta.as_ref().clone(),
                    Zeroizing::new(*unlocked.keys.master_key),
                ),
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            }
        };

        let dir = self.vault_dir();
        let new_pwd = new_password.to_string();
        let kdf = meta_old.kdf.clone();

        let new_meta = tokio::task::spawn_blocking(move || -> VaultResult<VaultMeta> {
            let salt = random_bytes::<32>();
            let new_kek = derive_kek(&new_pwd, &salt, &kdf)?;
            let (mk_nonce, mk_ct) = wrap_master_key(&new_kek, &mk_copy)?;

            let mut updated = meta_old;
            updated.salt_b64 = B64.encode(salt);
            updated.mk_nonce_b64 = B64.encode(mk_nonce);
            updated.mk_ciphertext_b64 = B64.encode(mk_ct);

            Self::persist_meta_with_backups(&dir, &updated)?;
            Ok(updated)
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        let mut st = self.state.write().unwrap();
        if let VaultState::Unlocked { meta, .. } = &mut *st {
            **meta = new_meta;
        }
        // Invalidate LAN sessions on password change
        self.sessions.write().unwrap().clear();
        self.touch_activity();
        Ok(())
    }

    pub async fn set_password_hint(&self, hint: Option<String>) -> VaultResult<VaultStatus> {
        let clean_hint = sanitize_hint(hint)?;
        let _guard = self.io_mutex.lock().await;
        let dir = self.vault_dir();

        let mut st = self.state.write().unwrap();
        let meta = match &mut *st {
            VaultState::Unlocked { meta, .. } => meta,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let mut next_meta = meta.as_ref().clone();
        next_meta.password_hint = clean_hint;
        let warn = Self::persist_meta_with_backups(&dir, &next_meta)?;
        **meta = next_meta;
        drop(st);
        if let Some(w) = warn {
            *self.backup_warning.write().unwrap() = Some(w);
        }

        self.touch_activity();
        Ok(self.status())
    }

    /// Generates (or rotates) a 256-bit offline Recovery Key wrapping the existing Master Key.
    /// Any previously generated recovery key is immediately invalidated.
    pub async fn generate_recovery_key(&self) -> VaultResult<GeneratedRecoveryKey> {
        let _guard = self.io_mutex.lock().await;
        let (meta_old, mk_copy) = {
            let st = self.state.read().unwrap();
            match &*st {
                VaultState::Unlocked { meta, unlocked } => (
                    meta.as_ref().clone(),
                    Zeroizing::new(*unlocked.keys.master_key),
                ),
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            }
        };

        let dir = self.vault_dir();
        let (updated_meta, generated) = tokio::task::spawn_blocking(move || -> VaultResult<_> {
            let raw_recovery = Zeroizing::new(random_bytes::<32>());
            let recovery_key = encode_recovery_key(&raw_recovery);
            let (nonce, ct) =
                wrap_master_key_with_recovery(&raw_recovery, &meta_old.vault_id, &mk_copy)?;

            let now = Utc::now();
            let id_bytes = random_bytes::<3>();
            let key_id = format!("RK-{}", hex::encode_upper(id_bytes));

            let slot = RecoveryKeySlot {
                key_id: key_id.clone(),
                mk_nonce_b64: B64.encode(nonce),
                mk_ciphertext_b64: B64.encode(ct),
                created_at: now,
            };

            let mut next_meta = meta_old;
            next_meta.recovery_slot = Some(slot);

            Self::persist_meta_with_backups(&dir, &next_meta)?;

            // Embed full encrypted `vault_meta` header snapshot inside `.rvkey` so even if
            // `vault.meta.json` AND all local backups are wiped, `.rvkey` alone can resurrect the vault!
            let keyfile_obj = serde_json::json!({
                "format": "rust-vault-recovery-key",
                "version": 2,
                "vault_id": next_meta.vault_id,
                "key_id": key_id,
                "recovery_key": recovery_key,
                "vault_meta": next_meta,
                "created_at": now,
                "note": "此应急文件内含恢复密钥与加密保险箱头快照（无明文密码）。即使忘记密码或误删 vault.meta.json，凭此文件也可一键无损复活保险箱。请保存在离线 U 盘或安全介质中！"
            });
            let keyfile_json = serde_json::to_string_pretty(&keyfile_obj)
                .map_err(|e| VaultError::Internal(e.to_string()))?;

            Ok((
                next_meta.clone(),
                GeneratedRecoveryKey {
                    key_id,
                    vault_id: next_meta.vault_id,
                    recovery_key,
                    created_at: now,
                    keyfile_json,
                },
            ))
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        let mut st = self.state.write().unwrap();
        if let VaultState::Unlocked { meta, .. } = &mut *st {
            **meta = updated_meta;
        }
        drop(st);
        self.touch_activity();
        Ok(generated)
    }

    pub async fn revoke_recovery_key(&self) -> VaultResult<VaultStatus> {
        let _guard = self.io_mutex.lock().await;
        let dir = self.vault_dir();
        let mut st = self.state.write().unwrap();
        let meta = match &mut *st {
            VaultState::Unlocked { meta, .. } => meta,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };
        let mut next_meta = meta.as_ref().clone();
        next_meta.recovery_slot = None;
        let warn = Self::persist_meta_with_backups(&dir, &next_meta)?;
        **meta = next_meta;
        drop(st);
        if let Some(w) = warn {
            *self.backup_warning.write().unwrap() = Some(w);
        }
        self.touch_activity();
        Ok(self.status())
    }

    /// Resets a forgotten master password OR resurrects a vault whose `vault.meta.json` was deleted,
    /// using either the `RVK1-...` Recovery Key string or a self-contained `.rvkey` keyfile JSON.
    pub async fn reset_password_with_recovery(
        &self,
        recovery_input: &str,
        new_password: &str,
        new_hint: Option<String>,
    ) -> VaultResult<VaultStatus> {
        if new_password.chars().count() < 6 {
            return Err(VaultError::InvalidInput(
                "新主密码长度至少为 6 个字符".to_string(),
            ));
        }
        let clean_hint = sanitize_hint(new_hint)?;
        let raw_recovery = decode_recovery_key(recovery_input)?;

        // Try extracting embedded `vault_meta` snapshot if caller provided a v2 `.rvkey` JSON file
        let embedded_meta: Option<VaultMeta> = {
            let trimmed = recovery_input.trim();
            if trimmed.starts_with('{') {
                serde_json::from_str::<serde_json::Value>(trimmed)
                    .ok()
                    .and_then(|v| v.get("vault_meta").cloned())
                    .and_then(|vm| serde_json::from_value::<VaultMeta>(vm).ok())
            } else {
                None
            }
        };

        let _guard = self.io_mutex.lock().await;
        let (meta_old, was_header_missing) = {
            let st = self.state.read().unwrap();
            match &*st {
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
                VaultState::HeaderMissing => {
                    let restored_meta = embedded_meta.ok_or_else(|| {
                        VaultError::InvalidInput(
                            "由于 vault.meta.json 已缺失，请导入包含保险箱头快照的 .rvkey 应急恢复文件来一键重建"
                                .to_string(),
                        )
                    })?;
                    (restored_meta, true)
                }
                VaultState::Locked(m) | VaultState::Unlocked { meta: m, .. } => {
                    (m.as_ref().clone(), false)
                }
            }
        };

        let slot = meta_old.recovery_slot.clone().ok_or_else(|| {
            VaultError::InvalidInput("当前保险箱尚未启用应急恢复密钥".to_string())
        })?;

        let dir = self.vault_dir();
        let new_pwd = new_password.to_string();

        let (new_meta, keys, index, disk_sha, index_notice, backup_warn) =
            tokio::task::spawn_blocking(move || -> VaultResult<_> {
                let nonce_vec = B64
                    .decode(&slot.mk_nonce_b64)
                    .map_err(|_| VaultError::Crypto("恢复槽 nonce 编码损坏".to_string()))?;
                if nonce_vec.len() != 24 {
                    return Err(VaultError::Crypto("恢复槽 nonce 长度无效".to_string()));
                }
                let mut rec_nonce = [0u8; 24];
                rec_nonce.copy_from_slice(&nonce_vec);
                let rec_ct = B64
                    .decode(&slot.mk_ciphertext_b64)
                    .map_err(|_| VaultError::Crypto("恢复槽密文编码损坏".to_string()))?;

                let master_key = unwrap_master_key_with_recovery(
                    &raw_recovery,
                    &meta_old.vault_id,
                    &rec_nonce,
                    &rec_ct,
                )
                .map_err(|_| VaultError::InvalidPassword)?;

                // Re-wrap the exact same Master Key under the new password's KEK
                let new_salt = random_bytes::<32>();
                let new_kek = derive_kek(&new_pwd, &new_salt, &meta_old.kdf)?;
                let (mk_nonce, mk_ct) = wrap_master_key(&new_kek, &master_key)?;
                let keys = MasterKeys::from_master_key(master_key)?;

                // Decrypt index (with automatic failover to encrypted backups or emergency salvage!)
                let (index, disk_sha, idx_notice) =
                    Self::decrypt_index_with_failover(&dir, &keys.index_key)?;

                let mut backup_warn: Option<String> = None;
                // Ensure fresh encrypted index backup exists (especially after `.meta_backups/` was wiped!)
                let [idx_bak1, _, _] = Self::index_backup_paths(&dir);
                if !idx_bak1.exists() {
                    if let Ok(raw_idx) = std::fs::read(Self::index_path(&dir)) {
                        match Self::persist_index_bytes_with_backups(&dir, &raw_idx) {
                            Ok(Some(w)) => backup_warn = Some(w),
                            Err(e) => backup_warn = Some(format!("索引备份更新失败：{}", e)),
                            _ => {}
                        }
                    }
                }

                let mut updated_meta = meta_old;
                updated_meta.salt_b64 = B64.encode(new_salt);
                updated_meta.mk_nonce_b64 = B64.encode(mk_nonce);
                updated_meta.mk_ciphertext_b64 = B64.encode(mk_ct);
                if clean_hint.is_some() {
                    updated_meta.password_hint = clean_hint;
                }

                if let Some(w) = Self::persist_meta_with_backups(&dir, &updated_meta)? {
                    backup_warn = Some(match backup_warn {
                        Some(prev) => format!("{prev}；{w}"),
                        None => w,
                    });
                }

                Ok((updated_meta, keys, index, disk_sha, idx_notice, backup_warn))
            })
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;

        let final_notice = if was_header_missing {
            Some(index_notice.unwrap_or_else(|| {
                "已从 .rvkey 应急恢复文件成功重建 vault.meta.json 并无损恢复全部加密数据！"
                    .to_string()
            }))
        } else {
            index_notice
        };
        *self.recovery_notice.write().unwrap() = final_notice;
        *self.backup_warning.write().unwrap() = backup_warn;
        self.session_epoch.fetch_add(1, Ordering::SeqCst);

        *self.state.write().unwrap() = VaultState::Unlocked {
            meta: Box::new(new_meta),
            unlocked: Box::new(UnlockedVault {
                min_cursor_revision: index.revision,
                keys,
                index,
                disk_index_sha256: disk_sha,
            }),
        };
        self.sessions.write().unwrap().clear();
        self.stream_tickets.write().unwrap().clear();
        self.touch_activity();
        Ok(self.status())
    }

    pub fn clear_recovery_notice(&self) {
        *self.recovery_notice.write().unwrap() = None;
    }

    pub fn cancel_health_check(&self) -> bool {
        if let Some(flag) = self.health_check_cancel.read().unwrap().as_ref() {
            flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    /// Verifies every indexed file's encrypted blob header, ensures meta & index encrypted backups
    /// are fresh, cleans any leftover pending-purge blobs, and salvages any valid unindexed `.vblob`
    /// files in `blobs/` back into the vault.
    pub async fn verify_and_salvage_vault(&self) -> VaultResult<VaultHealthReport> {
        self.verify_and_salvage_vault_opts(false).await
    }

    /// Runs vault integrity verification and orphan blob salvage.
    /// - `deep = false`: fast header + encrypted-size verification (does not decrypt every chunk).
    /// - `deep = true`: full chunk-by-chunk XChaCha20-Poly1305 AEAD verification of every file.
    pub async fn verify_and_salvage_vault_opts(
        &self,
        deep: bool,
    ) -> VaultResult<VaultHealthReport> {
        self.verify_and_salvage_vault_with_progress(deep, |_| {})
            .await
    }

    /// Runs vault integrity verification with live chunk-level byte/file progress callbacks and
    /// millisecond-responsive cancellation via `cancel_health_check()` (or vault lock/switch).
    pub async fn verify_and_salvage_vault_with_progress<F>(
        &self,
        deep: bool,
        mut on_progress: F,
    ) -> VaultResult<VaultHealthReport>
    where
        F: FnMut(HealthCheckProgress) + Send + 'static,
    {
        // Reject overlapping health checks immediately instead of queuing silently
        let cancel_flag = Arc::new(AtomicBool::new(false));
        {
            let mut slot = self.health_check_cancel.write().unwrap();
            if slot.is_some() {
                return Err(VaultError::Conflict(
                    "已有完整性校验任务正在运行，请等待完成或先取消当前任务".to_string(),
                ));
            }
            *slot = Some(cancel_flag.clone());
        }

        struct CancelSlotReset<'a>(&'a RwLock<Option<Arc<AtomicBool>>>);
        impl Drop for CancelSlotReset<'_> {
            fn drop(&mut self) {
                *self.0.write().unwrap() = None;
            }
        }
        let _cancel_reset = CancelSlotReset(&self.health_check_cancel);

        let _guard = self.io_mutex.lock().await;
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(VaultError::Cancelled("已取消完整性校验".to_string()));
        }

        let captured_epoch = self.current_session_epoch();
        let dir = self.vault_dir();
        let blobs_dir = self.blobs_dir();

        let (
            file_wrap_key,
            index_key,
            referenced_blobs,
            pending_purge_list,
            indexed_files,
            meta_clone,
        ) = {
            let st = self.state.read().unwrap();
            match &*st {
                VaultState::Unlocked { meta, unlocked } => {
                    let mut refs = HashSet::new();
                    for f in &unlocked.index.files {
                        refs.insert(f.blob_id.clone());
                        if let Some(ref tid) = f.thumb_blob_id {
                            refs.insert(tid.clone());
                        }
                    }
                    // Pending-purge tombstones & in-flight staging blobs must NEVER be salvaged as orphans!
                    for bid in &unlocked.index.pending_purge_blobs {
                        refs.insert(bid.clone());
                    }
                    for bid in self.in_flight_blobs.read().unwrap().iter() {
                        refs.insert(bid.clone());
                    }
                    let files_meta: Vec<(String, String, u64)> = unlocked
                        .index
                        .files
                        .iter()
                        .map(|f| (f.name.clone(), f.blob_id.clone(), f.size))
                        .collect();
                    (
                        Zeroizing::new(*unlocked.keys.file_wrap_key),
                        Zeroizing::new(*unlocked.keys.index_key),
                        refs,
                        unlocked.index.pending_purge_blobs.clone(),
                        files_meta,
                        meta.clone(),
                    )
                }
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            }
        };

        let total_files = indexed_files.len();
        let total_bytes: u64 = indexed_files
            .iter()
            .fold(0u64, |acc, (_, _, sz)| acc.saturating_add(*sz));

        on_progress(HealthCheckProgress {
            deep,
            phase: "verifying".to_string(),
            current_name: indexed_files
                .first()
                .map(|(n, _, _)| n.clone())
                .unwrap_or_default(),
            completed_files: 0,
            total_files,
            processed_bytes: 0,
            total_bytes,
            corrupt_count: 0,
        });

        let mut backup_warnings: Vec<String> = Vec::new();
        match Self::persist_meta_with_backups(&dir, &meta_clone) {
            Ok(Some(w)) => backup_warnings.push(w),
            Err(e) => backup_warnings.push(format!("刷新 vault.meta.json 及其备份失败: {e}")),
            Ok(None) => {}
        }

        // First retry physically deleting any leftover pending_purge_blobs
        let mut pending_purge_cleaned = 0usize;
        let mut pending_purge_remaining_list: Vec<String> = Vec::new();
        for bid in pending_purge_list {
            let p = final_blob_path(&blobs_dir, &bid);
            if !p.exists() || std::fs::remove_file(&p).is_ok() {
                pending_purge_cleaned += 1;
            } else {
                pending_purge_remaining_list.push(bid);
            }
        }
        let pending_purge_remaining = pending_purge_remaining_list.len();

        let scan_dir = blobs_dir.clone();
        let cancel_bg = cancel_flag.clone();
        let activity_bg = self.last_activity.clone();
        let scan_outcome = tokio::task::spawn_blocking(move || {
            let mut healthy = 0usize;
            let mut broken = Vec::new();
            let mut completed_bytes = 0u64;
            let mut last_emit = Instant::now();
            let mut last_touch = Instant::now();
            let mut cancelled = false;
            let mut completed_files = 0usize;

            for (idx, (name, blob_id, file_size)) in indexed_files.iter().enumerate() {
                if cancel_bg.load(Ordering::Relaxed) {
                    cancelled = true;
                    break;
                }
                if last_touch.elapsed() >= Duration::from_secs(2) {
                    activity_bg.store(now_unix(), Ordering::Relaxed);
                    last_touch = Instant::now();
                }

                // Emit file-start progress when throttled window elapsed or on first file
                if idx == 0 || last_emit.elapsed() >= Duration::from_millis(80) {
                    on_progress(HealthCheckProgress {
                        deep,
                        phase: "verifying".to_string(),
                        current_name: name.clone(),
                        completed_files: idx,
                        total_files,
                        processed_bytes: completed_bytes.min(total_bytes),
                        total_bytes,
                        corrupt_count: broken.len(),
                    });
                    last_emit = Instant::now();
                }

                let p = scan_dir.join(format!("{blob_id}.vblob"));
                let file_ok = if deep {
                    let mut in_file_bytes = 0u64;
                    match verify_blob_full_aead_with_progress(
                        &p,
                        &file_wrap_key,
                        &cancel_bg,
                        |chunk_n| {
                            in_file_bytes = in_file_bytes.saturating_add(chunk_n);
                            if last_touch.elapsed() >= Duration::from_secs(2) {
                                activity_bg.store(now_unix(), Ordering::Relaxed);
                                last_touch = Instant::now();
                            }
                            if last_emit.elapsed() >= Duration::from_millis(80) {
                                on_progress(HealthCheckProgress {
                                    deep,
                                    phase: "verifying".to_string(),
                                    current_name: name.clone(),
                                    completed_files: idx,
                                    total_files,
                                    processed_bytes: completed_bytes
                                        .saturating_add(in_file_bytes)
                                        .min(total_bytes),
                                    total_bytes,
                                    corrupt_count: broken.len(),
                                });
                                last_emit = Instant::now();
                            }
                        },
                    ) {
                        Ok(_) => true,
                        Err(VaultError::Cancelled(_)) => {
                            cancelled = true;
                            break;
                        }
                        Err(_) => false,
                    }
                } else {
                    open_blob_header(&p, &file_wrap_key).is_ok()
                };

                if file_ok {
                    healthy += 1;
                } else {
                    broken.push(name.clone());
                }
                completed_files = idx + 1;
                completed_bytes = completed_bytes.saturating_add(*file_size);

                if completed_files == total_files
                    || last_emit.elapsed() >= Duration::from_millis(80)
                {
                    on_progress(HealthCheckProgress {
                        deep,
                        phase: "verifying".to_string(),
                        current_name: name.clone(),
                        completed_files,
                        total_files,
                        processed_bytes: completed_bytes.min(total_bytes),
                        total_bytes,
                        corrupt_count: broken.len(),
                    });
                    last_emit = Instant::now();
                }
            }

            if cancelled || cancel_bg.load(Ordering::Relaxed) {
                on_progress(HealthCheckProgress {
                    deep,
                    phase: "cancelled".to_string(),
                    current_name: String::new(),
                    completed_files,
                    total_files,
                    processed_bytes: completed_bytes.min(total_bytes),
                    total_bytes,
                    corrupt_count: broken.len(),
                });
                return (
                    true,
                    completed_files,
                    completed_bytes,
                    healthy,
                    broken,
                    Vec::new(),
                    on_progress,
                );
            }

            on_progress(HealthCheckProgress {
                deep,
                phase: "salvaging".to_string(),
                current_name: "正在扫描未索引孤儿密文...".to_string(),
                completed_files: total_files,
                total_files,
                processed_bytes: total_bytes,
                total_bytes,
                corrupt_count: broken.len(),
            });

            // Scan ONLY finalized `.vblob` files (never `.vblob.staging` or `.vblob.tmp`!)
            let mut orphans: Vec<(String, u64, String, String, String)> = Vec::new();
            if let Ok(entries) = std::fs::read_dir(&scan_dir) {
                for entry in entries.flatten() {
                    if cancel_bg.load(Ordering::Relaxed) {
                        cancelled = true;
                        break;
                    }
                    let path = entry.path();
                    if path.extension().and_then(|s| s.to_str()) != Some("vblob") {
                        continue;
                    }
                    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    if referenced_blobs.contains(stem) {
                        continue;
                    }
                    if let Ok(header) = open_blob_header(&path, &file_wrap_key) {
                        // Peek up to first 512 bytes in memory to sniff real file extension
                        let mut sample = Vec::new();
                        if header.plaintext_len > 0 {
                            let peek_end = (header.plaintext_len - 1).min(511);
                            if let Ok(mut rdr) =
                                BlobRangeReader::open(path.clone(), header.clone(), 0, peek_end)
                            {
                                if let Ok(Some(bytes)) = rdr.next_bytes() {
                                    sample.extend_from_slice(&bytes);
                                }
                            }
                        }
                        let (ext, mime) = sniff_magic_extension(&sample);

                        // Distinguish suspected derived JPEG thumbnails (<= 480x360, <= 256 KiB)
                        let mut classification = if ext == "bin" {
                            "unknown".to_string()
                        } else {
                            "candidate".to_string()
                        };
                        if ext == "jpg"
                            && header.plaintext_len > 0
                            && header.plaintext_len <= 256 * 1024
                        {
                            if let Ok(raw_img) =
                                decrypt_all_to_vec(&path, &file_wrap_key, 256 * 1024)
                            {
                                if let Ok(reader) =
                                    image::ImageReader::new(std::io::Cursor::new(&raw_img))
                                        .with_guessed_format()
                                {
                                    if let Ok((w, h)) = reader.into_dimensions() {
                                        if w > 0 && h > 0 && w <= 480 && h <= 360 {
                                            classification = "suspected_thumbnail".to_string();
                                        }
                                    }
                                }
                            }
                        }

                        orphans.push((
                            stem.to_string(),
                            header.plaintext_len,
                            ext.to_string(),
                            mime.to_string(),
                            classification,
                        ));
                    }
                }
            }

            if cancelled || cancel_bg.load(Ordering::Relaxed) {
                on_progress(HealthCheckProgress {
                    deep,
                    phase: "cancelled".to_string(),
                    current_name: String::new(),
                    completed_files,
                    total_files,
                    processed_bytes: completed_bytes.min(total_bytes),
                    total_bytes,
                    corrupt_count: broken.len(),
                });
            }

            (
                cancelled,
                completed_files,
                completed_bytes,
                healthy,
                broken,
                orphans,
                on_progress,
            )
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))?;

        let (
            was_cancelled,
            completed_before_cancel,
            _bytes_before_cancel,
            healthy_files,
            missing_or_corrupt_files,
            salvaged_raw,
            mut on_progress,
        ) = scan_outcome;

        if was_cancelled
            || cancel_flag.load(Ordering::SeqCst)
            || self.current_session_epoch() != captured_epoch
            || self.vault_dir() != dir
        {
            return Err(VaultError::Cancelled(format!(
                "已取消完整性校验（已核验 {completed_before_cancel} / {total_files} 个文件）"
            )));
        }

        on_progress(HealthCheckProgress {
            deep,
            phase: "backups".to_string(),
            current_name: "正在校验本地元数据与索引加密备份...".to_string(),
            completed_files: total_files,
            total_files,
            processed_bytes: total_bytes,
            total_bytes,
            corrupt_count: missing_or_corrupt_files.len(),
        });

        let mut salvaged_candidates: Vec<SalvagedCandidate> = Vec::new();
        let mut suspected_thumbnail_salvages = 0usize;
        let total_indexed_files;
        let current_revision;

        {
            let mut st = self.state.write().unwrap();
            let unlocked = match &mut *st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };

            let mut next_index = unlocked.index.clone();
            next_index.pending_purge_blobs = pending_purge_remaining_list;

            // Re-check current references right before committing so we NEVER create duplicate blob_ids
            let mut live_refs: HashSet<String> = HashSet::new();
            for f in &next_index.files {
                live_refs.insert(f.blob_id.clone());
                if let Some(ref tid) = f.thumb_blob_id {
                    live_refs.insert(tid.clone());
                }
            }
            let in_flight_now = self.in_flight_blobs.read().unwrap().clone();

            let filtered_orphans: Vec<_> = salvaged_raw
                .into_iter()
                .filter(|(bid, _, _, _, _)| {
                    !live_refs.contains(bid)
                        && !in_flight_now.contains(bid)
                        && !next_index.pending_purge_blobs.contains(bid)
                })
                .collect();

            if !filtered_orphans.is_empty() {
                let now = Utc::now();
                let mut names = Names::from_index(&next_index);
                let salvage_folder_id = if let Some(existing) =
                    next_index.folders.iter().find(|f| {
                        f.deleted_at.is_none()
                            && f.parent_id.is_none()
                            && f.name == "找回的加密文件"
                    }) {
                    existing.id.clone()
                } else {
                    let fid = Uuid::new_v4().to_string();
                    next_index.folders.push(FolderEntry {
                        id: fid.clone(),
                        parent_id: None,
                        name: names.claim(None, "找回的加密文件", EntryKind::Folder),
                        created_at: now,
                        updated_at: now,
                        deleted_at: None,
                        delete_batch_id: None,
                        pinned: false,
                    });
                    fid
                };

                for (i, (blob_id, size, ext, mime, classification)) in
                    filtered_orphans.into_iter().enumerate()
                {
                    let short_id = &blob_id[..blob_id.len().min(8)];
                    let is_thumb = classification == "suspected_thumbnail";
                    if is_thumb {
                        suspected_thumbnail_salvages += 1;
                    }
                    let name = if is_thumb {
                        format!("recovered_thumb_{}_{}.{}", i + 1, short_id, ext)
                    } else {
                        format!("recovered_{}_{}.{}", i + 1, short_id, ext)
                    };
                    let name = names.claim(Some(&salvage_folder_id), &name, EntryKind::File);
                    let kind = FileKind::classify(&name, &mime);
                    let mut tags = vec!["recovered".to_string()];
                    if is_thumb {
                        tags.push("suspected_thumbnail".to_string());
                    }
                    salvaged_candidates.push(SalvagedCandidate {
                        blob_id: blob_id.clone(),
                        assigned_name: name.clone(),
                        size,
                        classification,
                    });
                    next_index.files.push(FileEntry {
                        id: Uuid::new_v4().to_string(),
                        folder_id: Some(salvage_folder_id.clone()),
                        blob_id,
                        thumb_blob_id: None,
                        name,
                        mime_type: mime,
                        kind,
                        size,
                        created_at: now,
                        updated_at: now,
                        tags,
                        deleted_at: None,
                        delete_batch_id: None,
                    });
                }
            }

            // Always persist fresh index & encrypted backups during health check
            if let Some(w) = self.commit_index_change(unlocked, next_index)? {
                backup_warnings.push(w);
            }
            total_indexed_files = unlocked.index.files.len();
            current_revision = unlocked.index.revision;
        }

        let salvaged_count = salvaged_candidates.len();

        // Actually verify meta & index backups on disk (not just `.exists()`!)
        let [meta_bak1, _] = Self::meta_backup_paths(&dir);
        let meta_backup_ok = Self::try_load_meta_file(&meta_bak1)
            .map(|m| {
                m.vault_id == meta_clone.vault_id
                    && m.mk_ciphertext_b64 == meta_clone.mk_ciphertext_b64
                    && m.salt_b64 == meta_clone.salt_b64
            })
            .unwrap_or(false);
        if !meta_backup_ok && !backup_warnings.iter().any(|w| w.contains("meta")) {
            backup_warnings
                .push("元数据头备份 vault.meta.bak1.json 缺失或与当前头不一致".to_string());
        }

        let index_paths = Self::index_backup_paths(&dir);
        let mut index_backup_count = 0usize;
        let mut index_backup_up_to_date = false;
        for (i, p) in index_paths.iter().enumerate() {
            if let Ok(enc) = std::fs::read(p) {
                if let Ok(pt) = decrypt_index_bytes(&index_key, &enc) {
                    if let Ok(parsed) = serde_json::from_slice::<VaultIndex>(&pt) {
                        index_backup_count += 1;
                        if i == 0 && parsed.revision == current_revision {
                            index_backup_up_to_date = true;
                        }
                    }
                }
            }
        }
        if !index_backup_up_to_date
            && !backup_warnings
                .iter()
                .any(|w| w.contains("index.enc.bak1") || w.contains("索引备份"))
        {
            backup_warnings.push(
                "最新索引备份 index.enc.bak1 缺失、损坏或已过期（未同步至最新版本）".to_string(),
            );
        }

        *self.backup_warning.write().unwrap() = if backup_warnings.is_empty() {
            None
        } else {
            Some(backup_warnings.join("；"))
        };

        self.touch_activity();
        on_progress(HealthCheckProgress {
            deep,
            phase: "done".to_string(),
            current_name: String::new(),
            completed_files: total_files,
            total_files,
            processed_bytes: total_bytes,
            total_bytes,
            corrupt_count: missing_or_corrupt_files.len(),
        });
        Ok(VaultHealthReport {
            total_indexed_files,
            healthy_files: healthy_files + salvaged_count,
            missing_or_corrupt_files,
            salvaged_files: salvaged_count,
            meta_backup_ok,
            index_backup_count,
            index_backup_up_to_date,
            backup_warnings,
            deep_verified: deep,
            suspected_thumbnail_salvages,
            salvaged_candidates,
            pending_purge_cleaned,
            pending_purge_remaining,
        })
    }

    // ---------------- Session / Ticket / Rate-limit Helpers ----------------

    pub fn check_login_throttle(&self, client_ip: &str) -> VaultResult<()> {
        let map = self.login_throttles.read().unwrap();
        if let Some(entry) = map.get(client_ip) {
            if let Some(until) = entry.locked_until {
                let now = Instant::now();
                if until > now {
                    let secs = (until - now).as_secs().max(1);
                    return Err(VaultError::TooManyAttempts(secs));
                }
            }
        }
        Ok(())
    }

    pub fn record_login_failure(&self, client_ip: &str) {
        let mut map = self.login_throttles.write().unwrap();
        let entry = map.entry(client_ip.to_string()).or_insert(LoginThrottle {
            failures: 0,
            locked_until: None,
        });
        entry.failures += 1;
        if entry.failures >= 5 {
            let shift = (entry.failures - 5).min(5);
            let cooldown = (10u64 << shift).min(300);
            entry.locked_until = Some(Instant::now() + Duration::from_secs(cooldown));
        }
    }

    pub fn record_login_success(&self, client_ip: &str) {
        self.login_throttles.write().unwrap().remove(client_ip);
    }

    pub fn create_lan_session(&self, client_ip: String) -> String {
        self.create_lan_session_with_meta(client_ip, String::new())
    }

    pub fn create_lan_session_with_meta(&self, client_ip: String, user_agent: String) -> String {
        let token = random_token_hex(32);
        let session_id = format!("S-{}", random_token_hex(4).to_ascii_uppercase());
        let clean_ua: String = user_agent.trim().chars().take(256).collect();
        let (device_label, device_kind) = parse_user_agent_device(&clean_ua);
        let now = Instant::now();
        let now_utc = Utc::now();
        self.sessions.write().unwrap().insert(
            token.clone(),
            LanSession {
                session_id,
                client_ip,
                user_agent: clean_ua,
                device_label,
                device_kind,
                seen_cookie: false,
                seen_bearer: false,
                created_at_utc: now_utc,
                last_seen_utc: now_utc,
                created_at: now,
                last_seen: now,
                request_count: 1,
            },
        );
        self.touch_activity();
        token
    }

    pub fn validate_lan_session(&self, token: &str) -> bool {
        self.validate_lan_session_with_meta(token, None, true)
    }

    pub fn validate_lan_session_with_meta(
        &self,
        token: &str,
        user_agent: Option<&str>,
        via_cookie: bool,
    ) -> bool {
        if !self.is_unlocked() {
            return false;
        }
        let mut sessions = self.sessions.write().unwrap();
        if let Some(sess) = sessions.get_mut(token) {
            sess.last_seen = Instant::now();
            sess.last_seen_utc = Utc::now();
            sess.request_count = sess.request_count.saturating_add(1);
            if via_cookie {
                sess.seen_cookie = true;
            } else {
                sess.seen_bearer = true;
            }
            if sess.user_agent.is_empty() {
                if let Some(ua) = user_agent {
                    let clean_ua: String = ua.trim().chars().take(256).collect();
                    if !clean_ua.is_empty() {
                        let (label, kind) = parse_user_agent_device(&clean_ua);
                        sess.user_agent = clean_ua;
                        sess.device_label = label;
                        sess.device_kind = kind;
                    }
                }
            }
            self.touch_activity();
            true
        } else {
            false
        }
    }

    pub fn revoke_lan_session(&self, token: &str) {
        self.sessions.write().unwrap().remove(token);
        self.stream_tickets
            .write()
            .unwrap()
            .retain(|_, v| v.lan_session_token.as_deref() != Some(token));
    }

    pub fn revoke_lan_session_by_id(&self, session_id: &str) -> bool {
        let matched_token = {
            let mut sessions = self.sessions.write().unwrap();
            let found = sessions
                .iter()
                .find(|(_, s)| s.session_id == session_id)
                .map(|(tok, _)| tok.clone());
            if let Some(ref tok) = found {
                sessions.remove(tok);
            }
            found
        };
        if let Some(tok) = matched_token {
            self.stream_tickets
                .write()
                .unwrap()
                .retain(|_, v| v.lan_session_token.as_deref() != Some(tok.as_str()));
            true
        } else {
            false
        }
    }

    pub fn revoke_all_lan_sessions(&self) {
        self.sessions.write().unwrap().clear();
        self.stream_tickets
            .write()
            .unwrap()
            .retain(|_, v| v.lan_session_token.is_none());
    }

    pub fn list_lan_sessions(&self) -> Vec<LanSessionInfo> {
        let now = Instant::now();
        let sessions = self.sessions.read().unwrap();
        let mut items: Vec<(Instant, LanSessionInfo)> = sessions
            .values()
            .map(|s| {
                let auth_mode = match (s.seen_cookie, s.seen_bearer) {
                    (true, true) => "Cookie / Bearer",
                    (false, true) => "Bearer 令牌",
                    _ => "HTTPS Cookie",
                }
                .to_string();
                let last_seen_secs_ago = now.saturating_duration_since(s.last_seen).as_secs();
                (
                    s.last_seen,
                    LanSessionInfo {
                        session_id: s.session_id.clone(),
                        client_ip: s.client_ip.clone(),
                        user_agent: s.user_agent.clone(),
                        device_label: s.device_label.clone(),
                        device_kind: s.device_kind.clone(),
                        auth_mode,
                        created_at: s.created_at_utc,
                        last_seen_at: s.last_seen_utc,
                        last_seen_secs_ago,
                        request_count: s.request_count,
                    },
                )
            })
            .collect();
        items.sort_by_key(|(ts, _)| std::cmp::Reverse(*ts));
        items.into_iter().map(|(_, info)| info).collect()
    }

    pub fn active_lan_session_count(&self) -> usize {
        self.sessions.read().unwrap().len()
    }

    pub fn issue_stream_ticket(&self, file_id: &str) -> VaultResult<String> {
        if !self.is_unlocked() {
            return Err(VaultError::Locked);
        }
        // Confirm file exists
        {
            let st = self.state.read().unwrap();
            match &*st {
                VaultState::Unlocked { unlocked, .. } => {
                    if !unlocked.index.files.iter().any(|f| f.id == file_id) {
                        return Err(VaultError::NotFound(file_id.to_string()));
                    }
                }
                _ => return Err(VaultError::Locked),
            }
        }
        let now = Instant::now();
        {
            let mut tickets = self.stream_tickets.write().unwrap();
            // Reuse existing valid local ticket for the same file_id (prevents map bloat when scrolling thousands of thumbs)
            if let Some((existing_tok, _)) = tickets.iter().find(|(_, t)| {
                t.lan_session_token.is_none()
                    && t.file_id == file_id
                    && t.expires_at > now + Duration::from_secs(300)
            }) {
                let reused = existing_tok.clone();
                drop(tickets);
                self.touch_activity();
                return Ok(reused);
            }
            if tickets.len() > 4096 {
                tickets.retain(|_, v| v.expires_at > now);
            }
            let ticket = random_token_hex(32);
            tickets.insert(
                ticket.clone(),
                StreamTicket {
                    file_id: file_id.to_string(),
                    expires_at: now + Duration::from_secs(4 * 3600),
                    lan_session_token: None,
                },
            );
            drop(tickets);
            self.touch_activity();
            Ok(ticket)
        }
    }

    pub fn issue_lan_stream_ticket(
        &self,
        file_id: &str,
        lan_session_token: &str,
    ) -> VaultResult<String> {
        if !self.is_unlocked() {
            return Err(VaultError::Locked);
        }
        if !self.validate_lan_session(lan_session_token) {
            return Err(VaultError::Unauthorized);
        }
        // Confirm file exists
        {
            let st = self.state.read().unwrap();
            match &*st {
                VaultState::Unlocked { unlocked, .. } => {
                    if !unlocked.index.files.iter().any(|f| f.id == file_id) {
                        return Err(VaultError::NotFound(file_id.to_string()));
                    }
                }
                _ => return Err(VaultError::Locked),
            }
        }
        let now = Instant::now();
        {
            let mut tickets = self.stream_tickets.write().unwrap();
            if let Some((existing_tok, _)) = tickets.iter().find(|(_, t)| {
                t.lan_session_token.as_deref() == Some(lan_session_token)
                    && t.file_id == file_id
                    && t.expires_at > now + Duration::from_secs(180)
            }) {
                let reused = existing_tok.clone();
                drop(tickets);
                self.touch_activity();
                return Ok(reused);
            }
            if tickets.len() > 4096 {
                tickets.retain(|_, v| v.expires_at > now);
            }
            let ticket = random_token_hex(32);
            tickets.insert(
                ticket.clone(),
                StreamTicket {
                    file_id: file_id.to_string(),
                    expires_at: now + Duration::from_secs(15 * 60),
                    lan_session_token: Some(lan_session_token.to_string()),
                },
            );
            drop(tickets);
            self.touch_activity();
            Ok(ticket)
        }
    }

    pub fn validate_stream_ticket(&self, ticket: &str, file_id: &str) -> bool {
        if !self.is_unlocked() {
            return false;
        }
        let tickets = self.stream_tickets.read().unwrap();
        if let Some(t) = tickets.get(ticket) {
            if t.lan_session_token.is_none()
                && t.file_id == file_id
                && Instant::now() < t.expires_at
            {
                self.touch_activity();
                return true;
            }
        }
        false
    }

    pub fn validate_lan_stream_ticket(&self, ticket: &str, file_id: &str) -> bool {
        if !self.is_unlocked() {
            return false;
        }
        let bound_session = {
            let tickets = self.stream_tickets.read().unwrap();
            match tickets.get(ticket) {
                Some(t)
                    if t.file_id == file_id
                        && Instant::now() < t.expires_at
                        && t.lan_session_token.is_some() =>
                {
                    t.lan_session_token.clone()
                }
                _ => None,
            }
        };
        if let Some(sess_tok) = bound_session {
            return self.validate_lan_session(&sess_tok);
        }
        false
    }

    fn prune_expired_tickets(&self) {
        let now = Instant::now();
        self.stream_tickets
            .write()
            .unwrap()
            .retain(|_, v| v.expires_at > now);
    }

    // ---------------- Index Persistence Helper (Transactional Copy-on-Write + Cross-Instance Lock) ----------------

    /// Atomically persists `candidate` to `index.enc` under a cross-instance directory lock and
    /// optimistic disk hash check. In-memory `unlocked.index` is ONLY swapped AFTER disk write succeeds!
    fn commit_index_change(
        &self,
        unlocked: &mut UnlockedVault,
        candidate: VaultIndex,
    ) -> VaultResult<Option<String>> {
        let warning = self.persist_index_change(unlocked, candidate)?;
        unlocked.min_cursor_revision = unlocked.index.revision;
        Ok(warning)
    }

    /// Called directly only for thumbnail writes that preserve membership and order.
    fn persist_index_change(
        &self,
        unlocked: &mut UnlockedVault,
        mut candidate: VaultIndex,
    ) -> VaultResult<Option<String>> {
        let dir = self.vault_dir();
        let _dir_lock = VaultDirLock::acquire(&dir)?;

        // Cross-instance optimistic concurrency check: reject overwriting newer disk commits!
        let primary = Self::index_path(&dir);
        if primary.exists() {
            if let Ok(disk_bytes) = std::fs::read(&primary) {
                let disk_sha = sha256_bytes(&disk_bytes);
                if unlocked.disk_index_sha256 != [0u8; 32] && disk_sha != unlocked.disk_index_sha256
                {
                    return Err(VaultError::Conflict(
                        "检测到保险箱索引已被另一个实例修改，为防止覆盖已有数据已拒绝写入，请重新加载保险箱后再试"
                            .to_string(),
                    ));
                }
            }
        }

        candidate.revision = candidate.revision.saturating_add(1);
        let json =
            serde_json::to_vec(&candidate).map_err(|e| VaultError::Internal(e.to_string()))?;
        let enc = encrypt_index_bytes(&unlocked.keys.index_key, &json)?;
        let backup_warn = Self::persist_index_bytes_with_backups(&dir, &enc)?;

        unlocked.disk_index_sha256 = sha256_bytes(&enc);
        unlocked.index = candidate;
        *self.backup_warning.write().unwrap() = backup_warn.clone();
        Ok(backup_warn)
    }

    fn current_session_epoch(&self) -> u64 {
        self.session_epoch.load(Ordering::SeqCst)
    }

    fn register_in_flight_blob(&self, blob_id: &str) {
        self.in_flight_blobs
            .write()
            .unwrap()
            .insert(blob_id.to_string());
    }

    fn unregister_in_flight_blobs(&self, blob_ids: &[String]) {
        if blob_ids.is_empty() {
            return;
        }
        let mut set = self.in_flight_blobs.write().unwrap();
        for id in blob_ids {
            set.remove(id);
        }
    }

    /// Returns only those blob IDs in `candidates` that have ZERO remaining references in `remaining_files`.
    fn filter_unreferenced_blobs(
        candidates: &[String],
        remaining_files: &[FileEntry],
    ) -> Vec<String> {
        let mut still_referenced: HashSet<&str> = HashSet::new();
        for f in remaining_files {
            still_referenced.insert(f.blob_id.as_str());
            if let Some(ref tid) = f.thumb_blob_id {
                still_referenced.insert(tid.as_str());
            }
        }
        let mut seen: HashSet<&str> = HashSet::new();
        let mut unref = Vec::new();
        for bid in candidates {
            if !still_referenced.contains(bid.as_str()) && seen.insert(bid.as_str()) {
                unref.push(bid.clone());
            }
        }
        unref
    }

    fn copy_file_wrap_key(&self) -> VaultResult<Zeroizing<[u8; 32]>> {
        let st = self.state.read().unwrap();
        match &*st {
            VaultState::Unlocked { unlocked, .. } => {
                Ok(Zeroizing::new(*unlocked.keys.file_wrap_key))
            }
            VaultState::Locked(_) | VaultState::HeaderMissing => Err(VaultError::Locked),
            VaultState::Uninitialized => Err(VaultError::Uninitialized),
        }
    }

    // ---------------- Querying ----------------

    pub fn list_contents(
        &self,
        folder_id: Option<&str>,
        kind_filter: Option<FileKind>,
        search: Option<&str>,
    ) -> VaultResult<ListingResponse> {
        self.touch_activity();
        let st = self.state.read().unwrap();
        let unlocked = match &*st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let meta = self.get_or_build_listing_meta(&unlocked.index);
        Ok(listing::query_legacy_listing(
            &unlocked.index,
            &meta,
            folder_id,
            kind_filter,
            search,
        ))
    }

    pub fn list_contents_paged(
        &self,
        query: &PagedListingQuery,
    ) -> VaultResult<PagedListingResponse> {
        self.touch_activity();
        let st = self.state.read().unwrap();
        let unlocked = match &*st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let meta = self.get_or_build_listing_meta(&unlocked.index);
        Ok(listing::query_paged_listing_since(
            &unlocked.index,
            &meta,
            query,
            unlocked.min_cursor_revision,
        ))
    }

    pub fn get_file_entry(&self, file_id: &str) -> VaultResult<FileEntry> {
        self.touch_activity();
        let st = self.state.read().unwrap();
        match &*st {
            VaultState::Unlocked { unlocked, .. } => unlocked
                .index
                .files
                .iter()
                .find(|f| f.id == file_id)
                .cloned()
                .ok_or_else(|| VaultError::NotFound(file_id.to_string())),
            VaultState::Locked(_) | VaultState::HeaderMissing => Err(VaultError::Locked),
            VaultState::Uninitialized => Err(VaultError::Uninitialized),
        }
    }

    // ---------------- Folder Mutations ----------------

    pub async fn create_folder(
        &self,
        name: &str,
        parent_id: Option<String>,
    ) -> VaultResult<FolderEntry> {
        let clean_name = sanitize_name(name)?;
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        if let Some(ref pid) = parent_id {
            if !unlocked
                .index
                .folders
                .iter()
                .any(|f| &f.id == pid && f.deleted_at.is_none())
            {
                return Err(VaultError::NotFound(format!("父目录 {pid}")));
            }
        }

        names::check_available(&unlocked.index, parent_id.as_deref(), &clean_name, None)?;
        let now = Utc::now();
        let entry = FolderEntry {
            id: Uuid::new_v4().to_string(),
            parent_id,
            name: clean_name,
            created_at: now,
            updated_at: now,
            deleted_at: None,
            delete_batch_id: None,
            pinned: false,
        };
        let mut next_index = unlocked.index.clone();
        next_index.folders.push(entry.clone());
        self.commit_index_change(unlocked, next_index)?;
        self.touch_activity();
        Ok(entry)
    }

    fn read_index<T>(&self, read: impl FnOnce(&VaultIndex) -> T) -> VaultResult<T> {
        let st = self.state.read().unwrap();
        match &*st {
            VaultState::Unlocked { unlocked, .. } => Ok(read(&unlocked.index)),
            VaultState::Locked(_) | VaultState::HeaderMissing => Err(VaultError::Locked),
            VaultState::Uninitialized => Err(VaultError::Uninitialized),
        }
    }

    pub fn preview_name_repairs(&self) -> VaultResult<Vec<RenameChange>> {
        self.touch_activity();
        self.read_index(names::repair_plan)
    }

    pub fn preview_rename(&self, changes: &[RenameChange]) -> VaultResult<Vec<RenameIssue>> {
        self.touch_activity();
        self.read_index(|index| names::check_renames(index, changes))
    }

    pub async fn batch_rename(&self, changes: &[RenameChange], repair: bool) -> VaultResult<usize> {
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };
        if repair {
            if names::repair_plan(&unlocked.index) != changes {
                return Err(VaultError::Conflict("重名列表已变化，请重新预览".into()));
            }
        } else if !names::check_renames(&unlocked.index, changes).is_empty() {
            return Err(VaultError::Conflict(
                "名称无效、冲突或项目已变化，请重新预览".into(),
            ));
        }
        let mut next = unlocked.index.clone();
        let affected = names::apply_renames(&mut next, changes, Utc::now());
        if affected > 0 {
            self.commit_index_change(unlocked, next)?;
        }
        self.touch_activity();
        Ok(affected)
    }

    pub async fn rename_folder(&self, folder_id: &str, new_name: &str) -> VaultResult<FolderEntry> {
        let clean_name = sanitize_name(new_name)?;
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let mut next_index = unlocked.index.clone();
        let folder = next_index
            .folders
            .iter_mut()
            .find(|f| f.id == folder_id && f.deleted_at.is_none())
            .ok_or_else(|| VaultError::NotFound(folder_id.to_string()))?;
        names::check_available(
            &unlocked.index,
            folder.parent_id.as_deref(),
            &clean_name,
            Some((EntryKind::Folder, folder_id)),
        )?;
        folder.name = clean_name;
        folder.updated_at = Utc::now();
        let updated = folder.clone();
        self.commit_index_change(unlocked, next_index)?;
        self.touch_activity();
        Ok(updated)
    }

    pub async fn set_folder_pinned(
        &self,
        folder_id: &str,
        pinned: bool,
    ) -> VaultResult<FolderEntry> {
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let mut next_index = unlocked.index.clone();
        let folder = next_index
            .folders
            .iter_mut()
            .find(|f| f.id == folder_id && f.deleted_at.is_none())
            .ok_or_else(|| VaultError::NotFound(folder_id.to_string()))?;
        folder.pinned = pinned;
        let updated = folder.clone();
        self.commit_index_change(unlocked, next_index)?;
        self.touch_activity();
        Ok(updated)
    }

    /// Soft-deletes a folder and its entire subtree into the encrypted Recycle Bin.
    /// Stamps a shared `delete_batch_id` ONLY on items newly deleted in this operation so
    /// restoring this folder later will NOT unexpectedly resurrect earlier independently-deleted items.
    pub async fn delete_folder(&self, folder_id: &str) -> VaultResult<usize> {
        let _guard = self.io_mutex.lock().await;
        let trashed_files: usize;

        {
            let mut st = self.state.write().unwrap();
            let unlocked = match &mut *st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };

            let plan = trash::plan_soft_delete_folder(
                &unlocked.index,
                folder_id,
                Utc::now(),
                Uuid::new_v4().to_string(),
            )?;
            trashed_files = plan.trashed_files;
            self.commit_index_change(unlocked, plan.next_index)?;
        }

        self.touch_activity();
        Ok(trashed_files)
    }

    // ---------------- File Mutations & Streaming ----------------

    pub async fn import_from_reader<R: Read + Send + 'static>(
        &self,
        reader: R,
        filename: &str,
        folder_id: Option<String>,
        mime_override: Option<String>,
    ) -> VaultResult<FileEntry> {
        self.write_new_file(reader, filename, folder_id, mime_override, true)
            .await
    }

    async fn write_new_file<R: Read + Send + 'static>(
        &self,
        reader: R,
        filename: &str,
        folder_id: Option<String>,
        mime_override: Option<String>,
        auto_number: bool,
    ) -> VaultResult<FileEntry> {
        let clean_name = sanitize_name(filename)?;
        let captured_epoch = self.current_session_epoch();
        let captured_dir = self.vault_dir();
        let file_wrap_key = self.copy_file_wrap_key()?;
        let blobs_dir = captured_dir.join("blobs");

        // Encrypt into staging file (invisible to orphan salvage until atomic commit!)
        let bdir_enc = blobs_dir.clone();
        let key_enc = Zeroizing::new(*file_wrap_key);
        let enc_info = tokio::task::spawn_blocking(move || {
            encrypt_stream_to_staging_blob(reader, &key_enc, &bdir_enc, true)
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;
        self.register_in_flight_blob(&enc_info.blob_id);

        let sample_opt =
            (!enc_info.header_sample.is_empty()).then_some(enc_info.header_sample.as_slice());
        let mime = mime_override
            .filter(|m| {
                !m.trim().is_empty()
                    && m != "application/octet-stream"
                    && !(clean_name.to_ascii_lowercase().ends_with(".ts")
                        && m.eq_ignore_ascii_case("video/mp2t")
                        && sample_opt
                            .map(|s| !crate::models::looks_like_mpeg_ts(s))
                            .unwrap_or(false))
            })
            .unwrap_or_else(|| detect_mime_with_sample(&clean_name, sample_opt));
        let kind = FileKind::classify_with_sample(&clean_name, &mime, sample_opt);

        // If importing an image (not SVG) or an audio file with embedded cover art, generate an encrypted staging thumbnail in RAM immediately!
        let mut generated_thumb_blob_id: Option<String> = None;
        if kind == FileKind::Image
            && !clean_name.to_ascii_lowercase().ends_with(".svg")
            && enc_info.plaintext_len > 0
            && enc_info.plaintext_len <= MAX_IMAGE_THUMB_SOURCE_BYTES
        {
            let staged_path = staging_blob_path(&blobs_dir, &enc_info.blob_id);
            let wrap_key = Zeroizing::new(*file_wrap_key);
            let thumbs_dir = blobs_dir.clone();
            if let Ok(Ok(Some(tid))) =
                tokio::task::spawn_blocking(move || -> VaultResult<Option<String>> {
                    let raw =
                        decrypt_all_to_vec(&staged_path, &wrap_key, MAX_IMAGE_THUMB_SOURCE_BYTES)?;
                    if let Some(jpeg) = generate_jpeg_thumbnail(&raw) {
                        let t_info = encrypt_stream_to_staging_blob(
                            std::io::Cursor::new(jpeg),
                            &wrap_key,
                            &thumbs_dir,
                            true,
                        )?;
                        return Ok(Some(t_info.blob_id));
                    }
                    Ok(None)
                })
                .await
            {
                self.register_in_flight_blob(&tid);
                generated_thumb_blob_id = Some(tid);
            }
        } else if kind == FileKind::Audio && enc_info.plaintext_len > 0 {
            let staged_path = staging_blob_path(&blobs_dir, &enc_info.blob_id);
            let wrap_key = Zeroizing::new(*file_wrap_key);
            let thumbs_dir = blobs_dir.clone();
            let media_engine = Arc::clone(&self.media_engine);
            if let Ok(Ok(Some(tid))) =
                tokio::task::spawn_blocking(move || -> VaultResult<Option<String>> {
                    let header = open_blob_header(&staged_path, &wrap_key)?;
                    if let Ok(extracted) =
                        media_engine.extract_audio_cover_and_tags(&staged_path, header, true)
                    {
                        if let Some(cover_bytes) = extracted.cover_bytes {
                            if let Some(jpeg) = generate_jpeg_thumbnail(&cover_bytes) {
                                let t_info = encrypt_stream_to_staging_blob(
                                    std::io::Cursor::new(jpeg),
                                    &wrap_key,
                                    &thumbs_dir,
                                    true,
                                )?;
                                return Ok(Some(t_info.blob_id));
                            }
                        }
                    }
                    Ok(None)
                })
                .await
            {
                self.register_in_flight_blob(&tid);
                generated_thumb_blob_id = Some(tid);
            }
        }

        let _guard = self.io_mutex.lock().await;
        let mut promoted_main = false;
        let mut promoted_thumb = false;

        let result = (|| -> VaultResult<FileEntry> {
            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                return Err(VaultError::Conflict(
                    "导入期间保险箱已切换或锁定，已取消提交".to_string(),
                ));
            }
            let mut st = self.state.write().unwrap();
            let unlocked = match &mut *st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };

            if let Some(ref fid) = folder_id {
                if !unlocked
                    .index
                    .folders
                    .iter()
                    .any(|f| &f.id == fid && f.deleted_at.is_none())
                {
                    return Err(VaultError::NotFound(format!("目标目录 {fid}")));
                }
            }

            let clean_name = if auto_number {
                Names::from_index(&unlocked.index).claim(
                    folder_id.as_deref(),
                    &clean_name,
                    EntryKind::File,
                )
            } else {
                names::check_available(&unlocked.index, folder_id.as_deref(), &clean_name, None)?;
                clean_name
            };
            let now = Utc::now();
            let entry = FileEntry {
                id: Uuid::new_v4().to_string(),
                folder_id,
                blob_id: enc_info.blob_id.clone(),
                thumb_blob_id: generated_thumb_blob_id.clone(),
                name: clean_name,
                mime_type: mime,
                kind,
                size: enc_info.plaintext_len,
                created_at: now,
                updated_at: now,
                tags: Vec::new(),
                deleted_at: None,
                delete_batch_id: None,
            };

            promote_staged_blob(&blobs_dir, &enc_info.blob_id)?;
            promoted_main = true;
            if let Some(ref tid) = generated_thumb_blob_id {
                promote_staged_blob(&blobs_dir, tid)?;
                promoted_thumb = true;
            }

            let mut next_index = unlocked.index.clone();
            next_index.files.push(entry.clone());
            self.commit_index_change(unlocked, next_index)?;
            Ok(entry)
        })();

        let mut in_flight_ids = vec![enc_info.blob_id.clone()];
        if let Some(ref tid) = generated_thumb_blob_id {
            in_flight_ids.push(tid.clone());
        }
        self.unregister_in_flight_blobs(&in_flight_ids);

        match result {
            Ok(entry) => {
                self.touch_activity();
                Ok(entry)
            }
            Err(e) => {
                if promoted_main {
                    let _ = std::fs::remove_file(final_blob_path(&blobs_dir, &enc_info.blob_id));
                } else {
                    cleanup_staged_blob(&blobs_dir, &enc_info.blob_id);
                }
                if let Some(tid) = generated_thumb_blob_id {
                    if promoted_thumb {
                        let _ = std::fs::remove_file(final_blob_path(&blobs_dir, &tid));
                    } else {
                        cleanup_staged_blob(&blobs_dir, &tid);
                    }
                }
                Err(e)
            }
        }
    }

    fn encrypt_local_file_staged(
        source_path: &Path,
        clean_name: &str,
        file_wrap_key: &[u8; 32],
        blobs_dir: &Path,
        fsync_blob: bool,
        media_engine: &dyn MediaEngine,
    ) -> VaultResult<StagedEncryptedFile> {
        let initial_mime = detect_mime(clean_name);
        let initial_kind = FileKind::classify(clean_name, &initial_mime);
        let file_len = std::fs::metadata(source_path)?.len();

        // Single-pass RAM path for raster images: read once, encrypt main blob + JPEG thumb to staging
        if initial_kind == FileKind::Image
            && !clean_name.to_ascii_lowercase().ends_with(".svg")
            && file_len > 0
            && file_len <= MAX_IMAGE_THUMB_SOURCE_BYTES
        {
            let raw = std::fs::read(source_path)?;
            let enc_info = encrypt_stream_to_staging_blob(
                std::io::Cursor::new(&raw),
                file_wrap_key,
                blobs_dir,
                fsync_blob,
            )?;
            let thumb_blob_id = generate_jpeg_thumbnail(&raw).and_then(|jpeg| {
                encrypt_stream_to_staging_blob(
                    std::io::Cursor::new(jpeg),
                    file_wrap_key,
                    blobs_dir,
                    fsync_blob,
                )
                .ok()
                .map(|t| t.blob_id)
            });
            return Ok((
                enc_info.blob_id,
                thumb_blob_id,
                initial_mime,
                initial_kind,
                enc_info.plaintext_len,
                enc_info.plaintext_sha256,
            ));
        }

        let file = File::open(source_path)?;
        let enc_info = encrypt_stream_to_staging_blob(file, file_wrap_key, blobs_dir, fsync_blob)?;
        let sample_opt =
            (!enc_info.header_sample.is_empty()).then_some(enc_info.header_sample.as_slice());
        let mime = detect_mime_with_sample(clean_name, sample_opt);
        let kind = FileKind::classify_with_sample(clean_name, &mime, sample_opt);
        let thumb_blob_id = if kind == FileKind::Audio && enc_info.plaintext_len > 0 {
            let staged_path = staging_blob_path(blobs_dir, &enc_info.blob_id);
            open_blob_header(&staged_path, file_wrap_key)
                .ok()
                .and_then(|hdr| {
                    media_engine
                        .extract_audio_cover_and_tags(&staged_path, hdr, true)
                        .ok()
                })
                .and_then(|ex| ex.cover_bytes)
                .and_then(|cover| generate_jpeg_thumbnail(&cover))
                .and_then(|jpeg| {
                    encrypt_stream_to_staging_blob(
                        std::io::Cursor::new(jpeg),
                        file_wrap_key,
                        blobs_dir,
                        fsync_blob,
                    )
                    .ok()
                    .map(|t| t.blob_id)
                })
        } else {
            None
        };
        Ok((
            enc_info.blob_id,
            thumb_blob_id,
            mime,
            kind,
            enc_info.plaintext_len,
            enc_info.plaintext_sha256,
        ))
    }

    pub async fn import_local_file(
        &self,
        source_path: PathBuf,
        folder_id: Option<String>,
        shred_source: bool,
    ) -> VaultResult<FileEntry> {
        let mut list = self
            .import_local_files_batch(vec![source_path], folder_id, shred_source)
            .await?;
        list.pop()
            .ok_or_else(|| VaultError::Internal("未能导入文件".to_string()))
    }

    fn reject_vault_self_path(&self, source_path: &Path) -> VaultResult<()> {
        let vault_root = self.vault_dir.read().unwrap().clone();
        let canon_vault = std::fs::canonicalize(&vault_root).unwrap_or(vault_root);
        let canon_src =
            std::fs::canonicalize(source_path).unwrap_or_else(|_| source_path.to_path_buf());
        if canon_src == canon_vault
            || canon_src.starts_with(&canon_vault)
            || canon_vault.starts_with(&canon_src)
        {
            return Err(VaultError::InvalidInput(
                "不能导入保险箱自身数据目录或其上级目录".to_string(),
            ));
        }
        Ok(())
    }

    /// High-throughput batch import for multiple local files with atomic staging, vault-epoch guard,
    /// target-folder validation, and post-commit verified source shredding.
    pub async fn import_local_files_batch(
        &self,
        paths: Vec<PathBuf>,
        folder_id: Option<String>,
        shred_source: bool,
    ) -> VaultResult<Vec<FileEntry>> {
        let summary = self
            .import_local_files_batch_detailed(paths, folder_id, shred_source, |_| {})
            .await?;
        Ok(summary.entries)
    }

    pub async fn import_local_files_batch_detailed<F>(
        &self,
        paths: Vec<PathBuf>,
        folder_id: Option<String>,
        shred_source: bool,
        mut on_progress: F,
    ) -> VaultResult<FilesImportSummary>
    where
        F: FnMut(ImportProgress),
    {
        if paths.is_empty() {
            return Ok(FilesImportSummary {
                entries: Vec::new(),
                shred_report: None,
            });
        }
        let captured_epoch = self.current_session_epoch();
        let captured_dir = self.vault_dir();
        let blobs_dir = captured_dir.join("blobs");

        // Validate vault unlocked & target folder active BEFORE touching disk!
        {
            let st = self.state.read().unwrap();
            let unlocked = match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };
            if let Some(ref fid) = folder_id {
                if !unlocked
                    .index
                    .folders
                    .iter()
                    .any(|f| &f.id == fid && f.deleted_at.is_none())
                {
                    return Err(VaultError::NotFound(format!("目标目录 {fid}")));
                }
            }
        }

        for p in &paths {
            self.reject_vault_self_path(p)?;
        }

        let (entries, shred_items, backup_had_warning) = self
            .import_local_files_internal(
                paths,
                folder_id,
                shred_source,
                captured_epoch,
                &captured_dir,
                &blobs_dir,
                &mut on_progress,
            )
            .await?;

        let shred_report = if shred_source {
            Some(
                self.execute_verified_shred_phase(
                    shred_items,
                    captured_epoch,
                    &captured_dir,
                    backup_had_warning,
                )
                .await,
            )
        } else {
            None
        };

        Ok(FilesImportSummary {
            entries,
            shred_report,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn import_local_files_internal<F>(
        &self,
        paths: Vec<PathBuf>,
        folder_id: Option<String>,
        shred_source: bool,
        captured_epoch: u64,
        captured_dir: &Path,
        blobs_dir: &Path,
        on_progress: &mut F,
    ) -> VaultResult<(Vec<FileEntry>, Vec<(PathBuf, u64, [u8; 32])>, bool)>
    where
        F: FnMut(ImportProgress),
    {
        const BATCH_COMMIT_SIZE: usize = 64;
        let file_wrap_key = self.copy_file_wrap_key()?;
        let total_files = paths.len();
        // Always fsync blobs when source files will be shredded after commit!
        let fsync_each = shred_source || total_files <= 2;

        let mut imported = Vec::with_capacity(total_files);
        let mut pending_entries: Vec<FileEntry> = Vec::new();
        let mut verified_shred_items: Vec<(PathBuf, u64, [u8; 32])> = Vec::new();
        let mut backup_had_warning = false;

        let cleanup_pending = |pending: &mut Vec<FileEntry>, bdir: &Path, mgr: &VaultManager| {
            let mut ids = Vec::new();
            for e in pending.drain(..) {
                cleanup_staged_blob(bdir, &e.blob_id);
                ids.push(e.blob_id);
                if let Some(tid) = e.thumb_blob_id {
                    cleanup_staged_blob(bdir, &tid);
                    ids.push(tid);
                }
            }
            mgr.unregister_in_flight_blobs(&ids);
        };

        for (idx, source_path) in paths.into_iter().enumerate() {
            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                cleanup_pending(&mut pending_entries, blobs_dir, self);
                return Err(VaultError::Conflict(
                    "导入期间保险箱已切换或锁定，操作已取消（未提交文件已清理，所有原文件均已保留）"
                        .to_string(),
                ));
            }

            let filename = match source_path.file_name().and_then(|n| n.to_str()) {
                Some(n) => n.to_string(),
                None => {
                    cleanup_pending(&mut pending_entries, blobs_dir, self);
                    return Err(VaultError::InvalidInput("无法解析源文件名".to_string()));
                }
            };
            let clean_name = match sanitize_name(&filename) {
                Ok(n) => n,
                Err(e) => {
                    cleanup_pending(&mut pending_entries, blobs_dir, self);
                    return Err(e);
                }
            };

            on_progress(ImportProgress {
                current_name: clean_name.clone(),
                completed_files: idx,
                total_files,
            });

            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                cleanup_pending(&mut pending_entries, blobs_dir, self);
                return Err(VaultError::Conflict(
                    "导入期间保险箱已切换或锁定，操作已取消（所有原文件均已保留）".to_string(),
                ));
            }

            let sp = source_path.clone();
            let cn = clean_name.clone();
            let key = Zeroizing::new(*file_wrap_key);
            let bdir = blobs_dir.to_path_buf();
            let media_engine = Arc::clone(&self.media_engine);

            let enc_res = tokio::task::spawn_blocking(move || {
                Self::encrypt_local_file_staged(
                    &sp,
                    &cn,
                    &key,
                    &bdir,
                    fsync_each,
                    media_engine.as_ref(),
                )
            })
            .await
            .map_err(|e| VaultError::Internal(e.to_string()));

            let (blob_id, thumb_blob_id, mime, kind, size, sha256) = match enc_res {
                Ok(Ok(v)) => v,
                Ok(Err(e)) => {
                    cleanup_pending(&mut pending_entries, blobs_dir, self);
                    return Err(e);
                }
                Err(e) => {
                    cleanup_pending(&mut pending_entries, blobs_dir, self);
                    return Err(e);
                }
            };

            self.register_in_flight_blob(&blob_id);
            if let Some(ref tid) = thumb_blob_id {
                self.register_in_flight_blob(tid);
            }

            let now = Utc::now();
            let entry = FileEntry {
                id: Uuid::new_v4().to_string(),
                folder_id: folder_id.clone(),
                blob_id,
                thumb_blob_id,
                name: clean_name,
                mime_type: mime,
                kind,
                size,
                created_at: now,
                updated_at: now,
                tags: Vec::new(),
                deleted_at: None,
                delete_batch_id: None,
            };
            pending_entries.push(entry);
            if shred_source {
                verified_shred_items.push((source_path, size, sha256));
            }

            // For non-shred bulk imports, checkpoint every 64 files; for shred_source, wait until ALL
            // files are encrypted & committed before shredding ANY source file!
            if !shred_source && pending_entries.len() >= BATCH_COMMIT_SIZE {
                let warn = self
                    .commit_staged_entries(
                        captured_epoch,
                        captured_dir,
                        blobs_dir,
                        &mut pending_entries,
                        Some(&mut imported),
                    )
                    .await?;
                if warn.is_some() {
                    backup_had_warning = true;
                }
            }
        }

        if !pending_entries.is_empty() {
            let warn = self
                .commit_staged_entries(
                    captured_epoch,
                    captured_dir,
                    blobs_dir,
                    &mut pending_entries,
                    Some(&mut imported),
                )
                .await?;
            if warn.is_some() {
                backup_had_warning = true;
            }
        }

        on_progress(ImportProgress {
            current_name: String::new(),
            completed_files: total_files,
            total_files,
        });
        Ok((imported, verified_shred_items, backup_had_warning))
    }

    async fn execute_verified_shred_phase(
        &self,
        items: Vec<(PathBuf, u64, [u8; 32])>,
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
        if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
            return ShredReport {
                requested: true,
                paused_reason: Some(
                    "保险箱已切换或锁定，已暂停清理源文件并保留全部原件".to_string(),
                ),
                ..Default::default()
            };
        }
        if backup_had_warning || self.backup_warning.read().unwrap().is_some() {
            return ShredReport {
                requested: true,
                paused_reason: Some(
                    "元数据冗余备份写入异常，为保障安全已自动暂停删除原文件，全部原件已保留"
                        .to_string(),
                ),
                ..Default::default()
            };
        }

        tokio::task::spawn_blocking(move || {
            let mut report = ShredReport {
                requested: true,
                ..Default::default()
            };
            for (path, expected_len, expected_sha256) in items {
                match verified_secure_delete_file(&path, expected_len, &expected_sha256) {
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

    /// Unified local import for arbitrary dropped/selected paths (single files, multiple files,
    /// single folders, multiple folders, or mixed files + folders in one operation).
    /// Automatically deduplicates overlapping parent-folder + child-file selections and defers
    /// source shredding until the entire batch succeeds cleanly.
    pub async fn import_local_paths<F>(
        &self,
        paths: Vec<PathBuf>,
        target_folder_id: Option<String>,
        shred_source: bool,
        mut on_progress: F,
    ) -> VaultResult<PathsImportSummary>
    where
        F: FnMut(ImportProgress),
    {
        if paths.is_empty() {
            return Ok(PathsImportSummary {
                files_imported: 0,
                folders_created: 0,
                total_bytes: 0,
                skipped: 0,
                shred_report: None,
            });
        }

        let captured_epoch = self.current_session_epoch();
        let captured_dir = self.vault_dir();
        let blobs_dir = captured_dir.join("blobs");

        // Validate vault unlocked and target folder exists before touching filesystem
        {
            let st = self.state.read().unwrap();
            let unlocked = match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };
            if let Some(ref pid) = target_folder_id {
                if !unlocked
                    .index
                    .folders
                    .iter()
                    .any(|f| &f.id == pid && f.deleted_at.is_none())
                {
                    return Err(VaultError::NotFound(format!("父目录 {pid}")));
                }
            }
        }

        let mut seen: HashSet<PathBuf> = HashSet::new();
        let mut raw_files: Vec<(PathBuf, PathBuf)> = Vec::new();
        let mut raw_dirs: Vec<(PathBuf, PathBuf)> = Vec::new();
        let mut skipped = 0usize;

        for path in paths {
            let canon = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if !seen.insert(canon.clone()) {
                continue;
            }
            self.reject_vault_self_path(&path)?;
            match std::fs::metadata(&path) {
                Ok(meta) if meta.is_file() => raw_files.push((path, canon)),
                Ok(meta) if meta.is_dir() => raw_dirs.push((path, canon)),
                _ => skipped += 1,
            }
        }

        // RV-024: Deduplicate nested directories & files already covered by another selected directory
        let canon_dirs: Vec<PathBuf> = raw_dirs.iter().map(|(_, c)| c.clone()).collect();
        let dir_paths: Vec<(PathBuf, PathBuf)> = raw_dirs
            .into_iter()
            .filter(|(_, c)| {
                !canon_dirs
                    .iter()
                    .any(|other| other != c && c.starts_with(other))
            })
            .collect();
        let top_canon_dirs: Vec<PathBuf> = dir_paths.iter().map(|(_, c)| c.clone()).collect();
        let file_paths: Vec<PathBuf> = raw_files
            .into_iter()
            .filter(|(_, c)| !top_canon_dirs.iter().any(|d| c.starts_with(d)))
            .map(|(orig, _)| orig)
            .collect();

        let mut files_imported = 0usize;
        let mut folders_created = 0usize;
        let mut total_bytes = 0u64;
        let mut all_shred_items: Vec<(PathBuf, u64, [u8; 32])> = Vec::new();
        let mut dirs_to_cleanup: Vec<PathBuf> = Vec::new();
        let mut backup_had_warning = false;

        if !file_paths.is_empty() {
            let (entries, shred_items, warn) = self
                .import_local_files_internal(
                    file_paths,
                    target_folder_id.clone(),
                    shred_source,
                    captured_epoch,
                    &captured_dir,
                    &blobs_dir,
                    &mut on_progress,
                )
                .await?;
            files_imported += entries.len();
            total_bytes += entries.iter().map(|e| e.size).sum::<u64>();
            all_shred_items.extend(shred_items);
            if warn {
                backup_had_warning = true;
            }
        }

        for (dir, _) in dir_paths {
            let (summary, shred_items, warn) = self
                .import_local_folder_internal(
                    dir.clone(),
                    target_folder_id.clone(),
                    shred_source,
                    captured_epoch,
                    &captured_dir,
                    &blobs_dir,
                    &mut on_progress,
                )
                .await?;
            files_imported += summary.files_imported;
            folders_created += summary.folders_created;
            total_bytes += summary.total_bytes;
            skipped += summary.skipped;
            all_shred_items.extend(shred_items);
            dirs_to_cleanup.push(dir);
            if warn {
                backup_had_warning = true;
            }
        }

        let shred_report = if shred_source {
            let report = self
                .execute_verified_shred_phase(
                    all_shred_items,
                    captured_epoch,
                    &captured_dir,
                    backup_had_warning,
                )
                .await;
            if report.skipped_changed.is_empty()
                && report.failed_paths.is_empty()
                && report.paused_reason.is_none()
            {
                let cleanup_dirs = dirs_to_cleanup;
                let _ = tokio::task::spawn_blocking(move || {
                    for d in cleanup_dirs {
                        remove_empty_dirs_recursive(&d);
                    }
                })
                .await;
            }
            Some(report)
        } else {
            None
        };

        Ok(PathsImportSummary {
            files_imported,
            folders_created,
            total_bytes,
            skipped,
            shred_report,
        })
    }

    async fn commit_staged_entries(
        &self,
        captured_epoch: u64,
        captured_dir: &Path,
        blobs_dir: &Path,
        pending: &mut Vec<FileEntry>,
        committed: Option<&mut Vec<FileEntry>>,
    ) -> VaultResult<Option<String>> {
        if pending.is_empty() {
            return Ok(None);
        }
        let _guard = self.io_mutex.lock().await;
        let mut promoted_ids: Vec<String> = Vec::new();
        let all_ids: Vec<String> = pending
            .iter()
            .flat_map(|e| std::iter::once(e.blob_id.clone()).chain(e.thumb_blob_id.clone()))
            .collect();

        let res = (|| -> VaultResult<Option<String>> {
            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                return Err(VaultError::Conflict(
                    "导入期间保险箱已切换或锁定，已阻止向新库写入索引".to_string(),
                ));
            }
            let mut st = self.state.write().unwrap();
            let unlocked = match &mut *st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };

            let active_folders: HashSet<&str> = unlocked
                .index
                .folders
                .iter()
                .filter(|f| f.deleted_at.is_none())
                .map(|f| f.id.as_str())
                .collect();
            for e in pending.iter() {
                if let Some(ref fid) = e.folder_id {
                    if !active_folders.contains(fid.as_str()) {
                        return Err(VaultError::NotFound(format!("目标目录 {fid}")));
                    }
                }
            }

            let existing_blobs: HashSet<&str> = unlocked
                .index
                .files
                .iter()
                .map(|f| f.blob_id.as_str())
                .collect();

            let mut next_index = unlocked.index.clone();
            let mut names = Names::from_index(&unlocked.index);
            for entry in pending.iter_mut() {
                if existing_blobs.contains(entry.blob_id.as_str()) {
                    return Err(VaultError::Conflict("加密文件标识冲突".into()));
                }
                entry.name = names.claim(entry.folder_id.as_deref(), &entry.name, EntryKind::File);
                promote_staged_blob(blobs_dir, &entry.blob_id)?;
                promoted_ids.push(entry.blob_id.clone());
                if let Some(ref tid) = entry.thumb_blob_id {
                    promote_staged_blob(blobs_dir, tid)?;
                    promoted_ids.push(tid.clone());
                }
                next_index.files.push(entry.clone());
            }

            self.commit_index_change(unlocked, next_index)
        })();

        self.unregister_in_flight_blobs(&all_ids);

        match res {
            Ok(warn) => {
                if let Some(out) = committed {
                    out.append(pending);
                }
                pending.clear();
                self.touch_activity();
                Ok(warn)
            }
            Err(e) => {
                // Roll back ALL promoted & remaining staged blobs cleanly — zero orphan blobs left!
                for bid in promoted_ids {
                    let _ = std::fs::remove_file(final_blob_path(blobs_dir, &bid));
                }
                for entry in pending.drain(..) {
                    cleanup_staged_blob(blobs_dir, &entry.blob_id);
                    if let Some(tid) = entry.thumb_blob_id {
                        cleanup_staged_blob(blobs_dir, &tid);
                    }
                }
                Err(e)
            }
        }
    }

    /// Finds or creates a nested chain of folders under `base_folder_id`.
    /// Returns `(leaf_folder_id, newly_created_count)`.
    pub async fn ensure_folder_path(
        &self,
        base_folder_id: Option<String>,
        segments: &[String],
    ) -> VaultResult<(Option<String>, usize)> {
        self.resolve_folder_path(base_folder_id, segments, None)
            .await
    }

    /// A multipart import must share newly allocated directories only within that request.
    #[cfg(feature = "http-server")]
    pub(crate) async fn upload_folder(
        &self,
        base: Option<String>,
        segments: &[String],
        cache: &mut HashMap<Vec<String>, String>,
    ) -> VaultResult<Option<String>> {
        if let Some(id) = cache.get(segments) {
            return Ok(Some(id.clone()));
        }
        self.resolve_folder_path(base, segments, Some(cache))
            .await
            .map(|(id, _)| id)
    }

    async fn resolve_folder_path(
        &self,
        base_folder_id: Option<String>,
        segments: &[String],
        mut batch: Option<&mut HashMap<Vec<String>, String>>,
    ) -> VaultResult<(Option<String>, usize)> {
        if segments.is_empty() {
            return Ok((base_folder_id, 0));
        }

        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let mut next_index = unlocked.index.clone();
        if let Some(ref pid) = base_folder_id {
            if !next_index
                .folders
                .iter()
                .any(|f| &f.id == pid && f.deleted_at.is_none())
            {
                return Err(VaultError::NotFound(format!("父目录 {pid}")));
            }
        }

        let mut current_parent = base_folder_id;
        let mut created = 0usize;

        let mut names = Names::from_index(&next_index);
        for (pos, raw_seg) in segments.iter().enumerate() {
            let clean = sanitize_name(raw_seg)?;
            let prefix = &segments[..=pos];
            let existing = if let Some(cache) = batch.as_deref() {
                cache.get(prefix).cloned()
            } else {
                next_index
                    .folders
                    .iter()
                    .find(|f| {
                        f.deleted_at.is_none()
                            && f.parent_id == current_parent
                            && names::key(&f.name) == names::key(&clean)
                    })
                    .map(|f| f.id.clone())
            };
            if let Some(id) = existing {
                moves::validate_target_folder(&next_index.folders, Some(&id))?;
                current_parent = Some(id);
            } else {
                if batch.is_none() {
                    names::check_available(&next_index, current_parent.as_deref(), &clean, None)?;
                }
                let id = add_import_directory(&mut next_index, &mut names, current_parent, &clean)?;
                if let Some(cache) = batch.as_deref_mut() {
                    cache.insert(prefix.to_vec(), id.clone());
                }
                current_parent = Some(id);
                created += 1;
            }
        }

        if created > 0 {
            self.commit_index_change(unlocked, next_index)?;
        }
        self.touch_activity();
        Ok((current_parent, created))
    }

    /// Recursively imports an entire local Windows directory into the vault, preserving nested
    /// subfolder structure, skipping symlinks and OS junk files (`Thumbs.db`, `desktop.ini`, `.DS_Store`).
    pub async fn import_local_folder<F>(
        &self,
        source_dir: PathBuf,
        parent_folder_id: Option<String>,
        shred_source: bool,
        mut on_progress: F,
    ) -> VaultResult<FolderImportSummary>
    where
        F: FnMut(ImportProgress),
    {
        let captured_epoch = self.current_session_epoch();
        let captured_dir = self.vault_dir();
        let blobs_dir = captured_dir.join("blobs");

        let (mut summary, shred_items, backup_had_warning) = self
            .import_local_folder_internal(
                source_dir.clone(),
                parent_folder_id,
                shred_source,
                captured_epoch,
                &captured_dir,
                &blobs_dir,
                &mut on_progress,
            )
            .await?;

        if shred_source {
            let report = self
                .execute_verified_shred_phase(
                    shred_items,
                    captured_epoch,
                    &captured_dir,
                    backup_had_warning,
                )
                .await;
            if report.skipped_changed.is_empty()
                && report.failed_paths.is_empty()
                && report.paused_reason.is_none()
            {
                let cleanup_dir = source_dir;
                let _ =
                    tokio::task::spawn_blocking(move || remove_empty_dirs_recursive(&cleanup_dir))
                        .await;
            }
            summary.shred_report = Some(report);
        }

        Ok(summary)
    }

    #[allow(clippy::too_many_arguments)]
    async fn import_local_folder_internal<F>(
        &self,
        source_dir: PathBuf,
        parent_folder_id: Option<String>,
        shred_source: bool,
        captured_epoch: u64,
        captured_dir: &Path,
        blobs_dir: &Path,
        on_progress: &mut F,
    ) -> VaultResult<(FolderImportSummary, Vec<(PathBuf, u64, [u8; 32])>, bool)>
    where
        F: FnMut(ImportProgress),
    {
        if !source_dir.is_dir() {
            return Err(VaultError::InvalidInput(
                "所选路径不是有效文件夹".to_string(),
            ));
        }
        self.reject_vault_self_path(&source_dir)?;

        let root_name = source_dir
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("导入的文件夹")
            .to_string();

        // Phase 1: Walk directory in blocking thread (collect relative subdirs & regular files)
        let walk_root = source_dir.clone();
        let (subdirs, files_to_import, skipped) =
            tokio::task::spawn_blocking(move || collect_directory_tree(&walk_root))
                .await
                .map_err(|e| VaultError::Internal(e.to_string()))??;

        let mut backup_had_warning = false;

        // Pre-create root folder AND all nested subdirectories in ONE single atomic index commit!
        let (root_folder_id, dir_id_map, folders_created) = {
            let _guard = self.io_mutex.lock().await;
            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                return Err(VaultError::Conflict(
                    "导入期间保险箱已切换或锁定，操作已取消（所有原文件已保留）".to_string(),
                ));
            }
            let mut st = self.state.write().unwrap();
            let unlocked = match &mut *st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };

            let mut next_index = unlocked.index.clone();
            if let Some(ref pid) = parent_folder_id {
                if !next_index
                    .folders
                    .iter()
                    .any(|f| &f.id == pid && f.deleted_at.is_none())
                {
                    return Err(VaultError::NotFound(format!("父目录 {pid}")));
                }
            }

            let mut names = Names::from_index(&next_index);
            let mut map: HashMap<Vec<String>, String> = HashMap::new();
            let root_id = add_import_directory(
                &mut next_index,
                &mut names,
                parent_folder_id.clone(),
                &root_name,
            )?;
            map.insert(Vec::new(), root_id.clone());
            for rel_segs in &subdirs {
                let mut parent = root_id.clone();
                let mut prefix = Vec::with_capacity(rel_segs.len());
                for seg in rel_segs {
                    prefix.push(seg.clone());
                    if let Some(cached) = map.get(&prefix) {
                        parent = cached.clone();
                    } else {
                        parent =
                            add_import_directory(&mut next_index, &mut names, Some(parent), seg)?;
                        map.insert(prefix.clone(), parent.clone());
                    }
                }
            }
            let created = map.len();

            if created > 0 && self.commit_index_change(unlocked, next_index)?.is_some() {
                backup_had_warning = true;
            }
            (root_id, map, created)
        };

        const BATCH_COMMIT_SIZE: usize = 64;
        let total_files = files_to_import.len();
        let file_wrap_key = self.copy_file_wrap_key()?;
        let fsync_each = shred_source;
        let mut files_imported = 0usize;
        let mut total_bytes = 0u64;
        let mut pending_entries: Vec<FileEntry> = Vec::with_capacity(BATCH_COMMIT_SIZE);
        let mut verified_shred_items: Vec<(PathBuf, u64, [u8; 32])> = Vec::new();

        let cleanup_pending = |pending: &mut Vec<FileEntry>, bdir: &Path, mgr: &VaultManager| {
            let mut ids = Vec::new();
            for e in pending.drain(..) {
                cleanup_staged_blob(bdir, &e.blob_id);
                ids.push(e.blob_id);
                if let Some(tid) = e.thumb_blob_id {
                    cleanup_staged_blob(bdir, &tid);
                    ids.push(tid);
                }
            }
            mgr.unregister_in_flight_blobs(&ids);
        };

        // Phase 2: Stream-encrypt every file to staging with epoch-checked batched commits.
        // NEVER shred any source file mid-batch!
        for (idx, (rel_dir_segs, file_path)) in files_to_import.into_iter().enumerate() {
            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                cleanup_pending(&mut pending_entries, blobs_dir, self);
                return Err(VaultError::Conflict(
                    "导入期间保险箱已切换或锁定，操作已取消（所有原文件均已保留）".to_string(),
                ));
            }

            let display_name = file_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .to_string();

            on_progress(ImportProgress {
                current_name: display_name.clone(),
                completed_files: idx,
                total_files,
            });

            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                cleanup_pending(&mut pending_entries, blobs_dir, self);
                return Err(VaultError::Conflict(
                    "导入期间保险箱已切换或锁定，操作已取消（所有原文件均已保留）".to_string(),
                ));
            }

            let clean_name = match sanitize_name(&display_name) {
                Ok(n) => n,
                Err(e) => {
                    cleanup_pending(&mut pending_entries, blobs_dir, self);
                    return Err(e);
                }
            };
            let target_fid = dir_id_map
                .get(&rel_dir_segs)
                .cloned()
                .unwrap_or_else(|| root_folder_id.clone());

            let sp = file_path.clone();
            let cn = clean_name.clone();
            let key = Zeroizing::new(*file_wrap_key);
            let bdir = blobs_dir.to_path_buf();
            let media_engine = Arc::clone(&self.media_engine);

            let enc_res = tokio::task::spawn_blocking(move || {
                Self::encrypt_local_file_staged(
                    &sp,
                    &cn,
                    &key,
                    &bdir,
                    fsync_each,
                    media_engine.as_ref(),
                )
            })
            .await
            .map_err(|e| VaultError::Internal(e.to_string()));

            let (blob_id, thumb_blob_id, mime, kind, size, sha256) = match enc_res {
                Ok(Ok(v)) => v,
                Ok(Err(e)) => {
                    // Clean up uncommitted staging blobs; commit nothing partial when shredding or flush?
                    // Zero orphan blobs left in blobs/ AND zero source files shredded!
                    cleanup_pending(&mut pending_entries, blobs_dir, self);
                    return Err(e);
                }
                Err(e) => {
                    cleanup_pending(&mut pending_entries, blobs_dir, self);
                    return Err(e);
                }
            };

            self.register_in_flight_blob(&blob_id);
            if let Some(ref tid) = thumb_blob_id {
                self.register_in_flight_blob(tid);
            }

            let now = Utc::now();
            pending_entries.push(FileEntry {
                id: Uuid::new_v4().to_string(),
                folder_id: Some(target_fid),
                blob_id,
                thumb_blob_id,
                name: clean_name,
                mime_type: mime,
                kind,
                size,
                created_at: now,
                updated_at: now,
                tags: Vec::new(),
                deleted_at: None,
                delete_batch_id: None,
            });
            if shred_source {
                verified_shred_items.push((file_path, size, sha256));
            }
            files_imported += 1;
            total_bytes += size;

            if pending_entries.len() >= BATCH_COMMIT_SIZE
                && self
                    .commit_staged_entries(
                        captured_epoch,
                        captured_dir,
                        blobs_dir,
                        &mut pending_entries,
                        None,
                    )
                    .await?
                    .is_some()
            {
                backup_had_warning = true;
            }
        }

        if !pending_entries.is_empty()
            && self
                .commit_staged_entries(
                    captured_epoch,
                    captured_dir,
                    blobs_dir,
                    &mut pending_entries,
                    None,
                )
                .await?
                .is_some()
        {
            backup_had_warning = true;
        }

        on_progress(ImportProgress {
            current_name: String::new(),
            completed_files: total_files,
            total_files,
        });

        let root_folder = {
            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                return Err(VaultError::Conflict(
                    "导入期间保险箱已切换或锁定".to_string(),
                ));
            }
            let st = self.state.read().unwrap();
            match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked
                    .index
                    .folders
                    .iter()
                    .find(|f| f.id == root_folder_id)
                    .cloned()
                    .ok_or_else(|| VaultError::NotFound(root_folder_id.clone()))?,
                _ => return Err(VaultError::Locked),
            }
        };

        Ok((
            FolderImportSummary {
                root_folder,
                folders_created,
                files_imported,
                total_bytes,
                skipped,
                shred_report: None,
            },
            verified_shred_items,
            backup_had_warning,
        ))
    }

    pub async fn create_text_file(
        &self,
        name: &str,
        folder_id: Option<String>,
        content: &str,
    ) -> VaultResult<FileEntry> {
        let mut clean = sanitize_name(name)?;
        if !clean.contains('.') && !crate::models::is_known_text_basename(&clean) {
            clean.push_str(".md");
        }
        if content.len() as u64 > MAX_TEXT_PREVIEW_BYTES {
            return Err(VaultError::InvalidInput(format!(
                "文本内容超出可编辑大小上限（最大 {} 字节，当前 {} 字节）",
                MAX_TEXT_PREVIEW_BYTES,
                content.len()
            )));
        }
        let cursor = std::io::Cursor::new(content.as_bytes().to_vec());
        self.write_new_file(cursor, &clean, folder_id, None, false)
            .await
    }

    pub async fn read_text_file_with_meta(&self, file_id: &str) -> VaultResult<TextReadResponse> {
        let entry = self.get_file_entry(file_id)?;
        let file_wrap_key = self.copy_file_wrap_key()?;
        let blob_path = self.blobs_dir().join(format!("{}.vblob", entry.blob_id));

        let bytes = tokio::task::spawn_blocking(move || {
            decrypt_all_to_vec(&blob_path, &file_wrap_key, MAX_TEXT_PREVIEW_BYTES)
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        let decoded = decode_text_bytes(&bytes);
        let editable = decoded.encoding.is_lossless_editable();
        self.touch_activity();
        Ok(TextReadResponse {
            content: decoded.content,
            encoding: decoded.encoding.label().to_string(),
            has_bom: decoded.encoding.has_bom(),
            editable,
            lossy: !editable,
            blob_id: entry.blob_id,
        })
    }

    pub async fn read_text_file(&self, file_id: &str) -> VaultResult<String> {
        Ok(self.read_text_file_with_meta(file_id).await?.content)
    }

    pub async fn update_text_file(&self, file_id: &str, content: &str) -> VaultResult<FileEntry> {
        self.update_text_file_checked(file_id, content, None).await
    }

    pub async fn update_text_file_checked(
        &self,
        file_id: &str,
        content: &str,
        expected_blob_id: Option<&str>,
    ) -> VaultResult<FileEntry> {
        let captured_epoch = self.current_session_epoch();
        let captured_dir = self.vault_dir();
        let blobs_dir = captured_dir.join("blobs");
        let file_wrap_key = self.copy_file_wrap_key()?;

        let original_entry = {
            let st = self.state.read().unwrap();
            let unlocked = match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };
            let entry = unlocked
                .index
                .files
                .iter()
                .find(|f| f.id == file_id && f.deleted_at.is_none())
                .cloned()
                .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;
            if let Some(exp) = expected_blob_id {
                if !exp.is_empty() && entry.blob_id != exp {
                    return Err(VaultError::Conflict(
                        "文件内容已被其他窗口或设备修改，为防止覆盖他人改动已阻止保存；请保留当前草稿并重新加载后再合并"
                            .to_string(),
                    ));
                }
            }
            entry
        };

        // Detect original encoding (UTF-8 / UTF-8 BOM / UTF-16 LE / UTF-16 BE / Unsupported)
        // so editing NEVER corrupts UTF-16 files or overwrites non-UTF-8 files lossily!
        let old_blob_path = final_blob_path(&blobs_dir, &original_entry.blob_id);
        let key_for_read = Zeroizing::new(*file_wrap_key);
        let content_owned = content.to_string();
        let bdir_for_enc = blobs_dir.clone();

        let enc_info = tokio::task::spawn_blocking(move || -> VaultResult<_> {
            let existing_raw =
                decrypt_all_to_vec(&old_blob_path, &key_for_read, MAX_TEXT_PREVIEW_BYTES)?;
            let detected = decode_text_bytes(&existing_raw);
            let encoded_bytes = encode_text_bytes(&content_owned, detected.encoding)?;
            if encoded_bytes.len() as u64 > MAX_TEXT_PREVIEW_BYTES {
                return Err(VaultError::InvalidInput(format!(
                    "保存后的文本超出可编辑大小上限（最大 {} 字节，当前 {} 字节）",
                    MAX_TEXT_PREVIEW_BYTES,
                    encoded_bytes.len()
                )));
            }
            encrypt_stream_to_staging_blob(
                std::io::Cursor::new(encoded_bytes),
                &key_for_read,
                &bdir_for_enc,
                true,
            )
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        self.register_in_flight_blob(&enc_info.blob_id);

        let _guard = self.io_mutex.lock().await;
        let mut old_blob_to_delete: Option<String> = None;
        let mut promoted_new = false;

        let res = (|| -> VaultResult<FileEntry> {
            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                return Err(VaultError::Conflict(
                    "保存期间保险箱已切换或锁定，修改未写入".to_string(),
                ));
            }
            let mut st = self.state.write().unwrap();
            let unlocked = match &mut *st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };

            let mut next_index = unlocked.index.clone();
            let file = next_index
                .files
                .iter_mut()
                .find(|f| f.id == file_id && f.deleted_at.is_none())
                .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;

            if let Some(exp) = expected_blob_id {
                if !exp.is_empty() && file.blob_id != exp {
                    return Err(VaultError::Conflict(
                        "文件内容已被其他窗口或设备修改，为防止覆盖他人改动已阻止保存；请保留当前草稿并重新加载后再合并"
                            .to_string(),
                    ));
                }
            }

            let prev_bid = std::mem::replace(&mut file.blob_id, enc_info.blob_id.clone());
            file.size = enc_info.plaintext_len;
            file.updated_at = Utc::now();
            let updated = file.clone();

            promote_staged_blob(&blobs_dir, &enc_info.blob_id)?;
            promoted_new = true;

            self.commit_index_change(unlocked, next_index)?;

            // Only unlink prev_bid if NO remaining file still references it
            let unref = Self::filter_unreferenced_blobs(&[prev_bid], &unlocked.index.files);
            old_blob_to_delete = unref.into_iter().next();
            Ok(updated)
        })();

        self.unregister_in_flight_blobs(std::slice::from_ref(&enc_info.blob_id));

        match res {
            Ok(entry) => {
                if let Some(old_id) = old_blob_to_delete {
                    let _ = std::fs::remove_file(final_blob_path(&blobs_dir, &old_id));
                }
                self.touch_activity();
                Ok(entry)
            }
            Err(e) => {
                if promoted_new {
                    let _ = std::fs::remove_file(final_blob_path(&blobs_dir, &enc_info.blob_id));
                } else {
                    cleanup_staged_blob(&blobs_dir, &enc_info.blob_id);
                }
                Err(e)
            }
        }
    }

    pub async fn rename_file(&self, file_id: &str, new_name: &str) -> VaultResult<FileEntry> {
        let clean_name = sanitize_name(new_name)?;
        // If renaming to `.ts`, peek first 512 bytes so MPEG-TS video vs TypeScript text matches import!
        let sample_opt: Option<Vec<u8>> = if clean_name.to_ascii_lowercase().ends_with(".ts") {
            if let (Ok(entry), Ok(wrap_key)) =
                (self.get_file_entry(file_id), self.copy_file_wrap_key())
            {
                let blob_path = self.blobs_dir().join(format!("{}.vblob", entry.blob_id));
                tokio::task::spawn_blocking(move || {
                    let header = open_blob_header(&blob_path, &wrap_key).ok()?;
                    if header.plaintext_len == 0 {
                        return Some(Vec::new());
                    }
                    let end = (header.plaintext_len - 1).min(511);
                    let mut rdr = BlobRangeReader::open(blob_path, header, 0, end).ok()?;
                    rdr.next_bytes().ok().flatten().map(|b| b.to_vec())
                })
                .await
                .ok()
                .flatten()
            } else {
                None
            }
        } else {
            None
        };

        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let mut next_index = unlocked.index.clone();
        let file = next_index
            .files
            .iter_mut()
            .find(|f| f.id == file_id && f.deleted_at.is_none())
            .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;

        names::check_available(
            &unlocked.index,
            file.folder_id.as_deref(),
            &clean_name,
            Some((EntryKind::File, file_id)),
        )?;
        let sample_slice = sample_opt.as_deref();
        file.name = clean_name.clone();
        file.mime_type = detect_mime_with_sample(&clean_name, sample_slice);
        file.kind = FileKind::classify_with_sample(&clean_name, &file.mime_type, sample_slice);
        file.updated_at = Utc::now();
        let updated = file.clone();

        self.commit_index_change(unlocked, next_index)?;
        self.touch_activity();
        Ok(updated)
    }

    pub async fn move_file(
        &self,
        file_id: &str,
        target_folder_id: Option<String>,
    ) -> VaultResult<FileEntry> {
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let updated = match moves::plan_single_file_move(
            &unlocked.index,
            file_id,
            target_folder_id,
            Utc::now(),
        )? {
            SingleMovePlan::Unchanged(existing) => existing,
            SingleMovePlan::Apply {
                next_index,
                updated,
            } => {
                self.commit_index_change(unlocked, next_index)?;
                updated
            }
        };
        self.touch_activity();
        Ok(updated)
    }

    /// Soft-deletes a single file into the encrypted Recycle Bin.
    pub async fn delete_file(&self, file_id: &str) -> VaultResult<()> {
        self.delete_file_if_current(file_id, None).await
    }

    /// A scan's manual review must still refer to the same revision at commit.
    pub async fn delete_file_if_current(
        &self,
        file_id: &str,
        revision: Option<u64>,
    ) -> VaultResult<()> {
        let _guard = self.io_mutex.lock().await;
        {
            let mut st = self.state.write().unwrap();
            let unlocked = match &mut *st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };

            if revision.is_some_and(|r| r != unlocked.min_cursor_revision) {
                return Err(duplicates::stale());
            }
            let next_index = trash::plan_soft_delete_file(
                &unlocked.index,
                file_id,
                Utc::now(),
                Uuid::new_v4().to_string(),
            )?;
            self.commit_index_change(unlocked, next_index)?;
        }

        self.touch_activity();
        Ok(())
    }

    // ---------------- Recycle Bin Operations ----------------

    pub fn list_trash(&self) -> VaultResult<TrashListingResponse> {
        self.list_trash_in_folder(None)
    }

    pub fn list_trash_in_folder(
        &self,
        folder_id: Option<&str>,
    ) -> VaultResult<TrashListingResponse> {
        self.touch_activity();
        let st = self.state.read().unwrap();
        let unlocked = match &*st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };
        trash::query_trash_listing(&unlocked.index, folder_id)
    }

    pub async fn restore_file(&self, file_id: &str) -> VaultResult<FileEntry> {
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let plan = trash::plan_restore_file(&unlocked.index, file_id, Utc::now())?;
        self.commit_index_change(unlocked, plan.next_index)?;
        self.touch_activity();
        Ok(plan.restored)
    }

    pub async fn restore_folder(&self, folder_id: &str) -> VaultResult<FolderEntry> {
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let plan = trash::plan_restore_folder(&unlocked.index, folder_id, Utc::now())?;
        self.commit_index_change(unlocked, plan.next_index)?;
        self.touch_activity();
        Ok(plan.restored)
    }

    /// Two-phase safe physical blob purge helper (RV-001 refcount + RV-008 pending_purge_blobs).
    /// Fails BEFORE committing index removal if any unreferenced blob is currently locked/in-use.
    fn execute_two_phase_purge(
        &self,
        blobs_dir: &Path,
        mut next_index: VaultIndex,
        removed_blob_candidates: &[String],
    ) -> VaultResult<()> {
        let unref_blobs =
            Self::filter_unreferenced_blobs(removed_blob_candidates, &next_index.files);

        // Phase 0: Pre-flight removability check so locked blobs fail fast without ghosting the entry!
        for bid in &unref_blobs {
            let p = final_blob_path(blobs_dir, bid);
            if let Err(e) = check_file_removable(&p) {
                return Err(VaultError::Io(std::io::Error::new(
                    e.kind(),
                    format!("底层密文文件 {bid}.vblob 正被占用或无法删除（{e}），请解除占用后重试"),
                )));
            }
        }

        // Phase 1: Record pending_purge_blobs + commit updated index atomically
        for bid in &unref_blobs {
            if !next_index.pending_purge_blobs.contains(bid) {
                next_index.pending_purge_blobs.push(bid.clone());
            }
        }
        {
            let mut st = self.state.write().unwrap();
            let unlocked = match &mut *st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };
            self.commit_index_change(unlocked, next_index)?;
        }

        if unref_blobs.is_empty() {
            return Ok(());
        }

        // Phase 2: Physically delete every unreferenced blob and clear completed tombstones
        let mut deleted_ids: HashSet<String> = HashSet::new();
        let mut failed_msgs: Vec<String> = Vec::new();
        for bid in &unref_blobs {
            let p = final_blob_path(blobs_dir, bid);
            if !p.exists() {
                deleted_ids.insert(bid.clone());
                continue;
            }
            match std::fs::remove_file(&p) {
                Ok(()) => {
                    deleted_ids.insert(bid.clone());
                }
                Err(e) => {
                    failed_msgs.push(format!("{bid}.vblob: {e}"));
                }
            }
        }

        if !deleted_ids.is_empty() {
            let mut st = self.state.write().unwrap();
            if let VaultState::Unlocked { unlocked, .. } = &mut *st {
                let mut cleaned_idx = unlocked.index.clone();
                cleaned_idx
                    .pending_purge_blobs
                    .retain(|id| !deleted_ids.contains(id));
                let _ = self.commit_index_change(unlocked, cleaned_idx);
            }
        }

        if !failed_msgs.is_empty() {
            return Err(VaultError::Io(std::io::Error::other(format!(
                "部分底层密文未能立即删除（已登记待清理并在下次体检/解锁时重试）：{}",
                failed_msgs.join("；")
            ))));
        }

        Ok(())
    }

    /// Permanently deletes a file (and its encrypted `.vblob` + thumbnail blob) from disk.
    pub async fn purge_file(&self, file_id: &str) -> VaultResult<()> {
        let _guard = self.io_mutex.lock().await;
        let blobs_dir = self.blobs_dir();
        let plan = {
            let st = self.state.read().unwrap();
            let unlocked = match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };
            trash::plan_purge_file(&unlocked.index, file_id)?
        };

        self.execute_two_phase_purge(&blobs_dir, plan.next_index, &plan.blob_candidates)?;
        self.touch_activity();
        Ok(())
    }

    /// Permanently deletes a trashed folder and all nested subfolders/files + their encrypted blobs.
    pub async fn purge_folder(&self, folder_id: &str) -> VaultResult<usize> {
        let _guard = self.io_mutex.lock().await;
        let blobs_dir = self.blobs_dir();

        let plan = {
            let st = self.state.read().unwrap();
            let unlocked = match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };
            trash::plan_purge_folder(&unlocked.index, folder_id)?
        };

        self.execute_two_phase_purge(&blobs_dir, plan.next_index, &plan.blob_candidates)?;
        self.touch_activity();
        Ok(plan.count)
    }

    /// Permanently empties the entire Recycle Bin, erasing all trashed files & folders and their blobs.
    pub async fn empty_trash(&self) -> VaultResult<usize> {
        let _guard = self.io_mutex.lock().await;
        let blobs_dir = self.blobs_dir();

        let plan = {
            let st = self.state.read().unwrap();
            let unlocked = match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };
            trash::plan_empty_trash(&unlocked.index)
        };

        if plan.changed {
            self.execute_two_phase_purge(&blobs_dir, plan.next_index, &plan.blob_candidates)?;
        }
        self.touch_activity();
        Ok(plan.count)
    }

    // ---------------- Atomic Batch Operations (Single Index Persist) ----------------

    /// Moves multiple active files to a target active folder (or root) in a single atomic index save.
    pub async fn batch_move_files(
        &self,
        file_ids: &[String],
        target_folder_id: Option<String>,
    ) -> VaultResult<usize> {
        self.batch_move_items(file_ids, &[], target_folder_id).await
    }

    pub async fn batch_move_items(
        &self,
        file_ids: &[String],
        folder_ids: &[String],
        target_folder_id: Option<String>,
    ) -> VaultResult<usize> {
        if file_ids.is_empty() && folder_ids.is_empty() {
            return Ok(0);
        }
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let moved = match moves::plan_batch_move(
            &unlocked.index,
            file_ids,
            folder_ids,
            target_folder_id,
            Utc::now(),
        )? {
            BatchMovePlan::NoOp => 0,
            BatchMovePlan::Apply { next_index, moved } => {
                self.commit_index_change(unlocked, next_index)?;
                moved
            }
        };
        self.touch_activity();
        Ok(moved)
    }

    /// Soft-deletes multiple active files and/or folders (including folder subtrees) into Recycle Bin
    /// in a single atomic index save.
    pub async fn batch_delete_items(
        &self,
        file_ids: &[String],
        folder_ids: &[String],
    ) -> VaultResult<usize> {
        if file_ids.is_empty() && folder_ids.is_empty() {
            return Ok(0);
        }
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let affected = match trash::plan_batch_delete(
            &unlocked.index,
            file_ids,
            folder_ids,
            Utc::now(),
            Uuid::new_v4().to_string(),
        ) {
            BatchMutationPlan::NoOp => 0,
            BatchMutationPlan::Apply {
                next_index,
                affected,
            } => {
                self.commit_index_change(unlocked, next_index)?;
                affected
            }
        };
        self.touch_activity();
        Ok(affected)
    }

    /// Restores multiple trashed folders and/or files from Recycle Bin in a single atomic index save.
    /// Respects deletion batches (RV-025) so restoring a folder does not restore earlier independently-deleted children.
    pub async fn batch_restore_items(
        &self,
        file_ids: &[String],
        folder_ids: &[String],
    ) -> VaultResult<usize> {
        if file_ids.is_empty() && folder_ids.is_empty() {
            return Ok(0);
        }
        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let unlocked = match &mut *st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };

        let restored =
            match trash::plan_batch_restore(&unlocked.index, file_ids, folder_ids, Utc::now()) {
                BatchMutationPlan::NoOp => 0,
                BatchMutationPlan::Apply {
                    next_index,
                    affected,
                } => {
                    self.commit_index_change(unlocked, next_index)?;
                    affected
                }
            };
        self.touch_activity();
        Ok(restored)
    }

    /// Permanently destroys multiple trashed files and/or trashed folders (+ nested blobs/thumbs)
    /// in a single atomic index save. Strictly refuses to purge any active (non-trashed) item.
    pub async fn batch_purge_items(
        &self,
        file_ids: &[String],
        folder_ids: &[String],
    ) -> VaultResult<usize> {
        if file_ids.is_empty() && folder_ids.is_empty() {
            return Ok(0);
        }
        let _guard = self.io_mutex.lock().await;
        let blobs_dir = self.blobs_dir();

        let plan = {
            let st = self.state.read().unwrap();
            let unlocked = match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };
            trash::plan_batch_purge(&unlocked.index, file_ids, folder_ids)
        };

        if plan.changed {
            self.execute_two_phase_purge(&blobs_dir, plan.next_index, &plan.blob_candidates)?;
        }
        self.touch_activity();
        Ok(plan.count)
    }

    fn reject_export_into_vault(&self, dest_path: &Path) -> VaultResult<()> {
        let vault_root = self.vault_dir.read().unwrap().clone();
        let canon_vault = std::fs::canonicalize(&vault_root).unwrap_or(vault_root);

        let canon_dest = if dest_path.exists() {
            std::fs::canonicalize(dest_path).unwrap_or_else(|_| dest_path.to_path_buf())
        } else {
            let mut ancestor = dest_path;
            let mut trailing = Vec::new();
            while !ancestor.exists() {
                if let Some(name) = ancestor.file_name() {
                    trailing.push(name.to_os_string());
                }
                match ancestor.parent() {
                    Some(p) if !p.as_os_str().is_empty() => ancestor = p,
                    _ => break,
                }
            }
            let mut base =
                std::fs::canonicalize(ancestor).unwrap_or_else(|_| ancestor.to_path_buf());
            for part in trailing.into_iter().rev() {
                base.push(part);
            }
            base
        };

        if canon_dest == canon_vault || canon_dest.starts_with(&canon_vault) {
            return Err(VaultError::InvalidInput(
                "不能将明文导出到保险箱自身密文目录内".to_string(),
            ));
        }
        Ok(())
    }

    /// Exports multiple vault files into a target directory on disk, auto-deduplicating filename collisions.
    pub async fn export_files_to_dir(
        &self,
        file_ids: &[String],
        dest_dir: PathBuf,
    ) -> VaultResult<usize> {
        let summary = self
            .export_items_to_dir_with_progress(file_ids, &[], dest_dir, |_| {})
            .await?;
        Ok(summary.files_exported)
    }

    /// Recursively exports arbitrary combinations of vault files and folders into `dest_dir`,
    /// preserving nested directory structure (including empty subfolders), excluding trashed items,
    /// auto-deduplicating name collisions, and rejecting destinations inside the vault directory.
    pub async fn export_items_to_dir(
        &self,
        file_ids: &[String],
        folder_ids: &[String],
        dest_dir: PathBuf,
    ) -> VaultResult<ExportSummary> {
        self.export_items_to_dir_with_progress(file_ids, folder_ids, dest_dir, |_| {})
            .await
    }

    pub async fn export_items_to_dir_with_progress<F>(
        &self,
        file_ids: &[String],
        folder_ids: &[String],
        dest_dir: PathBuf,
        mut on_progress: F,
    ) -> VaultResult<ExportSummary>
    where
        F: FnMut(ExportProgress) + Send + 'static,
    {
        if file_ids.is_empty() && folder_ids.is_empty() {
            return Ok(ExportSummary {
                files_exported: 0,
                folders_created: 0,
                total_bytes: 0,
                target_path: dest_dir.to_string_lossy().to_string(),
                failed_files: Vec::new(),
            });
        }
        if !dest_dir.is_dir() {
            return Err(VaultError::InvalidInput(
                "导出目标必须是一个已存在的文件夹".to_string(),
            ));
        }
        self.reject_export_into_vault(&dest_dir)?;

        #[derive(Clone)]
        struct ExportFileTask {
            name: String,
            blob_path: PathBuf,
        }

        struct ExportFolderNode {
            name: String,
            subfolders: Vec<ExportFolderNode>,
            files: Vec<ExportFileTask>,
        }

        let blobs_dir = self.blobs_dir();
        let (root_folders, standalone_files, total_files) = {
            let st = self.state.read().unwrap();
            let unlocked = match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };

            // Index active (non-trashed) folders and files
            let active_folders: HashMap<&str, &FolderEntry> = unlocked
                .index
                .folders
                .iter()
                .filter(|f| f.deleted_at.is_none())
                .map(|f| (f.id.as_str(), f))
                .collect();

            let mut children_folders: HashMap<&str, Vec<&FolderEntry>> = HashMap::new();
            for folder in active_folders.values() {
                if let Some(ref pid) = folder.parent_id {
                    if active_folders.contains_key(pid.as_str()) {
                        children_folders
                            .entry(pid.as_str())
                            .or_default()
                            .push(*folder);
                    }
                }
            }
            for list in children_folders.values_mut() {
                list.sort_by_key(|f| f.name.to_lowercase());
            }

            let mut files_by_folder: HashMap<&str, Vec<&FileEntry>> = HashMap::new();
            let mut active_files: HashMap<&str, &FileEntry> = HashMap::new();
            for file in unlocked
                .index
                .files
                .iter()
                .filter(|f| f.deleted_at.is_none())
            {
                active_files.insert(file.id.as_str(), file);
                if let Some(ref fid) = file.folder_id {
                    files_by_folder.entry(fid.as_str()).or_default().push(file);
                }
            }
            for list in files_by_folder.values_mut() {
                list.sort_by_key(|f| f.name.to_lowercase());
            }

            // Validate requested folder IDs and deduplicate nested selections
            let mut requested_folder_set: HashSet<&str> = HashSet::new();
            let mut ordered_folder_ids: Vec<&str> = Vec::new();
            for fid in folder_ids {
                if !active_folders.contains_key(fid.as_str()) {
                    return Err(VaultError::NotFound(format!("目录 {fid}")));
                }
                if requested_folder_set.insert(fid.as_str()) {
                    ordered_folder_ids.push(fid.as_str());
                }
            }

            let top_folder_ids: Vec<&str> = ordered_folder_ids
                .into_iter()
                .filter(|&fid| {
                    let mut cur = active_folders.get(fid).and_then(|f| f.parent_id.as_deref());
                    let mut hops = 0usize;
                    while let Some(pid) = cur {
                        if requested_folder_set.contains(pid) {
                            return false;
                        }
                        hops += 1;
                        if hops > active_folders.len() + 1 {
                            break;
                        }
                        cur = active_folders.get(pid).and_then(|f| f.parent_id.as_deref());
                    }
                    true
                })
                .collect();

            fn build_folder_tree<'a>(
                fid: &'a str,
                active_folders: &HashMap<&'a str, &'a FolderEntry>,
                children_folders: &HashMap<&'a str, Vec<&'a FolderEntry>>,
                files_by_folder: &HashMap<&'a str, Vec<&'a FileEntry>>,
                blobs_dir: &Path,
                visited: &mut HashSet<&'a str>,
                total_files: &mut usize,
            ) -> Option<ExportFolderNode> {
                if !visited.insert(fid) {
                    return None;
                }
                let entry = active_folders.get(fid)?;
                let mut files = Vec::new();
                if let Some(flist) = files_by_folder.get(fid) {
                    for f in flist {
                        files.push(ExportFileTask {
                            name: f.name.clone(),
                            blob_path: blobs_dir.join(format!("{}.vblob", f.blob_id)),
                        });
                        *total_files += 1;
                    }
                }
                let mut subfolders = Vec::new();
                if let Some(clist) = children_folders.get(fid) {
                    for child in clist {
                        if let Some(node) = build_folder_tree(
                            child.id.as_str(),
                            active_folders,
                            children_folders,
                            files_by_folder,
                            blobs_dir,
                            visited,
                            total_files,
                        ) {
                            subfolders.push(node);
                        }
                    }
                }
                Some(ExportFolderNode {
                    name: entry.name.clone(),
                    subfolders,
                    files,
                })
            }

            let mut covered_folders: HashSet<&str> = HashSet::new();
            let mut total_files = 0usize;
            let mut root_folders = Vec::with_capacity(top_folder_ids.len());
            for fid in top_folder_ids {
                if let Some(node) = build_folder_tree(
                    fid,
                    &active_folders,
                    &children_folders,
                    &files_by_folder,
                    &blobs_dir,
                    &mut covered_folders,
                    &mut total_files,
                ) {
                    root_folders.push(node);
                }
            }

            // Collect standalone files not already included under exported folder trees
            let mut seen_files: HashSet<&str> = HashSet::new();
            let mut standalone_files = Vec::new();
            for fid in file_ids {
                let entry = active_files
                    .get(fid.as_str())
                    .copied()
                    .ok_or_else(|| VaultError::NotFound(format!("文件 {fid}")))?;
                if !seen_files.insert(entry.id.as_str()) {
                    continue;
                }
                if let Some(ref parent_fid) = entry.folder_id {
                    if covered_folders.contains(parent_fid.as_str()) {
                        continue;
                    }
                }
                standalone_files.push(ExportFileTask {
                    name: entry.name.clone(),
                    blob_path: blobs_dir.join(format!("{}.vblob", entry.blob_id)),
                });
                total_files += 1;
            }

            (root_folders, standalone_files, total_files)
        };

        let file_wrap_key = self.copy_file_wrap_key()?;
        let fsync_each = total_files <= 16;

        let summary = tokio::task::spawn_blocking(move || -> VaultResult<ExportSummary> {
            struct ExportWriter<'a, F: FnMut(ExportProgress)> {
                file_wrap_key: &'a [u8; 32],
                fsync_each: bool,
                total_files: usize,
                files_exported: usize,
                folders_created: usize,
                total_bytes: u64,
                on_progress: &'a mut F,
            }

            impl<'a, F: FnMut(ExportProgress)> ExportWriter<'a, F> {
                fn write_file(
                    &mut self,
                    parent_dir: &Path,
                    task: &ExportFileTask,
                ) -> VaultResult<()> {
                    let safe_name = sanitize_fs_component(&task.name, "exported_file");
                    let candidate = unique_file_path(parent_dir, &safe_name);
                    // Atomic staged export: writes to temporary staging file and renames ONLY on full AEAD success!
                    let n = decrypt_to_path_atomic(
                        &task.blob_path,
                        self.file_wrap_key,
                        &candidate,
                        self.fsync_each,
                    )?;
                    self.files_exported += 1;
                    self.total_bytes += n;
                    (self.on_progress)(ExportProgress {
                        current_name: task.name.clone(),
                        completed_files: self.files_exported,
                        total_files: self.total_files,
                    });
                    Ok(())
                }

                fn write_folder(
                    &mut self,
                    parent_dir: &Path,
                    node: &ExportFolderNode,
                ) -> VaultResult<PathBuf> {
                    let safe_dir = sanitize_fs_component(&node.name, "exported_folder");
                    let dir_path = unique_dir_path(parent_dir, &safe_dir);
                    std::fs::create_dir_all(&dir_path)?;
                    self.folders_created += 1;

                    for task in &node.files {
                        self.write_file(&dir_path, task)?;
                    }
                    for sub in &node.subfolders {
                        self.write_folder(&dir_path, sub)?;
                    }
                    Ok(dir_path)
                }
            }

            let mut writer = ExportWriter {
                file_wrap_key: &file_wrap_key,
                fsync_each,
                total_files,
                files_exported: 0,
                folders_created: 0,
                total_bytes: 0,
                on_progress: &mut on_progress,
            };

            let mut single_created_root: Option<PathBuf> = None;
            let is_single_folder_only = standalone_files.is_empty() && root_folders.len() == 1;

            for node in &root_folders {
                let created = writer.write_folder(&dest_dir, node)?;
                if is_single_folder_only {
                    single_created_root = Some(created);
                }
            }

            for task in &standalone_files {
                writer.write_file(&dest_dir, task)?;
            }

            let files_exported = writer.files_exported;
            let folders_created = writer.folders_created;
            let total_bytes = writer.total_bytes;

            let target_path = single_created_root
                .unwrap_or(dest_dir)
                .to_string_lossy()
                .to_string();

            Ok(ExportSummary {
                files_exported,
                folders_created,
                total_bytes,
                target_path,
                failed_files: Vec::new(),
            })
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        self.touch_activity();
        Ok(summary)
    }

    /// Decrypts a raster image strictly in RAM (zero temp files on disk), applies EXIF orientation,
    /// and returns both 24-bit CF_DIB (alpha composited on white for legacy apps) and lossless PNG
    /// bytes for writing directly to the OS clipboard.
    pub async fn prepare_image_for_clipboard(
        &self,
        file_id: &str,
    ) -> VaultResult<ClipboardImagePayload> {
        let entry = self.get_file_entry(file_id)?;
        if entry.kind != FileKind::Image {
            return Err(VaultError::InvalidInput(
                "仅图片文件支持复制到剪贴板".to_string(),
            ));
        }
        if entry.name.to_ascii_lowercase().ends_with(".svg") || entry.mime_type.contains("svg") {
            return Err(VaultError::InvalidInput(
                "SVG 矢量图暂不支持直接复制为位图，请使用「导出」功能".to_string(),
            ));
        }
        if entry.size == 0 {
            return Err(VaultError::InvalidInput(
                "图片文件为空，无法复制".to_string(),
            ));
        }
        if entry.size > MAX_CLIPBOARD_IMAGE_BYTES {
            return Err(VaultError::InvalidInput(
                "图片超过 64MB，无法直接复制到内存剪贴板，请使用「导出」功能".to_string(),
            ));
        }

        let file_wrap_key = self.copy_file_wrap_key()?;
        let blob_path = self.blobs_dir().join(format!("{}.vblob", entry.blob_id));

        let payload = tokio::task::spawn_blocking(move || -> VaultResult<ClipboardImagePayload> {
            let raw = Zeroizing::new(decrypt_all_to_vec(
                &blob_path,
                &file_wrap_key,
                MAX_CLIPBOARD_IMAGE_BYTES,
            )?);
            build_clipboard_image_payload(&raw)
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        self.touch_activity();
        Ok(payload)
    }

    /// Saves a JPEG/WebP thumbnail (e.g. extracted video frame cover) as an encrypted `.vblob`.
    pub async fn save_thumbnail(
        &self,
        file_id: &str,
        thumb_bytes: Vec<u8>,
    ) -> VaultResult<FileEntry> {
        if thumb_bytes.is_empty() || thumb_bytes.len() > MAX_THUMB_UPLOAD_BYTES {
            return Err(VaultError::InvalidInput(
                "封面缩略图大小无效（需在 1B ~ 2MB 之间）".to_string(),
            ));
        }
        let captured_epoch = self.current_session_epoch();
        let captured_dir = self.vault_dir();
        let blobs_dir = captured_dir.join("blobs");
        // Confirm file exists before encrypting
        let _ = self.get_file_entry(file_id)?;

        let file_wrap_key = self.copy_file_wrap_key()?;
        let bdir_enc = blobs_dir.clone();
        let enc_info = tokio::task::spawn_blocking(move || {
            encrypt_stream_to_staging_blob(
                std::io::Cursor::new(thumb_bytes),
                &file_wrap_key,
                &bdir_enc,
                false,
            )
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;
        self.register_in_flight_blob(&enc_info.blob_id);

        let _guard = self.io_mutex.lock().await;
        let mut old_thumb_to_delete: Option<String> = None;
        let mut promoted = false;

        let res = (|| -> VaultResult<FileEntry> {
            if self.current_session_epoch() != captured_epoch || self.vault_dir() != captured_dir {
                return Err(VaultError::Conflict("保险箱已切换或锁定".to_string()));
            }
            let mut st = self.state.write().unwrap();
            let unlocked = match &mut *st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };

            let mut next_index = unlocked.index.clone();
            let file = next_index
                .files
                .iter_mut()
                .find(|f| f.id == file_id)
                .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;

            let prev_tid = file.thumb_blob_id.replace(enc_info.blob_id.clone());
            let updated = file.clone();

            promote_staged_blob(&blobs_dir, &enc_info.blob_id)?;
            promoted = true;

            self.persist_index_change(unlocked, next_index)?;

            if let Some(old_tid) = prev_tid {
                let unref = Self::filter_unreferenced_blobs(&[old_tid], &unlocked.index.files);
                old_thumb_to_delete = unref.into_iter().next();
            }
            Ok(updated)
        })();

        self.unregister_in_flight_blobs(std::slice::from_ref(&enc_info.blob_id));

        match res {
            Ok(entry) => {
                if let Some(old_tid) = old_thumb_to_delete {
                    let _ = std::fs::remove_file(final_blob_path(&blobs_dir, &old_tid));
                }
                self.touch_activity();
                Ok(entry)
            }
            Err(e) => {
                if promoted {
                    let _ = std::fs::remove_file(final_blob_path(&blobs_dir, &enc_info.blob_id));
                } else {
                    cleanup_staged_blob(&blobs_dir, &enc_info.blob_id);
                }
                Err(e)
            }
        }
    }

    /// Reads the decrypted JPEG thumbnail bytes for a file.
    /// For existing images without a stored thumbnail yet, lazily generates & encrypts one in RAM!
    pub async fn read_thumbnail_bytes(
        &self,
        file_id: &str,
    ) -> VaultResult<Option<(Vec<u8>, &'static str)>> {
        let entry = self.get_file_entry(file_id)?;
        let file_wrap_key = self.copy_file_wrap_key()?;

        if let Some(ref tid) = entry.thumb_blob_id {
            let thumb_path = self.blobs_dir().join(format!("{tid}.vblob"));
            if thumb_path.exists() {
                let bytes = tokio::task::spawn_blocking(move || {
                    decrypt_all_to_vec(&thumb_path, &file_wrap_key, MAX_THUMB_UPLOAD_BYTES as u64)
                })
                .await
                .map_err(|e| VaultError::Internal(e.to_string()))??;
                self.touch_activity();
                return Ok(Some((bytes, "image/jpeg")));
            }
        }

        // Lazy thumbnail generation for already-imported images (excluding SVG) — concurrency-limited
        if entry.kind == FileKind::Image
            && !entry.name.to_ascii_lowercase().ends_with(".svg")
            && entry.size > 0
            && entry.size <= MAX_IMAGE_THUMB_SOURCE_BYTES
        {
            let _permit = self
                .thumb_gen_semaphore
                .acquire()
                .await
                .map_err(|e| VaultError::Internal(e.to_string()))?;

            // Re-check after acquiring permit in case a sibling request already generated this thumbnail
            let latest = self.get_file_entry(file_id)?;
            if let Some(ref tid) = latest.thumb_blob_id {
                let thumb_path = self.blobs_dir().join(format!("{tid}.vblob"));
                if thumb_path.exists() {
                    let wrap_clone = Zeroizing::new(*file_wrap_key);
                    let bytes = tokio::task::spawn_blocking(move || {
                        decrypt_all_to_vec(&thumb_path, &wrap_clone, MAX_THUMB_UPLOAD_BYTES as u64)
                    })
                    .await
                    .map_err(|e| VaultError::Internal(e.to_string()))??;
                    self.touch_activity();
                    return Ok(Some((bytes, "image/jpeg")));
                }
            }

            let blob_path = self.blobs_dir().join(format!("{}.vblob", latest.blob_id));
            let wrap_clone = Zeroizing::new(*file_wrap_key);
            let jpeg_opt = tokio::task::spawn_blocking(move || -> VaultResult<Option<Vec<u8>>> {
                let raw =
                    decrypt_all_to_vec(&blob_path, &wrap_clone, MAX_IMAGE_THUMB_SOURCE_BYTES)?;
                Ok(generate_jpeg_thumbnail(&raw))
            })
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;

            if let Some(jpeg) = jpeg_opt {
                let _ = self.save_thumbnail(file_id, jpeg.clone()).await;
                return Ok(Some((jpeg, "image/jpeg")));
            }
        } else if entry.kind == FileKind::Audio && entry.size > 0 {
            if self
                .audio_no_cover_cache
                .read()
                .unwrap()
                .contains(&entry.blob_id)
            {
                return Ok(None);
            }
            let _permit = self
                .thumb_gen_semaphore
                .acquire()
                .await
                .map_err(|e| VaultError::Internal(e.to_string()))?;

            let latest = self.get_file_entry(file_id)?;
            if let Some(ref tid) = latest.thumb_blob_id {
                let thumb_path = self.blobs_dir().join(format!("{tid}.vblob"));
                if thumb_path.exists() {
                    let wrap_clone = Zeroizing::new(*file_wrap_key);
                    let bytes = tokio::task::spawn_blocking(move || {
                        decrypt_all_to_vec(&thumb_path, &wrap_clone, MAX_THUMB_UPLOAD_BYTES as u64)
                    })
                    .await
                    .map_err(|e| VaultError::Internal(e.to_string()))??;
                    self.touch_activity();
                    return Ok(Some((bytes, "image/jpeg")));
                }
            }

            let blob_path = self.blobs_dir().join(format!("{}.vblob", latest.blob_id));
            let wrap_clone = Zeroizing::new(*file_wrap_key);
            let media_engine = Arc::clone(&self.media_engine);
            let jpeg_opt = tokio::task::spawn_blocking(move || -> VaultResult<Option<Vec<u8>>> {
                let header = open_blob_header(&blob_path, &wrap_clone)?;
                match media_engine.extract_audio_cover_and_tags(&blob_path, header, true) {
                    Ok(ex) => Ok(ex.cover_bytes.and_then(|c| generate_jpeg_thumbnail(&c))),
                    Err(_) => Ok(None),
                }
            })
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;

            if let Some(jpeg) = jpeg_opt {
                let _ = self.save_thumbnail(file_id, jpeg.clone()).await;
                return Ok(Some((jpeg, "image/jpeg")));
            } else {
                self.audio_no_cover_cache
                    .write()
                    .unwrap()
                    .insert(latest.blob_id);
            }
        }

        Ok(None)
    }

    pub async fn export_file_to_path(&self, file_id: &str, dest_path: PathBuf) -> VaultResult<u64> {
        self.reject_export_into_vault(&dest_path)?;
        let entry = self.get_file_entry(file_id)?;
        let file_wrap_key = self.copy_file_wrap_key()?;
        let blob_path = self.blobs_dir().join(format!("{}.vblob", entry.blob_id));

        let written = tokio::task::spawn_blocking(move || -> VaultResult<u64> {
            decrypt_to_path_atomic(&blob_path, &file_wrap_key, &dest_path, true)
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        self.touch_activity();
        Ok(written)
    }

    pub async fn open_file_for_stream(
        &self,
        file_id: &str,
    ) -> VaultResult<(FileEntry, PathBuf, BlobHeader)> {
        let entry = self.get_file_entry(file_id)?;
        let file_wrap_key = self.copy_file_wrap_key()?;
        let blob_path = self.blobs_dir().join(format!("{}.vblob", entry.blob_id));
        let path_clone = blob_path.clone();

        let header =
            tokio::task::spawn_blocking(move || open_blob_header(&path_clone, &file_wrap_key))
                .await
                .map_err(|e| VaultError::Internal(e.to_string()))??;

        self.touch_activity();
        Ok((entry, blob_path, header))
    }

    pub async fn get_video_qualities(&self, file_id: &str) -> VaultResult<VideoQualitiesResponse> {
        let (entry, blob_path, header) = self.open_file_for_stream(file_id).await?;
        if entry.kind != FileKind::Video {
            return Err(VaultError::InvalidInput(
                "仅视频文件支持分辨率切换".to_string(),
            ));
        }
        self.media_engine
            .get_qualities(&entry.blob_id, blob_path, header)
            .await
    }

    pub async fn get_hls_playlist(
        &self,
        file_id: &str,
        profile_id: &str,
        ticket: Option<&str>,
    ) -> VaultResult<String> {
        let (entry, blob_path, header) = self.open_file_for_stream(file_id).await?;
        if entry.kind != FileKind::Video {
            return Err(VaultError::InvalidInput(
                "仅视频文件支持 HLS 实时转码".to_string(),
            ));
        }
        self.media_engine
            .build_hls_playlist(&entry.blob_id, blob_path, header, profile_id, ticket)
            .await
    }

    pub async fn get_hls_segment(
        &self,
        file_id: &str,
        profile_id: &str,
        seg_idx: u32,
    ) -> VaultResult<bytes::Bytes> {
        let (bytes, _, _) = self
            .get_hls_segment_with_meta(file_id, profile_id, seg_idx)
            .await?;
        Ok(bytes)
    }

    pub async fn get_hls_segment_with_meta(
        &self,
        file_id: &str,
        profile_id: &str,
        seg_idx: u32,
    ) -> VaultResult<(bytes::Bytes, bool, &'static str)> {
        let (entry, blob_path, header) = self.open_file_for_stream(file_id).await?;
        if entry.kind != FileKind::Video {
            return Err(VaultError::InvalidInput(
                "仅视频文件支持 HLS 实时转码".to_string(),
            ));
        }
        self.media_engine
            .get_hls_segment_with_meta(
                entry.blob_id,
                blob_path,
                header,
                profile_id.to_string(),
                seg_idx,
            )
            .await
    }

    /// Immediately cancels active transcode worker(s) and frees cached HLS segments for `file_id`.
    pub fn release_video_transcode(&self, file_id: &str) -> VaultResult<usize> {
        let entry = self.get_file_entry(file_id)?;
        Ok(self.media_engine.release_blob(&entry.blob_id))
    }

    pub fn transcoder_cached_bytes(&self) -> usize {
        self.media_engine.cached_bytes()
    }

    /// Inspects rich metadata (video/audio codecs, bitrate, FPS, image resolution/color depth/EXIF,
    /// text encoding/counts, PDF info, vault encryption storage info) directly from the encrypted
    /// `.vblob` via O(1) seekable decryption in RAM with zero temp files.
    pub async fn get_file_details(&self, file_id: &str) -> VaultResult<FileDetailsResponse> {
        let (entry, folder_path, file_wrap_key) = {
            let st = self.state.read().unwrap();
            let unlocked = match &*st {
                VaultState::Unlocked { unlocked, .. } => unlocked,
                VaultState::Locked(_) | VaultState::HeaderMissing => {
                    return Err(VaultError::Locked)
                }
                VaultState::Uninitialized => return Err(VaultError::Uninitialized),
            };
            let entry = unlocked
                .index
                .files
                .iter()
                .find(|f| f.id == file_id)
                .cloned()
                .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;

            // Build human-readable folder path (e.g. "/相册/2026" or "/")
            let folder_map: HashMap<&str, &FolderEntry> = unlocked
                .index
                .folders
                .iter()
                .map(|f| (f.id.as_str(), f))
                .collect();
            let mut segs: Vec<String> = Vec::new();
            let mut cur = entry.folder_id.as_deref();
            let mut seen = HashSet::new();
            while let Some(fid) = cur {
                if !seen.insert(fid) {
                    break;
                }
                if let Some(folder) = folder_map.get(fid) {
                    segs.push(folder.name.clone());
                    cur = folder.parent_id.as_deref();
                } else {
                    break;
                }
            }
            segs.reverse();
            let path_str = if segs.is_empty() {
                "/".to_string()
            } else {
                format!("/{}", segs.join("/"))
            };

            (entry, path_str, unlocked.keys.file_wrap_key.clone())
        };

        let blob_path = self.blobs_dir().join(format!("{}.vblob", entry.blob_id));
        let entry_clone = entry.clone();

        let inspected = tokio::task::spawn_blocking(move || -> VaultResult<_> {
            let header = open_blob_header(&blob_path, &file_wrap_key)?;
            crate::media_info::inspect_blob(&entry_clone, &blob_path, header)
                .map_err(|e| VaultError::Internal(format!("解析文件元数据失败: {e}")))
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        self.touch_activity();
        Ok(FileDetailsResponse {
            entry,
            folder_path,
            storage: inspected.storage,
            image: inspected.image,
            media: inspected.media,
            text: inspected.text,
            pdf: inspected.pdf,
        })
    }

    fn find_sibling_lrc_and_cover(
        &self,
        entry: &FileEntry,
    ) -> VaultResult<(Option<FileEntry>, Option<FileEntry>)> {
        let st = self.state.read().unwrap();
        let unlocked = match &*st {
            VaultState::Unlocked { unlocked, .. } => unlocked,
            VaultState::Locked(_) | VaultState::HeaderMissing => return Err(VaultError::Locked),
            VaultState::Uninitialized => return Err(VaultError::Uninitialized),
        };
        let target_deleted = entry.deleted_at.is_some();
        let target_stem = file_stem_lower(&entry.name);
        let mut lrc_match: Option<FileEntry> = None;
        let mut stem_cover: Option<FileEntry> = None;
        let mut named_cover: Option<(u8, FileEntry)> = None;

        for other in &unlocked.index.files {
            if other.id == entry.id
                || other.folder_id != entry.folder_id
                || other.deleted_at.is_some() != target_deleted
            {
                continue;
            }
            let lower_name = other.name.to_ascii_lowercase();
            if lrc_match.is_none()
                && lower_name.ends_with(".lrc")
                && file_stem_lower(&other.name) == target_stem
            {
                lrc_match = Some(other.clone());
                continue;
            }
            if other.kind == FileKind::Image && !lower_name.ends_with(".svg") {
                let ostem = file_stem_lower(&other.name);
                if stem_cover.is_none() && ostem == target_stem {
                    stem_cover = Some(other.clone());
                } else {
                    let priority = match ostem.as_str() {
                        "cover" => Some(0),
                        "folder" => Some(1),
                        "front" => Some(2),
                        "album" => Some(3),
                        _ => None,
                    };
                    if let Some(p) = priority {
                        if named_cover
                            .as_ref()
                            .map(|(cur_p, _)| p < *cur_p)
                            .unwrap_or(true)
                        {
                            named_cover = Some((p, other.clone()));
                        }
                    }
                }
            }
        }
        Ok((
            lrc_match,
            stem_cover.or_else(|| named_cover.map(|(_, f)| f)),
        ))
    }

    /// Returns rich playback metadata for an audio file: title, artist, album, technical codec info,
    /// cover availability, and synced/plain lyrics (matching both embedded tags and sibling `.lrc` files).
    pub async fn get_audio_playback_meta(&self, file_id: &str) -> VaultResult<AudioPlaybackMeta> {
        let entry = self.get_file_entry(file_id)?;
        let file_wrap_key = self.copy_file_wrap_key()?;
        let blob_path = self.blobs_dir().join(format!("{}.vblob", entry.blob_id));
        let (sibling_lrc, sibling_cover) = self.find_sibling_lrc_and_cover(&entry)?;

        let wrap_clone = Zeroizing::new(*file_wrap_key);
        let media_engine = Arc::clone(&self.media_engine);
        let extracted = tokio::task::spawn_blocking(move || -> VaultResult<_> {
            let header = open_blob_header(&blob_path, &wrap_clone)?;
            match media_engine.extract_audio_cover_and_tags(&blob_path, header, false) {
                Ok(ex) => Ok(ex),
                Err(_) => Ok(Default::default()),
            }
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        // Decrypt sibling `.lrc` file in memory if found (max 2 MiB; supports UTF-8 / GBK / UTF-16)
        let mut lrc_file_text: Option<(String, String)> = None;
        if let Some(ref lrc_entry) = sibling_lrc {
            if lrc_entry.size > 0 && lrc_entry.size <= 2 * 1024 * 1024 {
                let lrc_path = self
                    .blobs_dir()
                    .join(format!("{}.vblob", lrc_entry.blob_id));
                let lrc_wrap = Zeroizing::new(*file_wrap_key);
                if let Ok(Ok(raw)) = tokio::task::spawn_blocking(move || {
                    decrypt_all_to_vec(&lrc_path, &lrc_wrap, 2 * 1024 * 1024)
                })
                .await
                {
                    let decoded = decode_text_bytes(&raw);
                    let trimmed = decoded.content.trim().to_string();
                    if !trimmed.is_empty() {
                        lrc_file_text = Some((trimmed, lrc_entry.name.clone()));
                    }
                }
            }
        }

        // Choose best lyrics: prefer synced LRC over unsynced plain text; if both synced, prefer sibling `.lrc`
        let (lyrics, lyrics_source, lyrics_file_name) = match (lrc_file_text, extracted.lyrics) {
            (Some((ext, ext_name)), Some(emb)) => {
                let ext_synced = looks_like_synced_lrc(&ext);
                let emb_synced = looks_like_synced_lrc(&emb);
                if ext_synced || !emb_synced {
                    (Some(ext), Some("lrc_file".to_string()), Some(ext_name))
                } else {
                    (Some(emb), Some("embedded".to_string()), None)
                }
            }
            (Some((ext, ext_name)), None) => {
                (Some(ext), Some("lrc_file".to_string()), Some(ext_name))
            }
            (None, Some(emb)) => (Some(emb), Some("embedded".to_string()), None),
            (None, None) => (None, None, None),
        };

        let (has_cover, cover_source) = if extracted.has_cover {
            (true, Some("embedded".to_string()))
        } else if sibling_cover.is_some() {
            (true, Some("folder_image".to_string()))
        } else if entry.thumb_blob_id.is_some() {
            (true, Some("thumbnail".to_string()))
        } else {
            (false, None)
        };

        self.touch_activity();
        Ok(AudioPlaybackMeta {
            title: extracted.title,
            artist: extracted.artist,
            album: extracted.album,
            duration_secs: extracted.duration_secs,
            sample_rate_hz: extracted.sample_rate_hz,
            bit_depth: extracted.bit_depth,
            bitrate_bps: extracted.bitrate_bps,
            codec: extracted.codec,
            has_cover,
            cover_source,
            lyrics,
            lyrics_source,
            lyrics_file_name,
        })
    }

    /// Reads full-resolution album cover bytes for an audio file directly in RAM:
    /// 1) Embedded cover (`APIC` / `PICTURE` / `covr` / `AV_DISPOSITION_ATTACHED_PIC`),
    /// 2) Sibling `<stem>.jpg/png/webp` or `cover.*`/`folder.*` image in the same folder,
    /// 3) Persisted thumbnail blob fallback.
    pub async fn read_audio_cover_bytes(
        &self,
        file_id: &str,
    ) -> VaultResult<Option<(Vec<u8>, &'static str)>> {
        let entry = self.get_file_entry(file_id)?;
        let file_wrap_key = self.copy_file_wrap_key()?;
        let blob_path = self.blobs_dir().join(format!("{}.vblob", entry.blob_id));
        let (_, sibling_cover) = self.find_sibling_lrc_and_cover(&entry)?;

        if !self
            .audio_no_cover_cache
            .read()
            .unwrap()
            .contains(&entry.blob_id)
        {
            let wrap_clone = Zeroizing::new(*file_wrap_key);
            let path_clone = blob_path.clone();
            let media_engine = Arc::clone(&self.media_engine);
            let embedded = tokio::task::spawn_blocking(
                move || -> VaultResult<Option<(Vec<u8>, &'static str)>> {
                    let header = open_blob_header(&path_clone, &wrap_clone)?;
                    match media_engine.extract_audio_cover_and_tags(&path_clone, header, true) {
                        Ok(ex) => Ok(ex
                            .cover_bytes
                            .map(|b| (b, ex.cover_mime.unwrap_or("image/jpeg")))),
                        Err(_) => Ok(None),
                    }
                },
            )
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;

            if let Some(found) = embedded {
                self.touch_activity();
                return Ok(Some(found));
            } else {
                self.audio_no_cover_cache
                    .write()
                    .unwrap()
                    .insert(entry.blob_id.clone());
            }
        }

        if let Some(cov_entry) = sibling_cover {
            if cov_entry.size > 0 && cov_entry.size <= 16 * 1024 * 1024 {
                let cov_path = self
                    .blobs_dir()
                    .join(format!("{}.vblob", cov_entry.blob_id));
                let wrap_clone = Zeroizing::new(*file_wrap_key);
                if let Ok(Ok(bytes)) = tokio::task::spawn_blocking(move || {
                    decrypt_all_to_vec(&cov_path, &wrap_clone, 16 * 1024 * 1024)
                })
                .await
                {
                    let mime = sniff_image_mime(&bytes);
                    self.touch_activity();
                    return Ok(Some((bytes, mime)));
                }
            }
        }

        self.read_thumbnail_bytes(file_id).await
    }
}

fn add_import_directory(
    index: &mut VaultIndex,
    names: &mut Names,
    parent_id: Option<String>,
    raw: &str,
) -> VaultResult<String> {
    let name = names.claim(
        parent_id.as_deref(),
        &sanitize_name(raw)?,
        EntryKind::Folder,
    );
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    index.folders.push(FolderEntry {
        id: id.clone(),
        parent_id,
        name,
        created_at: now,
        updated_at: now,
        deleted_at: None,
        delete_batch_id: None,
        pinned: false,
    });
    Ok(id)
}

fn file_stem_lower(name: &str) -> String {
    match name.rfind('.') {
        Some(idx) if idx > 0 => name[..idx].trim().to_ascii_lowercase(),
        _ => name.trim().to_ascii_lowercase(),
    }
}

fn is_os_junk_filename(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "thumbs.db" | "desktop.ini" | ".ds_store" | "ehthumbs.db" | "ehthumbs_vista.db"
    )
}

fn collect_directory_tree(root: &Path) -> VaultResult<DirectoryTreeScan> {
    let mut subdirs: Vec<Vec<String>> = Vec::new();
    let mut files: Vec<(Vec<String>, PathBuf)> = Vec::new();
    let mut skipped = 0usize;

    fn walk(
        cur_dir: &Path,
        rel_segs: &[String],
        subdirs: &mut Vec<Vec<String>>,
        files: &mut Vec<(Vec<String>, PathBuf)>,
        skipped: &mut usize,
    ) -> VaultResult<()> {
        let mut entries: Vec<_> = std::fs::read_dir(cur_dir)?.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name());

        for entry in entries {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                *skipped += 1;
                continue;
            };
            // Skip symlinks to prevent directory cycles or leaking files outside target dir
            if ft.is_symlink() {
                *skipped += 1;
                continue;
            }
            let Some(name_str) = entry.file_name().to_str().map(|s| s.to_string()) else {
                *skipped += 1;
                continue;
            };

            if ft.is_dir() {
                let mut next_segs = rel_segs.to_vec();
                next_segs.push(name_str);
                subdirs.push(next_segs.clone());
                walk(&path, &next_segs, subdirs, files, skipped)?;
            } else if ft.is_file() {
                if is_os_junk_filename(&name_str) {
                    *skipped += 1;
                    continue;
                }
                files.push((rel_segs.to_vec(), path));
            } else {
                *skipped += 1;
            }
        }
        Ok(())
    }

    walk(root, &[], &mut subdirs, &mut files, &mut skipped)?;
    Ok((subdirs, files, skipped))
}

fn remove_empty_dirs_recursive(dir: &Path) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                remove_empty_dirs_recursive(&p);
            } else if let Some(name) = entry.file_name().to_str() {
                if is_os_junk_filename(name) {
                    let _ = std::fs::remove_file(&p);
                }
            }
        }
    }
    let _ = std::fs::remove_dir(dir);
}

fn sanitize_hint(hint: Option<String>) -> VaultResult<Option<String>> {
    match hint {
        None => Ok(None),
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.chars().count() > 120 {
                return Err(VaultError::InvalidInput(
                    "密码提示语不能超过 120 个字符".to_string(),
                ));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

fn sniff_magic_extension(sample: &[u8]) -> (&'static str, &'static str) {
    if sample.len() >= 8 && &sample[0..8] == b"\x89PNG\r\n\x1a\n" {
        return ("png", "image/png");
    }
    if sample.len() >= 3 && sample[0..3] == [0xFF, 0xD8, 0xFF] {
        return ("jpg", "image/jpeg");
    }
    if sample.len() >= 6 && (&sample[0..6] == b"GIF87a" || &sample[0..6] == b"GIF89a") {
        return ("gif", "image/gif");
    }
    if sample.len() >= 12 && &sample[0..4] == b"RIFF" && &sample[8..12] == b"WEBP" {
        return ("webp", "image/webp");
    }
    if sample.len() >= 12 && &sample[0..4] == b"RIFF" && &sample[8..12] == b"WAVE" {
        return ("wav", "audio/wav");
    }
    if sample.len() >= 5 && &sample[0..5] == b"%PDF-" {
        return ("pdf", "application/pdf");
    }
    if sample.len() >= 12 && &sample[4..8] == b"ftyp" {
        return ("mp4", "video/mp4");
    }
    if sample.len() >= 4 && sample[0..4] == [0x1A, 0x45, 0xDF, 0xA3] {
        return ("webm", "video/webm");
    }
    if sample.len() >= 4 && &sample[0..4] == b"fLaC" {
        return ("flac", "audio/flac");
    }
    if sample.len() >= 4 && &sample[0..4] == b"OggS" {
        return ("ogg", "audio/ogg");
    }
    if (sample.len() >= 3 && &sample[0..3] == b"ID3")
        || (sample.len() >= 2 && sample[0] == 0xFF && (sample[1] & 0xE0) == 0xE0)
    {
        return ("mp3", "audio/mpeg");
    }
    if !sample.is_empty() && std::str::from_utf8(sample).is_ok() {
        let trimmed = std::str::from_utf8(sample).unwrap_or("").trim_start();
        if trimmed.starts_with('{') || trimmed.starts_with('[') {
            return ("json", "application/json");
        }
        if trimmed.starts_with("# ") || trimmed.starts_with("## ") {
            return ("md", "text/markdown; charset=utf-8");
        }
        return ("txt", "text/plain; charset=utf-8");
    }
    ("bin", "application/octet-stream")
}

fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> VaultResult<()> {
    let mut tmp_os = path.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp = PathBuf::from(tmp_os);
    {
        let mut f = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}

fn sanitize_fs_component(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            _ if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return fallback.to_string();
    }
    let stem_upper = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_uppercase();
    let is_windows_reserved = matches!(
        stem_upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_windows_reserved {
        format!("_{trimmed}")
    } else {
        trimmed.to_string()
    }
}

fn unique_file_path(parent: &Path, safe_name: &str) -> PathBuf {
    let mut candidate = parent.join(safe_name);
    if !candidate.exists() {
        return candidate;
    }
    let stem = Path::new(safe_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(safe_name);
    let ext = Path::new(safe_name).extension().and_then(|s| s.to_str());
    let mut idx = 1usize;
    while candidate.exists() {
        let next_name = match ext {
            Some(e) => format!("{stem} ({idx}).{e}"),
            None => format!("{stem} ({idx})"),
        };
        candidate = parent.join(next_name);
        idx += 1;
    }
    candidate
}

fn unique_dir_path(parent: &Path, safe_name: &str) -> PathBuf {
    let mut candidate = parent.join(safe_name);
    let mut idx = 1usize;
    while candidate.exists() {
        candidate = parent.join(format!("{safe_name} ({idx})"));
        idx += 1;
    }
    candidate
}

pub fn build_clipboard_image_payload(raw_bytes: &[u8]) -> VaultResult<ClipboardImagePayload> {
    use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageReader};

    let reader = ImageReader::new(std::io::Cursor::new(raw_bytes))
        .with_guessed_format()
        .map_err(|e| VaultError::InvalidInput(format!("无法识别图片格式: {e}")))?;

    let mut decoder = reader.into_decoder().map_err(|e| {
        VaultError::InvalidInput(format!("当前图片格式不支持解码为剪贴板位图: {e}"))
    })?;

    let (orig_w, orig_h) = decoder.dimensions();
    if orig_w == 0 || orig_h == 0 {
        return Err(VaultError::InvalidInput("图片尺寸无效".to_string()));
    }
    if (orig_w as u64).saturating_mul(orig_h as u64) > MAX_CLIPBOARD_IMAGE_PIXELS {
        return Err(VaultError::InvalidInput(
            "图片像素分辨率过高（超过 6700 万像素），请使用「导出」功能".to_string(),
        ));
    }

    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|e| VaultError::InvalidInput(format!("解码图片失败: {e}")))?;
    img.apply_orientation(orientation);

    let rgba = img.into_rgba8();
    let (width, height) = rgba.dimensions();

    // 1) Standard 24-bit bottom-up BGR CF_DIB (alpha composited onto white for maximum compatibility)
    let row_stride = ((width as usize) * 3 + 3) & !3;
    let image_size = row_stride
        .checked_mul(height as usize)
        .ok_or_else(|| VaultError::Internal("图片位图尺寸溢出".to_string()))?;
    let mut dib_bytes = Vec::with_capacity(40 + image_size);

    // BITMAPINFOHEADER (40 bytes)
    dib_bytes.extend_from_slice(&40u32.to_le_bytes()); // biSize
    dib_bytes.extend_from_slice(&(width as i32).to_le_bytes()); // biWidth
    dib_bytes.extend_from_slice(&(height as i32).to_le_bytes()); // biHeight (>0 => bottom-up)
    dib_bytes.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    dib_bytes.extend_from_slice(&24u16.to_le_bytes()); // biBitCount
    dib_bytes.extend_from_slice(&0u32.to_le_bytes()); // biCompression (BI_RGB)
    dib_bytes.extend_from_slice(&(image_size as u32).to_le_bytes()); // biSizeImage
    dib_bytes.extend_from_slice(&0i32.to_le_bytes()); // biXPelsPerMeter
    dib_bytes.extend_from_slice(&0i32.to_le_bytes()); // biYPelsPerMeter
    dib_bytes.extend_from_slice(&0u32.to_le_bytes()); // biClrUsed
    dib_bytes.extend_from_slice(&0u32.to_le_bytes()); // biClrImportant

    let pad_len = row_stride - (width as usize) * 3;
    let pad = [0u8; 3];
    for y in (0..height).rev() {
        for x in 0..width {
            let [r, g, b, a] = rgba.get_pixel(x, y).0;
            if a == 255 {
                dib_bytes.push(b);
                dib_bytes.push(g);
                dib_bytes.push(r);
            } else {
                let alpha = a as u16;
                let inv = 255 - alpha;
                let out_b = ((b as u16 * alpha + 255 * inv + 127) / 255) as u8;
                let out_g = ((g as u16 * alpha + 255 * inv + 127) / 255) as u8;
                let out_r = ((r as u16 * alpha + 255 * inv + 127) / 255) as u8;
                dib_bytes.push(out_b);
                dib_bytes.push(out_g);
                dib_bytes.push(out_r);
            }
        }
        if pad_len > 0 {
            dib_bytes.extend_from_slice(&pad[..pad_len]);
        }
    }

    // 2) Lossless PNG bytes preserving full alpha transparency (EXIF stripped)
    let mut png_bytes = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut png_bytes);
    encoder
        .write_image(
            rgba.as_raw(),
            width,
            height,
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|e| VaultError::Internal(format!("编码剪贴板 PNG 失败: {e}")))?;

    Ok(ClipboardImagePayload {
        width,
        height,
        dib_bytes,
        png_bytes,
    })
}

#[cfg(test)]
mod audit_internal_tests {
    use super::*;
    use std::io::Cursor;

    #[tokio::test]
    async fn legacy_name_repair_is_previewed_atomic_and_keeps_the_oldest() {
        let dir = tempfile::tempdir().unwrap();
        let vault = VaultManager::new(dir.path().to_owned()).unwrap();
        vault.set_kdf_override(KdfParams {
            m_cost_kib: 8192,
            t_cost: 1,
            p_cost: 1,
            ..Default::default()
        });
        vault.init_vault("Temporary Test Vault 42").await.unwrap();
        let oldest = vault
            .create_text_file("album.txt", None, "keep")
            .await
            .unwrap();
        vault
            .create_text_file("album (1).txt", None, "reserved")
            .await
            .unwrap();
        let other = vault
            .create_text_file("different.txt", None, "another")
            .await
            .unwrap();
        let folder = vault.create_folder("folder", None).await.unwrap();
        {
            let mut state = vault.state.write().unwrap();
            let VaultState::Unlocked { unlocked, .. } = &mut *state else {
                panic!()
            };
            let mut old = unlocked.index.clone();
            old.folders[0].name = "Album.txt".into();
            old.folders[0].created_at = oldest.created_at + chrono::Duration::seconds(2);
            old.files[2].name = "ALBUM.txt".into();
            old.files[2].created_at = oldest.created_at + chrono::Duration::seconds(1);
            vault.commit_index_change(unlocked, old).unwrap();
        }
        let plan = vault.preview_name_repairs().unwrap();
        assert_eq!(plan.len(), 2);
        assert_eq!(plan[0].id, other.id);
        assert_eq!(plan[0].new_name, "ALBUM (2).txt");
        assert_eq!(plan[1].id, folder.id);
        assert_eq!(plan[1].new_name, "Album.txt (1)");
        assert_eq!(vault.get_file_entry(&other.id).unwrap().name, "ALBUM.txt");
        vault
            .create_text_file("album (2).txt", None, "new")
            .await
            .unwrap();
        assert!(vault.batch_rename(&plan, true).await.is_err());
        let plan = vault.preview_name_repairs().unwrap();
        assert_eq!(plan[0].new_name, "ALBUM (3).txt");
        assert_eq!(vault.batch_rename(&plan, true).await.unwrap(), 2);
        vault.lock();
        vault.unlock("Temporary Test Vault 42").await.unwrap();
        assert!(vault.preview_name_repairs().unwrap().is_empty());
        assert_eq!(vault.get_file_entry(&oldest.id).unwrap().name, "album.txt");
        assert_eq!(vault.read_text_file(&other.id).await.unwrap(), "another");
    }

    #[tokio::test]
    async fn rv001_legacy_duplicate_blob_id_purge_preserves_surviving_entry() {
        let dir = tempfile::TempDir::new().unwrap();
        let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(KdfParams {
            algorithm: "argon2id".to_string(),
            m_cost_kib: 8 * 1024,
            t_cost: 1,
            p_cost: 1,
        });
        vault.init_vault("RefCount#2026").await.unwrap();

        let original = vault
            .import_from_reader(
                Cursor::new(b"precious-shared-payload".to_vec()),
                "photo.txt",
                None,
                None,
            )
            .await
            .unwrap();

        // Simulate a legacy vault index where an earlier salvage created a duplicate FileEntry
        // pointing to the exact same blob_id as `original`.
        let mut dup = original.clone();
        dup.id = uuid::Uuid::new_v4().to_string();
        dup.name = "recovered_dup.txt".to_string();
        let dup_id = dup.id.clone();

        {
            let mut st = vault.state.write().unwrap();
            if let VaultState::Unlocked { unlocked, .. } = &mut *st {
                let mut candidate = unlocked.index.clone();
                candidate.files.push(dup.clone());
                vault.commit_index_change(unlocked, candidate).unwrap();
            } else {
                panic!("vault must be unlocked");
            }
        }

        // Soft-delete and permanently purge ONLY the duplicate entry.
        vault.delete_file(&dup_id).await.unwrap();
        vault.purge_file(&dup_id).await.unwrap();

        // Shared blob must remain intact on disk and the surviving entry must still decrypt!
        assert!(
            final_blob_path(&dir.path().join("blobs"), &original.blob_id).exists(),
            "shared blob must NOT be deleted while another FileEntry still references it"
        );
        let text = vault.read_text_file(&original.id).await.unwrap();
        assert_eq!(text, "precious-shared-payload");
    }

    #[tokio::test]
    #[ignore]
    async fn perf2_listing_and_commit_benchmark() {
        let tmp = tempfile::tempdir().unwrap();
        let v = VaultManager::new(tmp.path().to_path_buf()).unwrap();
        v.set_kdf_override(KdfParams {
            algorithm: "argon2id".to_string(),
            m_cost_kib: 8 * 1024,
            t_cost: 1,
            p_cost: 1,
        });
        v.init_vault("LocalSample123!").await.unwrap();
        let seed = v.create_text_file("seed.txt", None, "x").await.unwrap();

        for n in [1_000usize, 10_000, 50_000] {
            if let VaultState::Unlocked { unlocked, .. } = &mut *v.state.write().unwrap() {
                unlocked.index.files = (0..n)
                    .map(|i| {
                        let mut f = seed.clone();
                        f.id = uuid::Uuid::new_v4().to_string();
                        f.name = format!("Item-{i:06}.txt");
                        f
                    })
                    .collect();
                unlocked.index.revision = unlocked.index.revision.saturating_add(1);
            }

            // 1. Legacy full list_contents (identical sample to report listing.rs) + serialization time
            for q in [None, Some("no-match")] {
                let mut list_times = Vec::new();
                let mut ser_times = Vec::new();
                let mut json_bytes = 0usize;
                for i in 0..12 {
                    let t0 = std::time::Instant::now();
                    let out = v.list_contents(None, None, q).unwrap();
                    let list_us = t0.elapsed().as_micros();
                    assert_eq!(out.files.len(), if q.is_some() { 0 } else { n });

                    let t1 = std::time::Instant::now();
                    let encoded = serde_json::to_vec(&out).unwrap();
                    let ser_us = t1.elapsed().as_micros();
                    if i == 0 {
                        json_bytes = encoded.len();
                    }
                    if i > 0 {
                        list_times.push(list_us);
                        ser_times.push(ser_us);
                    }
                }
                list_times.sort();
                ser_times.sort();
                println!(
                    "[PERF2-LEGACY] n={n} q={q:?} list_median_us={} ser_median_us={} json_bytes={json_bytes}",
                    list_times[5], ser_times[5]
                );
            }

            // Check indexed jumps in the same synthetic vault, in the UI's default order.
            for start in [0, n / 2, n - 100] {
                let req = PagedListingQuery {
                    sort_field: crate::models::ListSortField::Name,
                    sort_dir: crate::models::ListSortDir::Asc,
                    limit: Some(100),
                    page_start: Some(start),
                    ..Default::default()
                };
                let mut elapsed = Vec::new();
                for iteration in 0..12 {
                    let now = std::time::Instant::now();
                    let out = v.list_contents_paged(&req).unwrap();
                    let micros = now.elapsed().as_micros();
                    assert_eq!(out.files.len(), 100);
                    assert_eq!(out.files[0].name, format!("Item-{start:06}.txt"));
                    assert_eq!(out.previous_cursor.is_some(), start > 0);
                    assert_eq!(out.next_cursor.is_some(), start + 100 < n);
                    if iteration != 0 {
                        elapsed.push(micros);
                    }
                }
                elapsed.sort_unstable();
                println!(
                    "[INDEXED-PAGE] n={n} start={start} limit=100 list_median_us={}",
                    elapsed[5]
                );
            }

            // 1b. Optimized paginated lightweight listing (limit=200 page 1 + page 2)
            for q in [None, Some("no-match")] {
                let mut page1_times = Vec::new();
                let mut page1_ser_times = Vec::new();
                let mut page1_bytes = 0usize;
                let mut next_cur: Option<String> = None;
                for i in 0..12 {
                    let req = PagedListingQuery {
                        search: q.map(ToString::to_string),
                        limit: Some(200),
                        ..Default::default()
                    };
                    let t0 = std::time::Instant::now();
                    let out = v.list_contents_paged(&req).unwrap();
                    let list_us = t0.elapsed().as_micros();
                    assert_eq!(out.files.len(), if q.is_some() { 0 } else { 200.min(n) });
                    assert_eq!(out.total_files, if q.is_some() { 0 } else { n });
                    if i == 0 {
                        next_cur = out.next_cursor.clone();
                    }

                    let t1 = std::time::Instant::now();
                    let encoded = serde_json::to_vec(&out).unwrap();
                    let ser_us = t1.elapsed().as_micros();
                    if i == 0 {
                        page1_bytes = encoded.len();
                    }
                    if i > 0 {
                        page1_times.push(list_us);
                        page1_ser_times.push(ser_us);
                    }
                }
                page1_times.sort();
                page1_ser_times.sort();
                println!(
                    "[PERF2-PAGED-P1] n={n} q={q:?} list_median_us={} ser_median_us={} json_bytes={page1_bytes}",
                    page1_times[5], page1_ser_times[5]
                );

                if let Some(cur) = next_cur {
                    let mut p2_times = Vec::new();
                    let mut p2_ser_times = Vec::new();
                    let mut p2_bytes = 0usize;
                    for i in 0..12 {
                        let req = PagedListingQuery {
                            limit: Some(200),
                            cursor: Some(cur.clone()),
                            ..Default::default()
                        };
                        let t0 = std::time::Instant::now();
                        let out = v.list_contents_paged(&req).unwrap();
                        let list_us = t0.elapsed().as_micros();
                        assert_eq!(out.files.len(), 200);
                        let t1 = std::time::Instant::now();
                        let encoded = serde_json::to_vec(&out).unwrap();
                        let ser_us = t1.elapsed().as_micros();
                        if i == 0 {
                            p2_bytes = encoded.len();
                        }
                        if i > 0 {
                            p2_times.push(list_us);
                            p2_ser_times.push(ser_us);
                        }
                    }
                    p2_times.sort();
                    p2_ser_times.sort();
                    println!(
                        "[PERF2-PAGED-P2] n={n} list_median_us={} ser_median_us={} json_bytes={p2_bytes}",
                        p2_times[5], p2_ser_times[5]
                    );
                }
            }

            // 2. Write-lock & commit phase timing breakdown at n files (clone vs json vs encrypt+persist)
            if n == 10_000 || n == 50_000 {
                let mut st = v.state.write().unwrap();
                if let VaultState::Unlocked { unlocked, .. } = &mut *st {
                    let t_clone = std::time::Instant::now();
                    let candidate = unlocked.index.clone();
                    let clone_us = t_clone.elapsed().as_micros();

                    let t_json = std::time::Instant::now();
                    let json = serde_json::to_vec(&candidate).unwrap();
                    let json_us = t_json.elapsed().as_micros();

                    let t_enc = std::time::Instant::now();
                    let enc = encrypt_index_bytes(&unlocked.keys.index_key, &json).unwrap();
                    let enc_us = t_enc.elapsed().as_micros();

                    let t_disk = std::time::Instant::now();
                    let _ =
                        VaultManager::persist_index_bytes_with_backups(tmp.path(), &enc).unwrap();
                    let disk_us = t_disk.elapsed().as_micros();

                    println!(
                        "[PERF2-COMMIT] n={n} clone_us={clone_us} json_us={json_us} enc_us={enc_us} disk_us={disk_us} index_enc_bytes={}",
                        enc.len()
                    );
                }
            }
        }
    }
}
