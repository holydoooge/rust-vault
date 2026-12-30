#[cfg(feature = "http-server")]
mod archive;

use super::{sanitize_fs_component, SharedVault, VaultManager};
use crate::blob::decrypt_to_staging_file;
use crate::error::{VaultError, VaultResult};
use crate::models::{EntryKind, ExportProgress, FileEntry};
use crate::names::Names;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub(super) struct ExportPlan {
    pub root_folders: Vec<ExportFolderNode>,
    pub standalone_files: Vec<ExportFileTask>,
    pub totals: ExportTotals,
}

pub(super) struct ExportFileTask {
    size: u64,
    name: String,
    blob_path: PathBuf,
}

pub(super) struct ExportFolderNode {
    pub name: String,
    pub subfolders: Vec<ExportFolderNode>,
    pub files: Vec<ExportFileTask>,
}

#[derive(Default)]
pub(super) struct ExportTotals {
    files: usize,
    bytes: u64,
}

impl ExportTotals {
    // Count only files that survive the folder traversal and deduplication.
    pub fn include(&mut self, entry: &FileEntry, blobs_dir: &Path) -> ExportFileTask {
        self.files += 1;
        self.bytes = self.bytes.saturating_add(entry.size);
        ExportFileTask {
            size: entry.size,
            name: entry.name.clone(),
            blob_path: blobs_dir.join(format!("{}.vblob", entry.blob_id)),
        }
    }
}

// Captured before planning. Reopening the same vault cannot revive an old job.
pub(super) struct ExportSession {
    shared: Arc<SharedVault>,
    active: Box<dyn Fn() -> bool + Send>,
}

impl ExportSession {
    pub fn capture(vault: &VaultManager) -> Self {
        Self {
            shared: vault.shared.clone(),
            active: Box::new(vault.session_guard()),
        }
    }

    fn check(&self) -> VaultResult<()> {
        if !(self.active)() {
            return Err(VaultError::Locked);
        }
        Ok(())
    }

    // Serialise publication with lock/switch. Never hold the state lock while
    // decrypting, syncing the staging file or calling progress handlers.
    fn publish<T>(&self, f: impl FnOnce() -> VaultResult<T>) -> VaultResult<T> {
        let _state = self.shared.state.read().unwrap();
        self.check()?;
        f()
    }
}

pub(super) struct ExportWriter<'a, F> {
    session: ExportSession,
    key: &'a [u8; 32],
    totals: ExportTotals,
    pub files_exported: usize,
    pub folders_created: usize,
    pub total_bytes: u64,
    last_emit: Option<Instant>,
    on_progress: F,
}

impl<'a, F: FnMut(ExportProgress)> ExportWriter<'a, F> {
    pub fn new(
        session: ExportSession,
        key: &'a [u8; 32],
        totals: ExportTotals,
        on_progress: F,
    ) -> Self {
        Self {
            session,
            key,
            totals,
            files_exported: 0,
            folders_created: 0,
            total_bytes: 0,
            last_emit: None,
            on_progress,
        }
    }

    fn report(&mut self, name: &str, in_file: u64, force: bool) {
        if !force
            && self
                .last_emit
                .is_some_and(|t| t.elapsed() < Duration::from_millis(80))
        {
            return;
        }
        self.last_emit = Some(Instant::now());
        (self.on_progress)(ExportProgress {
            current_name: name.to_owned(),
            completed_files: self.files_exported,
            total_files: self.totals.files,
            processed_bytes: self.total_bytes.saturating_add(in_file),
            total_bytes: self.totals.bytes,
        });
    }

    fn stage(&mut self, task: &ExportFileTask, dest: &Path) -> VaultResult<tempfile::TempPath> {
        self.session.check()?;
        self.report(&task.name, 0, false);
        self.session.check()?;
        let mut first_chunk = self.files_exported == 0;
        let (staged, written) = decrypt_to_staging_file(
            &task.blob_path,
            self.key,
            dest,
            self.totals.files <= 16,
            |in_file| {
                // Reserve the final update for a successful flush and rename.
                if self.total_bytes.saturating_add(in_file) < self.totals.bytes {
                    self.report(&task.name, in_file, first_chunk);
                    first_chunk = false;
                }
                self.session.check()
            },
        )?;
        if written != task.size {
            return Err(VaultError::Crypto("文件长度与索引不符".into()));
        }
        Ok(staged)
    }

    fn committed(&mut self, task: &ExportFileTask) {
        self.files_exported += 1;
        self.total_bytes += task.size;
        self.report(&task.name, 0, self.files_exported == self.totals.files);
    }

    // Only a Save As destination explicitly chosen by the user may be replaced.
    pub fn write_path(&mut self, task: &ExportFileTask, dest: &Path) -> VaultResult<u64> {
        let staged = self.stage(task, dest)?;
        self.session.publish(|| {
            staged.persist(dest).map_err(|e| e.error)?;
            Ok(())
        })?;
        self.committed(task);
        Ok(task.size)
    }

    pub fn write_file(&mut self, parent_dir: &Path, task: &ExportFileTask) -> VaultResult<()> {
        let name = sanitize_fs_component(&task.name, "exported_file");
        let mut staged = self.stage(task, &parent_dir.join(&name))?;
        let mut names = Names::default();
        loop {
            let path = parent_dir.join(names.claim(None, &name, EntryKind::File));
            // The last check is atomic, even when another export finishes first.
            let result = self
                .session
                .publish(|| Ok(staged.persist_noclobber(&path)))?;
            match result {
                Ok(()) => break,
                Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists || path.is_dir() => {
                    staged = e.path;
                }
                Err(e) => return Err(e.error.into()),
            }
        }
        self.committed(task);
        Ok(())
    }

    pub fn write_folder(
        &mut self,
        parent_dir: &Path,
        node: &ExportFolderNode,
    ) -> VaultResult<PathBuf> {
        let name = sanitize_fs_component(&node.name, "exported_folder");
        let mut names = Names::default();
        let dir_path = loop {
            let path = parent_dir.join(names.claim(None, &name, EntryKind::Folder));
            match self.session.publish(|| Ok(std::fs::create_dir(&path)))? {
                Ok(()) => break path,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.into()),
            }
        };
        self.folders_created += 1;
        for file in &node.files {
            self.write_file(&dir_path, file)?;
        }
        for sub in &node.subfolders {
            self.write_folder(&dir_path, sub)?;
        }
        Ok(dir_path)
    }
}
