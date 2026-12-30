//! Multi-window and recovery scenarios using independent handles to temporary directories.
use std::{fs, sync::Arc};
use tempfile::TempDir;
use vault_core::{error::VaultError, models::KdfParams, vault::VaultManager};

const PASS: &str = "Only for this synthetic fixture";

fn open(dir: &TempDir) -> Arc<VaultManager> {
    let vault = VaultManager::new(dir.path().to_owned()).unwrap();
    vault.set_kdf_override(KdfParams {
        m_cost_kib: 8192,
        t_cost: 1,
        p_cost: 1,
        ..Default::default()
    });
    vault
}

#[tokio::test]
async fn a_second_initialization_cannot_overwrite_an_already_populated_vault() {
    let dir = TempDir::new().unwrap();
    let first = open(&dir);
    let second = open(&dir);
    first.init_vault(PASS).await.unwrap();
    let file = first
        .create_text_file("keep.txt", None, "original")
        .await
        .unwrap();
    let index = fs::read(dir.path().join("index.enc")).unwrap();
    assert!(second.init_vault("second stale window").await.is_err());
    assert!(index == fs::read(dir.path().join("index.enc")).unwrap());
    let reopened = open(&dir);
    reopened.unlock(PASS).await.unwrap();
    assert_eq!(reopened.read_text_file(&file.id).await.unwrap(), "original");
}

#[tokio::test]
async fn failed_initialization_can_be_retried_after_removing_the_blocker() {
    let dir = TempDir::new().unwrap();
    let first = open(&dir);
    let blocker = dir.path().join("vault.meta.json.tmp");
    fs::create_dir(&blocker).unwrap();
    assert!(first.init_vault(PASS).await.is_err());
    fs::remove_dir(&blocker).unwrap();
    let retry = open(&dir);
    retry.init_vault(PASS).await.unwrap();
    retry.lock();
    retry.unlock(PASS).await.unwrap();
}

#[tokio::test]
async fn stale_metadata_edits_and_health_checks_preserve_the_other_windows_changes() {
    let dir = TempDir::new().unwrap();
    let a = open(&dir);
    a.init_vault(PASS).await.unwrap();
    let b = open(&dir);
    b.unlock(PASS).await.unwrap();
    a.set_password_hint(Some("Latest".into())).await.unwrap();
    let header = dir.path().join("vault.meta.json");
    let current = fs::read(&header).unwrap();
    assert!(matches!(
        b.set_password_hint(Some("Outdated".into())).await,
        Err(VaultError::Conflict(_))
    ));
    assert!(b.verify_and_salvage_vault().await.is_err());
    assert!(current == fs::read(&header).unwrap());
    b.reload_directory(dir.path().to_owned()).unwrap();
    b.unlock(PASS).await.unwrap();
    b.set_password_hint(None).await.unwrap();
}

#[tokio::test]
async fn an_open_vault_does_not_silently_recreate_a_disappeared_index() {
    let dir = TempDir::new().unwrap();
    let vault = open(&dir);
    vault.init_vault(PASS).await.unwrap();
    vault.create_folder("original", None).await.unwrap();
    let index = dir.path().join("index.enc");
    fs::remove_file(&index).unwrap();
    assert!(vault.create_folder("unconfirmed", None).await.is_err());
    assert!(!index.exists());
    vault.lock();
    vault.unlock(PASS).await.unwrap();
    let folders = vault.list_contents(None, None, None).unwrap().all_folders;
    assert_eq!(folders.len(), 1);
    assert_eq!(folders[0].name, "original");
}

#[tokio::test]
async fn recovery_file_for_a_different_vault_never_replaces_the_existing_index() {
    let dir = TempDir::new().unwrap();
    let other_dir = TempDir::new().unwrap();
    let vault = open(&dir);
    vault.init_vault(PASS).await.unwrap();
    let key = vault.generate_recovery_key().await.unwrap();
    let note = vault
        .create_text_file("keep.txt", None, "saved data")
        .await
        .unwrap();
    let other = open(&other_dir);
    other.init_vault(PASS).await.unwrap();
    let other_key = other.generate_recovery_key().await.unwrap();
    vault.lock();
    let header = dir.path().join("vault.meta.json");
    let primary = dir.path().join("index.enc");
    let original = fs::read(&primary).unwrap();
    fs::remove_file(&header).unwrap();
    fs::remove_dir_all(dir.path().join(".meta_backups")).unwrap();
    let recover = open(&dir);
    let result = recover
        .reset_password_with_recovery(&other_key.keyfile_json, "different test value", None)
        .await;
    assert!(
        result.is_err(),
        "recovery material must match the selected directory"
    );
    assert!(!header.exists());
    assert!(original == fs::read(&primary).unwrap());
    assert!(!dir.path().join(".meta_backups").exists());
    recover
        .reset_password_with_recovery(&key.keyfile_json, "valid reset value", None)
        .await
        .unwrap();
    assert_eq!(
        recover.read_text_file(&note.id).await.unwrap(),
        "saved data"
    );
}

#[tokio::test]
async fn unreadable_settings_do_not_silently_enable_lan_writes() {
    let dir = TempDir::new().unwrap();
    let vault = open(&dir);
    vault.init_vault(PASS).await.unwrap();
    let config = dir.path().join("vault.config.json");
    fs::write(&config, br#"{"lan_read_only":true,"#).unwrap();
    let reopened = open(&dir);
    assert!(reopened.config().lan_read_only);
    assert!(!reopened.config().allow_lan_unlock);
    let status = reopened.unlock(PASS).await.unwrap();
    assert!(status.recovery_notice.is_some());
    assert_eq!(fs::read(&config).unwrap(), br#"{"lan_read_only":true,"#);
    reopened.update_config(Default::default()).unwrap();
    assert!(!open(&dir).config().lan_read_only);
}

#[tokio::test]
async fn backup_rotation_failure_is_visible_and_keeps_the_source_copy() {
    let dir = TempDir::new().unwrap();
    let incoming = TempDir::new().unwrap();
    let vault = open(&dir);
    vault.init_vault(PASS).await.unwrap();
    let old = dir.path().join(".meta_backups/index.enc.bak2");
    fs::create_dir(&old).unwrap();
    let source = incoming.path().join("test.txt");
    fs::write(&source, b"only source").unwrap();
    let result = vault
        .import_local_files_batch_detailed(vec![source.clone()], None, true, |_| {})
        .await
        .unwrap();
    assert_eq!(result.entries.len(), 1);
    assert!(result.shred_report.unwrap().paused_reason.is_some());
    assert_eq!(fs::read(&source).unwrap(), b"only source");
    assert!(vault.status().backup_warning.is_some());
    // An unavailable older slot must not keep the newest readable copy stale.
    assert!(old.is_dir());
    let fresh = fs::read(dir.path().join(".meta_backups/index.enc.bak1")).unwrap();
    assert!(fresh == fs::read(dir.path().join("index.enc")).unwrap());
}

#[tokio::test]
async fn removal_requires_current_headers_and_indexes_even_after_a_successful_commit() {
    for name in [
        ".meta_backups/vault.meta.bak1.json",
        ".meta_backups/index.enc.bak1",
        "vault.meta.json",
        "index.enc",
    ] {
        let dir = TempDir::new().unwrap();
        let incoming = TempDir::new().unwrap();
        let vault = open(&dir);
        vault.init_vault(PASS).await.unwrap();
        let source = incoming.path().join("keep.txt");
        fs::write(&source, b"unaltered source").unwrap();
        let target = dir.path().join(name);
        let result = vault
            .import_local_files_batch_detailed(vec![source.clone()], None, true, |p| {
                if p.completed_files == p.total_files {
                    // Fail after the write itself reported success.
                    fs::write(&target, b"partial").unwrap();
                }
            })
            .await
            .unwrap();
        assert_eq!(result.entries.len(), 1);
        let cleanup = result.shred_report.unwrap();
        assert_eq!(cleanup.deleted_count, 0, "changed {name}");
        assert!(cleanup.paused_reason.is_some(), "changed {name}");
        assert_eq!(fs::read(&source).unwrap(), b"unaltered source");
    }
}

#[tokio::test]
async fn a_misfiled_backup_cannot_be_read_or_exported_as_another_document() {
    let dir = TempDir::new().unwrap();
    let out = TempDir::new().unwrap();
    let vault = open(&dir);
    vault.init_vault(PASS).await.unwrap();
    let first = vault
        .create_text_file("a.txt", None, "apple")
        .await
        .unwrap();
    let second = vault
        .create_text_file("b.txt", None, "peach")
        .await
        .unwrap();
    let blob = |id: &str| vault.blobs_dir().join(format!("{id}.vblob"));
    // Simulate an incorrect restore of two equal-sized files.
    fs::copy(blob(&second.blob_id), blob(&first.blob_id)).unwrap();
    let report = vault.verify_and_salvage_vault().await.unwrap();
    assert_eq!(report.missing_or_corrupt_files.len(), 1);
    assert!(vault.read_text_file(&first.id).await.is_err());
    assert_eq!(vault.read_text_file(&second.id).await.unwrap(), "peach");
    let dest = out.path().join("a.txt");
    fs::write(&dest, b"prior").unwrap();
    assert!(vault
        .export_file_to_path_with_progress(&first.id, dest.clone(), |_| {})
        .await
        .is_err());
    assert_eq!(fs::read(dest).unwrap(), b"prior");
    assert_eq!(fs::read_dir(out.path()).unwrap().count(), 1);
}

#[tokio::test]
async fn rotated_snapshots_match_the_last_three_distinct_commits() {
    let dir = TempDir::new().unwrap();
    let v = open(&dir);
    v.init_vault(PASS).await.unwrap();
    let backups = dir.path().join(".meta_backups");
    let primary = dir.path().join("index.enc");
    let mut snapshots = vec![fs::read(&primary).unwrap()];
    for n in 1..=4 {
        v.create_folder(&format!("f{n}"), None).await.unwrap();
        snapshots.push(fs::read(&primary).unwrap());
        for (i, expected) in snapshots.iter().rev().take(3).enumerate() {
            let file = backups.join(format!("index.enc.bak{}", i + 1));
            assert!(&fs::read(file).unwrap() == expected);
        }
    }
    fs::remove_file(&primary).unwrap();
    for i in [1, 2] {
        fs::remove_file(backups.join(format!("index.enc.bak{i}"))).unwrap();
    }
    let reopened = open(&dir);
    let status = reopened.unlock(PASS).await.unwrap();
    assert!(status.recovery_notice.is_some());
    assert_eq!(
        reopened
            .list_contents(None, None, None)
            .unwrap()
            .folders
            .len(),
        2
    );
    assert!(fs::read(&primary).unwrap() == snapshots[2]);
    assert!(fs::read(backups.join("index.enc.bak3")).unwrap() == snapshots[2]);
}

#[tokio::test]
async fn settings_from_an_older_window_do_not_undo_the_new_read_only_policy() {
    let dir = TempDir::new().unwrap();
    let first = open(&dir);
    first.init_vault(PASS).await.unwrap();
    let other = open(&dir);
    other.unlock(PASS).await.unwrap();
    let mut protected = first.config();
    protected.lan_read_only = true;
    first.update_config(protected).unwrap();
    let mut stale = other.config();
    stale.idle_lock_minutes = 30;
    assert!(matches!(
        other.update_config(stale),
        Err(VaultError::Conflict(_))
    ));
    assert!(open(&dir).config().lan_read_only);
    other.reload_directory(dir.path().to_owned()).unwrap();
    other.unlock(PASS).await.unwrap();
    let mut fresh = other.config();
    fresh.idle_lock_minutes = 30;
    other.update_config(fresh).unwrap();
    let saved = open(&dir).config();
    assert!(saved.lan_read_only);
    assert_eq!(saved.idle_lock_minutes, 30);
}
