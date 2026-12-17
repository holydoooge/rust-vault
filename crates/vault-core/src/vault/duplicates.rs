//! On-demand exact duplicate detection. Only authenticated plaintext chunks are
//! hashed. Neither digests nor cleartext are persisted or sent to clients.
use super::{VaultManager, VaultState};
use crate::blob::{final_blob_path, open_blob_header, BlobRangeReader, BlobSeekReader};
use crate::error::{VaultError, VaultResult};
use crate::models::{
    DuplicateCleanup, DuplicateGroup, DuplicateMember, DuplicateProgress, DuplicateReport,
    FileEntry,
};
use crate::trash::{self, BatchMutationPlan};
use chrono::Utc;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use uuid::Uuid;
use zeroize::Zeroizing;

pub(super) struct Job {
    id: String,
    stop: AtomicBool,
    total_files: usize,
    total_bytes: u64,
    files: AtomicUsize,
    bytes: AtomicU64,
}

impl Job {
    fn check(&self) -> VaultResult<()> {
        if self.stop.load(Ordering::Acquire) {
            Err(VaultError::Cancelled("已取消重复文件检查".into()))
        } else {
            Ok(())
        }
    }
}

// Dropping the request, including a disconnected LAN client, stops the worker.
struct Running<'a> {
    vault: &'a VaultManager,
    job: Arc<Job>,
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.job.stop.store(true, Ordering::Release);
        let mut slot = self.vault.duplicate_job.write().unwrap();
        if slot.as_ref().is_some_and(|job| Arc::ptr_eq(&self.job, job)) {
            *slot = None;
        }
    }
}

fn stale() -> VaultError {
    VaultError::Conflict("文件列表已变化，请重新扫描".into())
}

struct Source {
    dir: PathBuf,
    key: Zeroizing<[u8; 32]>,
}

impl Source {
    fn open(&self, entry: &FileEntry) -> VaultResult<(PathBuf, crate::blob::BlobHeader)> {
        let path = final_blob_path(&self.dir, &entry.blob_id);
        let header = open_blob_header(&path, &self.key)?;
        if header.plaintext_len != entry.size {
            return Err(VaultError::Crypto("文件大小与索引不符".into()));
        }
        Ok((path, header))
    }

    fn digest(&self, entry: &FileEntry, job: &Job) -> VaultResult<[u8; 32]> {
        job.check()?;
        let (path, header) = self.open(entry)?;
        let mut hash = Sha256::new();
        if entry.size > 0 {
            let mut reader = BlobRangeReader::open(path, header, 0, entry.size - 1)?;
            while let Some(chunk) = reader.next_bytes()? {
                job.check()?;
                hash.update(&chunk);
                job.bytes.fetch_add(chunk.len() as u64, Ordering::Relaxed);
            }
        }
        Ok(hash.finalize().into())
    }

    // Never trust client-supplied groups or an earlier scan when deleting.
    // Compare the selected files byte for byte against a retained, readable copy.
    fn verify_pair(&self, keep: &FileEntry, remove: &FileEntry, job: &Job) -> VaultResult<()> {
        job.check()?;
        if keep.size != remove.size {
            return Err(stale());
        }
        let (p, h) = self.open(keep)?;
        let mut left = BlobSeekReader::open(&p, h)?;
        let (p, h) = self.open(remove)?;
        let mut right = BlobSeekReader::open(&p, h)?;
        let mut a = Zeroizing::new(vec![0; 256 * 1024]);
        let mut b = Zeroizing::new(vec![0; a.len()]);
        let mut remaining = keep.size;
        while remaining > 0 {
            job.check()?;
            let n = remaining.min(a.len() as u64) as usize;
            left.read_exact(&mut a[..n])?;
            right.read_exact(&mut b[..n])?;
            if a[..n] != b[..n] {
                return Err(stale());
            }
            remaining -= n as u64;
            job.bytes.fetch_add(n as u64, Ordering::Relaxed);
        }
        job.files.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
}

impl VaultManager {
    fn start_duplicate_job(
        &self,
        id: String,
        epoch: u64,
        total_files: usize,
        total_bytes: u64,
    ) -> VaultResult<Running<'_>> {
        if id.is_empty()
            || id.len() > 80
            || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            return Err(VaultError::InvalidInput("检查任务标识无效".into()));
        }
        let state = self.state.read().unwrap();
        if self.current_session_epoch() != epoch || !matches!(&*state, VaultState::Unlocked { .. })
        {
            return Err(VaultError::Locked);
        }
        let mut slot = self.duplicate_job.write().unwrap();
        if slot.is_some() {
            return Err(VaultError::Conflict("已有重复文件检查正在运行".into()));
        }
        let job = Arc::new(Job {
            id,
            stop: AtomicBool::new(false),
            total_files,
            total_bytes,
            files: AtomicUsize::new(0),
            bytes: AtomicU64::new(0),
        });
        *slot = Some(job.clone());
        Ok(Running { vault: self, job })
    }

    pub(super) fn stop_duplicate_job(&self) {
        if let Some(job) = self.duplicate_job.write().unwrap().take() {
            job.stop.store(true, Ordering::Release);
        }
    }

    pub fn cancel_duplicate_job(&self, id: &str) -> bool {
        let slot = self.duplicate_job.read().unwrap();
        if let Some(job) = slot.as_ref().filter(|j| j.id == id) {
            job.stop.store(true, Ordering::Release);
            return true;
        }
        false
    }

    pub fn duplicate_progress(&self, id: &str) -> Option<DuplicateProgress> {
        let slot = self.duplicate_job.read().unwrap();
        let job = slot.as_ref().filter(|j| j.id == id)?;
        Some(DuplicateProgress {
            total_files: job.total_files,
            completed_files: job.files.load(Ordering::Relaxed),
            total_bytes: job.total_bytes,
            completed_bytes: job.bytes.load(Ordering::Relaxed),
        })
    }

    pub async fn scan_duplicates(&self, job_id: String) -> VaultResult<DuplicateReport> {
        self.touch_activity();
        let epoch = self.current_session_epoch();
        let (revision, source, files, total_files) = {
            let state = self.state.read().unwrap();
            let VaultState::Unlocked { unlocked, .. } = &*state else {
                return Err(VaultError::Locked);
            };
            let live = || {
                unlocked
                    .index
                    .files
                    .iter()
                    .filter(|f| f.deleted_at.is_none())
            };
            let mut counts = HashMap::new();
            let mut total_files = 0;
            for f in live() {
                *counts.entry(f.size).or_insert(0usize) += 1;
                total_files += 1;
            }
            let files: Vec<_> = live().filter(|f| counts[&f.size] > 1).cloned().collect();
            (
                unlocked.min_cursor_revision,
                Source {
                    dir: self.blobs_dir(),
                    key: Zeroizing::new(*unlocked.keys.file_wrap_key),
                },
                files,
                total_files,
            )
        };
        let checked_files = files.len();
        let bytes = files.iter().fold(0u64, |n, f| n.saturating_add(f.size));
        let running = self.start_duplicate_job(job_id, epoch, checked_files, bytes)?;
        let job = running.job.clone();
        let report = tokio::task::spawn_blocking(move || {
            let mut matches: HashMap<(u64, [u8; 32]), Vec<DuplicateMember>> = HashMap::new();
            let mut unreadable_files = 0;
            for f in files {
                match source.digest(&f, &job) {
                    Ok(digest) => {
                        matches
                            .entry((f.size, digest))
                            .or_default()
                            .push(DuplicateMember {
                                id: f.id,
                                name: f.name,
                                kind: f.kind,
                                mime_type: f.mime_type,
                                thumb_blob_id: f.thumb_blob_id,
                                folder_id: f.folder_id,
                                created_at: f.created_at,
                            })
                    }
                    Err(VaultError::Cancelled(reason)) => {
                        return Err(VaultError::Cancelled(reason))
                    }
                    Err(_) => unreadable_files += 1,
                }
                job.files.fetch_add(1, Ordering::Relaxed);
            }
            let mut groups = Vec::new();
            for ((size, _), mut files) in matches {
                if files.len() < 2 {
                    continue;
                }
                files
                    .sort_unstable_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
                groups.push(DuplicateGroup { size, files });
            }
            groups.sort_unstable_by(|a, b| {
                b.size.cmp(&a.size).then(a.files[0].id.cmp(&b.files[0].id))
            });
            Ok(DuplicateReport {
                revision,
                groups,
                total_files,
                checked_files,
                unreadable_files,
            })
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;
        running.job.check()?;
        let state = self.state.read().unwrap();
        let VaultState::Unlocked { unlocked, .. } = &*state else {
            return Err(VaultError::Locked);
        };
        if self.current_session_epoch() != epoch || unlocked.min_cursor_revision != revision {
            return Err(stale());
        }
        Ok(report)
    }

    pub async fn trash_duplicates(
        &self,
        job_id: String,
        request: DuplicateCleanup,
    ) -> VaultResult<usize> {
        self.touch_activity();
        let epoch = self.current_session_epoch();
        let revision = request.revision;
        let mut remove = HashSet::new();
        for group in &request.groups {
            if group.file_ids.is_empty()
                || group.file_ids.iter().any(|id| !remove.insert(id.clone()))
            {
                return Err(VaultError::InvalidInput("重复文件选择无效".into()));
            }
        }
        if remove.is_empty() || request.groups.iter().any(|g| remove.contains(&g.keep_id)) {
            return Err(VaultError::InvalidInput("每组至少保留一份文件".into()));
        }
        let (source, pairs) = {
            let state = self.state.read().unwrap();
            let VaultState::Unlocked { unlocked, .. } = &*state else {
                return Err(VaultError::Locked);
            };
            if revision != unlocked.min_cursor_revision {
                return Err(stale());
            }
            let live: HashMap<_, _> = unlocked
                .index
                .files
                .iter()
                .filter(|f| f.deleted_at.is_none())
                .map(|f| (f.id.as_str(), f))
                .collect();
            let mut pairs = Vec::with_capacity(remove.len());
            for group in &request.groups {
                let keep = *live.get(group.keep_id.as_str()).ok_or_else(stale)?;
                for id in &group.file_ids {
                    let file = *live.get(id.as_str()).ok_or_else(stale)?;
                    pairs.push((keep.clone(), file.clone()));
                }
            }
            (
                Source {
                    dir: self.blobs_dir(),
                    key: Zeroizing::new(*unlocked.keys.file_wrap_key),
                },
                pairs,
            )
        };
        let bytes = pairs
            .iter()
            .fold(0u64, |n, (_, f)| n.saturating_add(f.size));
        let running = self.start_duplicate_job(job_id, epoch, pairs.len(), bytes)?;
        let job = running.job.clone();
        tokio::task::spawn_blocking(move || {
            pairs
                .iter()
                .try_for_each(|(a, b)| source.verify_pair(a, b, &job))
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;

        let _guard = self.io_mutex.lock().await;
        let mut st = self.state.write().unwrap();
        let VaultState::Unlocked { unlocked, .. } = &mut *st else {
            return Err(VaultError::Locked);
        };
        running.job.check()?;
        if self.current_session_epoch() != epoch || unlocked.min_cursor_revision != revision {
            return Err(stale());
        }
        let ids: Vec<_> = remove.into_iter().collect();
        let BatchMutationPlan::Apply {
            next_index,
            affected,
        } = trash::plan_batch_delete(
            &unlocked.index,
            &ids,
            &[],
            Utc::now(),
            Uuid::new_v4().to_string(),
        )
        else {
            return Err(stale());
        };
        if affected != ids.len() {
            return Err(stale());
        }
        self.commit_index_change(unlocked, next_index)?;
        Ok(affected)
    }
}
