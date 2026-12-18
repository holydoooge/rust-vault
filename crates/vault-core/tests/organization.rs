use std::io::Cursor;
use std::sync::Arc;
use vault_core::error::VaultError;
use vault_core::models::{
    DuplicateCleanup, DuplicateReviewRequest, DuplicateSelection, EntryKind, FileEntry, KdfParams,
    ListSortDir, ListSortField, PagedListingQuery, RenameChange, RenameProblem,
};
use vault_core::vault::VaultManager;

async fn fresh() -> (tempfile::TempDir, Arc<VaultManager>) {
    let dir = tempfile::tempdir().unwrap();
    let vault = VaultManager::new(dir.path().to_owned()).unwrap();
    vault.set_kdf_override(KdfParams {
        m_cost_kib: 8192,
        t_cost: 1,
        p_cost: 1,
        ..Default::default()
    });
    vault.init_vault("Temporary Test Vault 42").await.unwrap();
    (dir, vault)
}

async fn import(v: &VaultManager, name: &str, data: &[u8]) -> FileEntry {
    v.import_from_reader(Cursor::new(data.to_vec()), name, None, None)
        .await
        .unwrap()
}

#[tokio::test]
async fn collisions_are_scoped_case_insensitive_and_never_overwrite() {
    let (_d, v) = fresh().await;
    let f = v.create_folder("report.TXT", None).await.unwrap();
    assert!(matches!(
        v.create_text_file("Report.txt", None, "").await,
        Err(VaultError::Conflict(_))
    ));
    assert!(v.create_folder("REPORT.TXT", None).await.is_err());
    let a = import(&v, "report.txt", b"first").await;
    let b = import(&v, "REPORT.txt", b"second").await;
    assert_eq!(a.name, "report (1).txt");
    assert_eq!(b.name, "REPORT (2).txt");
    assert!(v.rename_file(&b.id, "REPORT (1).txt").await.is_err());
    assert!(v.rename_folder(&f.id, "Report (2).txt").await.is_err());
    assert_eq!(
        v.rename_file(&b.id, "report (2).TXT").await.unwrap().name,
        "report (2).TXT"
    );
    v.create_text_file("report.txt", Some(f.id), "inner")
        .await
        .unwrap();
    assert_eq!(v.read_text_file(&a.id).await.unwrap(), "first");
    assert_eq!(v.read_text_file(&b.id).await.unwrap(), "second");
    let dot = import(&v, ".env", b"a").await;
    assert_eq!(dot.name, ".env");
    assert_eq!(import(&v, ".env", b"b").await.name, ".env (1)");
    let name = format!("{}.png", "图".repeat(251));
    import(&v, &name, b"").await;
    let copy = import(&v, &name, b"").await;
    assert_eq!(copy.name.chars().count(), 255);
    assert!(copy.name.ends_with(" (1).png"));
}

#[tokio::test]
async fn mixed_moves_preserve_subtrees_and_reject_cycles_atomically() {
    let (_d, v) = fresh().await;
    let parent = v.create_folder("Site", None).await.unwrap();
    let sub = v
        .create_folder("Sub", Some(parent.id.clone()))
        .await
        .unwrap();
    let target = v.create_folder("Target", None).await.unwrap();
    v.create_folder("site", Some(target.id.clone()))
        .await
        .unwrap();
    let nested = v
        .create_text_file("nested.txt", Some(sub.id.clone()), "data")
        .await
        .unwrap();
    let root_file = import(&v, "Notes.txt", b"sample").await;
    v.create_text_file("notes.txt", Some(target.id.clone()), "existing")
        .await
        .unwrap();
    let files = vec![root_file.id.clone(), nested.id.clone()];
    for destination in [&parent.id, &sub.id] {
        assert!(v
            .batch_move_items(
                &files,
                std::slice::from_ref(&parent.id),
                Some(destination.clone())
            )
            .await
            .is_err());
        assert!(v.get_file_entry(&root_file.id).unwrap().folder_id.is_none());
    }
    assert_eq!(
        v.batch_move_items(
            &files,
            &[parent.id.clone(), sub.id.clone()],
            Some(target.id.clone())
        )
        .await
        .unwrap(),
        2
    );
    let renamed = v.list_contents(Some(&target.id), None, None).unwrap();
    assert_eq!(
        renamed
            .folders
            .iter()
            .find(|f| f.id == parent.id)
            .unwrap()
            .name,
        "Site (1)"
    );
    assert_eq!(
        v.get_file_entry(&root_file.id).unwrap().name,
        "Notes (1).txt"
    );
    assert_eq!(
        v.get_file_entry(&nested.id).unwrap().folder_id,
        Some(sub.id)
    );
    assert_eq!(
        v.batch_move_items(&[], std::slice::from_ref(&parent.id), None)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        v.batch_move_items(&[], &[parent.id], None).await.unwrap(),
        0
    );
    let moved = v.move_file(&root_file.id, None).await.unwrap();
    v.create_text_file("new.txt", Some(target.id.clone()), "")
        .await
        .unwrap();
    let other = import(&v, "new.txt", b"test").await;
    assert_eq!(
        v.move_file(&other.id, Some(target.id)).await.unwrap().name,
        "new (1).txt"
    );
    assert_eq!(moved.folder_id, None);
}

#[tokio::test]
async fn restore_numbers_conflicts_after_fallback_to_root_and_in_batches() {
    let (_d, v) = fresh().await;
    let f = v.create_folder("old", None).await.unwrap();
    let nested = v
        .create_text_file("a.txt", Some(f.id.clone()), "old")
        .await
        .unwrap();
    v.delete_folder(&f.id).await.unwrap();
    let existing = import(&v, "A.txt", b"new").await;
    let copy = v.restore_file(&nested.id).await.unwrap();
    assert_eq!(copy.folder_id, None);
    assert_eq!(copy.name, "a (1).txt");
    v.create_folder("Old", None).await.unwrap();
    let restored = v.restore_folder(&f.id).await.unwrap();
    assert_eq!(restored.name, "old (1)");
    v.batch_delete_items(
        std::slice::from_ref(&existing.id),
        std::slice::from_ref(&f.id),
    )
    .await
    .unwrap();
    import(&v, "A.txt", b"other").await;
    v.create_folder("OLD (1)", None).await.unwrap();
    assert_eq!(
        v.batch_restore_items(
            std::slice::from_ref(&existing.id),
            std::slice::from_ref(&f.id)
        )
        .await
        .unwrap(),
        2
    );
    assert_eq!(v.get_file_entry(&existing.id).unwrap().name, "A (2).txt");
    assert!(v.preview_name_repairs().unwrap().is_empty());
}

#[tokio::test]
async fn local_imports_return_committed_names_and_preserve_separate_directory_trees() {
    let (_d, v) = fresh().await;
    let source = tempfile::tempdir().unwrap();
    for folder in ["A", "B"] {
        std::fs::create_dir(source.path().join(folder)).unwrap();
        std::fs::write(source.path().join(folder).join("same.txt"), folder).unwrap();
    }
    let entries = v
        .import_local_files_batch(
            vec![
                source.path().join("A/same.txt"),
                source.path().join("B/same.txt"),
            ],
            None,
            false,
        )
        .await
        .unwrap();
    assert_eq!(entries[0].name, "same.txt");
    assert_eq!(entries[1].name, "same (1).txt");
    assert_eq!(
        v.get_file_entry(&entries[1].id).unwrap().name,
        entries[1].name
    );
    for expected in ["A", "A (1)"] {
        let result = v
            .import_local_folder(source.path().join("A"), None, false, |_| {})
            .await
            .unwrap();
        assert_eq!(result.root_folder.name, expected);
        assert_eq!(
            v.list_contents(Some(&result.root_folder.id), None, None)
                .unwrap()
                .files[0]
                .name,
            "same.txt"
        );
    }
    assert_eq!(
        std::fs::read(source.path().join("A/same.txt")).unwrap(),
        b"A"
    );
}

fn rename(f: &FileEntry, name: &str) -> RenameChange {
    RenameChange {
        id: f.id.clone(),
        kind: EntryKind::File,
        parent_id: f.folder_id.clone(),
        old_name: f.name.clone(),
        new_name: name.into(),
    }
}

#[tokio::test]
async fn batch_rename_previews_collisions_and_applies_swaps_or_nothing() {
    let (_d, v) = fresh().await;
    let a = import(&v, "one.txt", b"a").await;
    let b = import(&v, "two.txt", b"b").await;
    let dir = v.create_folder("Notes", None).await.unwrap();
    let changes = vec![
        rename(&a, "two.txt"),
        rename(&b, "one.txt"),
        RenameChange {
            id: dir.id.clone(),
            kind: EntryKind::Folder,
            old_name: dir.name.clone(),
            new_name: "Journal".into(),
            parent_id: None,
        },
    ];
    assert_eq!(
        v.preview_rename(&[rename(&a, "TWO.txt")]).unwrap()[0].problem,
        RenameProblem::Conflict
    );
    assert_eq!(
        v.preview_rename(&[rename(&a, "one.bin")]).unwrap()[0].problem,
        RenameProblem::Invalid
    );
    let bad = [rename(&a, "new.txt"), rename(&b, "NEW.txt")];
    assert_eq!(v.preview_rename(&bad).unwrap().len(), 2);
    assert!(v.batch_rename(&bad, false).await.is_err());
    assert_eq!(v.get_file_entry(&a.id).unwrap().name, "one.txt");
    assert!(v.preview_rename(&changes).unwrap().is_empty());
    assert_eq!(v.batch_rename(&changes, false).await.unwrap(), 3);
    assert_eq!(v.get_file_entry(&a.id).unwrap().name, "two.txt");
    assert_eq!(v.read_text_file(&b.id).await.unwrap(), "b");
    assert_eq!(
        v.list_contents(None, None, None).unwrap().folders[0].name,
        "Journal"
    );
    assert!(v.batch_rename(&changes, false).await.is_err());
    assert!(v.batch_rename(&changes, true).await.is_err());
}

#[tokio::test]
async fn exact_duplicates_only_verified_again_before_soft_delete() {
    let (_d, v) = fresh().await;
    let data = vec![42u8; 530_001];
    let a = import(&v, "one.bin", &data).await;
    let b = import(&v, "other.bin", &data).await;
    let c = import(&v, "different.bin", &vec![41u8; data.len()]).await;
    let trash = import(&v, "trashed.bin", &data).await;
    v.delete_file(&trash.id).await.unwrap();
    let unrelated = import(&v, "small.bin", b"unique").await;
    assert_ne!(a.blob_id, b.blob_id);
    let scan = v.scan_duplicates("scan".into()).await.unwrap();
    assert_eq!(scan.total_files, 4);
    assert_eq!(scan.checked_files, 3);
    assert_eq!(scan.groups.len(), 1);
    assert_eq!(scan.groups[0].files.len(), 2);
    assert_eq!(scan.groups[0].size, data.len() as u64);
    let item = scan.groups[0].files.iter().find(|f| f.id == a.id).unwrap();
    assert_eq!(item.kind, a.kind);
    assert_eq!(item.mime_type, a.mime_type);
    assert_eq!(item.thumb_blob_id, a.thumb_blob_id);
    assert!(!serde_json::to_string(&scan).unwrap().contains(&a.blob_id));
    let req = |keep: &FileEntry, remove: &FileEntry| DuplicateCleanup {
        manual_ids: Vec::new(),
        revision: scan.revision,
        groups: vec![DuplicateSelection {
            keep_id: keep.id.clone(),
            file_ids: vec![remove.id.clone()],
        }],
    };
    for invalid in [&a, &c, &trash, &unrelated] {
        assert!(v
            .trash_duplicates("test".into(), req(&a, invalid))
            .await
            .is_err());
    }
    let mut cycle = req(&a, &b);
    cycle.groups.extend(req(&b, &a).groups);
    assert!(v.trash_duplicates("bad".into(), cycle).await.is_err());
    assert_eq!(
        v.trash_duplicates("verified".into(), req(&a, &b))
            .await
            .unwrap(),
        1
    );
    assert!(v.get_file_entry(&a.id).unwrap().deleted_at.is_none());
    assert!(v.get_file_entry(&b.id).unwrap().deleted_at.is_some());
    assert!(v
        .scan_duplicates("again".into())
        .await
        .unwrap()
        .groups
        .is_empty());
    v.restore_file(&b.id).await.unwrap();
    assert!(v
        .trash_duplicates("stale".into(), req(&a, &b))
        .await
        .is_err());
    assert!(v.get_file_entry(&b.id).unwrap().deleted_at.is_none());
}

#[tokio::test]
async fn reviewed_cleanup_commits_manual_and_verified_files_atomically() {
    let (_d, v) = fresh().await;
    let keep = import(&v, "a.txt", b"alpha").await;
    let copy = import(&v, "b.txt", b"alpha").await;
    let other = import(&v, "c.txt", b"bravo").await;
    let manual = import(&v, "d.txt", b"delta").await;
    let trashed = import(&v, "gone.txt", b"gone").await;
    v.delete_file(&trashed.id).await.unwrap();
    let scan = v.scan_duplicates("scan".into()).await.unwrap();
    let legacy: DuplicateCleanup = serde_json::from_value(serde_json::json!({
        "revision": scan.revision,
        "groups": [{"keep_id": keep.id, "file_ids": [copy.id]}],
    }))
    .unwrap();
    assert!(legacy.manual_ids.is_empty());
    let request = |ids: Vec<String>| DuplicateCleanup {
        manual_ids: ids,
        ..legacy.clone()
    };
    for invalid in [
        keep.id.as_str(),
        &copy.id,
        &manual.id,
        &trashed.id,
        "missing",
        "",
    ] {
        let req = request(vec![manual.id.clone(), invalid.to_string()]);
        assert!(v.trash_duplicates("bad".into(), req).await.is_err());
    }
    let mut mismatch = request(vec![manual.id.clone()]);
    mismatch.groups[0].file_ids = vec![other.id.clone()];
    assert!(v
        .trash_duplicates("mismatch".into(), mismatch)
        .await
        .is_err());
    for file in [&copy, &other, &manual, &keep] {
        assert!(v.get_file_entry(&file.id).unwrap().deleted_at.is_none());
    }
    let mixed = request(vec![manual.id.clone()]);
    assert_eq!(v.trash_duplicates("mixed".into(), mixed).await.unwrap(), 2);
    for file in [&copy, &manual] {
        assert!(v.get_file_entry(&file.id).unwrap().deleted_at.is_some());
    }
    let mut reviewed = DuplicateCleanup {
        revision: scan.revision,
        groups: vec![],
        manual_ids: vec![other.id.clone()],
    };
    assert!(v
        .trash_duplicates("old".into(), reviewed.clone())
        .await
        .is_err());
    assert!(v.get_file_entry(&other.id).unwrap().deleted_at.is_none());
    reviewed.revision = v.scan_duplicates("new".into()).await.unwrap().revision;
    assert_eq!(
        v.trash_duplicates("manual".into(), reviewed).await.unwrap(),
        1
    );
    assert!(v.get_file_entry(&other.id).unwrap().deleted_at.is_some());
    assert!(v.get_file_entry(&keep.id).unwrap().deleted_at.is_none());
}

#[tokio::test]
async fn zero_byte_items_and_unreadable_blobs_are_handled_safely() {
    let (_d, v) = fresh().await;
    let a = import(&v, "one", b"").await;
    let b = import(&v, "two", b"").await;
    let bad = import(&v, "three", b"").await;
    let path = v.blobs_dir().join(format!("{}.vblob", bad.blob_id));
    std::fs::write(path, b"invalid").unwrap();
    let scan = v.scan_duplicates("empty".into()).await.unwrap();
    assert_eq!(scan.unreadable_files, 1);
    assert_eq!(scan.groups[0].size, 0);
    assert_eq!(scan.groups[0].files.len(), 2);
    let path = v.blobs_dir().join(format!("{}.vblob", a.blob_id));
    std::fs::write(path, b"broken keeper").unwrap();
    let req = DuplicateCleanup {
        manual_ids: Vec::new(),
        revision: scan.revision,
        groups: vec![DuplicateSelection {
            keep_id: a.id,
            file_ids: vec![b.id.clone()],
        }],
    };
    assert!(v.trash_duplicates("verify".into(), req).await.is_err());
    assert!(v.get_file_entry(&b.id).unwrap().deleted_at.is_none());
    v.lock();
    assert!(v.scan_duplicates("locked".into()).await.is_err());
}

#[tokio::test]
async fn numbered_pages_cover_folders_and_files_without_gaps() {
    let (_d, v) = fresh().await;
    for i in 0..5 {
        v.create_folder(&format!("Folder{i}"), None).await.unwrap();
    }
    for i in (0..13).rev() {
        import(&v, &format!("note{i}.txt"), b"ok").await;
    }
    let page = |start| {
        v.list_contents_paged(&PagedListingQuery {
            page_start: Some(start),
            sort_field: ListSortField::Name,
            sort_dir: ListSortDir::Asc,
            limit: Some(4),
            ..Default::default()
        })
        .unwrap()
    };
    assert_eq!(page(0).files.len(), 0);
    assert_eq!(page(0).folders.unwrap().len(), 5);
    assert_eq!(page(4).files.len(), 3);
    assert_eq!(page(8).files[0].name, "note3.txt");
    assert_eq!(page(16).total_files, 13);
    assert!(!page(16).has_more);
    assert!(page(usize::MAX).files.is_empty());
    let all: Vec<_> = (0..5)
        .flat_map(|n| page(n * 4).files)
        .map(|f| f.name)
        .collect();
    assert_eq!(
        all,
        (0..13).map(|i| format!("note{i}.txt")).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn reverse_preview_uses_adjacent_items_and_does_not_cross_scope() {
    use vault_core::models::FileKind;
    let (_dir, v) = fresh().await;
    let sub = v.create_folder("sub", None).await.unwrap();
    v.create_text_file("c.txt", Some(sub.id), "hidden")
        .await
        .unwrap();
    for item in ["a.txt", "b.txt", "d.txt", "e.txt", "f.txt"] {
        v.create_text_file(item, None, "data").await.unwrap();
    }
    import(&v, "c.mp4", b"media").await;
    for dir in [ListSortDir::Asc, ListSortDir::Desc] {
        let query = PagedListingQuery {
            sort_field: ListSortField::Name,
            sort_dir: dir,
            limit: Some(1),
            ..Default::default()
        };
        let page = v
            .list_contents_paged(&PagedListingQuery {
                page_start: Some(6),
                ..query.clone()
            })
            .unwrap();
        assert_eq!(
            page.files[0].name,
            if dir == ListSortDir::Asc {
                "f.txt"
            } else {
                "a.txt"
            }
        );
        assert!(!page.has_more);
        let mut cursor = page.previous_cursor;
        let mut visited = Vec::new();
        for _ in 0..2 {
            assert!(cursor.is_some());
            let response = v
                .list_contents_paged(&PagedListingQuery {
                    cursor,
                    limit: Some(2),
                    preview_kind: Some(FileKind::Text),
                    include_meta: Some(false),
                    ..query.clone()
                })
                .unwrap();
            assert!(response.next_cursor.is_none());
            assert!(!response.revision_changed);
            visited.extend(response.files.into_iter().map(|f| f.name));
            cursor = response.previous_cursor;
        }
        assert!(cursor.is_none());
        let expected = if dir == ListSortDir::Asc {
            ["d.txt", "e.txt", "a.txt", "b.txt"]
        } else {
            ["d.txt", "b.txt", "f.txt", "e.txt"]
        };
        assert_eq!(visited, expected);
    }
}

#[tokio::test]
async fn duplicate_jobs_support_progress_cancellation_and_lock_without_mutations() {
    let (_dir, v) = fresh().await;
    let data = vec![12u8; 1024 * 1024 + 7];
    let first = import(&v, "first.bin", &data).await;
    let second = import(&v, "second.bin", &data).await;
    let scan = v.scan_duplicates("cancellable".into());
    tokio::pin!(scan);
    // Poll up to the first blocking worker, keeping the job registered.
    tokio::select! {
        biased;
        _ = &mut scan => panic!("scan must yield to the blocking reader"),
        _ = std::future::ready(()) => {}
    }
    let progress = v.duplicate_progress("cancellable").unwrap();
    assert_eq!(progress.total_files, 2);
    assert_eq!(progress.total_bytes, 2 * data.len() as u64);
    assert!(v.duplicate_progress("wrong-id").is_none());
    assert!(!v.cancel_duplicate_job("wrong-id"));
    assert!(matches!(
        v.scan_duplicates("concurrent".into()).await,
        Err(VaultError::Conflict(_))
    ));
    assert!(v.cancel_duplicate_job("cancellable"));
    assert!(matches!(scan.await, Err(VaultError::Cancelled(_))));
    assert!(v.duplicate_progress("cancellable").is_none());

    let report = v.scan_duplicates("rescan".into()).await.unwrap();
    let cleanup = v.trash_duplicates(
        "verify".into(),
        DuplicateCleanup {
            manual_ids: Vec::new(),
            revision: report.revision,
            groups: vec![DuplicateSelection {
                keep_id: first.id.clone(),
                file_ids: vec![second.id.clone()],
            }],
        },
    );
    tokio::pin!(cleanup);
    tokio::select! {
        biased;
        _ = &mut cleanup => panic!("verification must yield to the blocking reader"),
        _ = std::future::ready(()) => {}
    }
    v.lock();
    assert!(cleanup.await.is_err());
    assert!(v.duplicate_progress("verify").is_none());
    v.unlock("Temporary Test Vault 42").await.unwrap();
    assert!(v.get_file_entry(&first.id).unwrap().deleted_at.is_none());
    assert!(v.get_file_entry(&second.id).unwrap().deleted_at.is_none());
}

#[tokio::test]
async fn locate_respects_folder_slots_sort_scope_and_bidirectional_cursors() {
    let (_d, v) = fresh().await;
    let folder = v.create_folder("notes", None).await.unwrap();
    v.create_folder("other", None).await.unwrap();
    let hidden = v
        .create_text_file("file7.txt", Some(folder.id), "x")
        .await
        .unwrap();
    let mut files = Vec::new();
    for i in 0..10 {
        files.push(import(&v, &format!("file{i}.txt"), b"test").await);
    }
    let query = PagedListingQuery {
        page_start: Some(0),
        locate_file_id: Some(files[7].id.clone()),
        sort_field: ListSortField::Name,
        sort_dir: ListSortDir::Asc,
        limit: Some(3),
        ..Default::default()
    };
    let page = v.list_contents_paged(&query).unwrap();
    assert_eq!(page.located_index, Some(9));
    assert_eq!(page.files[0].id, files[7].id);
    assert_eq!(page.files.len(), 3);
    let desc = v
        .list_contents_paged(&PagedListingQuery {
            sort_dir: ListSortDir::Desc,
            ..query.clone()
        })
        .unwrap();
    assert_eq!(desc.located_index, Some(4));
    assert_eq!(desc.files[1].id, files[7].id);
    let missing = v
        .list_contents_paged(&PagedListingQuery {
            locate_file_id: Some(hidden.id),
            ..query.clone()
        })
        .unwrap();
    assert_eq!(missing.located_index, None);
    assert_eq!(missing.files.len(), 1);
    let window = v
        .list_contents_paged(&PagedListingQuery {
            page_start: None,
            ..query.clone()
        })
        .unwrap();
    assert_eq!(window.files[1].id, files[7].id);
    for (cursor, expected) in [(window.previous_cursor, 3), (window.next_cursor, 9)] {
        assert!(cursor.is_some());
        let next = v
            .list_contents_paged(&PagedListingQuery {
                page_start: None,
                cursor,
                ..query.clone()
            })
            .unwrap();
        assert_eq!(next.located_index, None);
        assert_eq!(next.files[0].id, files[expected].id);
    }
}

#[tokio::test]
async fn equal_sizes_keep_every_version_including_mixed_and_unreadable_groups() {
    let (_dir, v) = fresh().await;
    let mut ids = std::collections::HashSet::new();
    for i in 0..8u8 {
        let file = import(&v, &format!("version{i}.bin"), &[i; 12]).await;
        ids.insert(file.id);
    }
    let quick = v.scan_duplicates("eight".into()).await.unwrap();
    assert!(quick.groups.is_empty());
    assert!(quick.similar.is_none());
    assert_eq!(quick.checked_files, 8);
    assert_eq!(quick.same_size_groups.len(), 1);
    let g = &quick.same_size_groups[0];
    assert_eq!(g.versions.len(), 8);
    assert_eq!(g.size, 12);
    for f in g.versions.iter().flatten() {
        assert!(ids.remove(&f.id));
    }
    assert!(ids.is_empty());
    let clone = import(&v, "copy.bin", &[0; 12]).await;
    let missing = import(&v, "missing.bin", &[9; 12]).await;
    std::fs::remove_file(vault_core::blob::final_blob_path(
        &v.blobs_dir(),
        &missing.blob_id,
    ))
    .unwrap();
    let mixed = v.scan_duplicates("mixed".into()).await.unwrap();
    assert_eq!(mixed.groups.len(), 1);
    assert!(mixed.groups[0].files.iter().any(|f| f.id == clone.id));
    assert_eq!(mixed.same_size_groups[0].versions.len(), 8);
    assert_eq!(
        mixed.same_size_groups[0].versions.iter().flatten().count(),
        9
    );
    assert_eq!(mixed.same_size_groups[0].unreadable[0].id, missing.id);
    assert_eq!(mixed.unreadable_files, 1);
}

#[tokio::test]
async fn space_uses_only_indexed_blobs_counts_thumbnails_and_separates_trash() {
    use vault_core::blob::final_blob_path;
    let (_dir, v) = fresh().await;
    let folder = v.create_folder("archive", None).await.unwrap();
    let file = v
        .import_from_reader(
            Cursor::new(b"abc".to_vec()),
            "note.txt",
            Some(folder.id.clone()),
            None,
        )
        .await
        .unwrap();
    let file = v.save_thumbnail(&file.id, vec![1, 2, 3, 4]).await.unwrap();
    let deleted = import(&v, "removed.bin", b"trash").await;
    v.delete_file(&deleted.id).await.unwrap();
    let dir = v.blobs_dir();
    let len = |id: &str| std::fs::metadata(final_blob_path(&dir, id)).unwrap().len();
    std::fs::write(final_blob_path(&dir, "orphan"), b"orphan").unwrap();
    let report = v.space_usage().await.unwrap();
    assert_eq!(report.files.len(), 1);
    assert_eq!(report.files[0].size, 3);
    assert_eq!(report.folders.len(), 1);
    assert_eq!(report.files[0].folder_id.as_ref(), Some(&folder.id));
    assert_eq!(
        report.files[0].disk_size,
        len(&file.blob_id) + len(file.thumb_blob_id.as_ref().unwrap())
    );
    assert_eq!(report.trash_size, 5);
    assert_eq!(report.trash_disk_size, len(&deleted.blob_id));
    assert_eq!(report.missing_blobs, 0);
    let json = serde_json::to_string(&report).unwrap();
    assert!(!json.contains("removed.bin") && !json.contains(&file.blob_id));
    std::fs::remove_file(final_blob_path(&dir, &file.blob_id)).unwrap();
    assert_eq!(v.space_usage().await.unwrap().missing_blobs, 1);
    v.lock();
    assert!(matches!(v.space_usage().await, Err(VaultError::Locked)));
    assert!(matches!(
        v.scan_similar("locked".into()).await,
        Err(VaultError::Locked)
    ));
}

#[tokio::test]
async fn perceptual_images_and_text_are_separate_from_verified_copies() {
    let (_dir, v) = fresh().await;
    let mut colors = image::RgbImage::from_fn(192, 128, |x, y| {
        image::Rgb([x as u8, (y * 2) as u8, (x / 8 * 10) as u8])
    });
    let mut a = Cursor::new(Vec::new());
    colors.write_to(&mut a, image::ImageFormat::Png).unwrap();
    let img = import(&v, "first.png", a.get_ref()).await;
    import(&v, "exact.png", a.get_ref()).await;
    let mut b = Cursor::new(Vec::new());
    image::imageops::resize(&colors, 96, 64, image::imageops::FilterType::Triangle)
        .write_to(&mut b, image::ImageFormat::Jpeg)
        .unwrap();
    let jpeg = import(&v, "resized.jpeg", b.get_ref()).await;
    image::imageops::invert(&mut colors);
    let mut c = Cursor::new(Vec::new());
    colors.write_to(&mut c, image::ImageFormat::Png).unwrap();
    import(&v, "negative.png", c.get_ref()).await;
    import(&v, "bad.jpg", b"this file cannot be decoded as an image").await;
    let text =
        "一份用于检查相似文本的文档。The quick brown fox jumps over the lazy dog. Line two.\n";
    let note = import(&v, "note.txt", text.as_bytes()).await;
    let edited = text
        .to_uppercase()
        .replace("TWO", "TOO")
        .replace(' ', "\r\n ");
    let utf16: Vec<u8> = std::iter::once(0xfeff)
        .chain(edited.encode_utf16())
        .flat_map(u16::to_le_bytes)
        .collect();
    let utf = import(&v, "other.txt", &utf16).await;
    let removed = import(&v, "removed.txt", edited.as_bytes()).await;
    v.delete_file(&removed.id).await.unwrap();
    import(
        &v,
        "unrelated.md",
        b"unrelated content with different meaning",
    )
    .await;
    let report = v.scan_similar("deep".into()).await.unwrap();
    assert_eq!(report.groups.len(), 1);
    let wire = serde_json::to_string(&report).unwrap();
    assert!(
        !wire.contains(&img.blob_id)
            && !wire.contains("quick brown")
            && !wire.contains("removed.txt")
    );
    let similar = report.similar.unwrap();
    let pairs: Vec<_> = similar
        .pairs
        .iter()
        .map(|p| (&p.left.file.name, &p.right.file.name, p.score))
        .collect();
    assert_eq!(pairs.len(), 2, "{pairs:?}, skipped {:?}", similar.skipped);
    assert_eq!(similar.skipped.len(), 1);
    assert_eq!(similar.skipped[0].file.file.name, "bad.jpg");
    assert_eq!(
        similar.skipped[0].reason,
        vault_core::models::SampleFailure::Decode
    );
    assert!(pairs
        .iter()
        .any(|&(a, b, _)| a == &img.name && b == &jpeg.name));
    assert!(pairs
        .iter()
        .any(|&(a, b, _)| a == &note.name && b == &utf.name));
    assert!(pairs[0].2 >= pairs[1].2);
    for pair in similar.pairs {
        let req = DuplicateCleanup {
            manual_ids: Vec::new(),
            revision: report.revision,
            groups: vec![DuplicateSelection {
                keep_id: pair.left.file.id,
                file_ids: vec![pair.right.file.id.clone()],
            }],
        };
        assert!(v.trash_duplicates("reject".into(), req).await.is_err());
        assert!(v
            .get_file_entry(&pair.right.file.id)
            .unwrap()
            .deleted_at
            .is_none());
    }
}

#[cfg(feature = "ffmpeg-transcode")]
fn test_wav(rate: u32, tone: f32, volume: f32) -> Vec<u8> {
    let count = rate * 4;
    let mut out = b"RIFF".to_vec();
    out.extend((36 + count * 2).to_le_bytes());
    out.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    out.extend(rate.to_le_bytes());
    out.extend((rate * 2).to_le_bytes());
    out.extend(b"\x02\0\x10\0data");
    out.extend((count * 2).to_le_bytes());
    for i in 0..count {
        let t = i as f32 / rate as f32;
        let sample = (t * std::f32::consts::TAU * tone * (1. + t.floor() * 0.125)).sin();
        out.extend(((sample * volume) as i16).to_le_bytes());
    }
    out
}

#[cfg(feature = "ffmpeg-transcode")]
#[tokio::test]
async fn media_samples_distinguish_sound_and_video_from_tags_and_byte_size() {
    use vault_core::transcoder::generate_test_mp4_bytes;
    let (_dir, v) = fresh().await;
    import(&v, "song.wav", &test_wav(16000, 440., 18000.)).await;
    import(&v, "quieter.wav", &test_wav(22050, 440., 6000.)).await;
    import(&v, "different.wav", &test_wav(16000, 1550., 18000.)).await;
    import(&v, "silence.wav", &test_wav(16000, 0., 0.)).await;
    let original = generate_test_mp4_bytes(320, 180, 4).unwrap();
    let mut remuxed = original.clone();
    remuxed.extend(b"\0\0\0\x0cfreeTEST");
    import(&v, "clip.mp4", &original).await;
    import(&v, "remux.mp4", &remuxed).await;
    import(
        &v,
        "short.mp4",
        &generate_test_mp4_bytes(320, 180, 2).unwrap(),
    )
    .await;
    let scan = v.scan_similar("media".into()).await.unwrap();
    assert!(scan.groups.is_empty());
    let report = scan.similar.unwrap();
    let pairs: Vec<_> = report
        .pairs
        .iter()
        .map(|p| {
            (
                p.left.file.name.as_str(),
                p.right.file.name.as_str(),
                p.score,
            )
        })
        .collect();
    assert_eq!(
        pairs.len(),
        2,
        "{pairs:?}, analyzed {}, skipped {:?}",
        report.analyzed,
        report.skipped
    );
    assert_eq!(report.skipped.len(), 1);
    assert_eq!(report.skipped[0].file.file.name, "silence.wav");
    assert_eq!(
        report.skipped[0].reason,
        vault_core::models::SampleFailure::Empty
    );
    assert!(pairs
        .iter()
        .any(|&(a, b, _)| a == "song.wav" && b == "quieter.wav"));
    assert!(pairs
        .iter()
        .any(|&(a, b, _)| a == "clip.mp4" && b == "remux.mp4"));
}

#[tokio::test]
async fn deep_scan_handles_cancellation_lock_and_changes_in_membership() {
    let (_dir, v) = fresh().await;
    let body = "A private sample for cancellable deep review. ".repeat(2048);
    let f = import(&v, "notes.txt", body.as_bytes()).await;
    for operation in ["cancel", "change", "lock"] {
        let job = v.scan_similar(operation.into());
        tokio::pin!(job);
        tokio::select! {
            biased;
            _ = &mut job => panic!("sampling must yield to the blocking reader"),
            _ = std::future::ready(()) => {}
        }
        let progress = v.duplicate_progress(operation).unwrap();
        assert_eq!(progress.total_files, 1);
        assert_eq!((progress.total_bytes, progress.completed_bytes), (0, 0));
        assert!(matches!(
            v.scan_duplicates("fast".into()).await,
            Err(VaultError::Conflict(_))
        ));
        match operation {
            "change" => {
                v.rename_file(&f.id, "updated.txt").await.unwrap();
                assert!(matches!(job.await, Err(VaultError::Conflict(_))));
            }
            "lock" => {
                v.lock();
                assert!(job.await.is_err());
                v.unlock("Temporary Test Vault 42").await.unwrap();
            }
            _ => {
                assert!(v.cancel_duplicate_job(operation));
                assert!(matches!(job.await, Err(VaultError::Cancelled(_))));
            }
        }
        assert!(v.duplicate_progress(operation).is_none());
    }
    assert_eq!(v.read_text_file(&f.id).await.unwrap(), body);
}

#[tokio::test]
async fn deep_scan_uses_the_supported_copy_and_explains_omissions() {
    use vault_core::models::SampleFailure;
    let (_dir, v) = fresh().await;
    let data = b"Small variations to this example should be easy to find in a text document.";
    import(&v, "unknown.bin", data).await;
    let text = import(&v, "example.txt", data).await;
    import(&v, "similar.md", &data.to_ascii_uppercase()).await;
    import(&v, "empty.txt", b"  \n ").await;
    let lost = import(&v, "corrupt.txt", b"this blob is missing").await;
    std::fs::remove_file(vault_core::blob::final_blob_path(
        &v.blobs_dir(),
        &lost.blob_id,
    ))
    .unwrap();
    let report = v.scan_similar("mixed".into()).await.unwrap();
    assert_eq!(report.groups.len(), 1);
    assert_eq!(report.same_size_groups[0].versions.len(), 2);
    let similar = report.similar.unwrap();
    assert_eq!(similar.analyzed, 2);
    assert_eq!(similar.skipped.len(), 2);
    assert!(similar
        .skipped
        .iter()
        .any(|s| s.file.file.id == lost.id && s.reason == SampleFailure::Unreadable));
    assert!(similar
        .skipped
        .iter()
        .any(|s| s.file.file.name == "empty.txt" && s.reason == SampleFailure::Empty));
    assert_eq!(similar.pairs.len(), 1);
    assert_eq!(similar.pairs[0].left.file.id, text.id);
    assert_eq!(similar.pairs[0].score, 100);
    // Even an equal-size pair with a score of 100 must not be accepted for cleanup.
    let request = DuplicateCleanup {
        manual_ids: Vec::new(),
        revision: report.revision,
        groups: vec![DuplicateSelection {
            keep_id: text.id.clone(),
            file_ids: vec![similar.pairs[0].right.file.id.clone()],
        }],
    };
    assert!(v.trash_duplicates("review".into(), request).await.is_err());
    assert_eq!(v.read_text_file(&text.id).await.unwrap().as_bytes(), data);
}

#[tokio::test]
async fn similar_pair_output_is_bounded_and_does_not_replace_the_exact_groups() {
    let (_dir, v) = fresh().await;
    for i in 0..47 {
        // Distinct bytes but the same normalized text generates 1,081 pairs.
        let text = format!("Sample of recurring text.{}", " ".repeat(i));
        import(&v, &format!("{i}.txt"), text.as_bytes()).await;
    }
    import(&v, "copy.txt", b"Sample of recurring text.").await;
    let report = v.scan_similar("bounded".into()).await.unwrap();
    assert_eq!(report.groups.len(), 1);
    assert!(report.same_size_groups.is_empty());
    let similar = report.similar.unwrap();
    assert_eq!(similar.analyzed, 47);
    assert!(similar.limited);
    assert_eq!(similar.pairs.len(), 1000);
    assert!(similar
        .pairs
        .iter()
        .all(|p| p.left.file.id != p.right.file.id));
}

#[tokio::test]
async fn cached_matches_refresh_without_rescanning_and_stale_deletes_are_rejected() {
    let (_d, v) = fresh().await;
    let a = import(&v, "first.txt", b"12345").await;
    let b = import(&v, "second.txt", b"abcde").await;
    let _other = import(&v, "unrelated.bin", b"extra!").await;
    let scan = v.scan_similar("review".into()).await.unwrap();
    let request = DuplicateReviewRequest {
        revision: scan.revision,
        file_ids: vec![a.id.clone(), b.id.clone(), b.id.clone()],
    };
    assert!(v.duplicate_review(request.clone()).unwrap().files.is_none());
    let previous = &scan.same_size_groups[0].versions;
    let version = |id: &str| {
        previous
            .iter()
            .flatten()
            .find(|f| f.id == id)
            .unwrap()
            .content_version
            .clone()
    };
    let dest = v.create_folder("archive", None).await.unwrap();
    v.move_file(&a.id, Some(dest.id.clone())).await.unwrap();
    v.rename_file(&a.id, "renamed.txt").await.unwrap();
    v.update_text_file(&b.id, "vwxyz").await.unwrap();
    let update = v.duplicate_review(request.clone()).unwrap();
    let serialized = serde_json::to_string(&update).unwrap();
    assert!(!serialized.contains(&a.blob_id) && !serialized.contains(&b.blob_id));
    let current = update.files.unwrap();
    assert_eq!(current.len(), 2);
    let moved = &current.iter().find(|f| f.file.id == a.id).unwrap().file;
    assert_eq!(moved.content_version, version(&a.id));
    assert_eq!(moved.name, "renamed.txt");
    assert_eq!(moved.folder_id, Some(dest.id));
    let edited = &current.iter().find(|f| f.file.id == b.id).unwrap().file;
    assert_ne!(edited.content_version, version(&b.id));
    assert!(matches!(
        v.delete_file_if_current(&b.id, Some(scan.revision)).await,
        Err(VaultError::Conflict(_))
    ));
    assert!(v.get_file_entry(&b.id).is_ok());
    v.delete_file_if_current(&a.id, Some(update.revision))
        .await
        .unwrap();
    let remaining = v.duplicate_review(request.clone()).unwrap().files.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].file.id, b.id);
    assert!(matches!(
        v.delete_file_if_current(&b.id, Some(update.revision)).await,
        Err(VaultError::Conflict(_))
    ));
    v.lock();
    assert!(matches!(
        v.duplicate_review(request),
        Err(VaultError::Locked)
    ));
}
