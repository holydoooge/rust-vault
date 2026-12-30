use super::*;
use zip::write::SimpleFileOptions;

fn archive(program: &str) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(Cursor::new(vec![]));
    for name in DOCS.into_iter().chain([program]) {
        writer
            .start_file(
                format!("RustVault-Portable/{name}"),
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated),
            )
            .unwrap();
        writer
            .write_all(if name == PROGRAM {
                b"MZ-new"
            } else {
                b"new RustVault guide"
            })
            .unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn fixture() -> (tempfile::TempDir, PathBuf) {
    let t = tempfile::tempdir().unwrap();
    let exe = t.path().join("我的 portable & test.exe");
    fs::write(&exe, "MZ-old").unwrap();
    for doc in DOCS {
        fs::write(t.path().join(doc), "old RustVault guide").unwrap();
    }
    fs::create_dir_all(t.path().join("Data/Vault")).unwrap();
    fs::write(t.path().join("Data/Vault/index.enc"), "private test data").unwrap();
    fs::write(t.path().join("Data/prefs.json"), "settings").unwrap();
    (t, exe)
}

fn assert_private_files(root: &Path) {
    assert_eq!(
        fs::read_to_string(root.join("Data/Vault/index.enc")).unwrap(),
        "private test data"
    );
    assert_eq!(
        fs::read_to_string(root.join("Data/prefs.json")).unwrap(),
        "settings"
    );
    assert_eq!(fs::read_dir(root).unwrap().count(), 5);
}

#[test]
fn applies_only_to_current_portable_name_and_known_docs() {
    let (t, exe) = fixture();
    let mut argument = String::new();
    replace_portable(&exe, &archive(PROGRAM), |hash, arg| {
        assert_eq!(hash, &Sha256::digest(b"MZ-new")[..]);
        argument = arg.into();
        assert_eq!(fs::read_to_string(&exe).unwrap(), "MZ-new");
        Ok(())
    })
    .unwrap();
    for doc in DOCS {
        assert_eq!(
            fs::read_to_string(t.path().join(doc)).unwrap(),
            "new RustVault guide"
        );
    }
    let name = argument.split_once(':').unwrap().1;
    assert!(t
        .path()
        .join(name)
        .join("previous-RustVault-Portable.exe")
        .exists());
    cleanup(t.path(), name);
    assert_private_files(t.path());
}

#[test]
fn failed_restart_rolls_back_every_replaced_file() {
    let (t, exe) = fixture();
    let result = replace_portable(&exe, &archive(PROGRAM), |_, _| Err(Error::Install));
    assert_eq!(result, Err(Error::Install));
    assert_eq!(fs::read_to_string(exe).unwrap(), "MZ-old");
    for doc in DOCS {
        assert_eq!(
            fs::read_to_string(t.path().join(doc)).unwrap(),
            "old RustVault guide"
        );
    }
    assert_private_files(t.path());
}

#[test]
fn rejects_invalid_zip_and_never_extracts_paths_into_data() {
    let (t, exe) = fixture();
    for input in [
        vec![1, 2],
        archive("../Data/prefs.json"),
        archive("Data/Vault/index.enc"),
    ] {
        assert_eq!(
            replace_portable(&exe, &input, |_, _| panic!("must not start")),
            Err(Error::Integrity)
        );
        assert_eq!(fs::read_to_string(&exe).unwrap(), "MZ-old");
        assert_private_files(t.path());
    }
    fs::write(
        t.path().join("Data/previous-RustVault-Portable.exe"),
        "private",
    )
    .unwrap();
    cleanup(t.path(), "Data");
    cleanup(t.path(), ".rustvault-update-foo/../Data");
    assert!(t
        .path()
        .join("Data/previous-RustVault-Portable.exe")
        .exists());
}

#[test]
fn installer_handoff_uses_verified_bytes_and_cleans_failed_launch() {
    let package = Package {
        version: "1.2.3".into(),
        bytes: b"MZ-test".to_vec(),
    };
    let mut path = PathBuf::new();
    let result = run_setup(&package, |file, hash| {
        assert_eq!(
            file.file_name().unwrap(),
            "RustVault-1.2.3-windows-x64-setup.exe"
        );
        path = file.to_owned();
        assert_eq!(fs::read(file).unwrap(), package.bytes);
        fs::write(file, "changed").unwrap();
        start_program(file, hash, None)
    });
    assert_eq!(result, Err(Error::Integrity));
    assert!(!path.exists());
}

#[cfg(windows)]
#[test]
fn locked_program_aborts_before_restart_and_restores_docs() {
    use std::os::windows::fs::OpenOptionsExt;
    let (t, exe) = fixture();
    let _held = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&exe)
        .unwrap();
    assert_eq!(
        replace_portable(&exe, &archive(PROGRAM), |_, _| unreachable!()),
        Err(Error::Install)
    );
    assert_private_files(t.path());
    for doc in DOCS {
        assert_eq!(
            fs::read_to_string(t.path().join(doc)).unwrap(),
            "old RustVault guide"
        );
    }
}
