pub mod blob;
pub mod crypto;
pub mod error;
pub mod import_rules;
pub mod listing;
pub mod media_engine;
pub mod media_info;
pub mod models;
pub mod moves;
mod names;
#[cfg(feature = "http-server")]
pub mod server;
mod tags;
pub mod text_codec;
#[cfg(feature = "http-server")]
pub mod tls;
#[cfg(feature = "ffmpeg-transcode")]
pub mod transcoder;
pub mod trash;
pub mod vault;

#[cfg(test)]
mod tests {
    use crate::blob::{
        decrypt_all_to_vec, encrypt_stream_to_blob, open_blob_header, BlobRangeReader,
        DEFAULT_CHUNK_SIZE,
    };
    use crate::models::KdfParams;
    #[cfg(feature = "http-server")]
    use crate::models::VaultConfig;
    #[cfg(feature = "http-server")]
    use crate::server::{build_lan_router, parse_range_header, ByteRange, LanServerController};
    use crate::vault::VaultManager;
    #[cfg(feature = "http-server")]
    use axum::body::Body;
    #[cfg(feature = "http-server")]
    use axum::extract::ConnectInfo;
    #[cfg(feature = "http-server")]
    use axum::http::{Request, StatusCode};
    use std::io::Cursor;
    #[cfg(feature = "http-server")]
    use std::net::SocketAddr;
    use tempfile::TempDir;
    #[cfg(feature = "http-server")]
    use tower::ServiceExt;

    fn fast_kdf() -> KdfParams {
        KdfParams {
            algorithm: "argon2id".to_string(),
            m_cost_kib: 8 * 1024,
            t_cost: 1,
            p_cost: 1,
        }
    }

    #[test]
    fn test_chunked_blob_encrypt_seek_and_tamper_detection() {
        let dir = TempDir::new().unwrap();
        let key = [42u8; 32];

        // Multi-chunk payload (~700 KiB -> 3 chunks with 256 KiB chunk size)
        let mut payload = vec![0u8; (DEFAULT_CHUNK_SIZE as usize) * 2 + 123_456];
        for (i, b) in payload.iter_mut().enumerate() {
            *b = ((i * 31 + 7) % 251) as u8;
        }

        let info = encrypt_stream_to_blob(Cursor::new(payload.clone()), &key, dir.path()).unwrap();
        assert_eq!(info.plaintext_len, payload.len() as u64);

        let blob_path = dir.path().join(format!("{}.vblob", info.blob_id));
        // Confirm plaintext bytes do not appear in the ciphertext on disk
        let raw_disk = std::fs::read(&blob_path).unwrap();
        assert!(!raw_disk.windows(64).any(|w| w == &payload[0..64]));

        // Full decrypt matches
        let full = decrypt_all_to_vec(&blob_path, &key, 10 * 1024 * 1024).unwrap();
        assert_eq!(full, payload);

        // Random-access cross-chunk range decrypt (mimicking video seek!)
        let header = open_blob_header(&blob_path, &key).unwrap();
        let start = (DEFAULT_CHUNK_SIZE as u64) - 500;
        let end = (DEFAULT_CHUNK_SIZE as u64) * 2 + 1000;
        let mut reader = BlobRangeReader::open(blob_path.clone(), header, start, end).unwrap();
        let mut sliced = Vec::new();
        while let Some(chunk) = reader.next_bytes().unwrap() {
            sliced.extend_from_slice(&chunk);
        }
        assert_eq!(sliced, &payload[start as usize..=end as usize]);

        // Tamper one ciphertext byte -> must fail AEAD authentication!
        let mut tampered = raw_disk.clone();
        let mid = tampered.len() / 2;
        tampered[mid] ^= 0x01;
        std::fs::write(&blob_path, tampered).unwrap();
        assert!(decrypt_all_to_vec(&blob_path, &key, 10 * 1024 * 1024).is_err());
    }

    #[cfg(feature = "http-server")]
    #[test]
    fn test_range_header_parser() {
        assert_eq!(
            parse_range_header("bytes=0-99", 1000),
            Some(Ok(ByteRange { start: 0, end: 99 }))
        );
        assert_eq!(
            parse_range_header("bytes=500-", 1000),
            Some(Ok(ByteRange {
                start: 500,
                end: 999
            }))
        );
        assert_eq!(
            parse_range_header("bytes=-100", 1000),
            Some(Ok(ByteRange {
                start: 900,
                end: 999
            }))
        );
        assert_eq!(parse_range_header("bytes=1000-1200", 1000), Some(Err(())));
    }

    #[cfg(feature = "http-server")]
    #[tokio::test]
    async fn test_vault_lifecycle_lock_password_change_and_https_range() {
        let dir = TempDir::new().unwrap();
        let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(fast_kdf());

        // 1. Initialize & lock/unlock
        vault.init_vault("StrongPass#2026").await.unwrap();
        assert!(vault.is_unlocked());

        // Create folder & text file & binary media file
        let folder = vault.create_folder("私密视频与笔记", None).await.unwrap();
        let note = vault
            .create_text_file(
                "secret.md",
                Some(folder.id.clone()),
                "# 机密内容\n不要被其他软件看到",
            )
            .await
            .unwrap();
        assert_eq!(
            vault.read_text_file(&note.id).await.unwrap(),
            "# 机密内容\n不要被其他软件看到"
        );

        // Ensure real filenames do NOT exist anywhere in vault directory!
        for entry in std::fs::read_dir(dir.path()).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().to_string();
            assert!(!name.contains("secret"));
            assert!(!name.contains("私密"));
        }

        // Update text & verify re-encryption
        vault
            .update_text_file(&note.id, "更新后的机密内容")
            .await
            .unwrap();
        assert_eq!(
            vault.read_text_file(&note.id).await.unwrap(),
            "更新后的机密内容"
        );

        // Import fake MP4 (~600 KiB)
        let fake_video: Vec<u8> = (0..600_000).map(|i| (i % 253) as u8).collect();
        let video_entry = vault
            .import_from_reader(
                Cursor::new(fake_video.clone()),
                "movie.mp4",
                Some(folder.id.clone()),
                None,
            )
            .await
            .unwrap();

        // 2. Password change works without re-encrypting blobs
        vault
            .change_password("StrongPass#2026", "NewPass#9999")
            .await
            .unwrap();
        vault.lock();
        assert!(!vault.is_unlocked());
        assert!(vault.unlock("StrongPass#2026").await.is_err());
        vault.unlock("NewPass#9999").await.unwrap();
        assert_eq!(
            vault.read_text_file(&note.id).await.unwrap(),
            "更新后的机密内容"
        );

        // 3. Test LAN Router auth + HTTP Range streaming + no-store headers
        let app = build_lan_router(vault.clone());
        let peer: SocketAddr = "192.168.1.50:54321".parse().unwrap();

        // Unauthenticated list must fail with 401
        let mut req = Request::builder()
            .uri("/api/list")
            .body(Body::empty())
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(peer));
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

        // Login via LAN API
        let mut login_req = Request::builder()
            .method("POST")
            .uri("/api/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"password":"NewPass#9999"}"#))
            .unwrap();
        login_req.extensions_mut().insert(ConnectInfo(peer));
        let login_resp = app.clone().oneshot(login_req).await.unwrap();
        assert_eq!(login_resp.status(), StatusCode::OK);
        let cookie_hdr = login_resp
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(cookie_hdr.contains("HttpOnly"));
        assert!(cookie_hdr.contains("Secure"));
        let session_kv = cookie_hdr.split(';').next().unwrap().to_string();

        // Stream a byte range across chunk boundary (260000..=300000)
        let mut range_req = Request::builder()
            .uri(format!("/api/files/{}/stream", video_entry.id))
            .header("cookie", &session_kv)
            .header("range", "bytes=260000-300000")
            .body(Body::empty())
            .unwrap();
        range_req.extensions_mut().insert(ConnectInfo(peer));
        let range_resp = app.clone().oneshot(range_req).await.unwrap();
        assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            range_resp.headers().get("content-range").unwrap(),
            "bytes 260000-300000/600000"
        );
        assert!(range_resp
            .headers()
            .get("cache-control")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("no-store"));
        let body_bytes = axum::body::to_bytes(range_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body_bytes[..], &fake_video[260000..=300000]);

        // 4. Locking revokes LAN session immediately!
        vault.lock();
        let mut after_lock = Request::builder()
            .uri("/api/list")
            .header("cookie", &session_kv)
            .body(Body::empty())
            .unwrap();
        after_lock.extensions_mut().insert(ConnectInfo(peer));
        let after_resp = app.oneshot(after_lock).await.unwrap();
        assert_eq!(after_resp.status(), StatusCode::LOCKED);

        // 5. Verify TLS self-signed HTTPS LAN controller starts & stops cleanly
        vault
            .update_config(VaultConfig {
                lan_port: 18443,
                ..Default::default()
            })
            .unwrap();
        let ctrl = LanServerController::loopback(vault.clone());
        let st = ctrl.start(Some(0)).await.unwrap();
        assert!(st.running);
        assert!(st.cert_fingerprint_sha256.is_some());

        // Real TCP + TLS 1.3/1.2 handshake & HTTP request over self-signed cert
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let cert_pem = std::fs::read(vault.tls_dir().join("cert.pem")).unwrap();
        let mut root_store = rustls::RootCertStore::empty();
        for cert in rustls_pemfile::certs(&mut cert_pem.as_slice()) {
            root_store.add(cert.unwrap()).unwrap();
        }
        #[allow(deprecated)]
        let tls_client_cfg = rustls::ClientConfig::builder()
            .with_root_certificates(root_store)
            .with_no_client_auth();
        let connector = tokio_rustls::TlsConnector::from(std::sync::Arc::new(tls_client_cfg));
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", st.port))
            .await
            .unwrap();
        let server_name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
        let mut tls_stream = connector.connect(server_name, tcp).await.unwrap();
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        tls_stream
            .write_all(
                b"GET /api/auth/status HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        let mut raw_resp = String::new();
        tls_stream.read_to_string(&mut raw_resp).await.unwrap();
        assert!(raw_resp.contains("200 OK"));
        assert!(raw_resp.contains("no-store"));
        assert!(raw_resp.contains("\"unlocked\":false"));

        let stopped = ctrl.stop();
        assert!(!stopped.running);
    }

    #[cfg(feature = "http-server")]
    #[tokio::test]
    async fn test_lan_upload_readonly_and_login_bruteforce_throttle() {
        let dir = TempDir::new().unwrap();
        let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(fast_kdf());
        vault.init_vault("VaultMaster#2026").await.unwrap();

        let app = build_lan_router(vault.clone());
        let peer: SocketAddr = "192.168.1.99:40000".parse().unwrap();

        // 5 failed password attempts trigger 429 rate-limit
        for remaining in (0..5).rev() {
            let mut req = Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"password":"WrongPassword"}"#))
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(peer));
            let resp = app.clone().oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
            let body = axum::body::to_bytes(resp.into_body(), 2048).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["login_limit"]["attempts_left"], remaining);
            assert_eq!(
                body["login_limit"]["retry_after_ms"].as_u64().unwrap() > 0,
                remaining == 0
            );
        }
        let mut status = Request::builder()
            .uri("/api/auth/status")
            .body(Body::empty())
            .unwrap();
        status.extensions_mut().insert(ConnectInfo(peer));
        let status = app.clone().oneshot(status).await.unwrap();
        let body = axum::body::to_bytes(status.into_body(), 2048)
            .await
            .unwrap();
        let status: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(status["login_limit"]["retry_after_ms"].as_u64().unwrap() > 0);
        assert_eq!(vault.desktop_login_limit(), None);
        assert!(!dir.path().join(".rustvault-login.json").exists());
        let mut req_throttled = Request::builder()
            .method("POST")
            .uri("/api/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"password":"VaultMaster#2026"}"#))
            .unwrap();
        req_throttled.extensions_mut().insert(ConnectInfo(peer));
        let resp_throttled = app.clone().oneshot(req_throttled).await.unwrap();
        assert_eq!(resp_throttled.status(), StatusCode::TOO_MANY_REQUESTS);
        let retry = resp_throttled.headers()["retry-after"]
            .to_str()
            .unwrap()
            .parse::<u64>()
            .unwrap();
        assert!((1..=10).contains(&retry));
        assert!(resp_throttled.headers().get("set-cookie").is_none());

        // Login from clean IP
        let peer2: SocketAddr = "192.168.1.100:40001".parse().unwrap();
        let mut login_req = Request::builder()
            .method("POST")
            .uri("/api/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"password":"VaultMaster#2026"}"#))
            .unwrap();
        login_req.extensions_mut().insert(ConnectInfo(peer2));
        let login_resp = app.clone().oneshot(login_req).await.unwrap();
        assert_eq!(login_resp.status(), StatusCode::OK);
        let session_kv = login_resp
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // Streaming multipart upload
        let boundary = "----RVTESTBOUNDARY";
        let payload = "这是通过内网流式上传并直接分块加密保存的文本内容！";
        let multipart_body = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"voice_note.txt\"\r\nContent-Type: text/plain\r\n\r\n{payload}\r\n--{boundary}--\r\n"
        );
        let mut up_req = Request::builder()
            .method("POST")
            .uri("/api/files/upload")
            .header("cookie", &session_kv)
            .header(
                "content-type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(multipart_body))
            .unwrap();
        up_req.extensions_mut().insert(ConnectInfo(peer2));
        let up_resp = app.clone().oneshot(up_req).await.unwrap();
        assert_eq!(up_resp.status(), StatusCode::OK);
        let up_bytes = axum::body::to_bytes(up_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let uploaded: Vec<crate::models::FileEntry> = serde_json::from_slice(&up_bytes).unwrap();
        assert_eq!(uploaded.len(), 1);
        assert_eq!(
            vault.read_text_file(&uploaded[0].id).await.unwrap(),
            payload
        );

        // Enable LAN Read-Only mode -> mutations must fail with 403 Forbidden
        vault
            .update_config(VaultConfig {
                lan_read_only: true,
                ..Default::default()
            })
            .unwrap();
        let mut del_req = Request::builder()
            .method("DELETE")
            .uri(format!("/api/files/{}", uploaded[0].id))
            .header("cookie", &session_kv)
            .body(Body::empty())
            .unwrap();
        del_req.extensions_mut().insert(ConnectInfo(peer2));
        let del_resp = app.clone().oneshot(del_req).await.unwrap();
        assert_eq!(del_resp.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn test_encrypted_image_and_video_thumbnails() {
        let dir = TempDir::new().unwrap();
        let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(fast_kdf());
        vault.init_vault("ThumbPass#2026").await.unwrap();

        // 1. Build a small valid PNG in memory and import it -> should auto-generate encrypted JPEG thumbnail
        let img = image::RgbImage::from_fn(32, 24, |x, y| {
            image::Rgb([(x * 8) as u8, (y * 10) as u8, 128])
        });
        let mut png_bytes = Vec::new();
        img.write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();

        let img_entry = vault
            .import_from_reader(Cursor::new(png_bytes), "photo.png", None, None)
            .await
            .unwrap();
        assert!(img_entry.thumb_blob_id.is_some());
        let (thumb_bytes, mime) = vault
            .read_thumbnail_bytes(&img_entry.id)
            .await
            .unwrap()
            .expect("image thumbnail must exist");
        assert_eq!(mime, "image/jpeg");
        assert_eq!(&thumb_bytes[0..2], &[0xFF, 0xD8]); // JPEG SOI marker

        // 2. Import fake video, attach extracted cover thumbnail, verify read & cleanup on delete
        let video_entry = vault
            .import_from_reader(Cursor::new(vec![0u8; 4096]), "clip.mp4", None, None)
            .await
            .unwrap();
        assert!(video_entry.thumb_blob_id.is_none());
        let updated = vault
            .save_thumbnail(&video_entry.id, thumb_bytes.clone())
            .await
            .unwrap();
        let tid = updated.thumb_blob_id.clone().expect("video thumb saved");
        let thumb_disk_path = vault.blobs_dir().join(format!("{tid}.vblob"));
        assert!(thumb_disk_path.exists());

        let (read_back, _) = vault
            .read_thumbnail_bytes(&video_entry.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(read_back, thumb_bytes);

        // Soft-deleting moves to Recycle Bin (blobs stay encrypted until purged!)
        vault.delete_file(&video_entry.id).await.unwrap();
        assert!(thumb_disk_path.exists());

        // Purging permanently removes both file blob and encrypted thumbnail blob
        vault.purge_file(&video_entry.id).await.unwrap();
        assert!(!thumb_disk_path.exists());
    }

    #[tokio::test]
    async fn test_recursive_folder_import_preserves_tree_and_skips_junk() {
        let vault_dir = TempDir::new().unwrap();
        let src_parent = TempDir::new().unwrap();
        let src_folder = src_parent.path().join("MyArchive");
        std::fs::create_dir_all(src_folder.join("docs").join("sub")).unwrap();
        std::fs::create_dir_all(src_folder.join("empty_dir")).unwrap();

        std::fs::write(src_folder.join("readme.md"), "# 根目录笔记").unwrap();
        std::fs::write(src_folder.join("Thumbs.db"), b"junk").unwrap();
        std::fs::write(src_folder.join("docs").join("plan.txt"), "计划内容").unwrap();
        std::fs::write(
            src_folder.join("docs").join("sub").join("deep.json"),
            r#"{"ok":true}"#,
        )
        .unwrap();

        let vault = VaultManager::new(vault_dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(fast_kdf());
        vault.init_vault("FolderPass#2026").await.unwrap();

        let mut progress_events = Vec::new();
        let summary = vault
            .import_local_folder(src_folder.clone(), None, true, |p| {
                progress_events.push(p.completed_files);
            })
            .await
            .unwrap();

        let root = summary.root_folder.as_ref().unwrap();
        assert_eq!(root.name, "MyArchive");
        assert_eq!(summary.files_imported, 3);
        assert_eq!(summary.skipped, 1); // Thumbs.db
        assert_eq!(summary.folders_created, 4); // MyArchive, docs, sub, empty_dir
        assert_eq!(summary.skipped_items[0].path, "MyArchive/Thumbs.db");
        assert_eq!(
            std::fs::read(src_folder.join("Thumbs.db")).unwrap(),
            b"junk"
        );
        assert!(!src_folder.join("readme.md").exists());
        assert!(!src_folder.join("docs").exists());
        assert!(!src_folder.join("empty_dir").exists());

        // Verify nested structure & decrypted contents
        let root_list = vault.list_contents(Some(&root.id), None, None).unwrap();
        assert_eq!(root_list.files.len(), 1);
        assert_eq!(root_list.files[0].name, "readme.md");
        assert_eq!(
            vault.read_text_file(&root_list.files[0].id).await.unwrap(),
            "# 根目录笔记"
        );
        let docs_folder = root_list.folders.iter().find(|f| f.name == "docs").unwrap();
        let docs_list = vault
            .list_contents(Some(&docs_folder.id), None, None)
            .unwrap();
        assert_eq!(docs_list.files[0].name, "plan.txt");
        let sub_folder = docs_list.folders.iter().find(|f| f.name == "sub").unwrap();
        let sub_list = vault
            .list_contents(Some(&sub_folder.id), None, None)
            .unwrap();
        assert_eq!(sub_list.files[0].name, "deep.json");
        assert_eq!(
            vault.read_text_file(&sub_list.files[0].id).await.unwrap(),
            r#"{"ok":true}"#
        );
    }

    #[tokio::test]
    async fn test_recycle_bin_soft_delete_restore_and_empty_trash() {
        let dir = TempDir::new().unwrap();
        let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(fast_kdf());
        vault.init_vault("TrashPass#2026").await.unwrap();

        let folder = vault.create_folder("重要资料", None).await.unwrap();
        let sub = vault
            .create_folder("子目录", Some(folder.id.clone()))
            .await
            .unwrap();
        let f1 = vault
            .create_text_file("a.md", Some(sub.id.clone()), "密文A")
            .await
            .unwrap();
        let f2 = vault
            .create_text_file("b.txt", None, "密文B")
            .await
            .unwrap();

        let blob1 = vault.blobs_dir().join(format!("{}.vblob", f1.blob_id));
        let blob2 = vault.blobs_dir().join(format!("{}.vblob", f2.blob_id));

        // 1. Soft-delete folder & single file
        vault.delete_folder(&folder.id).await.unwrap();
        vault.delete_file(&f2.id).await.unwrap();

        // Active listing is now empty
        let active = vault.list_contents(None, None, None).unwrap();
        assert_eq!(active.folders.len(), 0);
        assert_eq!(active.files.len(), 0);
        assert_eq!(active.stats.trash_items_count, 2); // 1 top-level folder + 1 file
        assert_eq!(active.stats.trash_files_count, 2);

        // Trash listing shows grouped folder + single file
        let trash = vault.list_trash().unwrap();
        assert_eq!(trash.folders.len(), 1);
        assert_eq!(trash.folders[0].nested_files, 1);
        assert_eq!(trash.files.len(), 1);
        assert!(blob1.exists() && blob2.exists());

        // 2. Restore folder -> restores folder, subfolder, and nested file!
        vault.restore_folder(&folder.id).await.unwrap();
        let active2 = vault.list_contents(None, None, None).unwrap();
        assert_eq!(active2.folders.len(), 1);
        assert_eq!(vault.read_text_file(&f1.id).await.unwrap(), "密文A");

        // 3. Empty trash -> permanently purges remaining trashed file f2 and its blob
        let purged = vault.empty_trash().await.unwrap();
        assert_eq!(purged, 1);
        assert!(!blob2.exists());
        assert!(blob1.exists());
        assert_eq!(vault.list_trash().unwrap().total_trashed_files, 0);
    }

    #[tokio::test]
    async fn test_recovery_key_and_hint_reset_forgotten_password() {
        let dir = TempDir::new().unwrap();
        let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(fast_kdf());
        vault
            .init_vault_with_hint("OldSecret#2026", Some("我的第一只猫+年份".to_string()))
            .await
            .unwrap();

        let status0 = vault.status();
        assert_eq!(status0.password_hint.as_deref(), Some("我的第一只猫+年份"));
        assert!(!status0.has_recovery_key);

        let note = vault
            .create_text_file("important.md", None, "绝不能丢的加密数据")
            .await
            .unwrap();

        // Generate recovery key 1
        let rec1 = vault.generate_recovery_key().await.unwrap();
        assert!(rec1.recovery_key.starts_with("RVK1-"));
        assert!(vault.status().has_recovery_key);

        // Lock vault & simulate forgotten password -> reset using `.rvkey` JSON!
        vault.lock();
        assert!(!vault.is_unlocked());
        assert!(vault.status().has_recovery_key);
        assert_eq!(
            vault.status().password_hint.as_deref(),
            Some("我的第一只猫+年份")
        );

        // Wrong recovery key must fail
        let fake_key = crate::crypto::encode_recovery_key(&[7u8; 32]);
        assert!(vault
            .reset_password_with_recovery(&fake_key, "BrandNew#8888", None)
            .await
            .is_err());

        // Valid `.rvkey` JSON resets password and immediately unlocks with all data intact!
        vault
            .reset_password_with_recovery(
                &rec1.keyfile_json,
                "BrandNew#8888",
                Some("新提示语".to_string()),
            )
            .await
            .unwrap();
        assert!(vault.is_unlocked());
        assert_eq!(vault.status().password_hint.as_deref(), Some("新提示语"));
        assert_eq!(
            vault.read_text_file(&note.id).await.unwrap(),
            "绝不能丢的加密数据"
        );

        // Old password no longer works, new password works
        vault.lock();
        assert!(vault.unlock("OldSecret#2026").await.is_err());
        vault.unlock("BrandNew#8888").await.unwrap();

        // Rotate recovery key -> old recovery key 1 is invalidated, recovery key 2 works
        let rec2 = vault.generate_recovery_key().await.unwrap();
        vault.lock();
        assert!(vault
            .reset_password_with_recovery(&rec1.recovery_key, "Another#1111", None)
            .await
            .is_err());
        vault
            .reset_password_with_recovery(&rec2.recovery_key.to_lowercase(), "Another#1111", None)
            .await
            .unwrap();
        assert_eq!(
            vault.read_text_file(&note.id).await.unwrap(),
            "绝不能丢的加密数据"
        );
    }

    #[tokio::test]
    async fn test_disaster_recovery_meta_deleted_index_corrupted_and_blob_salvage() {
        let dir = TempDir::new().unwrap();
        let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(fast_kdf());
        vault.init_vault("Disaster#2026").await.unwrap();

        let note = vault
            .create_text_file("diary.md", None, "# 极端容灾测试\n绝不丢失")
            .await
            .unwrap();
        let rec = vault.generate_recovery_key().await.unwrap();
        vault.lock();

        // Disaster 1: Someone deletes `vault.meta.json` -> auto-heals from `.meta_backups/`!
        std::fs::remove_file(dir.path().join("vault.meta.json")).unwrap();
        vault.reload_directory(dir.path().to_path_buf()).unwrap();
        assert_eq!(vault.status().state, crate::models::VaultLockState::Locked);
        assert!(vault.status().recovery_notice.is_some());
        assert!(dir.path().join("vault.meta.json").exists());
        vault.unlock("Disaster#2026").await.unwrap();
        assert_eq!(
            vault.read_text_file(&note.id).await.unwrap(),
            "# 极端容灾测试\n绝不丢失"
        );

        // Disaster 2: Someone deletes BOTH `vault.meta.json` AND `.meta_backups/`!
        vault.lock();
        std::fs::remove_file(dir.path().join("vault.meta.json")).unwrap();
        std::fs::remove_dir_all(dir.path().join(".meta_backups")).unwrap();
        vault.reload_directory(dir.path().to_path_buf()).unwrap();
        // MUST enter HeaderMissing and REFUSE `init_vault` so existing encrypted files cannot be overwritten!
        assert_eq!(
            vault.status().state,
            crate::models::VaultLockState::HeaderMissing
        );
        assert!(vault.init_vault("OverwriteAttempt").await.is_err());

        // Resurrect entire vault from `.rvkey` JSON snapshot alone!
        vault
            .reset_password_with_recovery(&rec.keyfile_json, "Resurrected#9999", None)
            .await
            .unwrap();
        assert!(vault.is_unlocked());
        assert!(dir.path().join("vault.meta.json").exists());
        assert_eq!(
            vault.read_text_file(&note.id).await.unwrap(),
            "# 极端容灾测试\n绝不丢失"
        );

        // Disaster 3: Primary `index.enc` gets corrupted -> auto-heals from `.meta_backups/index.enc.bak1`!
        vault.lock();
        std::fs::write(dir.path().join("index.enc"), b"CORRUPTED_BYTES").unwrap();
        vault.unlock("Resurrected#9999").await.unwrap();
        assert_eq!(
            vault.read_text_file(&note.id).await.unwrap(),
            "# 极端容灾测试\n绝不丢失"
        );

        // Disaster 4: ALL copies of `index.enc` are lost, only `blobs/*.vblob` remains -> salvage recovers file!
        vault.lock();
        let _ = std::fs::remove_file(dir.path().join("index.enc"));
        for b in ["index.enc.bak1", "index.enc.bak2", "index.enc.bak3"] {
            let _ = std::fs::remove_file(dir.path().join(".meta_backups").join(b));
        }
        vault.unlock("Resurrected#9999").await.unwrap();
        let report = vault.verify_and_salvage_vault().await.unwrap();
        assert_eq!(report.salvaged_files, 1);
        assert!(report.missing_or_corrupt_files.is_empty());
        let list = vault.list_contents(None, None, None).unwrap();
        let salvage_dir = list
            .folders
            .iter()
            .find(|f| f.name == "找回的加密文件")
            .unwrap();
        let salvaged_list = vault
            .list_contents(Some(&salvage_dir.id), None, None)
            .unwrap();
        assert_eq!(salvaged_list.files.len(), 1);
        assert!(salvaged_list.files[0].name.ends_with(".md"));
        assert_eq!(
            vault
                .read_text_file(&salvaged_list.files[0].id)
                .await
                .unwrap(),
            "# 极端容灾测试\n绝不丢失"
        );
    }

    #[cfg(all(feature = "http-server", feature = "ffmpeg-transcode"))]
    #[tokio::test]
    async fn test_static_libav_realtime_hls_transcoding_and_quality_ladder() {
        use axum::http::Method;
        use std::net::SocketAddr;
        use tower::ServiceExt;

        let dir = tempfile::TempDir::new().unwrap();
        let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(fast_kdf());
        vault.init_vault("TranscodePass#2026").await.unwrap();

        // 1. Synthesize real 1280x720 landscape H.264 MP4 (5s) + 720x1280 portrait MP4 (3s) purely in RAM
        let mp4_720p = crate::transcoder::generate_test_mp4_bytes(1280, 720, 5).unwrap();
        assert!(mp4_720p.len() > 2048);
        let vid_land = vault
            .import_from_reader(
                Cursor::new(mp4_720p),
                "clip_720p.mp4",
                None,
                Some("video/mp4".to_string()),
            )
            .await
            .unwrap();

        let mp4_port = crate::transcoder::generate_test_mp4_bytes(720, 1280, 3).unwrap();
        let vid_port = vault
            .import_from_reader(
                Cursor::new(mp4_port),
                "vertical_720p.mp4",
                None,
                Some("video/mp4".to_string()),
            )
            .await
            .unwrap();

        // 2. Verify quality ladder strictly excludes >= original short-side (no 1080p, no 720p transcode)
        let q_land = vault.get_video_qualities(&vid_land.id).await.unwrap();
        println!("Selected static libav H.264 encoder: {}", q_land.encoder);
        assert_eq!(q_land.width, 1280);
        assert_eq!(q_land.height, 720);
        assert_eq!(q_land.source_video_codec.as_deref(), Some("H264"));
        assert_eq!(q_land.source_audio_codec.as_deref(), Some("AAC"));
        assert!(q_land.source_fps.unwrap_or(0.0) >= 20.0);
        assert!(q_land.source_bitrate_kbps.unwrap_or(0) > 0);
        let ids: Vec<&str> = q_land.options.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(ids, vec!["original", "480p", "360p"]);
        assert_eq!(q_land.options[1].width, 854);
        assert_eq!(q_land.options[1].height, 480);

        // Portrait 720x1280 must preserve vertical aspect ratio in downscaled tiers!
        let q_port = vault.get_video_qualities(&vid_port.id).await.unwrap();
        assert_eq!(q_port.width, 720);
        assert_eq!(q_port.height, 1280);
        let port_ids: Vec<&str> = q_port.options.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(port_ids, vec!["original", "480p", "360p"]);
        assert_eq!(q_port.options[1].width, 480);
        assert_eq!(q_port.options[1].height, 854);

        // 3. Reject upscaling or redundant same-resolution transcode
        assert!(vault
            .get_hls_playlist(&vid_land.id, "1080p", None)
            .await
            .is_err());
        assert!(vault
            .get_hls_playlist(&vid_land.id, "720p", None)
            .await
            .is_err());

        // 4. Verify LAN HTTP API: auth required, read-only allowed, ticket fallback works, VOD M3U8 + real MPEG-TS
        vault
            .update_config(VaultConfig {
                lan_read_only: true,
                ..Default::default()
            })
            .unwrap();
        let app = build_lan_router(vault.clone());
        let peer: SocketAddr = "192.168.1.99:44444".parse().unwrap();

        // Unauthenticated -> 401
        let mut unauth_req = Request::builder()
            .method(Method::GET)
            .uri(format!("/api/files/{}/qualities", vid_land.id))
            .body(Body::empty())
            .unwrap();
        unauth_req
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(peer));
        assert_eq!(
            app.clone().oneshot(unauth_req).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );

        // Login
        let mut login_req = Request::builder()
            .method(Method::POST)
            .uri("/api/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"password":"TranscodePass#2026"}"#))
            .unwrap();
        login_req
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(peer));
        let login_resp = app.clone().oneshot(login_req).await.unwrap();
        let cookie = login_resp
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        let login_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(login_resp.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        let bearer = login_json["session_token"].as_str().unwrap().to_string();

        // Issue LAN file ticket via Bearer (cookie-blocked fallback) -> M3U8 embeds ?ticket=... on every segment
        let mut tk_req = Request::builder()
            .method(Method::POST)
            .uri(format!("/api/files/{}/ticket", vid_land.id))
            .header("authorization", format!("Bearer {bearer}"))
            .body(Body::empty())
            .unwrap();
        tk_req
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(peer));
        let tk_resp = app.clone().oneshot(tk_req).await.unwrap();
        assert_eq!(tk_resp.status(), StatusCode::OK);
        let tk_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(tk_resp.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        let ticket = tk_json["ticket"].as_str().unwrap().to_string();

        // Fetch VOD HLS playlist at 480p using ONLY ?ticket=... (no cookie, no bearer)
        let mut pl_req = Request::builder()
            .method(Method::GET)
            .uri(format!(
                "/api/files/{}/hls/480p/index.m3u8?ticket={ticket}",
                vid_land.id
            ))
            .body(Body::empty())
            .unwrap();
        pl_req
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(peer));
        let pl_resp = app.clone().oneshot(pl_req).await.unwrap();
        assert_eq!(pl_resp.status(), StatusCode::OK);
        let pl_text = String::from_utf8(
            axum::body::to_bytes(pl_resp.into_body(), 1024 * 64)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(pl_text.starts_with("#EXTM3U"));
        assert!(pl_text.contains(&format!("seg_0.ts?ticket={ticket}")));
        assert!(pl_text.contains(&format!("seg_1.ts?ticket={ticket}")));
        assert!(pl_text.contains("#EXT-X-ENDLIST"));

        // Fetch real in-process transcoded MPEG-TS segment 0 AND segment 1 (both A/V!)
        for seg_name in ["seg_0.ts", "seg_1.ts"] {
            let mut seg_req = Request::builder()
                .method(Method::GET)
                .uri(format!(
                    "/api/files/{}/hls/480p/{seg_name}?ticket={ticket}",
                    vid_land.id
                ))
                .body(Body::empty())
                .unwrap();
            seg_req
                .extensions_mut()
                .insert(axum::extract::ConnectInfo(peer));
            let seg_resp = app.clone().oneshot(seg_req).await.unwrap();
            assert_eq!(seg_resp.status(), StatusCode::OK);
            assert_eq!(
                seg_resp.headers().get("content-type").unwrap(),
                "video/mp2t"
            );
            let seg_bytes = axum::body::to_bytes(seg_resp.into_body(), 16 * 1024 * 1024)
                .await
                .unwrap();
            assert!(
                seg_bytes.len() >= 188 * 4,
                "expected valid MPEG-TS packets for {seg_name}, got {} bytes",
                seg_bytes.len()
            );
            assert_eq!(
                seg_bytes[0], 0x47,
                "{seg_name} must start with 0x47 sync byte"
            );
            assert_eq!(
                seg_bytes[188], 0x47,
                "{seg_name} second MPEG-TS packet must align at +188"
            );
        }

        // Also transcode portrait 720x1280 -> 480p seg_0.ts cleanly
        let port_seg = vault
            .get_hls_segment(&vid_port.id, "480p", 0)
            .await
            .unwrap();
        assert!(port_seg.len() >= 188 * 4 && port_seg[0] == 0x47);

        // Verify multi-segment (16s -> seg_0..seg_3) timestamps, IDR keyframes, mid-video seek,
        // AND Desktop LocalMediaServer cross-origin CORS headers (http://tauri.localhost)!
        let mp4_16s = crate::transcoder::generate_test_mp4_bytes(1280, 720, 16).unwrap();
        let vid_16s = vault
            .import_from_reader(
                Cursor::new(mp4_16s),
                "long_16s.mp4",
                None,
                Some("video/mp4".to_string()),
            )
            .await
            .unwrap();

        let ts_base = crate::transcoder::TS_PTS_OFFSET_SECS;
        let seg_secs = crate::transcoder::HLS_SEGMENT_SECS;
        let t0 = std::time::Instant::now();
        for seg_idx in 0u32..4 {
            let expected_start = (seg_idx as f64) * seg_secs + ts_base;
            let seg = vault
                .get_hls_segment(&vid_16s.id, "480p", seg_idx)
                .await
                .unwrap();
            let (v_pts, a_pts, v_key, v_cnt) =
                crate::transcoder::inspect_ts_segment_pts(&seg).unwrap();
            let vp = v_pts.expect("segment must contain video PTS");
            let ap = a_pts.expect("segment must contain audio PTS");
            assert!(
                v_key,
                "seg_{seg_idx}.ts must start with an IDR keyframe for hls.js!"
            );
            assert!(
                v_cnt >= 20,
                "seg_{seg_idx}.ts expected >= 20 video packets, got {v_cnt}"
            );
            assert!(
                (vp - expected_start).abs() < 1.2,
                "seg_{seg_idx}.ts video PTS {vp:.3}s drifted from expected {expected_start:.1}s"
            );
            assert!(
                (0.0..30.0).contains(&ap) && (ap - expected_start).abs() < 1.2,
                "seg_{seg_idx}.ts audio PTS {ap:.3}s must be non-negative (no 26.5h wrap!) and near {expected_start:.1}s"
            );
        }
        println!(
            "4 segments ({}s total) transcoded in {} ms",
            4.0 * seg_secs,
            t0.elapsed().as_millis()
        );

        // Direct cold mid-video seek (seg_5 -> 10.0s on a fresh profile 360p) + HOT forward & backward seeks!
        let mp4_24s = crate::transcoder::generate_test_mp4_bytes(1280, 720, 24).unwrap();
        let vid_24s = vault
            .import_from_reader(
                Cursor::new(mp4_24s),
                "seek_bench_24s.mp4",
                None,
                Some("video/mp4".to_string()),
            )
            .await
            .unwrap();

        // 1. Cold start seg_0 on 360p (opens container + NVENC session once)
        let t_cold = std::time::Instant::now();
        let s0 = vault.get_hls_segment(&vid_24s.id, "360p", 0).await.unwrap();
        let cold_ms = t_cold.elapsed().as_millis();
        let (s0_v, s0_a, s0_k, s0_cnt) = crate::transcoder::inspect_ts_segment_pts(&s0).unwrap();
        assert!(s0_k && s0_cnt >= 20 && (s0_v.unwrap() - ts_base).abs() < 1.2);
        assert!((s0_a.unwrap() - ts_base).abs() < 1.2);

        // 2. HOT FORWARD SEEK to seg_9 (18.0s, > cur+6 -> reuses HOT NVENC worker in-place!)
        let t_fwd = std::time::Instant::now();
        let s9 = vault.get_hls_segment(&vid_24s.id, "360p", 9).await.unwrap();
        let hot_fwd_ms = t_fwd.elapsed().as_millis();
        let (s9_v, s9_a, s9_k, s9_cnt) = crate::transcoder::inspect_ts_segment_pts(&s9).unwrap();
        let exp9 = 9.0 * seg_secs + ts_base;
        assert!(
            s9_k && s9_cnt >= 20,
            "hot forward seek seg_9 must start with IDR keyframe"
        );
        assert!(
            (s9_v.unwrap() - exp9).abs() < 1.2,
            "hot fwd seg_9 video PTS={s9_v:?}"
        );
        assert!(
            s9_a.unwrap() >= exp9 - 1.0 && s9_a.unwrap() < exp9 + 2.0,
            "hot fwd seg_9 audio PTS={s9_a:?}"
        );

        // 3. HOT BACKWARD SEEK to seg_2 (4.0s, < cur -> reuses HOT NVENC worker with monotonic PTS shift!)
        let t_bwd = std::time::Instant::now();
        let s2 = vault.get_hls_segment(&vid_24s.id, "360p", 2).await.unwrap();
        let hot_bwd_ms = t_bwd.elapsed().as_millis();
        let (s2_v, s2_a, s2_k, s2_cnt) = crate::transcoder::inspect_ts_segment_pts(&s2).unwrap();
        let exp2 = 2.0 * seg_secs + ts_base;
        assert!(
            s2_k && s2_cnt >= 20,
            "hot backward seek seg_2 must start with IDR keyframe"
        );
        assert!(
            (s2_v.unwrap() - exp2).abs() < 1.2,
            "hot bwd seg_2 video PTS={s2_v:?}"
        );
        assert!(
            s2_a.unwrap() >= exp2 - 1.0 && s2_a.unwrap() < exp2 + 2.0,
            "hot bwd seg_2 audio PTS={s2_a:?}"
        );

        println!(
            "Seek benchmark (2s seg, AAC passthrough): cold={cold_ms}ms | hot_forward={hot_fwd_ms}ms | hot_backward={hot_bwd_ms}ms"
        );

        // Closing a video releases its transcode worker + cached HLS RAM segments immediately!
        assert!(vault.transcoder_cached_bytes() > 0);
        let freed_24s = vault.release_video_transcode(&vid_24s.id).unwrap();
        assert!(
            freed_24s > 0,
            "expected positive freed bytes on release_video_transcode"
        );
        let _ = vault.release_video_transcode(&vid_16s.id).unwrap();
        let _ = vault.release_video_transcode(&vid_land.id).unwrap();
        let _ = vault.release_video_transcode(&vid_port.id).unwrap();
        assert_eq!(
            vault.transcoder_cached_bytes(),
            0,
            "all HLS segment RAM cache must drop to 0 bytes after releasing closed videos!"
        );

        // Verify Desktop LocalMediaServer CORS headers for http://tauri.localhost
        let local_srv = crate::server::LocalMediaServer::start(vault.clone())
            .await
            .unwrap();
        let desktop_ticket = vault.issue_stream_ticket(&vid_16s.id).unwrap();
        let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", local_srv.port))
            .await
            .unwrap();
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let req_raw = format!(
            "GET /local/files/{}/hls/480p/index.m3u8?ticket={} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: http://tauri.localhost\r\nConnection: close\r\n\r\n",
            vid_16s.id, desktop_ticket, local_srv.port
        );
        tcp.write_all(req_raw.as_bytes()).await.unwrap();
        let mut resp_buf = Vec::new();
        tcp.read_to_end(&mut resp_buf).await.unwrap();
        let resp_str = String::from_utf8_lossy(&resp_buf);
        assert!(
            resp_str.starts_with("HTTP/1.1 200 OK"),
            "unexpected local HLS resp: {resp_str}"
        );
        let lower = resp_str.to_ascii_lowercase();
        assert!(
            lower.contains("access-control-allow-origin: http://tauri.localhost"),
            "missing ACAO header: {resp_str}"
        );
        assert!(
            lower.contains("access-control-allow-credentials: true"),
            "missing ACAC header: {resp_str}"
        );
        assert!(resp_str.contains("#EXTM3U"));

        // Verify ZERO temp/ts/mp4 files were created anywhere in the vault directory!
        for entry in std::fs::read_dir(dir.path()).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            assert!(!name.ends_with(".ts") && !name.ends_with(".mp4") && !name.ends_with(".m3u8"));
        }

        // Desktop-only lock revokes the loopback ticket without cutting off LAN HLS.
        vault.lock_desktop();
        assert!(!vault.validate_stream_ticket(&desktop_ticket, &vid_16s.id));
        let web_playlist = Request::builder()
            .uri(format!("/api/files/{}/hls/480p/index.m3u8", vid_16s.id))
            .header("cookie", &cookie)
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.clone().oneshot(web_playlist).await.unwrap().status(),
            StatusCode::OK
        );

        // Global teardown clears the transcoder cache and returns 423 LOCKED.
        vault.lock();
        let mut locked_req = Request::builder()
            .method(Method::GET)
            .uri(format!("/api/files/{}/hls/480p/seg_0.ts", vid_land.id))
            .header("cookie", &cookie)
            .body(Body::empty())
            .unwrap();
        locked_req
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(peer));
        assert_eq!(
            app.clone().oneshot(locked_req).await.unwrap().status(),
            StatusCode::LOCKED
        );
    }

    #[tokio::test]
    async fn test_import_local_paths_mixed_files_folders_and_self_vault_guard() {
        let vault_dir = TempDir::new().unwrap();
        let src_dir = TempDir::new().unwrap();

        let vault = VaultManager::new(vault_dir.path().to_path_buf()).unwrap();
        vault.set_kdf_override(fast_kdf());
        vault.init_vault("DropTest#2026").await.unwrap();

        // Prepare mixed dropped paths: 2 loose files + 1 nested folder (with junk & empty subdir) + 1 empty dir
        let loose_a = src_dir.path().join("loose_note.md");
        let loose_b = src_dir.path().join("loose_log.txt");
        std::fs::write(&loose_a, "# Hello drop").unwrap();
        std::fs::write(&loose_b, "line1\nline2").unwrap();

        let nested_root = src_dir.path().join("Trip2026");
        std::fs::create_dir_all(nested_root.join("Day1")).unwrap();
        std::fs::create_dir_all(nested_root.join("EmptySub")).unwrap();
        std::fs::write(nested_root.join("plan.txt"), "itinerary").unwrap();
        std::fs::write(nested_root.join("Day1").join("story.md"), "day 1").unwrap();
        std::fs::write(nested_root.join("Thumbs.db"), "junk").unwrap();

        let empty_top = src_dir.path().join("EmptyDrop");
        std::fs::create_dir_all(&empty_top).unwrap();

        // Target subfolder inside the vault
        let target = vault.create_folder("Inbox", None).await.unwrap();
        let mut progress_events = 0usize;
        let summary = vault
            .import_local_paths(
                vec![
                    loose_a.clone(),
                    loose_b.clone(),
                    loose_a.clone(), // duplicate should be deduplicated
                    nested_root.clone(),
                    empty_top.clone(),
                ],
                Some(target.id.clone()),
                false,
                |_p| {
                    progress_events += 1;
                },
            )
            .await
            .unwrap();

        assert_eq!(summary.files_imported, 4); // loose_note.md, loose_log.txt, plan.txt, story.md
        assert_eq!(summary.folders_created, 4); // Trip2026, Day1, EmptySub, EmptyDrop
        assert_eq!(summary.skipped, 1); // Thumbs.db
        assert!(progress_events >= 4);
        assert!(
            loose_a.exists() && nested_root.exists(),
            "drag-drop must not delete source files"
        );

        let inbox_list = vault.list_contents(Some(&target.id), None, None).unwrap();
        assert_eq!(inbox_list.files.len(), 2);
        assert_eq!(inbox_list.folders.len(), 2);
        let trip = inbox_list
            .folders
            .iter()
            .find(|f| f.name == "Trip2026")
            .unwrap();
        let empty_drop = inbox_list
            .folders
            .iter()
            .find(|f| f.name == "EmptyDrop")
            .unwrap();
        // Verify recursive folder_summaries distinguishes empty vs non-empty folders accurately
        let trip_sum = inbox_list.folder_summaries.get(&trip.id).unwrap();
        assert_eq!(trip_sum.file_count, 2); // plan.txt + Day1/story.md
        assert_eq!(trip_sum.subfolder_count, 2); // Day1 + EmptySub
        assert!(trip_sum.total_bytes > 0);
        assert!(trip_sum.preview_files.is_empty()); // text-only folder
        let empty_sum = inbox_list.folder_summaries.get(&empty_drop.id).unwrap();
        assert_eq!(empty_sum.file_count, 0);
        assert_eq!(empty_sum.subfolder_count, 0);
        assert_eq!(empty_sum.total_bytes, 0);

        // Verify folder pinning persists in encrypted index.enc without mutating updated_at
        let orig_updated = trip.updated_at;
        assert!(!trip.pinned);
        let pinned_trip = vault.set_folder_pinned(&trip.id, true).await.unwrap();
        assert!(pinned_trip.pinned);
        assert_eq!(pinned_trip.updated_at, orig_updated);
        vault.lock();
        vault.unlock("DropTest#2026").await.unwrap();
        let after_reopen = vault.list_contents(Some(&target.id), None, None).unwrap();
        let trip_reopened = after_reopen
            .folders
            .iter()
            .find(|f| f.id == trip.id)
            .unwrap();
        assert!(
            trip_reopened.pinned,
            "pinned flag must persist across lock/unlock"
        );
        let unpinned = vault.set_folder_pinned(&trip.id, false).await.unwrap();
        assert!(!unpinned.pinned);

        let trip_list = vault.list_contents(Some(&trip.id), None, None).unwrap();
        assert_eq!(trip_list.files.len(), 1);
        assert_eq!(trip_list.files[0].name, "plan.txt");
        assert_eq!(trip_list.folders.len(), 2); // Day1 + EmptySub

        // Self-containment guard: dropping vault_dir, a file inside vault_dir, or parent of vault_dir MUST be rejected!
        assert!(vault
            .import_local_paths(vec![vault_dir.path().to_path_buf()], None, false, |_| {})
            .await
            .is_err());
        assert!(vault
            .import_local_paths(
                vec![vault_dir.path().join("vault.meta.json")],
                None,
                false,
                |_| {},
            )
            .await
            .is_err());
        if let Some(parent) = vault_dir.path().parent() {
            assert!(vault
                .import_local_paths(vec![parent.to_path_buf()], None, false, |_| {})
                .await
                .is_err());
        }
    }
}
