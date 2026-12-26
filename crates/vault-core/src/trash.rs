//! Pure, lock-free Recycle Bin domain planning & query module extracted from `vault.rs`.
//!
//! All functions operate purely on `&VaultIndex` snapshots and return explicit change plans
//! or query responses. `VaultManager` remains responsible for lock coordination, two-phase
//! physical blob deletion, and single atomic index commit.

use crate::error::{VaultError, VaultResult};
use crate::models::EntryKind;
use crate::models::{FileEntry, FolderEntry, TrashListingResponse, TrashedFolderInfo, VaultIndex};
use crate::names::Names;
use chrono::{DateTime, Utc};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Debug)]
pub struct SoftDeleteFolderPlan {
    pub next_index: VaultIndex,
    pub trashed_files: usize,
}

#[derive(Debug)]
pub struct RestoreFilePlan {
    pub next_index: VaultIndex,
    pub restored: FileEntry,
}

#[derive(Debug)]
pub struct RestoreFolderPlan {
    pub next_index: VaultIndex,
    pub restored: FolderEntry,
}

#[derive(Debug)]
pub enum BatchMutationPlan {
    NoOp,
    Apply {
        next_index: VaultIndex,
        affected: usize,
    },
}

#[derive(Debug)]
pub struct PurgePlan {
    pub next_index: VaultIndex,
    pub blob_candidates: Vec<String>,
    pub count: usize,
    pub changed: bool,
}

/// Collects `root_id` and every descendant folder ID in `O(V)` via BFS.
pub fn collect_folder_subtree(folders: &[FolderEntry], root_id: &str) -> HashSet<String> {
    let mut children_by_parent: HashMap<&str, Vec<&str>> = HashMap::new();
    for f in folders {
        if let Some(ref pid) = f.parent_id {
            children_by_parent
                .entry(pid.as_str())
                .or_default()
                .push(f.id.as_str());
        }
    }

    let mut set = HashSet::new();
    let mut queue = VecDeque::new();
    set.insert(root_id.to_string());
    queue.push_back(root_id);

    while let Some(cur) = queue.pop_front() {
        if let Some(children) = children_by_parent.get(cur) {
            for &cid in children {
                if set.insert(cid.to_string()) {
                    queue.push_back(cid);
                }
            }
        }
    }
    set
}

/// Checks whether a trashed descendant belongs to the same deletion batch as `root` (RV-025),
/// preventing earlier independently-deleted items from being silently resurrected on folder restore.
pub fn matches_folder_delete_batch(
    item_deleted_at: Option<DateTime<Utc>>,
    item_batch: Option<&str>,
    root_deleted_at: Option<DateTime<Utc>>,
    root_batch: Option<&str>,
) -> bool {
    if item_deleted_at.is_none() {
        return false;
    }
    match root_batch {
        Some(rb) => item_batch == Some(rb),
        None => item_deleted_at == root_deleted_at,
    }
}

/// Queries the Recycle Bin root (`folder_id = None`) or a specific trashed subfolder.
pub fn query_trash_listing(
    index: &VaultIndex,
    folder_id: Option<&str>,
) -> VaultResult<TrashListingResponse> {
    let trashed_folder_map: HashMap<&str, &FolderEntry> = index
        .folders
        .iter()
        .filter(|f| f.deleted_at.is_some())
        .map(|f| (f.id.as_str(), f))
        .collect();

    let mut breadcrumbs: Vec<FolderEntry> = Vec::new();
    if let Some(target_fid) = folder_id {
        if !trashed_folder_map.contains_key(target_fid) {
            return Err(VaultError::NotFound(format!("回收站目录 {target_fid}")));
        }
        let mut cur = Some(target_fid);
        let mut seen = HashSet::new();
        while let Some(fid) = cur {
            if !seen.insert(fid) {
                break;
            }
            if let Some(f) = trashed_folder_map.get(fid) {
                breadcrumbs.push((*f).clone());
                cur = f
                    .parent_id
                    .as_deref()
                    .filter(|pid| trashed_folder_map.contains_key(pid));
            } else {
                break;
            }
        }
        breadcrumbs.reverse();
    }

    let make_folder_info = |folder: &FolderEntry| {
        let subtree = collect_folder_subtree(&index.folders, &folder.id);
        let mut nested_files = 0usize;
        let mut nested_bytes = 0u64;
        for file in &index.files {
            if file.deleted_at.is_some()
                && file
                    .folder_id
                    .as_ref()
                    .map(|fid| subtree.contains(fid))
                    .unwrap_or(false)
            {
                nested_files += 1;
                nested_bytes += file.size;
            }
        }
        TrashedFolderInfo {
            folder: folder.clone(),
            nested_files,
            nested_bytes,
        }
    };

    let mut folders: Vec<TrashedFolderInfo> = index
        .folders
        .iter()
        .filter(|f| {
            if f.deleted_at.is_none() {
                return false;
            }
            match folder_id {
                Some(target_fid) => f.parent_id.as_deref() == Some(target_fid),
                None => f
                    .parent_id
                    .as_deref()
                    .map(|pid| !trashed_folder_map.contains_key(pid))
                    .unwrap_or(true),
            }
        })
        .map(make_folder_info)
        .collect();
    folders.sort_by_key(|info| std::cmp::Reverse(info.folder.deleted_at));

    let mut files: Vec<FileEntry> = index
        .files
        .iter()
        .filter(|f| {
            if f.deleted_at.is_none() {
                return false;
            }
            match folder_id {
                Some(target_fid) => f.folder_id.as_deref() == Some(target_fid),
                None => f
                    .folder_id
                    .as_deref()
                    .map(|fid| !trashed_folder_map.contains_key(fid))
                    .unwrap_or(true),
            }
        })
        .cloned()
        .collect();
    files.sort_by_key(|f| std::cmp::Reverse(f.deleted_at));

    let mut total_trashed_files = 0usize;
    let mut total_trashed_bytes = 0u64;
    for f in &index.files {
        if f.deleted_at.is_some() {
            total_trashed_files += 1;
            total_trashed_bytes += f.size;
        }
    }

    Ok(TrashListingResponse {
        folders,
        files,
        breadcrumbs,
        total_trashed_files,
        total_trashed_bytes,
    })
}

pub fn plan_soft_delete_file(
    index: &VaultIndex,
    file_id: &str,
    now: DateTime<Utc>,
    batch_id: String,
) -> VaultResult<VaultIndex> {
    if !index
        .files
        .iter()
        .any(|f| f.id == file_id && f.deleted_at.is_none())
    {
        return Err(VaultError::NotFound(file_id.to_string()));
    }

    let mut next_index = index.clone();
    let file = next_index
        .files
        .iter_mut()
        .find(|f| f.id == file_id && f.deleted_at.is_none())
        .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;

    file.deleted_at = Some(now);
    file.delete_batch_id = Some(batch_id);
    Ok(next_index)
}

pub fn plan_soft_delete_folder(
    index: &VaultIndex,
    folder_id: &str,
    now: DateTime<Utc>,
    batch_id: String,
) -> VaultResult<SoftDeleteFolderPlan> {
    if !index
        .folders
        .iter()
        .any(|f| f.id == folder_id && f.deleted_at.is_none())
    {
        return Err(VaultError::NotFound(folder_id.to_string()));
    }

    let mut next_index = index.clone();
    let subtree = collect_folder_subtree(&next_index.folders, folder_id);

    for f in &mut next_index.folders {
        if subtree.contains(&f.id) && f.deleted_at.is_none() {
            f.deleted_at = Some(now);
            f.delete_batch_id = Some(batch_id.clone());
        }
    }

    let mut trashed_files = 0usize;
    for file in &mut next_index.files {
        let in_subtree = file
            .folder_id
            .as_ref()
            .map(|fid| subtree.contains(fid))
            .unwrap_or(false);
        if in_subtree && file.deleted_at.is_none() {
            file.deleted_at = Some(now);
            file.delete_batch_id = Some(batch_id.clone());
            trashed_files += 1;
        }
    }

    Ok(SoftDeleteFolderPlan {
        next_index,
        trashed_files,
    })
}

pub fn plan_restore_file(
    index: &VaultIndex,
    file_id: &str,
    now: DateTime<Utc>,
) -> VaultResult<RestoreFilePlan> {
    if !index
        .files
        .iter()
        .any(|f| f.id == file_id && f.deleted_at.is_some())
    {
        return Err(VaultError::NotFound(file_id.to_string()));
    }

    let mut next_index = index.clone();
    let mut names = Names::from_index(index);
    let active_folder_ids: HashSet<String> = next_index
        .folders
        .iter()
        .filter(|f| f.deleted_at.is_none())
        .map(|f| f.id.clone())
        .collect();

    let file = next_index
        .files
        .iter_mut()
        .find(|f| f.id == file_id && f.deleted_at.is_some())
        .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;

    // If original parent folder is gone or still in trash, restore cleanly to root.
    if let Some(ref fid) = file.folder_id {
        if !active_folder_ids.contains(fid) {
            file.folder_id = None;
        }
    }
    file.name = names.claim(file.folder_id.as_deref(), &file.name, EntryKind::File);
    file.deleted_at = None;
    file.delete_batch_id = None;
    file.updated_at = now;
    let restored = file.clone();

    Ok(RestoreFilePlan {
        next_index,
        restored,
    })
}

pub fn plan_restore_folder(
    index: &VaultIndex,
    folder_id: &str,
    now: DateTime<Utc>,
) -> VaultResult<RestoreFolderPlan> {
    let (root_deleted_at, root_batch_id) = match index
        .folders
        .iter()
        .find(|f| f.id == folder_id && f.deleted_at.is_some())
    {
        Some(f) => (f.deleted_at, f.delete_batch_id.clone()),
        None => return Err(VaultError::NotFound(folder_id.to_string())),
    };

    let mut next_index = index.clone();
    let mut names = Names::from_index(index);
    let active_folder_ids: HashSet<String> = next_index
        .folders
        .iter()
        .filter(|f| f.deleted_at.is_none())
        .map(|f| f.id.clone())
        .collect();

    let subtree = collect_folder_subtree(&next_index.folders, folder_id);

    // Only restore descendants belonging to the same deletion batch (RV-025),
    // keeping earlier independently-deleted files/subfolders safely in Recycle Bin.
    let mut restored_folder_ids: HashSet<String> = HashSet::new();
    restored_folder_ids.insert(folder_id.to_string());
    for f in &next_index.folders {
        if f.id != folder_id
            && subtree.contains(&f.id)
            && matches_folder_delete_batch(
                f.deleted_at,
                f.delete_batch_id.as_deref(),
                root_deleted_at,
                root_batch_id.as_deref(),
            )
        {
            restored_folder_ids.insert(f.id.clone());
        }
    }

    let mut restored_root: Option<FolderEntry> = None;
    for f in &mut next_index.folders {
        if restored_folder_ids.contains(&f.id) {
            if f.id == folder_id {
                if let Some(ref pid) = f.parent_id {
                    if !active_folder_ids.contains(pid) {
                        f.parent_id = None;
                    }
                }
                f.name = names.claim(f.parent_id.as_deref(), &f.name, EntryKind::Folder);
                f.deleted_at = None;
                f.delete_batch_id = None;
                f.updated_at = now;
                restored_root = Some(f.clone());
            } else {
                f.name = names.claim(f.parent_id.as_deref(), &f.name, EntryKind::Folder);
                f.deleted_at = None;
                f.delete_batch_id = None;
            }
        }
    }

    for file in &mut next_index.files {
        if file
            .folder_id
            .as_ref()
            .map(|fid| restored_folder_ids.contains(fid))
            .unwrap_or(false)
            && matches_folder_delete_batch(
                file.deleted_at,
                file.delete_batch_id.as_deref(),
                root_deleted_at,
                root_batch_id.as_deref(),
            )
        {
            file.name = names.claim(file.folder_id.as_deref(), &file.name, EntryKind::File);
            file.deleted_at = None;
            file.delete_batch_id = None;
        }
    }

    let restored = restored_root.ok_or_else(|| VaultError::NotFound(folder_id.to_string()))?;
    Ok(RestoreFolderPlan {
        next_index,
        restored,
    })
}

pub fn plan_purge_file(index: &VaultIndex, file_id: &str) -> VaultResult<PurgePlan> {
    if !index
        .files
        .iter()
        .any(|f| f.id == file_id && f.deleted_at.is_some())
    {
        return Err(VaultError::NotFound(file_id.to_string()));
    }

    let mut next_index = index.clone();
    let pos = next_index
        .files
        .iter()
        .position(|f| f.id == file_id && f.deleted_at.is_some())
        .ok_or_else(|| VaultError::NotFound(file_id.to_string()))?;

    let removed = next_index.files.remove(pos);
    let mut blob_candidates = vec![removed.blob_id];
    if let Some(tid) = removed.thumb_blob_id {
        blob_candidates.push(tid);
    }

    Ok(PurgePlan {
        next_index,
        blob_candidates,
        count: 1,
        changed: true,
    })
}

pub fn plan_purge_folder(index: &VaultIndex, folder_id: &str) -> VaultResult<PurgePlan> {
    if !index
        .folders
        .iter()
        .any(|f| f.id == folder_id && f.deleted_at.is_some())
    {
        return Err(VaultError::NotFound(folder_id.to_string()));
    }

    let mut next_index = index.clone();
    let subtree = collect_folder_subtree(&next_index.folders, folder_id);
    let mut blob_candidates = Vec::new();
    let mut deleted_files = 0usize;

    next_index.files.retain(|file| {
        let in_removed = file
            .folder_id
            .as_ref()
            .map(|fid| subtree.contains(fid))
            .unwrap_or(false);
        if in_removed {
            deleted_files += 1;
            blob_candidates.push(file.blob_id.clone());
            if let Some(ref tid) = file.thumb_blob_id {
                blob_candidates.push(tid.clone());
            }
            false
        } else {
            true
        }
    });

    next_index.folders.retain(|f| !subtree.contains(&f.id));
    Ok(PurgePlan {
        next_index,
        blob_candidates,
        count: deleted_files,
        changed: true,
    })
}

pub fn plan_empty_trash(index: &VaultIndex) -> PurgePlan {
    let has_trashed_file = index.files.iter().any(|f| f.deleted_at.is_some());
    let has_trashed_folder = index.folders.iter().any(|f| f.deleted_at.is_some());
    if !has_trashed_file && !has_trashed_folder {
        return PurgePlan {
            next_index: index.clone(),
            blob_candidates: Vec::new(),
            count: 0,
            changed: false,
        };
    }

    let mut next_index = index.clone();
    let mut blob_candidates = Vec::new();
    let mut purged_files = 0usize;

    next_index.files.retain(|file| {
        if file.deleted_at.is_some() {
            purged_files += 1;
            blob_candidates.push(file.blob_id.clone());
            if let Some(ref tid) = file.thumb_blob_id {
                blob_candidates.push(tid.clone());
            }
            false
        } else {
            true
        }
    });

    next_index.folders.retain(|f| f.deleted_at.is_none());
    PurgePlan {
        next_index,
        blob_candidates,
        count: purged_files,
        changed: true,
    }
}

pub fn plan_batch_delete(
    index: &VaultIndex,
    file_ids: &[String],
    folder_ids: &[String],
    now: DateTime<Utc>,
    batch_id: String,
) -> BatchMutationPlan {
    if file_ids.is_empty() && folder_ids.is_empty() {
        return BatchMutationPlan::NoOp;
    }

    let file_set: HashSet<&str> = file_ids.iter().map(|s| s.as_str()).collect();
    let mut all_subtree: HashSet<String> = HashSet::new();
    for fid in folder_ids {
        if index
            .folders
            .iter()
            .any(|f| &f.id == fid && f.deleted_at.is_none())
        {
            all_subtree.extend(collect_folder_subtree(&index.folders, fid));
        }
    }

    let any_target = index
        .folders
        .iter()
        .any(|f| f.deleted_at.is_none() && all_subtree.contains(&f.id))
        || index.files.iter().any(|file| {
            file.deleted_at.is_none()
                && (file_set.contains(file.id.as_str())
                    || file
                        .folder_id
                        .as_ref()
                        .map(|fid| all_subtree.contains(fid))
                        .unwrap_or(false))
        });

    if !any_target {
        return BatchMutationPlan::NoOp;
    }

    let mut next_index = index.clone();
    let mut affected = 0usize;

    for folder in &mut next_index.folders {
        if folder.deleted_at.is_none() && all_subtree.contains(&folder.id) {
            folder.deleted_at = Some(now);
            folder.delete_batch_id = Some(batch_id.clone());
            affected += 1;
        }
    }

    for file in &mut next_index.files {
        if file.deleted_at.is_some() {
            continue;
        }
        let in_subtree = file
            .folder_id
            .as_ref()
            .map(|fid| all_subtree.contains(fid))
            .unwrap_or(false);
        if in_subtree || file_set.contains(file.id.as_str()) {
            file.deleted_at = Some(now);
            file.delete_batch_id = Some(batch_id.clone());
            affected += 1;
        }
    }

    if affected == 0 {
        BatchMutationPlan::NoOp
    } else {
        BatchMutationPlan::Apply {
            next_index,
            affected,
        }
    }
}

pub fn plan_batch_restore(
    index: &VaultIndex,
    file_ids: &[String],
    folder_ids: &[String],
    now: DateTime<Utc>,
) -> BatchMutationPlan {
    if file_ids.is_empty() && folder_ids.is_empty() {
        return BatchMutationPlan::NoOp;
    }

    let file_set: HashSet<&str> = file_ids.iter().map(|s| s.as_str()).collect();
    let mut restore_roots: HashSet<String> = HashSet::new();
    let mut restored_folder_batches: HashMap<String, (Option<DateTime<Utc>>, Option<String>)> =
        HashMap::new();

    for fid in folder_ids {
        if let Some(root_f) = index
            .folders
            .iter()
            .find(|f| &f.id == fid && f.deleted_at.is_some())
        {
            let root_del = root_f.deleted_at;
            let root_batch = root_f.delete_batch_id.clone();
            restore_roots.insert(fid.clone());
            restored_folder_batches.insert(fid.clone(), (root_del, root_batch.clone()));
            let sub = collect_folder_subtree(&index.folders, fid);
            for f in &index.folders {
                if f.id != *fid
                    && sub.contains(&f.id)
                    && matches_folder_delete_batch(
                        f.deleted_at,
                        f.delete_batch_id.as_deref(),
                        root_del,
                        root_batch.as_deref(),
                    )
                {
                    restored_folder_batches.insert(f.id.clone(), (root_del, root_batch.clone()));
                }
            }
        }
    }

    let any_file = index.files.iter().any(|file| {
        if file.deleted_at.is_none() {
            return false;
        }
        let in_restored_batch = file
            .folder_id
            .as_ref()
            .and_then(|fid| restored_folder_batches.get(fid))
            .map(|(rdel, rbatch)| {
                matches_folder_delete_batch(
                    file.deleted_at,
                    file.delete_batch_id.as_deref(),
                    *rdel,
                    rbatch.as_deref(),
                )
            })
            .unwrap_or(false);
        in_restored_batch || file_set.contains(file.id.as_str())
    });

    if restored_folder_batches.is_empty() && !any_file {
        return BatchMutationPlan::NoOp;
    }

    let mut next_index = index.clone();
    let mut names = Names::from_index(index);
    let mut future_active_folders: HashSet<String> = next_index
        .folders
        .iter()
        .filter(|f| f.deleted_at.is_none() || restored_folder_batches.contains_key(&f.id))
        .map(|f| f.id.clone())
        .collect();

    let mut restored = 0usize;
    for folder in &mut next_index.folders {
        if folder.deleted_at.is_some() && restored_folder_batches.contains_key(&folder.id) {
            if restore_roots.contains(&folder.id) {
                if let Some(ref pid) = folder.parent_id {
                    if !future_active_folders.contains(pid) {
                        folder.parent_id = None;
                    }
                }
                folder.updated_at = now;
            }
            folder.name = names.claim(folder.parent_id.as_deref(), &folder.name, EntryKind::Folder);
            folder.deleted_at = None;
            folder.delete_batch_id = None;
            future_active_folders.insert(folder.id.clone());
            restored += 1;
        }
    }

    for file in &mut next_index.files {
        if file.deleted_at.is_none() {
            continue;
        }
        let in_restored_batch = file
            .folder_id
            .as_ref()
            .and_then(|fid| restored_folder_batches.get(fid))
            .map(|(rdel, rbatch)| {
                matches_folder_delete_batch(
                    file.deleted_at,
                    file.delete_batch_id.as_deref(),
                    *rdel,
                    rbatch.as_deref(),
                )
            })
            .unwrap_or(false);
        if in_restored_batch || file_set.contains(file.id.as_str()) {
            if let Some(ref fid) = file.folder_id {
                if !future_active_folders.contains(fid) {
                    file.folder_id = None;
                }
            }
            file.name = names.claim(file.folder_id.as_deref(), &file.name, EntryKind::File);
            file.deleted_at = None;
            file.delete_batch_id = None;
            file.updated_at = now;
            restored += 1;
        }
    }

    if restored == 0 {
        BatchMutationPlan::NoOp
    } else {
        BatchMutationPlan::Apply {
            next_index,
            affected: restored,
        }
    }
}

pub fn plan_batch_purge(
    index: &VaultIndex,
    file_ids: &[String],
    folder_ids: &[String],
) -> PurgePlan {
    if file_ids.is_empty() && folder_ids.is_empty() {
        return PurgePlan {
            next_index: index.clone(),
            blob_candidates: Vec::new(),
            count: 0,
            changed: false,
        };
    }

    let file_set: HashSet<&str> = file_ids.iter().map(|s| s.as_str()).collect();
    let mut purge_subtrees: HashSet<String> = HashSet::new();
    for fid in folder_ids {
        if index
            .folders
            .iter()
            .any(|f| &f.id == fid && f.deleted_at.is_some())
        {
            purge_subtrees.extend(collect_folder_subtree(&index.folders, fid));
        }
    }

    let mut next_index = index.clone();
    let mut blob_candidates = Vec::new();
    let mut removed_files = 0usize;

    next_index.files.retain(|file| {
        if file.deleted_at.is_none() {
            return true;
        }
        let in_subtree = file
            .folder_id
            .as_ref()
            .map(|fid| purge_subtrees.contains(fid))
            .unwrap_or(false);
        if in_subtree || file_set.contains(file.id.as_str()) {
            removed_files += 1;
            blob_candidates.push(file.blob_id.clone());
            if let Some(ref tid) = file.thumb_blob_id {
                blob_candidates.push(tid.clone());
            }
            false
        } else {
            true
        }
    });

    let before_folders = next_index.folders.len();
    next_index
        .folders
        .retain(|f| !(f.deleted_at.is_some() && purge_subtrees.contains(&f.id)));
    let removed_folders = before_folders - next_index.folders.len();
    let purged_count = removed_files + removed_folders;

    PurgePlan {
        next_index,
        blob_candidates,
        count: purged_count,
        changed: purged_count > 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::FileKind;
    use chrono::Duration;

    fn mk_folder(id: &str, parent_id: Option<&str>, name: &str, ts: DateTime<Utc>) -> FolderEntry {
        FolderEntry {
            id: id.to_string(),
            parent_id: parent_id.map(|s| s.to_string()),
            name: name.to_string(),
            created_at: ts,
            updated_at: ts,
            deleted_at: None,
            delete_batch_id: None,
            pinned: false,
            tags: Vec::new(),
        }
    }

    fn mk_file(
        id: &str,
        folder_id: Option<&str>,
        name: &str,
        size: u64,
        ts: DateTime<Utc>,
    ) -> FileEntry {
        FileEntry {
            id: id.to_string(),
            folder_id: folder_id.map(|s| s.to_string()),
            blob_id: format!("blob-{id}"),
            thumb_blob_id: Some(format!("thumb-{id}")),
            name: name.to_string(),
            mime_type: "text/plain".to_string(),
            kind: FileKind::Text,
            size,
            created_at: ts,
            updated_at: ts,
            tags: Vec::new(),
            deleted_at: None,
            delete_batch_id: None,
        }
    }

    #[test]
    fn soft_delete_and_restore_folder_respects_delete_batch_isolation() {
        let t0 = Utc::now();
        let t1 = t0 + Duration::seconds(5);
        let t2 = t0 + Duration::seconds(10);
        let t3 = t0 + Duration::seconds(15);

        let idx = VaultIndex {
            version: 1,
            revision: 1,
            folders: vec![
                mk_folder("parent", None, "Parent", t0),
                mk_folder("child", Some("parent"), "Child", t0),
            ],
            files: vec![
                mk_file("f-early", Some("child"), "early.txt", 10, t0),
                mk_file("f-later", Some("child"), "later.txt", 20, t0),
            ],
            pending_purge_blobs: Vec::new(),
        };

        // Delete f-early independently in batch-1
        let idx = plan_soft_delete_file(&idx, "f-early", t1, "batch-1".to_string()).unwrap();
        // Delete parent folder in batch-2 (only f-later + parent + child get batch-2)
        let del = plan_soft_delete_folder(&idx, "parent", t2, "batch-2".to_string()).unwrap();
        assert_eq!(del.trashed_files, 1);

        // Restore parent -> restores parent, child, f-later; keeps f-early trashed!
        let restored = plan_restore_folder(&del.next_index, "parent", t3).unwrap();
        assert_eq!(restored.restored.id, "parent");
        assert!(restored
            .next_index
            .folders
            .iter()
            .all(|f| f.deleted_at.is_none()));
        let f_early = restored
            .next_index
            .files
            .iter()
            .find(|f| f.id == "f-early")
            .unwrap();
        let f_later = restored
            .next_index
            .files
            .iter()
            .find(|f| f.id == "f-later")
            .unwrap();
        assert!(f_early.deleted_at.is_some());
        assert!(f_later.deleted_at.is_none());
    }

    #[test]
    fn restore_falls_back_to_root_when_original_parent_is_still_trashed() {
        let t0 = Utc::now();
        let idx = VaultIndex {
            version: 1,
            revision: 1,
            folders: vec![mk_folder("dir-1", None, "Dir1", t0)],
            files: vec![mk_file("f-1", Some("dir-1"), "doc.txt", 50, t0)],
            pending_purge_blobs: Vec::new(),
        };
        let del = plan_soft_delete_folder(&idx, "dir-1", t0, "b1".to_string()).unwrap();
        let res = plan_restore_file(&del.next_index, "f-1", t0 + Duration::seconds(1)).unwrap();
        assert_eq!(res.restored.folder_id, None);
        assert!(res.restored.deleted_at.is_none());
    }

    #[test]
    fn batch_operations_return_noop_when_nothing_matches_and_refuse_active_purge() {
        let t0 = Utc::now();
        let idx = VaultIndex {
            version: 1,
            revision: 1,
            folders: vec![mk_folder("dir-1", None, "Dir1", t0)],
            files: vec![mk_file("f-active", Some("dir-1"), "alive.txt", 100, t0)],
            pending_purge_blobs: Vec::new(),
        };

        assert!(matches!(
            plan_batch_delete(&idx, &["missing".to_string()], &[], t0, "b".to_string()),
            BatchMutationPlan::NoOp
        ));
        assert!(matches!(
            plan_batch_restore(&idx, &["f-active".to_string()], &["dir-1".to_string()], t0),
            BatchMutationPlan::NoOp
        ));
        let purge_active =
            plan_batch_purge(&idx, &["f-active".to_string()], &["dir-1".to_string()]);
        assert!(!purge_active.changed);
        assert_eq!(purge_active.count, 0);
        assert!(purge_active.blob_candidates.is_empty());
        assert_eq!(purge_active.next_index.files.len(), 1);
    }

    #[test]
    fn empty_trash_skips_commit_when_empty_and_collects_all_blobs_otherwise() {
        let t0 = Utc::now();
        let active_only = VaultIndex {
            version: 1,
            revision: 1,
            folders: vec![mk_folder("d1", None, "D1", t0)],
            files: vec![mk_file("f1", Some("d1"), "a.txt", 12, t0)],
            pending_purge_blobs: Vec::new(),
        };
        let empty_plan = plan_empty_trash(&active_only);
        assert!(!empty_plan.changed);
        assert_eq!(empty_plan.count, 0);

        let trashed = plan_soft_delete_folder(&active_only, "d1", t0, "b1".to_string()).unwrap();
        let purge = plan_empty_trash(&trashed.next_index);
        assert!(purge.changed);
        assert_eq!(purge.count, 1);
        assert_eq!(purge.blob_candidates, vec!["blob-f1", "thumb-f1"]);
        assert!(purge.next_index.files.is_empty());
        assert!(purge.next_index.folders.is_empty());
    }

    #[test]
    fn query_trash_listing_builds_breadcrumbs_and_subtree_totals_accurately() {
        let t0 = Utc::now();
        let idx = VaultIndex {
            version: 1,
            revision: 1,
            folders: vec![
                mk_folder("p", None, "Parent", t0),
                mk_folder("c", Some("p"), "Child", t0),
            ],
            files: vec![
                mk_file("f1", Some("c"), "nested.txt", 300, t0),
                mk_file("f2", None, "root.txt", 100, t0),
            ],
            pending_purge_blobs: Vec::new(),
        };
        let idx = plan_soft_delete_folder(&idx, "p", t0, "b1".to_string())
            .unwrap()
            .next_index;
        let idx = plan_soft_delete_file(&idx, "f2", t0, "b2".to_string()).unwrap();

        let root_view = query_trash_listing(&idx, None).unwrap();
        assert_eq!(root_view.folders.len(), 1);
        assert_eq!(root_view.folders[0].folder.id, "p");
        assert_eq!(root_view.folders[0].nested_files, 1);
        assert_eq!(root_view.folders[0].nested_bytes, 300);
        assert_eq!(root_view.files.len(), 1);
        assert_eq!(root_view.files[0].id, "f2");
        assert_eq!(root_view.total_trashed_files, 2);
        assert_eq!(root_view.total_trashed_bytes, 400);

        let child_view = query_trash_listing(&idx, Some("c")).unwrap();
        assert_eq!(
            child_view
                .breadcrumbs
                .iter()
                .map(|b| b.id.as_str())
                .collect::<Vec<_>>(),
            vec!["p", "c"]
        );
        assert_eq!(child_view.files.len(), 1);
        assert_eq!(child_view.files[0].id, "f1");
    }
}
