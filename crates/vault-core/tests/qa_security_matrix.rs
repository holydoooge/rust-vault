//! Comprehensive QA Security, API Contract, Edge-Case & Recycle-Bin Invariant Test Matrix.
//! Covers:
//!  1. Complete LAN HTTP API authentication matrix (unauthenticated 401 / locked 423)
//!  2. Complete LAN Read-Only enforcement matrix (mutating routes 403 / read routes allowed)
//!  3. HTTP HEAD & Range streaming edge cases (200, 206, suffix range, 416, 0-byte empty file)
//!  4. LocalMediaServer ticket scoping & immediate lock revocation
//!  5. Path traversal, invalid filenames & multipart traversal sanitization
//!  6. Recycle Bin defense-in-depth invariants (cannot purge active, cannot mutate trashed,
//!     cannot move/create into trashed parent, orphaned parent restore fallback, zero blob leaks)
//!  7. Session logout revocation & remote unlock policy toggle

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Method, Request, StatusCode};
use std::io::Cursor;
use std::net::SocketAddr;
use std::slice::from_ref;
use tempfile::TempDir;
use tower::ServiceExt;
use vault_core::models::{KdfParams, VaultConfig};
use vault_core::server::{build_lan_router, LocalMediaServer};
use vault_core::vault::VaultManager;

fn fast_kdf() -> KdfParams {
    KdfParams {
        algorithm: "argon2id".to_string(),
        m_cost_kib: 8 * 1024,
        t_cost: 1,
        p_cost: 1,
    }
}

async fn login_lan(
    app: &axum::Router,
    peer: SocketAddr,
    password: &str,
) -> (StatusCode, Option<String>) {
    let mut req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header("content-type", "application/json")
        .body(Body::from(format!(r#"{{"password":"{password}"}}"#)))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(peer));
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let cookie = resp
        .headers()
        .get("set-cookie")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap().to_string());
    (status, cookie)
}

fn make_req(
    method: Method,
    uri: &str,
    cookie: Option<&str>,
    body: Option<&str>,
    peer: SocketAddr,
) -> Request<Body> {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(c) = cookie {
        builder = builder.header("cookie", c);
    }
    let req_body = if let Some(b) = body {
        builder = builder.header("content-type", "application/json");
        Body::from(b.to_string())
    } else {
        Body::empty()
    };
    let mut req = builder.body(req_body).unwrap();
    req.extensions_mut().insert(ConnectInfo(peer));
    req
}

#[tokio::test]
async fn qa_lan_auth_locked_and_readonly_full_matrix() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("QaMaster#2026").await.unwrap();

    let folder = vault.create_folder("ActiveDir", None).await.unwrap();
    let note = vault
        .create_text_file("note.md", Some(folder.id.clone()), "# Secret")
        .await
        .unwrap();

    // Save a tiny valid JPEG thumbnail so GET /thumb returns 200
    vault
        .save_thumbnail(&note.id, vec![0xFF, 0xD8, 0xFF, 0xD9])
        .await
        .unwrap();

    // Also create a trashed file & folder for trash endpoints
    let tf = vault.create_folder("TrashedDir", None).await.unwrap();
    let tfile = vault
        .create_text_file("trash_me.txt", None, "bye")
        .await
        .unwrap();
    vault.delete_file(&tfile.id).await.unwrap();
    vault.delete_folder(&tf.id).await.unwrap();

    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "192.168.10.22:50000".parse().unwrap();

    // All protected endpoints
    let protected_routes: Vec<(Method, String, Option<&str>)> = vec![
        (Method::GET, "/api/names/repairs".into(), None),
        (
            Method::POST,
            "/api/batch/rename/preview".into(),
            Some(r#"{"changes":[]}"#),
        ),
        (Method::POST, "/api/duplicates/qa".into(), None),
        (Method::POST, "/api/duplicates/qa/similar".into(), None),
        (
            Method::POST,
            "/api/duplicates/review/state".into(),
            Some(r#"{"revision":0,"file_ids":[]}"#),
        ),
        (Method::GET, "/api/space".into(), None),
        (Method::GET, "/api/duplicates/qa".into(), None),
        (Method::DELETE, "/api/duplicates/qa".into(), None),
        (Method::GET, "/api/list".into(), None),
        (Method::POST, "/api/folders".into(), Some(r#"{"name":"x"}"#)),
        (
            Method::PATCH,
            format!("/api/folders/{}", folder.id),
            Some(r#"{"name":"y"}"#),
        ),
        (Method::DELETE, format!("/api/folders/{}", folder.id), None),
        (
            Method::POST,
            "/api/files/text".into(),
            Some(r#"{"name":"a.txt","content":"hi"}"#),
        ),
        (Method::GET, format!("/api/files/{}/text", note.id), None),
        (
            Method::PUT,
            format!("/api/files/{}/text", note.id),
            Some(r#"{"content":"mod"}"#),
        ),
        (
            Method::PATCH,
            format!("/api/files/{}", note.id),
            Some(r#"{"name":"z.md"}"#),
        ),
        (Method::DELETE, format!("/api/files/{}", note.id), None),
        (
            Method::DELETE,
            format!("/api/files/{}?revision=0", note.id),
            None,
        ),
        (Method::GET, format!("/api/files/{}/stream", note.id), None),
        (Method::GET, format!("/api/files/{}/details", note.id), None),
        (Method::GET, format!("/api/files/{}/thumb", note.id), None),
        (
            Method::PUT,
            format!("/api/files/{}/thumb", note.id),
            Some("raw"),
        ),
        (Method::GET, "/api/trash".into(), None),
        (Method::DELETE, "/api/trash".into(), None),
        (
            Method::POST,
            format!("/api/trash/files/{}/restore", tfile.id),
            None,
        ),
        (
            Method::DELETE,
            format!("/api/trash/files/{}", tfile.id),
            None,
        ),
        (
            Method::POST,
            format!("/api/trash/folders/{}/restore", tf.id),
            None,
        ),
        (
            Method::DELETE,
            format!("/api/trash/folders/{}", tf.id),
            None,
        ),
        (
            Method::POST,
            "/api/batch/move".into(),
            Some(r#"{"file_ids":[],"folder_id":null}"#),
        ),
        (
            Method::POST,
            "/api/batch/rename".into(),
            Some(r#"{"changes":[],"repair":false}"#),
        ),
        (
            Method::POST,
            "/api/duplicates/qa/trash".into(),
            Some(r#"{"revision":0,"groups":[]}"#),
        ),
        (
            Method::POST,
            "/api/batch/delete".into(),
            Some(r#"{"file_ids":[],"folder_ids":[]}"#),
        ),
        (
            Method::POST,
            "/api/trash/batch/restore".into(),
            Some(r#"{"file_ids":[],"folder_ids":[]}"#),
        ),
        (
            Method::POST,
            "/api/trash/batch/purge".into(),
            Some(r#"{"file_ids":[],"folder_ids":[]}"#),
        ),
        (Method::POST, "/api/lock".into(), None),
    ];

    // 1. Unauthenticated (no cookie & forged cookie) -> ALL must return 401
    for (method, uri, body) in &protected_routes {
        let resp = app
            .clone()
            .oneshot(make_req(method.clone(), uri, None, *body, peer))
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::UNAUTHORIZED,
            "Expected 401 without cookie for {method} {uri}"
        );

        let resp_bad = app
            .clone()
            .oneshot(make_req(
                method.clone(),
                uri,
                Some("rv_session=forged_invalid_token"),
                *body,
                peer,
            ))
            .await
            .unwrap();
        assert_eq!(
            resp_bad.status(),
            StatusCode::UNAUTHORIZED,
            "Expected 401 with forged cookie for {method} {uri}"
        );
    }

    // Also verify multipart upload without cookie -> 401
    let boundary = "----QABOUND";
    let mp_body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"x.txt\"\r\n\r\nhi\r\n--{boundary}--\r\n"
    );
    let mut mp_req = Request::builder()
        .method(Method::POST)
        .uri("/api/files/upload")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(mp_body.clone()))
        .unwrap();
    mp_req.extensions_mut().insert(ConnectInfo(peer));
    let mp_resp = app.clone().oneshot(mp_req).await.unwrap();
    assert_eq!(mp_resp.status(), StatusCode::UNAUTHORIZED);

    // 2. Login & switch to LAN Read-Only mode -> ALL mutating routes MUST return 403, reads MUST pass!
    let (st, cookie) = login_lan(&app, peer, "QaMaster#2026").await;
    assert_eq!(st, StatusCode::OK);
    let session = cookie.unwrap();

    vault
        .update_config(VaultConfig {
            lan_read_only: true,
            ..Default::default()
        })
        .unwrap();

    let mutating_routes: Vec<(Method, String, Option<&str>)> = vec![
        (Method::POST, "/api/folders".into(), Some(r#"{"name":"x"}"#)),
        (
            Method::PATCH,
            format!("/api/folders/{}", folder.id),
            Some(r#"{"name":"y"}"#),
        ),
        (Method::DELETE, format!("/api/folders/{}", folder.id), None),
        (
            Method::POST,
            "/api/files/text".into(),
            Some(r#"{"name":"a.txt","content":"hi"}"#),
        ),
        (
            Method::PUT,
            format!("/api/files/{}/text", note.id),
            Some(r#"{"content":"mod"}"#),
        ),
        (
            Method::PATCH,
            format!("/api/files/{}", note.id),
            Some(r#"{"name":"z.md"}"#),
        ),
        (Method::DELETE, format!("/api/files/{}", note.id), None),
        (
            Method::DELETE,
            format!("/api/files/{}?revision=0", note.id),
            None,
        ),
        (
            Method::PUT,
            format!("/api/files/{}/thumb", note.id),
            Some("raw"),
        ),
        (Method::DELETE, "/api/trash".into(), None),
        (
            Method::POST,
            format!("/api/trash/files/{}/restore", tfile.id),
            None,
        ),
        (
            Method::DELETE,
            format!("/api/trash/files/{}", tfile.id),
            None,
        ),
        (
            Method::POST,
            format!("/api/trash/folders/{}/restore", tf.id),
            None,
        ),
        (
            Method::DELETE,
            format!("/api/trash/folders/{}", tf.id),
            None,
        ),
        (
            Method::POST,
            "/api/batch/move".into(),
            Some(r#"{"file_ids":[],"folder_id":null}"#),
        ),
        (
            Method::POST,
            "/api/batch/rename".into(),
            Some(r#"{"changes":[],"repair":false}"#),
        ),
        (
            Method::POST,
            "/api/duplicates/qa/trash".into(),
            Some(r#"{"revision":0,"groups":[]}"#),
        ),
        (
            Method::POST,
            "/api/batch/delete".into(),
            Some(r#"{"file_ids":[],"folder_ids":[]}"#),
        ),
        (
            Method::POST,
            "/api/trash/batch/restore".into(),
            Some(r#"{"file_ids":[],"folder_ids":[]}"#),
        ),
        (
            Method::POST,
            "/api/trash/batch/purge".into(),
            Some(r#"{"file_ids":[],"folder_ids":[]}"#),
        ),
    ];

    for (method, uri, body) in &mutating_routes {
        let resp = app
            .clone()
            .oneshot(make_req(method.clone(), uri, Some(&session), *body, peer))
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "Expected 403 in read-only mode for {method} {uri}"
        );
    }

    // Multipart upload in read-only mode -> 403
    let mut mp_ro = Request::builder()
        .method(Method::POST)
        .uri("/api/files/upload")
        .header("cookie", &session)
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(mp_body.clone()))
        .unwrap();
    mp_ro.extensions_mut().insert(ConnectInfo(peer));
    assert_eq!(
        app.clone().oneshot(mp_ro).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );

    // Read-only allowed endpoints MUST still return 200 OK
    let review = app
        .clone()
        .oneshot(make_req(
            Method::POST,
            "/api/duplicates/review/state",
            Some(&session),
            Some(r#"{"revision":0,"file_ids":[]}"#),
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(review.status(), StatusCode::OK);
    assert!(review.headers()["cache-control"]
        .to_str()
        .unwrap()
        .contains("no-store"));
    let deep = app
        .clone()
        .oneshot(make_req(
            Method::POST,
            "/api/duplicates/qa/similar",
            Some(&session),
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(deep.status(), StatusCode::OK);
    assert!(deep.headers()["cache-control"]
        .to_str()
        .unwrap()
        .contains("no-store"));
    for uri in [
        "/api/space".to_string(),
        "/api/names/repairs".to_string(),
        "/api/duplicates/qa".to_string(),
        "/api/list".to_string(),
        format!("/api/files/{}/text", note.id),
        format!("/api/files/{}/stream", note.id),
        format!("/api/files/{}/details", note.id),
        format!("/api/files/{}/thumb", note.id),
        "/api/trash".to_string(),
    ] {
        let resp = app
            .clone()
            .oneshot(make_req(Method::GET, &uri, Some(&session), None, peer))
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "Read route {uri} should succeed in read-only mode"
        );
        assert!(resp
            .headers()
            .get("cache-control")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("no-store"));
    }

    // 3. Logout immediately revokes the session cookie
    let logout_resp = app
        .clone()
        .oneshot(make_req(
            Method::POST,
            "/api/auth/logout",
            Some(&session),
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(logout_resp.status(), StatusCode::OK);
    let after_logout = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            "/api/list",
            Some(&session),
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(after_logout.status(), StatusCode::UNAUTHORIZED);

    // 4. Re-login, then lock vault -> all protected routes must return 423 LOCKED
    let (_, cookie2) = login_lan(&app, peer, "QaMaster#2026").await;
    let session2 = cookie2.unwrap();
    vault.lock();

    for (method, uri, body) in &protected_routes {
        let resp = app
            .clone()
            .oneshot(make_req(method.clone(), uri, Some(&session2), *body, peer))
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::LOCKED,
            "Expected 423 when locked for {method} {uri}"
        );
    }

    // 5. With remote login enabled only the calling browser can access files.
    let (st_locked, _) = login_lan(&app, peer, "QaMaster#2026").await;
    assert_eq!(st_locked, StatusCode::LOCKED);

    vault
        .update_config(VaultConfig {
            allow_lan_unlock: true,
            ..Default::default()
        })
        .unwrap();
    let (st_remote, cookie_remote) = login_lan(&app, peer, "QaMaster#2026").await;
    assert_eq!(st_remote, StatusCode::OK);
    assert!(!vault.is_unlocked());
    assert!(vault.status().stats.is_none());
    assert!(vault.list_contents(None, None, None).is_err());
    let list = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            "/api/list",
            cookie_remote.as_deref(),
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(list.status(), StatusCode::OK);
}

#[tokio::test]
async fn qa_lan_login_never_opens_desktop_and_locks_are_client_local() {
    use vault_core::error::VaultError;
    use vault_core::models::VaultLockState;
    let dir = TempDir::new().unwrap();
    let desktop = VaultManager::new(dir.path().to_path_buf()).unwrap();
    desktop.set_kdf_override(fast_kdf());
    let password = "session-test";
    desktop.init_vault(password).await.unwrap();
    desktop
        .update_config(VaultConfig {
            allow_lan_unlock: true,
            ..Default::default()
        })
        .unwrap();
    let file = desktop
        .create_text_file("sample.txt", None, "example")
        .await
        .unwrap();
    let old_ticket = desktop.issue_stream_ticket(&file.id).unwrap();
    desktop.lock_desktop();
    let app = build_lan_router(desktop.clone());
    let peer = "127.0.0.1:1234".parse().unwrap();
    let request = |method, path: &str, cookie: Option<&str>| {
        app.clone()
            .oneshot(make_req(method, path, cookie, None, peer))
    };
    let status = |cookie: Option<&str>| {
        let response = request(Method::GET, "/api/auth/status", cookie);
        async move {
            let data = axum::body::to_bytes(response.await.unwrap().into_body(), 8192)
                .await
                .unwrap();
            serde_json::from_slice::<serde_json::Value>(&data).unwrap()
        }
    };
    assert_eq!(
        login_lan(&app, peer, "incorrect").await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(desktop.active_lan_session_count(), 0);
    let phone = login_lan(&app, peer, password).await.1.unwrap();
    let phone_status = status(Some(&phone)).await;
    assert_eq!(phone_status["authenticated"], true);
    assert_eq!(phone_status["unlocked"], true);
    assert_eq!(status(None).await["unlocked"], false);
    let locked = desktop.status();
    assert_eq!(locked.state, VaultLockState::Locked);
    assert!(locked.stats.is_none() && locked.idle_remaining_secs.is_none());
    assert!(matches!(
        desktop.list_contents(None, None, None),
        Err(VaultError::Locked)
    ));
    assert!(matches!(
        desktop.read_text_file(&file.id).await,
        Err(VaultError::Locked)
    ));
    assert!(matches!(
        desktop.create_folder("no", None).await,
        Err(VaultError::Locked)
    ));
    assert!(matches!(
        desktop.read_thumbnail_bytes(&file.id).await,
        Err(VaultError::Locked)
    ));
    assert!(matches!(
        desktop.space_usage().await,
        Err(VaultError::Locked)
    ));
    assert!(matches!(
        desktop.issue_stream_ticket(&file.id),
        Err(VaultError::Locked)
    ));
    assert!(!desktop.validate_stream_ticket(&old_ticket, &file.id));
    assert!(matches!(
        desktop.unlock("incorrect").await,
        Err(VaultError::InvalidPassword)
    ));
    assert_eq!(desktop.status().state, VaultLockState::Locked);

    let url = format!("/api/files/{}/stream", file.id);
    let get_ticket = format!("/api/files/{}/ticket", file.id);
    let issued = request(Method::POST, &get_ticket, Some(&phone))
        .await
        .unwrap();
    let bytes = axum::body::to_bytes(issued.into_body(), 8192)
        .await
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let token = json["ticket"].as_str().unwrap();
    let stream = format!("{url}?ticket={token}");
    assert!(!desktop.validate_stream_ticket(token, &file.id));
    assert_eq!(
        request(Method::GET, &stream, None).await.unwrap().status(),
        StatusCode::OK
    );
    let add = app
        .clone()
        .oneshot(make_req(
            Method::POST,
            "/api/files/text",
            Some(&phone),
            Some(r#"{"name":"phone.txt","content":"from phone"}"#),
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(add.status(), StatusCode::OK);
    let second = login_lan(&app, peer, password).await.1.unwrap();
    assert!(!desktop.is_unlocked());
    desktop.unlock(password).await.unwrap();
    assert_eq!(
        desktop.list_contents(None, None, None).unwrap().files.len(),
        2
    );
    let local = desktop.issue_stream_ticket(&file.id).unwrap();
    assert!(!desktop.validate_stream_ticket(&old_ticket, &file.id));
    desktop.lock_desktop();
    assert!(!desktop.validate_stream_ticket(&local, &file.id));
    let media = request(Method::GET, &stream, None).await.unwrap();
    assert_eq!(
        axum::body::to_bytes(media.into_body(), 128)
            .await
            .unwrap()
            .as_ref(),
        b"example"
    );
    assert_eq!(
        request(Method::GET, &url, Some(&second))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    desktop.unlock(password).await.unwrap();
    let local = desktop.issue_stream_ticket(&file.id).unwrap();
    desktop
        .update_config(VaultConfig {
            lan_read_only: true,
            ..Default::default()
        })
        .unwrap();
    // A read-only client may still lock its own session, but no other session.
    let in_flight = request(Method::GET, &stream, None).await.unwrap();
    let locked = request(Method::POST, "/api/lock", Some(&phone))
        .await
        .unwrap();
    assert_eq!(locked.status(), StatusCode::OK);
    assert!(locked.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .contains("Max-Age=0"));
    assert!(axum::body::to_bytes(in_flight.into_body(), 128)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(status(Some(&phone)).await["authenticated"], false);
    assert_eq!(
        request(Method::GET, &stream, None).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(status(Some(&second)).await["authenticated"], true);
    assert!(desktop.validate_stream_ticket(&local, &file.id));
    assert!(desktop.is_unlocked());
    desktop.lock_desktop();
    assert_eq!(login_lan(&app, peer, password).await.0, StatusCode::LOCKED);
    assert_eq!(status(None).await["can_login"], false);
    assert_eq!(status(Some(&second)).await["authenticated"], true);
    assert_eq!(
        request(Method::POST, "/api/auth/logout", Some(&second))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(desktop.active_lan_session_count(), 0);
    assert_eq!(
        request(Method::GET, &url, Some(&second))
            .await
            .unwrap()
            .status(),
        StatusCode::LOCKED
    );
}

#[tokio::test]
async fn qa_lan_session_lifetime_password_change_stop_and_directory_switch() {
    use vault_core::server::LanServerController;
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    let desktop = VaultManager::new(a.path().to_owned()).unwrap();
    desktop.set_kdf_override(fast_kdf());
    desktop.init_vault("test-account").await.unwrap();
    desktop
        .update_config(VaultConfig {
            allow_lan_unlock: true,
            ..Default::default()
        })
        .unwrap();
    let app = build_lan_router(desktop.clone());
    let peer = "127.0.0.1:1234".parse().unwrap();
    let login = |password: &'static str| login_lan(&app, peer, password);
    let list = |cookie: &str| {
        app.clone()
            .oneshot(make_req(Method::GET, "/api/list", Some(cookie), None, peer))
    };
    let phone = login("test-account").await.1.unwrap();
    desktop
        .change_password("test-account", "new-test-account")
        .await
        .unwrap();
    assert_eq!(
        list(&phone).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert!(desktop.is_unlocked());
    let recovery = desktop.generate_recovery_key().await.unwrap();
    desktop.lock_desktop();
    let phone = login("new-test-account").await.1.unwrap();
    assert!(desktop.generate_recovery_key().await.is_err());
    assert!(desktop.revoke_recovery_key().await.is_err());
    desktop
        .reset_password_with_recovery(&recovery.recovery_key, "recovered-account", None)
        .await
        .unwrap();
    assert!(desktop.is_unlocked());
    assert_eq!(
        list(&phone).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    desktop.lock_desktop();
    let phone = login("recovered-account").await.1.unwrap();
    LanServerController::new(desktop.clone()).stop();
    assert_eq!(list(&phone).await.unwrap().status(), StatusCode::LOCKED);
    let second = login("recovered-account").await.1.unwrap();
    desktop.reload_directory(b.path().to_owned()).unwrap();
    desktop.init_vault("other-vault").await.unwrap();
    assert_eq!(
        list(&second).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(desktop.active_lan_session_count(), 0);
    desktop.reload_directory(a.path().to_owned()).unwrap();
    assert!(desktop.config().allow_lan_unlock);
    assert!(!desktop.is_unlocked());
    desktop.unlock("recovered-account").await.unwrap();
    assert_eq!(
        list(&second).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn qa_head_range_streaming_empty_file_and_local_ticket_isolation() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("StreamPass#2026").await.unwrap();

    // 1. Multi-chunk binary file (320 KiB) & 0-byte empty file
    let payload: Vec<u8> = (0..327_680).map(|i| ((i * 17 + 3) % 251) as u8).collect();
    let bin = vault
        .import_from_reader(Cursor::new(payload.clone()), "sample.mp4", None, None)
        .await
        .unwrap();
    let empty_txt = vault.create_text_file("empty.txt", None, "").await.unwrap();
    assert_eq!(vault.read_text_file(&empty_txt.id).await.unwrap(), "");

    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "192.168.1.44:12345".parse().unwrap();
    let (_, cookie) = login_lan(&app, peer, "StreamPass#2026").await;
    let session = cookie.unwrap();

    // 2. HEAD full stream -> 200 OK, Content-Length == 327680, Accept-Ranges == bytes, empty body
    let mut head_full = make_req(
        Method::HEAD,
        &format!("/api/files/{}/stream", bin.id),
        Some(&session),
        None,
        peer,
    );
    head_full.extensions_mut().insert(ConnectInfo(peer));
    let resp_hf = app.clone().oneshot(head_full).await.unwrap();
    assert_eq!(resp_hf.status(), StatusCode::OK);
    assert_eq!(resp_hf.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(resp_hf.headers().get("content-length").unwrap(), "327680");
    let hf_body = axum::body::to_bytes(resp_hf.into_body(), usize::MAX)
        .await
        .unwrap();
    assert!(hf_body.is_empty());

    // 3. HEAD with Range -> 206 Partial Content, Content-Range, Content-Length == 1000, empty body
    let mut head_rng = Request::builder()
        .method(Method::HEAD)
        .uri(format!("/api/files/{}/stream", bin.id))
        .header("cookie", &session)
        .header("range", "bytes=1000-1999")
        .body(Body::empty())
        .unwrap();
    head_rng.extensions_mut().insert(ConnectInfo(peer));
    let resp_hr = app.clone().oneshot(head_rng).await.unwrap();
    assert_eq!(resp_hr.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        resp_hr.headers().get("content-range").unwrap(),
        "bytes 1000-1999/327680"
    );
    assert_eq!(resp_hr.headers().get("content-length").unwrap(), "1000");
    assert!(axum::body::to_bytes(resp_hr.into_body(), usize::MAX)
        .await
        .unwrap()
        .is_empty());

    // 4. GET suffix range bytes=-128 -> exact last 128 bytes
    let mut suf_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/files/{}/stream", bin.id))
        .header("cookie", &session)
        .header("range", "bytes=-128")
        .body(Body::empty())
        .unwrap();
    suf_req.extensions_mut().insert(ConnectInfo(peer));
    let resp_suf = app.clone().oneshot(suf_req).await.unwrap();
    assert_eq!(resp_suf.status(), StatusCode::PARTIAL_CONTENT);
    let suf_bytes = axum::body::to_bytes(resp_suf.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(&suf_bytes[..], &payload[payload.len() - 128..]);

    // 5. Out-of-bounds range -> 416 RANGE_NOT_SATISFIABLE
    let mut oob_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/files/{}/stream", bin.id))
        .header("cookie", &session)
        .header("range", "bytes=9999999-")
        .body(Body::empty())
        .unwrap();
    oob_req.extensions_mut().insert(ConnectInfo(peer));
    let resp_oob = app.clone().oneshot(oob_req).await.unwrap();
    assert_eq!(resp_oob.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        resp_oob.headers().get("content-range").unwrap(),
        "bytes */327680"
    );

    // 6. 0-byte empty file streaming -> 200 OK with Content-Length: 0
    let resp_empty = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            &format!("/api/files/{}/stream", empty_txt.id),
            Some(&session),
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(resp_empty.status(), StatusCode::OK);
    assert_eq!(resp_empty.headers().get("content-length").unwrap(), "0");
    assert!(axum::body::to_bytes(resp_empty.into_body(), usize::MAX)
        .await
        .unwrap()
        .is_empty());

    // 7. LocalMediaServer ticket scoping & immediate lock invalidation
    let local_srv = LocalMediaServer::start(vault.clone()).await.unwrap();
    let ticket_bin = vault.issue_stream_ticket(&bin.id).unwrap();

    // Valid ticket works on its own file via real TCP loopback (HEAD + GET)
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    async fn send_local(port: u16, method: &str, path: &str) -> String {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let raw =
            format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        s.write_all(raw.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).await.unwrap();
        String::from_utf8_lossy(&buf).into_owned()
    }

    let head_local = send_local(
        local_srv.port,
        "HEAD",
        &format!("/local/files/{}/stream?ticket={ticket_bin}", bin.id),
    )
    .await;
    assert!(head_local.starts_with("HTTP/1.1 200 OK"));
    assert!(head_local
        .to_ascii_lowercase()
        .contains("content-length: 327680"));

    // Cross-file ticket MUST fail with 401 Unauthorized!
    let cross = send_local(
        local_srv.port,
        "GET",
        &format!("/local/files/{}/stream?ticket={ticket_bin}", empty_txt.id),
    )
    .await;
    assert!(cross.starts_with("HTTP/1.1 401"));

    // Locking vault immediately revokes local stream ticket!
    vault.lock();
    let after_lock = send_local(
        local_srv.port,
        "GET",
        &format!("/local/files/{}/stream?ticket={ticket_bin}", bin.id),
    )
    .await;
    assert!(after_lock.starts_with("HTTP/1.1 401"));
}

#[tokio::test]
async fn qa_input_validation_path_traversal_and_recycle_bin_invariants() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("Invariant#2026").await.unwrap();

    // 1. Invalid names & path traversal rejected everywhere
    let bad_names = [
        "",
        "   ",
        ".",
        "..",
        "../escape",
        "a/b",
        "a\\b",
        "bad\0name",
        &"x".repeat(300),
    ];
    for bad in bad_names {
        assert!(
            vault.create_folder(bad, None).await.is_err(),
            "create_folder should reject {bad:?}"
        );
        assert!(
            vault.create_text_file(bad, None, "hi").await.is_err(),
            "create_text_file should reject {bad:?}"
        );
    }

    // Multipart upload with traversal rel_path ("../../evil/payload.txt") stays strictly inside vault
    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "192.168.1.77:55555".parse().unwrap();
    let (_, cookie) = login_lan(&app, peer, "Invariant#2026").await;
    let session = cookie.unwrap();
    let boundary = "----TRAVBOUND";
    let mp = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"rel_path\"\r\n\r\n../../evil/payload.txt\r\n\
         --{boundary}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"ignored.txt\"\r\nContent-Type: text/plain\r\n\r\nsafe content\r\n\
         --{boundary}--\r\n"
    );
    let mut mp_req = Request::builder()
        .method(Method::POST)
        .uri("/api/files/upload")
        .header("cookie", &session)
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(mp))
        .unwrap();
    mp_req.extensions_mut().insert(ConnectInfo(peer));
    let mp_resp = app.clone().oneshot(mp_req).await.unwrap();
    assert_eq!(mp_resp.status(), StatusCode::OK);
    // Ensure no file escaped outside temp dir and folder is literally named "evil" inside index
    let listing = vault.list_contents(None, None, None).unwrap();
    assert!(listing.folders.iter().any(|f| f.name == "evil"));
    assert!(!listing.folders.iter().any(|f| f.name == ".."));

    // 2. Recycle Bin strict defense-in-depth invariants
    let parent = vault.create_folder("Parent", None).await.unwrap();
    let child = vault
        .create_folder("Child", Some(parent.id.clone()))
        .await
        .unwrap();
    let doc = vault
        .create_text_file("doc.md", Some(child.id.clone()), "important")
        .await
        .unwrap();
    let doc_thumb_entry = vault
        .save_thumbnail(&doc.id, vec![0xFF, 0xD8, 0xFF, 0xD9])
        .await
        .unwrap();
    let active_file = vault
        .create_text_file("stay.txt", None, "active")
        .await
        .unwrap();

    // CANNOT purge an active (non-trashed) file or folder!
    assert!(
        vault.purge_file(&active_file.id).await.is_err(),
        "purge_file must reject non-trashed active file!"
    );
    assert!(
        vault.purge_folder(&parent.id).await.is_err(),
        "purge_folder must reject non-trashed active folder!"
    );

    // Move parent (and child + doc) into Recycle Bin
    vault.delete_folder(&parent.id).await.unwrap();

    // CANNOT create subfolder, import file, or move active file INTO trashed folder!
    assert!(vault
        .create_folder("Sub", Some(parent.id.clone()))
        .await
        .is_err());
    assert!(vault
        .create_text_file("x.txt", Some(parent.id.clone()), "x")
        .await
        .is_err());
    assert!(vault
        .move_file(&active_file.id, Some(parent.id.clone()))
        .await
        .is_err());

    // CANNOT mutate trashed folder or trashed file (rename / update / move)!
    assert!(vault.rename_folder(&parent.id, "Renamed").await.is_err());
    assert!(vault.rename_file(&doc.id, "renamed.md").await.is_err());
    assert!(vault.update_text_file(&doc.id, "hacked").await.is_err());
    assert!(vault.move_file(&doc.id, None).await.is_err());

    // CAN still read-only preview trashed file!
    assert_eq!(vault.read_text_file(&doc.id).await.unwrap(), "important");

    // Test orphan restore fallback: trash separate file inside folder2, purge folder2's parent...
    let f2 = vault.create_folder("TempParent", None).await.unwrap();
    let f2_file = vault
        .create_text_file("rescue.txt", Some(f2.id.clone()), "rescue me")
        .await
        .unwrap();
    vault.delete_file(&f2_file.id).await.unwrap();
    vault.delete_folder(&f2.id).await.unwrap();
    // Restore f2_file while its parent f2 is still trashed -> must cleanly fall back to root!
    let restored = vault.restore_file(&f2_file.id).await.unwrap();
    assert_eq!(restored.folder_id, None);
    assert!(restored.deleted_at.is_none());

    // Purge `parent` -> must erase doc's `.vblob` AND its thumbnail `.vblob` on disk (zero orphans!)
    let doc_blob_path = vault.blobs_dir().join(format!("{}.vblob", doc.blob_id));
    let thumb_blob_path = vault.blobs_dir().join(format!(
        "{}.vblob",
        doc_thumb_entry.thumb_blob_id.as_ref().unwrap()
    ));
    assert!(doc_blob_path.exists());
    assert!(thumb_blob_path.exists());

    let purged_count = vault.purge_folder(&parent.id).await.unwrap();
    assert_eq!(purged_count, 1);
    assert!(
        !doc_blob_path.exists(),
        "data .vblob must be deleted on purge_folder"
    );
    assert!(
        !thumb_blob_path.exists(),
        "thumb .vblob must be deleted on purge_folder"
    );
}

#[tokio::test]
async fn qa_atomic_batch_operations_and_folder_export() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("BatchQa#2026").await.unwrap();

    let dir_a = vault.create_folder("DirA", None).await.unwrap();
    let dir_b = vault.create_folder("DirB", None).await.unwrap();
    let f1 = vault
        .create_text_file("dup.txt", None, "content-1")
        .await
        .unwrap();
    let f2 = vault
        .create_text_file("dup.txt", Some(dir_a.id.clone()), "content-2")
        .await
        .unwrap();
    let f3 = vault
        .create_text_file("third.md", None, "# Three")
        .await
        .unwrap();
    let f3_thumb = vault
        .save_thumbnail(&f3.id, vec![0xFF, 0xD8, 0xFF, 0xD9])
        .await
        .unwrap();

    // 1. Batch export with colliding filenames -> MUST auto-deduplicate instead of overwriting!
    let export_dir = TempDir::new().unwrap();
    let exported = vault
        .export_files_to_dir(
            &[f1.id.clone(), f2.id.clone(), f3.id.clone()],
            export_dir.path().to_path_buf(),
        )
        .await
        .unwrap();
    assert_eq!(exported, 3);
    assert_eq!(
        std::fs::read_to_string(export_dir.path().join("dup.txt")).unwrap(),
        "content-1"
    );
    assert_eq!(
        std::fs::read_to_string(export_dir.path().join("dup (1).txt")).unwrap(),
        "content-2"
    );
    assert_eq!(
        std::fs::read_to_string(export_dir.path().join("third.md")).unwrap(),
        "# Three"
    );

    // 2. Batch move f1 & f3 into DirB in a single atomic operation
    let moved = vault
        .batch_move_files(&[f1.id.clone(), f3.id.clone()], Some(dir_b.id.clone()))
        .await
        .unwrap();
    assert_eq!(moved, 2);
    let list_b = vault.list_contents(Some(&dir_b.id), None, None).unwrap();
    assert_eq!(list_b.files.len(), 2);

    // 3. Defense-in-depth: batch_purge_items MUST ignore active (non-trashed) items!
    let active_purge = vault
        .batch_purge_items(from_ref(&f1.id), from_ref(&dir_b.id))
        .await
        .unwrap();
    assert_eq!(
        active_purge, 0,
        "batch_purge_items must never delete active items"
    );
    assert_eq!(
        vault
            .list_contents(Some(&dir_b.id), None, None)
            .unwrap()
            .files
            .len(),
        2
    );

    // 4. Batch soft-delete DirA (contains f2) + f3
    let deleted = vault
        .batch_delete_items(from_ref(&f3.id), from_ref(&dir_a.id))
        .await
        .unwrap();
    assert!(deleted >= 3); // dir_a + f2 + f3
    let trash = vault.list_trash().unwrap();
    assert_eq!(trash.folders.len(), 1);
    assert_eq!(trash.files.len(), 1);
    assert_eq!(trash.total_trashed_files, 2);

    // Cannot batch move into trashed DirA!
    assert!(vault
        .batch_move_files(from_ref(&f1.id), Some(dir_a.id.clone()))
        .await
        .is_err());

    // 5. Batch restore DirA + f3 atomically
    let restored = vault
        .batch_restore_items(from_ref(&f3.id), from_ref(&dir_a.id))
        .await
        .unwrap();
    assert!(restored >= 3);
    assert_eq!(vault.list_trash().unwrap().total_trashed_files, 0);
    assert_eq!(
        vault
            .list_contents(Some(&dir_a.id), None, None)
            .unwrap()
            .files
            .len(),
        1
    );

    // 6. Batch delete again & batch purge -> verify zero orphan blobs & thumbs on disk!
    vault
        .batch_delete_items(from_ref(&f3.id), from_ref(&dir_a.id))
        .await
        .unwrap();
    let f2_blob = vault.blobs_dir().join(format!("{}.vblob", f2.blob_id));
    let f3_blob = vault.blobs_dir().join(format!("{}.vblob", f3.blob_id));
    let f3_thumb_blob = vault.blobs_dir().join(format!(
        "{}.vblob",
        f3_thumb.thumb_blob_id.as_ref().unwrap()
    ));
    assert!(f2_blob.exists() && f3_blob.exists() && f3_thumb_blob.exists());

    let purged = vault
        .batch_purge_items(from_ref(&f3.id), from_ref(&dir_a.id))
        .await
        .unwrap();
    assert!(purged >= 3);
    assert!(!f2_blob.exists(), "nested folder blob must be deleted");
    assert!(
        !f3_blob.exists(),
        "selected trashed file blob must be deleted"
    );
    assert!(
        !f3_thumb_blob.exists(),
        "selected trashed thumb blob must be deleted"
    );
    // f1 in DirB must remain completely untouched!
    assert_eq!(vault.read_text_file(&f1.id).await.unwrap(), "content-1");
}

#[tokio::test]
async fn qa_file_details_inspector_image_video_audio_text_and_pdf() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("DetailsQa#2026").await.unwrap();

    let sub = vault.create_folder("媒体素材", None).await.unwrap();

    // 1. Real 32-bit RGBA PNG (160x90 -> 16:9, 8 bit/ch, 32-bit bpp, has_alpha=true)
    let mut png_buf = Vec::new();
    {
        let img = image::RgbaImage::from_pixel(160, 90, image::Rgba([20, 180, 120, 200]));
        img.write_to(&mut Cursor::new(&mut png_buf), image::ImageFormat::Png)
            .unwrap();
    }
    let png_entry = vault
        .import_from_reader(
            Cursor::new(png_buf),
            "banner.png",
            Some(sub.id.clone()),
            None,
        )
        .await
        .unwrap();
    let png_details = vault.get_file_details(&png_entry.id).await.unwrap();
    assert_eq!(png_details.folder_path, "/媒体素材");
    assert_eq!(png_details.storage.cipher, "XChaCha20-Poly1305 AEAD");
    assert!(png_details.storage.sha256.is_some());
    let im = png_details
        .image
        .expect("PNG image metadata should be parsed");
    assert_eq!(im.format, "PNG");
    assert_eq!((im.width, im.height), (160, 90));
    assert_eq!(im.aspect_ratio, "16:9");
    assert_eq!(im.bit_depth_per_channel, Some(8));
    assert_eq!(im.bits_per_pixel, Some(32));
    assert!(im.has_alpha);

    // 2. Real 24-bit 48 kHz Stereo WAV PCM (1 second = 288,000 bytes)
    let mut wav = Vec::new();
    let data_len: u32 = 48_000 * 2 * 3;
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&2u16.to_le_bytes()); // Stereo
    wav.extend_from_slice(&48_000u32.to_le_bytes());
    wav.extend_from_slice(&data_len.to_le_bytes()); // byte_rate
    wav.extend_from_slice(&6u16.to_le_bytes()); // block_align
    wav.extend_from_slice(&24u16.to_le_bytes()); // 24-bit
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.resize(44 + data_len as usize, 0);

    let wav_entry = vault
        .import_from_reader(Cursor::new(wav), "master.wav", None, None)
        .await
        .unwrap();
    let wav_details = vault.get_file_details(&wav_entry.id).await.unwrap();
    let wm = wav_details
        .media
        .expect("WAV media metadata should be parsed");
    assert_eq!(wm.audio_tracks.len(), 1);
    assert_eq!(wm.audio_tracks[0].sample_rate_hz, Some(48_000));
    assert_eq!(wm.audio_tracks[0].channels, Some(2));
    assert_eq!(wm.audio_tracks[0].bit_depth, Some(24));
    assert!((wm.duration_secs.unwrap() - 1.0).abs() < 0.01);

    // 3. Real ISOBMFF MP4 box tree (H.264 High@L4.1 1920x1080 60fps + AAC-LC 48kHz Stereo)
    fn mp4_box(tag: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&((8 + payload.len()) as u32).to_be_bytes());
        out.extend_from_slice(tag);
        out.extend_from_slice(payload);
        out
    }
    let ftyp = mp4_box(b"ftyp", b"isom\x00\x00\x02\x00isommp42");
    let mut mvhd_pl = vec![0u8; 100];
    mvhd_pl[12..16].copy_from_slice(&1000u32.to_be_bytes()); // timescale = 1000
    mvhd_pl[16..20].copy_from_slice(&10_000u32.to_be_bytes()); // duration = 10s
    let mvhd = mp4_box(b"mvhd", &mvhd_pl);

    // Video track: H.264 avc1 + avcC (High=100 @ L4.1=41) + 1920x1080 + stts 60fps
    let mut v_mdhd = vec![0u8; 24];
    v_mdhd[12..16].copy_from_slice(&60_000u32.to_be_bytes());
    v_mdhd[16..20].copy_from_slice(&600_000u32.to_be_bytes());
    let mut v_hdlr = vec![0u8; 24];
    v_hdlr[8..12].copy_from_slice(b"vide");
    let avcc = mp4_box(b"avcC", &[1, 100, 0, 41, 0xFF, 0xE0, 0]);
    let mut avc1_pl = vec![0u8; 78];
    avc1_pl[24..26].copy_from_slice(&1920u16.to_be_bytes());
    avc1_pl[26..28].copy_from_slice(&1080u16.to_be_bytes());
    avc1_pl[74..76].copy_from_slice(&24u16.to_be_bytes());
    avc1_pl.extend_from_slice(&avcc);
    let mut v_stsd = vec![0u8; 8];
    v_stsd[7] = 1;
    v_stsd.extend_from_slice(&mp4_box(b"avc1", &avc1_pl));
    let mut v_stts = vec![0u8; 16];
    v_stts[7] = 1;
    v_stts[8..12].copy_from_slice(&600u32.to_be_bytes()); // 600 frames
    v_stts[12..16].copy_from_slice(&1000u32.to_be_bytes()); // delta 1000 -> 60000/1000 = 60 fps
    let v_stbl = mp4_box(
        b"stbl",
        &[mp4_box(b"stsd", &v_stsd), mp4_box(b"stts", &v_stts)].concat(),
    );
    let v_trak = mp4_box(
        b"trak",
        &mp4_box(
            b"mdia",
            &[
                mp4_box(b"mdhd", &v_mdhd),
                mp4_box(b"hdlr", &v_hdlr),
                mp4_box(b"minf", &v_stbl),
            ]
            .concat(),
        ),
    );

    // Audio track: mp4a + esds (AAC-LC=2, 48kHz index=3, Stereo=2)
    let mut a_mdhd = vec![0u8; 24];
    a_mdhd[12..16].copy_from_slice(&48_000u32.to_be_bytes());
    a_mdhd[16..20].copy_from_slice(&480_000u32.to_be_bytes());
    let mut a_hdlr = vec![0u8; 24];
    a_hdlr[8..12].copy_from_slice(b"soun");
    // AudioSpecificConfig: AOT=2 (00010), sr_idx=3 (0011), ch=2 (0010) -> 0x11, 0x90
    let esds = mp4_box(b"esds", &[0, 0, 0, 0, 0x05, 0x02, 0x11, 0x90]);
    let mut mp4a_pl = vec![0u8; 28];
    mp4a_pl[16..18].copy_from_slice(&2u16.to_be_bytes());
    mp4a_pl[24..28].copy_from_slice(&(48_000u32 << 16).to_be_bytes());
    mp4a_pl.extend_from_slice(&esds);
    let mut a_stsd = vec![0u8; 8];
    a_stsd[7] = 1;
    a_stsd.extend_from_slice(&mp4_box(b"mp4a", &mp4a_pl));
    let a_stbl = mp4_box(b"stbl", &mp4_box(b"stsd", &a_stsd));
    let a_trak = mp4_box(
        b"trak",
        &mp4_box(
            b"mdia",
            &[
                mp4_box(b"mdhd", &a_mdhd),
                mp4_box(b"hdlr", &a_hdlr),
                mp4_box(b"minf", &a_stbl),
            ]
            .concat(),
        ),
    );

    let moov = mp4_box(b"moov", &[mvhd, v_trak, a_trak].concat());
    let mp4_bytes = [ftyp, moov].concat();
    let mp4_entry = vault
        .import_from_reader(Cursor::new(mp4_bytes), "clip.mp4", None, None)
        .await
        .unwrap();
    let mp4_details = vault.get_file_details(&mp4_entry.id).await.unwrap();
    let mm = mp4_details
        .media
        .expect("MP4 media metadata should be parsed");
    assert_eq!(mm.duration_secs, Some(10.0));
    assert_eq!(mm.video_tracks.len(), 1);
    assert_eq!(mm.video_tracks[0].codec, "H.264 / AVC");
    assert_eq!(mm.video_tracks[0].profile.as_deref(), Some("High@L4.1"));
    assert_eq!(
        (mm.video_tracks[0].width, mm.video_tracks[0].height),
        (Some(1920), Some(1080))
    );
    assert_eq!(mm.video_tracks[0].fps, Some(60.0));
    assert_eq!(mm.video_tracks[0].bit_depth, Some(8));
    assert_eq!(mm.audio_tracks.len(), 1);
    assert_eq!(mm.audio_tracks[0].codec, "AAC-LC");
    assert_eq!(mm.audio_tracks[0].sample_rate_hz, Some(48_000));
    assert_eq!(mm.audio_tracks[0].channels, Some(2));

    // 4. Text & PDF inspection
    let txt_entry = vault
        .create_text_file("notes.md", None, "Line 1\r\nLine 2 hello world\r\n")
        .await
        .unwrap();
    let txt_details = vault.get_file_details(&txt_entry.id).await.unwrap();
    let tm = txt_details.text.expect("Text metadata should be parsed");
    assert_eq!(tm.encoding, "UTF-8");
    assert_eq!(tm.line_ending, "CRLF (Windows)");
    assert_eq!(tm.line_count, 2);

    let pdf_entry = vault
        .import_from_reader(
            Cursor::new(
                b"%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n"
                    .to_vec(),
            ),
            "doc.pdf",
            None,
            None,
        )
        .await
        .unwrap();
    let pdf_details = vault.get_file_details(&pdf_entry.id).await.unwrap();
    let pm = pdf_details.pdf.expect("PDF metadata should be parsed");
    assert_eq!(pm.version.as_deref(), Some("PDF 1.7"));
    assert_eq!(pm.page_count, Some(2));

    // 5. Inspecting a trashed file also works cleanly!
    vault.delete_file(&png_entry.id).await.unwrap();
    let trashed_details = vault.get_file_details(&png_entry.id).await.unwrap();
    assert!(trashed_details.entry.deleted_at.is_some());
    assert_eq!(trashed_details.image.unwrap().width, 160);
}

#[tokio::test]
async fn qa_browse_inside_trashed_folder_and_purge_single_nested_file() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("TrashDrill#2026").await.unwrap();

    let active_dir = vault.create_folder("ActiveDir", None).await.unwrap();
    let folder_a = vault.create_folder("FolderA", None).await.unwrap();
    let sub_b = vault
        .create_folder("SubB", Some(folder_a.id.clone()))
        .await
        .unwrap();

    let top_file = vault
        .create_text_file("top.txt", Some(folder_a.id.clone()), "top")
        .await
        .unwrap();
    let keep_file = vault
        .create_text_file("keep.txt", Some(sub_b.id.clone()), "keep me")
        .await
        .unwrap();
    let del_file = vault
        .create_text_file("delete_me.txt", Some(sub_b.id.clone()), "delete me")
        .await
        .unwrap();
    let batch_del_file = vault
        .create_text_file("batch_del.txt", Some(sub_b.id.clone()), "batch delete")
        .await
        .unwrap();

    // Soft-delete FolderA (cascades to SubB and all 4 files)
    let trashed_count = vault.delete_folder(&folder_a.id).await.unwrap();
    assert_eq!(trashed_count, 4);

    // 1. Trash root lists only FolderA with nested_files == 4
    let root_trash = vault.list_trash().unwrap();
    assert!(root_trash.breadcrumbs.is_empty());
    assert_eq!(root_trash.folders.len(), 1);
    assert_eq!(root_trash.folders[0].folder.id, folder_a.id);
    assert_eq!(root_trash.folders[0].nested_files, 4);
    assert!(root_trash.files.is_empty());

    // 2. Drill into FolderA -> breadcrumbs=[FolderA], folders=[SubB (3 files)], files=[top.txt]
    let inside_a = vault.list_trash_in_folder(Some(&folder_a.id)).unwrap();
    assert_eq!(inside_a.breadcrumbs.len(), 1);
    assert_eq!(inside_a.breadcrumbs[0].id, folder_a.id);
    assert_eq!(inside_a.folders.len(), 1);
    assert_eq!(inside_a.folders[0].folder.id, sub_b.id);
    assert_eq!(inside_a.folders[0].nested_files, 3);
    assert_eq!(inside_a.files.len(), 1);
    assert_eq!(inside_a.files[0].id, top_file.id);

    // 3. Drill into SubB -> breadcrumbs=[FolderA, SubB], files=[keep, delete_me, batch_del]
    let inside_b = vault.list_trash_in_folder(Some(&sub_b.id)).unwrap();
    assert_eq!(inside_b.breadcrumbs.len(), 2);
    assert_eq!(inside_b.breadcrumbs[0].id, folder_a.id);
    assert_eq!(inside_b.breadcrumbs[1].id, sub_b.id);
    assert!(inside_b.folders.is_empty());
    assert_eq!(inside_b.files.len(), 3);

    // Active folder must be rejected with NotFound in trash listing
    assert!(vault.list_trash_in_folder(Some(&active_dir.id)).is_err());

    // 4. Verify LAN HTTP API `GET /api/trash?folder_id=...`
    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "127.0.0.1:41234".parse().unwrap();
    let (status, cookie) = login_lan(&app, peer, "TrashDrill#2026").await;
    assert_eq!(status, StatusCode::OK);
    let cookie = cookie.unwrap();

    let resp = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            &format!("/api/trash?folder_id={}", sub_b.id),
            Some(&cookie),
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let parsed: vault_core::models::TrashListingResponse = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(parsed.breadcrumbs.len(), 2);
    assert_eq!(parsed.files.len(), 3);

    let bad_resp = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            &format!("/api/trash?folder_id={}", active_dir.id),
            Some(&cookie),
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), StatusCode::NOT_FOUND);

    // 5. Permanently delete ONLY `delete_me.txt` inside SubB -> its .vblob is destroyed, siblings & parents remain!
    let del_blob = vault
        .blobs_dir()
        .join(format!("{}.vblob", del_file.blob_id));
    let keep_blob = vault
        .blobs_dir()
        .join(format!("{}.vblob", keep_file.blob_id));
    assert!(del_blob.exists() && keep_blob.exists());

    vault.purge_file(&del_file.id).await.unwrap();
    assert!(
        !del_blob.exists(),
        "purged nested file blob must be deleted"
    );
    assert!(
        keep_blob.exists(),
        "sibling nested file blob must remain intact"
    );

    let root_after_single = vault.list_trash().unwrap();
    assert_eq!(root_after_single.folders[0].nested_files, 3);

    // 6. Batch purge ONLY `batch_del.txt` inside SubB
    let batch_blob = vault
        .blobs_dir()
        .join(format!("{}.vblob", batch_del_file.blob_id));
    vault
        .batch_purge_items(from_ref(&batch_del_file.id), &[])
        .await
        .unwrap();
    assert!(!batch_blob.exists());
    let inside_b_after = vault.list_trash_in_folder(Some(&sub_b.id)).unwrap();
    assert_eq!(inside_b_after.files.len(), 1);
    assert_eq!(inside_b_after.files[0].id, keep_file.id);

    // 7. Restore ONLY `keep.txt` -> safely restored to root `/` because parent SubB is still in Trash!
    vault.restore_file(&keep_file.id).await.unwrap();
    let root_active = vault.list_contents(None, None, None).unwrap();
    assert!(root_active.files.iter().any(|f| f.id == keep_file.id));
    assert_eq!(
        vault.read_text_file(&keep_file.id).await.unwrap(),
        "keep me"
    );

    // SubB is now empty in trash; purging empty SubB leaves FolderA & top.txt untouched
    let empty_sub = vault.list_trash_in_folder(Some(&sub_b.id)).unwrap();
    assert!(empty_sub.folders.is_empty() && empty_sub.files.is_empty());
    assert_eq!(empty_sub.breadcrumbs.len(), 2);

    vault.purge_folder(&sub_b.id).await.unwrap();
    let inside_a_final = vault.list_trash_in_folder(Some(&folder_a.id)).unwrap();
    assert!(inside_a_final.folders.is_empty());
    assert_eq!(inside_a_final.files.len(), 1);
    assert_eq!(inside_a_final.files[0].id, top_file.id);
}

#[tokio::test]
async fn qa_lan_http2_multi_cookie_and_bearer_ticket_fallback() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("WebUiAuth#2026").await.unwrap();

    let note = vault
        .create_text_file("hello.txt", None, "secret payload")
        .await
        .unwrap();
    let other = vault
        .create_text_file("other.txt", None, "other payload")
        .await
        .unwrap();
    let thumb_bytes = vec![0xFF, 0xD8, 0xFF, 0xD9];
    vault
        .save_thumbnail(&note.id, thumb_bytes.clone())
        .await
        .unwrap();

    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "192.168.1.8:54321".parse().unwrap();

    // 1. Login returns `ok: true`, `session_token`, and `SameSite=Lax` HttpOnly Secure cookie
    let mut login_req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"password":"WebUiAuth#2026"}"#))
        .unwrap();
    login_req.extensions_mut().insert(ConnectInfo(peer));
    let login_resp = app.clone().oneshot(login_req).await.unwrap();
    assert_eq!(login_resp.status(), StatusCode::OK);

    let set_cookie = login_resp
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("Secure"));
    assert!(set_cookie.contains("SameSite=Lax"));
    assert!(set_cookie.contains("Path=/"));

    let login_body = axum::body::to_bytes(login_resp.into_body(), 1024 * 64)
        .await
        .unwrap();
    let login_json: serde_json::Value = serde_json::from_slice(&login_body).unwrap();
    assert_eq!(login_json["ok"], true);
    let token = login_json["session_token"].as_str().unwrap().to_string();
    assert_eq!(token.len(), 64);

    // 2. HTTP/2 multi-`Cookie` headers: unrelated LAN port cookie + stale `rv_session` FIRST,
    //    valid `rv_session` in a LATER `cookie` header -> MUST authenticate with `cookie_authenticated: true`!
    let mut h2_status_req = Request::builder()
        .method(Method::GET)
        .uri("/api/auth/status")
        .header("cookie", "other_service_on_same_ip=abc")
        .header("cookie", "rv_session=stale_old_token")
        .header("cookie", format!("rv_session={token}; theme=dark"))
        .body(Body::empty())
        .unwrap();
    h2_status_req.extensions_mut().insert(ConnectInfo(peer));
    let h2_resp = app.clone().oneshot(h2_status_req).await.unwrap();
    assert_eq!(h2_resp.status(), StatusCode::OK);
    let h2_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(h2_resp.into_body(), 1024 * 64)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(h2_json["unlocked"], true);
    assert_eq!(h2_json["authenticated"], true);
    assert_eq!(h2_json["cookie_authenticated"], true);

    let mut h2_list_req = Request::builder()
        .method(Method::GET)
        .uri("/api/list")
        .header("cookie", "other_service_on_same_ip=abc")
        .header("cookie", format!("rv_session={token}"))
        .body(Body::empty())
        .unwrap();
    h2_list_req.extensions_mut().insert(ConnectInfo(peer));
    assert_eq!(
        app.clone().oneshot(h2_list_req).await.unwrap().status(),
        StatusCode::OK
    );

    // 3. Cookie-blocked client (NO Cookie header at all, ONLY `Authorization: Bearer <token>`)
    //    Works even in read-only LAN mode!
    vault
        .update_config(VaultConfig {
            lan_read_only: true,
            ..Default::default()
        })
        .unwrap();

    let mut bearer_status_req = Request::builder()
        .method(Method::GET)
        .uri("/api/auth/status")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    bearer_status_req.extensions_mut().insert(ConnectInfo(peer));
    let bearer_status_resp = app.clone().oneshot(bearer_status_req).await.unwrap();
    let bearer_status_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(bearer_status_resp.into_body(), 1024 * 64)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bearer_status_json["unlocked"], true);
    assert_eq!(bearer_status_json["authenticated"], true);
    assert_eq!(bearer_status_json["cookie_authenticated"], false);

    // Issue per-file LAN ticket via Bearer auth (allowed in read-only mode)
    let mut ticket_req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/files/{}/ticket", note.id))
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    ticket_req.extensions_mut().insert(ConnectInfo(peer));
    let ticket_resp = app.clone().oneshot(ticket_req).await.unwrap();
    assert_eq!(ticket_resp.status(), StatusCode::OK);
    let ticket_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(ticket_resp.into_body(), 1024 * 64)
            .await
            .unwrap(),
    )
    .unwrap();
    let lan_ticket = ticket_json["ticket"].as_str().unwrap().to_string();

    // Unauthenticated ticket request -> 401
    let mut unauth_ticket_req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/files/{}/ticket", note.id))
        .body(Body::empty())
        .unwrap();
    unauth_ticket_req.extensions_mut().insert(ConnectInfo(peer));
    assert_eq!(
        app.clone()
            .oneshot(unauth_ticket_req)
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    // Stream & thumb with ONLY `?ticket=...` (no Cookie, no Bearer) -> 200 OK with exact bytes
    let stream_resp = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            &format!("/api/files/{}/stream?ticket={lan_ticket}", note.id),
            None,
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(stream_resp.status(), StatusCode::OK);
    assert_eq!(
        axum::body::to_bytes(stream_resp.into_body(), 1024 * 64)
            .await
            .unwrap()
            .as_ref(),
        b"secret payload"
    );

    let thumb_resp = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            &format!("/api/files/{}/thumb?ticket={lan_ticket}", note.id),
            None,
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(thumb_resp.status(), StatusCode::OK);
    assert_eq!(
        axum::body::to_bytes(thumb_resp.into_body(), 1024 * 64)
            .await
            .unwrap()
            .as_ref(),
        thumb_bytes.as_slice()
    );

    // Cross-file ticket MUST fail with 401
    let cross_resp = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            &format!("/api/files/{}/stream?ticket={lan_ticket}", other.id),
            None,
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(cross_resp.status(), StatusCode::UNAUTHORIZED);

    // Desktop loopback ticket MUST NOT work on LAN routes, and LAN ticket MUST NOT work on Desktop loopback
    let desktop_ticket = vault.issue_stream_ticket(&note.id).unwrap();
    assert!(vault.validate_stream_ticket(&desktop_ticket, &note.id));
    assert!(!vault.validate_stream_ticket(&lan_ticket, &note.id));
    let desktop_on_lan = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            &format!("/api/files/{}/stream?ticket={desktop_ticket}", note.id),
            None,
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(desktop_on_lan.status(), StatusCode::UNAUTHORIZED);

    // 4. Logout via ONLY `Authorization: Bearer` revokes BOTH session & LAN ticket immediately,
    //    while keeping Desktop's local loopback ticket intact!
    let mut logout_req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/logout")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    logout_req.extensions_mut().insert(ConnectInfo(peer));
    assert_eq!(
        app.clone().oneshot(logout_req).await.unwrap().status(),
        StatusCode::OK
    );

    let mut after_logout_list = Request::builder()
        .method(Method::GET)
        .uri("/api/list")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    after_logout_list.extensions_mut().insert(ConnectInfo(peer));
    assert_eq!(
        app.clone()
            .oneshot(after_logout_list)
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    let after_logout_ticket = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            &format!("/api/files/{}/stream?ticket={lan_ticket}", note.id),
            None,
            None,
            peer,
        ))
        .await
        .unwrap();
    assert_eq!(after_logout_ticket.status(), StatusCode::UNAUTHORIZED);
    assert!(
        vault.validate_stream_ticket(&desktop_ticket, &note.id),
        "LAN logout must not break desktop local media ticket"
    );

    // 5. Locked vault returns 423 LOCKED on `/api/files/{id}/ticket`
    vault.lock();
    let mut locked_ticket_req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/files/{}/ticket", note.id))
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    locked_ticket_req.extensions_mut().insert(ConnectInfo(peer));
    assert_eq!(
        app.clone()
            .oneshot(locked_ticket_req)
            .await
            .unwrap()
            .status(),
        StatusCode::LOCKED
    );
}

#[tokio::test]
async fn qa_lan_upload_drag_drop_nested_and_empty_dirs() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("LanDrop#2026").await.unwrap();

    let inbox = vault.create_folder("Uploads", None).await.unwrap();
    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "127.0.0.1:45555".parse().unwrap();
    let (status, cookie) = login_lan(&app, peer, "LanDrop#2026").await;
    assert_eq!(status, StatusCode::OK);
    let cookie = cookie.unwrap();

    let boundary = "----RustVaultDropBoundary";
    let body = format!(
        "--{b}\r\nContent-Disposition: form-data; name=\"rel_path\"\r\n\r\nDroppedRoot/Sub/doc.txt\r\n\
         --{b}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"doc.txt\"\r\nContent-Type: text/plain\r\n\r\nhello from drop\r\n\
         --{b}\r\nContent-Disposition: form-data; name=\"empty_dir\"\r\n\r\nDroppedRoot/EmptySub\r\n\
         --{b}\r\nContent-Disposition: form-data; name=\"empty_dir\"\r\n\r\nPureEmptyDir\r\n\
         --{b}--\r\n",
        b = boundary
    );

    let mut req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/files/upload?folder_id={}", inbox.id))
        .header("cookie", &cookie)
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(body.clone()))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(peer));

    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let inbox_list = vault.list_contents(Some(&inbox.id), None, None).unwrap();
    assert_eq!(inbox_list.folders.len(), 2); // DroppedRoot + PureEmptyDir
    let dropped_root = inbox_list
        .folders
        .iter()
        .find(|f| f.name == "DroppedRoot")
        .unwrap();
    let root_children = vault
        .list_contents(Some(&dropped_root.id), None, None)
        .unwrap();
    assert_eq!(root_children.folders.len(), 2); // Sub + EmptySub
    let sub = root_children
        .folders
        .iter()
        .find(|f| f.name == "Sub")
        .unwrap();
    let sub_list = vault.list_contents(Some(&sub.id), None, None).unwrap();
    assert_eq!(sub_list.files.len(), 1);
    assert_eq!(sub_list.files[0].name, "doc.txt");
    assert_eq!(
        vault.read_text_file(&sub_list.files[0].id).await.unwrap(),
        "hello from drop"
    );

    // A subsequent import keeps its own tree. Paths within one upload share
    // a parent, including empty folders and repeated filenames.
    let mut repeat = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/files/upload?folder_id={}", inbox.id))
        .header("cookie", &cookie)
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(body))
        .unwrap();
    repeat.extensions_mut().insert(ConnectInfo(peer));
    assert_eq!(
        app.clone().oneshot(repeat).await.unwrap().status(),
        StatusCode::OK
    );
    let after = vault.list_contents(Some(&inbox.id), None, None).unwrap();
    assert_eq!(after.folders.len(), 4);
    let new_root = after
        .folders
        .iter()
        .find(|f| f.name == "DroppedRoot (1)")
        .unwrap();
    assert_ne!(new_root.id, dropped_root.id);
    assert!(after.folders.iter().any(|f| f.name == "PureEmptyDir (1)"));
    let new_tree = vault.list_contents(Some(&new_root.id), None, None).unwrap();
    assert_eq!(new_tree.folders.len(), 2);
    assert_eq!(
        vault
            .list_contents(Some(&sub.id), None, None)
            .unwrap()
            .files
            .len(),
        1
    );
}

#[tokio::test]
async fn qa_recursive_folder_and_mixed_export_preserves_tree_skips_trash_and_blocks_vault_dir() {
    let vault_tmp = TempDir::new().unwrap();
    let export_tmp = TempDir::new().unwrap();
    let vault = VaultManager::new(vault_tmp.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("ExportTree#2026").await.unwrap();

    // Build nested folder hierarchy: Project -> Docs (with active + trashed files), EmptySub, TrashedSub
    let project = vault.create_folder("Project", None).await.unwrap();
    let docs = vault
        .create_folder("Docs", Some(project.id.clone()))
        .await
        .unwrap();
    let _empty_sub = vault
        .create_folder("EmptySub", Some(project.id.clone()))
        .await
        .unwrap();
    let trashed_sub = vault
        .create_folder("TrashedSub", Some(project.id.clone()))
        .await
        .unwrap();

    let f_top = vault
        .create_text_file("index.md", Some(project.id.clone()), "project root content")
        .await
        .unwrap();
    let f_doc = vault
        .create_text_file("spec.txt", Some(docs.id.clone()), "nested spec body")
        .await
        .unwrap();
    let f_trashed = vault
        .create_text_file("old.txt", Some(docs.id.clone()), "should not export")
        .await
        .unwrap();
    let _f_in_trashed_sub = vault
        .create_text_file("dead.txt", Some(trashed_sub.id.clone()), "dead")
        .await
        .unwrap();
    let f_root = vault
        .create_text_file("readme.md", None, "standalone root file")
        .await
        .unwrap();

    vault.delete_file(&f_trashed.id).await.unwrap();
    vault.delete_folder(&trashed_sub.id).await.unwrap();

    // 1. Single folder export preserves nested tree + empty subfolder and skips trashed entries
    let mut progress_events = Vec::new();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let summary = vault
        .export_items_to_dir_with_progress(
            &[],
            from_ref(&project.id),
            export_tmp.path().to_path_buf(),
            move |p| {
                let _ = tx.send(p);
            },
        )
        .await
        .unwrap();
    while let Ok(ev) = rx.try_recv() {
        progress_events.push(ev);
    }

    assert_eq!(summary.files_exported, 2);
    assert_eq!(summary.folders_created, 3); // Project, Docs, EmptySub
    assert_eq!(progress_events[0].completed_files, 0);
    assert_eq!(progress_events[0].processed_bytes, 0);
    assert_eq!(progress_events[0].current_name, "index.md");
    assert_eq!(progress_events[0].total_bytes, f_top.size + f_doc.size);
    assert_eq!(
        progress_events.last().unwrap().processed_bytes,
        summary.total_bytes
    );
    assert_eq!(progress_events.last().unwrap().completed_files, 2);
    assert_eq!(progress_events.last().unwrap().total_files, 2);

    let exported_root = export_tmp.path().join("Project");
    assert_eq!(
        std::path::PathBuf::from(&summary.target_path),
        exported_root
    );
    assert_eq!(
        std::fs::read_to_string(exported_root.join("index.md")).unwrap(),
        "project root content"
    );
    assert_eq!(
        std::fs::read_to_string(exported_root.join("Docs").join("spec.txt")).unwrap(),
        "nested spec body"
    );
    assert!(exported_root.join("EmptySub").is_dir());
    assert!(!exported_root.join("Docs").join("old.txt").exists());
    assert!(!exported_root.join("TrashedSub").exists());

    // 2. Exporting the same folder again auto-deduplicates to `Project (1)` without clobbering
    let summary2 = vault
        .export_items_to_dir(&[], from_ref(&project.id), export_tmp.path().to_path_buf())
        .await
        .unwrap();
    assert_eq!(
        std::path::PathBuf::from(&summary2.target_path),
        export_tmp.path().join("Project (1)")
    );
    assert!(export_tmp
        .path()
        .join("Project (1)")
        .join("Docs")
        .join("spec.txt")
        .is_file());

    // 3. Mixed batch export deduplicates redundant nested folder/file selections cleanly
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let summary_mixed = vault
        .export_items_to_dir_with_progress(
            &[f_root.id.clone(), f_doc.id.clone(), f_top.id.clone()],
            &[project.id.clone(), docs.id.clone()],
            export_tmp.path().to_path_buf(),
            move |p| tx.send(p).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(summary_mixed.files_exported, 3); // readme.md + Project/index.md + Project/Docs/spec.txt (no duplicates!)
    assert_eq!(summary_mixed.folders_created, 3);
    let mut last_bytes = 0;
    while let Ok(progress) = rx.try_recv() {
        assert_eq!(progress.total_bytes, f_root.size + f_doc.size + f_top.size);
        assert_eq!(progress.total_files, 3);
        assert!(progress.processed_bytes >= last_bytes);
        last_bytes = progress.processed_bytes;
    }
    assert_eq!(last_bytes, summary_mixed.total_bytes);
    assert_eq!(
        std::path::PathBuf::from(&summary_mixed.target_path),
        export_tmp.path().to_path_buf()
    );
    assert_eq!(
        std::fs::read_to_string(export_tmp.path().join("readme.md")).unwrap(),
        "standalone root file"
    );
    assert!(export_tmp
        .path()
        .join("Project (2)")
        .join("Docs")
        .join("spec.txt")
        .is_file());

    // 4. Security guard: exporting plaintext into the vault directory itself or its subdirs is rejected
    let err_root = vault
        .export_items_to_dir(from_ref(&f_root.id), &[], vault_tmp.path().to_path_buf())
        .await
        .unwrap_err();
    assert!(err_root.to_string().contains("保险箱自身密文目录"));

    let err_blobs = vault
        .export_items_to_dir(&[], from_ref(&project.id), vault_tmp.path().join("blobs"))
        .await
        .unwrap_err();
    assert!(err_blobs.to_string().contains("保险箱自身密文目录"));

    let err_single = vault
        .export_file_to_path(&f_root.id, vault_tmp.path().join("leaked_plain.md"))
        .await
        .unwrap_err();
    assert!(err_single.to_string().contains("保险箱自身密文目录"));
}

#[tokio::test]
async fn qa_prepare_image_for_clipboard_and_on_lock_hook() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    let vault_tmp = TempDir::new().unwrap();
    let vault = VaultManager::new(vault_tmp.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());

    let lock_hits = Arc::new(AtomicUsize::new(0));
    let lock_hits_cb = Arc::clone(&lock_hits);
    vault.set_on_lock_hook(move || {
        lock_hits_cb.fetch_add(1, Ordering::SeqCst);
    });

    vault.init_vault("ClipGuard#2026").await.unwrap();

    // Create a 3x2 RGBA PNG in RAM (row 0: semi-transparent red, opaque green, opaque blue; row 1: transparent, white, black)
    let mut img = image::RgbaImage::new(3, 2);
    img.put_pixel(0, 0, image::Rgba([255, 0, 0, 128])); // composited over white => R=255, G=127, B=127
    img.put_pixel(1, 0, image::Rgba([0, 255, 0, 255]));
    img.put_pixel(2, 0, image::Rgba([0, 0, 255, 255]));
    img.put_pixel(0, 1, image::Rgba([0, 0, 0, 0])); // fully transparent => white (255, 255, 255)
    img.put_pixel(1, 1, image::Rgba([255, 255, 255, 255]));
    img.put_pixel(2, 1, image::Rgba([10, 20, 30, 255]));

    let mut png_raw = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut Cursor::new(&mut png_raw), image::ImageFormat::Png)
        .unwrap();

    let png_entry = vault
        .import_from_reader(Cursor::new(png_raw), "alpha.png", None, None)
        .await
        .unwrap();
    let svg_entry = vault
        .import_from_reader(
            Cursor::new(
                b"<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'></svg>".to_vec(),
            ),
            "icon.svg",
            None,
            None,
        )
        .await
        .unwrap();
    let txt_entry = vault
        .create_text_file("note.txt", None, "hello")
        .await
        .unwrap();

    // 1. Valid raster image produces valid 24-bit CF_DIB + lossless PNG payload
    let payload = vault
        .prepare_image_for_clipboard(&png_entry.id)
        .await
        .unwrap();
    assert_eq!((payload.width, payload.height), (3, 2));
    // Row stride for 3px * 3 bytes = 9 -> padded to 12 bytes; 2 rows = 24 bytes; total = 40 + 24 = 64
    assert_eq!(payload.dib_bytes.len(), 64);
    assert_eq!(
        u32::from_le_bytes(payload.dib_bytes[0..4].try_into().unwrap()),
        40
    );
    assert_eq!(
        i32::from_le_bytes(payload.dib_bytes[4..8].try_into().unwrap()),
        3
    );
    assert_eq!(
        i32::from_le_bytes(payload.dib_bytes[8..12].try_into().unwrap()),
        2
    );
    assert_eq!(
        u16::from_le_bytes(payload.dib_bytes[14..16].try_into().unwrap()),
        24
    );
    assert_eq!(
        u32::from_le_bytes(payload.dib_bytes[20..24].try_into().unwrap()),
        24
    );
    // Bottom-up: first stored row is y=1, pixel (0,1) transparent -> BGR white (255,255,255)
    assert_eq!(&payload.dib_bytes[40..43], &[255, 255, 255]);
    // Pixel (2,1) = RGB(10,20,30) -> BGR(30,20,10)
    assert_eq!(&payload.dib_bytes[46..49], &[30, 20, 10]);
    // Second stored row (offset 40+12=52) is y=0, pixel (0,0) = RGBA(255,0,0,128) over white -> BGR(127,127,255)
    assert_eq!(&payload.dib_bytes[52..55], &[127, 127, 255]);
    // PNG bytes preserve full alpha
    assert_eq!(&payload.png_bytes[0..8], b"\x89PNG\r\n\x1a\n");
    let decoded_png = image::load_from_memory(&payload.png_bytes)
        .unwrap()
        .into_rgba8();
    assert_eq!(decoded_png.get_pixel(0, 0).0, [255, 0, 0, 128]);
    assert_eq!(decoded_png.get_pixel(0, 1).0, [0, 0, 0, 0]);

    // 2. SVG & non-image files are cleanly rejected
    assert!(vault
        .prepare_image_for_clipboard(&svg_entry.id)
        .await
        .is_err());
    assert!(vault
        .prepare_image_for_clipboard(&txt_entry.id)
        .await
        .is_err());

    // 3. On-lock hook fires on manual lock AND directory reload
    assert_eq!(lock_hits.load(Ordering::SeqCst), 0);
    vault.lock();
    assert_eq!(lock_hits.load(Ordering::SeqCst), 1);
    vault.unlock("ClipGuard#2026").await.unwrap();
    vault
        .reload_directory(vault_tmp.path().to_path_buf())
        .unwrap();
    assert_eq!(lock_hits.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn qa_lan_server_auto_redirects_plain_http_to_https_on_same_port() {
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    use tokio_rustls::rustls::{ClientConfig, RootCertStore};
    use tokio_rustls::TlsConnector;
    use vault_core::server::LanServerController;

    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault("RedirectHttps#2026").await.unwrap();

    // Pick a free ephemeral high port
    let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let lan = LanServerController::new(Arc::clone(&vault));
    let st = lan.start(Some(port)).await.unwrap();
    assert!(st.running);
    assert_eq!(st.port, port);

    // Helper: send raw plain HTTP over TCP to the HTTPS LAN port
    async fn send_plain_http(port: u16, req: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(req.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await.unwrap();
        String::from_utf8_lossy(&resp).to_string()
    }

    // 1. Plain HTTP request with host:port -> 307 redirect preserving path & query
    let r1 = send_plain_http(
        port,
        &format!("GET /preview?id=abc HTTP/1.1\r\nHost: 192.168.1.50:{port}\r\nConnection: close\r\n\r\n"),
    )
    .await;
    assert!(
        r1.starts_with("HTTP/1.1 307 Temporary Redirect\r\n"),
        "got: {r1}"
    );
    assert!(
        r1.contains(&format!(
            "Location: https://192.168.1.50:{port}/preview?id=abc\r\n"
        )),
        "got: {r1}"
    );
    assert!(r1.contains("Cache-Control: no-store"), "got: {r1}");

    // 2. Host without port appends server port; protocol-relative `//evil.com` cannot open-redirect
    let r2 = send_plain_http(
        port,
        "GET //evil.example/phish HTTP/1.1\r\nHost: 192.168.1.50\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(
        r2.contains(&format!(
            "Location: https://192.168.1.50:{port}/evil.example/phish\r\n"
        )),
        "got: {r2}"
    );

    // 3. Real HTTPS (TLS) request on the EXACT SAME PORT works normally
    let cert_pem = std::fs::read(vault.tls_dir().join("cert.pem")).unwrap();
    let mut cert_reader = Cursor::new(cert_pem);
    let certs: Vec<_> = rustls_pemfile::certs(&mut cert_reader)
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let mut roots = RootCertStore::empty();
    for c in certs {
        roots.add(c).unwrap();
    }
    #[allow(deprecated)]
    let client_cfg = ClientConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(roots)
    .with_no_client_auth();
    let connector = TlsConnector::from(Arc::new(client_cfg));
    let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let server_name = tokio_rustls::rustls::pki_types::ServerName::try_from("localhost").unwrap();
    let mut tls_stream = connector.connect(server_name, tcp).await.unwrap();
    tls_stream
        .write_all(
            format!("GET /api/auth/status HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
    tls_stream.flush().await.unwrap();
    let mut https_resp = Vec::new();
    tls_stream.read_to_end(&mut https_resp).await.unwrap();
    let https_text = String::from_utf8_lossy(&https_resp);
    assert!(
        https_text.starts_with("HTTP/1.1 200 OK\r\n"),
        "expected HTTPS 200 OK, got: {https_text}"
    );
    assert!(
        https_text.contains("\"unlocked\":false") && https_text.contains("\"can_login\":true"),
        "got: {https_text}"
    );

    lan.stop();
}

// ============================================================================
// Codex Audit Regression Suite (RV-001 .. RV-025)
// ============================================================================

async fn init_fast_vault(dir: &std::path::Path, password: &str) -> std::sync::Arc<VaultManager> {
    let vault = VaultManager::new(dir.to_path_buf()).unwrap();
    vault.set_kdf_override(fast_kdf());
    vault.init_vault(password).await.unwrap();
    vault
}

#[tokio::test]
async fn rv001_staging_blob_invisible_and_concurrent_import_salvage_zero_duplicates() {
    let dir = TempDir::new().unwrap();
    let src_dir = TempDir::new().unwrap();
    let folder = src_dir.path().join("Batch30");
    std::fs::create_dir_all(&folder).unwrap();
    for i in 0..30 {
        let content = format!("concurrent-file-{i:02}-{}", "X".repeat(8192));
        std::fs::write(folder.join(format!("item_{i:02}.txt")), content).unwrap();
    }

    let vault = init_fast_vault(dir.path(), "AuditRV001#2026").await;

    // Place a synthetic `.vblob.staging` file in blobs/ and verify salvage ignores it.
    std::fs::write(
        dir.path()
            .join("blobs")
            .join("in-flight-fake.vblob.staging"),
        b"partial",
    )
    .unwrap();
    let pre = vault.verify_and_salvage_vault().await.unwrap();
    assert_eq!(
        pre.salvaged_files, 0,
        "staging blobs must never be salvaged"
    );

    // Run folder import concurrently with repeated verify_and_salvage_vault calls.
    let v_imp = vault.clone();
    let v_sal = vault.clone();
    let folder_clone = folder.clone();
    let imp_task = tokio::spawn(async move {
        v_imp
            .import_local_folder(folder_clone, None, false, |_| {})
            .await
    });
    let sal_task = tokio::spawn(async move {
        let mut total_salvaged = 0usize;
        for _ in 0..6 {
            if let Ok(r) = v_sal.verify_and_salvage_vault().await {
                total_salvaged += r.salvaged_files;
            }
            tokio::time::sleep(std::time::Duration::from_millis(8)).await;
        }
        total_salvaged
    });

    let summary = imp_task.await.unwrap().unwrap();
    let salvaged = sal_task.await.unwrap();
    assert_eq!(summary.files_imported, 30);
    assert_eq!(salvaged, 0, "concurrent salvage must produce 0 duplicates");

    let post = vault.verify_and_salvage_vault().await.unwrap();
    assert_eq!(post.salvaged_files, 0);
    assert_eq!(post.total_indexed_files, 30);
    assert_eq!(post.healthy_files, 30);
}

#[tokio::test]
async fn rv002_rv007_rv014_rv015_verified_shred_batch_atomicity_and_failure_reporting() {
    use sha2::{Digest, Sha256};
    use vault_core::crypto::{verified_secure_delete_file, VerifiedShredOutcome};

    let tmp = TempDir::new().unwrap();

    // RV-002 (1) In-place edit changing length -> SkippedChanged, new content preserved
    let f_len = tmp.path().join("len_change.txt");
    let orig = b"initial-content-v1";
    std::fs::write(&f_len, orig).unwrap();
    let sha_orig: [u8; 32] = Sha256::digest(orig).into();
    std::fs::write(&f_len, b"newer-longer-content-v2").unwrap();
    assert!(matches!(
        verified_secure_delete_file(&f_len, orig.len() as u64, &sha_orig),
        VerifiedShredOutcome::SkippedChanged
    ));
    assert_eq!(std::fs::read(&f_len).unwrap(), b"newer-longer-content-v2");

    // RV-002 (2) Equal-size overwrite -> SkippedChanged, new content preserved
    let f_eq = tmp.path().join("equal_size.txt");
    let orig2 = b"AAAA1111";
    std::fs::write(&f_eq, orig2).unwrap();
    let sha2: [u8; 32] = Sha256::digest(orig2).into();
    std::fs::write(&f_eq, b"BBBB2222").unwrap();
    assert!(matches!(
        verified_secure_delete_file(&f_eq, orig2.len() as u64, &sha2),
        VerifiedShredOutcome::SkippedChanged
    ));
    assert_eq!(std::fs::read(&f_eq).unwrap(), b"BBBB2222");

    // RV-002 (3) Atomic temp-file replacement -> SkippedChanged, replacement preserved
    let f_rep = tmp.path().join("replaced.txt");
    let f_tmp = tmp.path().join("replaced.tmp");
    let orig3 = b"old-version-xyz";
    std::fs::write(&f_rep, orig3).unwrap();
    let sha3: [u8; 32] = Sha256::digest(orig3).into();
    std::fs::write(&f_tmp, b"new-version-999").unwrap();
    std::fs::remove_file(&f_rep).unwrap();
    std::fs::rename(&f_tmp, &f_rep).unwrap();
    assert!(matches!(
        verified_secure_delete_file(&f_rep, orig3.len() as u64, &sha3),
        VerifiedShredOutcome::SkippedChanged
    ));
    assert_eq!(std::fs::read(&f_rep).unwrap(), b"new-version-999");

    // RV-002 (4) Unchanged file -> Deleted cleanly
    let f_ok = tmp.path().join("unchanged.txt");
    let orig4 = b"safe-to-shred";
    std::fs::write(&f_ok, orig4).unwrap();
    let sha4: [u8; 32] = Sha256::digest(orig4).into();
    assert!(matches!(
        verified_secure_delete_file(&f_ok, orig4.len() as u64, &sha4),
        VerifiedShredOutcome::Deleted
    ));
    assert!(!f_ok.exists());

    // RV-007 & RV-015: Batch file import fails on 2nd file -> 1st source NOT shredded & 0 orphan blobs
    let vdir = TempDir::new().unwrap();
    let vault = init_fast_vault(vdir.path(), "AuditRV007#2026").await;

    let good1 = tmp.path().join("good1.txt");
    std::fs::write(&good1, b"must-survive-batch-error").unwrap();
    let missing2 = tmp.path().join("does-not-exist.txt");

    let err = vault
        .import_local_files_batch_detailed(vec![good1.clone(), missing2], None, true, |_| {})
        .await
        .expect_err("batch with missing 2nd file must fail");
    assert!(!err.to_string().is_empty());
    assert!(
        good1.exists(),
        "RV-007: earlier source file must NOT be shredded when batch aborts"
    );
    let blob_count = std::fs::read_dir(vdir.path().join("blobs"))
        .unwrap()
        .flatten()
        .count();
    assert_eq!(
        blob_count, 0,
        "RV-015: failed batch must leave zero orphan/staging blobs"
    );

    // RV-014: Locked source file during shred phase is explicitly reported in shred_report.failed_paths
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let locked_src = tmp.path().join("locked_source.txt");
        std::fs::write(&locked_src, b"shared-read-locked-delete").unwrap();
        // Hold a handle with FILE_SHARE_READ (so import can read it!) but WITHOUT FILE_SHARE_DELETE/WRITE
        let _guard = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1) // FILE_SHARE_READ only
            .open(&locked_src)
            .unwrap();

        let summary = vault
            .import_local_files_batch_detailed(vec![locked_src.clone()], None, true, |_| {})
            .await
            .unwrap();
        assert_eq!(summary.entries.len(), 1);
        let shred = summary.shred_report.expect("shred_report must be present");
        assert!(shred.requested);
        assert_eq!(shred.deleted_count, 0);
        assert_eq!(
            shred.failed_paths.len(),
            1,
            "RV-014: locked source delete failure must be explicitly surfaced"
        );
        assert!(locked_src.exists());
    }
}

#[tokio::test]
async fn rv003_switch_vault_mid_import_aborts_cleanly_without_cross_write_or_shred() {
    let dir_a = TempDir::new().unwrap();
    let dir_b = TempDir::new().unwrap();
    let src_dir = TempDir::new().unwrap();
    let import_folder = src_dir.path().join("SwitchBatch");
    std::fs::create_dir_all(&import_folder).unwrap();
    for i in 0..25 {
        std::fs::write(
            import_folder.join(format!("doc_{i:02}.bin")),
            vec![(i as u8).wrapping_add(1); 32 * 1024],
        )
        .unwrap();
    }

    // Pre-initialize Vault B so we can switch into it cleanly
    let _vb = init_fast_vault(dir_b.path(), "VaultB#2026").await;

    let vault = init_fast_vault(dir_a.path(), "VaultA#2026").await;

    let switched = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let v_switch = vault.clone();
    let switched_flag = switched.clone();
    let b_path = dir_b.path().to_path_buf();

    let res = vault
        .import_local_folder(import_folder.clone(), None, true, move |p| {
            if p.completed_files >= 1
                && !switched_flag.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                let _ = v_switch.reload_directory(b_path.clone());
            }
        })
        .await;

    assert!(
        res.is_err(),
        "RV-003: switching vault mid-import must abort import"
    );
    assert!(switched.load(std::sync::atomic::Ordering::SeqCst));

    // ALL 25 original source files must remain intact (zero shredded!)
    for i in 0..25 {
        assert!(
            import_folder.join(format!("doc_{i:02}.bin")).exists(),
            "source file {i} must not be shredded after vault switch"
        );
    }

    // Unlock Vault B and confirm ZERO files from Vault A were written into Vault B
    vault.unlock("VaultB#2026").await.unwrap();
    let listing_b = vault.list_contents(None, None, None).unwrap();
    assert_eq!(listing_b.files.len(), 0);
    assert_eq!(listing_b.folders.len(), 0);
    assert_eq!(
        std::fs::read_dir(dir_b.path().join("blobs"))
            .unwrap()
            .flatten()
            .count(),
        0
    );
}

#[tokio::test]
async fn rv004_rv005_failed_index_write_rolls_back_ram_and_detects_cross_instance_conflict() {
    use vault_core::error::VaultError;

    let dir = TempDir::new().unwrap();
    let mgr_a = init_fast_vault(dir.path(), "AuditRV004#2026").await;

    // RV-004: Block `index.enc.tmp` with a directory so writing index fails
    let tmp_blocker = dir.path().join("index.enc.tmp");
    std::fs::create_dir_all(&tmp_blocker).unwrap();
    let err = mgr_a
        .create_folder("PoisonedFolder", None)
        .await
        .expect_err("index persist must fail when index.enc.tmp is obstructed");
    assert!(!err.to_string().is_empty());

    // Remove obstruction and perform a subsequent unrelated write
    std::fs::remove_dir_all(&tmp_blocker).unwrap();
    mgr_a.create_folder("HealthyFolder", None).await.unwrap();

    // RAM and disk must ONLY contain HealthyFolder (never PoisonedFolder!)
    let listing = mgr_a.list_contents(None, None, None).unwrap();
    let names: Vec<&str> = listing
        .all_folders
        .iter()
        .map(|f| f.name.as_str())
        .collect();
    assert_eq!(names, vec!["HealthyFolder"]);

    // RV-005: Independent VaultManager B opened on same dir must get Conflict rather than clobbering A
    let mgr_b = VaultManager::new(dir.path().to_path_buf()).unwrap();
    mgr_b.unlock("AuditRV004#2026").await.unwrap();

    mgr_a.create_folder("FromInstanceA", None).await.unwrap();

    let conflict_err = mgr_b
        .create_folder("FromInstanceB", None)
        .await
        .expect_err("RV-005: stale second instance must fail with Conflict instead of clobbering");
    assert!(
        matches!(conflict_err, VaultError::Conflict(_)),
        "expected VaultError::Conflict, got: {conflict_err:?}"
    );

    // Verify FromInstanceA survived intact on disk
    let mgr_verify = VaultManager::new(dir.path().to_path_buf()).unwrap();
    mgr_verify.unlock("AuditRV004#2026").await.unwrap();
    let names_after: Vec<String> = mgr_verify
        .list_contents(None, None, None)
        .unwrap()
        .all_folders
        .into_iter()
        .map(|f| f.name)
        .collect();
    assert!(names_after.contains(&"FromInstanceA".to_string()));
    assert!(!names_after.contains(&"FromInstanceB".to_string()));
}

#[tokio::test]
async fn export_progress_reports_partial_writes_and_committed_files() {
    let dir = TempDir::new().unwrap();
    let out = TempDir::new().unwrap();
    let vault = init_fast_vault(dir.path(), "ExportProgress#2026").await;
    for size in [0, 700_000] {
        let payload = vec![42; size];
        let name = format!("test-{size}.bin");
        let file = vault
            .import_from_reader(Cursor::new(payload.clone()), &name, None, None)
            .await
            .unwrap();
        let dest = out.path().join(&name);
        let path = dest.clone();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let written = vault
            .export_file_to_path_with_progress(&file.id, dest.clone(), move |p| {
                assert_eq!(path.exists(), p.completed_files == 1);
                tx.send(p).unwrap();
            })
            .await
            .unwrap();
        assert_eq!(written, size as u64);
        let mut updates = Vec::new();
        while let Ok(p) = rx.try_recv() {
            assert_eq!(p.total_files, 1);
            assert_eq!(p.current_name, name);
            assert_eq!(p.total_bytes, written);
            updates.push((p.completed_files, p.processed_bytes));
        }
        assert_eq!(updates[0], (0, 0));
        if size > 0 {
            assert!(updates.iter().any(|&(n, b)| n == 0 && b > 0 && b < written));
        }
        assert_eq!(updates.last(), Some(&(1, written)));
        assert_eq!(std::fs::read(dest).unwrap(), payload);
    }
}

#[tokio::test]
async fn rv006_rv013_atomic_export_preserves_target_and_deep_aead_catches_equal_length_tamper() {
    let dir = TempDir::new().unwrap();
    let out_dir = TempDir::new().unwrap();
    let vault = init_fast_vault(dir.path(), "AuditRV006#2026").await;

    // Multi-chunk file (~600 KiB => 3 chunks of 256 KiB)
    let payload = vec![0x5Au8; 600 * 1024];
    let entry = vault
        .import_from_reader(Cursor::new(payload), "multi_chunk.bin", None, None)
        .await
        .unwrap();

    // Flip 1 byte in the LAST chunk without changing file length or blob header!
    let blob_path = dir
        .path()
        .join("blobs")
        .join(format!("{}.vblob", entry.blob_id));
    let mut raw = std::fs::read(&blob_path).unwrap();
    let last_idx = raw.len() - 1;
    raw[last_idx] ^= 0xFF;
    std::fs::write(&blob_path, &raw).unwrap();

    // RV-013: Fast check reports deep_verified=false; deep check detects the equal-length corruption!
    let fast_report = vault.verify_and_salvage_vault_opts(false).await.unwrap();
    assert!(!fast_report.deep_verified);
    let deep_report = vault.verify_and_salvage_vault_opts(true).await.unwrap();
    assert!(deep_report.deep_verified);
    assert_eq!(deep_report.healthy_files, 0);
    assert!(
        deep_report
            .missing_or_corrupt_files
            .iter()
            .any(|s| s.contains("multi_chunk.bin")),
        "RV-013: deep AEAD check must catch equal-length payload tamper, got: {:?}",
        deep_report.missing_or_corrupt_files
    );

    // RV-006: Atomic single-file export onto existing destination preserves original bytes untouched!
    let dest_file = out_dir.path().join("existing_important.bin");
    std::fs::write(&dest_file, b"ORIGINAL-TARGET-DATA").unwrap();
    assert!(
        vault
            .export_file_to_path_with_progress(&entry.id, dest_file.clone(), |p| {
                assert_eq!(p.completed_files, 0);
                assert!(p.processed_bytes < p.total_bytes);
            })
            .await
            .is_err(),
        "export of tampered blob must fail"
    );
    assert_eq!(
        std::fs::read(&dest_file).unwrap(),
        b"ORIGINAL-TARGET-DATA",
        "RV-006: failed export must NOT truncate or overwrite pre-existing destination file"
    );

    // RV-006: Batch directory export leaves ZERO partial output or temp files!
    let batch_out = out_dir.path().join("batch_dest");
    std::fs::create_dir_all(&batch_out).unwrap();
    let batch_res = vault
        .export_items_to_dir_with_progress(from_ref(&entry.id), &[], batch_out.clone(), |_| {})
        .await;
    assert!(
        batch_res.is_err(),
        "batch export with all files corrupted must fail"
    );
    let leftovers: Vec<_> = std::fs::read_dir(&batch_out).unwrap().flatten().collect();
    assert!(
        leftovers.is_empty(),
        "RV-006: failed batch export must leave zero partial or temp files, found: {:?}",
        leftovers
    );
}

#[cfg(windows)]
#[tokio::test]
async fn rv008_locked_blob_purge_fails_explicitly_and_retry_prevents_resalvage() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = TempDir::new().unwrap();
    let vault = init_fast_vault(dir.path(), "AuditRV008#2026").await;

    let entry = vault
        .import_from_reader(Cursor::new(b"burn-me".to_vec()), "secret.txt", None, None)
        .await
        .unwrap();
    let entry_with_thumb = vault
        .save_thumbnail(&entry.id, vec![0xFF, 0xD8, 0xFF, 0xD9])
        .await
        .unwrap();
    let thumb_blob_id = entry_with_thumb.thumb_blob_id.clone().unwrap();

    vault.delete_file(&entry.id).await.unwrap();

    let main_blob = dir
        .path()
        .join("blobs")
        .join(format!("{}.vblob", entry.blob_id));
    let thumb_blob = dir
        .path()
        .join("blobs")
        .join(format!("{thumb_blob_id}.vblob"));

    // Hold an exclusive lock on the main blob so Windows cannot delete it
    let lock_handle = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(&main_blob)
        .unwrap();

    let purge_err = vault
        .purge_file(&entry.id)
        .await
        .expect_err("RV-008: purging a locked blob must fail explicitly instead of dropping index");
    assert!(!purge_err.to_string().is_empty());
    assert!(main_blob.exists());

    // Release lock and retry purge -> both blobs gone and salvage resurrects nothing
    drop(lock_handle);
    vault.purge_file(&entry.id).await.unwrap();
    assert!(!main_blob.exists(), "main blob must be deleted on retry");
    assert!(!thumb_blob.exists(), "thumb blob must be deleted on retry");

    let health = vault.verify_and_salvage_vault().await.unwrap();
    assert_eq!(
        health.salvaged_files, 0,
        "RV-008: purged blob must never re-salvage"
    );
    assert_eq!(health.pending_purge_remaining, 0);
}

#[tokio::test]
async fn rv009_rv010_backup_degradation_surfaces_warnings_and_older_backup_failover_is_honest() {
    let dir = TempDir::new().unwrap();
    let src_dir = TempDir::new().unwrap();
    let vault = init_fast_vault(dir.path(), "AuditRV009#2026").await;

    // RV-010: Replace `.meta_backups` directory with a regular file so backup persistence fails
    let bak_dir = dir.path().join(".meta_backups");
    std::fs::remove_dir_all(&bak_dir).unwrap();
    std::fs::write(&bak_dir, b"not-a-directory").unwrap();

    // Primary mutation still succeeds, but surfaces backup_warning and unhealthy report!
    vault.create_folder("PrimaryOK", None).await.unwrap();
    let st = vault.status();
    assert!(
        st.backup_warning.is_some(),
        "RV-010: failed backup must populate VaultStatus.backup_warning"
    );

    let report = vault.verify_and_salvage_vault().await.unwrap();
    assert!(!report.meta_backup_ok);
    assert!(!report.index_backup_up_to_date);
    assert!(!report.backup_warnings.is_empty());

    // While backups are degraded, import with shred_source=true must PAUSE shredding and keep original!
    let src_file = src_dir.path().join("keep_when_backup_degraded.txt");
    std::fs::write(&src_file, b"important-original").unwrap();
    let imp = vault
        .import_local_files_batch_detailed(vec![src_file.clone()], None, true, |_| {})
        .await
        .unwrap();
    assert_eq!(imp.entries.len(), 1);
    let shred = imp.shred_report.unwrap();
    assert!(
        shred.paused_reason.is_some(),
        "RV-010: shredding must pause when backup writes are failing"
    );
    assert!(
        src_file.exists(),
        "source file must remain on disk while backup is degraded"
    );

    // RV-009: Restore backup directory, create 3 generations, then force failover to bak2 (older generation!)
    std::fs::remove_file(&bak_dir).unwrap();
    std::fs::create_dir_all(&bak_dir).unwrap();
    vault
        .create_text_file("gen1.txt", None, "g1")
        .await
        .unwrap();
    vault
        .create_text_file("gen2.txt", None, "g2")
        .await
        .unwrap();
    vault
        .create_text_file("gen3.txt", None, "g3")
        .await
        .unwrap();

    // Delete primary index.enc and corrupt bak1 so failover MUST load bak2 (missing gen3!)
    std::fs::remove_file(dir.path().join("index.enc")).unwrap();
    std::fs::write(bak_dir.join("index.enc.bak1"), b"corrupted-bak1").unwrap();

    let vault2 = VaultManager::new(dir.path().to_path_buf()).unwrap();
    let st2 = vault2.unlock("AuditRV009#2026").await.unwrap();
    let notice = st2
        .recovery_notice
        .expect("RV-009: older backup failover must emit a recovery_notice");
    assert!(
        !notice.contains("无损恢复"),
        "RV-009: older backup failover MUST NOT claim lossless recovery! notice={notice}"
    );
    assert!(
        notice.contains("历史索引备份")
            || notice.contains("非最新版本")
            || notice.contains("未索引"),
        "RV-009: notice should honestly disclose older generation / unindexed blobs, got: {notice}"
    );
}

#[tokio::test]
async fn rv011_rv016_rv017_rv018_rv021_text_codecs_limits_root_move_and_conflict() {
    use vault_core::error::VaultError;

    let dir = TempDir::new().unwrap();
    let src_dir = TempDir::new().unwrap();
    let vault = init_fast_vault(dir.path(), "AuditRV011#2026").await;

    // RV-011: UTF-16 LE BOM round-trip preserves exact UTF-16 LE encoding on disk!
    let mut utf16le_bytes = vec![0xFFu8, 0xFEu8];
    for u in "你好 RustVault".encode_utf16() {
        utf16le_bytes.extend_from_slice(&u.to_le_bytes());
    }
    let f_u16 = vault
        .import_from_reader(Cursor::new(utf16le_bytes), "u16le.txt", None, None)
        .await
        .unwrap();
    let meta_u16 = vault.read_text_file_with_meta(&f_u16.id).await.unwrap();
    assert_eq!(meta_u16.content, "你好 RustVault");
    assert_eq!(meta_u16.encoding, "UTF-16 LE");
    assert!(meta_u16.editable && !meta_u16.lossy);

    let updated_u16 = vault
        .update_text_file_checked(&f_u16.id, "更新后的内容", Some(&meta_u16.blob_id))
        .await
        .unwrap();
    // Verify raw decrypted bytes still start with UTF-16 LE BOM and decode cleanly
    let exported_u16 = src_dir.path().join("u16_exported.txt");
    vault
        .export_file_to_path(&updated_u16.id, exported_u16.clone())
        .await
        .unwrap();
    let raw_after = std::fs::read(&exported_u16).unwrap();
    assert_eq!(&raw_after[0..2], &[0xFF, 0xFE]);
    let meta_u16_after = vault
        .read_text_file_with_meta(&updated_u16.id)
        .await
        .unwrap();
    assert_eq!(meta_u16_after.content, "更新后的内容");
    assert_eq!(meta_u16_after.encoding, "UTF-16 LE");

    // RV-011: Lossy non-UTF-8 (e.g. GBK) file is read-only and refuses overwrite!
    let gbk_bytes = vec![0xC4, 0xE3, 0xBA, 0xC3, 0xFF, 0xFE]; // invalid UTF-8 and invalid UTF-16
    let f_gbk = vault
        .import_from_reader(Cursor::new(gbk_bytes), "legacy.txt", None, None)
        .await
        .unwrap();
    let meta_gbk = vault.read_text_file_with_meta(&f_gbk.id).await.unwrap();
    assert!(meta_gbk.lossy && !meta_gbk.editable);
    assert!(
        vault
            .update_text_file_checked(&f_gbk.id, "overwrite", Some(&meta_gbk.blob_id))
            .await
            .is_err(),
        "RV-011: lossy non-UTF-8 file must refuse overwrite"
    );

    // RV-021: Stale expected_blob_id triggers VaultError::Conflict
    let stale_err = vault
        .update_text_file_checked(&f_u16.id, "stale write", Some(&meta_u16.blob_id))
        .await
        .expect_err("RV-021: stale expected_blob_id must fail with Conflict");
    assert!(matches!(stale_err, VaultError::Conflict(_)));

    // RV-016: Batch file import with stale/deleted folder_id fails cleanly and leaves 0 orphan blobs
    let dead_folder = vault.create_folder("TempDir", None).await.unwrap();
    vault.delete_folder(&dead_folder.id).await.unwrap();
    let local_f = src_dir.path().join("orphan_test.txt");
    std::fs::write(&local_f, b"should-not-import").unwrap();
    let blobs_before = std::fs::read_dir(dir.path().join("blobs"))
        .unwrap()
        .flatten()
        .count();
    assert!(
        vault
            .import_local_files_batch_detailed(
                vec![local_f],
                Some(dead_folder.id.clone()),
                false,
                |_| {}
            )
            .await
            .is_err(),
        "RV-016: deleted folder_id must be rejected"
    );
    let blobs_after = std::fs::read_dir(dir.path().join("blobs"))
        .unwrap()
        .flatten()
        .count();
    assert_eq!(blobs_before, blobs_after);

    // RV-017 & RV-018 & RV-021 over live LAN Axum router:
    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "127.0.0.1:45555".parse().unwrap();
    let (status, cookie) = login_lan(&app, peer, "AuditRV011#2026").await;
    assert_eq!(status, StatusCode::OK);
    let cookie = cookie.unwrap();

    // Put a text file inside a subfolder, then test PATCH {"name":...} preserves folder AND PATCH {"folder_id":null} moves to root!
    let sub = vault.create_folder("Sub", None).await.unwrap();
    let f_sub = vault
        .create_text_file("in_sub.txt", Some(sub.id.clone()), "hello")
        .await
        .unwrap();

    let mut req_rename = Request::builder()
        .method(Method::PATCH)
        .uri(format!("/api/files/{}", f_sub.id))
        .header("cookie", &cookie)
        .header("content-type", "application/json")
        .body(Body::from(r#"{"name":"renamed_in_sub.txt"}"#))
        .unwrap();
    req_rename.extensions_mut().insert(ConnectInfo(peer));
    let resp_rename = app.clone().oneshot(req_rename).await.unwrap();
    assert_eq!(resp_rename.status(), StatusCode::OK);
    let bytes_rename = axum::body::to_bytes(resp_rename.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let entry_renamed: vault_core::models::FileEntry =
        serde_json::from_slice(&bytes_rename).unwrap();
    assert_eq!(entry_renamed.folder_id.as_deref(), Some(sub.id.as_str()));

    let mut req_root = Request::builder()
        .method(Method::PATCH)
        .uri(format!("/api/files/{}", f_sub.id))
        .header("cookie", &cookie)
        .header("content-type", "application/json")
        .body(Body::from(r#"{"folder_id":null}"#))
        .unwrap();
    req_root.extensions_mut().insert(ConnectInfo(peer));
    let resp_root = app.clone().oneshot(req_root).await.unwrap();
    assert_eq!(resp_root.status(), StatusCode::OK);
    let bytes_root = axum::body::to_bytes(resp_root.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let entry_root: vault_core::models::FileEntry = serde_json::from_slice(&bytes_root).unwrap();
    assert_eq!(
        entry_root.folder_id, None,
        "RV-017: PATCH with folder_id:null MUST move file back to root"
    );

    // RV-018: 2.5 MiB text edit succeeds over LAN WebUI (> Axum's 2 MiB default!)
    let big_text = "A".repeat(2_500_000);
    let big_body = serde_json::json!({
        "content": big_text,
        "expected_blob_id": entry_root.blob_id
    })
    .to_string();
    let mut req_big = Request::builder()
        .method(Method::PUT)
        .uri(format!("/api/files/{}/text", f_sub.id))
        .header("cookie", &cookie)
        .header("content-type", "application/json")
        .body(Body::from(big_body))
        .unwrap();
    req_big.extensions_mut().insert(ConnectInfo(peer));
    let resp_big = app.clone().oneshot(req_big).await.unwrap();
    assert_eq!(
        resp_big.status(),
        StatusCode::OK,
        "RV-018: 2.5 MiB text save must succeed over LAN WebUI"
    );

    // RV-021 over LAN HTTP: reusing old expected_blob_id returns 409 Conflict!
    let stale_body = serde_json::json!({
        "content": "stale overwrite",
        "expected_blob_id": entry_root.blob_id
    })
    .to_string();
    let mut req_conflict = Request::builder()
        .method(Method::PUT)
        .uri(format!("/api/files/{}/text", f_sub.id))
        .header("cookie", &cookie)
        .header("content-type", "application/json")
        .body(Body::from(stale_body))
        .unwrap();
    req_conflict.extensions_mut().insert(ConnectInfo(peer));
    let resp_conflict = app.clone().oneshot(req_conflict).await.unwrap();
    assert_eq!(resp_conflict.status(), StatusCode::CONFLICT);

    // RV-018 symmetric cap: > 16 MiB rejected by core!
    let over_cap = "B".repeat(16 * 1024 * 1024 + 1);
    assert!(
        vault
            .update_text_file_checked(&f_sub.id, &over_cap, None)
            .await
            .is_err(),
        "RV-018: > 16 MiB text edit must be rejected symmetrically"
    );
}

#[tokio::test]
async fn rv022_rv023_rv024_rv025_file_kinds_thumb_salvage_path_dedup_and_trash_batch() {
    use vault_core::models::FileKind;

    let dir = TempDir::new().unwrap();
    let src_dir = TempDir::new().unwrap();
    let vault = init_fast_vault(dir.path(), "AuditRV022#2026").await;

    // RV-022: TypeScript `.ts`, `.env`, `.env.local`, `.gitignore`, `Dockerfile` -> Text; real MPEG-TS `.ts` -> Video!
    let ts_code = vault
        .import_from_reader(
            Cursor::new(b"export const x: number = 42;\n".to_vec()),
            "app.ts",
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(ts_code.kind, FileKind::Text);

    let mut mpeg_ts = vec![0u8; 188 * 4];
    for pkt in 0..4 {
        mpeg_ts[pkt * 188] = 0x47;
    }
    let ts_vid = vault
        .import_from_reader(Cursor::new(mpeg_ts), "clip.ts", None, None)
        .await
        .unwrap();
    assert_eq!(ts_vid.kind, FileKind::Video);

    for cfg_name in [".env", ".env.local", ".gitignore", "Dockerfile"] {
        let e = vault
            .import_from_reader(Cursor::new(b"KEY=VALUE\n".to_vec()), cfg_name, None, None)
            .await
            .unwrap();
        assert_eq!(
            e.kind,
            FileKind::Text,
            "RV-022: {cfg_name} must classify as Text"
        );
    }

    // Rename `.txt` -> `util.ts` preserves Text classification via content peek!
    let plain = vault
        .create_text_file("plain.txt", None, "export type Id = string;")
        .await
        .unwrap();
    let renamed = vault.rename_file(&plain.id, "util.ts").await.unwrap();
    assert_eq!(renamed.kind, FileKind::Text);

    // RV-024: Overlapping parent dir + child file in import_local_paths deduplicates cleanly!
    let overlap_dir = src_dir.path().join("OverlapDir");
    std::fs::create_dir_all(&overlap_dir).unwrap();
    let child_file = overlap_dir.join("only_once.txt");
    std::fs::write(&child_file, b"dedup-me").unwrap();
    let dedup_summary = vault
        .import_local_paths(vec![overlap_dir.clone(), child_file], None, false, |_| {})
        .await
        .unwrap();
    assert_eq!(
        dedup_summary.files_imported, 1,
        "RV-024: overlapping parent dir and child file must import once"
    );

    // RV-025: Batch-scoped Recycle Bin folder restore preserves earlier individually deleted child in Trash!
    let work = vault.create_folder("Work", None).await.unwrap();
    let file_a = vault
        .create_text_file("A.txt", Some(work.id.clone()), "A")
        .await
        .unwrap();
    let file_b = vault
        .create_text_file("B.txt", Some(work.id.clone()), "B")
        .await
        .unwrap();

    // First delete A individually, then delete entire Work folder (containing B)
    vault.delete_file(&file_a.id).await.unwrap();
    vault.delete_folder(&work.id).await.unwrap();

    // Restore Work folder -> B must be active again, while A MUST stay in Recycle Bin!
    vault.restore_folder(&work.id).await.unwrap();
    let active_in_work = vault
        .list_contents(Some(work.id.as_str()), None, None)
        .unwrap();
    let active_names: Vec<&str> = active_in_work
        .files
        .iter()
        .map(|f| f.name.as_str())
        .collect();
    assert_eq!(active_names, vec!["B.txt"]);
    let trash = vault.list_trash().unwrap();
    assert!(
        trash.files.iter().any(|f| f.id == file_a.id),
        "RV-025: earlier independently deleted child A must stay in Recycle Bin after restoring parent folder"
    );
    assert!(!trash.files.iter().any(|f| f.id == file_b.id));

    // RV-023: Full-index-loss salvage classifies derived small JPEG thumbnail as suspected_thumbnail!
    let mut small_jpeg = Vec::new();
    let img = image::RgbImage::from_pixel(64, 64, image::Rgb([120, 180, 220]));
    image::DynamicImage::ImageRgb8(img)
        .write_to(&mut Cursor::new(&mut small_jpeg), image::ImageFormat::Jpeg)
        .unwrap();
    let photo = vault
        .import_from_reader(Cursor::new(b"main".to_vec()), "photo.txt", None, None)
        .await
        .unwrap();
    vault.save_thumbnail(&photo.id, small_jpeg).await.unwrap();

    // Wipe index & index backups to trigger full-index-loss salvage
    let _ = std::fs::remove_file(dir.path().join("index.enc"));
    for i in 1..=3 {
        let _ = std::fs::remove_file(
            dir.path()
                .join(".meta_backups")
                .join(format!("index.enc.bak{i}")),
        );
    }
    let vault_salvage = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault_salvage.unlock("AuditRV022#2026").await.unwrap();
    let report = vault_salvage.verify_and_salvage_vault().await.unwrap();
    assert!(
        report.suspected_thumbnail_salvages >= 1,
        "RV-023: full-index-loss salvage must flag derived small JPEG thumbnails, report={report:?}"
    );
    assert!(
        report
            .salvaged_candidates
            .iter()
            .any(|c| c.classification == "suspected_thumbnail"),
        "RV-023: salvaged_candidates must include suspected_thumbnail classification"
    );
}

#[tokio::test]
async fn qa_lan_detailed_sessions_and_single_session_kick() {
    let dir = TempDir::new().unwrap();
    let vault = init_fast_vault(dir.path(), "LanSess#2026").await;
    let note = vault
        .create_text_file("secret.txt", None, "hello-lan-sessions")
        .await
        .unwrap();

    let app = build_lan_router(vault.clone());
    let peer_phone: SocketAddr = "192.168.1.21:51001".parse().unwrap();
    let peer_pc: SocketAddr = "192.168.1.35:51002".parse().unwrap();

    let ua_phone = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
    let ua_pc = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0";

    // Login Client 1 (Android phone) with custom User-Agent
    let mut login1 = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header("content-type", "application/json")
        .header("user-agent", ua_phone)
        .body(Body::from(r#"{"password":"LanSess#2026"}"#))
        .unwrap();
    login1.extensions_mut().insert(ConnectInfo(peer_phone));
    let r1 = app.clone().oneshot(login1).await.unwrap();
    assert_eq!(r1.status(), StatusCode::OK);
    let cookie1 = r1
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();

    // Login Client 2 (Windows Edge PC) with custom User-Agent
    let mut login2 = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header("content-type", "application/json")
        .header("user-agent", ua_pc)
        .body(Body::from(r#"{"password":"LanSess#2026"}"#))
        .unwrap();
    login2.extensions_mut().insert(ConnectInfo(peer_pc));
    let r2 = app.clone().oneshot(login2).await.unwrap();
    assert_eq!(r2.status(), StatusCode::OK);
    let cookie2 = r2
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();

    // Client 1 requests /api/list AND issues a per-file stream ticket
    let list1 = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            "/api/list",
            Some(&cookie1),
            None,
            peer_phone,
        ))
        .await
        .unwrap();
    assert_eq!(list1.status(), StatusCode::OK);

    let tick_resp = app
        .clone()
        .oneshot(make_req(
            Method::POST,
            &format!("/api/files/{}/ticket", note.id),
            Some(&cookie1),
            None,
            peer_phone,
        ))
        .await
        .unwrap();
    assert_eq!(tick_resp.status(), StatusCode::OK);
    let tick_bytes = axum::body::to_bytes(tick_resp.into_body(), 1024 * 64)
        .await
        .unwrap();
    let tick_json: serde_json::Value = serde_json::from_slice(&tick_bytes).unwrap();
    let ticket1 = tick_json["ticket"].as_str().unwrap().to_string();

    // Client 2 requests /api/list
    let list2 = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            "/api/list",
            Some(&cookie2),
            None,
            peer_pc,
        ))
        .await
        .unwrap();
    assert_eq!(list2.status(), StatusCode::OK);

    // Inspect detailed session list
    let sessions = vault.list_lan_sessions();
    assert_eq!(sessions.len(), 2);
    let phone_sess = sessions
        .iter()
        .find(|s| s.client_ip == "192.168.1.21")
        .expect("phone session missing");
    let pc_sess = sessions
        .iter()
        .find(|s| s.client_ip == "192.168.1.35")
        .expect("pc session missing");

    assert_eq!(phone_sess.device_kind, "mobile");
    assert_eq!(phone_sess.device_label, "Android 手机 · Chrome");
    assert!(phone_sess.request_count >= 3);
    assert!(phone_sess.session_id.starts_with("S-"));
    assert!(
        !cookie1.contains(&phone_sess.session_id),
        "session_id must not leak raw secret token"
    );

    assert_eq!(pc_sess.device_kind, "desktop");
    assert_eq!(pc_sess.device_label, "Windows · Edge");
    assert!(pc_sess.request_count >= 2);

    // Kick ONLY Client 1 by session_id -> Client 1 cookie & ticket revoked immediately, Client 2 stays alive!
    assert!(vault.revoke_lan_session_by_id(&phone_sess.session_id));
    assert_eq!(vault.list_lan_sessions().len(), 1);

    let list1_after = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            "/api/list",
            Some(&cookie1),
            None,
            peer_phone,
        ))
        .await
        .unwrap();
    assert_eq!(list1_after.status(), StatusCode::UNAUTHORIZED);

    let stream1_after = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            &format!("/api/files/{}/stream?ticket={ticket1}", note.id),
            None,
            None,
            peer_phone,
        ))
        .await
        .unwrap();
    assert_eq!(
        stream1_after.status(),
        StatusCode::UNAUTHORIZED,
        "kicking a single LAN session must immediately revoke its issued stream tickets too"
    );

    let list2_after = app
        .clone()
        .oneshot(make_req(
            Method::GET,
            "/api/list",
            Some(&cookie2),
            None,
            peer_pc,
        ))
        .await
        .unwrap();
    assert_eq!(
        list2_after.status(),
        StatusCode::OK,
        "other LAN sessions must remain unaffected when kicking one device"
    );
}

#[tokio::test]
async fn qa_deep_health_check_emits_byte_file_progress_and_cancels_cleanly() {
    use std::sync::{Arc, Mutex};
    use vault_core::error::VaultError;
    use vault_core::models::HealthCheckProgress;

    let dir = TempDir::new().unwrap();
    let vault = init_fast_vault(dir.path(), "HealthProg#2026").await;

    // Import 5 multi-chunk files (~600 KiB each => ~3 MiB total)
    for i in 0..5 {
        let data = vec![(i as u8).wrapping_add(11); 600 * 1024];
        vault
            .import_from_reader(Cursor::new(data), &format!("video_{i}.bin"), None, None)
            .await
            .unwrap();
    }

    // 1. Deep AEAD verification emits progressive byte/file updates and finishes with phase="done"
    let events: Arc<Mutex<Vec<HealthCheckProgress>>> = Arc::new(Mutex::new(Vec::new()));
    let ev_sink = events.clone();
    let report = vault
        .verify_and_salvage_vault_with_progress(true, move |p| {
            ev_sink.lock().unwrap().push(p);
        })
        .await
        .unwrap();

    assert!(report.deep_verified);
    assert_eq!(report.healthy_files, 5);
    assert_eq!(report.missing_or_corrupt_files.len(), 0);
    let recorded = events.lock().unwrap().clone();
    assert!(
        recorded.len() >= 3,
        "expected multiple progress phases, got {}",
        recorded.len()
    );
    assert_eq!(recorded.first().unwrap().phase, "verifying");
    assert_eq!(recorded.first().unwrap().total_files, 5);
    assert_eq!(recorded.first().unwrap().total_bytes, 5 * 600 * 1024);
    assert_eq!(recorded.last().unwrap().phase, "done");
    assert_eq!(recorded.last().unwrap().processed_bytes, 5 * 600 * 1024);
    assert_eq!(recorded.last().unwrap().completed_files, 5);

    // 2. Cancelling mid-verification aborts immediately with VaultError::Cancelled
    let v_cancel = vault.clone();
    let cancel_err = vault
        .verify_and_salvage_vault_with_progress(true, move |p| {
            if p.phase == "verifying" {
                v_cancel.cancel_health_check();
            }
        })
        .await
        .expect_err("cancelled deep verification must return VaultError::Cancelled");
    assert!(
        matches!(cancel_err, VaultError::Cancelled(_)),
        "expected VaultError::Cancelled, got: {cancel_err:?}"
    );

    // 3. Subsequent run after cancellation succeeds cleanly (cancel slot was reset!)
    let retry_report = vault.verify_and_salvage_vault_opts(true).await.unwrap();
    assert_eq!(retry_report.healthy_files, 5);
}

#[tokio::test]
async fn qa_audio_cover_lyrics_embedded_and_sibling_lrc_and_lan_endpoints() {
    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use std::net::SocketAddr;
    use tower::ServiceExt;
    use vault_core::models::{AudioPlaybackMeta, VaultConfig};
    use vault_core::server::build_lan_router;

    fn synchsafe(n: u32) -> [u8; 4] {
        [
            ((n >> 21) & 0x7F) as u8,
            ((n >> 14) & 0x7F) as u8,
            ((n >> 7) & 0x7F) as u8,
            (n & 0x7F) as u8,
        ]
    }
    fn id3v24_frame(id: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(10 + body.len());
        out.extend_from_slice(id);
        out.extend_from_slice(&synchsafe(body.len() as u32));
        out.extend_from_slice(&[0x00, 0x00]);
        out.extend_from_slice(body);
        out
    }
    fn build_mp3_with_id3(
        title: Option<&str>,
        artist: Option<&str>,
        album: Option<&str>,
        uslt_lyrics: Option<&str>,
        cover_jpeg: Option<&[u8]>,
    ) -> Vec<u8> {
        let mut frames = Vec::new();
        if let Some(t) = title {
            let mut b = vec![0x03];
            b.extend_from_slice(t.as_bytes());
            frames.extend_from_slice(&id3v24_frame(b"TIT2", &b));
        }
        if let Some(a) = artist {
            let mut b = vec![0x03];
            b.extend_from_slice(a.as_bytes());
            frames.extend_from_slice(&id3v24_frame(b"TPE1", &b));
        }
        if let Some(al) = album {
            let mut b = vec![0x03];
            b.extend_from_slice(al.as_bytes());
            frames.extend_from_slice(&id3v24_frame(b"TALB", &b));
        }
        if let Some(lyr) = uslt_lyrics {
            let mut b = vec![0x03];
            b.extend_from_slice(b"zho");
            b.push(0x00); // empty description
            b.extend_from_slice(lyr.as_bytes());
            frames.extend_from_slice(&id3v24_frame(b"USLT", &b));
        }
        if let Some(jpg) = cover_jpeg {
            let mut b = vec![0x03];
            b.extend_from_slice(b"image/jpeg\0");
            b.push(0x03); // Front Cover
            b.push(0x00); // empty description
            b.extend_from_slice(jpg);
            frames.extend_from_slice(&id3v24_frame(b"APIC", &b));
        }

        let mut mp3 = Vec::new();
        if !frames.is_empty() {
            mp3.extend_from_slice(b"ID3");
            mp3.extend_from_slice(&[0x04, 0x00, 0x00]); // ID3v2.4
            mp3.extend_from_slice(&synchsafe(frames.len() as u32));
            mp3.extend_from_slice(&frames);
        }
        // Append 16 valid silent MPEG-1 Layer III 128 kbps 44.1 kHz frames (417 bytes each)
        for _ in 0..16 {
            mp3.extend_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
            mp3.resize(mp3.len() + 413, 0);
        }
        mp3
    }

    // Generate real 16x16 JPEG cover & 16x16 PNG folder cover in RAM
    let mut jpg_bytes = Vec::new();
    let img = image::RgbImage::from_fn(16, 16, |x, y| {
        image::Rgb([(x * 16) as u8, (y * 16) as u8, 128])
    });
    image::DynamicImage::ImageRgb8(img.clone())
        .write_to(&mut Cursor::new(&mut jpg_bytes), image::ImageFormat::Jpeg)
        .unwrap();
    let mut png_bytes = Vec::new();
    image::DynamicImage::ImageRgb8(img)
        .write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
        .unwrap();

    let dir = TempDir::new().unwrap();
    let vault = init_fast_vault(dir.path(), "MusicTest#2026").await;

    // 1. Import MP3 with embedded tags, embedded LRC lyrics, and embedded JPEG cover
    let mp3_full = build_mp3_with_id3(
        Some("晴天"),
        Some("周杰伦"),
        Some("叶惠美"),
        Some("[00:01.00] 故事的小黄花\n[00:04.50] 从出生那年就飘着"),
        Some(&jpg_bytes),
    );
    let song1 = vault
        .import_from_reader(Cursor::new(mp3_full), "周杰伦 - 晴天.mp3", None, None)
        .await
        .unwrap();
    assert!(
        song1.thumb_blob_id.is_some(),
        "importing audio with embedded cover art must automatically create encrypted album thumbnail"
    );

    let meta1 = vault.get_audio_playback_meta(&song1.id).await.unwrap();
    assert_eq!(meta1.title.as_deref(), Some("晴天"));
    assert_eq!(meta1.artist.as_deref(), Some("周杰伦"));
    assert_eq!(meta1.album.as_deref(), Some("叶惠美"));
    assert_eq!(meta1.codec.as_deref(), Some("MP3"));
    assert_eq!(meta1.sample_rate_hz, Some(44100));
    assert!(meta1.has_cover);
    assert_eq!(meta1.cover_source.as_deref(), Some("embedded"));
    assert_eq!(meta1.lyrics_source.as_deref(), Some("embedded"));
    assert!(meta1
        .lyrics
        .as_deref()
        .unwrap_or("")
        .contains("故事的小黄花"));

    let (cov_bytes, cov_mime) = vault
        .read_audio_cover_bytes(&song1.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cov_mime, "image/jpeg");
    assert_eq!(&cov_bytes[0..3], &[0xFF, 0xD8, 0xFF]);

    // 2. Add matching external sibling `.lrc` -> takes priority over embedded lyrics!
    vault
        .import_from_reader(
            Cursor::new(b"[00:01.20] External LRC Line\n[00:01.20] \xE5\xA4\x96\xE6\x8C\x82\xE5\x8F\x8C\xE8\xAF\xAD\xE6\xAD\x8C\xE8\xAF\x8D".to_vec()),
            "周杰伦 - 晴天.lrc",
            None,
            None,
        )
        .await
        .unwrap();
    let meta1_lrc = vault.get_audio_playback_meta(&song1.id).await.unwrap();
    assert_eq!(meta1_lrc.lyrics_source.as_deref(), Some("lrc_file"));
    assert_eq!(
        meta1_lrc.lyrics_file_name.as_deref(),
        Some("周杰伦 - 晴天.lrc")
    );
    assert!(meta1_lrc
        .lyrics
        .as_deref()
        .unwrap_or("")
        .contains("外挂双语歌词"));

    // 3. Coverless MP3 in a subfolder falls back cleanly to sibling `cover.png`
    let album_dir = vault.create_folder("AlbumFolder", None).await.unwrap();
    let mp3_plain = build_mp3_with_id3(Some("Track 2"), Some("Tester"), None, None, None);
    let song2 = vault
        .import_from_reader(
            Cursor::new(mp3_plain),
            "track2.mp3",
            Some(album_dir.id.clone()),
            None,
        )
        .await
        .unwrap();
    assert!(song2.thumb_blob_id.is_none());
    vault
        .import_from_reader(
            Cursor::new(png_bytes),
            "cover.png",
            Some(album_dir.id.clone()),
            None,
        )
        .await
        .unwrap();
    let meta2 = vault.get_audio_playback_meta(&song2.id).await.unwrap();
    assert!(meta2.has_cover);
    assert_eq!(meta2.cover_source.as_deref(), Some("folder_image"));
    let (cov2_bytes, cov2_mime) = vault
        .read_audio_cover_bytes(&song2.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cov2_mime, "image/png");
    assert_eq!(&cov2_bytes[0..8], b"\x89PNG\r\n\x1a\n");

    // 4. Verify LAN HTTP `/api/files/{id}/audio-meta` & `/cover` enforce auth and work in Read-Only mode
    vault
        .update_config(VaultConfig {
            lan_read_only: true,
            ..Default::default()
        })
        .unwrap();
    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "192.168.1.44:50000".parse().unwrap();

    // Unauthenticated -> 401
    let mut unauth = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/files/{}/audio-meta", song1.id))
        .body(Body::empty())
        .unwrap();
    unauth
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(peer));
    assert_eq!(
        app.clone().oneshot(unauth).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );

    // Authenticated Read-Only -> 200 OK for both /audio-meta and /cover with Cache-Control: no-store
    let tok = vault.create_lan_session_with_meta("192.168.1.44".into(), "iPhone Safari".into());
    let mut meta_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/files/{}/audio-meta", song1.id))
        .header(header::AUTHORIZATION, format!("Bearer {tok}"))
        .body(Body::empty())
        .unwrap();
    meta_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(peer));
    let meta_resp = app.clone().oneshot(meta_req).await.unwrap();
    assert_eq!(meta_resp.status(), StatusCode::OK);
    assert!(meta_resp
        .headers()
        .get(header::CACHE_CONTROL)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("no-store"));
    let body_bytes = axum::body::to_bytes(meta_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let parsed: AudioPlaybackMeta = serde_json::from_slice(&body_bytes).unwrap();
    assert_eq!(parsed.title.as_deref(), Some("晴天"));
    assert_eq!(parsed.lyrics_source.as_deref(), Some("lrc_file"));

    let mut cov_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/files/{}/cover", song1.id))
        .header(header::COOKIE, format!("rv_session={tok}"))
        .body(Body::empty())
        .unwrap();
    cov_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(peer));
    let cov_resp = app.clone().oneshot(cov_req).await.unwrap();
    assert_eq!(cov_resp.status(), StatusCode::OK);
    assert_eq!(
        cov_resp.headers().get(header::CONTENT_TYPE).unwrap(),
        "image/jpeg"
    );
    let cov_http_bytes = axum::body::to_bytes(cov_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    assert_eq!(&cov_http_bytes[0..3], &[0xFF, 0xD8, 0xFF]);
}

#[tokio::test]
async fn qa_f1_f3_move_noop_partial_dedup_and_http_contract() {
    use axum::http::header;
    use vault_core::models::FileEntry;

    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.init_vault("MoveAudit#2026!").await.unwrap();

    let dir_a = vault.create_folder("DirA", None).await.unwrap();
    let dir_b = vault.create_folder("DirB", None).await.unwrap();
    let f_a = vault.create_text_file("a.txt", None, "a").await.unwrap();
    let f_b = vault.create_text_file("b.txt", None, "b").await.unwrap();
    let f_c = vault
        .create_text_file("c.txt", Some(dir_a.id.clone()), "c")
        .await
        .unwrap();
    let f_root = vault
        .create_text_file("root.txt", None, "root")
        .await
        .unwrap();

    let index_path = dir.path().join("index.enc");

    // 1. F3 single-file move_file: root -> root no-op MUST NOT mutate updated_at or rewrite index.enc
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    let index_before_root_noop = std::fs::read(&index_path).unwrap();
    let moved_root_noop = vault.move_file(&f_root.id, None).await.unwrap();
    assert_eq!(moved_root_noop.folder_id, None);
    assert_eq!(
        moved_root_noop.updated_at, f_root.updated_at,
        "F3: root->root single move_file must not pollute updated_at"
    );
    assert_eq!(
        std::fs::read(&index_path).unwrap(),
        index_before_root_noop,
        "F3: root->root single move_file must skip commit_index_change"
    );

    // 2. F3 single-file move_file: folder -> same folder no-op MUST NOT mutate updated_at or rewrite index.enc
    let index_before_folder_noop = std::fs::read(&index_path).unwrap();
    let moved_same_folder = vault
        .move_file(&f_c.id, Some(dir_a.id.clone()))
        .await
        .unwrap();
    assert_eq!(
        moved_same_folder.folder_id.as_deref(),
        Some(dir_a.id.as_str())
    );
    assert_eq!(
        moved_same_folder.updated_at, f_c.updated_at,
        "F3: same-folder single move_file must not pollute updated_at"
    );
    assert_eq!(
        std::fs::read(&index_path).unwrap(),
        index_before_folder_noop,
        "F3: same-folder single move_file must skip commit_index_change"
    );

    // 3. F1 + F3 batch_move_files: partial success (1 active + 1 trashed) -> moved == 1
    vault.delete_file(&f_b.id).await.unwrap();
    let moved_partial = vault
        .batch_move_files(&[f_a.id.clone(), f_b.id.clone()], Some(dir_a.id.clone()))
        .await
        .unwrap();
    assert_eq!(moved_partial, 1);
    let a_after_move = vault.get_file_entry(&f_a.id).unwrap();
    assert_eq!(a_after_move.folder_id.as_deref(), Some(dir_a.id.as_str()));

    // 4. F3 batch_move_files: repeating exact same move MUST return 0, preserve updated_at & skip commit
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    let index_before_batch_noop = std::fs::read(&index_path).unwrap();
    let moved_repeat = vault
        .batch_move_files(&[f_a.id.clone(), f_b.id.clone()], Some(dir_a.id.clone()))
        .await
        .unwrap();
    assert_eq!(
        moved_repeat, 0,
        "F3: repeated batch_move_files to same folder must return 0"
    );
    assert_eq!(
        vault.get_file_entry(&f_a.id).unwrap().updated_at,
        a_after_move.updated_at,
        "F3: repeated batch_move_files must not pollute updated_at"
    );
    assert_eq!(
        std::fs::read(&index_path).unwrap(),
        index_before_batch_noop,
        "F3: no-op batch_move_files must skip commit_index_change"
    );

    // 5. F3 batch_move_files: mixed sources + duplicate IDs (f_c already in DirA, f_root in root, f_b trashed)
    let c_before_mixed = vault.get_file_entry(&f_c.id).unwrap();
    let moved_mixed = vault
        .batch_move_files(
            &[
                f_c.id.clone(),
                f_c.id.clone(),
                f_root.id.clone(),
                f_root.id.clone(),
                f_b.id.clone(),
            ],
            Some(dir_a.id.clone()),
        )
        .await
        .unwrap();
    assert_eq!(
        moved_mixed, 1,
        "F3: only f_root changed folder; already-in-target f_c, duplicate IDs, and trashed f_b must not inflate moved"
    );
    assert_eq!(
        vault.get_file_entry(&f_c.id).unwrap().updated_at,
        c_before_mixed.updated_at,
        "F3: mixed batch move must preserve updated_at of files already in target folder"
    );
    assert_eq!(
        vault
            .get_file_entry(&f_root.id)
            .unwrap()
            .folder_id
            .as_deref(),
        Some(dir_a.id.as_str())
    );

    // 6. Verify HTTP WebUI adapter contract (PATCH /api/files/{id} & POST /api/batch/move)
    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "192.168.1.50:50001".parse().unwrap();
    let tok = vault.create_lan_session_with_meta("192.168.1.50".into(), "Windows · Edge".into());

    // HTTP single-file no-op move to DirA preserves updated_at & index.enc
    let index_before_http_noop = std::fs::read(&index_path).unwrap();
    let mut patch_req = Request::builder()
        .method(Method::PATCH)
        .uri(format!("/api/files/{}", f_c.id))
        .header(header::AUTHORIZATION, format!("Bearer {tok}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(format!(r#"{{"folder_id":"{}"}}"#, dir_a.id)))
        .unwrap();
    patch_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(peer));
    let patch_resp = app.clone().oneshot(patch_req).await.unwrap();
    assert_eq!(patch_resp.status(), StatusCode::OK);
    let patch_entry: FileEntry = serde_json::from_slice(
        &axum::body::to_bytes(patch_resp.into_body(), 1024 * 64)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(patch_entry.updated_at, c_before_mixed.updated_at);
    assert_eq!(std::fs::read(&index_path).unwrap(), index_before_http_noop);

    // HTTP batch move mixed: f_a (DirA -> DirB) + f_b (trashed) -> moved == 1
    let mut batch_req = Request::builder()
        .method(Method::POST)
        .uri("/api/batch/move")
        .header(header::AUTHORIZATION, format!("Bearer {tok}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(format!(
            r#"{{"file_ids":["{}","{}"],"folder_id":"{}"}}"#,
            f_a.id, f_b.id, dir_b.id
        )))
        .unwrap();
    batch_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(peer));
    let batch_resp = app.clone().oneshot(batch_req).await.unwrap();
    assert_eq!(batch_resp.status(), StatusCode::OK);
    let batch_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(batch_resp.into_body(), 1024 * 64)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(batch_json["moved"], 1);

    // HTTP batch move to root (null): f_a (DirB -> root) + f_c (DirA -> root) -> moved == 2; repeat -> 0
    let mut root_req = Request::builder()
        .method(Method::POST)
        .uri("/api/batch/move")
        .header(header::AUTHORIZATION, format!("Bearer {tok}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(format!(
            r#"{{"file_ids":["{}","{}"],"folder_id":null}}"#,
            f_a.id, f_c.id
        )))
        .unwrap();
    root_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(peer));
    let root_resp = app.clone().oneshot(root_req).await.unwrap();
    assert_eq!(root_resp.status(), StatusCode::OK);
    let root_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(root_resp.into_body(), 1024 * 64)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(root_json["moved"], 2);

    let mut root_repeat_req = Request::builder()
        .method(Method::POST)
        .uri("/api/batch/move")
        .header(header::AUTHORIZATION, format!("Bearer {tok}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(format!(
            r#"{{"file_ids":["{}","{}"],"folder_id":null}}"#,
            f_a.id, f_c.id
        )))
        .unwrap();
    root_repeat_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(peer));
    let root_repeat_resp = app.clone().oneshot(root_repeat_req).await.unwrap();
    assert_eq!(root_repeat_resp.status(), StatusCode::OK);
    let root_repeat_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(root_repeat_resp.into_body(), 1024 * 64)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(root_repeat_json["moved"], 0);
}

#[tokio::test]
async fn qa_f1_batch_delete_restore_purge_count_contract() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.init_vault("BatchContract#2026!").await.unwrap();

    let parent = vault.create_folder("Bundle", None).await.unwrap();
    let _child1 = vault
        .create_text_file("in1.txt", Some(parent.id.clone()), "1")
        .await
        .unwrap();
    let _child2 = vault
        .create_text_file("in2.txt", Some(parent.id.clone()), "2")
        .await
        .unwrap();
    let solo = vault
        .create_text_file("solo.txt", None, "solo")
        .await
        .unwrap();
    let index_path = dir.path().join("index.enc");

    // Contract: batch_delete_items returns total affected items (1 folder + 2 nested files + 1 solo = 4)
    let del_count = vault
        .batch_delete_items(from_ref(&solo.id), from_ref(&parent.id))
        .await
        .unwrap();
    assert_eq!(del_count, 4);

    // Repeating batch_delete_items on already-trashed items returns 0 and skips commit
    let index_before_del_noop = std::fs::read(&index_path).unwrap();
    let del_repeat = vault
        .batch_delete_items(from_ref(&solo.id), from_ref(&parent.id))
        .await
        .unwrap();
    assert_eq!(del_repeat, 0);
    assert_eq!(std::fs::read(&index_path).unwrap(), index_before_del_noop);

    // Contract: batch_restore_items returns total restored items (4); repeat returns 0 & skips commit
    let res_count = vault
        .batch_restore_items(from_ref(&solo.id), from_ref(&parent.id))
        .await
        .unwrap();
    assert_eq!(res_count, 4);

    let index_before_res_noop = std::fs::read(&index_path).unwrap();
    let res_repeat = vault
        .batch_restore_items(from_ref(&solo.id), from_ref(&parent.id))
        .await
        .unwrap();
    assert_eq!(res_repeat, 0);
    assert_eq!(std::fs::read(&index_path).unwrap(), index_before_res_noop);

    // Contract: batch_purge_items returns total purged items (4); repeat returns 0 & skips commit
    vault
        .batch_delete_items(from_ref(&solo.id), from_ref(&parent.id))
        .await
        .unwrap();
    let purge_count = vault
        .batch_purge_items(from_ref(&solo.id), from_ref(&parent.id))
        .await
        .unwrap();
    assert_eq!(purge_count, 4);

    let index_before_purge_noop = std::fs::read(&index_path).unwrap();
    let purge_repeat = vault
        .batch_purge_items(from_ref(&solo.id), from_ref(&parent.id))
        .await
        .unwrap();
    assert_eq!(purge_repeat, 0);
    assert_eq!(std::fs::read(&index_path).unwrap(), index_before_purge_noop);
}

#[tokio::test]
async fn qa_f2_same_name_subfolders_move_by_distinct_id() {
    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.init_vault("SameNameDir#2026!").await.unwrap();

    let home = vault.create_folder("家庭", None).await.unwrap();
    let work = vault.create_folder("工作", None).await.unwrap();
    let home_photos = vault
        .create_folder("照片", Some(home.id.clone()))
        .await
        .unwrap();
    let work_photos = vault
        .create_folder("照片", Some(work.id.clone()))
        .await
        .unwrap();
    assert!(matches!(
        vault.create_folder("照片", Some(work.id.clone())).await,
        Err(vault_core::error::VaultError::Conflict(_))
    ));
    let work_photos_dup = vault
        .create_folder("照片 (1)", Some(work.id.clone()))
        .await
        .unwrap();
    assert_ne!(home_photos.id, work_photos.id);
    assert_ne!(work_photos.id, work_photos_dup.id);

    let f1 = vault.create_text_file("f1.txt", None, "1").await.unwrap();
    let f2 = vault.create_text_file("f2.txt", None, "2").await.unwrap();

    vault
        .move_file(&f1.id, Some(home_photos.id.clone()))
        .await
        .unwrap();
    vault
        .move_file(&f2.id, Some(work_photos.id.clone()))
        .await
        .unwrap();

    let in_home = vault
        .list_contents(Some(&home_photos.id), None, None)
        .unwrap();
    let in_work = vault
        .list_contents(Some(&work_photos.id), None, None)
        .unwrap();
    let in_work_dup = vault
        .list_contents(Some(&work_photos_dup.id), None, None)
        .unwrap();

    assert_eq!(in_home.files.len(), 1);
    assert_eq!(in_home.files[0].id, f1.id);
    assert_eq!(in_work.files.len(), 1);
    assert_eq!(in_work.files[0].id, f2.id);
    assert!(in_work_dup.files.is_empty());
}

#[tokio::test]
async fn qa_perf2_paged_listing_http_cursor_and_revision_contract() {
    use axum::http::header;
    use vault_core::models::PagedListingResponse;

    let dir = TempDir::new().unwrap();
    let vault = VaultManager::new(dir.path().to_path_buf()).unwrap();
    vault.init_vault("PagedList#2026!").await.unwrap();

    let sub = vault.create_folder("SubDir", None).await.unwrap();
    for i in 1..=15 {
        vault
            .create_text_file(&format!("第{i}章.txt"), None, "hello")
            .await
            .unwrap();
    }
    vault
        .create_text_file("nested.txt", Some(sub.id.clone()), "nested")
        .await
        .unwrap();

    let app = build_lan_router(vault.clone());
    let peer: SocketAddr = "192.168.1.60:50002".parse().unwrap();

    // 1. Unauthenticated -> 401
    let mut unauth = Request::builder()
        .method(Method::GET)
        .uri("/api/list/paged?limit=5")
        .body(Body::empty())
        .unwrap();
    unauth
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(peer));
    assert_eq!(
        app.clone().oneshot(unauth).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );

    let tok = vault.create_lan_session_with_meta("192.168.1.60".into(), "Windows · Edge".into());
    let get_paged = |qs: &str| {
        let mut req = Request::builder()
            .method(Method::GET)
            .uri(format!("/api/list/paged{qs}"))
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .body(Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(axum::extract::ConnectInfo(peer));
        req
    };

    // 2. Walk all 15 root files in natural name ascending order (limit=6 -> 6 + 6 + 3 = 15)
    let mut all_names = Vec::new();
    let mut cursor: Option<String> = None;
    let mut first_cursor: Option<String> = None;
    let mut page_idx = 0usize;
    loop {
        page_idx += 1;
        let qs = match &cursor {
            Some(c) => format!("?sort_field=name&sort_dir=asc&limit=6&cursor={c}"),
            None => "?sort_field=name&sort_dir=asc&limit=6".to_string(),
        };
        let resp = app.clone().oneshot(get_paged(&qs)).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let raw_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let raw_json: serde_json::Value = serde_json::from_slice(&raw_bytes).unwrap();
        // Lightweight file DTOs must NOT serialize storage-internal `blob_id`, `tags`, `deleted_at`, or `delete_batch_id`
        for file_obj in raw_json["files"].as_array().unwrap() {
            assert!(
                file_obj.get("blob_id").is_none(),
                "paged file DTO leaked blob_id: {file_obj}"
            );
            assert!(
                file_obj.get("tags").is_none(),
                "paged file DTO leaked tags: {file_obj}"
            );
            assert!(
                file_obj.get("deleted_at").is_none(),
                "paged file DTO leaked deleted_at: {file_obj}"
            );
            assert!(
                file_obj.get("delete_batch_id").is_none(),
                "paged file DTO leaked delete_batch_id: {file_obj}"
            );
        }

        let page: PagedListingResponse = serde_json::from_slice(&raw_bytes).unwrap();
        assert_eq!(page.total_files, 15);
        assert!(!page.revision_changed);
        if page_idx == 1 {
            assert!(page.stats.is_some());
            assert!(page.folders.as_ref().unwrap().len() == 1);
            first_cursor = page.next_cursor.clone();
        } else {
            assert!(page.stats.is_none());
            assert!(page.all_folders.is_none());
        }
        all_names.extend(page.files.into_iter().map(|f| f.name));
        if !page.has_more {
            break;
        }
        cursor = page.next_cursor;
    }

    let expected: Vec<String> = (1..=15).map(|i| format!("第{i}章.txt")).collect();
    assert_eq!(all_names, expected);

    // 3. Metadata-only query (limit=0) returns stats + all_folders with zero file items
    let meta_resp = app
        .clone()
        .oneshot(get_paged("?limit=0&include_meta=true"))
        .await
        .unwrap();
    assert_eq!(meta_resp.status(), StatusCode::OK);
    let meta_page: PagedListingResponse = serde_json::from_slice(
        &axum::body::to_bytes(meta_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(meta_page.files.is_empty());
    assert_eq!(meta_page.total_files, 15);
    assert_eq!(meta_page.stats.unwrap().total_files, 16);

    // 4. Stale cursor after a vault mutation signals `revision_changed: true` cleanly
    vault
        .create_text_file("第16章.txt", None, "new")
        .await
        .unwrap();
    let stale_resp = app
        .clone()
        .oneshot(get_paged(&format!(
            "?sort_field=name&sort_dir=asc&limit=6&cursor={}",
            first_cursor.unwrap()
        )))
        .await
        .unwrap();
    assert_eq!(stale_resp.status(), StatusCode::OK);
    let stale_page: PagedListingResponse = serde_json::from_slice(
        &axum::body::to_bytes(stale_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(stale_page.revision_changed);
    assert_eq!(stale_page.total_files, 16);
    assert_eq!(stale_page.files.len(), 6);
    assert!(stale_page.stats.is_some());
}
