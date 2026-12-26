use std::sync::Arc;
use vault_core::models::{
    FileKind, FolderEntry, KdfParams, ListSortDir, ListSortField, PagedListingQuery, SearchFilters,
    SearchScope, TagMatch, TagUpdate,
};
use vault_core::vault::VaultManager;

const PASSWORD: &str = "Temporary search test vault";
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

fn query(folder_id: Option<&str>, scope: SearchScope, text: &str) -> PagedListingQuery {
    PagedListingQuery {
        folder_id: folder_id.map(str::to_string),
        search: Some(text.to_owned()),
        filters: SearchFilters {
            scope,
            ..Default::default()
        },
        include_tags: true,
        sort_field: ListSortField::Name,
        sort_dir: ListSortDir::Asc,
        ..Default::default()
    }
}

#[tokio::test]
async fn search_applies_the_same_scope_to_files_folders_and_numbered_pages() {
    let (_dir, v) = fresh().await;
    let parent = v.create_folder("A", None).await.unwrap();
    let child = v
        .create_folder("目标-Child", Some(parent.id.clone()))
        .await
        .unwrap();
    let grand = v
        .create_folder("目标-Grand", Some(child.id.clone()))
        .await
        .unwrap();
    let other = v.create_folder("目标-Other", None).await.unwrap();
    for fid in [&parent.id, &child.id, &grand.id, &other.id] {
        v.create_text_file("目标-note.txt", Some(fid.clone()), "test")
            .await
            .unwrap();
    }
    v.create_text_file("目标-root.txt", None, "root")
        .await
        .unwrap();
    let direct = query(Some(&parent.id), SearchScope::Current, " 目标 ");
    let subtree = query(Some(&parent.id), SearchScope::Subtree, "目标");
    let global = query(Some(&parent.id), SearchScope::All, "目标");
    for (q, dirs, files) in [
        (&direct, 1, 1),
        (&subtree, 2, 3),
        (&global, 3, 5),
        (&query(None, SearchScope::Current, "目标"), 1, 1),
        (&query(None, SearchScope::All, "chILD"), 1, 0),
    ] {
        let page = v.list_contents_paged(q).unwrap();
        assert_eq!(page.folders.unwrap().len(), dirs);
        assert_eq!(page.folder_summaries.unwrap().len(), dirs);
        assert_eq!(page.total_files, files);
        let full = v
            .list_filtered(
                q.folder_id.as_deref(),
                q.kind,
                q.search.as_deref(),
                &q.filters,
            )
            .unwrap();
        assert_eq!((full.folders.len(), full.files.len()), (dirs, files));
    }
    let hit = v.list_contents(None, None, Some("child")).unwrap();
    assert_eq!(hit.folders[0].id, child.id);
    assert_eq!(hit.folder_summaries[&child.id].file_count, 2);
    let category = v
        .list_contents_paged(&PagedListingQuery {
            kind: Some(FileKind::Text),
            ..global.clone()
        })
        .unwrap();
    assert!(category.folders.unwrap().is_empty());
    assert_eq!(category.total_files, 5);
    let mut combined = Vec::new();
    for (start, expected) in [(0, 0), (2, 2), (4, 1)] {
        let p = v
            .list_contents_paged(&PagedListingQuery {
                page_start: Some(start),
                limit: Some(2),
                ..subtree.clone()
            })
            .unwrap();
        assert_eq!(p.files.len(), expected);
        assert_eq!(p.total_files, 3);
        combined.extend(p.files.into_iter().map(|f| f.id));
    }
    combined.sort();
    combined.dedup();
    assert_eq!(combined.len(), 3);
    v.delete_folder(&child.id).await.unwrap();
    let after = v.list_contents_paged(&subtree).unwrap();
    assert!(after.folders.unwrap().is_empty());
    assert_eq!(after.total_files, 1);
    assert_eq!(after.files[0].folder_id.as_ref(), Some(&parent.id));
}

#[tokio::test]
async fn tags_are_encrypted_persistent_exact_and_independent_of_parent_labels() {
    let (dir, v) = fresh().await;
    let folder = v.create_folder("Album", None).await.unwrap();
    let a = v
        .create_text_file("A.txt", Some(folder.id.clone()), "A")
        .await
        .unwrap();
    let b = v.create_text_file("B.txt", None, "B").await.unwrap();
    let c = v.create_text_file("C.txt", None, "C").await.unwrap();
    let edit = TagUpdate {
        file_ids: vec![a.id.clone(), c.id.clone()],
        folder_ids: vec![folder.id.clone()],
        add: vec![" Travel ".into(), "TRAVEL".into()],
        ..Default::default()
    };
    assert_eq!(v.update_tags(&edit).await.unwrap(), 3);
    let before = v.list_contents_paged(&Default::default()).unwrap().revision;
    assert_eq!(v.update_tags(&edit).await.unwrap(), 0);
    assert_eq!(
        v.list_contents_paged(&Default::default()).unwrap().revision,
        before
    );
    v.update_tags(&TagUpdate {
        file_ids: vec![b.id.clone(), c.id.clone()],
        add: vec!["家人".into()],
        ..Default::default()
    })
    .await
    .unwrap();
    let mut q = query(None, SearchScope::All, "");
    q.filters.tags = vec!["TRAVEL".into(), "家人".into()];
    let page = v.list_contents_paged(&q).unwrap();
    assert_eq!(page.total_files, 3);
    assert_eq!(page.folders.unwrap()[0].tags, vec!["Travel"]);
    assert_eq!(page.files[0].tags, vec!["Travel"]);
    assert_eq!(page.files[2].tags, vec!["Travel", "家人"]);
    assert_eq!(
        page.tag_catalog
            .unwrap()
            .iter()
            .find(|t| t.name == "Travel")
            .unwrap()
            .count,
        3
    );
    q.filters.tag_match = TagMatch::All;
    let all = v.list_contents_paged(&q).unwrap();
    assert!(all.folders.unwrap().is_empty());
    assert_eq!(all.total_files, 1);
    assert_eq!(all.files[0].id, c.id);
    q.search = Some("A.txt".into());
    assert_eq!(v.list_contents_paged(&q).unwrap().total_files, 0);
    q.filters.tags = vec!["tra".into()];
    assert_eq!(v.list_contents_paged(&q).unwrap().total_files, 0);
    let fuzzy = v
        .list_contents_paged(&query(None, SearchScope::All, "rAv"))
        .unwrap();
    assert_eq!(fuzzy.total_files, 2);
    assert_eq!(fuzzy.folders.unwrap().len(), 1);
    v.update_tags(&TagUpdate {
        file_ids: vec![a.id.clone()],
        remove: vec!["travel".into()],
        ..Default::default()
    })
    .await
    .unwrap();
    assert!(v.get_file_entry(&a.id).unwrap().tags.is_empty());
    v.rename_folder(&folder.id, "New Album").await.unwrap();
    v.delete_folder(&folder.id).await.unwrap();
    assert!(v
        .list_contents(None, None, Some("Travel"))
        .unwrap()
        .folders
        .is_empty());
    v.restore_folder(&folder.id).await.unwrap();
    v.lock();
    assert!(v.update_tags(&edit).await.is_err());
    let data = std::fs::read(dir.path().join("index.enc")).unwrap();
    assert!(!data.windows(6).any(|part| part == b"Travel"));
    v.unlock(PASSWORD).await.unwrap();
    assert_eq!(
        v.list_contents(None, None, Some("Travel")).unwrap().folders[0].name,
        "New Album"
    );
    assert_eq!(
        v.get_file_entry(&c.id).unwrap().tags,
        vec!["Travel", "家人"]
    );
    assert_eq!(v.read_text_file(&a.id).await.unwrap(), "A");
    assert_eq!(v.get_file_entry(&a.id).unwrap().updated_at, a.updated_at);
    let raw = serde_json::to_value(v.list_contents_paged(&Default::default()).unwrap()).unwrap();
    assert!(raw.get("tag_catalog").is_none());
    assert!(raw["files"][0].get("tags").is_none());
    let mut legacy = serde_json::to_value(folder).unwrap();
    legacy.as_object_mut().unwrap().remove("tags");
    assert!(serde_json::from_value::<FolderEntry>(legacy)
        .unwrap()
        .tags
        .is_empty());
}

#[tokio::test]
async fn invalid_or_stale_targets_never_partially_change_the_batch() {
    let (_d, v) = fresh().await;
    let a = v.create_text_file("A.txt", None, "A").await.unwrap();
    let folder = v.create_folder("Deleted", None).await.unwrap();
    v.delete_folder(&folder.id).await.unwrap();
    let edit = TagUpdate {
        file_ids: vec![a.id.clone()],
        add: vec!["one".into()],
        ..Default::default()
    };
    let rev = v.list_contents_paged(&Default::default()).unwrap().revision;
    for bad in [
        TagUpdate {
            folder_ids: vec![folder.id],
            ..edit.clone()
        },
        TagUpdate {
            folder_ids: vec!["missing".into()],
            ..edit.clone()
        },
        TagUpdate {
            remove: vec!["ONE".into()],
            ..edit.clone()
        },
        TagUpdate {
            add: vec![" ".into()],
            ..edit.clone()
        },
        TagUpdate {
            add: vec!["a\nb".into()],
            ..edit.clone()
        },
        TagUpdate {
            add: vec!["x".repeat(65)],
            ..edit.clone()
        },
        TagUpdate {
            add: (0..65).map(|i| i.to_string()).collect(),
            ..edit.clone()
        },
    ] {
        assert!(v.update_tags(&bad).await.is_err());
    }
    assert_eq!(
        v.list_contents_paged(&Default::default()).unwrap().revision,
        rev
    );
    assert!(v.get_file_entry(&a.id).unwrap().tags.is_empty());
    let second = TagUpdate {
        add: vec!["two".into()],
        ..edit.clone()
    };
    let (r1, r2) = tokio::join!(v.update_tags(&edit), v.update_tags(&second));
    assert_eq!((r1.unwrap(), r2.unwrap()), (1, 1));
    assert_eq!(v.get_file_entry(&a.id).unwrap().tags.len(), 2);
}

#[tokio::test]
async fn cursors_and_media_continuations_obey_tag_and_subtree_filters() {
    let (_d, v) = fresh().await;
    let dir = v.create_folder("Trips", None).await.unwrap();
    let sub = v
        .create_folder("Holiday", Some(dir.id.clone()))
        .await
        .unwrap();
    let mut ids = Vec::new();
    for (name, folder) in [
        ("A", Some(dir.id.clone())),
        ("B", None),
        ("C", Some(sub.id.clone())),
        ("D", Some(dir.id.clone())),
    ] {
        ids.push(
            v.create_text_file(&format!("{name}.txt"), folder, "test")
                .await
                .unwrap()
                .id,
        );
    }
    v.update_tags(&TagUpdate {
        file_ids: ids[..3].to_vec(),
        add: vec!["X".into()],
        ..Default::default()
    })
    .await
    .unwrap();
    let mut q = query(Some(&dir.id), SearchScope::Subtree, "");
    q.filters.tags = vec!["x".into()];
    q.limit = Some(1);
    let first = v.list_contents_paged(&q).unwrap();
    assert_eq!(first.total_files, 2);
    assert_eq!(first.files[0].id, ids[0]);
    q.cursor = Some(first.next_cursor.unwrap());
    q.include_meta = Some(false);
    q.preview_kind = Some(FileKind::Text);
    let next = v.list_contents_paged(&q).unwrap();
    assert_eq!(next.files[0].id, ids[2]);
    assert!(!next.revision_changed);
    assert!(next.tag_catalog.is_none());
    let mut other = q.clone();
    other.filters.scope = SearchScope::All;
    let changed = v.list_contents_paged(&other).unwrap();
    assert!(changed.revision_changed);
    assert_eq!(changed.total_files, 3);
    assert_eq!(changed.files[0].id, ids[0]);
    other = q.clone();
    other.filters.tags = vec!["y".into()];
    assert!(v.list_contents_paged(&other).unwrap().revision_changed);
    other = q.clone();
    other.filters.tag_match = TagMatch::All;
    assert!(v.list_contents_paged(&other).unwrap().revision_changed);
    v.update_tags(&TagUpdate {
        file_ids: vec![ids[2].clone()],
        remove: vec!["X".into()],
        ..Default::default()
    })
    .await
    .unwrap();
    let restarted = v.list_contents_paged(&q).unwrap();
    assert!(restarted.revision_changed);
    assert_eq!(restarted.total_files, 1);
    assert_eq!(restarted.tag_catalog.unwrap()[0].count, 2);
}

#[cfg(feature = "http-server")]
#[tokio::test]
async fn webui_search_is_authenticated_and_read_only_sessions_cannot_tag() {
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use serde_json::json;
    use tower::ServiceExt;
    use vault_core::server::build_lan_router;
    let (_d, v) = fresh().await;
    let folder = v.create_folder("Island", None).await.unwrap();
    let f = v
        .create_text_file("note.txt", Some(folder.id.clone()), "test")
        .await
        .unwrap();
    let app = build_lan_router(v.clone());
    let token = v.create_lan_session("127.0.0.1".into());
    let change = json!({"folder_ids":[folder.id],"file_ids":[f.id],"add":["Island trip"]});
    let request = |uri: &str, value: &serde_json::Value, auth: bool| {
        let mut req = Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json");
        if auth {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        app.clone()
            .oneshot(req.body(Body::from(value.to_string())).unwrap())
    };
    let q =
        json!({"filters":{"scope":"all","tags":["Island trip"]},"include_tags":true,"limit":100});
    for (path, value) in [
        ("/api/batch/tags", &change),
        ("/api/list/paged", &q),
        ("/api/list", &q),
    ] {
        assert_eq!(
            request(path, value, false).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
    v.update_config(vault_core::models::VaultConfig {
        lan_read_only: false,
        ..v.config()
    })
    .unwrap();
    let saved = request("/api/batch/tags", &change, true).await.unwrap();
    assert_eq!(saved.status(), StatusCode::OK);
    v.update_config(vault_core::models::VaultConfig {
        lan_read_only: true,
        ..v.config()
    })
    .unwrap();
    assert_eq!(
        request("/api/batch/tags", &change, true)
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    for path in ["/api/list/paged", "/api/list"] {
        let resp = request(path, &q, true).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let listing: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(listing["files"][0]["tags"], json!(["Island trip"]));
        assert_eq!(listing["folders"][0]["id"], folder.id);
        assert_eq!(listing["tag_catalog"][0]["count"], 2);
    }
}
