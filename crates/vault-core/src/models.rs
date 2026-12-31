use crate::import_rules::{ImportSettings, ImportSkip};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KdfParams {
    pub algorithm: String,
    pub m_cost_kib: u32,
    pub t_cost: u32,
    pub p_cost: u32,
}

impl Default for KdfParams {
    fn default() -> Self {
        Self {
            algorithm: "argon2id".to_string(),
            m_cost_kib: 65_536, // 64 MiB
            t_cost: 3,
            p_cost: 4,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecoveryKeySlot {
    pub key_id: String,
    pub mk_nonce_b64: String,
    pub mk_ciphertext_b64: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeneratedRecoveryKey {
    pub key_id: String,
    pub vault_id: String,
    pub recovery_key: String,
    pub created_at: DateTime<Utc>,
    pub keyfile_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultMeta {
    pub version: u32,
    pub vault_id: String,
    pub kdf: KdfParams,
    pub salt_b64: String,
    pub mk_nonce_b64: String,
    pub mk_ciphertext_b64: String,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub password_hint: Option<String>,
    #[serde(default)]
    pub recovery_slot: Option<RecoveryKeySlot>,
}

fn default_theme() -> String {
    "system".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultConfig {
    pub idle_lock_minutes: u64,
    pub lan_port: u16,
    pub lan_read_only: bool,
    pub allow_lan_unlock: bool,
    #[serde(default = "default_theme")]
    pub theme: String,
}

impl Default for VaultConfig {
    fn default() -> Self {
        Self {
            idle_lock_minutes: 15,
            lan_port: 8443,
            lan_read_only: false,
            allow_lan_unlock: false,
            theme: default_theme(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    Text,
    Audio,
    Video,
    Image,
    Pdf,
    Other,
}

pub fn is_known_text_basename(filename: &str) -> bool {
    let base = Path::new(filename)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(filename)
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "dockerfile"
            | "makefile"
            | "cmakelists.txt"
            | "gemfile"
            | "rakefile"
            | "justfile"
            | "procfile"
            | ".gitignore"
            | ".gitattributes"
            | ".gitmodules"
            | ".dockerignore"
            | ".editorconfig"
            | ".npmrc"
            | ".yarnrc"
            | ".prettierrc"
            | ".eslintrc"
            | ".browserslistrc"
            | ".env"
            | ".htaccess"
            | "license"
            | "readme"
            | "changelog"
    ) || base.starts_with(".env.")
        || base.starts_with("dockerfile.")
        || base.ends_with(".dockerfile")
}

/// Checks whether a byte prefix looks like an MPEG-TS (188-byte) or BDAV M2TS (192-byte) stream
/// rather than TypeScript source code.
pub fn looks_like_mpeg_ts(sample: &[u8]) -> bool {
    if sample.len() >= 188 * 2
        && sample[0] == 0x47
        && sample[188] == 0x47
        && (sample.len() < 376 || sample[376] == 0x47)
    {
        return true;
    }
    if sample.len() >= 192 * 2 + 4
        && sample[4] == 0x47
        && sample[196] == 0x47
        && (sample.len() < 388 || sample[388] == 0x47)
    {
        return true;
    }
    // Single-packet non-UTF-8 MPEG-TS payload starting with sync byte 0x47
    if sample.len() >= 188 && sample[0] == 0x47 && std::str::from_utf8(sample).is_err() {
        return true;
    }
    false
}

impl FileKind {
    pub fn classify_with_sample(filename: &str, mime: &str, sample: Option<&[u8]>) -> Self {
        if is_known_text_basename(filename) {
            return FileKind::Text;
        }

        let ext = Path::new(filename)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        if ext == "ts" {
            if let Some(bytes) = sample {
                if looks_like_mpeg_ts(bytes) {
                    return FileKind::Video;
                }
                return FileKind::Text;
            }
            if mime.eq_ignore_ascii_case("video/mp2t") || mime.starts_with("video/") {
                return FileKind::Video;
            }
            return FileKind::Text;
        }

        if matches!(
            ext.as_str(),
            "mp4" | "m4v" | "webm" | "ogv" | "mov" | "mkv" | "avi" | "flv" | "m2ts"
        ) || mime.starts_with("video/")
        {
            return FileKind::Video;
        }

        if matches!(
            ext.as_str(),
            "mp3" | "wav" | "flac" | "ogg" | "oga" | "m4a" | "aac" | "opus" | "wma"
        ) || mime.starts_with("audio/")
        {
            return FileKind::Audio;
        }

        if matches!(
            ext.as_str(),
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "avif"
        ) || mime.starts_with("image/")
        {
            return FileKind::Image;
        }

        if ext == "pdf" || mime == "application/pdf" {
            return FileKind::Pdf;
        }

        if matches!(
            ext.as_str(),
            "txt"
                | "text"
                | "md"
                | "markdown"
                | "mdx"
                | "json"
                | "jsonc"
                | "toml"
                | "yaml"
                | "yml"
                | "xml"
                | "csv"
                | "tsv"
                | "log"
                | "ini"
                | "conf"
                | "cfg"
                | "env"
                | "properties"
                | "rs"
                | "py"
                | "js"
                | "mjs"
                | "cjs"
                | "ts"
                | "mts"
                | "cts"
                | "tsx"
                | "jsx"
                | "vue"
                | "svelte"
                | "html"
                | "htm"
                | "css"
                | "scss"
                | "less"
                | "sql"
                | "sh"
                | "bash"
                | "zsh"
                | "ps1"
                | "bat"
                | "cmd"
                | "c"
                | "cpp"
                | "cc"
                | "h"
                | "hpp"
                | "cs"
                | "go"
                | "java"
                | "kt"
                | "kts"
                | "php"
                | "rb"
                | "swift"
                | "lua"
                | "diff"
                | "patch"
                | "srt"
                | "vtt"
                | "lrc"
                | "dockerfile"
                | "gitignore"
        ) || mime.starts_with("text/")
            || mime == "application/json"
            || mime == "application/xml"
        {
            return FileKind::Text;
        }

        FileKind::Other
    }

    pub fn classify(filename: &str, mime: &str) -> Self {
        Self::classify_with_sample(filename, mime, None)
    }
}

pub fn detect_mime_with_sample(filename: &str, sample: Option<&[u8]>) -> String {
    if is_known_text_basename(filename) {
        return "text/plain; charset=utf-8".to_string();
    }

    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if ext == "ts" {
        if let Some(bytes) = sample {
            if looks_like_mpeg_ts(bytes) {
                return "video/mp2t".to_string();
            }
        }
        return "text/typescript; charset=utf-8".to_string();
    }

    match ext.as_str() {
        "md" | "markdown" | "mdx" => "text/markdown; charset=utf-8".to_string(),
        "txt" | "log" | "rs" | "toml" | "yaml" | "yml" | "ini" | "conf" | "cfg" | "env"
        | "properties" | "ps1" | "sh" | "bash" | "zsh" | "dockerfile" | "gitignore" => {
            "text/plain; charset=utf-8".to_string()
        }
        "tsx" | "mts" | "cts" => "text/typescript; charset=utf-8".to_string(),
        "jsonc" => "application/json; charset=utf-8".to_string(),
        "mp4" | "m4v" => "video/mp4".to_string(),
        "m2ts" => "video/mp2t".to_string(),
        "webm" => "video/webm".to_string(),
        "mkv" => "video/x-matroska".to_string(),
        "mov" => "video/quicktime".to_string(),
        "mp3" => "audio/mpeg".to_string(),
        "m4a" => "audio/mp4".to_string(),
        "flac" => "audio/flac".to_string(),
        "wav" => "audio/wav".to_string(),
        "ogg" | "oga" => "audio/ogg".to_string(),
        "opus" => "audio/opus".to_string(),
        "aac" => "audio/aac".to_string(),
        _ => mime_guess::from_path(filename)
            .first_or_octet_stream()
            .to_string(),
    }
}

pub fn detect_mime(filename: &str) -> String {
    detect_mime_with_sample(filename, None)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderEntry {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub delete_batch_id: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileEntry {
    pub id: String,
    pub folder_id: Option<String>,
    pub blob_id: String,
    #[serde(default)]
    pub thumb_blob_id: Option<String>,
    pub name: String,
    pub mime_type: String,
    pub kind: FileKind,
    pub size: u64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub delete_batch_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultIndex {
    pub version: u32,
    #[serde(default)]
    pub revision: u64,
    pub folders: Vec<FolderEntry>,
    pub files: Vec<FileEntry>,
    #[serde(default)]
    pub pending_purge_blobs: Vec<String>,
    #[serde(default)]
    pub import_settings: ImportSettings,
}

impl Default for VaultIndex {
    fn default() -> Self {
        Self {
            version: 1,
            revision: 0,
            folders: Vec::new(),
            files: Vec::new(),
            pending_purge_blobs: Vec::new(),
            import_settings: ImportSettings::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VaultLockState {
    Uninitialized,
    Locked,
    Unlocked,
    HeaderMissing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultStats {
    pub total_files: usize,
    pub total_folders: usize,
    pub total_plaintext_bytes: u64,
    pub text_count: usize,
    pub audio_count: usize,
    pub video_count: usize,
    pub image_count: usize,
    pub other_count: usize,
    #[serde(default)]
    pub trash_items_count: usize,
    #[serde(default)]
    pub trash_files_count: usize,
    #[serde(default)]
    pub trash_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrashedFolderInfo {
    pub folder: FolderEntry,
    pub nested_files: usize,
    pub nested_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrashListingResponse {
    pub folders: Vec<TrashedFolderInfo>,
    pub files: Vec<FileEntry>,
    #[serde(default)]
    pub breadcrumbs: Vec<FolderEntry>,
    pub total_trashed_files: usize,
    pub total_trashed_bytes: u64,
}

/// Relative time from the server, independent of the browser's wall clock.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct LoginLimit {
    pub attempts_left: u8,
    pub retry_after_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultStatus {
    pub state: VaultLockState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_limit: Option<LoginLimit>,
    pub vault_dir: String,
    pub config: VaultConfig,
    pub idle_remaining_secs: Option<u64>,
    pub stats: Option<VaultStats>,
    pub active_lan_sessions: usize,
    #[serde(default)]
    pub password_hint: Option<String>,
    #[serde(default)]
    pub has_recovery_key: bool,
    #[serde(default)]
    pub recovery_key_id: Option<String>,
    #[serde(default)]
    pub recovery_created_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub recovery_notice: Option<String>,
    #[serde(default)]
    pub backup_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SalvagedCandidate {
    pub blob_id: String,
    pub assigned_name: String,
    pub size: u64,
    /// "candidate" | "suspected_thumbnail" | "unknown"
    pub classification: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultHealthReport {
    pub total_indexed_files: usize,
    pub healthy_files: usize,
    pub missing_or_corrupt_files: Vec<String>,
    pub salvaged_files: usize,
    pub meta_backup_ok: bool,
    pub index_backup_count: usize,
    #[serde(default)]
    pub index_backup_up_to_date: bool,
    #[serde(default)]
    pub backup_warnings: Vec<String>,
    #[serde(default)]
    pub deep_verified: bool,
    #[serde(default)]
    pub suspected_thumbnail_salvages: usize,
    #[serde(default)]
    pub salvaged_candidates: Vec<SalvagedCandidate>,
    #[serde(default)]
    pub pending_purge_cleaned: usize,
    #[serde(default)]
    pub pending_purge_remaining: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderPreviewItem {
    pub id: String,
    pub name: String,
    pub kind: FileKind,
    pub thumb_blob_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FolderSummary {
    pub file_count: usize,
    pub subfolder_count: usize,
    pub total_bytes: u64,
    #[serde(default)]
    pub preview_files: Vec<FolderPreviewItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListingResponse {
    pub folders: Vec<FolderEntry>,
    pub files: Vec<FileEntry>,
    pub all_folders: Vec<FolderEntry>,
    #[serde(default)]
    pub folder_summaries: std::collections::HashMap<String, FolderSummary>,
    #[serde(default)]
    pub tag_catalog: Vec<TagCount>,
    pub stats: VaultStats,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ListSortField {
    #[default]
    UpdatedAt,
    CreatedAt,
    Name,
    Size,
    Kind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ListSortDir {
    Asc,
    #[default]
    Desc,
}

/// Lightweight active-file projection for large-directory paginated listings (PERF-2).
/// Omits storage-internal fields. Only clients displaying labels request tags.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListingFileItem {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumb_blob_id: Option<String>,
    pub name: String,
    pub mime_type: String,
    pub kind: FileKind,
    pub size: u64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

impl From<&FileEntry> for ListingFileItem {
    fn from(f: &FileEntry) -> Self {
        Self {
            id: f.id.clone(),
            folder_id: f.folder_id.clone(),
            thumb_blob_id: f.thumb_blob_id.clone(),
            name: f.name.clone(),
            mime_type: f.mime_type.clone(),
            kind: f.kind,
            size: f.size,
            created_at: f.created_at,
            updated_at: f.updated_at,
            tags: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchScope {
    #[default]
    All,
    Current,
    Subtree,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TagMatch {
    #[default]
    Any,
    All,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SearchFilters {
    pub scope: SearchScope,
    pub tags: Vec<String>,
    pub tag_match: TagMatch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TagCount {
    pub name: String,
    pub count: usize,
}

/// A single atomic edit of the specified items. Unmentioned labels are untouched.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TagUpdate {
    pub file_ids: Vec<String>,
    pub folder_ids: Vec<String>,
    pub add: Vec<String>,
    pub remove: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PagedListingQuery {
    #[serde(default)]
    pub filters: SearchFilters,
    #[serde(default)]
    pub include_tags: bool,
    /// Zero-based position in the combined folders-first listing for numbered pages.
    /// Omit to keep the existing file-cursor API for continuous scrolling.
    #[serde(default)]
    pub page_start: Option<usize>,
    /// Open the page containing this visible file, or center a cursor window on it.
    #[serde(default)]
    pub locate_file_id: Option<String>,
    /// Narrow a continuation to this media type without changing the original folder scope.
    #[serde(default)]
    pub preview_kind: Option<FileKind>,
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub kind: Option<FileKind>,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub sort_field: ListSortField,
    #[serde(default)]
    pub sort_dir: ListSortDir,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub include_meta: Option<bool>,
}

impl Default for PagedListingQuery {
    fn default() -> Self {
        Self {
            filters: SearchFilters::default(),
            include_tags: false,
            page_start: None,
            locate_file_id: None,
            preview_kind: None,
            folder_id: None,
            kind: None,
            search: None,
            sort_field: ListSortField::UpdatedAt,
            sort_dir: ListSortDir::Desc,
            limit: Some(200),
            cursor: None,
            include_meta: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PagedListingResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_catalog: Option<Vec<TagCount>>,
    /// Zero-based offset including the folders displayed before files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub located_index: Option<usize>,
    pub revision: u64,
    pub files: Vec<ListingFileItem>,
    pub total_files: usize,
    pub has_more: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    /// A reverse cursor before the first file of an indexed page, for media previews.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_cursor: Option<String>,
    #[serde(default)]
    pub revision_changed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folders: Option<Vec<FolderEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all_folders: Option<Vec<FolderEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_summaries: Option<std::collections::HashMap<String, FolderSummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stats: Option<VaultStats>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanSessionInfo {
    pub session_id: String,
    pub client_ip: String,
    pub user_agent: String,
    pub device_label: String,
    /// "mobile" | "tablet" | "desktop" | "other"
    pub device_kind: String,
    /// "Cookie" | "Bearer" | "Cookie / Bearer"
    pub auth_mode: String,
    pub created_at: DateTime<Utc>,
    pub last_seen_at: DateTime<Utc>,
    pub last_seen_secs_ago: u64,
    pub request_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LanEndpointInfo {
    pub url: String,
    pub ip: String,
    /// Raw OS network interface name (e.g. "WLAN", "以太网", "vEthernet (Default Switch)")
    pub interface_name: String,
    /// "lan" | "vpn" | "virtual" | "loopback"
    pub kind: String,
    /// Human-readable category label (e.g. "Wi-Fi", "有线网络", "VPN / 代理", "虚拟网卡", "本机回环")
    pub label: String,
    pub recommended: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanServerStatus {
    pub running: bool,
    pub port: u16,
    pub urls: Vec<String>,
    #[serde(default)]
    pub endpoints: Vec<LanEndpointInfo>,
    pub cert_fingerprint_sha256: Option<String>,
    pub read_only: bool,
    pub allow_lan_unlock: bool,
    pub active_sessions: usize,
    #[serde(default)]
    pub sessions: Vec<LanSessionInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ShredReport {
    pub requested: bool,
    pub deleted_count: usize,
    #[serde(default)]
    pub skipped_changed: Vec<String>,
    #[serde(default)]
    pub skipped_linked: Vec<String>,
    #[serde(default)]
    pub failed_paths: Vec<String>,
    #[serde(default)]
    pub paused_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FilesImportSummary {
    pub entries: Vec<FileEntry>,
    pub skipped: usize,
    #[serde(default)]
    pub skipped_items: Vec<ImportSkip>,
    pub show_skipped: bool,
    #[serde(default)]
    pub shred_report: Option<ShredReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderImportSummary {
    pub root_folder: Option<FolderEntry>,
    pub folders_created: usize,
    pub files_imported: usize,
    pub total_bytes: u64,
    pub skipped: usize,
    #[serde(default)]
    pub skipped_items: Vec<ImportSkip>,
    pub show_skipped: bool,
    #[serde(default)]
    pub shred_report: Option<ShredReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathsImportSummary {
    pub files_imported: usize,
    pub folders_created: usize,
    pub total_bytes: u64,
    pub skipped: usize,
    #[serde(default)]
    pub skipped_items: Vec<ImportSkip>,
    pub show_skipped: bool,
    #[serde(default)]
    pub shred_report: Option<ShredReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextReadResponse {
    pub content: String,
    pub encoding: String,
    pub has_bom: bool,
    pub editable: bool,
    pub lossy: bool,
    pub blob_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportProgress {
    pub current_name: String,
    pub completed_files: usize,
    pub total_files: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthCheckProgress {
    pub deep: bool,
    /// "verifying" | "salvaging" | "backups" | "done" | "cancelled"
    pub phase: String,
    pub current_name: String,
    pub completed_files: usize,
    pub total_files: usize,
    pub processed_bytes: u64,
    pub total_bytes: u64,
    pub corrupt_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportSummary {
    pub files_exported: usize,
    pub folders_created: usize,
    pub total_bytes: u64,
    pub target_path: String,
    #[serde(default)]
    pub failed_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportProgress {
    pub current_name: String,
    pub completed_files: usize,
    pub total_files: usize,
    pub processed_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct ClipboardImagePayload {
    pub width: u32,
    pub height: u32,
    /// Standard 24-bit BGR bottom-up CF_DIB payload (BITMAPINFOHEADER + pixels, alpha composited on white)
    pub dib_bytes: Vec<u8>,
    /// Lossless PNG bytes preserving full alpha transparency (EXIF-stripped)
    pub png_bytes: Vec<u8>,
}

impl Drop for ClipboardImagePayload {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.dib_bytes.zeroize();
        self.png_bytes.zeroize();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoTrackInfo {
    pub codec: String,
    pub profile: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub aspect_ratio: Option<String>,
    pub fps: Option<f64>,
    pub bit_depth: Option<u8>,
    pub bitrate_bps: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioTrackInfo {
    pub codec: String,
    pub sample_rate_hz: Option<u32>,
    pub channels: Option<u16>,
    pub channel_layout: Option<String>,
    pub bit_depth: Option<u8>,
    pub bitrate_bps: Option<u64>,
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubtitleTrackInfo {
    pub codec: String,
    pub language: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaMetadataInfo {
    pub container: Option<String>,
    pub duration_secs: Option<f64>,
    pub overall_bitrate_bps: Option<u64>,
    pub video_tracks: Vec<VideoTrackInfo>,
    pub audio_tracks: Vec<AudioTrackInfo>,
    pub subtitle_tracks: Vec<SubtitleTrackInfo>,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub year: Option<String>,
    pub encoder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageMetadataInfo {
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub aspect_ratio: String,
    pub megapixels: f64,
    pub color_type: String,
    pub bit_depth_per_channel: Option<u8>,
    pub bits_per_pixel: Option<u8>,
    pub has_alpha: bool,
    pub chroma_subsampling: Option<String>,
    pub compression: Option<String>,
    pub frame_count: Option<u32>,
    pub dpi_x: Option<u32>,
    pub dpi_y: Option<u32>,
    pub camera_make: Option<String>,
    pub camera_model: Option<String>,
    pub taken_at: Option<String>,
    pub orientation: Option<String>,
    pub software: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextMetadataInfo {
    pub encoding: String,
    pub line_ending: String,
    pub line_count: usize,
    pub char_count: usize,
    pub word_count: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PdfMetadataInfo {
    pub version: Option<String>,
    pub page_count: Option<usize>,
    pub encrypted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultStorageInfo {
    pub blob_id: String,
    pub encrypted_disk_size: u64,
    pub chunk_size: u32,
    pub chunk_count: u64,
    pub cipher: String,
    pub has_thumbnail: bool,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileDetailsResponse {
    pub entry: FileEntry,
    pub folder_path: String,
    pub storage: VaultStorageInfo,
    pub image: Option<ImageMetadataInfo>,
    pub media: Option<MediaMetadataInfo>,
    pub text: Option<TextMetadataInfo>,
    pub pdf: Option<PdfMetadataInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VideoQualityOption {
    /// "original", "1080p", "720p", "480p", "360p"
    pub id: String,
    /// Human-readable label, e.g. "原画 (1080P)", "720P", "480P", "360P"
    pub label: String,
    pub width: u32,
    pub height: u32,
    /// Approximate target total bitrate in kbps (None for original passthrough)
    pub bitrate_kbps: Option<u32>,
    pub is_original: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoQualitiesResponse {
    pub width: u32,
    pub height: u32,
    pub duration_secs: f64,
    /// Active H.264 encoder name (e.g. "h264_nvenc", "h264_mf", "libx264")
    pub encoder: String,
    #[serde(default)]
    pub source_fps: Option<f64>,
    #[serde(default)]
    pub source_video_codec: Option<String>,
    #[serde(default)]
    pub source_audio_codec: Option<String>,
    #[serde(default)]
    pub source_bitrate_kbps: Option<u32>,
    pub options: Vec<VideoQualityOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioPlaybackMeta {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration_secs: Option<f64>,
    pub sample_rate_hz: Option<u32>,
    pub bit_depth: Option<u8>,
    pub bitrate_bps: Option<u64>,
    pub codec: Option<String>,
    pub has_cover: bool,
    /// "embedded" | "folder_image" | "thumbnail"
    pub cover_source: Option<String>,
    pub lyrics: Option<String>,
    /// "lrc_file" | "embedded"
    pub lyrics_source: Option<String>,
    pub lyrics_file_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    File,
    Folder,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenameChange {
    pub kind: EntryKind,
    pub id: String,
    pub parent_id: Option<String>,
    pub old_name: String,
    pub new_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RenameProblem {
    Invalid,
    Conflict,
    Stale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenameIssue {
    pub row: usize,
    pub problem: RenameProblem,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateMember {
    pub id: String,
    /// Opaque version of the encrypted object, independent of its plaintext.
    pub content_version: String,
    pub name: String,
    pub kind: FileKind,
    pub mime_type: String,
    pub thumb_blob_id: Option<String>,
    pub folder_id: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateGroup {
    pub size: u64,
    pub files: Vec<DuplicateMember>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateReport {
    pub revision: u64,
    pub groups: Vec<DuplicateGroup>,
    #[serde(default)]
    pub same_size_groups: Vec<SameSizeGroup>,
    #[serde(default)]
    pub similar: Option<SimilarReport>,
    pub total_files: usize,
    pub checked_files: usize,
    pub unreadable_files: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateReviewRequest {
    pub revision: u64,
    pub file_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateReview {
    pub revision: u64,
    /// None when unchanged. Otherwise only the requested, still active files.
    pub files: Option<Vec<SimilarFile>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateProgress {
    pub total_files: usize,
    pub completed_files: usize,
    pub total_bytes: u64,
    pub completed_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateSelection {
    pub keep_id: String,
    pub file_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateCleanup {
    pub revision: u64,
    /// Verified against a retained copy before any file is trashed.
    pub groups: Vec<DuplicateSelection>,
    /// Explicitly selected by the user, with no claim of byte equality.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub manual_ids: Vec<String>,
}

/// Each inner list is one unique content version. No hashes leave the vault.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SameSizeGroup {
    pub size: u64,
    pub versions: Vec<Vec<DuplicateMember>>,
    pub unreadable: Vec<DuplicateMember>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimilarFile {
    #[serde(flatten)]
    pub file: DuplicateMember,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimilarPair {
    pub left: SimilarFile,
    pub right: SimilarFile,
    pub score: u8,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SampleFailure {
    Unreadable,
    TooLarge,
    Decode,
    Empty,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkippedSample {
    pub file: SimilarFile,
    pub reason: SampleFailure,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct SimilarReport {
    pub analyzed: usize,
    pub skipped: Vec<SkippedSample>,
    pub limited: bool,
    pub pairs: Vec<SimilarPair>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpaceFile {
    pub id: String,
    pub name: String,
    pub folder_id: Option<String>,
    pub kind: FileKind,
    pub size: u64,
    pub disk_size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpaceFolder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct SpaceUsage {
    pub files: Vec<SpaceFile>,
    pub folders: Vec<SpaceFolder>,
    pub trash_files: usize,
    pub trash_size: u64,
    pub trash_disk_size: u64,
    pub missing_blobs: usize,
}
