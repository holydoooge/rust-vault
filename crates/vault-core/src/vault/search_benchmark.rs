//! Opt-in end-to-end metadata timings. No user vault or large payloads are read.
//! cargo test -p vault-core --release --lib search_and_tag_timings -- --ignored --nocapture
use super::*;
use crate::models::{ListSortDir, ListSortField, SearchScope};

fn median(samples: &mut [u128]) -> u128 {
    samples.sort_unstable();
    samples[samples.len() / 2]
}

#[tokio::test]
#[ignore = "synthetic metadata benchmark with real index and backup writes"]
async fn search_and_tag_timings() {
    let tmp = tempfile::tempdir().unwrap();
    let vault = VaultManager::new(tmp.path().to_owned()).unwrap();
    vault.init_vault("Temporary benchmark vault").await.unwrap();
    let seed = vault.create_text_file("seed.txt", None, "x").await.unwrap();
    let dir = vault.create_folder("samples", None).await.unwrap();
    for n in [1000usize, 10_000, 50_000] {
        // Each group has one parent and nine children, with 50 files per directory.
        // Sizes are metadata only. Every row reuses the same tiny test blob.
        let dirs: Vec<_> = (0..n / 50).map(|_| Uuid::new_v4().to_string()).collect();
        let mut index = VaultIndex::default();
        for (i, id) in dirs.iter().enumerate() {
            let mut entry = dir.clone();
            entry.id = id.clone();
            entry.parent_id = (i % 10 != 0).then(|| dirs[i / 10 * 10].clone());
            entry.name = format!("Album-{i:04}");
            index.folders.push(entry);
        }
        for i in 0..n {
            let mut file = seed.clone();
            file.id = Uuid::new_v4().to_string();
            file.folder_id = Some(dirs[i / 50].clone());
            file.name = if i % 10 == 0 {
                format!("旅拍-{i:06}.jpg")
            } else {
                format!("Photo-{i:06}.jpg")
            };
            file.size = 10 * 1024 * 1024;
            file.kind = FileKind::Image;
            file.mime_type = "image/jpeg".into();
            if i % 5 == 0 {
                file.tags.push("收藏".into());
            }
            if i % 3 == 0 {
                file.tags.push("2026".into());
            }
            index.files.push(file);
        }
        let ids: Vec<_> = index.files.iter().take(100).map(|f| f.id.clone()).collect();
        {
            let mut st = vault.write_state().unwrap();
            let VaultState::Unlocked { unlocked, .. } = &mut *st else {
                unreachable!()
            };
            index.revision = unlocked.index.revision;
            vault.commit_index_change(unlocked, index).unwrap();
        }
        let base = PagedListingQuery {
            include_tags: true,
            include_meta: Some(true),
            sort_field: ListSortField::Name,
            sort_dir: ListSortDir::Asc,
            page_start: Some(0),
            limit: Some(100),
            search: Some("旅拍".into()),
            ..Default::default()
        };
        let nested = PagedListingQuery {
            folder_id: Some(dirs[0].clone()),
            filters: SearchFilters {
                scope: SearchScope::Subtree,
                ..Default::default()
            },
            ..base.clone()
        };
        let tags = PagedListingQuery {
            search: None,
            filters: SearchFilters {
                tags: vec!["收藏".into()],
                ..Default::default()
            },
            ..base.clone()
        };
        for (name, query, count) in [
            ("keyword", &base, n / 10),
            ("subtree", &nested, 50),
            ("tag", &tags, n / 5),
        ] {
            let mut warm = Vec::new();
            let mut bytes = 0;
            for attempt in 0..16 {
                let now = Instant::now();
                let result = vault.list_contents_paged(query).unwrap();
                let body = serde_json::to_vec(&result).unwrap();
                let elapsed = now.elapsed().as_micros();
                assert_eq!(result.total_files, count);
                bytes = body.len();
                if attempt > 0 {
                    warm.push(elapsed);
                }
            }
            println!(
                "SEARCH files={n} mode={name} median_us={} json_bytes={bytes}",
                median(&mut warm)
            );
        }
        for items in [1, 100] {
            let mut save = Vec::new();
            let mut reload = Vec::new();
            for i in 0..6 {
                let mut change = TagUpdate {
                    file_ids: ids[..items].to_vec(),
                    ..Default::default()
                };
                if i % 2 == 0 {
                    change.add.push("已整理".into());
                } else {
                    change.remove.push("已整理".into());
                }
                let now = Instant::now();
                let affected = vault.update_tags(&change).await.unwrap();
                let save_us = now.elapsed().as_micros();
                assert_eq!(affected, items);
                let now = Instant::now();
                let result = vault.list_contents_paged(&base).unwrap();
                let bytes = serde_json::to_vec(&result).unwrap();
                let reload_us = now.elapsed().as_micros();
                assert!(!bytes.is_empty());
                if i > 0 {
                    save.push(save_us);
                    reload.push(reload_us);
                }
            }
            println!(
                "TAGS files={n} change={items} save_us={} refresh_us={} index_bytes={}",
                median(&mut save),
                median(&mut reload),
                std::fs::metadata(tmp.path().join("index.enc"))
                    .unwrap()
                    .len()
            );
        }
    }
}
