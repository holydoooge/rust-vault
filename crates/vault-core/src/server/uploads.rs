use super::{require_lan_writable, LanAuth};
use crate::error::{VaultError, VaultResult};
use crate::import_rules::{ImportFilter, ImportSkip};
use axum::extract::{Multipart, Query};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::sync::Arc;
use tokio::sync::mpsc;

#[derive(Deserialize)]
pub(super) struct Candidate {
    path: String,
    is_folder: bool,
}

#[derive(Serialize)]
struct Decision {
    index: usize,
    #[serde(flatten)]
    skip: ImportSkip,
}

#[derive(Serialize)]
pub(super) struct Plan {
    excluded: Vec<Decision>,
    show_skipped: bool,
}

fn segments(path: &str) -> Vec<String> {
    path.split(['/', '\\'])
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .map(str::to_owned)
        .collect()
}

/// Only names cross the network here. Omit excluded file contents from the
/// subsequent multipart body without sending custom patterns to browsers.
pub(super) async fn plan(
    LanAuth { client: vault, .. }: LanAuth,
    Json(items): Json<Vec<Candidate>>,
) -> VaultResult<Json<Plan>> {
    require_lan_writable(&vault)?;
    if items.len() > 512 {
        return Err(VaultError::InvalidInput("单次最多检查 512 项".into()));
    }
    let filter = ImportFilter::new(vault.import_settings()?);
    let excluded = items
        .into_iter()
        .enumerate()
        .filter_map(|(index, item)| {
            let skip = filter.skipped_path(&segments(&item.path), item.is_folder)?;
            Some(Decision { index, skip })
        })
        .collect();
    Ok(Json(Plan {
        excluded,
        show_skipped: filter.settings.show_skipped,
    }))
}

#[derive(Serialize)]
struct UploadSummary {
    files_imported: usize,
    folders_created: usize,
    skipped_items: Vec<ImportSkip>,
    show_skipped: bool,
}

#[derive(Deserialize)]
pub(super) struct UploadQuery {
    folder_id: Option<String>,
    #[serde(default)]
    detailed: bool,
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
pub(super) async fn upload_files(
    LanAuth { client: vault, .. }: LanAuth,
    Query(q): Query<UploadQuery>,
    mut multipart: Multipart,
) -> VaultResult<Response> {
    require_lan_writable(&vault)?;

    let base_folder_id = q.folder_id.filter(|s| !s.is_empty());
    let mut imported = Vec::new();
    let mut pending_rel_path: Option<String> = None;
    let mut directories = HashMap::new();
    let mut skipped_items = Vec::new();
    let mut skipped_dirs = HashSet::new();
    // Enforce the rules even for direct uploads and older WebUI clients.
    let filter = ImportFilter::new(vault.import_settings()?);
    let mut files_imported = 0;
    let mut folders_created = 0;

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| VaultError::InvalidInput(format!("上传流解析失败: {e}")))?
    {
        // Repeated top-level folder names refer to separate source trees.
        // Reuse the regular vault name allocator after applying source rules.
        if field.name() == Some("next_group") && field.file_name().is_none() {
            folders_created += directories.len();
            directories.clear();
            skipped_dirs.clear();
            pending_rel_path = None;
            continue;
        }
        let is_folder = field.name() == Some("empty_dir");
        let raw_name = if is_folder || field.name() == Some("rel_path") {
            let mut bytes = Vec::new();
            while let Some(chunk) = field
                .chunk()
                .await
                .map_err(|e| VaultError::InvalidInput(e.to_string()))?
            {
                if bytes.len() + chunk.len() > 65536 {
                    return Err(VaultError::InvalidInput("上传路径过长".into()));
                }
                bytes.extend_from_slice(&chunk);
            }
            let path = String::from_utf8(bytes)
                .map_err(|_| VaultError::InvalidInput("上传路径无效".into()))?;
            if !is_folder {
                pending_rel_path = (!path.trim().is_empty()).then_some(path);
                continue;
            }
            pending_rel_path = None;
            path
        } else {
            pending_rel_path
                .take()
                .or_else(|| field.file_name().map(str::to_owned))
                .unwrap_or_else(|| "untitled.bin".to_string())
        };
        let parts = segments(&raw_name);
        if let Some(skip) = filter.skipped_path(&parts, is_folder) {
            // Preserve allowed ancestors, even when all their children are filtered.
            let parent_count = skip.path.matches('/').count();
            if parent_count > 0 {
                vault
                    .upload_folder(
                        base_folder_id.clone(),
                        &parts[..parent_count],
                        &mut directories,
                    )
                    .await?;
            }
            if !skip.is_folder || skipped_dirs.insert(skip.path.clone()) {
                skipped_items.push(skip);
            }
            // Multipart discards unread data when the next field is requested.
            continue;
        }
        if is_folder {
            if !parts.is_empty() {
                vault
                    .upload_folder(base_folder_id.clone(), &parts, &mut directories)
                    .await?;
            }
            continue;
        }
        let (dir_segs, filename) = match parts.split_last() {
            Some((file, dirs)) => (dirs, file.clone()),
            None => (&[][..], "untitled.bin".to_string()),
        };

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
        files_imported += 1;
        if !q.detailed {
            imported.push(entry);
        }
    }

    if q.detailed {
        Ok(Json(UploadSummary {
            files_imported,
            folders_created: folders_created + directories.len(),
            skipped_items,
            show_skipped: filter.settings.show_skipped,
        })
        .into_response())
    } else {
        Ok(Json(imported).into_response())
    }
}
