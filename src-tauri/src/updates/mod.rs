//! Desktop-only, user-initiated GitHub updates. No updater route is exposed on LAN.
//! Keep the validated release and package on the Rust side of the IPC boundary.
mod github;
mod install;

use super::AppState;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{ipc::Channel, State};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Error {
    Network,
    RateLimit,
    Missing,
    Release,
    Signature,
    Integrity,
    Cancelled,
    Busy,
    Install,
    Recovery,
}
type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Serialize)]
pub(crate) struct Info {
    version: String,
    size: u64,
}

struct Package {
    version: String,
    bytes: Vec<u8>,
}

#[derive(Default)]
pub(super) struct Updates(Mutex<Session>);

#[derive(Default)]
struct Session {
    offer: Option<github::Offer>,
    ready: Option<Package>,
    active: Option<Arc<AtomicBool>>,
    installing: bool,
}

impl Updates {
    pub fn installing(&self) -> bool {
        self.0.lock().unwrap().installing
    }

    // Locking the desktop also discards any pending confirmation and verified bytes.
    pub fn clear(&self) {
        let mut session = self.0.lock().unwrap();
        if let Some(flag) = session.active.take() {
            flag.store(true, Ordering::Release);
        }
        session.offer = None;
        session.ready = None;
    }

    fn start(&self) -> Result<Arc<AtomicBool>> {
        let mut s = self.0.lock().unwrap();
        if s.active.is_some() || s.installing {
            return Err(Error::Busy);
        }
        let flag = Arc::new(AtomicBool::new(false));
        s.active = Some(flag.clone());
        Ok(flag)
    }

    fn finish(&self, flag: &AtomicBool) -> Result<std::sync::MutexGuard<'_, Session>> {
        let mut s = self.0.lock().unwrap();
        if flag.load(Ordering::Acquire) {
            return Err(Error::Cancelled);
        }
        s.active = None;
        Ok(s)
    }
}

#[tauri::command]
pub(super) async fn check_software_update(
    state: State<'_, AppState>,
    automatic: bool,
) -> Result<Option<Info>> {
    let preferences = &state.prefs;
    if automatic && !preferences.read().check_updates {
        return Ok(None);
    }
    state.require_desktop().map_err(|_| Error::Cancelled)?;
    let portable = preferences.portable_mode();
    let updates = &state.updates;
    let flag = updates.start()?;
    let worker = flag.clone();
    let checked =
        tauri::async_runtime::spawn_blocking(move || github::check(portable, &worker)).await;
    let mut s = updates.finish(&flag)?;
    s.ready = None;
    s.offer = None;
    s.offer = checked.map_err(|_| Error::Network)??;
    Ok(s.offer.as_ref().map(|offer| offer.info.clone()))
}

#[tauri::command]
pub(super) async fn download_software_update(
    state: State<'_, AppState>,
    version: String,
    progress: Channel<u64>,
) -> Result<()> {
    state.require_desktop().map_err(|_| Error::Cancelled)?;
    let updates = &state.updates;
    let flag = updates.start()?;
    let offer = {
        let mut s = updates.0.lock().unwrap();
        s.ready = None;
        s.offer.clone()
    };
    let worker = flag.clone();
    let downloaded = tauri::async_runtime::spawn_blocking(move || {
        offer
            .filter(|o| o.info.version == version)
            .ok_or(Error::Release)?
            .download(&worker, |received| {
                let _ = progress.send(received);
            })
    })
    .await;
    let mut s = updates.finish(&flag)?;
    s.ready = Some(downloaded.map_err(|_| Error::Network)??);
    Ok(())
}

#[tauri::command]
pub(super) fn cancel_software_update(state: State<'_, AppState>) {
    state.updates.clear();
}

#[tauri::command]
pub(super) async fn install_software_update(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    version: String,
) -> Result<()> {
    state.require_desktop().map_err(|_| Error::Cancelled)?;
    let _maintenance = state.vault.try_update_guard().ok_or(Error::Busy)?;
    let portable = state.prefs.portable_mode();
    let package = {
        let mut s = state.updates.0.lock().unwrap();
        if s.installing || s.active.is_some() {
            return Err(Error::Busy);
        }
        let package = s
            .ready
            .take()
            .filter(|p| p.version == version)
            .ok_or(Error::Release)?;
        s.installing = true;
        package
    };
    let installed =
        tauri::async_runtime::spawn_blocking(move || install::launch(portable, package))
            .await
            .unwrap_or(Err(Error::Install));
    if let Err(error) = installed {
        state.updates.0.lock().unwrap().installing = false;
        return Err(error);
    }
    state.force_exit.store(true, Ordering::SeqCst);
    state.lan.stop();
    state.vault.lock();
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub(super) fn open_software_releases() -> Result<()> {
    #[cfg(windows)]
    {
        use windows::{
            core::w,
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        };
        // This command deliberately has no URL or executable argument.
        let result = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                w!("https://github.com/holydoooge/rust-vault/releases/latest"),
                None,
                None,
                SW_SHOWNORMAL,
            )
        };
        if result.0 as isize > 32 {
            return Ok(());
        }
    }
    Err(Error::Network)
}

pub(super) use install::{finish_restart, wait_for_previous};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cancelled_download_cannot_overwrite_another_session() {
        let updates = Updates::default();
        let first = updates.start().unwrap();
        assert_eq!(updates.start().unwrap_err(), Error::Busy);
        updates.clear();
        let second = updates.start().unwrap();
        assert!(matches!(updates.finish(&first), Err(Error::Cancelled)));
        assert_eq!(updates.start().unwrap_err(), Error::Busy);
        updates.finish(&second).unwrap().ready = Some(Package {
            version: "1.0.0".into(),
            bytes: vec![1],
        });
        updates.clear();
        assert!(updates.0.lock().unwrap().ready.is_none());
    }
}
