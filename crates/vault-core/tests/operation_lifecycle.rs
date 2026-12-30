//! Regression tests for interrupted operations. No real user directories or LAN listeners.
use std::{fs, io::Cursor, sync::Arc};
use tempfile::TempDir;
use vault_core::{models::KdfParams, vault::VaultManager};

async fn test_vault(dir: &TempDir) -> Arc<VaultManager> {
    let vault = VaultManager::new(dir.path().to_owned()).unwrap();
    vault.set_kdf_override(KdfParams {
        m_cost_kib: 8192,
        t_cost: 1,
        p_cost: 1,
        ..Default::default()
    });
    vault.init_vault("Only for these tests").await.unwrap();
    vault
}

#[cfg(feature = "http-server")]
#[tokio::test]
async fn querying_or_stopping_a_disabled_server_does_not_create_credentials() {
    let dir = TempDir::new().unwrap();
    let vault = test_vault(&dir).await;
    let lan = vault_core::server::LanServerController::loopback(vault.clone());
    assert!(!lan.status().running);
    assert!(!lan.stop().running);
    assert!(!vault.tls_dir().join("key.pem").exists());
    assert!(lan.status().cert_fingerprint_sha256.is_none());
}

#[cfg(feature = "http-server")]
#[tokio::test]
async fn stop_supersedes_pending_start_and_certificate_restart() {
    let dir = TempDir::new().unwrap();
    let vault = test_vault(&dir).await;
    let lan = vault_core::server::LanServerController::loopback(vault.clone());
    let mut start = Box::pin(lan.start(Some(0)));
    assert!(futures_util::poll!(&mut start).is_pending());
    assert!(!lan.stop().running);
    let _ = start.await;
    assert!(!lan.status().running, "start finished after stop");

    let st = lan.start(Some(0)).await.unwrap();
    assert_eq!(st.urls, [format!("https://127.0.0.1:{}", st.port)]);
    let mut restart = Box::pin(lan.regenerate_cert());
    assert!(futures_util::poll!(&mut restart).is_pending());
    assert!(!lan.stop().running);
    let _ = restart.await;
    assert!(!lan.status().running, "rotation restarted after stop");
    let st = lan.start(Some(0)).await.unwrap();
    assert!(st.running);
    let rotated = lan.regenerate_cert().await.unwrap();
    assert_eq!(rotated.port, st.port);
    assert_ne!(rotated.cert_fingerprint_sha256, st.cert_fingerprint_sha256);
    assert_eq!(
        lan.stop().cert_fingerprint_sha256,
        rotated.cert_fingerprint_sha256
    );
}

#[tokio::test]
async fn lock_aborts_single_export_without_replacing_the_previous_target() {
    let dir = TempDir::new().unwrap();
    let out = TempDir::new().unwrap();
    let vault = test_vault(&dir).await;
    let file = vault
        .import_from_reader(Cursor::new(vec![42; 750_000]), "archive.bin", None, None)
        .await
        .unwrap();
    let dest = out.path().join("archive.bin");
    fs::write(&dest, b"existing").unwrap();
    let device = vault.clone();
    let mut locked = false;
    let result = vault
        .export_file_to_path_with_progress(&file.id, dest.clone(), move |p| {
            if !locked && p.processed_bytes > 0 && p.completed_files == 0 {
                locked = true;
                device.lock_desktop();
            }
        })
        .await;
    assert!(!vault.is_unlocked());
    assert!(result.is_err(), "an old export continued after lock");
    assert_eq!(fs::read(&dest).unwrap(), b"existing");
    assert_eq!(fs::read_dir(out.path()).unwrap().count(), 1);
}

#[tokio::test]
async fn directory_export_must_not_replace_a_concurrently_created_file() {
    let dir = TempDir::new().unwrap();
    let out = TempDir::new().unwrap();
    let vault = test_vault(&dir).await;
    let file = vault
        .create_text_file("report.txt", None, "vault")
        .await
        .unwrap();
    let dest = out.path().join("report.txt");
    let concurrent = dest.clone();
    let result = vault
        .export_items_to_dir_with_progress(&[file.id], &[], out.path().to_owned(), move |p| {
            if p.completed_files == 0 && !concurrent.exists() {
                fs::write(&concurrent, b"created during export").unwrap();
            }
        })
        .await;
    assert_eq!(fs::read(&dest).unwrap(), b"created during export");
    assert_eq!(result.unwrap().files_exported, 1);
    assert_eq!(
        fs::read(out.path().join("report (1).txt")).unwrap(),
        b"vault"
    );
    assert_eq!(fs::read_dir(out.path()).unwrap().count(), 2);
}

#[tokio::test]
async fn locking_between_batch_entries_skips_later_files() {
    let dir = TempDir::new().unwrap();
    let out = TempDir::new().unwrap();
    let vault = test_vault(&dir).await;
    let first = vault
        .import_from_reader(Cursor::new(vec![42; 750_000]), "a.bin", None, None)
        .await
        .unwrap();
    let second = vault
        .create_text_file("b.txt", None, "later")
        .await
        .unwrap();
    let device = vault.clone();
    let result = vault
        .export_items_to_dir_with_progress(
            &[first.id, second.id],
            &[],
            out.path().to_owned(),
            move |p| {
                if p.processed_bytes == 0 {
                    device.lock_desktop();
                }
            },
        )
        .await;
    assert!(result.is_err());
    assert_eq!(fs::read_dir(out.path()).unwrap().count(), 0);
}
