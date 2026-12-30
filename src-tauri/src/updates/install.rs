use super::{Error, Package, Result};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Cursor, Read, Write},
    path::{Path, PathBuf},
    process::Command,
};

const PROGRAM: &str = "RustVault-Portable.exe";
const DOCS: [&str; 3] = [
    "COPYING.txt",
    "README-Windows.txt",
    "THIRD-PARTY-NOTICES.txt",
];
const PREFIX: &str = ".rustvault-update-";
const RESTART: &str = "--rustvault-updated=";

fn disk<T>(_: T) -> Error {
    Error::Install
}

/// Keep a read-only handle with write/delete sharing disabled until CreateProcess
/// has opened the exact bytes we verified, even if the temp directory is shared.
fn start_program(path: &Path, expected: &[u8], restart: Option<&str>) -> Result<()> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // FILE_SHARE_READ
    }
    let mut file = options.open(path).map_err(disk)?;
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash).map_err(disk)?;
    if &hash.finalize()[..] != expected {
        return Err(Error::Integrity);
    }
    let mut cmd = Command::new(path);
    cmd.current_dir(path.parent().ok_or(Error::Install)?);
    if let Some(arg) = restart {
        cmd.arg(arg);
    }
    cmd.spawn().map_err(disk)?;
    Ok(())
}

pub(super) fn launch(portable: bool, package: Package) -> Result<()> {
    if portable {
        let exe = std::env::current_exe().map_err(disk)?;
        replace_portable(&exe, &package.bytes, |hash, arg| {
            start_program(&exe, hash, Some(arg))
        })
    } else {
        run_setup(&package, |file, hash| start_program(file, hash, None))
    }
}

fn run_setup(package: &Package, start: impl FnOnce(&Path, &[u8]) -> Result<()>) -> Result<()> {
    if !package.bytes.starts_with(b"MZ") {
        return Err(Error::Integrity);
    }
    // Only the locally selected, signed version can get this far. Never run a
    // supplied path or pass silent/elevation flags to the interactive installer.
    let stage = tempfile::Builder::new()
        .prefix(PREFIX)
        .tempdir()
        .map_err(disk)?;
    let file = stage.path().join(format!(
        "RustVault-{}-windows-x64-setup.exe",
        package.version
    ));
    let mut out = File::create_new(&file).map_err(disk)?;
    out.write_all(&package.bytes)
        .and_then(|_| out.sync_all())
        .map_err(disk)?;
    drop(out);
    start(&file, &Sha256::digest(&package.bytes))?;
    // NSIS is now using the file. Leave it in Windows' temporary directory.
    let _ = stage.keep();
    Ok(())
}

// Read only exact, regular entries. Never extract archive paths into the user's
// folder. Stage on the same volume, including on removable drives.
fn stage_portable(data: &[u8], dir: &Path) -> Result<[u8; 32]> {
    let bad = |_| Error::Integrity;
    let mut zip = zip::ZipArchive::new(Cursor::new(data)).map_err(bad)?;
    if zip.len() != DOCS.len() + 1 {
        return Err(Error::Integrity);
    }
    let mut hash = Sha256::new();
    for name in DOCS.into_iter().chain([PROGRAM]) {
        let full = format!("RustVault-Portable/{name}");
        let mut entry = zip.by_name(&full).map_err(bad)?;
        let limit = if name == PROGRAM {
            256 * 1024 * 1024
        } else {
            16 * 1024 * 1024
        };
        let size = entry.size();
        if !entry.is_file() || entry.is_symlink() || size == 0 || size > limit {
            return Err(Error::Integrity);
        }
        let mut out = File::create_new(dir.join(name)).map_err(disk)?;
        let mut buf = [0; 32 * 1024];
        let mut remaining = size;
        loop {
            let n = entry.read(&mut buf).map_err(|_| Error::Integrity)?;
            if n == 0 {
                break;
            }
            if n as u64 > remaining {
                return Err(Error::Integrity);
            }
            if name == PROGRAM {
                if remaining == size && !buf[..n].starts_with(b"MZ") {
                    return Err(Error::Integrity);
                }
                hash.update(&buf[..n]);
            }
            out.write_all(&buf[..n]).map_err(disk)?;
            remaining -= n as u64;
        }
        if remaining != 0 {
            return Err(Error::Integrity);
        }
        out.sync_all().map_err(disk)?;
    }
    Ok(hash.finalize().into())
}

fn replace_portable(
    exe: &Path,
    bytes: &[u8],
    start: impl FnOnce(&[u8], &str) -> Result<()>,
) -> Result<()> {
    let root = exe.parent().ok_or(Error::Install)?;
    let stage = tempfile::Builder::new()
        .prefix(PREFIX)
        .rand_bytes(20)
        .tempdir_in(root)
        .map_err(disk)?;
    let dir = stage.path();
    let hash = stage_portable(bytes, dir)?;
    let name = dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(Error::Install)?;
    let restart = format!("{RESTART}{}:{name}", std::process::id());
    // A stand-alone launcher may live next to unrelated files. Only refresh
    // documentation in a complete RustVault portable distribution.
    let mut changes: Vec<(&str, PathBuf)> = Vec::new();
    if DOCS.iter().all(|d| root.join(d).is_file())
        && fs::metadata(root.join("README-Windows.txt")).is_ok_and(|m| m.len() <= 1024 * 1024)
        && fs::read_to_string(root.join("README-Windows.txt"))
            .is_ok_and(|s| s.contains("RustVault"))
    {
        changes.extend(DOCS.map(|doc| (doc, root.join(doc))));
    }
    // Preserve the real launcher name, including a user rename and its startup shortcut.
    changes.push((PROGRAM, exe.to_owned()));
    let mut backups = Vec::new();
    let result = (|| {
        for (name, dest) in &changes {
            let metadata = fs::symlink_metadata(dest).map_err(disk)?;
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err(Error::Install);
            }
            let backup = dir.join(format!("previous-{name}"));
            fs::rename(dest, &backup).map_err(disk)?;
            backups.push((backup, dest));
            fs::rename(dir.join(name), dest).map_err(disk)?;
        }
        start(&hash, &restart)
    })();
    if let Err(error) = result {
        let mut failed = false;
        for (old, dest) in backups.iter().rev() {
            if fs::rename(old, dest).is_err() {
                failed = true;
            }
        }
        if failed {
            // Keep all remaining originals for manual recovery, including a locked EXE.
            let _ = stage.keep();
            return Err(Error::Recovery);
        }
        return Err(error);
    }
    // Windows allows renaming a running image, but not removing it until exit.
    // The signed replacement waits for us and removes just these known backups.
    let _ = stage.keep();
    Ok(())
}

fn cleanup(root: &Path, name: &str) {
    let Some(token) = name.strip_prefix(PREFIX) else {
        return;
    };
    if token.len() != 20 || !token.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return;
    }
    let dir = root.join(name);
    let Ok(parent) = dunce::canonicalize(root) else {
        return;
    };
    if dunce::canonicalize(&dir).ok() != Some(parent.join(name)) {
        return;
    }
    for file in DOCS.into_iter().chain([PROGRAM]) {
        let _ = fs::remove_file(dir.join(format!("previous-{file}")));
    }
    let _ = fs::remove_dir(dir);
}

pub(crate) fn wait_for_previous() -> Option<String> {
    let arg = std::env::args_os().nth(1)?;
    let (pid, name) = arg.to_str()?.strip_prefix(RESTART)?.split_once(':')?;
    let pid = pid.parse::<u32>().ok()?;
    if pid == std::process::id() {
        return None;
    }
    #[cfg(windows)]
    {
        use windows::Win32::{
            Foundation::{CloseHandle, WAIT_OBJECT_0},
            System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
        };
        // The old process may already be gone. Wait before opening Data/WebView or the vault.
        unsafe {
            if let Ok(process) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
                let outcome = WaitForSingleObject(process, 30_000);
                let _ = CloseHandle(process);
                if outcome != WAIT_OBJECT_0 {
                    return None;
                }
            }
        }
    }
    Some(name.to_owned())
}

// If opening the portable preferences, vault or window failed, the backup
// stays on disk. Only a successfully initialized replacement can clean it up.
pub(crate) fn finish_restart(name: &str) {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(root) = exe.parent() {
            cleanup(root, name);
        }
    }
}

#[cfg(test)]
mod tests;
