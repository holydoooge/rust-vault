//! Current-user Startup shortcuts. The shortcut is the source of truth on this
//! computer. In particular, copying portable preferences must never opt in.
use super::StartupAction;
use anyhow::{bail, ensure, Context, Result};
use serde::Serialize;
use std::{
    ffi::OsString,
    fs,
    io::ErrorKind,
    os::windows::{ffi::OsStringExt, fs::MetadataExt},
    path::{Path, PathBuf},
};
use windows::{
    core::{Interface, HSTRING},
    Win32::{
        Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT,
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ,
        },
        UI::Shell::{
            FOLDERID_Startup, IShellLinkW, SHGetKnownFolderPath, ShellLink, KF_FLAG_CREATE,
            KF_FLAG_DONT_VERIFY, SLGP_RAWPATH,
        },
    },
};

const ARG: &str = "--autostart";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Issue {
    Legacy,
    OtherCopy,
    Conflict,
    Unavailable,
}

pub(super) fn current(portable: bool) -> Result<bool, Issue> {
    let result = with_com(|| Startup::current_user(portable, false)?.read());
    match result {
        Ok(Status::Off) => Ok(false),
        Ok(Status::On) => Ok(true),
        Ok(Status::Blocked(issue)) => Err(issue),
        Err(e) => {
            tracing::warn!("Unable to read the Windows Startup shortcut: {e}");
            Err(Issue::Unavailable)
        }
    }
}

pub(super) fn change(portable: bool, action: StartupAction) -> Result<()> {
    with_com(|| {
        let create = matches!(action, StartupAction::Enable);
        Startup::current_user(portable, create)?.apply(action)
    })
}

fn with_com<T>(operation: impl FnOnce() -> Result<T>) -> Result<T> {
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            // Every successful CoInitializeEx, including S_FALSE, needs a matching call.
            unsafe { CoUninitialize() }
        }
    }
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
    let _apartment = Apartment;
    operation()
}

fn startup_dir(create: bool) -> Result<PathBuf> {
    let flags = if create {
        KF_FLAG_CREATE
    } else {
        KF_FLAG_DONT_VERIFY
    };
    // Respect redirected Start menus. Merely opening Settings must not create a directory.
    unsafe {
        let raw = SHGetKnownFolderPath(&FOLDERID_Startup, flags, None)?;
        let dir = OsString::from_wide(raw.as_wide());
        CoTaskMemFree(Some(raw.as_ptr().cast()));
        Ok(PathBuf::from(dir))
    }
}

// Older installers used a Run value. Only detect our old command. Never create,
// change or remove registry entries, even when switching editions.
fn legacy_enabled(exe: &Path) -> Result<bool> {
    use winreg::{
        enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE},
        RegKey,
    };
    let read = || -> std::io::Result<String> {
        RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(
                r"Software\Microsoft\Windows\CurrentVersion\Run",
                KEY_QUERY_VALUE,
            )?
            .get_value("RustVault")
    };
    match read() {
        Ok(value) => Ok(is_legacy_command(&value, exe)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn is_legacy_command(value: &str, exe: &Path) -> bool {
    value
        .trim()
        .eq_ignore_ascii_case(&format!("\"{}\" {ARG}", dunce::simplified(exe).display()))
}

#[derive(Debug, PartialEq, Eq)]
enum Status {
    Off,
    On,
    Blocked(Issue),
}

struct Startup {
    path: PathBuf,
    exe: PathBuf,
    description: &'static str,
    legacy: bool,
}

impl Startup {
    fn current_user(portable: bool, create: bool) -> Result<Self> {
        let exe = std::env::current_exe()?;
        let legacy = !portable && legacy_enabled(&exe)?;
        Ok(Self::new(&startup_dir(create)?, &exe, portable, legacy))
    }

    fn new(dir: &Path, exe: &Path, portable: bool, legacy: bool) -> Self {
        let (name, description) = if portable {
            (
                "RustVault Portable.lnk",
                "RustVault Portable - Start at sign-in",
            )
        } else {
            ("RustVault.lnk", "RustVault - Start at sign-in")
        };
        Self {
            path: dir.join(name),
            // The Shell always stores native separators even for a mixed path.
            exe: dunce::simplified(exe).components().collect(),
            description,
            legacy,
        }
    }

    fn read(&self) -> Result<Status> {
        let info = match fs::symlink_metadata(&self.path) {
            Ok(info) => info,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Ok(if self.legacy {
                    Status::Blocked(Issue::Legacy)
                } else {
                    Status::Off
                })
            }
            Err(e) => return Err(e.into()),
        };
        if !info.is_file() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Ok(Status::Blocked(Issue::Conflict));
        }
        self.inspect(&self.path)
    }

    fn inspect(&self, path: &Path) -> Result<Status> {
        let link = shell_link()?;
        let file: IPersistFile = link.cast()?;
        let mut description = [0; 256];
        let mut arguments = [0; 256];
        let mut target = vec![0; 32768];
        // Do not resolve missing targets or follow removable media when inspecting a shortcut.
        unsafe {
            if file.Load(&HSTRING::from(path), STGM_READ).is_err() {
                return Ok(Status::Blocked(Issue::Conflict));
            }
            link.GetDescription(&mut description)?;
            link.GetArguments(&mut arguments)?;
            link.GetPath(&mut target, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)?;
        }
        let target = PathBuf::from(from_wide(&target));
        if from_wide(&description) != self.description
            || from_wide(&arguments) != ARG
            || !target.is_absolute()
        {
            return Ok(Status::Blocked(Issue::Conflict));
        }
        if dunce::simplified(&target)
            .as_os_str()
            .eq_ignore_ascii_case(self.exe.as_os_str())
        {
            Ok(Status::On)
        } else {
            Ok(Status::Blocked(Issue::OtherCopy))
        }
    }

    fn apply(&self, action: StartupAction) -> Result<()> {
        use StartupAction::{Disable, Enable, Replace};
        let before = self.read()?;
        match (&before, action) {
            (Status::On, Disable) => return Ok(fs::remove_file(&self.path)?),
            (Status::Off, Disable) | (Status::On, Enable) => return Ok(()),
            (Status::Off, Enable) | (Status::Blocked(Issue::OtherCopy), Replace)
                if !self.legacy => {}
            _ => bail!("启动快捷方式已变化或存在同名文件，请重新打开设置检查。"),
        }

        // Keep the staged link outside Startup until Windows can read it back.
        let parent = self
            .path
            .parent()
            .and_then(Path::parent)
            .context("无法定位启动文件夹")?;
        let tmp = tempfile::Builder::new()
            .prefix(".rustvault-")
            .suffix(".lnk")
            .tempfile_in(parent)?
            .into_temp_path();
        self.write(&tmp)?;
        ensure!(self.inspect(&tmp)? == Status::On, "启动快捷方式校验失败");
        if action == Replace {
            ensure!(
                self.read()? == before,
                "启动快捷方式已变化，请重新打开设置检查。"
            );
            tmp.persist(&self.path)?;
        } else {
            tmp.persist_noclobber(&self.path)?;
        }
        Ok(())
    }

    fn write(&self, path: &Path) -> Result<()> {
        let link = shell_link()?;
        let file: IPersistFile = link.cast()?;
        let exe = HSTRING::from(self.exe.as_path());
        let parent = self.exe.parent().context("无法定位当前程序的目录")?;
        // A native shortcut keeps the executable path, argument and icon separate.
        // No command shell is involved, including for paths with spaces or Unicode.
        unsafe {
            link.SetPath(&exe)?;
            link.SetArguments(&HSTRING::from(ARG))?;
            link.SetWorkingDirectory(&HSTRING::from(parent))?;
            link.SetIconLocation(&exe, 0)?;
            link.SetDescription(&HSTRING::from(self.description))?;
            file.Save(&HSTRING::from(path), false)?;
        }
        Ok(())
    }
}

fn shell_link() -> windows::core::Result<IShellLinkW> {
    unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
}

fn from_wide(value: &[u16]) -> OsString {
    let len = value.iter().position(|&c| c == 0).unwrap_or(value.len());
    OsString::from_wide(&value[..len])
}

#[cfg(test)]
mod tests {
    use super::*;
    use StartupAction::{Disable, Enable, Replace};

    // Always inject a fresh, local folder. These tests never target a user's Start menu.
    fn fake_launcher(base: &Path, name: &str) -> PathBuf {
        let path = base.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"not an executable").unwrap();
        path
    }

    #[test]
    fn startup_links_are_independent_and_round_trip_in_windows() -> Result<()> {
        with_com(|| {
            let root = tempfile::tempdir()?;
            let dir = root.path().join("Startup");
            fs::create_dir(&dir)?;
            let exe = fake_launcher(root.path(), "应用程序 & files/rust-vault-app.exe");
            let usb = fake_launcher(root.path(), "移动 U 盘/RustVault-Portable.exe");
            let installed = Startup::new(&dir, &exe, false, false);
            let portable = Startup::new(&dir, &usb, true, false);
            assert_eq!(installed.read()?, Status::Off);
            assert_eq!(portable.read()?, Status::Off);
            assert_eq!(fs::read_dir(&dir)?.count(), 0);

            installed.apply(Enable)?;
            assert_eq!(portable.read()?, Status::Off);
            portable.apply(Enable)?;
            portable.apply(Enable)?;
            assert_eq!(fs::read_dir(&dir)?.count(), 2);
            for item in [&installed, &portable] {
                assert_eq!(item.read()?, Status::On);
                let link = shell_link()?;
                let file: IPersistFile = link.cast()?;
                let mut icon = [0; 512];
                let mut index = -1;
                let mut cwd = [0; 512];
                unsafe {
                    file.Load(&HSTRING::from(item.path.as_path()), STGM_READ)?;
                    link.GetIconLocation(&mut icon, &mut index)?;
                    link.GetWorkingDirectory(&mut cwd)?;
                }
                assert_eq!(index, 0);
                assert_eq!(PathBuf::from(from_wide(&icon)), item.exe);
                assert_eq!(PathBuf::from(from_wide(&cwd)), item.exe.parent().unwrap());
            }
            portable.apply(Disable)?;
            assert_eq!(installed.read()?, Status::On);
            installed.apply(Disable)?;
            installed.apply(Disable)?;
            assert_eq!(fs::read_dir(&dir)?.count(), 0);
            Ok(())
        })
    }

    #[test]
    fn moving_a_copy_requires_explicit_replacement() -> Result<()> {
        with_com(|| {
            let root = tempfile::tempdir()?;
            let dir = root.path().join("Startup");
            fs::create_dir(&dir)?;
            let a = fake_launcher(root.path(), "a/RustVault-Portable.exe");
            let b = fake_launcher(root.path(), "b/RustVault-Portable.exe");
            let old = Startup::new(&dir, &a, true, false);
            let new = Startup::new(&dir, &b, true, false);
            old.apply(Enable)?;
            fs::remove_file(a)?;
            assert_eq!(new.read()?, Status::Blocked(Issue::OtherCopy));
            assert!(new.apply(Disable).is_err());
            assert!(new.apply(Enable).is_err());
            new.apply(Replace)?;
            assert_eq!(new.read()?, Status::On);
            assert!(old.apply(Disable).is_err());
            assert_eq!(fs::read_dir(&dir)?.count(), 1);
            Ok(())
        })
    }

    #[test]
    fn foreign_and_damaged_shortcuts_are_preserved() -> Result<()> {
        with_com(|| {
            let root = tempfile::tempdir()?;
            let dir = root.path().join("Startup");
            fs::create_dir(&dir)?;
            let exe = fake_launcher(root.path(), "RustVault-Portable.exe");
            let link = Startup::new(&dir, &exe, true, false);
            let foreign = Startup::new(&dir, &exe, false, false);
            for invalid in [false, true] {
                if invalid {
                    fs::write(&link.path, b"not a shortcut")?;
                } else {
                    foreign.write(&link.path)?;
                }
                let original = fs::read(&link.path)?;
                assert_eq!(link.read()?, Status::Blocked(Issue::Conflict));
                for action in [Disable, Enable, Replace] {
                    assert!(link.apply(action).is_err());
                }
                assert_eq!(fs::read(&link.path)?, original);
            }
            Ok(())
        })
    }

    #[test]
    fn legacy_installations_do_not_get_a_second_startup_entry() -> Result<()> {
        let app = Path::new(r"\\?\C:\Program Files\RustVault\rust-vault-app.exe");
        assert!(is_legacy_command(
            r#""C:\Program Files\RustVault\rust-vault-app.exe" --autostart"#,
            app
        ));
        assert!(!is_legacy_command(
            r#""C:\other\rust-vault-app.exe" --autostart"#,
            app
        ));
        let root = tempfile::tempdir()?;
        let entry = Startup::new(root.path(), app, false, true);
        assert_eq!(entry.read()?, Status::Blocked(Issue::Legacy));
        assert!(entry.apply(Enable).is_err());
        assert!(!entry.path.exists());
        Ok(())
    }
}
