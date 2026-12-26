use crate::blob::BlobRangeReader;
use crate::error::{VaultError, VaultResult};
use crate::models::{
    DuplicateCleanup, DuplicateProgress, DuplicateReport, DuplicateReview, DuplicateReviewRequest,
    FileKind, LanServerStatus, RenameChange, RenameIssue, SpaceUsage,
};
use crate::tls::{
    build_rustls_config, detect_lan_endpoints, ensure_rustls_provider, ensure_tls_certificate,
};
use crate::vault::VaultManager;
use axum::body::Body;
use axum::extract::{
    ConnectInfo, DefaultBodyLimit, FromRequestParts, Multipart, Path as AxumPath, Query, State,
};
use axum::http::header::{
    ACCEPT_RANGES, AUTHORIZATION, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH,
    CONTENT_RANGE, CONTENT_TYPE, COOKIE, EXPIRES, PRAGMA, RANGE, SET_COOKIE,
};
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use axum_server::accept::Accept;
use axum_server::tls_rustls::RustlsAcceptor;
use axum_server::Handle;
#[cfg(feature = "embedded-ui")]
use rust_embed::RustEmbed;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::future::Future;
use std::io::Read;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tower_http::cors::{AllowOrigin, CorsLayer};

const SESSION_COOKIE_NAME: &str = "rv_session";

#[cfg(feature = "embedded-ui")]
#[derive(RustEmbed)]
#[folder = "$CARGO_MANIFEST_DIR/../../ui/dist"]
struct UiAssets;

// ---------------- Range Parsing & Chunked Decryption Stream ----------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64, // inclusive
}

/// Parses a single HTTP `Range: bytes=...` header value against `total_len`.
pub fn parse_range_header(header_val: &str, total_len: u64) -> Option<Result<ByteRange, ()>> {
    let trimmed = header_val.trim();
    let spec = trimmed.strip_prefix("bytes=")?;
    // Only take the first range if multiple were sent
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;

    if total_len == 0 {
        return Some(Err(()));
    }

    if start_s.is_empty() {
        // Suffix range: bytes=-N (last N bytes)
        let suffix_len: u64 = end_s.parse().ok()?;
        if suffix_len == 0 {
            return Some(Err(()));
        }
        let start = total_len.saturating_sub(suffix_len);
        return Some(Ok(ByteRange {
            start,
            end: total_len - 1,
        }));
    }

    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return Some(Err(()));
    }

    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        let parsed_end: u64 = end_s.parse().ok()?;
        if parsed_end < start {
            return Some(Err(()));
        }
        parsed_end.min(total_len - 1)
    };

    Some(Ok(ByteRange { start, end }))
}

async fn stream_decrypted_file(
    vault: &VaultManager,
    file_id: &str,
    method: &Method,
    headers: &HeaderMap,
) -> VaultResult<Response> {
    let authorized = vault.session_guard();
    let (entry, blob_path, blob_header) = vault.open_file_for_stream(file_id).await?;
    if !authorized() {
        return Err(VaultError::Locked);
    }
    let total_len = blob_header.plaintext_len;

    let mut resp_builder = Response::builder()
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_TYPE, entry.mime_type.as_str())
        .header(CONTENT_DISPOSITION, "inline")
        .header(
            CACHE_CONTROL,
            "no-store, no-cache, must-revalidate, max-age=0, private",
        )
        .header(PRAGMA, "no-cache")
        .header(EXPIRES, "0");

    if total_len == 0 {
        return resp_builder
            .status(StatusCode::OK)
            .header(CONTENT_LENGTH, "0")
            .body(Body::empty())
            .map_err(|e| VaultError::Internal(e.to_string()));
    }

    let (status, range_start, range_end) =
        if let Some(range_hdr) = headers.get(RANGE).and_then(|v| v.to_str().ok()) {
            match parse_range_header(range_hdr, total_len) {
                Some(Ok(r)) => (StatusCode::PARTIAL_CONTENT, r.start, r.end),
                Some(Err(())) => {
                    return Response::builder()
                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                        .header(CONTENT_RANGE, format!("bytes */{total_len}"))
                        .body(Body::empty())
                        .map_err(|e| VaultError::Internal(e.to_string()));
                }
                None => (StatusCode::OK, 0, total_len - 1),
            }
        } else {
            (StatusCode::OK, 0, total_len - 1)
        };

    let content_len = range_end - range_start + 1;
    resp_builder = resp_builder
        .status(status)
        .header(CONTENT_LENGTH, content_len.to_string());

    if status == StatusCode::PARTIAL_CONTENT {
        resp_builder = resp_builder.header(
            CONTENT_RANGE,
            format!("bytes {range_start}-{range_end}/{total_len}"),
        );
    }

    if *method == Method::HEAD {
        return resp_builder
            .body(Body::empty())
            .map_err(|e| VaultError::Internal(e.to_string()));
    }

    // Stream decrypted chunks through a small bounded channel (constant ~1 MiB RAM even for 10GB video!)
    let (tx, rx) = mpsc::channel::<Result<bytes::Bytes, std::io::Error>>(4);

    let still_authorized = authorized.clone();
    tokio::task::spawn_blocking(move || {
        match BlobRangeReader::open(blob_path, blob_header, range_start, range_end) {
            Ok(mut reader) => loop {
                if !authorized() {
                    break;
                }
                match reader.next_bytes() {
                    Ok(Some(chunk)) => {
                        if tx.blocking_send(Ok(chunk)).is_err() {
                            // Client closed connection / seeked elsewhere
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(e) => {
                        let _ = tx.blocking_send(Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            e.to_string(),
                        )));
                        break;
                    }
                }
            },
            Err(e) => {
                let _ = tx.blocking_send(Err(std::io::Error::other(e.to_string())));
            }
        }
    });

    // Also stop any buffered chunks from crossing a lock or logout.
    let stream = futures_util::StreamExt::take_while(async_stream_from_mpsc(rx), move |_| {
        std::future::ready(still_authorized())
    });
    resp_builder
        .body(Body::from_stream(stream))
        .map_err(|e| VaultError::Internal(e.to_string()))
}

fn async_stream_from_mpsc(
    rx: mpsc::Receiver<Result<bytes::Bytes, std::io::Error>>,
) -> impl futures_util::Stream<Item = Result<bytes::Bytes, std::io::Error>> + Send + 'static {
    futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    })
}

// ---------------- Security Headers Middleware ----------------

async fn security_headers_middleware(req: Request<Body>, next: Next) -> Response {
    let mut resp = next.run(req).await;
    let h = resp.headers_mut();
    h.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-cache, must-revalidate, max-age=0, private"),
    );
    h.insert(PRAGMA, HeaderValue::from_static("no-cache"));
    h.insert(EXPIRES, HeaderValue::from_static("0"));
    h.insert(
        axum::http::HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        axum::http::HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(
        axum::http::HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("SAMEORIGIN"),
    );
    resp
}

// ---------------- Local Desktop Loopback Streaming Server ----------------

#[derive(Deserialize)]
struct TicketQuery {
    ticket: String,
}

async fn local_stream_handler(
    State(vault): State<Arc<VaultManager>>,
    method: Method,
    AxumPath(file_id): AxumPath<String>,
    Query(q): Query<TicketQuery>,
    headers: HeaderMap,
) -> VaultResult<Response> {
    if !vault.validate_stream_ticket(&q.ticket, &file_id) {
        return Err(VaultError::Unauthorized);
    }
    stream_decrypted_file(&vault, &file_id, &method, &headers).await
}

async fn local_thumb_handler(
    State(vault): State<Arc<VaultManager>>,
    AxumPath(file_id): AxumPath<String>,
    Query(q): Query<TicketQuery>,
) -> VaultResult<Response> {
    if !vault.validate_stream_ticket(&q.ticket, &file_id) {
        return Err(VaultError::Unauthorized);
    }
    serve_thumbnail_response(&vault, &file_id).await
}

async fn local_cover_handler(
    State(vault): State<Arc<VaultManager>>,
    AxumPath(file_id): AxumPath<String>,
    Query(q): Query<TicketQuery>,
) -> VaultResult<Response> {
    if !vault.validate_stream_ticket(&q.ticket, &file_id) {
        return Err(VaultError::Unauthorized);
    }
    serve_audio_cover_response(&vault, &file_id).await
}

fn parse_hls_segment_name(seg_name: &str) -> VaultResult<u32> {
    let inner = seg_name
        .strip_prefix("seg_")
        .and_then(|s| s.strip_suffix(".ts"))
        .ok_or_else(|| VaultError::InvalidInput("无效的 HLS 分片名称".to_string()))?;
    inner
        .parse::<u32>()
        .map_err(|_| VaultError::InvalidInput("无效的 HLS 分片序号".to_string()))
}

fn hls_playlist_response(m3u8: String) -> VaultResult<Response> {
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "application/vnd.apple.mpegurl; charset=utf-8")
        .header(CONTENT_LENGTH, m3u8.len().to_string())
        .body(Body::from(m3u8))
        .map_err(|e| VaultError::Internal(e.to_string()))
}

fn hls_segment_response(
    bytes: bytes::Bytes,
    cache_hit: bool,
    encoder: &'static str,
) -> VaultResult<Response> {
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "video/mp2t")
        .header(CONTENT_LENGTH, bytes.len().to_string())
        .header("x-vault-cache", if cache_hit { "HIT" } else { "MISS" })
        .header("x-vault-encoder", encoder)
        .body(Body::from(bytes))
        .map_err(|e| VaultError::Internal(e.to_string()))
}

// A thumbnail, cover or transcode can finish after the user has locked
// the desktop or signed out. Re-check the original grant before delivery.
async fn authorized_media<T>(
    vault: &VaultManager,
    operation: impl Future<Output = VaultResult<T>>,
) -> VaultResult<T> {
    let authorized = vault.session_guard();
    let result = operation.await?;
    if !authorized() {
        return Err(VaultError::Locked);
    }
    Ok(result)
}

async fn local_hls_playlist_handler(
    State(vault): State<Arc<VaultManager>>,
    AxumPath((file_id, profile)): AxumPath<(String, String)>,
    Query(q): Query<TicketQuery>,
) -> VaultResult<Response> {
    if !vault.validate_stream_ticket(&q.ticket, &file_id) {
        return Err(VaultError::Unauthorized);
    }
    let m3u8 = authorized_media(
        &vault,
        vault.get_hls_playlist(&file_id, &profile, Some(&q.ticket)),
    )
    .await?;
    hls_playlist_response(m3u8)
}

async fn local_hls_segment_handler(
    State(vault): State<Arc<VaultManager>>,
    AxumPath((file_id, profile, seg_name)): AxumPath<(String, String, String)>,
    Query(q): Query<TicketQuery>,
) -> VaultResult<Response> {
    if !vault.validate_stream_ticket(&q.ticket, &file_id) {
        return Err(VaultError::Unauthorized);
    }
    let seg_idx = parse_hls_segment_name(&seg_name)?;
    let (bytes, cache_hit, encoder) = authorized_media(
        &vault,
        vault.get_hls_segment_with_meta(&file_id, &profile, seg_idx),
    )
    .await?;
    hls_segment_response(bytes, cache_hit, encoder)
}

async fn serve_thumbnail_response(vault: &VaultManager, file_id: &str) -> VaultResult<Response> {
    match authorized_media(vault, vault.read_thumbnail_bytes(file_id)).await? {
        Some((bytes, mime)) => Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, mime)
            .header(CONTENT_LENGTH, bytes.len().to_string())
            .header(CONTENT_DISPOSITION, "inline")
            .body(Body::from(bytes))
            .map_err(|e| VaultError::Internal(e.to_string())),
        None => Ok(StatusCode::NOT_FOUND.into_response()),
    }
}

async fn serve_audio_cover_response(vault: &VaultManager, file_id: &str) -> VaultResult<Response> {
    match authorized_media(vault, vault.read_audio_cover_bytes(file_id)).await? {
        Some((bytes, mime)) => Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, mime)
            .header(CONTENT_LENGTH, bytes.len().to_string())
            .header(CONTENT_DISPOSITION, "inline")
            .body(Body::from(bytes))
            .map_err(|e| VaultError::Internal(e.to_string())),
        None => Ok(StatusCode::NOT_FOUND.into_response()),
    }
}

pub struct LocalMediaServer {
    pub port: u16,
    _handle: tokio::task::JoinHandle<()>,
}

impl LocalMediaServer {
    pub async fn start(vault: Arc<VaultManager>) -> VaultResult<Self> {
        let cors = CorsLayer::new()
            .allow_origin(AllowOrigin::predicate(|origin, _| {
                let s = origin.to_str().unwrap_or("");
                s == "tauri://localhost"
                    || s == "http://tauri.localhost"
                    || s == "https://tauri.localhost"
                    || s == "http://localhost:5173"
                    || s == "http://127.0.0.1:5173"
            }))
            .allow_credentials(true)
            .allow_methods([Method::GET, Method::HEAD, Method::OPTIONS])
            .allow_headers([RANGE, CONTENT_TYPE, AUTHORIZATION])
            .expose_headers([
                ACCEPT_RANGES,
                CONTENT_LENGTH,
                CONTENT_RANGE,
                CONTENT_TYPE,
                axum::http::HeaderName::from_static("x-vault-cache"),
                axum::http::HeaderName::from_static("x-vault-encoder"),
            ]);

        let app = Router::new()
            .route("/local/files/{id}/stream", get(local_stream_handler))
            .route("/local/files/{id}/thumb", get(local_thumb_handler))
            .route("/local/files/{id}/cover", get(local_cover_handler))
            .route(
                "/local/files/{id}/hls/{profile}/index.m3u8",
                get(local_hls_playlist_handler),
            )
            .route(
                "/local/files/{id}/hls/{profile}/{seg}",
                get(local_hls_segment_handler),
            )
            .layer(middleware::from_fn(security_headers_middleware))
            .layer(cors)
            .with_state(vault);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();

        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        Ok(Self {
            port,
            _handle: handle,
        })
    }
}

// ---------------- LAN HTTPS WebUI Server ----------------

/// Extracts all values for cookie `name` across ALL `Cookie` header lines.
/// Over HTTP/2 (RFC 9113 §8.2.3), browsers split multiple cookies into separate `cookie:`
/// headers; checking only `headers.get(COOKIE)` would miss `rv_session` whenever another cookie
/// on the same LAN host (e.g. from another port) or a stale duplicate appears first.
fn extract_cookies_all(headers: &HeaderMap, name: &str) -> Vec<String> {
    let mut values = Vec::new();
    for hdr in headers.get_all(COOKIE) {
        let Ok(raw) = hdr.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim() == name {
                    let val = v.trim();
                    if !val.is_empty() {
                        values.push(val.to_string());
                    }
                }
            }
        }
    }
    values
}

/// Extracts an in-memory fallback token from `Authorization: Bearer <token>` for browsers,
/// mobile PWAs, or self-signed HTTPS origins where `Set-Cookie` may be blocked or dropped.
fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    for hdr in headers.get_all(AUTHORIZATION) {
        let Ok(raw) = hdr.to_str() else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
            let tok = trimmed[7..].trim();
            if !tok.is_empty() {
                return Some(tok.to_string());
            }
        }
    }
    None
}

fn extract_user_agent(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
}

/// The router holds the desktop manager for setup. Protected handlers receive
/// only a handle bound to the requesting session, including multipart workers.
struct LanAuth {
    client: Arc<VaultManager>,
    token: String,
    via_cookie: bool,
}

fn authenticate_lan_headers(
    vault: &VaultManager,
    headers: &HeaderMap,
    activity: bool,
) -> Option<LanAuth> {
    let ua = extract_user_agent(headers);
    for token in extract_cookies_all(headers, SESSION_COOKIE_NAME) {
        if let Some(client) = vault.lan_client(&token, ua, true, activity) {
            return Some(LanAuth {
                client,
                token,
                via_cookie: true,
            });
        }
    }
    let token = extract_bearer_token(headers)?;
    let client = vault.lan_client(&token, ua, false, activity)?;
    Some(LanAuth {
        client,
        token,
        via_cookie: false,
    })
}

fn auth_error(vault: &VaultManager) -> VaultError {
    if vault.is_unlocked() || vault.active_lan_session_count() > 0 {
        VaultError::Unauthorized
    } else {
        VaultError::Locked
    }
}

impl FromRequestParts<Arc<VaultManager>> for LanAuth {
    type Rejection = VaultError;
    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        vault: &Arc<VaultManager>,
    ) -> Result<Self, Self::Rejection> {
        authenticate_lan_headers(vault, &parts.headers, true).ok_or_else(|| auth_error(vault))
    }
}

fn require_lan_media_auth(
    vault: &VaultManager,
    headers: &HeaderMap,
    file_id: &str,
    ticket: Option<&str>,
) -> VaultResult<Arc<VaultManager>> {
    authenticate_lan_headers(vault, headers, true)
        .map(|auth| auth.client)
        .or_else(|| ticket.and_then(|t| vault.lan_ticket_client(t, file_id)))
        .ok_or_else(|| auth_error(vault))
}

fn require_lan_writable(vault: &VaultManager) -> VaultResult<()> {
    if vault.config().lan_read_only {
        return Err(VaultError::Forbidden(
            "内网服务当前为只读预览模式".to_string(),
        ));
    }
    Ok(())
}

#[derive(Serialize)]
struct LanAuthStatus {
    can_login: bool,
    unlocked: bool,
    authenticated: bool,
    cookie_authenticated: bool,
    allow_lan_unlock: bool,
    read_only: bool,
    idle_remaining_secs: Option<u64>,
    state: crate::models::VaultLockState,
}

async fn api_auth_status(
    State(vault): State<Arc<VaultManager>>,
    headers: HeaderMap,
) -> Json<LanAuthStatus> {
    // Idle polls never extend a session. The UI may report recent input or
    // actual playback progress on this request, scoped to its own grant.
    let cfg = vault.config();
    let activity = headers
        .get("x-rustvault-activity")
        .is_some_and(|v| v == "1");
    let auth = authenticate_lan_headers(&vault, &headers, activity);
    let authenticated = auth.is_some();
    Json(LanAuthStatus {
        can_login: vault.is_unlocked() || cfg.allow_lan_unlock,
        unlocked: authenticated,
        authenticated,
        cookie_authenticated: auth.as_ref().is_some_and(|a| a.via_cookie),
        allow_lan_unlock: cfg.allow_lan_unlock,
        read_only: cfg.lan_read_only,
        idle_remaining_secs: auth.and_then(|a| a.client.idle_remaining_secs()),
        state: if authenticated {
            crate::models::VaultLockState::Unlocked
        } else {
            crate::models::VaultLockState::Locked
        },
    })
}

#[derive(Deserialize)]
struct LoginReq {
    password: String,
}

async fn api_auth_login(
    State(vault): State<Arc<VaultManager>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<LoginReq>,
) -> VaultResult<Response> {
    let ip = addr.ip().to_string();
    let user_agent = extract_user_agent(&headers).unwrap_or("").to_string();
    vault.check_login_throttle(&ip)?;

    let session_token = match vault.login_lan(&req.password, ip.clone(), user_agent).await {
        Ok(token) => token,
        Err(VaultError::InvalidPassword) => {
            vault.record_login_failure(&ip);
            return Err(VaultError::InvalidPassword);
        }
        Err(e) => return Err(e),
    };
    vault.record_login_success(&ip);

    let cookie =
        format!("{SESSION_COOKIE_NAME}={session_token}; HttpOnly; Secure; SameSite=Lax; Path=/");
    let mut resp = Json(json!({
        "ok": true,
        "session_token": session_token,
    }))
    .into_response();
    resp.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|e| VaultError::Internal(e.to_string()))?,
    );
    Ok(resp)
}

async fn api_auth_logout(State(vault): State<Arc<VaultManager>>, headers: HeaderMap) -> Response {
    for tok in extract_cookies_all(&headers, SESSION_COOKIE_NAME) {
        vault.revoke_lan_session(&tok);
    }
    if let Some(tok) = extract_bearer_token(&headers) {
        vault.revoke_lan_session(&tok);
    }
    let cookie =
        format!("{SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
    let mut resp = Json(json!({ "ok": true })).into_response();
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(SET_COOKIE, val);
    }
    resp
}

async fn api_lock_vault(
    State(vault): State<Arc<VaultManager>>,
    headers: HeaderMap,
) -> VaultResult<Response> {
    // Older WebUIs call /api/lock. It now ends only this browser's access,
    // which must work even for clients restricted to read-only file access.
    authenticate_lan_headers(&vault, &headers, false).ok_or_else(|| auth_error(&vault))?;
    Ok(api_auth_logout(State(vault), headers).await)
}

#[derive(Deserialize)]
struct ListQuery {
    folder_id: Option<String>,
    kind: Option<FileKind>,
    q: Option<String>,
    #[serde(default)]
    scope: crate::models::SearchScope,
}

async fn api_list(
    LanAuth { client: vault, .. }: LanAuth,
    Query(q): Query<ListQuery>,
) -> VaultResult<Json<crate::models::ListingResponse>> {
    let fid = q.folder_id.as_deref().filter(|s| !s.is_empty());
    let res = vault.list_filtered(
        fid,
        q.kind,
        q.q.as_deref(),
        &crate::models::SearchFilters {
            scope: q.scope,
            ..Default::default()
        },
    )?;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct PagedListHttpQuery {
    page_start: Option<usize>,
    locate_file_id: Option<String>,
    preview_kind: Option<FileKind>,
    folder_id: Option<String>,
    kind: Option<FileKind>,
    q: Option<String>,
    #[serde(default)]
    sort_field: crate::models::ListSortField,
    #[serde(default)]
    sort_dir: crate::models::ListSortDir,
    limit: Option<usize>,
    cursor: Option<String>,
    include_meta: Option<bool>,
    #[serde(default)]
    include_tags: bool,
    #[serde(default)]
    scope: crate::models::SearchScope,
}

async fn api_list_paged(
    LanAuth { client: vault, .. }: LanAuth,
    Query(q): Query<PagedListHttpQuery>,
) -> VaultResult<Json<crate::models::PagedListingResponse>> {
    let query = crate::models::PagedListingQuery {
        filters: crate::models::SearchFilters {
            scope: q.scope,
            ..Default::default()
        },
        include_tags: q.include_tags,
        page_start: q.page_start,
        locate_file_id: q.locate_file_id,
        preview_kind: q.preview_kind,
        folder_id: q.folder_id.filter(|s| !s.is_empty()),
        kind: q.kind,
        search: q.q,
        sort_field: q.sort_field,
        sort_dir: q.sort_dir,
        limit: q.limit,
        cursor: q.cursor.filter(|s| !s.is_empty()),
        include_meta: q.include_meta,
    };
    let res = vault.list_contents_paged(&query)?;
    Ok(Json(res))
}

// Keep user-entered search terms, tags and continuation cursors out of URLs.
// The read-only GET endpoints remain available to older clients.
async fn api_search_paged(
    LanAuth { client: vault, .. }: LanAuth,
    Json(query): Json<crate::models::PagedListingQuery>,
) -> VaultResult<Json<crate::models::PagedListingResponse>> {
    Ok(Json(vault.list_contents_paged(&query)?))
}

async fn api_search(
    LanAuth { client: vault, .. }: LanAuth,
    Json(query): Json<crate::models::PagedListingQuery>,
) -> VaultResult<Json<crate::models::ListingResponse>> {
    Ok(Json(vault.list_filtered(
        query.folder_id.as_deref(),
        query.kind,
        query.search.as_deref(),
        &query.filters,
    )?))
}

async fn api_update_tags(
    LanAuth { client: vault, .. }: LanAuth,
    Json(change): Json<crate::models::TagUpdate>,
) -> VaultResult<Json<usize>> {
    require_lan_writable(&vault)?;
    Ok(Json(vault.update_tags(&change).await?))
}

#[derive(Deserialize)]
struct CreateFolderReq {
    name: String,
    parent_id: Option<String>,
}

async fn api_create_folder(
    LanAuth { client: vault, .. }: LanAuth,
    Json(req): Json<CreateFolderReq>,
) -> VaultResult<Json<crate::models::FolderEntry>> {
    require_lan_writable(&vault)?;
    let entry = vault.create_folder(&req.name, req.parent_id).await?;
    Ok(Json(entry))
}

#[derive(Deserialize)]
struct UpdateFolderReq {
    name: Option<String>,
    pinned: Option<bool>,
}

async fn api_rename_folder(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<UpdateFolderReq>,
) -> VaultResult<Json<crate::models::FolderEntry>> {
    require_lan_writable(&vault)?;
    let mut updated: Option<crate::models::FolderEntry> = None;
    if let Some(name) = req.name {
        updated = Some(vault.rename_folder(&id, &name).await?);
    }
    if let Some(pinned) = req.pinned {
        updated = Some(vault.set_folder_pinned(&id, pinned).await?);
    }
    let entry =
        updated.ok_or_else(|| VaultError::InvalidInput("未提供要更新的目录字段".to_string()))?;
    Ok(Json(entry))
}

async fn api_delete_folder(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&vault)?;
    let deleted_files = vault.delete_folder(&id).await?;
    Ok(Json(json!({ "ok": true, "deleted_files": deleted_files })))
}

#[derive(Deserialize)]
struct CreateTextReq {
    name: String,
    folder_id: Option<String>,
    content: String,
}

async fn api_create_text(
    LanAuth { client: vault, .. }: LanAuth,
    Json(req): Json<CreateTextReq>,
) -> VaultResult<Json<crate::models::FileEntry>> {
    require_lan_writable(&vault)?;
    let entry = vault
        .create_text_file(&req.name, req.folder_id, &req.content)
        .await?;
    Ok(Json(entry))
}

async fn api_read_text(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<crate::models::TextReadResponse>> {
    let resp = vault.read_text_file_with_meta(&id).await?;
    Ok(Json(resp))
}

#[derive(Deserialize)]
struct UpdateTextReq {
    content: String,
    #[serde(default)]
    expected_blob_id: Option<String>,
}

async fn api_update_text(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<UpdateTextReq>,
) -> VaultResult<Json<crate::models::FileEntry>> {
    require_lan_writable(&vault)?;
    let entry = vault
        .update_text_file_checked(&id, &req.content, req.expected_blob_id.as_deref())
        .await?;
    Ok(Json(entry))
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
struct PatchFileReq {
    name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    folder_id: Option<Option<String>>,
}

async fn api_patch_file(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<PatchFileReq>,
) -> VaultResult<Json<crate::models::FileEntry>> {
    require_lan_writable(&vault)?;
    let mut updated = vault.get_file_entry(&id)?;
    if let Some(name) = req.name {
        updated = vault.rename_file(&id, &name).await?;
    }
    if let Some(target_folder) = req.folder_id {
        updated = vault.move_file(&id, target_folder).await?;
    }
    Ok(Json(updated))
}

#[derive(Deserialize)]
struct DeleteFileQuery {
    revision: Option<u64>,
}

async fn api_delete_file(
    Query(query): Query<DeleteFileQuery>,
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&vault)?;
    vault.delete_file_if_current(&id, query.revision).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct UploadQuery {
    folder_id: Option<String>,
}

/// Backpressured blocking `Read` adapter over a Tokio mpsc channel of `Bytes`.
struct ChannelReader {
    rx: mpsc::Receiver<Result<bytes::Bytes, std::io::Error>>,
    cur: bytes::Bytes,
}

impl ChannelReader {
    fn new(rx: mpsc::Receiver<Result<bytes::Bytes, std::io::Error>>) -> Self {
        Self {
            rx,
            cur: bytes::Bytes::new(),
        }
    }
}

impl Read for ChannelReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.cur.is_empty() {
            match self.rx.blocking_recv() {
                Some(Ok(chunk)) => self.cur = chunk,
                Some(Err(e)) => return Err(e),
                None => return Ok(0),
            }
        }
        let n = self.cur.len().min(buf.len());
        buf[..n].copy_from_slice(&self.cur[..n]);
        let _ = self.cur.split_to(n);
        Ok(n)
    }
}

/// Streaming multipart file upload: zero-temp-file direct encryption from network stream to `.vblob`.
async fn api_upload_files(
    LanAuth { client: vault, .. }: LanAuth,
    Query(q): Query<UploadQuery>,
    mut multipart: Multipart,
) -> VaultResult<Json<Vec<crate::models::FileEntry>>> {
    require_lan_writable(&vault)?;

    let base_folder_id = q.folder_id.filter(|s| !s.is_empty());
    let mut imported = Vec::new();
    let mut pending_rel_path: Option<String> = None;
    let mut directories = std::collections::HashMap::new();

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| VaultError::InvalidInput(format!("上传流解析失败: {e}")))?
    {
        if field.name() == Some("rel_path") {
            let txt = field
                .text()
                .await
                .map_err(|e| VaultError::InvalidInput(format!("路径参数读取失败: {e}")))?;
            let trimmed = txt.trim().to_string();
            pending_rel_path = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            };
            continue;
        }

        if field.name() == Some("empty_dir") {
            let txt = field
                .text()
                .await
                .map_err(|e| VaultError::InvalidInput(format!("目录路径参数读取失败: {e}")))?;
            let segs: Vec<String> = txt
                .split(['/', '\\'])
                .map(|s| s.trim())
                .filter(|s| !s.is_empty() && *s != "." && *s != "..")
                .map(|s| s.to_string())
                .collect();
            if !segs.is_empty() {
                let _ = vault
                    .upload_folder(base_folder_id.clone(), &segs, &mut directories)
                    .await?;
            }
            continue;
        }

        let raw_name = pending_rel_path
            .take()
            .or_else(|| field.file_name().map(|s| s.to_string()))
            .unwrap_or_else(|| "untitled.bin".to_string());

        let parts: Vec<String> = raw_name
            .split(['/', '\\'])
            .map(|s| s.trim())
            .filter(|s| !s.is_empty() && *s != "." && *s != "..")
            .map(|s| s.to_string())
            .collect();

        let (dir_segs, filename) = if parts.len() >= 2 {
            (&parts[..parts.len() - 1], parts[parts.len() - 1].clone())
        } else {
            (
                &[][..],
                parts
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| "untitled.bin".to_string()),
            )
        };

        // Skip OS junk files when uploading folders
        if matches!(
            filename.to_ascii_lowercase().as_str(),
            "thumbs.db" | "desktop.ini" | ".ds_store"
        ) {
            // Drain stream cleanly before moving to next multipart field
            while let Ok(Some(_)) = field.chunk().await {}
            continue;
        }

        let target_folder_id = if dir_segs.is_empty() {
            base_folder_id.clone()
        } else {
            vault
                .upload_folder(base_folder_id.clone(), dir_segs, &mut directories)
                .await?
        };

        let mime = field.content_type().map(|s| s.to_string());

        let (tx, rx) = mpsc::channel::<Result<bytes::Bytes, std::io::Error>>(8);
        let vault_clone = Arc::clone(&vault);

        let import_task = tokio::spawn(async move {
            vault_clone
                .import_from_reader(ChannelReader::new(rx), &filename, target_folder_id, mime)
                .await
        });

        loop {
            match field.chunk().await {
                Ok(Some(chunk)) => {
                    if tx.send(Ok(chunk)).await.is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    let _ = tx.send(Err(std::io::Error::other(e.to_string()))).await;
                    break;
                }
            }
        }
        drop(tx);

        let entry = import_task
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;
        imported.push(entry);
    }

    Ok(Json(imported))
}

#[derive(Deserialize)]
struct OptionalTicketQuery {
    ticket: Option<String>,
}

async fn api_issue_file_ticket(
    LanAuth {
        client: vault,
        token: session_token,
        ..
    }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<serde_json::Value>> {
    let ticket = vault.issue_lan_stream_ticket(&id, &session_token)?;
    Ok(Json(json!({ "ticket": ticket })))
}

async fn api_stream_file(
    State(vault): State<Arc<VaultManager>>,
    method: Method,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<OptionalTicketQuery>,
) -> VaultResult<Response> {
    let vault = require_lan_media_auth(&vault, &headers, &id, q.ticket.as_deref())?;
    stream_decrypted_file(&vault, &id, &method, &headers).await
}

async fn api_video_qualities(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<crate::models::VideoQualitiesResponse>> {
    let res = vault.get_video_qualities(&id).await?;
    Ok(Json(res))
}

async fn api_hls_playlist(
    State(vault): State<Arc<VaultManager>>,
    headers: HeaderMap,
    AxumPath((id, profile)): AxumPath<(String, String)>,
    Query(q): Query<OptionalTicketQuery>,
) -> VaultResult<Response> {
    let vault = require_lan_media_auth(&vault, &headers, &id, q.ticket.as_deref())?;
    let m3u8 = authorized_media(
        &vault,
        vault.get_hls_playlist(&id, &profile, q.ticket.as_deref()),
    )
    .await?;
    hls_playlist_response(m3u8)
}

async fn api_hls_segment(
    State(vault): State<Arc<VaultManager>>,
    headers: HeaderMap,
    AxumPath((id, profile, seg_name)): AxumPath<(String, String, String)>,
    Query(q): Query<OptionalTicketQuery>,
) -> VaultResult<Response> {
    let vault = require_lan_media_auth(&vault, &headers, &id, q.ticket.as_deref())?;
    let seg_idx = parse_hls_segment_name(&seg_name)?;
    let (bytes, cache_hit, encoder) = authorized_media(
        &vault,
        vault.get_hls_segment_with_meta(&id, &profile, seg_idx),
    )
    .await?;
    hls_segment_response(bytes, cache_hit, encoder)
}

async fn api_hls_release(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<serde_json::Value>> {
    let freed_bytes = vault.release_video_transcode(&id).unwrap_or(0);
    Ok(Json(json!({ "ok": true, "freed_bytes": freed_bytes })))
}

async fn api_file_details(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<crate::models::FileDetailsResponse>> {
    let details = vault.get_file_details(&id).await?;
    Ok(Json(details))
}

async fn api_audio_meta(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<crate::models::AudioPlaybackMeta>> {
    let meta = vault.get_audio_playback_meta(&id).await?;
    Ok(Json(meta))
}

async fn api_get_cover(
    State(vault): State<Arc<VaultManager>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<OptionalTicketQuery>,
) -> VaultResult<Response> {
    let vault = require_lan_media_auth(&vault, &headers, &id, q.ticket.as_deref())?;
    serve_audio_cover_response(&vault, &id).await
}

async fn api_get_thumb(
    State(vault): State<Arc<VaultManager>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<OptionalTicketQuery>,
) -> VaultResult<Response> {
    let vault = require_lan_media_auth(&vault, &headers, &id, q.ticket.as_deref())?;
    serve_thumbnail_response(&vault, &id).await
}

async fn api_put_thumb(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
    body: bytes::Bytes,
) -> VaultResult<Json<crate::models::FileEntry>> {
    require_lan_writable(&vault)?;
    let updated = vault.save_thumbnail(&id, body.to_vec()).await?;
    Ok(Json(updated))
}

#[derive(Deserialize)]
struct TrashListQuery {
    folder_id: Option<String>,
}

async fn api_list_trash(
    LanAuth { client: vault, .. }: LanAuth,
    Query(q): Query<TrashListQuery>,
) -> VaultResult<Json<crate::models::TrashListingResponse>> {
    let fid = q.folder_id.as_deref().filter(|s| !s.is_empty());
    let res = vault.list_trash_in_folder(fid)?;
    Ok(Json(res))
}

async fn api_empty_trash(
    LanAuth { client: vault, .. }: LanAuth,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&vault)?;
    let purged = vault.empty_trash().await?;
    Ok(Json(json!({ "ok": true, "purged_files": purged })))
}

async fn api_restore_file(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<crate::models::FileEntry>> {
    require_lan_writable(&vault)?;
    let restored = vault.restore_file(&id).await?;
    Ok(Json(restored))
}

async fn api_purge_file(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&vault)?;
    vault.purge_file(&id).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_restore_folder(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<crate::models::FolderEntry>> {
    require_lan_writable(&vault)?;
    let restored = vault.restore_folder(&id).await?;
    Ok(Json(restored))
}

async fn api_purge_folder(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&vault)?;
    let purged = vault.purge_folder(&id).await?;
    Ok(Json(json!({ "ok": true, "purged_files": purged })))
}

#[derive(Deserialize)]
struct BatchMoveReq {
    #[serde(default)]
    file_ids: Vec<String>,
    #[serde(default)]
    folder_ids: Vec<String>,
    folder_id: Option<String>,
}

#[derive(Deserialize)]
struct BatchItemsReq {
    #[serde(default)]
    file_ids: Vec<String>,
    #[serde(default)]
    folder_ids: Vec<String>,
}

async fn api_batch_move(
    LanAuth { client: vault, .. }: LanAuth,
    Json(req): Json<BatchMoveReq>,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&vault)?;
    let moved = vault
        .batch_move_items(&req.file_ids, &req.folder_ids, req.folder_id)
        .await?;
    Ok(Json(json!({ "ok": true, "moved": moved })))
}

#[derive(Deserialize)]
struct RenameRequest {
    changes: Vec<RenameChange>,
    #[serde(default)]
    repair: bool,
}

async fn api_rename_preview(
    LanAuth { client: vault, .. }: LanAuth,
    Json(req): Json<RenameRequest>,
) -> VaultResult<Json<Vec<RenameIssue>>> {
    require_lan_writable(&vault)?;
    Ok(Json(vault.preview_rename(&req.changes)?))
}

async fn api_name_repairs(
    LanAuth { client: vault, .. }: LanAuth,
) -> VaultResult<Json<Vec<RenameChange>>> {
    Ok(Json(vault.preview_name_repairs()?))
}

async fn api_batch_rename(
    LanAuth { client: vault, .. }: LanAuth,
    Json(req): Json<RenameRequest>,
) -> VaultResult<Json<usize>> {
    require_lan_writable(&vault)?;
    Ok(Json(vault.batch_rename(&req.changes, req.repair).await?))
}

async fn api_space_usage(LanAuth { client: vault, .. }: LanAuth) -> VaultResult<Json<SpaceUsage>> {
    Ok(Json(vault.space_usage().await?))
}

async fn api_scan_similar(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<DuplicateReport>> {
    Ok(Json(vault.scan_similar(id).await?))
}

async fn api_duplicate_review(
    LanAuth { client: vault, .. }: LanAuth,
    Json(req): Json<DuplicateReviewRequest>,
) -> VaultResult<Json<DuplicateReview>> {
    Ok(Json(vault.duplicate_review(req)?))
}

async fn api_scan_duplicates(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<DuplicateReport>> {
    Ok(Json(vault.scan_duplicates(id).await?))
}

async fn api_duplicate_progress(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<Option<DuplicateProgress>>> {
    Ok(Json(vault.duplicate_progress(&id)))
}

async fn api_cancel_duplicates(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
) -> VaultResult<Json<bool>> {
    Ok(Json(vault.cancel_duplicate_job(&id)))
}

async fn api_trash_duplicates(
    LanAuth { client: vault, .. }: LanAuth,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<DuplicateCleanup>,
) -> VaultResult<Json<usize>> {
    require_lan_writable(&vault)?;
    Ok(Json(vault.trash_duplicates(id, req).await?))
}

async fn api_batch_delete(
    LanAuth { client: vault, .. }: LanAuth,
    Json(req): Json<BatchItemsReq>,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&vault)?;
    let count = vault
        .batch_delete_items(&req.file_ids, &req.folder_ids)
        .await?;
    Ok(Json(json!({ "ok": true, "count": count })))
}

async fn api_batch_restore(
    LanAuth { client: vault, .. }: LanAuth,
    Json(req): Json<BatchItemsReq>,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&vault)?;
    let count = vault
        .batch_restore_items(&req.file_ids, &req.folder_ids)
        .await?;
    Ok(Json(json!({ "ok": true, "count": count })))
}

async fn api_batch_purge(
    LanAuth { client: vault, .. }: LanAuth,
    Json(req): Json<BatchItemsReq>,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&vault)?;
    let count = vault
        .batch_purge_items(&req.file_ids, &req.folder_ids)
        .await?;
    Ok(Json(json!({ "ok": true, "count": count })))
}

#[cfg(feature = "embedded-ui")]
async fn serve_embedded_ui(uri: axum::http::Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');
    let asset_path = if raw_path.is_empty() {
        "index.html"
    } else {
        raw_path
    };

    if let Some(file) = UiAssets::get(asset_path) {
        let content_type = if asset_path.ends_with(".webmanifest") {
            "application/manifest+json; charset=utf-8".to_string()
        } else {
            mime_guess::from_path(asset_path)
                .first_or_octet_stream()
                .to_string()
        };
        return Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, content_type)
            .body(Body::from(file.data.into_owned()))
            .unwrap();
    }

    // SPA fallback
    if !asset_path.starts_with("api/") {
        if let Some(index) = UiAssets::get("index.html") {
            return Response::builder()
                .status(StatusCode::OK)
                .header(CONTENT_TYPE, "text/html; charset=utf-8")
                .body(Body::from(index.data.into_owned()))
                .unwrap();
        }
    }

    StatusCode::NOT_FOUND.into_response()
}

#[cfg(not(feature = "embedded-ui"))]
async fn serve_embedded_ui(uri: axum::http::Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');
    if raw_path.starts_with("api/") {
        return StatusCode::NOT_FOUND.into_response();
    }
    Response::builder()
        .status(StatusCode::SERVICE_UNAVAILABLE)
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Body::from(
            "Embedded WebUI is disabled in this build (build ui/dist and enable the `embedded-ui` feature).",
        ))
        .unwrap()
}

pub fn build_lan_router(vault: Arc<VaultManager>) -> Router {
    let upload_route = Router::new()
        .route("/api/files/upload", post(api_upload_files))
        .layer(DefaultBodyLimit::disable());

    // Continuous selection and a legacy repair can span thousands of entries.
    // The request carries both old and new names so the entire plan can be
    // checked again at commit. Keep the larger JSON limit local to these routes.
    let organization_routes = Router::new()
        .route("/api/batch/rename/preview", post(api_rename_preview))
        .route("/api/batch/rename", post(api_batch_rename))
        .route("/api/duplicates/review/state", post(api_duplicate_review))
        .route("/api/duplicates/{id}/trash", post(api_trash_duplicates))
        .layer(DefaultBodyLimit::max(40 * 1024 * 1024));

    // Symmetric 16 MiB plaintext editing headroom (40 MiB JSON envelope accommodates heavy escaping)
    let text_routes = Router::new()
        .route("/api/files/text", post(api_create_text))
        .route(
            "/api/files/{id}/text",
            get(api_read_text).put(api_update_text),
        )
        .layer(DefaultBodyLimit::max(40 * 1024 * 1024));

    Router::new()
        .route("/api/auth/status", get(api_auth_status))
        .route("/api/auth/login", post(api_auth_login))
        .route("/api/auth/logout", post(api_auth_logout))
        .route("/api/lock", post(api_lock_vault))
        .route("/api/list", get(api_list).post(api_search))
        .route(
            "/api/list/paged",
            get(api_list_paged).post(api_search_paged),
        )
        .route("/api/batch/tags", post(api_update_tags))
        .route("/api/folders", post(api_create_folder))
        .route(
            "/api/folders/{id}",
            patch(api_rename_folder).delete(api_delete_folder),
        )
        .route(
            "/api/files/{id}",
            patch(api_patch_file).delete(api_delete_file),
        )
        .route("/api/files/{id}/ticket", post(api_issue_file_ticket))
        .route("/api/files/{id}/stream", get(api_stream_file))
        .route("/api/files/{id}/qualities", get(api_video_qualities))
        .route(
            "/api/files/{id}/hls/{profile}/index.m3u8",
            get(api_hls_playlist),
        )
        .route("/api/files/{id}/hls/{profile}/{seg}", get(api_hls_segment))
        .route("/api/files/{id}/hls/release", post(api_hls_release))
        .route("/api/files/{id}/details", get(api_file_details))
        .route("/api/files/{id}/audio-meta", get(api_audio_meta))
        .route("/api/files/{id}/cover", get(api_get_cover))
        .route(
            "/api/files/{id}/thumb",
            get(api_get_thumb).put(api_put_thumb),
        )
        .route("/api/trash", get(api_list_trash).delete(api_empty_trash))
        .route("/api/trash/files/{id}/restore", post(api_restore_file))
        .route("/api/trash/files/{id}", delete(api_purge_file))
        .route("/api/trash/folders/{id}/restore", post(api_restore_folder))
        .route("/api/trash/folders/{id}", delete(api_purge_folder))
        .route("/api/batch/move", post(api_batch_move))
        .route("/api/names/repairs", get(api_name_repairs))
        .route("/api/space", get(api_space_usage))
        .route("/api/duplicates/{id}/similar", post(api_scan_similar))
        .route(
            "/api/duplicates/{id}",
            get(api_duplicate_progress)
                .post(api_scan_duplicates)
                .delete(api_cancel_duplicates),
        )
        .route("/api/batch/delete", post(api_batch_delete))
        .route("/api/trash/batch/restore", post(api_batch_restore))
        .route("/api/trash/batch/purge", post(api_batch_purge))
        .merge(text_routes)
        .merge(organization_routes)
        .merge(upload_route)
        .fallback(serve_embedded_ui)
        .layer(middleware::from_fn(security_headers_middleware))
        .with_state(vault)
}

const MAX_HTTP_REDIRECT_HEADER_BYTES: usize = 8 * 1024;

/// Sanitizes an HTTP `Host` header value and ensures the LAN port is attached when omitted.
fn sanitize_redirect_host(
    raw_host: Option<&str>,
    local_addr: Option<SocketAddr>,
    port: u16,
) -> String {
    if let Some(h) = raw_host {
        let trimmed = h.trim();
        let valid = !trimmed.is_empty()
            && trimmed.len() <= 255
            && trimmed.bytes().all(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']')
            });
        if valid {
            // Check whether port is already specified (IPv6 bracketed `[::1]:8443` or IPv4/hostname `host:8443`)
            let has_port = if let Some(rest) = trimmed.strip_prefix('[') {
                rest.contains("]:")
            } else {
                trimmed.contains(':')
            };
            if has_port || port == 443 {
                return trimmed.to_string();
            }
            return format!("{trimmed}:{port}");
        }
    }

    match local_addr {
        Some(SocketAddr::V4(v4)) => {
            if port == 443 {
                v4.ip().to_string()
            } else {
                format!("{}:{port}", v4.ip())
            }
        }
        Some(SocketAddr::V6(v6)) => {
            if port == 443 {
                format!("[{}]", v6.ip())
            } else {
                format!("[{}]:{port}", v6.ip())
            }
        }
        None => format!("127.0.0.1:{port}"),
    }
}

/// Extracts a safe origin-relative path+query from an HTTP request target (blocking open redirects).
fn sanitize_redirect_path(raw_target: &str) -> String {
    let target = raw_target.trim();
    let rel = if target.starts_with('/') {
        target
    } else if let Some(after_scheme) = target
        .strip_prefix("http://")
        .or_else(|| target.strip_prefix("https://"))
    {
        match after_scheme.find('/') {
            Some(idx) => &after_scheme[idx..],
            None => "/",
        }
    } else {
        "/"
    };

    let cleaned: String = rel
        .chars()
        .filter(|&c| !c.is_control() && c != ' ')
        .collect();
    // Collapse multiple leading slashes (e.g. `//evil.com`) to prevent protocol-relative open redirects
    let trimmed_slashes = cleaned.trim_start_matches('/');
    if trimmed_slashes.is_empty() {
        "/".to_string()
    } else {
        format!("/{trimmed_slashes}")
    }
}

/// Parses a raw plain-HTTP request buffer and builds an `HTTP/1.1 307` redirect response to `https://`.
/// Returns `None` if the bytes do not look like a valid HTTP request.
fn build_http_to_https_redirect(
    req_bytes: &[u8],
    local_addr: Option<SocketAddr>,
    port: u16,
) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(req_bytes);
    let mut lines = text.lines();
    let request_line = lines.next()?.trim();
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?;
    let target = parts.next().unwrap_or("/");
    let _version = parts.next()?;

    if !matches!(
        method,
        "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "PATCH" | "OPTIONS"
    ) {
        return None;
    }

    let mut host_header: Option<&str> = None;
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("host") {
                host_header = Some(v.trim());
                break;
            }
        }
    }

    let host = sanitize_redirect_host(host_header, local_addr, port);
    let path = sanitize_redirect_path(target);
    let location = format!("https://{host}{path}");

    let body = if method == "HEAD" {
        String::new()
    } else {
        let escaped = location
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;");
        format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><meta http-equiv=\"refresh\" content=\"0;url={escaped}\"></head><body>Redirecting to <a href=\"{escaped}\">{escaped}</a>...</body></html>"
        )
    };

    let resp = format!(
        "HTTP/1.1 307 Temporary Redirect\r\nLocation: {location}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store, no-cache, must-revalidate, max-age=0\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    Some(resp.into_bytes())
}

async fn respond_http_to_https_redirect(stream: &mut TcpStream, port: u16) {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let read_res = tokio::time::timeout(Duration::from_secs(3), async {
        while buf.len() < MAX_HTTP_REDIRECT_HEADER_BYTES {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            let remaining = MAX_HTTP_REDIRECT_HEADER_BYTES - buf.len();
            buf.extend_from_slice(&chunk[..n.min(remaining)]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.windows(2).any(|w| w == b"\n\n") {
                break;
            }
        }
        Ok::<(), std::io::Error>(())
    })
    .await;

    if read_res.is_ok() && !buf.is_empty() {
        let local_addr = stream.local_addr().ok();
        if let Some(resp) = build_http_to_https_redirect(&buf, local_addr, port) {
            let _ = tokio::time::timeout(Duration::from_secs(3), async {
                stream.write_all(&resp).await?;
                stream.flush().await?;
                stream.shutdown().await?;
                Ok::<(), std::io::Error>(())
            })
            .await;
            return;
        }
    }
    let _ = stream.shutdown().await;
}

/// Same-port TCP acceptor that peeks the first byte of each incoming connection:
/// - `0x16` (TLS ClientHello handshake) -> forwarded seamlessly to `RustlsAcceptor` (HTTPS / HTTP2)
/// - Plain HTTP (`GET`/`HEAD`/...) -> immediately responds with `307 Temporary Redirect` to `https://`
#[derive(Clone)]
struct HttpToHttpsAcceptor {
    tls: RustlsAcceptor,
    port: u16,
}

impl<S> Accept<TcpStream, S> for HttpToHttpsAcceptor
where
    S: Send + 'static,
{
    type Stream = <RustlsAcceptor as Accept<TcpStream, S>>::Stream;
    type Service = <RustlsAcceptor as Accept<TcpStream, S>>::Service;
    type Future =
        Pin<Box<dyn Future<Output = std::io::Result<(Self::Stream, Self::Service)>> + Send>>;

    fn accept(&self, mut stream: TcpStream, service: S) -> Self::Future {
        let tls = self.tls.clone();
        let port = self.port;
        Box::pin(async move {
            let mut first = [0u8; 1];
            let n = tokio::time::timeout(Duration::from_secs(5), stream.peek(&mut first))
                .await
                .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "peek timeout"))??;
            if n == 0 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "empty connection",
                ));
            }
            if first[0] == 0x16 {
                return tls.accept(stream, service).await;
            }
            respond_http_to_https_redirect(&mut stream, port).await;
            Err(std::io::Error::other("redirected plain HTTP to HTTPS"))
        })
    }
}

struct RunningLanServer {
    port: u16,
    fingerprint: String,
    handle: Handle,
    _task: tokio::task::JoinHandle<()>,
}

pub struct LanServerController {
    vault: Arc<VaultManager>,
    running: RwLock<Option<RunningLanServer>>,
}

impl LanServerController {
    pub fn new(vault: Arc<VaultManager>) -> Arc<Self> {
        ensure_rustls_provider();
        Arc::new(Self {
            vault,
            running: RwLock::new(None),
        })
    }

    pub fn status(&self) -> LanServerStatus {
        let cfg = self.vault.config();
        let sessions = self.vault.list_lan_sessions();
        let active_sessions = sessions.len();
        let guard = self.running.read().unwrap();

        match &*guard {
            Some(r) => {
                let endpoints = detect_lan_endpoints(r.port);
                let urls = endpoints.iter().map(|e| e.url.clone()).collect();
                LanServerStatus {
                    running: true,
                    port: r.port,
                    urls,
                    endpoints,
                    cert_fingerprint_sha256: Some(r.fingerprint.clone()),
                    read_only: cfg.lan_read_only,
                    allow_lan_unlock: cfg.allow_lan_unlock,
                    active_sessions,
                    sessions,
                }
            }
            None => {
                // Check if cert already exists to show fingerprint even when stopped
                let fp = ensure_tls_certificate(&self.vault.tls_dir(), false)
                    .ok()
                    .map(|c| c.fingerprint_sha256);
                LanServerStatus {
                    running: false,
                    port: cfg.lan_port,
                    urls: Vec::new(),
                    endpoints: Vec::new(),
                    cert_fingerprint_sha256: fp,
                    read_only: cfg.lan_read_only,
                    allow_lan_unlock: cfg.allow_lan_unlock,
                    active_sessions,
                    sessions,
                }
            }
        }
    }

    pub async fn start(&self, port_override: Option<u16>) -> VaultResult<LanServerStatus> {
        // Stop existing instance if already running
        self.stop();

        let port = port_override.unwrap_or_else(|| self.vault.config().lan_port);
        if port < 1024 {
            return Err(VaultError::InvalidInput(
                "建议使用 1024~65535 之间的端口".to_string(),
            ));
        }

        let tls_dir = self.vault.tls_dir();
        let cert_info =
            tokio::task::spawn_blocking(move || ensure_tls_certificate(&tls_dir, false))
                .await
                .map_err(|e| VaultError::Internal(e.to_string()))??;
        let rustls_config = build_rustls_config(&cert_info).await?;

        let addr = SocketAddr::from(([0, 0, 0, 0], port));
        // Pre-bind TcpListener to fail fast if port is already occupied!
        let std_listener = std::net::TcpListener::bind(addr).map_err(|e| {
            VaultError::Internal(format!("无法监听端口 {port}（可能已被占用）: {e}"))
        })?;
        std_listener.set_nonblocking(true)?;

        let handle = Handle::new();
        let handle_clone = handle.clone();
        let app = build_lan_router(Arc::clone(&self.vault));

        let task = tokio::spawn(async move {
            let svc = app.into_make_service_with_connect_info::<SocketAddr>();
            let acceptor = HttpToHttpsAcceptor {
                tls: RustlsAcceptor::new(rustls_config),
                port,
            };
            if let Err(e) = axum_server::from_tcp(std_listener)
                .acceptor(acceptor)
                .handle(handle_clone)
                .serve(svc)
                .await
            {
                tracing::error!("LAN HTTPS server error: {e}");
            }
        });

        *self.running.write().unwrap() = Some(RunningLanServer {
            port,
            fingerprint: cert_info.fingerprint_sha256,
            handle,
            _task: task,
        });

        Ok(self.status())
    }

    pub fn stop(&self) -> LanServerStatus {
        let prev = self.running.write().unwrap().take();
        if let Some(r) = prev {
            r.handle.shutdown();
        }
        self.vault.revoke_all_lan_sessions();
        self.status()
    }

    pub async fn regenerate_cert(&self) -> VaultResult<LanServerStatus> {
        let was_running = self.running.read().unwrap().is_some();
        let running_port = self.running.read().unwrap().as_ref().map(|r| r.port);
        if was_running {
            self.stop();
        }

        let tls_dir = self.vault.tls_dir();
        tokio::task::spawn_blocking(move || ensure_tls_certificate(&tls_dir, true))
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;

        if was_running {
            self.start(running_port).await
        } else {
            Ok(self.status())
        }
    }
}
