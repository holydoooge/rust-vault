use std::io::Cursor;
use std::sync::Arc;
use std::time::Instant;
use tempfile::TempDir;
use vault_core::models::KdfParams;
use vault_core::server::LocalMediaServer;
use vault_core::vault::VaultManager;

fn fast_kdf() -> KdfParams {
    KdfParams {
        algorithm: "argon2id".to_string(),
        m_cost_kib: 8 * 1024,
        t_cost: 1,
        p_cost: 1,
    }
}

fn make_tiny_png(seed: u8) -> Vec<u8> {
    let img = image::RgbImage::from_fn(64, 48, |x, y| {
        image::Rgb([
            (x as u8).wrapping_mul(3).wrapping_add(seed),
            (y as u8).wrapping_mul(4),
            seed.wrapping_mul(7),
        ])
    });
    let mut out = Vec::new();
    img.write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
        .unwrap();
    out
}

#[tokio::test]
#[ignore] // Run explicitly with `cargo test -p vault-core --test stress_test --release -- --ignored --nocapture`
async fn stress_benchmark_many_small_files_and_thumbnails() {
    let vault_dir = TempDir::new().unwrap();
    let src_dir = TempDir::new().unwrap();
    let folder_root = src_dir.path().join("ManySmallFiles");
    std::fs::create_dir_all(&folder_root).unwrap();

    // Create 1000 small files across 10 subfolders:
    // - 700 tiny text/md/json files (200B - 2KB)
    // - 300 small PNG images (to test thumbnail generation + concurrent thumb loading!)
    let total_files = 1000usize;
    let image_count = 300usize;
    let png_samples: Vec<Vec<u8>> = (0..10).map(|s| make_tiny_png(s as u8)).collect();

    let t_prep = Instant::now();
    for sub in 0..10 {
        std::fs::create_dir_all(folder_root.join(format!("batch_{sub:02}"))).unwrap();
    }
    for i in 0..total_files {
        let sub = folder_root.join(format!("batch_{:02}", i % 10));
        if i < image_count {
            std::fs::write(sub.join(format!("img_{i:04}.png")), &png_samples[i % 10]).unwrap();
        } else if i % 3 == 0 {
            std::fs::write(
                sub.join(format!("note_{i:04}.md")),
                format!("# 笔记 {i}\n\n这是一些测试小文件内容，编号 {i}。\n- 项目 A\n- 项目 B\n"),
            )
            .unwrap();
        } else if i % 3 == 1 {
            std::fs::write(
                sub.join(format!("data_{i:04}.json")),
                format!(r#"{{"id":{i},"name":"item-{i}","tags":["small","bench"]}}"#),
            )
            .unwrap();
        } else {
            std::fs::write(
                sub.join(format!("tiny_{i:04}.txt")),
                format!("small text payload #{i}"),
            )
            .unwrap();
        }
    }
    println!(
        "[PREP] Created {total_files} small files ({image_count} PNGs) on NTFS in {:?}",
        t_prep.elapsed()
    );

    let vault = VaultManager::new(vault_dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("StressPass#2026").await.unwrap();

    // 1. Recursive folder import benchmark
    let t_import = Instant::now();
    let summary = vault
        .import_local_folder(folder_root, None, false, |_| {})
        .await
        .unwrap();
    let import_elapsed = t_import.elapsed();
    assert_eq!(summary.files_imported, total_files);
    println!(
        "[IMPORT] {total_files} files ({image_count} PNGs w/ thumbs) imported in {:?} ({:.1} files/sec)",
        import_elapsed,
        total_files as f64 / import_elapsed.as_secs_f64()
    );

    let index_disk_size = std::fs::metadata(vault_dir.path().join("index.enc"))
        .unwrap()
        .len();
    println!(
        "[DISK] index.enc size for {total_files} files = {:.1} KiB",
        index_disk_size as f64 / 1024.0
    );

    // 2. Lock + Unlock benchmark
    vault.lock();
    let t_unlock = Instant::now();
    vault.unlock("StressPass#2026").await.unwrap();
    println!(
        "[UNLOCK] Unlocked {total_files}-file vault in {:?}",
        t_unlock.elapsed()
    );

    // 3. List + Search benchmarks
    let t_list = Instant::now();
    let all_images = vault
        .list_contents(None, Some(vault_core::models::FileKind::Image), None)
        .unwrap();
    assert_eq!(all_images.files.len(), image_count);
    println!(
        "[LIST] Filtered {image_count} images out of {total_files} files in {:?}",
        t_list.elapsed()
    );

    let t_search = Instant::now();
    let search_res = vault.list_contents(None, None, Some("note_05")).unwrap();
    println!(
        "[SEARCH] Substring search matched {} files in {:?}",
        search_res.files.len(),
        t_search.elapsed()
    );

    // 4. Concurrent thumbnail decryption stress test (all 300 image thumbnails simultaneously over LocalMediaServer HTTP!)
    let local_srv = LocalMediaServer::start(Arc::clone(&vault)).await.unwrap();
    let port = local_srv.port;

    let t_thumbs = Instant::now();
    let mut handles = Vec::with_capacity(image_count);
    let sem = Arc::new(tokio::sync::Semaphore::new(32));
    for img_entry in &all_images.files {
        let ticket = vault.issue_stream_ticket(&img_entry.id).unwrap();
        let fid = img_entry.id.clone();
        let permit = Arc::clone(&sem);
        handles.push(tokio::spawn(async move {
            let _p = permit.acquire().await.unwrap();
            let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .unwrap();
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let req = format!(
                "GET /local/files/{fid}/thumb?ticket={ticket} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
            );
            tcp.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            tcp.read_to_end(&mut buf).await.unwrap();
            let head_str = String::from_utf8_lossy(&buf[..buf.len().min(64)]);
            assert!(
                head_str.starts_with("HTTP/1.1 200 OK"),
                "Unexpected response for {fid}: {head_str}"
            );
            // Check JPEG magic marker exists in body
            let sep = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            let body = &buf[sep + 4..];
            assert_eq!(&body[0..2], &[0xFF, 0xD8]);
            body.len()
        }));
    }
    let mut total_thumb_bytes = 0usize;
    for h in handles {
        total_thumb_bytes += h.await.unwrap();
    }
    let thumb_elapsed = t_thumbs.elapsed();
    println!(
        "[THUMBS] Served {image_count} encrypted JPEG thumbnails concurrently over HTTP in {:?} (avg {:.2} ms/thumb, total {:.1} KiB)",
        thumb_elapsed,
        thumb_elapsed.as_secs_f64() * 1000.0 / image_count as f64,
        total_thumb_bytes as f64 / 1024.0
    );

    // 5. Health check benchmark across all 1000 blobs
    let t_health = Instant::now();
    let report = vault.verify_and_salvage_vault().await.unwrap();
    assert_eq!(report.healthy_files, total_files);
    assert!(report.missing_or_corrupt_files.is_empty());
    println!(
        "[HEALTH] Verified headers of all {total_files} encrypted blobs in {:?}",
        t_health.elapsed()
    );

    // 6. Soft-delete entire 1000-file folder -> Restore -> Empty Trash
    let t_del = Instant::now();
    vault
        .delete_folder(&summary.root_folder.as_ref().unwrap().id)
        .await
        .unwrap();
    println!(
        "[SOFT-DELETE] Trashed {total_files}-file folder in {:?}",
        t_del.elapsed()
    );

    let t_trash = Instant::now();
    let trash = vault.list_trash().unwrap();
    assert_eq!(trash.total_trashed_files, total_files);
    println!(
        "[LIST-TRASH] Listed trash ({total_files} files) in {:?}",
        t_trash.elapsed()
    );

    let t_restore = Instant::now();
    vault
        .restore_folder(&summary.root_folder.as_ref().unwrap().id)
        .await
        .unwrap();
    println!(
        "[RESTORE] Restored {total_files}-file folder in {:?}",
        t_restore.elapsed()
    );

    vault
        .delete_folder(&summary.root_folder.as_ref().unwrap().id)
        .await
        .unwrap();
    let t_purge = Instant::now();
    let purged = vault.empty_trash().await.unwrap();
    assert_eq!(purged, total_files);
    println!(
        "[EMPTY-TRASH] Purged {total_files} files + {image_count} thumb blobs in {:?}",
        t_purge.elapsed()
    );
}

#[tokio::test]
#[ignore]
async fn stress_benchmark_3000_tiny_files_and_ticket_dedup() {
    let vault_dir = TempDir::new().unwrap();
    let src_dir = TempDir::new().unwrap();
    let folder_root = src_dir.path().join("3000TinyFiles");
    std::fs::create_dir_all(&folder_root).unwrap();

    let total_files = 3000usize;
    let image_count = 500usize;
    let png_samples: Vec<Vec<u8>> = (0..8).map(|s| make_tiny_png(s as u8)).collect();

    for sub in 0..20 {
        std::fs::create_dir_all(folder_root.join(format!("dir_{sub:02}"))).unwrap();
    }
    for i in 0..total_files {
        let sub = folder_root.join(format!("dir_{:02}", i % 20));
        if i < image_count {
            std::fs::write(sub.join(format!("pic_{i:04}.png")), &png_samples[i % 8]).unwrap();
        } else {
            std::fs::write(
                sub.join(format!("file_{i:04}.txt")),
                format!("tiny content #{i}"),
            )
            .unwrap();
        }
    }

    let vault = VaultManager::new(vault_dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("Stress3000#2026").await.unwrap();

    let t_import = Instant::now();
    let summary = vault
        .import_local_folder(folder_root, None, false, |_| {})
        .await
        .unwrap();
    let elapsed = t_import.elapsed();
    assert_eq!(summary.files_imported, total_files);
    println!(
        "[3000-IMPORT] {total_files} tiny files ({image_count} PNGs w/ thumbs) imported in {:?} ({:.1} files/sec)",
        elapsed,
        total_files as f64 / elapsed.as_secs_f64()
    );

    let index_kb = std::fs::metadata(vault_dir.path().join("index.enc"))
        .unwrap()
        .len() as f64
        / 1024.0;
    println!("[3000-DISK] index.enc size = {:.1} KiB", index_kb);

    let imgs = vault
        .list_contents(None, Some(vault_core::models::FileKind::Image), None)
        .unwrap();
    assert_eq!(imgs.files.len(), image_count);

    // Verify ticket reuse works for same file_id (no duplicate ticket leaks when re-scrolling!)
    let t1 = vault.issue_stream_ticket(&imgs.files[0].id).unwrap();
    let t2 = vault.issue_stream_ticket(&imgs.files[0].id).unwrap();
    assert_eq!(t1, t2);

    // Serve all 500 image thumbnails concurrently over LocalMediaServer
    let local_srv = LocalMediaServer::start(Arc::clone(&vault)).await.unwrap();
    let port = local_srv.port;
    let t_thumbs = Instant::now();
    let sem = Arc::new(tokio::sync::Semaphore::new(32));
    let mut handles = Vec::with_capacity(image_count);
    for entry in &imgs.files {
        let ticket = vault.issue_stream_ticket(&entry.id).unwrap();
        let fid = entry.id.clone();
        let permit = Arc::clone(&sem);
        handles.push(tokio::spawn(async move {
            let _p = permit.acquire().await.unwrap();
            let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .unwrap();
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let req = format!(
                "GET /local/files/{fid}/thumb?ticket={ticket} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
            );
            tcp.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            tcp.read_to_end(&mut buf).await.unwrap();
            assert!(String::from_utf8_lossy(&buf[..buf.len().min(32)]).starts_with("HTTP/1.1 200 OK"));
            let sep = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            assert_eq!(&buf[sep + 4..sep + 6], &[0xFF, 0xD8]);
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    let thumb_elapsed = t_thumbs.elapsed();
    println!(
        "[3000-THUMBS] Served {image_count} encrypted thumbnails concurrently in {:?} (avg {:.2} ms/thumb)",
        thumb_elapsed,
        thumb_elapsed.as_secs_f64() * 1000.0 / image_count as f64
    );

    let t_search = Instant::now();
    let found = vault.list_contents(None, None, Some("file_29")).unwrap();
    println!(
        "[3000-SEARCH] Matched {} files out of {total_files} in {:?}",
        found.files.len(),
        t_search.elapsed()
    );
}
