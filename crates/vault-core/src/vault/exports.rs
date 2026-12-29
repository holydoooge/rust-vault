#[cfg(feature = "http-server")]
mod archive;

use super::{sanitize_fs_component, unique_dir_path, unique_file_path};
use crate::blob::decrypt_to_path_atomic_with_progress;
use crate::error::VaultResult;
use crate::models::{ExportProgress, FileEntry};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub(super) struct ExportPlan {
    pub root_folders: Vec<ExportFolderNode>,
    pub standalone_files: Vec<ExportFileTask>,
    pub totals: ExportTotals,
}

pub(super) struct ExportFileTask {
    #[cfg(feature = "http-server")]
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
            #[cfg(feature = "http-server")]
            size: entry.size,
            name: entry.name.clone(),
            blob_path: blobs_dir.join(format!("{}.vblob", entry.blob_id)),
        }
    }
}

pub(super) struct ExportWriter<'a, F> {
    key: &'a [u8; 32],
    totals: ExportTotals,
    pub files_exported: usize,
    pub folders_created: usize,
    pub total_bytes: u64,
    last_emit: Option<Instant>,
    on_progress: F,
}

impl<'a, F: FnMut(ExportProgress)> ExportWriter<'a, F> {
    pub fn new(key: &'a [u8; 32], totals: ExportTotals, on_progress: F) -> Self {
        Self {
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

    pub fn write_path(&mut self, task: &ExportFileTask, dest: &Path) -> VaultResult<u64> {
        self.report(&task.name, 0, false);
        let mut first_chunk = self.files_exported == 0;
        let written = decrypt_to_path_atomic_with_progress(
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
            },
        )?;
        self.files_exported += 1;
        self.total_bytes += written;
        self.report(&task.name, 0, self.files_exported == self.totals.files);
        Ok(written)
    }

    pub fn write_file(&mut self, parent_dir: &Path, task: &ExportFileTask) -> VaultResult<()> {
        let name = sanitize_fs_component(&task.name, "exported_file");
        self.write_path(task, &unique_file_path(parent_dir, &name))?;
        Ok(())
    }

    pub fn write_folder(
        &mut self,
        parent_dir: &Path,
        node: &ExportFolderNode,
    ) -> VaultResult<PathBuf> {
        let name = sanitize_fs_component(&node.name, "exported_folder");
        let dir_path = unique_dir_path(parent_dir, &name);
        std::fs::create_dir_all(&dir_path)?;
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
