//! Preferences and vault paths are scoped to one launcher. The portable
//! launcher never resolves the user's installed profile, even on errors.
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::{default_pref_language, default_pref_theme, LibraryPreferences};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct AppPrefs {
    #[serde(default)]
    pub library: LibraryPreferences,
    vault_dir: String,
    #[serde(default = "default_pref_theme")]
    pub theme: String,
    #[serde(default = "default_pref_language")]
    pub language: String,
    #[serde(default)]
    pub auto_start: bool,
    #[serde(default)]
    pub auto_start_lan: bool,
    #[serde(default)]
    pub close_to_tray: bool,
    #[serde(default)]
    pub check_updates: bool,
}

pub(super) struct Preferences {
    file: PathBuf,
    portable_root: Option<PathBuf>,
    current: Mutex<AppPrefs>,
}

impl Preferences {
    pub fn installed() -> Self {
        let file = dirs::config_dir()
            .or_else(dirs::data_local_dir)
            .unwrap_or_else(|| PathBuf::from("."))
            .join("RustVault")
            .join("prefs.json");
        let default_dir = dirs::data_local_dir()
            .or_else(dirs::document_dir)
            .unwrap_or_else(|| PathBuf::from("."))
            .join("RustVault")
            .join("DefaultVault");
        Self::installed_at(file, &default_dir)
    }

    fn installed_at(file: PathBuf, default_dir: &Path) -> Self {
        // Preserve compatibility with the existing Windows profile, including
        // its fallback when an old or incomplete preferences file is found.
        let saved = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok());
        Self {
            file,
            portable_root: None,
            current: Mutex::new(normalize(saved, default_dir)),
        }
    }

    pub fn portable(exe: &Path) -> Result<Self, String> {
        let parent = exe.parent().ok_or("无法定位便携版程序目录")?;
        let root = dunce::canonicalize(parent).map_err(|e| format!("无法打开程序目录：{e}"))?;
        let data = root.join("Data");
        let file = data.join("prefs.json");
        prepare_directory(&root, &data)?;
        prepare_directory(&root, &data.join("WebView"))?;
        if file.exists() {
            ensure_local(&root, &file)?;
        }
        let saved = match std::fs::read(&file) {
            Ok(bytes) => Some(serde_json::from_slice::<AppPrefs>(&bytes).map_err(|e| {
                format!(
                    "无法解析便携版设置 {}。请检查或备份该文件，原文件已保留。\n{e}",
                    file.display()
                )
            })?),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => return Err(format!("无法读取便携版设置 {}：{e}", file.display())),
        };
        let first_run = saved.is_none();
        let default_dir = Path::new("Data").join("Vault");
        let mut prefs = normalize(saved, &default_dir);
        prefs.auto_start = false;
        let store = Self {
            file,
            portable_root: Some(root.clone()),
            current: Mutex::new(prefs),
        };
        let location = store.vault_dir()?;
        if first_run {
            prepare_directory(&root, &location)?;
            save_app_prefs_to_path(&store.file, &store.read())?;
        }
        Ok(store)
    }

    pub fn portable_mode(&self) -> bool {
        self.portable_root.is_some()
    }

    pub fn webview_dir(&self) -> Option<PathBuf> {
        self.portable_root
            .as_ref()
            .map(|root| root.join("Data").join("WebView"))
    }

    pub fn read(&self) -> AppPrefs {
        self.current.lock().unwrap().clone()
    }

    pub fn update(&self, change: impl FnOnce(&mut AppPrefs)) -> Result<(), String> {
        let mut current = self.current.lock().unwrap();
        // A second window may have persisted a different field. Preserve
        // unrelated settings instead of writing back a stale startup snapshot.
        let mut next = match std::fs::read(&self.file) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(saved) => normalize(Some(saved), Path::new(&current.vault_dir)),
                Err(_) if !self.portable_mode() => current.clone(),
                Err(_) => return Err("便携版设置文件已损坏，未覆盖原文件。".into()),
            },
            Err(e) if e.kind() == ErrorKind::NotFound => current.clone(),
            Err(e) => return Err(format!("读取偏好设置失败：{e}")),
        };
        if self.portable_mode() {
            next.auto_start = false;
        }
        change(&mut next);
        save_app_prefs_to_path(&self.file, &next)?;
        *current = next;
        Ok(())
    }

    pub fn vault_dir(&self) -> Result<PathBuf, String> {
        let saved = PathBuf::from(self.read().vault_dir);
        let Some(root) = &self.portable_root else {
            return Ok(saved);
        };
        // Reject drive-relative paths, parent traversal and rooted paths
        // without a volume. None should ever depend on the working directory.
        let dir = if saved.is_absolute() {
            saved
        } else if saved
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
        {
            root.join(saved)
        } else {
            return Err("便携版保险箱路径无效，请检查 Data/prefs.json。".into());
        };
        if dir.exists() && dir.starts_with(root) {
            ensure_local(root, &dir)?;
        }
        self.check_location(&dir)?;
        Ok(dir)
    }

    fn check_location(&self, dir: &Path) -> Result<(), String> {
        if let Some(webview) = self.webview_dir() {
            if webview.starts_with(dir) || dir.starts_with(webview) {
                return Err(
                    "请选择独立的保险箱子目录，不能使用程序目录、Data 或 WebView 目录。".into(),
                );
            }
        }
        Ok(())
    }

    pub fn is_external(&self, dir: &Path) -> bool {
        self.portable_root
            .as_ref()
            .is_some_and(|root| !dir.starts_with(root))
    }

    pub fn selected_directory(&self, selected: &Path) -> Result<PathBuf, String> {
        if !self.portable_mode() {
            return Ok(selected.to_owned());
        }
        if !selected.is_absolute() || !selected.is_dir() {
            return Err("选择的保险箱目录不可用，请重新选择。".into());
        }
        let dir = dunce::canonicalize(selected).map_err(|e| e.to_string())?;
        self.check_location(&dir)?;
        Ok(dir)
    }

    pub fn remember_directory(&self, dir: &Path) -> Result<(), String> {
        let stored = self
            .portable_root
            .as_ref()
            .and_then(|root| dir.strip_prefix(root).ok())
            .unwrap_or(dir);
        let path = stored.to_str().ok_or("目录名称无法保存")?;
        self.update(|prefs| prefs.vault_dir = path.to_owned())
    }
}

fn normalize(saved: Option<AppPrefs>, default_dir: &Path) -> AppPrefs {
    let mut prefs = saved.unwrap_or_else(|| AppPrefs {
        library: LibraryPreferences::default(),
        vault_dir: String::new(),
        theme: default_pref_theme(),
        language: default_pref_language(),
        auto_start: false,
        auto_start_lan: false,
        close_to_tray: false,
        check_updates: false,
    });
    if prefs.vault_dir.trim().is_empty() {
        prefs.vault_dir = default_dir.to_string_lossy().into_owned();
    }
    if !matches!(prefs.theme.as_str(), "dark" | "light" | "system") {
        prefs.theme = default_pref_theme();
    }
    if !matches!(prefs.language.as_str(), "zh-CN" | "en" | "ja" | "system") {
        prefs.language = default_pref_language();
    }
    prefs
}

// A redirected Data or WebView directory would mix portable preferences or
// browser data with another profile. Explicit external vaults are allowed.
fn ensure_local(root: &Path, path: &Path) -> Result<(), String> {
    let resolved = dunce::canonicalize(path).map_err(|e| e.to_string())?;
    if !resolved.starts_with(root) {
        return Err(format!(
            "便携版数据路径指向程序目录之外：{}",
            path.display()
        ));
    }
    Ok(())
}

fn prepare_directory(root: &Path, dir: &Path) -> Result<(), String> {
    if dir.exists() {
        ensure_local(root, dir)?;
    }
    let test = || -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        // Do not fall back to a machine profile for read-only removable media.
        tempfile::NamedTempFile::new_in(dir)?.close()
    };
    test().map_err(|e| {
        format!(
            "无法写入 {}。请将便携版完整解压到可写的目录后再运行。\n{e}",
            dir.display()
        )
    })
}

fn save_app_prefs_to_path(file: &Path, prefs: &AppPrefs) -> Result<(), String> {
    let dir = file.parent().ok_or("缺少偏好设置目录")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("无法创建偏好设置目录：{e}"))?;
    let json = serde_json::to_vec_pretty(prefs).map_err(|e| e.to_string())?;
    let mut tmp =
        tempfile::NamedTempFile::new_in(dir).map_err(|e| format!("无法写入临时偏好文件：{e}"))?;
    tmp.write_all(&json)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| format!("写入偏好设置失败：{e}"))?;
    tmp.persist(file)
        .map_err(|e| format!("保存偏好设置失败：{e}"))?;
    Ok(())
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
        assert!(!prefs.check_updates);
        assert!(prefs.library.file_thumbnails);
        assert!(prefs.library.folder_thumbnails);
        assert!(!prefs.library.continuous);
        assert_eq!(prefs.library.page_size, 100);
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
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let prefs = AppPrefs {
            library: LibraryPreferences::default(),
            vault_dir: "C:\\VaultTest".to_string(),
            theme: "dark".to_string(),
            language: "ja".to_string(),
            auto_start: true,
            auto_start_lan: true,
            close_to_tray: true,
            check_updates: true,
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
        assert!(loaded.check_updates);
    }

    fn isolated_root() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        (tmp, root)
    }

    fn portable(root: &Path) -> Preferences {
        std::fs::create_dir_all(root).unwrap();
        Preferences::portable(&root.join("Renamed.exe")).unwrap()
    }

    #[test]
    fn two_portable_folders_and_installed_preferences_are_independent() {
        let (_tmp, root) = isolated_root();
        let first = root.join("USB A");
        let second = root.join("USB B");
        let installed = root.join("mock-profile/prefs.json");
        let original = br#"{"vault_dir":"old-vault","theme":"light","auto_start":true}"#;
        std::fs::create_dir_all(installed.parent().unwrap()).unwrap();
        std::fs::write(&installed, original).unwrap();
        let a = portable(&first);
        let b = portable(&second);
        let system = Preferences::installed_at(installed.clone(), &root.join("default"));
        assert!(system.webview_dir().is_none());
        assert_eq!(system.read().theme, "light");
        assert_eq!(system.vault_dir().unwrap(), Path::new("old-vault"));
        assert_eq!(a.webview_dir().unwrap(), first.join("Data/WebView"));
        assert_ne!(a.webview_dir(), b.webview_dir());
        assert_eq!(a.vault_dir().unwrap(), first.join("Data/Vault"));
        a.update(|p| {
            p.theme = "dark".into();
            p.language = "ja".into();
            p.library.page_size = 50;
        })
        .unwrap();
        let saved = portable(&first).read();
        assert_eq!(saved.language, "ja");
        assert_eq!(saved.theme, "dark");
        assert_eq!(saved.library.page_size, 50);
        assert_eq!(portable(&second).read().theme, "system");
        assert_eq!(std::fs::read(&installed).unwrap(), original);
    }

    #[tokio::test]
    async fn encrypted_contents_follow_a_relocated_portable_folder() {
        let (_tmp, root) = isolated_root();
        let first = root.join("USB A");
        let moved = root.join("移动磁盘 B");
        let store = portable(&first);
        let id = {
            let vault = crate::VaultManager::new(store.vault_dir().unwrap()).unwrap();
            vault.init_vault("test-passphrase").await.unwrap();
            let note = vault
                .create_text_file("move.txt", None, "portable sample 旅行")
                .await
                .unwrap();
            vault.lock();
            note.id
        };
        assert_eq!(Path::new(&store.read().vault_dir), Path::new("Data/Vault"));
        std::fs::rename(&first, &moved).unwrap();
        let after = Preferences::portable(&moved.join("Other Name.exe")).unwrap();
        let vault = crate::VaultManager::new(after.vault_dir().unwrap()).unwrap();
        assert!(!vault.is_unlocked());
        vault.unlock("test-passphrase").await.unwrap();
        assert_eq!(
            vault.read_text_file(&id).await.unwrap(),
            "portable sample 旅行"
        );
        vault.lock();
        assert!(!first.exists());
    }

    #[test]
    fn relative_custom_folder_moves_and_external_folder_stays_absolute() {
        let (_tmp, root) = isolated_root();
        let first = root.join("USB A");
        let second = root.join("USB B");
        let store = portable(&first);
        let nested = first.join("备份/个人文件");
        let external = root.join("USB A-other");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(&external).unwrap();
        store
            .remember_directory(&store.selected_directory(&nested).unwrap())
            .unwrap();
        assert_eq!(
            Path::new(&store.read().vault_dir),
            Path::new("备份/个人文件")
        );
        std::fs::rename(first, &second).unwrap();
        let moved = portable(&second);
        assert_eq!(moved.vault_dir().unwrap(), second.join("备份/个人文件"));
        moved
            .remember_directory(&moved.selected_directory(&external).unwrap())
            .unwrap();
        assert!(moved.is_external(&external));
        assert_eq!(portable(&second).vault_dir().unwrap(), external);
        let saved = std::fs::read(&moved.file).unwrap();
        std::fs::rename(&external, root.join("disconnected")).unwrap();
        let cancelled = crate::open_selected_vault(portable(&second), |path, _| {
            assert_eq!(path, external);
            None
        })
        .unwrap();
        assert!(cancelled.is_none());
        assert!(!external.exists());
        assert_eq!(std::fs::read(&moved.file).unwrap(), saved);
        let new_path = second.join("Data/Vault");
        let (_, vault) =
            crate::open_selected_vault(portable(&second), |_, _| Some(new_path.clone()))
                .unwrap()
                .unwrap();
        assert_eq!(vault.vault_dir(), new_path);
        assert_eq!(portable(&second).vault_dir().unwrap(), new_path);
    }

    #[test]
    fn invalid_storage_and_preferences_fail_without_fallback_or_overwrite() {
        let (_tmp, root) = isolated_root();
        let exe = root.join("portable.exe");
        std::fs::write(root.join("Data"), "busy").unwrap();
        assert!(Preferences::portable(&exe).is_err());
        std::fs::remove_file(root.join("Data")).unwrap();
        let store = portable(&root);
        for bad in [r#"{"vault_dir":"../outside"}"#, "{broken"] {
            std::fs::write(&store.file, bad).unwrap();
            assert!(Preferences::portable(&exe).is_err());
            assert_eq!(std::fs::read_to_string(&store.file).unwrap(), bad);
        }
        assert!(store.selected_directory(&root).is_err());
        assert!(store.selected_directory(&root.join("Data")).is_err());
        assert!(store
            .selected_directory(&root.join("Data").join("WebView"))
            .is_err());
        assert!(store.selected_directory(Path::new("relative")).is_err());
        std::fs::remove_file(&store.file).unwrap();
        std::fs::create_dir(&store.file).unwrap();
        assert!(store.update(|p| p.theme = "light".into()).is_err());
        assert_eq!(store.read().theme, "system");
    }

    #[test]
    fn settings_updates_merge_across_windows_without_losing_a_location() {
        let (_tmp, root) = isolated_root();
        let a = portable(&root);
        let b = portable(&root);
        let selected = root.join("library");
        std::fs::create_dir(&selected).unwrap();
        a.remember_directory(&selected).unwrap();
        b.update(|p| p.language = "en".into()).unwrap();
        let actual = portable(&root);
        assert_eq!(actual.vault_dir().unwrap(), selected);
        assert_eq!(actual.read().language, "en");
    }

    #[test]
    fn portable_preferences_cannot_request_startup_on_a_new_computer() {
        let (_tmp, root) = isolated_root();
        let store = portable(&root);
        let mut old = store.read();
        old.auto_start = true;
        old.close_to_tray = true;
        save_app_prefs_to_path(&store.file, &old).unwrap();

        let reopened = portable(&root);
        assert!(!reopened.read().auto_start);
        assert!(reopened.read().close_to_tray);
        reopened.update(|p| p.auto_start_lan = true).unwrap();
        assert!(!reopened.read().auto_start);
    }
}
