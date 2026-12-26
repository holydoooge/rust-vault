mod clipboard;

use clipboard::ClipboardGuard;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, State, Theme, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use vault_core::import_rules::ImportSettings;
use vault_core::models::{
    AudioPlaybackMeta, DuplicateCleanup, DuplicateProgress, DuplicateReport, DuplicateReview,
    DuplicateReviewRequest, ExportSummary, FileDetailsResponse, FileEntry, FileKind,
    FilesImportSummary, FolderEntry, FolderImportSummary, GeneratedRecoveryKey, LanServerStatus,
    ListingResponse, PagedListingQuery, PagedListingResponse, PathsImportSummary, RenameChange,
    RenameIssue, SearchFilters, SpaceUsage, TagUpdate, TextReadResponse, TrashListingResponse,
    VaultConfig, VaultHealthReport, VaultStatus, VideoQualitiesResponse,
};
use vault_core::server::{LanServerController, LocalMediaServer};
use vault_core::tls::ensure_rustls_provider;
use vault_core::vault::VaultManager;

struct AppState {
    vault: Arc<VaultManager>,
    lan: Arc<LanServerController>,
    clipboard: Arc<ClipboardGuard>,
    local_media_port: u16,
    close_to_tray: Arc<AtomicBool>,
    force_exit: Arc<AtomicBool>,
    _local_server: LocalMediaServer,
    _watchdog: tokio::task::JoinHandle<()>,
}

impl AppState {
    fn require_desktop(&self) -> Result<(), String> {
        self.vault
            .is_unlocked()
            .then_some(())
            .ok_or_else(|| vault_core::error::VaultError::Locked.to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClipboardImageInfo {
    pub width: u32,
    pub height: u32,
}

fn default_pref_theme() -> String {
    "system".to_string()
}

fn default_pref_language() -> String {
    "zh-CN".to_string()
}

const APP_TITLE: &str = "RustVault";

struct DesktopLocaleStrings {
    tray_show: &'static str,
    tray_lock: &'static str,
    tray_quit: &'static str,
}

fn desktop_locale_strings(locale: &str) -> DesktopLocaleStrings {
    match locale.trim() {
        "en" | "en-US" | "en-GB" => DesktopLocaleStrings {
            tray_show: "Show Main Window",
            tray_lock: "Lock Desktop App",
            tray_quit: "Quit RustVault",
        },
        "ja" | "ja-JP" => DesktopLocaleStrings {
            tray_show: "メインウィンドウを表示",
            tray_lock: "デスクトップ版をロック",
            tray_quit: "RustVault を終了",
        },
        _ => DesktopLocaleStrings {
            tray_show: "显示主窗口",
            tray_lock: "锁定桌面客户端",
            tray_quit: "完全退出 RustVault",
        },
    }
}

fn build_tray_menu(app: &tauri::AppHandle, locale: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let s = desktop_locale_strings(locale);
    let show_item = MenuItem::with_id(app, "tray_show", s.tray_show, true, None::<&str>)?;
    let lock_item = MenuItem::with_id(app, "tray_lock", s.tray_lock, true, None::<&str>)?;
    let sep_item = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "tray_quit", s.tray_quit, true, None::<&str>)?;
    Menu::with_items(app, &[&show_item, &lock_item, &sep_item, &quit_item])
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppBehaviorSettings {
    pub auto_start: bool,
    pub auto_start_lan: bool,
    pub close_to_tray: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct LibraryPreferences {
    file_thumbnails: bool,
    folder_thumbnails: bool,
    blur_thumbnails: bool,
    thumbnail_blur: u8,
    thumbnail_transparency: u8,
    continuous: bool,
    page_size: u16,
}

impl Default for LibraryPreferences {
    fn default() -> Self {
        Self {
            file_thumbnails: true,
            folder_thumbnails: true,
            blur_thumbnails: false,
            thumbnail_blur: 50,
            thumbnail_transparency: 0,
            continuous: false,
            page_size: 100,
        }
    }
}

#[tauri::command]
fn get_library_preferences() -> LibraryPreferences {
    load_app_prefs().library
}

#[tauri::command]
fn set_library_preferences(library: LibraryPreferences) -> Result<(), String> {
    if !matches!(library.page_size, 50 | 100 | 200) {
        return Err("每页条目数无效".into());
    }
    if library.thumbnail_blur > 100 || library.thumbnail_transparency > 100 {
        return Err("缩略图模糊度和透明度应在 0% 至 100% 之间".into());
    }
    let mut prefs = load_app_prefs();
    prefs.library = library;
    save_app_prefs(&prefs)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AppPrefs {
    #[serde(default)]
    library: LibraryPreferences,
    vault_dir: String,
    #[serde(default = "default_pref_theme")]
    theme: String,
    #[serde(default = "default_pref_language")]
    language: String,
    #[serde(default)]
    auto_start: bool,
    #[serde(default)]
    auto_start_lan: bool,
    #[serde(default)]
    close_to_tray: bool,
}

fn prefs_file_path() -> PathBuf {
    let base = dirs::config_dir()
        .or_else(dirs::data_local_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("RustVault").join("prefs.json")
}

fn default_vault_dir() -> PathBuf {
    let base = dirs::data_local_dir()
        .or_else(dirs::document_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("RustVault").join("DefaultVault")
}

fn load_app_prefs() -> AppPrefs {
    let p = prefs_file_path();
    if let Ok(raw) = std::fs::read_to_string(&p) {
        if let Ok(mut prefs) = serde_json::from_str::<AppPrefs>(&raw) {
            if prefs.vault_dir.trim().is_empty() {
                prefs.vault_dir = default_vault_dir().to_string_lossy().to_string();
            }
            if !matches!(prefs.theme.as_str(), "system" | "light" | "dark") {
                prefs.theme = "system".to_string();
            }
            if !matches!(prefs.language.as_str(), "system" | "zh-CN" | "en" | "ja") {
                prefs.language = "zh-CN".to_string();
            }
            return prefs;
        }
    }
    AppPrefs {
        library: LibraryPreferences::default(),
        vault_dir: default_vault_dir().to_string_lossy().to_string(),
        theme: "system".to_string(),
        language: "zh-CN".to_string(),
        auto_start: false,
        auto_start_lan: false,
        close_to_tray: false,
    }
}

fn save_app_prefs_to_path(p: &Path, prefs: &AppPrefs) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("无法创建偏好设置目录 {}: {e}", parent.display()))?;
    }
    let json =
        serde_json::to_string_pretty(prefs).map_err(|e| format!("序列化偏好设置失败: {e}"))?;
    let mut tmp_os = p.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp = PathBuf::from(tmp_os);
    {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&tmp)
            .map_err(|e| format!("无法写入临时偏好文件: {e}"))?;
        f.write_all(json.as_bytes())
            .map_err(|e| format!("写入偏好数据失败: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("同步偏好文件到磁盘失败: {e}"))?;
    }
    if let Err(e) = std::fs::rename(&tmp, p) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("保存偏好文件失败（重启后可能无法保留设置）: {e}"));
    }
    Ok(())
}

fn save_app_prefs(prefs: &AppPrefs) -> Result<(), String> {
    save_app_prefs_to_path(&prefs_file_path(), prefs)
}

fn save_vault_dir(dir: &Path) -> Result<(), String> {
    let mut prefs = load_app_prefs();
    prefs.vault_dir = dir.to_string_lossy().to_string();
    save_app_prefs(&prefs)
}

fn theme_str_to_tauri(theme: &str) -> Option<Theme> {
    match theme {
        "dark" => Some(Theme::Dark),
        "light" => Some(Theme::Light),
        _ => None, // Follow Windows OS theme automatically
    }
}

fn err_str<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn format_autostart_command(exe_path: &Path) -> String {
    let raw = exe_path.to_string_lossy();
    let cleaned = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    format!("\"{cleaned}\" --autostart")
}

#[cfg(windows)]
const WINDOWS_RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const WINDOWS_RUN_VALUE: &str = "RustVault";

#[cfg(windows)]
fn get_windows_autostart_enabled() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    match hkcu.open_subkey(WINDOWS_RUN_KEY) {
        Ok(key) => key
            .get_value::<String, _>(WINDOWS_RUN_VALUE)
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false),
        Err(_) => false,
    }
}

#[cfg(not(windows))]
fn get_windows_autostart_enabled() -> bool {
    false
}

#[cfg(windows)]
fn set_windows_autostart(enabled: bool) -> Result<(), String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_SET_VALUE};
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if enabled {
        let exe = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {e}"))?;
        let cmd = format_autostart_command(&exe);
        let (key, _) = hkcu
            .create_subkey(WINDOWS_RUN_KEY)
            .map_err(|e| format!("无法写入 Windows 启动项注册表: {e}"))?;
        key.set_value(WINDOWS_RUN_VALUE, &cmd)
            .map_err(|e| format!("无法保存开机自启动配置: {e}"))?;
    } else if let Ok(key) = hkcu.open_subkey_with_flags(WINDOWS_RUN_KEY, KEY_SET_VALUE) {
        if let Err(e) = key.delete_value(WINDOWS_RUN_VALUE) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(format!("无法移除开机自启动配置: {e}"));
            }
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn set_windows_autostart(_enabled: bool) -> Result<(), String> {
    Ok(())
}

fn show_and_focus_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn get_app_theme() -> String {
    load_app_prefs().theme
}

#[tauri::command]
fn set_app_theme(app: tauri::AppHandle, theme: String) -> Result<String, String> {
    let normalized = match theme.trim() {
        "light" => "light",
        "dark" => "dark",
        _ => "system",
    };
    let mut prefs = load_app_prefs();
    prefs.theme = normalized.to_string();
    save_app_prefs(&prefs)?;

    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_theme(theme_str_to_tauri(normalized));
    }
    Ok(normalized.to_string())
}

#[tauri::command]
fn get_app_language() -> String {
    load_app_prefs().language
}

#[tauri::command]
fn set_app_language(
    app: tauri::AppHandle,
    language: String,
    resolved_locale: Option<String>,
) -> Result<String, String> {
    let normalized = match language.trim() {
        "system" => "system",
        "en" => "en",
        "ja" => "ja",
        _ => "zh-CN",
    };
    let mut prefs = load_app_prefs();
    prefs.language = normalized.to_string();
    save_app_prefs(&prefs)?;

    let effective = resolved_locale
        .as_deref()
        .filter(|s| matches!(*s, "zh-CN" | "en" | "ja"))
        .unwrap_or(if normalized == "system" {
            "zh-CN"
        } else {
            normalized
        });
    if let Some(tray) = app.tray_by_id("rustvault-tray") {
        if let Ok(menu) = build_tray_menu(&app, effective) {
            let _ = tray.set_menu(Some(menu));
        }
    }
    Ok(normalized.to_string())
}

#[tauri::command]
fn get_app_behavior_settings(state: State<'_, AppState>) -> AppBehaviorSettings {
    let prefs = load_app_prefs();
    let live_autostart = if cfg!(windows) {
        get_windows_autostart_enabled()
    } else {
        prefs.auto_start
    };
    AppBehaviorSettings {
        auto_start: live_autostart,
        auto_start_lan: prefs.auto_start_lan,
        close_to_tray: state.close_to_tray.load(Ordering::Relaxed),
    }
}

#[tauri::command]
fn update_app_behavior_settings(
    state: State<'_, AppState>,
    settings: AppBehaviorSettings,
) -> Result<AppBehaviorSettings, String> {
    state.require_desktop()?;
    let prev_autostart = if cfg!(windows) {
        get_windows_autostart_enabled()
    } else {
        load_app_prefs().auto_start
    };
    set_windows_autostart(settings.auto_start)?;
    let mut prefs = load_app_prefs();
    prefs.auto_start = settings.auto_start;
    prefs.auto_start_lan = settings.auto_start_lan;
    prefs.close_to_tray = settings.close_to_tray;
    if let Err(e) = save_app_prefs(&prefs) {
        // Roll back registry autostart if persisting prefs.json failed so OS & prefs stay consistent
        if prev_autostart != settings.auto_start {
            let _ = set_windows_autostart(prev_autostart);
        }
        return Err(e);
    }

    state
        .close_to_tray
        .store(settings.close_to_tray, Ordering::SeqCst);

    Ok(settings)
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle, state: State<'_, AppState>) {
    state.force_exit.store(true, Ordering::SeqCst);
    state.lan.stop();
    state.vault.lock();
    app.exit(0);
}

#[tauri::command]
fn get_vault_status(state: State<'_, AppState>, activity: Option<bool>) -> VaultStatus {
    if activity == Some(true) {
        state.vault.touch_activity();
    }
    state.vault.status()
}

#[tauri::command]
fn switch_vault_dir(state: State<'_, AppState>, dir: String) -> Result<VaultStatus, String> {
    let path = PathBuf::from(dir.trim());
    if path.as_os_str().is_empty() {
        return Err("目录路径不能为空".to_string());
    }
    state.lan.stop();
    state
        .vault
        .reload_directory(path.clone())
        .map_err(err_str)?;
    save_vault_dir(&path)?;
    Ok(state.vault.status())
}

#[tauri::command]
async fn init_vault(
    state: State<'_, AppState>,
    password: String,
    password_hint: Option<String>,
) -> Result<VaultStatus, String> {
    state
        .vault
        .init_vault_with_hint(&password, password_hint)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn unlock_vault(state: State<'_, AppState>, password: String) -> Result<VaultStatus, String> {
    state.vault.unlock(&password).await.map_err(err_str)
}

#[tauri::command]
fn lock_vault(state: State<'_, AppState>) -> VaultStatus {
    state.vault.lock_desktop();
    state.vault.status()
}

#[tauri::command]
async fn change_password(
    state: State<'_, AppState>,
    old_password: String,
    new_password: String,
) -> Result<(), String> {
    state
        .vault
        .change_password(&old_password, &new_password)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn set_password_hint(
    state: State<'_, AppState>,
    hint: Option<String>,
) -> Result<VaultStatus, String> {
    state.vault.set_password_hint(hint).await.map_err(err_str)
}

#[tauri::command]
async fn generate_recovery_key(state: State<'_, AppState>) -> Result<GeneratedRecoveryKey, String> {
    state.vault.generate_recovery_key().await.map_err(err_str)
}

#[tauri::command]
async fn revoke_recovery_key(state: State<'_, AppState>) -> Result<VaultStatus, String> {
    state.vault.revoke_recovery_key().await.map_err(err_str)
}

#[tauri::command]
fn export_recovery_keyfile(dest_path: String, keyfile_json: String) -> Result<(), String> {
    std::fs::write(PathBuf::from(dest_path), keyfile_json.as_bytes()).map_err(err_str)
}

#[tauri::command]
fn read_recovery_keyfile(source_path: String) -> Result<String, String> {
    let meta = std::fs::metadata(&source_path).map_err(err_str)?;
    if meta.len() > 64 * 1024 {
        return Err("应急密钥文件体积异常（应小于 64KB）".to_string());
    }
    std::fs::read_to_string(PathBuf::from(source_path)).map_err(err_str)
}

#[tauri::command]
async fn reset_password_with_recovery(
    state: State<'_, AppState>,
    recovery_input: String,
    new_password: String,
    new_hint: Option<String>,
) -> Result<VaultStatus, String> {
    state
        .vault
        .reset_password_with_recovery(&recovery_input, &new_password, new_hint)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn verify_and_salvage_vault(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    deep: Option<bool>,
) -> Result<VaultHealthReport, String> {
    let app_for_emit = app.clone();
    state
        .vault
        .verify_and_salvage_vault_with_progress(deep.unwrap_or(false), move |progress| {
            let _ = app_for_emit.emit("health-check-progress", &progress);
        })
        .await
        .map_err(err_str)
}

#[tauri::command]
fn cancel_health_check(state: State<'_, AppState>) -> bool {
    state.vault.cancel_health_check()
}

#[tauri::command]
fn clear_recovery_notice(state: State<'_, AppState>) {
    state.vault.clear_recovery_notice();
}

#[tauri::command]
fn update_vault_config(
    state: State<'_, AppState>,
    config: VaultConfig,
) -> Result<VaultConfig, String> {
    state.require_desktop()?;
    state.vault.update_config(config).map_err(err_str)
}

#[tauri::command]
fn list_contents(
    state: State<'_, AppState>,
    folder_id: Option<String>,
    kind: Option<FileKind>,
    search: Option<String>,
    filters: Option<SearchFilters>,
) -> Result<ListingResponse, String> {
    state
        .vault
        .list_filtered(
            folder_id.as_deref(),
            kind,
            search.as_deref(),
            &filters.unwrap_or_default(),
        )
        .map_err(err_str)
}

#[tauri::command]
fn list_contents_paged(
    state: State<'_, AppState>,
    query: PagedListingQuery,
) -> Result<PagedListingResponse, String> {
    state.vault.list_contents_paged(&query).map_err(err_str)
}

#[tauri::command]
async fn update_tags(state: State<'_, AppState>, change: TagUpdate) -> Result<usize, String> {
    state.vault.update_tags(&change).await.map_err(err_str)
}

#[tauri::command]
async fn create_folder(
    state: State<'_, AppState>,
    name: String,
    parent_id: Option<String>,
) -> Result<FolderEntry, String> {
    state
        .vault
        .create_folder(&name, parent_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn rename_folder(
    state: State<'_, AppState>,
    folder_id: String,
    new_name: String,
) -> Result<FolderEntry, String> {
    state
        .vault
        .rename_folder(&folder_id, &new_name)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn set_folder_pinned(
    state: State<'_, AppState>,
    folder_id: String,
    pinned: bool,
) -> Result<FolderEntry, String> {
    state
        .vault
        .set_folder_pinned(&folder_id, pinned)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn delete_folder(state: State<'_, AppState>, folder_id: String) -> Result<usize, String> {
    state.vault.delete_folder(&folder_id).await.map_err(err_str)
}

#[tauri::command]
fn get_import_settings(state: State<'_, AppState>) -> Result<ImportSettings, String> {
    state.vault.import_settings().map_err(err_str)
}

#[tauri::command]
async fn set_import_settings(
    state: State<'_, AppState>,
    settings: ImportSettings,
) -> Result<ImportSettings, String> {
    state
        .vault
        .update_import_settings(settings)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn import_local_files(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    paths: Vec<String>,
    folder_id: Option<String>,
    shred_source: bool,
) -> Result<Vec<FileEntry>, String> {
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    state
        .vault
        .import_local_files_batch_detailed(path_bufs, folder_id, shred_source, |progress| {
            let _ = app.emit("import-progress", &progress);
        })
        .await
        .map(|s| s.entries)
        .map_err(err_str)
}

#[tauri::command]
async fn import_local_files_detailed(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    paths: Vec<String>,
    folder_id: Option<String>,
    shred_source: bool,
) -> Result<FilesImportSummary, String> {
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    state
        .vault
        .import_local_files_batch_detailed(path_bufs, folder_id, shred_source, |progress| {
            let _ = app.emit("import-progress", &progress);
        })
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn import_local_folder(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    dir_path: String,
    parent_folder_id: Option<String>,
    shred_source: bool,
) -> Result<FolderImportSummary, String> {
    state
        .vault
        .import_local_folder(
            PathBuf::from(dir_path),
            parent_folder_id,
            shred_source,
            |progress| {
                let _ = app.emit("import-progress", &progress);
            },
        )
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn import_local_paths(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    paths: Vec<String>,
    folder_id: Option<String>,
    shred_source: bool,
) -> Result<PathsImportSummary, String> {
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    state
        .vault
        .import_local_paths(path_bufs, folder_id, shred_source, |progress| {
            let _ = app.emit("import-progress", &progress);
        })
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn create_text_file(
    state: State<'_, AppState>,
    name: String,
    folder_id: Option<String>,
    content: String,
) -> Result<FileEntry, String> {
    state
        .vault
        .create_text_file(&name, folder_id, &content)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn read_text_file(state: State<'_, AppState>, file_id: String) -> Result<String, String> {
    state.vault.read_text_file(&file_id).await.map_err(err_str)
}

#[tauri::command]
async fn read_text_file_with_meta(
    state: State<'_, AppState>,
    file_id: String,
) -> Result<TextReadResponse, String> {
    state
        .vault
        .read_text_file_with_meta(&file_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn get_file_details(
    state: State<'_, AppState>,
    file_id: String,
) -> Result<FileDetailsResponse, String> {
    state
        .vault
        .get_file_details(&file_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn update_text_file(
    state: State<'_, AppState>,
    file_id: String,
    content: String,
    expected_blob_id: Option<String>,
) -> Result<FileEntry, String> {
    state
        .vault
        .update_text_file_checked(&file_id, &content, expected_blob_id.as_deref())
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn rename_file(
    state: State<'_, AppState>,
    file_id: String,
    new_name: String,
) -> Result<FileEntry, String> {
    state
        .vault
        .rename_file(&file_id, &new_name)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn move_file(
    state: State<'_, AppState>,
    file_id: String,
    target_folder_id: Option<String>,
) -> Result<FileEntry, String> {
    state
        .vault
        .move_file(&file_id, target_folder_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn delete_file(
    state: State<'_, AppState>,
    file_id: String,
    revision: Option<u64>,
) -> Result<(), String> {
    state
        .vault
        .delete_file_if_current(&file_id, revision)
        .await
        .map_err(err_str)
}

#[tauri::command]
fn list_trash(
    state: State<'_, AppState>,
    folder_id: Option<String>,
) -> Result<TrashListingResponse, String> {
    state
        .vault
        .list_trash_in_folder(folder_id.as_deref())
        .map_err(err_str)
}

#[tauri::command]
async fn restore_file(state: State<'_, AppState>, file_id: String) -> Result<FileEntry, String> {
    state.vault.restore_file(&file_id).await.map_err(err_str)
}

#[tauri::command]
async fn restore_folder(
    state: State<'_, AppState>,
    folder_id: String,
) -> Result<FolderEntry, String> {
    state
        .vault
        .restore_folder(&folder_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn purge_file(state: State<'_, AppState>, file_id: String) -> Result<(), String> {
    state.vault.purge_file(&file_id).await.map_err(err_str)
}

#[tauri::command]
async fn purge_folder(state: State<'_, AppState>, folder_id: String) -> Result<usize, String> {
    state.vault.purge_folder(&folder_id).await.map_err(err_str)
}

#[tauri::command]
async fn empty_trash(state: State<'_, AppState>) -> Result<usize, String> {
    state.vault.empty_trash().await.map_err(err_str)
}

#[tauri::command]
async fn batch_move_files(
    state: State<'_, AppState>,
    file_ids: Vec<String>,
    folder_ids: Option<Vec<String>>,
    target_folder_id: Option<String>,
) -> Result<usize, String> {
    state
        .vault
        .batch_move_items(&file_ids, &folder_ids.unwrap_or_default(), target_folder_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
fn preview_rename(
    state: State<'_, AppState>,
    changes: Vec<RenameChange>,
) -> Result<Vec<RenameIssue>, String> {
    state.vault.preview_rename(&changes).map_err(err_str)
}

#[tauri::command]
fn preview_name_repairs(state: State<'_, AppState>) -> Result<Vec<RenameChange>, String> {
    state.vault.preview_name_repairs().map_err(err_str)
}

#[tauri::command]
async fn batch_rename(
    state: State<'_, AppState>,
    changes: Vec<RenameChange>,
    repair: bool,
) -> Result<usize, String> {
    state
        .vault
        .batch_rename(&changes, repair)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn space_usage(state: State<'_, AppState>) -> Result<SpaceUsage, String> {
    state.vault.space_usage().await.map_err(err_str)
}

#[tauri::command]
async fn scan_similar(
    state: State<'_, AppState>,
    job_id: String,
) -> Result<DuplicateReport, String> {
    state.vault.scan_similar(job_id).await.map_err(err_str)
}

#[tauri::command]
fn duplicate_review(
    state: State<'_, AppState>,
    request: DuplicateReviewRequest,
) -> Result<DuplicateReview, String> {
    state.vault.duplicate_review(request).map_err(err_str)
}

#[tauri::command]
async fn scan_duplicates(
    state: State<'_, AppState>,
    job_id: String,
) -> Result<DuplicateReport, String> {
    state.vault.scan_duplicates(job_id).await.map_err(err_str)
}

#[tauri::command]
fn duplicate_progress(state: State<'_, AppState>, job_id: String) -> Option<DuplicateProgress> {
    state.vault.duplicate_progress(&job_id)
}

#[tauri::command]
fn cancel_duplicate_job(state: State<'_, AppState>, job_id: String) -> bool {
    state.vault.cancel_duplicate_job(&job_id)
}

#[tauri::command]
async fn trash_duplicates(
    state: State<'_, AppState>,
    job_id: String,
    request: DuplicateCleanup,
) -> Result<usize, String> {
    state
        .vault
        .trash_duplicates(job_id, request)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn batch_delete_items(
    state: State<'_, AppState>,
    file_ids: Vec<String>,
    folder_ids: Vec<String>,
) -> Result<usize, String> {
    state
        .vault
        .batch_delete_items(&file_ids, &folder_ids)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn batch_restore_items(
    state: State<'_, AppState>,
    file_ids: Vec<String>,
    folder_ids: Vec<String>,
) -> Result<usize, String> {
    state
        .vault
        .batch_restore_items(&file_ids, &folder_ids)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn batch_purge_items(
    state: State<'_, AppState>,
    file_ids: Vec<String>,
    folder_ids: Vec<String>,
) -> Result<usize, String> {
    state
        .vault
        .batch_purge_items(&file_ids, &folder_ids)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn export_files_to_dir(
    state: State<'_, AppState>,
    file_ids: Vec<String>,
    dest_dir: String,
) -> Result<usize, String> {
    state
        .vault
        .export_files_to_dir(&file_ids, PathBuf::from(dest_dir))
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn export_items_to_dir(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    file_ids: Vec<String>,
    folder_ids: Vec<String>,
    dest_dir: String,
) -> Result<ExportSummary, String> {
    state
        .vault
        .export_items_to_dir_with_progress(
            &file_ids,
            &folder_ids,
            PathBuf::from(dest_dir),
            move |p| {
                let _ = app.emit("export-progress", p);
            },
        )
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn export_file(
    state: State<'_, AppState>,
    file_id: String,
    dest_path: String,
) -> Result<u64, String> {
    state
        .vault
        .export_file_to_path(&file_id, PathBuf::from(dest_path))
        .await
        .map_err(err_str)
}

#[tauri::command]
fn reveal_in_explorer(path: String, select: bool) -> Result<(), String> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err("路径不能为空".to_string());
    }
    let cleaned = raw.strip_prefix(r"\\?\").unwrap_or(raw);
    let target = PathBuf::from(cleaned);
    if !target.exists() {
        return Err("目标路径不存在，可能已被移动或删除".to_string());
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("explorer.exe");
        if select {
            let escaped = cleaned.replace('"', "");
            cmd.raw_arg(format!("/select,\"{escaped}\""));
        } else {
            cmd.arg(cleaned);
        }
        cmd.spawn()
            .map_err(|e| format!("无法打开资源管理器: {e}"))?;
        Ok(())
    }

    #[cfg(not(windows))]
    {
        let _ = select;
        Err("当前系统暂不支持打开资源管理器".to_string())
    }
}

#[tauri::command]
async fn copy_image_to_clipboard(
    state: State<'_, AppState>,
    file_id: String,
) -> Result<ClipboardImageInfo, String> {
    let authorized = state.vault.session_guard();
    let payload = state
        .vault
        .prepare_image_for_clipboard(&file_id)
        .await
        .map_err(err_str)?;
    let info = ClipboardImageInfo {
        width: payload.width,
        height: payload.height,
    };
    let clip = Arc::clone(&state.clipboard);
    tokio::task::spawn_blocking(move || clip.set_image(&payload, authorized))
        .await
        .map_err(|e| format!("剪贴板任务异常: {e}"))??;
    Ok(info)
}

#[tauri::command]
fn get_local_stream_url(state: State<'_, AppState>, file_id: String) -> Result<String, String> {
    let ticket = state.vault.issue_stream_ticket(&file_id).map_err(err_str)?;
    Ok(format!(
        "http://127.0.0.1:{}/local/files/{}/stream?ticket={}",
        state.local_media_port, file_id, ticket
    ))
}

#[tauri::command]
async fn get_video_qualities(
    state: State<'_, AppState>,
    file_id: String,
) -> Result<VideoQualitiesResponse, String> {
    state
        .vault
        .get_video_qualities(&file_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
fn get_local_hls_url(
    state: State<'_, AppState>,
    file_id: String,
    profile: String,
) -> Result<String, String> {
    let ticket = state.vault.issue_stream_ticket(&file_id).map_err(err_str)?;
    Ok(format!(
        "http://127.0.0.1:{}/local/files/{}/hls/{}/index.m3u8?ticket={}",
        state.local_media_port, file_id, profile, ticket
    ))
}

#[tauri::command]
fn release_video_transcode(state: State<'_, AppState>, file_id: String) -> Result<usize, String> {
    Ok(state.vault.release_video_transcode(&file_id).unwrap_or(0))
}

#[tauri::command]
fn get_local_thumb_url(state: State<'_, AppState>, file_id: String) -> Result<String, String> {
    let ticket = state.vault.issue_stream_ticket(&file_id).map_err(err_str)?;
    Ok(format!(
        "http://127.0.0.1:{}/local/files/{}/thumb?ticket={}",
        state.local_media_port, file_id, ticket
    ))
}

#[tauri::command]
async fn get_audio_meta(
    state: State<'_, AppState>,
    file_id: String,
) -> Result<AudioPlaybackMeta, String> {
    state
        .vault
        .get_audio_playback_meta(&file_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
fn get_local_cover_url(state: State<'_, AppState>, file_id: String) -> Result<String, String> {
    let ticket = state.vault.issue_stream_ticket(&file_id).map_err(err_str)?;
    Ok(format!(
        "http://127.0.0.1:{}/local/files/{}/cover?ticket={}",
        state.local_media_port, file_id, ticket
    ))
}

#[tauri::command]
async fn save_file_thumbnail(
    state: State<'_, AppState>,
    file_id: String,
    data: Vec<u8>,
) -> Result<FileEntry, String> {
    state
        .vault
        .save_thumbnail(&file_id, data)
        .await
        .map_err(err_str)
}

#[tauri::command]
fn get_lan_status(state: State<'_, AppState>) -> Result<LanServerStatus, String> {
    state.require_desktop()?;
    Ok(state.lan.status())
}

#[tauri::command]
async fn start_lan_server(
    state: State<'_, AppState>,
    port: Option<u16>,
) -> Result<LanServerStatus, String> {
    state.require_desktop()?;
    state.lan.start(port).await.map_err(err_str)
}

#[tauri::command]
fn stop_lan_server(state: State<'_, AppState>) -> Result<LanServerStatus, String> {
    state.require_desktop()?;
    Ok(state.lan.stop())
}

#[tauri::command]
async fn regenerate_lan_cert(state: State<'_, AppState>) -> Result<LanServerStatus, String> {
    state.require_desktop()?;
    state.lan.regenerate_cert().await.map_err(err_str)
}

#[tauri::command]
fn revoke_lan_sessions(state: State<'_, AppState>) -> Result<LanServerStatus, String> {
    state.require_desktop()?;
    state.vault.revoke_all_lan_sessions();
    Ok(state.lan.status())
}

#[tauri::command]
fn revoke_lan_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<LanServerStatus, String> {
    state.require_desktop()?;
    state.vault.revoke_lan_session_by_id(session_id.trim());
    Ok(state.lan.status())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,vault_core=info".into()),
        )
        .init();

    ensure_rustls_provider();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let prefs = load_app_prefs();
            let vault_dir = PathBuf::from(&prefs.vault_dir);
            let vault = VaultManager::new(vault_dir)
                .map_err(|e| Box::<dyn std::error::Error>::from(e.to_string()))?;
            let clipboard = Arc::new(ClipboardGuard::new());
            let clip_on_lock = Arc::clone(&clipboard);
            let on_lock_app = app.handle().clone();
            vault.set_on_lock_hook(move || {
                let _ = on_lock_app.emit("desktop-locked", ());
                if clip_on_lock.clear_if_owned() {
                    tracing::info!("保险箱锁定：已自动清空受保护的图片剪贴板");
                }
            });
            let lan = LanServerController::new(Arc::clone(&vault));

            let (local_server, watchdog) = tauri::async_runtime::block_on(async {
                let srv = LocalMediaServer::start(Arc::clone(&vault)).await?;
                let wd = vault.spawn_idle_watchdog();
                if prefs.auto_start_lan {
                    if let Err(e) = lan.start(None).await {
                        tracing::warn!("Auto-start LAN HTTPS WebUI failed: {e}");
                    }
                }
                Ok::<_, vault_core::error::VaultError>((srv, wd))
            })
            .map_err(|e| Box::<dyn std::error::Error>::from(e.to_string()))?;

            let local_media_port = local_server.port;
            let close_to_tray = Arc::new(AtomicBool::new(prefs.close_to_tray));
            let force_exit = Arc::new(AtomicBool::new(false));

            app.manage(AppState {
                vault: Arc::clone(&vault),
                lan: Arc::clone(&lan),
                clipboard: Arc::clone(&clipboard),
                local_media_port,
                close_to_tray: Arc::clone(&close_to_tray),
                force_exit: Arc::clone(&force_exit),
                _local_server: local_server,
                _watchdog: watchdog,
            });

            // Setup Windows System Tray icon & menu (localized according to saved language preference)
            let initial_locale = if prefs.language == "system" {
                "zh-CN"
            } else {
                prefs.language.as_str()
            };
            let tray_menu = build_tray_menu(app.handle(), initial_locale)?;

            let vault_tray = Arc::clone(&vault);
            let lan_tray = Arc::clone(&lan);
            let force_exit_tray = Arc::clone(&force_exit);

            let mut tray_builder = TrayIconBuilder::with_id("rustvault-tray")
                .menu(&tray_menu)
                .tooltip(APP_TITLE)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "tray_show" => show_and_focus_main_window(app),
                    "tray_lock" => {
                        vault_tray.lock_desktop();
                    }
                    "tray_quit" => {
                        force_exit_tray.store(true, Ordering::SeqCst);
                        lan_tray.stop();
                        vault_tray.lock();
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => {
                        show_and_focus_main_window(tray.app_handle());
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _tray = tray_builder.build(app)?;

            let launched_by_autostart = std::env::args().any(|a| a == "--autostart");
            let start_visible = !(launched_by_autostart && prefs.close_to_tray);

            // Build main window in Incognito (InPrivate) mode so WebView2 does not leave disk cache/history!
            let mut window_builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title(APP_TITLE)
                    .inner_size(1260.0, 820.0)
                    .min_inner_size(760.0, 560.0)
                    .theme(theme_str_to_tauri(&prefs.theme))
                    .visible(start_visible)
                    .incognito(true);
            if let Some(icon) = app.default_window_icon().cloned() {
                window_builder = window_builder.icon(icon)?;
            }
            let window = window_builder.build()?;

            let vault_on_close = Arc::clone(&vault);
            let lan_on_close = Arc::clone(&lan);
            let close_to_tray_on_close = Arc::clone(&close_to_tray);
            let force_exit_on_close = Arc::clone(&force_exit);
            let window_on_close = window.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::CloseRequested { api, .. } => {
                    // Pause active video immediately before hiding to tray or exiting.
                    let _ = window_on_close.emit("window-pause-media", "close");
                    if !force_exit_on_close.load(Ordering::SeqCst)
                        && close_to_tray_on_close.load(Ordering::SeqCst)
                    {
                        api.prevent_close();
                        let _ = window_on_close.hide();
                    } else {
                        lan_on_close.stop();
                        vault_on_close.lock();
                    }
                }
                WindowEvent::Resized(size) => {
                    if size.width == 0
                        || size.height == 0
                        || window_on_close.is_minimized().unwrap_or(false)
                    {
                        let _ = window_on_close.emit("window-pause-media", "minimize");
                    }
                }
                WindowEvent::Focused(false)
                    if window_on_close.is_minimized().unwrap_or(false)
                        || !window_on_close.is_visible().unwrap_or(true) =>
                {
                    // Pause when minimized or hidden to tray, but do NOT pause when merely
                    // clicking another visible window (e.g. dual monitors).
                    let _ = window_on_close.emit("window-pause-media", "minimize");
                }
                _ => {}
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_library_preferences,
            set_library_preferences,
            get_app_theme,
            set_app_theme,
            get_app_language,
            set_app_language,
            get_app_behavior_settings,
            update_app_behavior_settings,
            quit_app,
            get_vault_status,
            switch_vault_dir,
            init_vault,
            unlock_vault,
            lock_vault,
            change_password,
            set_password_hint,
            generate_recovery_key,
            revoke_recovery_key,
            export_recovery_keyfile,
            read_recovery_keyfile,
            reset_password_with_recovery,
            verify_and_salvage_vault,
            cancel_health_check,
            clear_recovery_notice,
            update_vault_config,
            list_contents,
            list_contents_paged,
            update_tags,
            create_folder,
            rename_folder,
            set_folder_pinned,
            delete_folder,
            get_import_settings,
            set_import_settings,
            import_local_files,
            import_local_files_detailed,
            import_local_folder,
            import_local_paths,
            create_text_file,
            read_text_file,
            read_text_file_with_meta,
            get_file_details,
            update_text_file,
            rename_file,
            move_file,
            delete_file,
            list_trash,
            restore_file,
            restore_folder,
            purge_file,
            purge_folder,
            empty_trash,
            batch_move_files,
            preview_rename,
            preview_name_repairs,
            batch_rename,
            space_usage,
            scan_similar,
            duplicate_review,
            scan_duplicates,
            duplicate_progress,
            cancel_duplicate_job,
            trash_duplicates,
            batch_delete_items,
            batch_restore_items,
            batch_purge_items,
            export_file,
            export_files_to_dir,
            export_items_to_dir,
            reveal_in_explorer,
            copy_image_to_clipboard,
            get_local_stream_url,
            get_video_qualities,
            get_local_hls_url,
            release_video_transcode,
            get_local_thumb_url,
            get_audio_meta,
            get_local_cover_url,
            save_file_thumbnail,
            get_lan_status,
            start_lan_server,
            stop_lan_server,
            regenerate_lan_cert,
            revoke_lan_sessions,
            revoke_lan_session,
        ])
        .run(tauri::generate_context!())
        .expect("error while running RustVault Tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_legacy_prefs_defaults_new_behavior_fields() {
        let legacy_json = r#"{"vault_dir":"C:\\Vault","theme":"dark"}"#;
        let prefs: AppPrefs = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(prefs.theme, "dark");
        assert_eq!(prefs.language, "zh-CN");
        assert!(!prefs.auto_start);
        assert!(!prefs.auto_start_lan);
        assert!(!prefs.close_to_tray);
        assert!(prefs.library.file_thumbnails);
        assert!(prefs.library.folder_thumbnails);
        assert!(!prefs.library.continuous);
        assert_eq!(prefs.library.page_size, 100);
    }

    #[test]
    fn test_format_autostart_command_quotes_and_strips_verbatim_prefix() {
        let p1 = Path::new(r"\\?\C:\Program Files\RustVault\rust-vault-app.exe");
        assert_eq!(
            format_autostart_command(p1),
            r#""C:\Program Files\RustVault\rust-vault-app.exe" --autostart"#
        );
        let p2 = Path::new(r"C:\Users\测试\rust-vault-app.exe");
        assert_eq!(
            format_autostart_command(p2),
            r#""C:\Users\测试\rust-vault-app.exe" --autostart"#
        );
    }

    #[test]
    fn library_preferences_preserve_fields_and_frontend_json_names() {
        let mut prefs: AppPrefs = serde_json::from_str(
            r#"{"vault_dir":"vault","theme":"dark","language":"ja","library":{"continuous":true,"pageSize":50}}"#,
        ).unwrap();
        assert!(prefs.library.file_thumbnails && prefs.library.folder_thumbnails);
        assert!(!prefs.library.blur_thumbnails);
        assert_eq!(prefs.library.thumbnail_blur, 50);
        assert_eq!(prefs.library.thumbnail_transparency, 0);
        prefs.library.file_thumbnails = false;
        prefs.library.blur_thumbnails = true;
        prefs.library.thumbnail_blur = 85;
        prefs.library.thumbnail_transparency = 40;
        let value = serde_json::to_value(prefs).unwrap();
        assert_eq!(
            value["library"],
            serde_json::json!({
                "fileThumbnails": false, "folderThumbnails": true, "blurThumbnails": true,
                "thumbnailBlur": 85, "thumbnailTransparency": 40,
                "continuous": true, "pageSize": 50
            })
        );
        assert_eq!(value["theme"], "dark");
        assert_eq!(value["language"], "ja");
        assert_eq!(value["vault_dir"], "vault");
    }

    #[test]
    fn test_save_app_prefs_propagates_io_errors_and_persists_atomically() {
        let base = std::env::temp_dir().join(format!(
            "rv_prefs_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let prefs = AppPrefs {
            library: LibraryPreferences::default(),
            vault_dir: "C:\\VaultTest".to_string(),
            theme: "dark".to_string(),
            language: "ja".to_string(),
            auto_start: true,
            auto_start_lan: true,
            close_to_tray: true,
        };

        // 1. Writing to a directory path fails explicitly instead of silently succeeding
        let dir_target = base.join("unwritable_dir");
        std::fs::create_dir_all(&dir_target).unwrap();
        assert!(save_app_prefs_to_path(&dir_target, &prefs).is_err());

        // 2. Writing to a valid file path succeeds atomically and round-trips cleanly
        let file_target = base.join("prefs.json");
        save_app_prefs_to_path(&file_target, &prefs).unwrap();
        let loaded: AppPrefs =
            serde_json::from_str(&std::fs::read_to_string(&file_target).unwrap()).unwrap();
        assert_eq!(loaded.vault_dir, "C:\\VaultTest");
        assert_eq!(loaded.theme, "dark");
        assert_eq!(loaded.language, "ja");
        assert!(loaded.close_to_tray);

        let _ = std::fs::remove_dir_all(&base);
    }
}
