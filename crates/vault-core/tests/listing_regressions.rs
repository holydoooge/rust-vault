use vault_core::listing::natural_cmp;
use vault_core::models::{ListSortDir, ListSortField, PagedListingQuery};
use vault_core::vault::VaultManager;

fn page() -> PagedListingQuery {
    PagedListingQuery {
        limit: Some(1),
        sort_field: ListSortField::Name,
        sort_dir: ListSortDir::Asc,
        ..Default::default()
    }
}
async fn vault() -> (tempfile::TempDir, std::sync::Arc<VaultManager>) {
    let dir = tempfile::tempdir().unwrap();
    let v = VaultManager::new(dir.path().to_path_buf()).unwrap();
    v.init_vault("LocalSample123!").await.unwrap();
    (dir, v)
}

#[tokio::test]
async fn thumbnail_only_should_not_restart_the_list() {
    let (_dir, v) = vault().await;
    let a = v
        .import_from_reader(std::io::Cursor::new(vec![0u8; 64]), "a.mp4", None, None)
        .await
        .unwrap();
    assert_eq!(a.kind, vault_core::models::FileKind::Video);
    v.create_text_file("b.txt", None, "b").await.unwrap();
    let first = v.list_contents_paged(&page()).unwrap();
    let cursor = first.next_cursor.clone();
    assert!(cursor.is_some());
    let before = v
        .list_contents_paged(&PagedListingQuery {
            cursor: cursor.clone(),
            include_meta: Some(false),
            ..page()
        })
        .unwrap();
    assert_eq!(before.files[0].name, "b.txt");
    v.save_thumbnail(&a.id, vec![0xff, 0xd8, 0xff, 0xd9])
        .await
        .unwrap();
    let after = v
        .list_contents_paged(&PagedListingQuery {
            cursor,
            include_meta: Some(false),
            ..page()
        })
        .unwrap();
    assert_eq!(after.files[0].name, "b.txt");
    assert!(!after.revision_changed);
    assert!(after.revision > first.revision);
    v.create_text_file("aa.txt", None, "aa").await.unwrap();
    v.save_thumbnail(&a.id, vec![0xff, 0xd8, 0xff, 0xd9])
        .await
        .unwrap();
    let reset = v
        .list_contents_paged(&PagedListingQuery {
            cursor: first.next_cursor,
            ..page()
        })
        .unwrap();
    assert!(reset.revision_changed);
}

#[tokio::test]
async fn stale_page_needs_new_folder_metadata() {
    let (_dir, v) = vault().await;
    v.create_text_file("a.txt", None, "a").await.unwrap();
    v.create_text_file("b.txt", None, "b").await.unwrap();
    let folder = v.create_folder("old", None).await.unwrap();
    let first = v.list_contents_paged(&page()).unwrap();
    v.rename_folder(&folder.id, "new").await.unwrap();
    let after = v
        .list_contents_paged(&PagedListingQuery {
            cursor: first.next_cursor,
            include_meta: Some(false),
            ..page()
        })
        .unwrap();
    assert_eq!(after.folders.as_ref().unwrap()[0].name, "new");
    assert!(after.revision_changed);
    assert!(
        after.folders.is_some() && after.all_folders.is_some() && after.stats.is_some(),
        "restart without metadata requires client refetch"
    );
}

#[tokio::test]
async fn changed_filter_should_not_skip_matches() {
    let (_dir, v) = vault().await;
    v.create_text_file("a.txt", None, "a").await.unwrap();
    v.create_text_file("b.txt", None, "b").await.unwrap();
    let first = v.list_contents_paged(&page()).unwrap();
    let res = v
        .list_contents_paged(&PagedListingQuery {
            cursor: first.next_cursor,
            search: Some("a.txt".to_string()),
            ..page()
        })
        .unwrap();
    assert!(res.revision_changed);
    assert_eq!(res.files.len(), 1);
    assert_eq!(res.files[0].name, "a.txt");
}

#[tokio::test]
async fn partial_batch_actual_counts() {
    let (_dir, v) = vault().await;
    let a = v.create_text_file("a.txt", None, "a").await.unwrap();
    let b = v.create_text_file("b.txt", None, "b").await.unwrap();
    let ids = [a.id.clone(), b.id.clone()];
    v.delete_file(&a.id).await.unwrap();
    let del = v.batch_delete_items(&ids, &[]).await.unwrap();
    v.restore_file(&a.id).await.unwrap();
    let restore = v.batch_restore_items(&ids, &[]).await.unwrap();
    v.delete_file(&b.id).await.unwrap();
    let purge = v.batch_purge_items(&ids, &[]).await.unwrap();
    assert_eq!([del, restore, purge], [1, 1, 1]);
}

#[test]
fn rust_name_order() {
    let mut names = vec!["中", "阿", "file1", "file01"];
    names.sort_by(|a, b| natural_cmp(a, b));
    assert_eq!(names, vec!["file1", "file01", "中", "阿"]);
}

#[tokio::test]
async fn preview_cursor_only_includes_matching_siblings_in_the_current_folder() {
    use vault_core::models::FileKind;
    let (_dir, v) = vault().await;
    let sub = v.create_folder("sub", None).await.unwrap();
    v.create_text_file("a.txt", None, "one").await.unwrap();
    v.import_from_reader(std::io::Cursor::new(vec![0u8; 64]), "b.mp4", None, None)
        .await
        .unwrap();
    v.create_text_file("c.txt", Some(sub.id), "nested")
        .await
        .unwrap();
    v.create_text_file("d.txt", None, "two").await.unwrap();
    v.create_text_file("e.txt", None, "three").await.unwrap();
    let first = v.list_contents_paged(&page()).unwrap();
    let preview = v
        .list_contents_paged(&PagedListingQuery {
            preview_kind: Some(FileKind::Text),
            cursor: first.next_cursor.clone(),
            ..page()
        })
        .unwrap();
    assert!(!preview.revision_changed);
    assert_eq!(preview.total_files, 3);
    assert_eq!(preview.files[0].name, "d.txt");
    let second = v
        .list_contents_paged(&PagedListingQuery {
            cursor: first.next_cursor,
            ..page()
        })
        .unwrap();
    assert_eq!(second.files[0].name, "b.mp4");
    let reset = v
        .list_contents_paged(&PagedListingQuery {
            cursor: preview.next_cursor,
            ..page()
        })
        .unwrap();
    assert!(reset.revision_changed);
}
