//! One directory walk, independent of the UI's current filter, folder or page.
use super::{VaultManager, VaultState};
use crate::error::{VaultError, VaultResult};
use crate::models::{SpaceFile, SpaceFolder, SpaceUsage};
use std::collections::HashMap;

impl VaultManager {
    pub async fn space_usage(&self) -> VaultResult<SpaceUsage> {
        self.touch_activity();
        let epoch = self.current_session_epoch();
        let revision = {
            let state = self.state.read().unwrap();
            let VaultState::Unlocked { unlocked, .. } = &*state else {
                return Err(VaultError::Locked);
            };
            unlocked.min_cursor_revision
        };
        // Read only directory metadata on a worker. Never decrypt or enumerate
        // arbitrary paths provided by a client. Include only indexed blobs below.
        let dir = self.blobs_dir();
        let mut lengths = tokio::task::spawn_blocking(move || {
            let mut lengths = HashMap::new();
            for entry in std::fs::read_dir(dir)? {
                let entry = entry?;
                let name = entry.file_name();
                let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".vblob")) else {
                    continue;
                };
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        lengths.insert(id.to_owned(), meta.len());
                    }
                }
            }
            Ok::<_, std::io::Error>(lengths)
        })
        .await
        .map_err(|e| VaultError::Internal(e.to_string()))??;
        let state = self.state.read().unwrap();
        let VaultState::Unlocked { unlocked, .. } = &*state else {
            return Err(VaultError::Locked);
        };
        if self.current_session_epoch() != epoch || revision != unlocked.min_cursor_revision {
            return Err(VaultError::Conflict("文件列表已变化，请刷新".into()));
        }
        let mut report = SpaceUsage::default();
        let mut allocated = |id: &str| {
            if let Some(len) = lengths.get_mut(id) {
                // A shared blob occupies space only once.
                std::mem::take(len)
            } else {
                report.missing_blobs += 1;
                0
            }
        };
        for file in &unlocked.index.files {
            let mut disk_size = allocated(&file.blob_id);
            if let Some(id) = &file.thumb_blob_id {
                disk_size = disk_size.saturating_add(allocated(id));
            }
            if file.deleted_at.is_some() {
                report.trash_files += 1;
                report.trash_size = report.trash_size.saturating_add(file.size);
                report.trash_disk_size = report.trash_disk_size.saturating_add(disk_size);
            } else {
                report.files.push(SpaceFile {
                    id: file.id.clone(),
                    name: file.name.clone(),
                    folder_id: file.folder_id.clone(),
                    kind: file.kind,
                    size: file.size,
                    disk_size,
                });
            }
        }
        report.folders = unlocked
            .index
            .folders
            .iter()
            .filter(|f| f.deleted_at.is_none())
            .map(|f| SpaceFolder {
                id: f.id.clone(),
                name: f.name.clone(),
                parent_id: f.parent_id.clone(),
            })
            .collect();
        Ok(report)
    }
}
