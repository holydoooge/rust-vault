export type VaultLockState = "uninitialized" | "locked" | "unlocked" | "headermissing";

export type FileKind = "text" | "audio" | "video" | "image" | "pdf" | "other";

export interface VaultConfig {
  idle_lock_minutes: number;
  lan_port: number;
  lan_read_only: boolean;
  allow_lan_unlock: boolean;
}

export interface VaultStats {
  total_files: number;
  total_folders: number;
  total_plaintext_bytes: number;
  text_count: number;
  audio_count: number;
  video_count: number;
  image_count: number;
  other_count: number;
  trash_items_count: number;
  trash_files_count: number;
  trash_bytes: number;
}

export interface LoginLimit {
  attempts_left: number;
  retry_after_ms: number;
}

export interface VaultStatus {
  state: VaultLockState;
  login_limit?: LoginLimit;
  vault_dir: string;
  portable?: boolean;
  check_updates?: boolean;
  external_vault?: boolean;
  config: VaultConfig;
  idle_remaining_secs: number | null;
  stats: VaultStats | null;
  active_lan_sessions: number;
  password_hint: string | null;
  has_recovery_key: boolean;
  recovery_key_id: string | null;
  recovery_created_at: string | null;
  recovery_notice: string | null;
  backup_warning?: string | null;
}

export interface SalvagedCandidate {
  blob_id: string;
  assigned_name: string;
  size: number;
  classification: string;
}

export interface VaultHealthReport {
  total_indexed_files: number;
  healthy_files: number;
  missing_or_corrupt_files: string[];
  salvaged_files: number;
  meta_backup_ok: boolean;
  index_backup_count: number;
  index_backup_up_to_date?: boolean;
  backup_warnings?: string[];
  deep_verified?: boolean;
  suspected_thumbnail_salvages?: number;
  salvaged_candidates?: SalvagedCandidate[];
  pending_purge_cleaned?: number;
  pending_purge_remaining?: number;
}

export interface GeneratedRecoveryKey {
  key_id: string;
  vault_id: string;
  recovery_key: string;
  created_at: string;
  keyfile_json: string;
}

export interface LanAuthStatus {
  can_login?: boolean;
  login_limit?: LoginLimit;
  unlocked: boolean;
  authenticated: boolean;
  cookie_authenticated?: boolean;
  allow_lan_unlock: boolean;
  read_only: boolean;
  idle_remaining_secs: number | null;
  state: VaultLockState;
}

export interface FolderEntry {
  id: string;
  parent_id: string | null;
  name: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  pinned?: boolean;
  tags?: string[];
}

export interface FileEntry {
  id: string;
  folder_id: string | null;
  blob_id: string;
  thumb_blob_id: string | null;
  name: string;
  mime_type: string;
  kind: FileKind;
  size: number;
  created_at: string;
  updated_at: string;
  tags: string[];
  deleted_at: string | null;
}

export interface TrashedFolderInfo {
  folder: FolderEntry;
  nested_files: number;
  nested_bytes: number;
}

export interface TrashListingResponse {
  folders: TrashedFolderInfo[];
  files: FileEntry[];
  breadcrumbs?: FolderEntry[];
  total_trashed_files: number;
  total_trashed_bytes: number;
}

export interface FolderPreviewItem {
  id: string;
  name: string;
  kind: FileKind;
  thumb_blob_id: string | null;
}

export interface FolderSummary {
  file_count: number;
  subfolder_count: number;
  total_bytes: number;
  preview_files: FolderPreviewItem[];
}

export type SearchScope = "all" | "current" | "subtree";
export interface SearchFilters {
  scope: SearchScope;
  tags: string[];
  tag_match: "any" | "all";
}
export interface TagCount {
  name: string;
  count: number;
}
export interface TagUpdate {
  file_ids: string[];
  folder_ids: string[];
  add: string[];
  remove: string[];
}

export interface ListingResponse {
  tag_catalog?: TagCount[];
  folders: FolderEntry[];
  files: FileEntry[];
  all_folders: FolderEntry[];
  folder_summaries?: Record<string, FolderSummary>;
  stats: VaultStats;
}

export type ListSortField = "updated_at" | "created_at" | "name" | "size" | "kind";
export type ListSortDir = "asc" | "desc";

export interface ListingFileItem {
  id: string;
  folder_id?: string | null;
  blob_id?: string;
  thumb_blob_id?: string | null;
  name: string;
  mime_type: string;
  kind: FileKind;
  size: number;
  created_at: string;
  updated_at: string;
  tags?: string[];
  deleted_at?: string | null;
}

export interface PagedListingQuery {
  filters?: SearchFilters;
  page_start?: number;
  locate_file_id?: string;
  preview_kind?: FileKind;
  folder_id?: string | null;
  kind?: FileKind | null;
  search?: string | null;
  sort_field?: ListSortField;
  sort_dir?: ListSortDir;
  limit?: number;
  cursor?: string | null;
  include_meta?: boolean;
}

export interface PagedListingResponse {
  tag_catalog?: TagCount[];
  located_index?: number | null;
  revision: number;
  files: FileEntry[];
  total_files: number;
  has_more: boolean;
  next_cursor?: string | null;
  previous_cursor?: string | null;
  revision_changed?: boolean;
  folders?: FolderEntry[];
  all_folders?: FolderEntry[];
  folder_summaries?: Record<string, FolderSummary>;
  stats?: VaultStats;
}

export interface LanSessionInfo {
  session_id: string;
  client_ip: string;
  user_agent: string;
  device_label: string;
  device_kind: "mobile" | "tablet" | "desktop" | "other" | string;
  auth_mode: string;
  created_at: string;
  last_seen_at: string;
  last_seen_secs_ago: number;
  request_count: number;
}

export interface LanEndpointInfo {
  url: string;
  ip: string;
  interface_name: string;
  kind: "lan" | "vpn" | "virtual" | "loopback" | string;
  label: string;
  recommended: boolean;
}

export interface LanServerStatus {
  running: boolean;
  port: number;
  urls: string[];
  endpoints?: LanEndpointInfo[];
  cert_fingerprint_sha256: string | null;
  read_only: boolean;
  allow_lan_unlock: boolean;
  active_sessions: number;
  sessions?: LanSessionInfo[];
}

export interface ShredReport {
  requested: boolean;
  deleted_count: number;
  skipped_changed: string[];
  skipped_linked: string[];
  failed_paths: string[];
  paused_reason: string | null;
}

export interface ImportSettings {
  skip_system_files: boolean;
  skip_macos_metadata: boolean;
  skip_dot_names: boolean;
  patterns: string[];
  show_skipped: boolean;
}

export type SkipReason = "system_file" | "macos_metadata" | "dot_name" | "custom_pattern"
  | "link" | "unreadable" | "incomplete_folder" | "unsupported" | "invalid_name";

export interface ImportSkip {
  path: string;
  reason: SkipReason;
  is_folder: boolean;
}

export interface ImportOutcome {
  skipped_items: ImportSkip[];
  show_skipped: boolean;
  shred_report?: ShredReport | null;
}

export interface FilesImportSummary extends ImportOutcome {
  entries: FileEntry[];
  skipped: number;
}

export interface WebImportSummary extends ImportOutcome {
  files_imported: number;
  folders_created: number;
}

export interface PathsImportSummary extends WebImportSummary {
  total_bytes: number;
  skipped: number;
}

export interface FolderImportSummary extends PathsImportSummary {
  root_folder: FolderEntry | null;
}

export interface TextReadResponse {
  content: string;
  encoding: string;
  has_bom?: boolean;
  lossy: boolean;
  editable: boolean;
  blob_id: string;
}

export interface ImportProgress {
  current_name: string;
  completed_files: number;
  total_files: number;
}

export interface HealthCheckProgress {
  deep: boolean;
  phase: "verifying" | "salvaging" | "backups" | "done" | "cancelled" | string;
  current_name: string;
  completed_files: number;
  total_files: number;
  processed_bytes: number;
  total_bytes: number;
  corrupt_count: number;
}

export interface ExportSummary {
  files_exported: number;
  folders_created: number;
  total_bytes: number;
  target_path: string;
  failed_files?: string[];
}

export interface ExportProgress {
  current_name: string;
  completed_files: number;
  total_files: number;
  processed_bytes: number;
  total_bytes: number;
}

export interface ClipboardImageInfo {
  width: number;
  height: number;
}

export interface VideoTrackInfo {
  codec: string;
  profile: string | null;
  width: number | null;
  height: number | null;
  aspect_ratio: string | null;
  fps: number | null;
  bit_depth: number | null;
  bitrate_bps: number | null;
}

export interface AudioTrackInfo {
  codec: string;
  sample_rate_hz: number | null;
  channels: number | null;
  channel_layout: string | null;
  bit_depth: number | null;
  bitrate_bps: number | null;
  language: string | null;
}

export interface SubtitleTrackInfo {
  codec: string;
  language: string | null;
  name: string | null;
}

export interface MediaMetadataInfo {
  container: string | null;
  duration_secs: number | null;
  overall_bitrate_bps: number | null;
  video_tracks: VideoTrackInfo[];
  audio_tracks: AudioTrackInfo[];
  subtitle_tracks: SubtitleTrackInfo[];
  title: string | null;
  artist: string | null;
  album: string | null;
  year: string | null;
  encoder: string | null;
}

export interface ImageMetadataInfo {
  format: string;
  width: number;
  height: number;
  aspect_ratio: string;
  megapixels: number;
  color_type: string;
  bit_depth_per_channel: number | null;
  bits_per_pixel: number | null;
  has_alpha: boolean;
  chroma_subsampling: string | null;
  compression: string | null;
  frame_count: number | null;
  dpi_x: number | null;
  dpi_y: number | null;
  camera_make: string | null;
  camera_model: string | null;
  taken_at: string | null;
  orientation: string | null;
  software: string | null;
}

export interface TextMetadataInfo {
  encoding: string;
  line_ending: string;
  line_count: number;
  char_count: number;
  word_count: number;
  truncated: boolean;
}

export interface PdfMetadataInfo {
  version: string | null;
  page_count: number | null;
  encrypted: boolean;
}

export interface VaultStorageInfo {
  blob_id: string;
  encrypted_disk_size: number;
  chunk_size: number;
  chunk_count: number;
  cipher: string;
  has_thumbnail: boolean;
  sha256: string | null;
}

export interface FileDetailsResponse {
  entry: FileEntry;
  folder_path: string;
  storage: VaultStorageInfo;
  image: ImageMetadataInfo | null;
  media: MediaMetadataInfo | null;
  text: TextMetadataInfo | null;
  pdf: PdfMetadataInfo | null;
}

export interface SoftwareUpdate {
  version: string;
  size: number;
}

export interface AppBehaviorSettings {
  check_updates?: boolean;
  auto_start: boolean;
  startup_issue?: "legacy" | "other_copy" | "conflict" | "unavailable";
  auto_start_lan: boolean;
  close_to_tray: boolean;
}

export type AppBehaviorChange =
  | { check_updates: boolean }
  | { auto_start: "enable" | "disable" | "replace" }
  | { auto_start_lan: boolean }
  | { close_to_tray: boolean };

export interface VideoQualityOption {
  id: string;
  label: string;
  width: number;
  height: number;
  bitrate_kbps: number | null;
  is_original: boolean;
}

export interface VideoQualitiesResponse {
  width: number;
  height: number;
  duration_secs: number;
  encoder: string;
  source_fps?: number | null;
  source_video_codec?: string | null;
  source_audio_codec?: string | null;
  source_bitrate_kbps?: number | null;
  options: VideoQualityOption[];
}

export type VideoPlayMode = "stop" | "repeat-one" | "sequential";
export type AudioPlayMode = "list-loop" | "single-loop" | "shuffle";
export type AudioDesktopView = "split" | "cover" | "lyrics";

export interface AudioPlaybackMeta {
  title: string | null;
  artist: string | null;
  album: string | null;
  duration_secs: number | null;
  sample_rate_hz: number | null;
  bit_depth: number | null;
  bitrate_bps: number | null;
  codec: string | null;
  has_cover: boolean;
  cover_source: "embedded" | "folder_image" | "thumbnail" | string | null;
  lyrics: string | null;
  lyrics_source: "lrc_file" | "embedded" | string | null;
  lyrics_file_name: string | null;
}

export interface RenameChange {
  kind: "file" | "folder";
  id: string;
  parent_id: string | null;
  old_name: string;
  new_name: string;
}

export interface RenameIssue {
  row: number;
  problem: "invalid" | "conflict" | "stale";
}

export interface SpaceUsage {
  files: (Pick<FileEntry, "id" | "name" | "kind" | "size" | "folder_id"> & { disk_size: number })[];
  folders: Pick<FolderEntry, "id" | "name" | "parent_id">[];
  trash_files: number;
  trash_size: number;
  trash_disk_size: number;
  missing_blobs: number;
}

export type DuplicateMember = Pick<FileEntry, "id" | "folder_id" | "name" | "created_at" | "kind" | "mime_type" | "thumb_blob_id"> & { content_version: string };
export type CompareFile = DuplicateMember & { size: number };
export interface SameSizeGroup {
  size: number;
  versions: DuplicateMember[][];
  unreadable: DuplicateMember[];
}
export interface SimilarReport {
  analyzed: number;
  skipped: { file: CompareFile; reason: "unreadable" | "too_large" | "decode" | "empty" }[];
  limited: boolean;
  pairs: { left: CompareFile; right: CompareFile; score: number }[];
}

export interface DuplicateReport {
  same_size_groups?: SameSizeGroup[];
  similar?: SimilarReport | null;
  revision: number;
  total_files: number;
  checked_files: number;
  unreadable_files: number;
  groups: {
    size: number;
    files: DuplicateMember[];
  }[];
}

export interface DuplicateReview {
  revision: number;
  files: CompareFile[] | null;
}

export interface DuplicateProgress {
  total_files: number;
  completed_files: number;
  total_bytes: number;
  completed_bytes: number;
}

export interface DuplicateCleanup {
  revision: number;
  groups: { keep_id: string; file_ids: string[] }[];
  manual_ids?: string[];
}

export interface LibraryPreferences {
  fileThumbnails: boolean;
  folderThumbnails: boolean;
  blurThumbnails: boolean;
  thumbnailBlur: number;
  thumbnailTransparency: number;
  continuous: boolean;
  pageSize: 50 | 100 | 200;
}
