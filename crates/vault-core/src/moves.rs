//! Pure, lock-free file move planning logic extracted from `vault.rs` (A1 / F3).
//!
//! Responsibilities:
//! - Validate active destination folder existence.
//! - Plan individual and mixed selection moves without side effects.
//! - Guarantee no-op moves skip `VaultIndex` cloning, `updated_at` mutation, and index commits.

use crate::error::{VaultError, VaultResult};
use crate::models::{EntryKind, FileEntry, FolderEntry, VaultIndex};
use crate::names::Names;
use chrono::{DateTime, Utc};
use std::collections::{HashMap, HashSet};

pub fn validate_target_folder(
    folders: &[FolderEntry],
    target_folder_id: Option<&str>,
) -> VaultResult<()> {
    if let Some(tid) = target_folder_id {
        if !folders
            .iter()
            .any(|f| f.id == tid && f.deleted_at.is_none())
        {
            return Err(VaultError::NotFound(format!("目标目录 {tid}")));
        }
    }
    Ok(())
}

pub enum SingleMovePlan {
    /// File is already in the target folder; caller should skip index commit.
    Unchanged(FileEntry),
    /// File moved to a new folder; caller should atomically commit `next_index`.
    Apply {
        next_index: VaultIndex,
        updated: FileEntry,
    },
}

pub fn plan_single_file_move(
    index: &VaultIndex,
    file_id: &str,
    target_folder_id: Option<String>,
    now: DateTime<Utc>,
) -> VaultResult<SingleMovePlan> {
    validate_target_folder(&index.folders, target_folder_id.as_deref())?;

    let existing = index
        .files
        .iter()
        .find(|f| f.id == file_id && f.deleted_at.is_none())
        .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;

    if existing.folder_id == target_folder_id {
        return Ok(SingleMovePlan::Unchanged(existing.clone()));
    }

    let mut next_index = index.clone();
    let file = next_index
        .files
        .iter_mut()
        .find(|f| f.id == file_id && f.deleted_at.is_none())
        .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;

    file.name =
        Names::from_index(index).claim(target_folder_id.as_deref(), &file.name, EntryKind::File);
    file.folder_id = target_folder_id;
    file.updated_at = now;
    let updated = file.clone();

    Ok(SingleMovePlan::Apply {
        next_index,
        updated,
    })
}

pub enum BatchMovePlan {
    /// No selected item changed its parent; caller should skip index commit.
    NoOp,
    /// At least one selected item moved; caller should atomically commit `next_index`.
    Apply {
        next_index: VaultIndex,
        moved: usize,
    },
}

pub fn plan_batch_file_move(
    index: &VaultIndex,
    file_ids: &[String],
    target_folder_id: Option<String>,
    now: DateTime<Utc>,
) -> VaultResult<BatchMovePlan> {
    plan_batch_move(index, file_ids, &[], target_folder_id, now)
}

/// Move the roots of a selection together. A selected descendant travels with its
/// parent, even if the parent is already at the destination.
pub fn plan_batch_move(
    index: &VaultIndex,
    file_ids: &[String],
    folder_ids: &[String],
    target: Option<String>,
    now: DateTime<Utc>,
) -> VaultResult<BatchMovePlan> {
    if file_ids.is_empty() && folder_ids.is_empty() {
        return Ok(BatchMovePlan::NoOp);
    }
    validate_target_folder(&index.folders, target.as_deref())?;
    let folders: HashSet<_> = folder_ids.iter().map(String::as_str).collect();
    let files: HashSet<_> = file_ids.iter().map(String::as_str).collect();
    let mut covered = HashSet::new();
    if !folders.is_empty() {
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        let mut queue = Vec::new();
        for f in &index.folders {
            if f.deleted_at.is_some() {
                continue;
            }
            if folders.contains(f.id.as_str()) {
                queue.push(f.id.as_str());
            }
            if let Some(parent) = &f.parent_id {
                children.entry(parent).or_default().push(&f.id);
            }
        }
        if queue.len() != folders.len() {
            return Err(VaultError::NotFound("待移动的文件夹不存在".into()));
        }
        while let Some(id) = queue.pop() {
            if covered.insert(id) {
                if let Some(kids) = children.remove(id) {
                    queue.extend(kids);
                }
            }
        }
        if target.as_deref().is_some_and(|id| covered.contains(id)) {
            return Err(VaultError::InvalidInput("不能移动到自身或子文件夹".into()));
        }
    }
    let move_folder = |f: &FolderEntry| {
        f.deleted_at.is_none()
            && folders.contains(f.id.as_str())
            && f.parent_id != target
            && !f
                .parent_id
                .as_deref()
                .is_some_and(|id| covered.contains(id))
    };
    let move_file = |f: &FileEntry| {
        f.deleted_at.is_none()
            && files.contains(f.id.as_str())
            && f.folder_id != target
            && !f
                .folder_id
                .as_deref()
                .is_some_and(|id| covered.contains(id))
    };
    if !index.folders.iter().any(move_folder) && !index.files.iter().any(move_file) {
        return Ok(BatchMovePlan::NoOp);
    }
    let mut names = Names::from_index(index);
    let mut next_index = index.clone();
    let mut moved = 0;
    for f in &mut next_index.folders {
        if move_folder(f) {
            f.name = names.claim(target.as_deref(), &f.name, EntryKind::Folder);
            f.parent_id.clone_from(&target);
            f.updated_at = now;
            moved += 1;
        }
    }
    for f in &mut next_index.files {
        if move_file(f) {
            f.name = names.claim(target.as_deref(), &f.name, EntryKind::File);
            f.folder_id.clone_from(&target);
            f.updated_at = now;
            moved += 1;
        }
    }
    Ok(BatchMovePlan::Apply { next_index, moved })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::FileKind;
    use chrono::Duration;

    fn sample_folder(id: &str, name: &str, deleted: bool) -> FolderEntry {
        let now = Utc::now();
        FolderEntry {
            id: id.to_string(),
            parent_id: None,
            name: name.to_string(),
            created_at: now,
            updated_at: now,
            deleted_at: if deleted { Some(now) } else { None },
            delete_batch_id: None,
            pinned: false,
            tags: Vec::new(),
        }
    }

    fn sample_file(
        id: &str,
        folder_id: Option<&str>,
        ts: DateTime<Utc>,
        deleted: bool,
    ) -> FileEntry {
        FileEntry {
            id: id.to_string(),
            folder_id: folder_id.map(ToString::to_string),
            blob_id: format!("blob-{id}"),
            thumb_blob_id: None,
            name: format!("{id}.txt"),
            mime_type: "text/plain".to_string(),
            kind: FileKind::Text,
            size: 16,
            created_at: ts,
            updated_at: ts,
            tags: Vec::new(),
            deleted_at: if deleted { Some(ts) } else { None },
            delete_batch_id: None,
        }
    }

    #[test]
    fn single_move_returns_unchanged_without_mutating_timestamp() {
        let t0 = Utc::now() - Duration::seconds(60);
        let t1 = Utc::now();
        let idx = VaultIndex {
            folders: vec![sample_folder("d1", "Docs", false)],
            files: vec![sample_file("f1", Some("d1"), t0, false)],
            ..Default::default()
        };

        let plan = plan_single_file_move(&idx, "f1", Some("d1".to_string()), t1).unwrap();
        match plan {
            SingleMovePlan::Unchanged(entry) => {
                assert_eq!(entry.folder_id.as_deref(), Some("d1"));
                assert_eq!(entry.updated_at, t0);
            }
            SingleMovePlan::Apply { .. } => panic!("expected Unchanged plan"),
        }
    }

    #[test]
    fn batch_move_dedups_skips_same_folder_and_trashed_files() {
        let t0 = Utc::now() - Duration::seconds(60);
        let t1 = Utc::now();
        let idx = VaultIndex {
            folders: vec![sample_folder("d1", "Docs", false)],
            files: vec![
                sample_file("already", Some("d1"), t0, false),
                sample_file("root_item", None, t0, false),
                sample_file("trashed_item", None, t0, true),
            ],
            ..Default::default()
        };

        let ids = vec![
            "already".to_string(),
            "already".to_string(),
            "root_item".to_string(),
            "root_item".to_string(),
            "trashed_item".to_string(),
        ];

        match plan_batch_file_move(&idx, &ids, Some("d1".to_string()), t1).unwrap() {
            BatchMovePlan::Apply { next_index, moved } => {
                assert_eq!(moved, 1);
                let already = next_index.files.iter().find(|f| f.id == "already").unwrap();
                let moved_item = next_index
                    .files
                    .iter()
                    .find(|f| f.id == "root_item")
                    .unwrap();
                assert_eq!(already.updated_at, t0);
                assert_eq!(moved_item.folder_id.as_deref(), Some("d1"));
                assert_eq!(moved_item.updated_at, t1);
            }
            BatchMovePlan::NoOp => panic!("expected Apply"),
        }

        assert!(matches!(
            plan_batch_file_move(
                &idx,
                &["already".to_string(), "trashed_item".to_string()],
                Some("d1".to_string()),
                t1
            )
            .unwrap(),
            BatchMovePlan::NoOp
        ));
    }

    #[test]
    fn rejects_deleted_or_missing_target_folder() {
        let t0 = Utc::now();
        let idx = VaultIndex {
            folders: vec![sample_folder("d_del", "Old", true)],
            files: vec![sample_file("f1", None, t0, false)],
            ..Default::default()
        };
        assert!(plan_single_file_move(&idx, "f1", Some("d_del".to_string()), t0).is_err());
        assert!(
            plan_batch_file_move(&idx, &["f1".to_string()], Some("missing".to_string()), t0)
                .is_err()
        );
    }
}
