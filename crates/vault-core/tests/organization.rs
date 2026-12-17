use std::io::Cursor;
use std::sync::Arc;
use vault_core::error::VaultError;
use vault_core::models::{
    DuplicateCleanup, DuplicateSelection, EntryKind, FileEntry, KdfParams, ListSortDir,
    ListSortField, PagedListingQuery, RenameChange, RenameProblem,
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
