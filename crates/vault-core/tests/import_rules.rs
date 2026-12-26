use std::fs;
use std::sync::Arc;
use vault_core::import_rules::{ImportSettings, SkipReason};
use vault_core::models::KdfParams;
use vault_core::vault::VaultManager;

const PASSWORD: &str = "temporary import settings test";

async fn fresh() -> (tempfile::TempDir, Arc<VaultManager>) {
    let dir = tempfile::tempdir().unwrap();
    let vault = VaultManager::new(dir.path().to_owned()).unwrap();
    vault.set_kdf_override(KdfParams {
        m_cost_kib: 8192,
        t_cost: 1,
        p_cost: 1,
        ..Default::default()
    });
    vault.init_vault(PASSWORD).await.unwrap();
    (dir, vault)
}

fn custom() -> ImportSettings {
    ImportSettings {
        skip_macos_metadata: true,
        patterns: vec!["*.TMP".into(), "草稿?.txt".into(), "build".into()],
        ..Default::default()
    }
}

#[tokio::test]
async fn encrypted_settings_survive_relock_and_legacy_indexes_have_safe_defaults() {
    let old: vault_core::models::VaultIndex =
        serde_json::from_str(r#"{"version":1,"folders":[],"files":[]}"#).unwrap();
    assert_eq!(old.import_settings, ImportSettings::default());
    let (dir, v) = fresh().await;
    assert_eq!(v.import_settings().unwrap(), ImportSettings::default());
    let mut settings = custom();
    settings.patterns.extend([" *.tmp ".into(), "  ".into()]);
    assert_eq!(v.update_import_settings(settings).await.unwrap(), custom());
    for bad in ["folder/name", r"folder\name", "..", "foo\nbar"] {
        assert!(v
            .update_import_settings(ImportSettings {
                patterns: vec![bad.into()],
                ..custom()
            })
            .await
            .is_err());
    }
    v.lock();
    assert!(v.import_settings().is_err());
    assert!(v
        .update_import_settings(ImportSettings::default())
        .await
        .is_err());
    v.unlock(PASSWORD).await.unwrap();
    assert_eq!(v.import_settings().unwrap(), custom());
    let index = fs::read(dir.path().join("index.enc")).unwrap();
    assert!(!index.windows(5).any(|chunk| chunk == b"*.TMP"));
    let plain = fs::read_to_string(dir.path().join("vault.config.json")).unwrap_or_default();
    assert!(!plain.contains("*.TMP"));
}

#[tokio::test]
async fn shred_keeps_filtered_and_new_files_and_only_removes_imported_empty_directories() {
    let (_d, v) = fresh().await;
    v.update_import_settings(custom()).await.unwrap();
    let src = tempfile::tempdir().unwrap();
    let root = src.path().join("Album");
    for dir in ["docs", "empty", "__MACOSX", "Build", "sub"] {
        fs::create_dir_all(root.join(dir)).unwrap();
    }
    let keep = [
        ".dS_StOrE",
        "Thumbs.db",
        "Desktop.INI",
        "ehthumbs.db",
        "eHThumbs_Vista.db",
        "sub/._image",
        "__MACOSX/nested",
        "Build/output",
        "sub/草稿一.txt",
        "sub/memo.tmp",
    ];
    for path in keep {
        fs::write(root.join(path), path).unwrap();
    }
    for name in ["docs/ok.txt", ".env", "sub/草稿二三.txt"] {
        fs::write(root.join(name), b"in vault").unwrap();
    }
    let result = v
        .import_local_folder(root.clone(), None, true, |p| {
            if p.completed_files == p.total_files {
                fs::write(root.join("late.tmp"), "late").unwrap();
                fs::create_dir(root.join("late-empty")).unwrap();
            }
        })
        .await
        .unwrap();
    assert_eq!(result.files_imported, 3);
    assert_eq!(result.shred_report.unwrap().deleted_count, 3);
    assert_eq!(result.skipped, keep.len());
    assert_eq!(result.skipped_items.len(), result.skipped);
    assert!(result.skipped_items.iter().any(|item| item.is_folder
        && item.path == "Album/Build"
        && item.reason == SkipReason::CustomPattern));
    assert!(result
        .skipped_items
        .iter()
        .any(|item| item.path == "Album/sub/._image" && item.reason == SkipReason::MacosMetadata));
    assert!(result
        .skipped_items
        .iter()
        .all(|item| !item.path.contains('\\') && !item.path.contains(':')));
    for path in keep {
        assert_eq!(fs::read_to_string(root.join(path)).unwrap(), path);
    }
    assert!(!root.join("docs").exists() && !root.join("empty").exists());
    assert!(!root.join(".env").exists());
    assert_eq!(fs::read_to_string(root.join("late.tmp")).unwrap(), "late");
    assert!(root.join("late-empty").is_dir());
}

#[tokio::test]
async fn direct_selection_and_mixed_drops_obey_the_same_rules_including_all_skipped() {
    let (_d, v) = fresh().await;
    let src = tempfile::tempdir().unwrap();
    let sys = src.path().join(".DS_Store");
    fs::write(&sys, "keep").unwrap();
    let report = v
        .import_local_files_batch_detailed(vec![sys.clone()], None, true, |_| {})
        .await
        .unwrap();
    assert!(report.entries.is_empty());
    assert_eq!(report.skipped_items[0].reason, SkipReason::SystemFile);
    assert_eq!(fs::read_to_string(&sys).unwrap(), "keep");

    let parent = src.path().join("album");
    fs::create_dir(&parent).unwrap();
    fs::write(parent.join("desktop.ini"), "custom").unwrap();
    fs::write(parent.join("ok.txt"), "ok").unwrap();
    let summary = v
        .import_local_paths(vec![sys.clone(), parent.clone()], None, true, |_| {})
        .await
        .unwrap();
    assert_eq!((summary.files_imported, summary.skipped), (1, 2));
    assert_eq!(summary.skipped_items[1].path, "album/desktop.ini");
    assert_eq!(
        fs::read_to_string(parent.join("desktop.ini")).unwrap(),
        "custom"
    );
    assert!(!parent.join("ok.txt").exists());
    assert!(sys.exists());

    v.update_import_settings(ImportSettings {
        skip_system_files: false,
        skip_dot_names: true,
        show_skipped: false,
        ..Default::default()
    })
    .await
    .unwrap();
    let hidden = src.path().join(".hidden");
    fs::create_dir(&hidden).unwrap();
    let skipped = v
        .import_local_folder(hidden.clone(), None, true, |_| {})
        .await
        .unwrap();
    assert!(skipped.root_folder.is_none() && hidden.is_dir());
    assert_eq!(skipped.skipped_items[0].reason, SkipReason::DotName);
    assert!(!skipped.show_skipped);
    v.update_import_settings(ImportSettings {
        skip_system_files: false,
        ..Default::default()
    })
    .await
    .unwrap();
    let result = v
        .import_local_files_batch_detailed(vec![sys.clone()], None, false, |_| {})
        .await
        .unwrap();
    assert_eq!(result.entries[0].name, ".DS_Store");
    assert!(result.skipped_items.is_empty());
}

#[tokio::test]
async fn skipped_hardlink_and_replacement_with_identical_content_survive_cleanup() {
    let (_d, v) = fresh().await;
    let src = tempfile::tempdir().unwrap();
    let root = src.path().join("album");
    fs::create_dir(&root).unwrap();
    let original = root.join("one.txt");
    fs::write(&original, "only copy").unwrap();
    fs::hard_link(&original, root.join("Thumbs.db")).unwrap();
    let replaced = root.join("two.txt");
    fs::write(&replaced, "same").unwrap();
    let result = v
        .import_local_folder(root.clone(), None, true, |p| {
            if p.completed_files == p.total_files {
                fs::rename(&replaced, src.path().join("old.txt")).unwrap();
                fs::write(&replaced, "same").unwrap();
            }
        })
        .await
        .unwrap();
    let report = result.shred_report.unwrap();
    assert_eq!(report.deleted_count, 0);
    assert_eq!(report.skipped_linked.len(), 1);
    assert_eq!(report.skipped_changed.len(), 1);
    assert_eq!(
        fs::read_to_string(root.join("Thumbs.db")).unwrap(),
        "only copy"
    );
    assert_eq!(fs::read_to_string(&replaced).unwrap(), "same");
}

#[cfg(feature = "http-server")]
#[tokio::test]
async fn web_plan_and_actual_upload_match_desktop_and_legacy_response_is_preserved() {
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;
    use vault_core::server::build_lan_router;
    let (_d, v) = fresh().await;
    v.update_import_settings(custom()).await.unwrap();
    let app = build_lan_router(v.clone());
    let token = v.create_lan_session("127.0.0.1".into());
    let paths = [
        "Set/.DS_Store",
        "Set/EHTHUMBS_VISTA.db",
        "Set/__MACOSX/note.txt",
        "Set/build/output",
        "Set/first.tmp",
        "Set/.env",
        "Set/note.txt",
    ];
    let items = paths.map(|path| json!({"path":path,"is_folder":false}));
    let plan = |auth: bool| {
        let mut req = Request::builder()
            .method("POST")
            .uri("/api/files/upload-plan")
            .header("content-type", "application/json");
        if auth {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        app.clone().oneshot(
            req.body(Body::from(serde_json::to_vec(&items).unwrap()))
                .unwrap(),
        )
    };
    assert_eq!(
        plan(false).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let response = plan(true).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let decisions: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    let rejected = decisions["excluded"].as_array().unwrap();
    assert_eq!(rejected.len(), 5);
    assert_eq!(rejected[1]["reason"], "system_file");
    assert_eq!(rejected[2]["path"], "Set/__MACOSX");
    assert_eq!(rejected[2]["is_folder"], true);
    assert_eq!(rejected[3]["index"], 3);
    assert!(!decisions.to_string().contains("*.TMP"));
    assert!(v
        .list_contents(None, None, None)
        .unwrap()
        .folders
        .is_empty());

    // Send even the filtered paths, as an older WebUI might.
    let mut data = String::new();
    for path in paths {
        data+=&format!("--boundary\r\nContent-Disposition: form-data; name=\"rel_path\"\r\n\r\n{path}\r\n--boundary\r\nContent-Disposition: form-data; name=\"files\"; filename=\"item\"\r\n\r\ncontents\r\n");
    }
    data+="--boundary\r\nContent-Disposition: form-data; name=\"empty_dir\"\r\n\r\nSet/build\r\n--boundary--\r\n";
    let post = |uri: &str| {
        app.clone().oneshot(
            Request::builder()
                .method("POST")
                .uri(uri)
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "multipart/form-data; boundary=boundary")
                .body(Body::from(data.clone()))
                .unwrap(),
        )
    };
    let response = post("/api/files/upload?detailed=true").await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let report: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(report["files_imported"], 2);
    assert_eq!(report["folders_created"], 1);
    assert_eq!(report["skipped_items"].as_array().unwrap().len(), 5);
    for (i, decision) in rejected.iter().enumerate() {
        assert_eq!(report["skipped_items"][i]["reason"], decision["reason"]);
        assert_eq!(report["skipped_items"][i]["path"], decision["path"]);
    }
    let folder = &v.list_contents(None, None, None).unwrap().folders[0];
    let children = v.list_contents(Some(&folder.id), None, None).unwrap();
    assert!(children.folders.is_empty());
    assert_eq!(children.files.len(), 2);
    assert!(children.files.iter().any(|f| f.name == ".env"));

    v.update_import_settings(ImportSettings {
        skip_system_files: false,
        ..Default::default()
    })
    .await
    .unwrap();
    let old = post("/api/files/upload").await.unwrap();
    let entries: Value =
        serde_json::from_slice(&to_bytes(old.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(entries.as_array().unwrap().len(), paths.len());

    v.update_config(vault_core::models::VaultConfig {
        lan_read_only: true,
        ..v.config()
    })
    .unwrap();
    assert_eq!(plan(true).await.unwrap().status(), StatusCode::FORBIDDEN);
    assert_eq!(
        post("/api/files/upload?detailed=true")
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn missing_vault_copy_at_cleanup_keeps_the_original() {
    let (_d, v) = fresh().await;
    let src = tempfile::tempdir().unwrap();
    let file = src.path().join("one.txt");
    fs::write(&file, "original").unwrap();
    let summary = v
        .import_local_files_batch_detailed(vec![file.clone()], None, true, |progress| {
            if progress.completed_files == progress.total_files {
                // Simulate an interrupted storage device after the test vault committed.
                let blob = fs::read_dir(v.blobs_dir())
                    .unwrap()
                    .next()
                    .unwrap()
                    .unwrap()
                    .path();
                assert_eq!(blob.extension().unwrap(), "vblob");
                fs::remove_file(blob).unwrap();
            }
        })
        .await
        .unwrap();
    let cleanup = summary.shred_report.unwrap();
    assert_eq!(cleanup.deleted_count, 0);
    assert_eq!(cleanup.failed_paths.len(), 1);
    assert_eq!(fs::read_to_string(&file).unwrap(), "original");
}

#[tokio::test]
async fn shred_checks_entire_vault_copy_including_later_chunks() {
    let (_d, v) = fresh().await;
    let src = tempfile::tempdir().unwrap();
    let file = src.path().join("large.bin");
    let original = vec![73; 530_000];
    fs::write(&file, &original).unwrap();
    let summary = v
        .import_local_files_batch_detailed(vec![file.clone()], None, true, |progress| {
            if progress.completed_files == progress.total_files {
                let blob = fs::read_dir(v.blobs_dir())
                    .unwrap()
                    .next()
                    .unwrap()
                    .unwrap()
                    .path();
                let mut data = fs::read(&blob).unwrap();
                // A same-size change after the first two full 256 KiB chunks.
                *data.last_mut().unwrap() ^= 1;
                fs::write(blob, data).unwrap();
            }
        })
        .await
        .unwrap();
    let cleanup = summary.shred_report.unwrap();
    assert_eq!(cleanup.deleted_count, 0);
    assert_eq!(cleanup.failed_paths.len(), 1);
    assert_eq!(fs::read(&file).unwrap(), original);

    let empty = src.path().join("empty.bin");
    fs::write(&empty, []).unwrap();
    let result = v
        .import_local_files_batch_detailed(vec![file.clone(), empty.clone()], None, true, |_| {})
        .await
        .unwrap();
    assert_eq!(result.shred_report.unwrap().deleted_count, 2);
    assert!(!file.exists() && !empty.exists());
}

#[cfg(feature = "http-server")]
#[tokio::test]
async fn web_same_named_roots_are_filtered_before_destination_numbering() {
    use axum::{
        body::{to_bytes, Body},
        http::Request,
    };
    use tower::ServiceExt;
    let (_d, v) = fresh().await;
    v.update_import_settings(custom()).await.unwrap();
    let token = v.create_lan_session("127.0.0.1".into());
    let mut data = String::new();
    for name in ["a.txt", "b.txt"] {
        if !data.is_empty() {
            data.push_str(
                "--b\r\nContent-Disposition: form-data; name=\"next_group\"\r\n\r\n1\r\n",
            );
        }
        for root in ["Album", "Build"] {
            data += &format!("--b\r\nContent-Disposition: form-data; name=\"rel_path\"\r\n\r\n{root}/{name}\r\n--b\r\nContent-Disposition: form-data; name=\"files\"; filename=\"{name}\"\r\n\r\ncontents\r\n");
        }
    }
    data.push_str("--b--\r\n");
    let response = vault_core::server::build_lan_router(v.clone())
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/files/upload?detailed=true")
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "multipart/form-data; boundary=b")
                .body(Body::from(data))
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(response.status().is_success());
    let report: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(report["files_imported"], 2);
    assert_eq!(report["folders_created"], 2);
    assert_eq!(report["skipped_items"].as_array().unwrap().len(), 2);
    let roots = v.list_contents(None, None, None).unwrap().folders;
    assert_eq!(roots.len(), 2);
    for (root, name) in [("Album", "a.txt"), ("Album (1)", "b.txt")] {
        let dir = roots.iter().find(|d| d.name == root).unwrap();
        let files = v.list_contents(Some(&dir.id), None, None).unwrap().files;
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].name, name);
    }
}
