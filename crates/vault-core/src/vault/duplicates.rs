//! On-demand duplicate detection. Only authenticated plaintext chunks are
//! hashed. Neither digests nor cleartext are persisted or sent to clients.
mod similarity;

use super::{VaultManager, VaultState};
use crate::blob::{final_blob_path, open_blob_header, BlobRangeReader, BlobSeekReader};
use crate::error::{VaultError, VaultResult};
use crate::models::{
    DuplicateCleanup, DuplicateGroup, DuplicateMember, DuplicateProgress, DuplicateReport,
    DuplicateReview, DuplicateReviewRequest, FileEntry, SameSizeGroup, SimilarFile,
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
    owner: Arc<super::ClientSession>,
    id: String,
    stop: Arc<AtomicBool>,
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
        let mut slot = self.vault.shared.duplicate_job.write().unwrap();
        if slot.as_ref().is_some_and(|job| Arc::ptr_eq(&self.job, job)) {
            *slot = None;
        }
    }
}

pub(super) fn stale() -> VaultError {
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
                if job.total_bytes > 0 {
                    job.bytes.fetch_add(chunk.len() as u64, Ordering::Relaxed);
                }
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

#[derive(Default)]
struct SizeBucket {
    versions: HashMap<[u8; 32], Vec<DuplicateMember>>,
    unreadable: Vec<DuplicateMember>,
}

impl From<&FileEntry> for DuplicateMember {
    fn from(f: &FileEntry) -> Self {
        Self {
            id: f.id.clone(),
            // An edit writes a fresh random blob ID, a move or rename does not.
            // Do not expose the storage key or a fingerprint of the file contents.
            content_version: hex::encode(&Sha256::digest(f.blob_id.as_bytes())[..16]),
            name: f.name.clone(),
            kind: f.kind,
            mime_type: f.mime_type.clone(),
            thumb_blob_id: f.thumb_blob_id.clone(),
            folder_id: f.folder_id.clone(),
            created_at: f.created_at,
        }
    }
}

fn by_age(a: &DuplicateMember, b: &DuplicateMember) -> std::cmp::Ordering {
    a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id))
}

fn inspect_files(
    source: Source,
    files: Vec<(FileEntry, bool)>,
    job: &Job,
    deep: bool,
    revision: u64,
    total_files: usize,
) -> VaultResult<DuplicateReport> {
    let mut buckets: HashMap<u64, SizeBucket> = HashMap::new();
    let mut similar = deep.then(similarity::Matcher::default);
    let mut report = DuplicateReport {
        revision,
        total_files,
        checked_files: 0,
        unreadable_files: 0,
        groups: vec![],
        same_size_groups: vec![],
        similar: None,
    };
    for (f, check_size) in files {
        job.check()?;
        let mut analyze = deep && similarity::supported(f.kind);
        if check_size {
            report.checked_files += 1;
            let bucket = buckets.entry(f.size).or_default();
            match source.digest(&f, job) {
                Ok(hash) => {
                    let version = bucket.versions.entry(hash).or_default();
                    // A .bin copy can precede its correctly named .txt or .jpg.
                    // Only a representative of the same kind can stand in for it.
                    analyze = analyze && !version.iter().any(|member| member.kind == f.kind);
                    version.push((&f).into());
                }
                Err(VaultError::Cancelled(reason)) => return Err(VaultError::Cancelled(reason)),
                Err(_) => {
                    report.unreadable_files += 1;
                    bucket.unreadable.push((&f).into());
                    analyze = false;
                }
            }
        }
        if let (true, Some(matcher)) = (analyze, &mut similar) {
            matcher.add(&source, &f, job)?;
        }
        job.files.fetch_add(1, Ordering::Relaxed);
    }
    for (size, bucket) in buckets {
        job.check()?;
        let mut versions: Vec<_> = bucket.versions.into_values().collect();
        for files in &mut versions {
            files.sort_unstable_by(by_age);
            if files.len() > 1 {
                report.groups.push(DuplicateGroup {
                    size,
                    files: files.clone(),
                });
            }
        }
        if versions.len() > 1 || !bucket.unreadable.is_empty() {
            versions.sort_unstable_by(|a, b| by_age(&a[0], &b[0]));
            report.same_size_groups.push(SameSizeGroup {
                size,
                versions,
                unreadable: bucket.unreadable,
            });
        }
    }
    report
        .groups
        .sort_unstable_by(|a, b| b.size.cmp(&a.size).then(a.files[0].id.cmp(&b.files[0].id)));
    report
        .same_size_groups
        .sort_unstable_by_key(|g| std::cmp::Reverse(g.size));
    report.similar = similar.map(similarity::Matcher::finish);
    Ok(report)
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
        let state = self.read_state()?;
        if self.current_session_epoch() != epoch || !matches!(&*state, VaultState::Unlocked { .. })
        {
            return Err(VaultError::Locked);
        }
        let mut slot = self.shared.duplicate_job.write().unwrap();
        if slot.is_some() {
            return Err(VaultError::Conflict("已有重复文件检查正在运行".into()));
        }
        let job = Arc::new(Job {
            owner: self.client.clone(),
            id,
            stop: Arc::new(AtomicBool::new(false)),
            total_files,
            total_bytes,
            files: AtomicUsize::new(0),
            bytes: AtomicU64::new(0),
        });
        *slot = Some(job.clone());
        Ok(Running { vault: self, job })
    }

    pub(super) fn stop_duplicate_job(&self, owner: &Arc<super::ClientSession>) {
        let mut slot = self.shared.duplicate_job.write().unwrap();
        if let Some(job) = slot.take_if(|job| Arc::ptr_eq(&job.owner, owner)) {
            job.stop.store(true, Ordering::Release);
        }
    }

    pub fn cancel_duplicate_job(&self, id: &str) -> bool {
        let slot = self.shared.duplicate_job.read().unwrap();
        if let Some(job) = slot
            .as_ref()
            .filter(|j| j.id == id && Arc::ptr_eq(&j.owner, &self.client))
        {
            job.stop.store(true, Ordering::Release);
            return true;
        }
        false
    }

    pub fn duplicate_progress(&self, id: &str) -> Option<DuplicateProgress> {
        let slot = self.shared.duplicate_job.read().unwrap();
        let job = slot
            .as_ref()
            .filter(|j| j.id == id && Arc::ptr_eq(&j.owner, &self.client))?;
        Some(DuplicateProgress {
            total_files: job.total_files,
            completed_files: job.files.load(Ordering::Relaxed),
            total_bytes: job.total_bytes,
            completed_bytes: job.bytes.load(Ordering::Relaxed),
        })
    }

    /// Refresh a client's previous results without reading any encrypted file.
    pub fn duplicate_review(
        &self,
        request: DuplicateReviewRequest,
    ) -> VaultResult<DuplicateReview> {
        self.touch_activity();
        let state = self.read_state()?;
        let VaultState::Unlocked { unlocked, .. } = &*state else {
            return Err(VaultError::Locked);
        };
        let revision = unlocked.min_cursor_revision;
        let files = (revision != request.revision).then(|| {
            let wanted: HashSet<_> = request.file_ids.into_iter().collect();
            unlocked
                .index
                .files
                .iter()
                .filter(|f| f.deleted_at.is_none() && wanted.contains(&f.id))
                .map(|f| SimilarFile {
                    file: f.into(),
                    size: f.size,
                })
                .collect()
        });
        Ok(DuplicateReview { revision, files })
    }

    pub async fn scan_duplicates(&self, job_id: String) -> VaultResult<DuplicateReport> {
        self.scan_files(job_id, false).await
    }

    pub async fn scan_similar(&self, job_id: String) -> VaultResult<DuplicateReport> {
        self.scan_files(job_id, true).await
    }

    async fn scan_files(&self, job_id: String, deep: bool) -> VaultResult<DuplicateReport> {
        self.touch_activity();
        let epoch = self.current_session_epoch();
        let (revision, source, files, total_files) = {
            let state = self.read_state()?;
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
            let files: Vec<_> = live()
                .filter_map(|f| {
                    let same_size = counts[&f.size] > 1;
                    (same_size || deep && similarity::supported(f.kind))
                        .then(|| (f.clone(), same_size))
                })
                .collect();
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
        // Deep scans seek within media, so file count is the meaningful progress unit.
        let bytes = if deep {
            0
        } else {
            files
                .iter()
                .fold(0u64, |n, (f, _)| n.saturating_add(f.size))
        };
        let running = self.start_duplicate_job(job_id, epoch, files.len(), bytes)?;
        let job = running.job.clone();
        let report = tokio::task::spawn_blocking(move || {
            inspect_files(source, files, &job, deep, revision, total_files)
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;
        running.job.check()?;
        let state = self.read_state()?;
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
        let exact_count = remove.len();
        // Explicit choices and verified copies are committed together, never
        // partially. A manual selection must not remove a keeper or repeat an ID.
        for id in &request.manual_ids {
            if id.is_empty() || !remove.insert(id.clone()) {
                return Err(VaultError::InvalidInput("重复文件选择无效".into()));
            }
        }
        if remove.is_empty() || request.groups.iter().any(|g| remove.contains(&g.keep_id)) {
            return Err(VaultError::InvalidInput("每组至少保留一份文件".into()));
        }
        let (source, pairs) = {
            let state = self.read_state()?;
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
            if request
                .manual_ids
                .iter()
                .any(|id| !live.contains_key(id.as_str()))
            {
                return Err(stale());
            }
            let mut pairs = Vec::with_capacity(exact_count);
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
        if !pairs.is_empty() {
            let job = running.job.clone();
            tokio::task::spawn_blocking(move || {
                pairs
                    .iter()
                    .try_for_each(|(a, b)| source.verify_pair(a, b, &job))
            })
            .await
            .map_err(|e| VaultError::Internal(e.to_string()))??;
        }

        let _guard = self.shared.io_mutex.lock().await;
        let mut st = self.write_state()?;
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
