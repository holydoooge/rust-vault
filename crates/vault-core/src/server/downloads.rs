//! Hand the actual transfer to the browser's download manager. A short-lived
//! ticket keeps large selections and bearer credentials out of download URLs.
use super::{
    async_stream_from_mpsc, authenticate_lan_headers, require_lan_writable, stream_decrypted_file,
    BatchItemsReq, LanAuth,
};
use crate::crypto::random_token_hex;
use crate::error::{VaultError, VaultResult};
use crate::vault::{sanitize_fs_component, VaultManager};
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::http::{response::Builder, HeaderMap, Method};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use bytes::Bytes;
use chrono::{Local, NaiveDateTime};
use futures_util::StreamExt;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::json;
use std::collections::VecDeque;
use std::io::{self, BufWriter, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

const LIFETIME: Duration = Duration::from_secs(90);
const MAX_PENDING: usize = 16;
type Pending = Arc<Mutex<VecDeque<Download>>>;

struct Download {
    ticket: String,
    issued: Instant,
    requested_at: NaiveDateTime,
    client: Arc<VaultManager>,
    via_cookie: bool,
    items: BatchItemsReq,
}

pub(super) fn routes() -> Router<Arc<VaultManager>> {
    Router::new()
        .route("/api/downloads", post(prepare))
        .route("/api/downloads/{ticket}", get(transfer))
        .layer(Extension(Pending::default()))
}

pub(super) fn attachment(raw_name: &str, content_type: &'static str) -> Builder {
    let name = sanitize_fs_component(raw_name, "download");
    let ascii: String = name
        .chars()
        .map(|c| if c.is_ascii() && c != '%' { c } else { '_' })
        .collect();
    let utf8 = utf8_percent_encode(&name, NON_ALPHANUMERIC);
    Response::builder()
        .header(CONTENT_TYPE, content_type)
        .header(
            CONTENT_DISPOSITION,
            format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{utf8}"),
        )
}

async fn prepare(
    auth: LanAuth,
    Extension(queue): Extension<Pending>,
    Json(items): Json<BatchItemsReq>,
) -> VaultResult<Json<serde_json::Value>> {
    require_lan_writable(&auth.client)?;
    // Freeze the local time for the suggested name and all subsequent HEAD/GET
    // responses. Ticket expiry still uses the monotonic clock.
    let requested_at = Local::now().naive_local();
    let name = auth
        .client
        .download_name(&items.file_ids, &items.folder_ids, requested_at)?;
    let ticket = random_token_hex(32);
    let mut queue = queue.lock().unwrap();
    queue.retain(|d| d.issued.elapsed() < LIFETIME);
    if queue.len() == MAX_PENDING {
        queue.pop_front();
    }
    queue.push_back(Download {
        ticket: ticket.clone(),
        issued: Instant::now(),
        requested_at,
        client: auth.client,
        via_cookie: auth.via_cookie,
        items,
    });
    Ok(Json(json!({ "ticket": ticket, "name": name })))
}

async fn transfer(
    State(vault): State<Arc<VaultManager>>,
    Extension(queue): Extension<Pending>,
    Path(ticket): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> VaultResult<Response> {
    let auth = authenticate_lan_headers(&vault, &headers, false);
    let (client, items, requested_at) = {
        let mut queue = queue.lock().unwrap();
        let index = queue
            .iter()
            .position(|d| d.ticket == ticket && d.issued.elapsed() < LIFETIME)
            .ok_or(VaultError::Unauthorized)?;
        let pending = &queue[index];
        // Browser navigations cannot set Authorization. Only a session that
        // prepared without a cookie may use its one-time ticket on its own.
        let matches = match auth {
            Some(auth) => auth.client.same_session(&pending.client),
            None => !pending.via_cookie,
        };
        if !matches || !pending.client.is_unlocked() {
            return Err(VaultError::Unauthorized);
        }
        require_lan_writable(&pending.client)?;
        // Download managers may probe an original and then start a range
        // request. Only the same authenticated session can repeat these GETs.
        let original = pending.items.file_ids.len() == 1 && pending.items.folder_ids.is_empty();
        if method == Method::HEAD || (pending.via_cookie && original) {
            (
                pending.client.clone(),
                pending.items.clone(),
                pending.requested_at,
            )
        } else {
            let entry = queue.remove(index).unwrap();
            (entry.client, entry.items, entry.requested_at)
        }
    };
    if let ([id], []) = (items.file_ids.as_slice(), items.folder_ids.as_slice()) {
        return stream_decrypted_file(&client, id, &method, &headers, true).await;
    }
    let name = client.download_name(&items.file_ids, &items.folder_ids, requested_at)?;
    let builder = attachment(&name, "application/zip");
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        archive_body(client, items)
    };
    builder
        .body(body)
        .map_err(|e| VaultError::Internal(e.to_string()))
}

// Backpressure bounds memory to a few plaintext chunks even for a very large
// vault. A disconnected browser stops the blocking writer on its next send.
struct ZipSink<F> {
    tx: mpsc::Sender<io::Result<Bytes>>,
    allowed: F,
}

impl<F: Fn() -> bool> Write for ZipSink<F> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if !(self.allowed)() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        self.tx
            .blocking_send(Ok(Bytes::copy_from_slice(buf)))
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn archive_body(client: Arc<VaultManager>, items: BatchItemsReq) -> Body {
    let allowed = client.stream_guard(true);
    let (tx, rx) = mpsc::channel(4);
    let sink = ZipSink {
        tx: tx.clone(),
        allowed: allowed.clone(),
    };
    tokio::task::spawn_blocking(move || {
        let output = BufWriter::with_capacity(64 * 1024, sink);
        if let Err(error) = client.write_download_zip(&items.file_ids, &items.folder_ids, output) {
            // An incomplete archive must be a network error, never a successful EOF.
            let _ = tx.blocking_send(Err(io::Error::other(error.to_string())));
        }
    });
    Body::from_stream(async_stream_from_mpsc(rx).map(move |chunk| {
        if allowed() {
            chunk
        } else {
            Err(io::ErrorKind::PermissionDenied.into())
        }
    }))
}
