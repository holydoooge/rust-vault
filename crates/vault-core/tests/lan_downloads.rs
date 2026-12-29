#![cfg(feature = "http-server")]

use axum::body::{to_bytes, Body};
use axum::http::{Method, Request, StatusCode};
use axum::response::Response;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::io::{Cursor, Read};
use std::sync::Arc;
use tempfile::TempDir;
use tower::ServiceExt;
use vault_core::models::{KdfParams, VaultConfig};
use vault_core::server::build_lan_router;
use vault_core::vault::VaultManager;

struct Web {
    app: axum::Router,
    vault: Arc<VaultManager>,
    token: String,
    dir: TempDir,
}

impl Web {
    async fn new() -> Self {
        let dir = TempDir::new().unwrap();
        let vault = VaultManager::new(dir.path().to_owned()).unwrap();
        vault.set_kdf_override(KdfParams {
            algorithm: "argon2id".into(),
            m_cost_kib: 8192,
            t_cost: 1,
            p_cost: 1,
        });
        vault.init_vault("DownloadTest#2026").await.unwrap();
        let token = vault.create_lan_session("127.0.0.1".into());
        Self {
            app: build_lan_router(vault.clone()),
            vault,
            token,
            dir,
        }
    }

    async fn send(&self, req: axum::http::request::Builder, body: Body) -> Response {
        self.app
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap()
    }

    async fn prepare(&self, selection: Value, bearer: bool) -> Response {
        let req = Request::post("/api/downloads").header("content-type", "application/json");
        let req = if bearer {
            req.header("authorization", format!("Bearer {}", self.token))
        } else {
            req.header("cookie", format!("rv_session={}", self.token))
        };
        self.send(req, Body::from(selection.to_string())).await
    }

    async fn prepared_link(&self, selection: Value, bearer: bool) -> (String, String) {
        let res = self.prepare(selection, bearer).await;
        assert_eq!(res.status(), StatusCode::OK);
        let body = to_bytes(res.into_body(), 4096).await.unwrap();
        let data: Value = serde_json::from_slice(&body).unwrap();
        let ticket = data["ticket"].as_str().unwrap();
        assert_eq!(ticket.len(), 64);
        assert_ne!(ticket, self.token);
        (
            format!("/api/downloads/{ticket}"),
            data["name"].as_str().unwrap().to_owned(),
        )
    }

    async fn ready(&self, selection: Value, bearer: bool, name: &str) -> String {
        let (url, actual) = self.prepared_link(selection, bearer).await;
        assert_eq!(actual, name);
        url
    }

    async fn batch_link(&self, selection: Value) -> (String, String) {
        let before = chrono::Local::now().naive_local();
        let (url, name) = self.prepared_link(selection, false).await;
        let after = chrono::Local::now().naive_local();
        let pattern = "RustVault_%Y-%m-%d_%H-%M-%S.zip";
        let timestamp = chrono::NaiveDateTime::parse_from_str(&name, pattern).unwrap();
        assert_eq!(timestamp.format(pattern).to_string(), name);
        assert!(timestamp <= after && timestamp + chrono::Duration::seconds(1) > before);
        (url, name)
    }

    fn get(&self, url: &str) -> axum::http::request::Builder {
        Request::get(url).header("cookie", format!("rv_session={}", self.token))
    }
}

#[tokio::test]
async fn download_raw_bytes_unicode_filename_empty_head_and_range() {
    let web = Web::new().await;
    let data: Vec<u8> = (0..710_000).map(|n| (n % 251) as u8).collect();
    let file = web
        .vault
        .import_from_reader(Cursor::new(data.clone()), "旅行 100% #1.bin", None, None)
        .await
        .unwrap();
    let selection = json!({"file_ids":[file.id]});
    let url = web.ready(selection, false, &file.name).await;
    let head = web
        .send(web.get(&url).method(Method::HEAD), Body::empty())
        .await;
    assert_eq!(head.headers()["content-length"], data.len().to_string());
    assert!(to_bytes(head.into_body(), 0).await.unwrap().is_empty());
    let res = web.send(web.get(&url), Body::empty()).await;
    assert_eq!(res.status(), StatusCode::OK);
    let h = res.headers();
    assert_eq!(h["content-type"], "application/octet-stream");
    assert!(h["cache-control"].to_str().unwrap().contains("no-store"));
    assert_eq!(h["x-content-type-options"], "nosniff");
    let cd = h["content-disposition"].to_str().unwrap();
    assert!(cd.starts_with("attachment; filename=\""));
    let encoded = cd.split_once("filename*=UTF-8''").unwrap().1;
    assert_eq!(
        percent_encoding::percent_decode_str(encoded)
            .decode_utf8()
            .unwrap(),
        file.name
    );
    assert_eq!(
        to_bytes(res.into_body(), data.len())
            .await
            .unwrap()
            .as_ref(),
        &data
    );
    // The same browser can follow up its initial GET with a range request.
    let res = web
        .send(
            web.get(&url).header("range", "bytes=260000-270000"),
            Body::empty(),
        )
        .await;
    assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        to_bytes(res.into_body(), 10001).await.unwrap().as_ref(),
        &data[260000..=270000]
    );

    let blank = web
        .vault
        .create_text_file("empty.txt", None, "")
        .await
        .unwrap();
    let url = web
        .ready(json!({"file_ids":[blank.id]}), true, &blank.name)
        .await;
    let res = web.send(Request::get(&url), Body::empty()).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()["content-length"], "0");
    assert!(to_bytes(res.into_body(), 0).await.unwrap().is_empty());
    assert_eq!(
        web.send(Request::get(&url), Body::empty()).await.status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn multiple_folders_use_the_same_local_timestamp_for_prepare_head_and_get() {
    let web = Web::new().await;
    let one = web.vault.create_folder("one", None).await.unwrap();
    let two = web.vault.create_folder("two", None).await.unwrap();
    let (url, name) = web.batch_link(json!({"folder_ids":[one.id, two.id]})).await;
    for method in [Method::HEAD, Method::GET] {
        let response = web.send(web.get(&url).method(method), Body::empty()).await;
        assert_eq!(response.status(), StatusCode::OK);
        let disposition = response.headers()["content-disposition"].to_str().unwrap();
        assert!(disposition.contains(&format!("filename=\"{name}\"")));
        let encoded = disposition.split_once("filename*=UTF-8''").unwrap().1;
        assert_eq!(
            percent_encoding::percent_decode_str(encoded)
                .decode_utf8()
                .unwrap(),
            name
        );
    }
}

#[tokio::test]
async fn zip_retains_directories_deduplicates_selection_and_excludes_trash() {
    let web = Web::new().await;
    let vault = &web.vault;
    let parent = vault.create_folder("旅行", None).await.unwrap();
    let child = vault
        .create_folder("day1", Some(parent.id.clone()))
        .await
        .unwrap();
    vault
        .create_folder("空目录", Some(parent.id.clone()))
        .await
        .unwrap();
    let note = vault
        .create_text_file("note.txt", Some(child.id.clone()), "こんにちは")
        .await
        .unwrap();
    let blank = vault
        .create_text_file("empty.txt", Some(parent.id.clone()), "")
        .await
        .unwrap();
    let trash = vault
        .create_text_file("gone.txt", Some(child.id.clone()), "gone")
        .await
        .unwrap();
    vault.delete_file(&trash.id).await.unwrap();
    let a = vault
        .create_text_file("same.txt", None, "first")
        .await
        .unwrap();
    let other = vault.create_folder("other", None).await.unwrap();
    let b = vault
        .create_text_file("SAME.txt", Some(other.id), "second")
        .await
        .unwrap();
    vault
        .create_text_file("bad:name.txt", Some(child.id.clone()), "safe")
        .await
        .unwrap();
    let url = web
        .ready(json!({"folder_ids":[parent.id]}), false, "旅行.zip")
        .await;
    let res = web
        .send(web.get(&url).method(Method::HEAD), Body::empty())
        .await;
    assert_eq!(res.headers()["content-type"], "application/zip");
    let (url, _) = web
        .batch_link(json!({
            "file_ids":[note.id, blank.id, a.id, a.id, b.id],
            "folder_ids":[child.id, parent.id, parent.id],
        }))
        .await;
    let res = web.send(web.get(&url), Body::empty()).await;
    assert_eq!(res.headers()["content-type"], "application/zip");
    let bytes = to_bytes(res.into_body(), 1_000_000).await.unwrap();
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
    assert_eq!(zip.len(), 8);
    for dir in ["旅行/", "旅行/day1/", "旅行/空目录/"] {
        assert!(zip.by_name(dir).unwrap().is_dir());
    }
    for (name, expected) in [
        ("旅行/day1/note.txt", "こんにちは"),
        ("旅行/day1/bad_name.txt", "safe"),
        ("旅行/empty.txt", ""),
        ("same.txt", "first"),
        ("SAME (1).txt", "second"),
    ] {
        let mut actual = String::new();
        zip.by_name(name)
            .unwrap()
            .read_to_string(&mut actual)
            .unwrap();
        assert_eq!(actual, expected);
    }
    assert!(zip.by_name("旅行/day1/gone.txt").is_err());
}

#[tokio::test]
async fn downloads_enforce_session_permissions_and_live_selection() {
    let web = Web::new().await;
    let vault = &web.vault;
    let file = vault
        .create_text_file("private.txt", None, "data")
        .await
        .unwrap();
    let selection = json!({"file_ids":[file.id]});
    let req = Request::post("/api/downloads").header("content-type", "application/json");
    assert_eq!(
        web.send(req, Body::from(selection.to_string()))
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        web.prepare(json!({}), false).await.status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        web.prepare(json!({"file_ids":[file.id, "missing"]}), false)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    let url = web.ready(selection.clone(), false, &file.name).await;
    let other = vault.create_lan_session("127.0.0.2".into());
    for req in [
        Request::get(&url),
        Request::get(&url).header("cookie", format!("rv_session={other}")),
    ] {
        assert_eq!(
            web.send(req, Body::empty()).await.status(),
            StatusCode::UNAUTHORIZED
        );
    }
    vault
        .update_config(VaultConfig {
            lan_read_only: true,
            ..vault.config()
        })
        .unwrap();
    assert_eq!(
        web.prepare(selection.clone(), false).await.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        web.send(web.get(&url), Body::empty()).await.status(),
        StatusCode::FORBIDDEN
    );
    let preview = web
        .send(
            web.get(&format!("/api/files/{}/stream", file.id)),
            Body::empty(),
        )
        .await;
    assert_eq!(preview.headers()["content-disposition"], "inline");
    vault
        .update_config(VaultConfig {
            lan_read_only: false,
            ..vault.config()
        })
        .unwrap();
    let url = web.ready(selection.clone(), false, &file.name).await;
    let fallback = web.ready(selection.clone(), true, &file.name).await;
    vault.delete_file(&file.id).await.unwrap();
    assert_eq!(
        web.prepare(selection, false).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        web.send(web.get(&url), Body::empty()).await.status(),
        StatusCode::NOT_FOUND
    );
    vault.revoke_lan_session(&web.token);
    assert_eq!(
        web.send(Request::get(&fallback), Body::empty())
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn incomplete_source_aborts_both_downloads_instead_of_returning_partial_success() {
    let web = Web::new().await;
    let folder = web.vault.create_folder("broken", None).await.unwrap();
    let file = web
        .vault
        .import_from_reader(
            Cursor::new(vec![15; 700_000]),
            "test.bin",
            Some(folder.id.clone()),
            None,
        )
        .await
        .unwrap();
    let blob = web
        .dir
        .path()
        .join("blobs")
        .join(format!("{}.vblob", file.blob_id));
    let f = std::fs::OpenOptions::new().write(true).open(blob).unwrap();
    f.set_len(f.metadata().unwrap().len() - 1).unwrap();
    drop(f);
    for (selection, name) in [
        (json!({"file_ids": [file.id]}), "test.bin"),
        (json!({"folder_ids": [folder.id]}), "broken.zip"),
    ] {
        let url = web.ready(selection, false, name).await;
        let response = web.send(web.get(&url), Body::empty()).await;
        assert!(
            response.status().is_server_error()
                || to_bytes(response.into_body(), 2_000_000).await.is_err()
        );
    }
}

#[tokio::test]
async fn file_and_zip_streams_stop_after_readonly_or_session_revocation() {
    let web = Web::new().await;
    let vault = &web.vault;
    let dir = vault.create_folder("folder", None).await.unwrap();
    let file = vault
        .import_from_reader(
            Cursor::new(vec![42; 4_000_000]),
            "image.bin",
            Some(dir.id.clone()),
            None,
        )
        .await
        .unwrap();
    let url = web
        .ready(json!({"file_ids":[file.id]}), false, &file.name)
        .await;
    let mut raw = web
        .send(web.get(&url), Body::empty())
        .await
        .into_body()
        .into_data_stream();
    assert!(!raw.next().await.unwrap().unwrap().is_empty());
    vault
        .update_config(VaultConfig {
            lan_read_only: true,
            ..vault.config()
        })
        .unwrap();
    assert!(raw.next().await.is_none_or(|v| v.is_err()));
    vault
        .update_config(VaultConfig {
            lan_read_only: false,
            ..vault.config()
        })
        .unwrap();
    let url = web
        .ready(json!({"folder_ids":[dir.id]}), false, "folder.zip")
        .await;
    let mut zip = web
        .send(web.get(&url), Body::empty())
        .await
        .into_body()
        .into_data_stream();
    assert!(!zip.next().await.unwrap().unwrap().is_empty());
    vault.revoke_lan_session(&web.token);
    assert!(zip.next().await.unwrap().is_err());
}
