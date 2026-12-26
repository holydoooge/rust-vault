//! User labels are part of the encrypted index. Edits operate on a candidate
//! index and never replace labels that the user did not explicitly change.
use crate::error::{VaultError, VaultResult};
use crate::listing::natural_cmp;
use crate::models::{SearchFilters, TagCount, TagUpdate, VaultIndex};
use std::collections::{HashMap, HashSet};

const MAX_TAGS: usize = 64;
const MAX_LENGTH: usize = 64;

pub(crate) fn key(name: &str) -> String {
    name.trim().to_lowercase()
}

fn validate(name: &str) -> VaultResult<()> {
    if name.trim().is_empty()
        || name.trim().chars().count() > MAX_LENGTH
        || name.chars().any(char::is_control)
    {
        return Err(VaultError::InvalidInput(
            "标签须为 1 到 64 个字符，不可包含控制字符".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_filters(filters: &SearchFilters) -> VaultResult<()> {
    if filters.tags.len() > MAX_TAGS {
        return Err(VaultError::InvalidInput("一次最多筛选 64 个标签".into()));
    }
    for name in &filters.tags {
        validate(name)?;
    }
    Ok(())
}

fn active_tags(index: &VaultIndex) -> impl Iterator<Item = &[String]> {
    index
        .folders
        .iter()
        .filter(|f| f.deleted_at.is_none())
        .map(|f| f.tags.as_slice())
        .chain(
            index
                .files
                .iter()
                .filter(|f| f.deleted_at.is_none())
                .map(|f| f.tags.as_slice()),
        )
}

pub(crate) fn catalog(index: &VaultIndex) -> Vec<TagCount> {
    let mut counts = HashMap::<String, TagCount>::new();
    let mut seen = HashSet::new();
    for labels in active_tags(index).filter(|labels| !labels.is_empty()) {
        seen.clear();
        for label in labels {
            let normalized = key(label);
            if !normalized.is_empty() && seen.insert(normalized.clone()) {
                counts
                    .entry(normalized)
                    .or_insert_with(|| TagCount {
                        name: label.trim().to_owned(),
                        count: 0,
                    })
                    .count += 1;
            }
        }
    }
    let mut result: Vec<_> = counts.into_values().collect();
    result.sort_by(|a, b| natural_cmp(&a.name, &b.name));
    result
}

pub(crate) fn apply(index: &mut VaultIndex, change: &TagUpdate) -> VaultResult<usize> {
    let mut files: HashSet<_> = change.file_ids.iter().map(String::as_str).collect();
    let mut folders: HashSet<_> = change.folder_ids.iter().map(String::as_str).collect();
    if files.is_empty() && folders.is_empty() {
        return Err(VaultError::InvalidInput("请选择文件或文件夹".into()));
    }
    if change.add.len() > MAX_TAGS {
        return Err(VaultError::InvalidInput("每项最多 64 个标签".into()));
    }
    for name in change.add.iter().chain(&change.remove) {
        validate(name)?;
    }
    let remove: HashSet<_> = change.remove.iter().map(|t| key(t)).collect();
    let mut add = Vec::new();
    let mut positions = HashMap::new();
    for name in &change.add {
        let label = key(name);
        if remove.contains(&label) {
            return Err(VaultError::InvalidInput(
                "同一标签不能同时添加和移除".into(),
            ));
        }
        if !positions.contains_key(&label) {
            positions.insert(label.clone(), add.len());
            add.push((label, name.trim().to_owned()));
        }
    }
    // Use the existing spelling throughout the vault, including a concurrent edit.
    if !positions.is_empty() {
        for label in active_tags(index).flatten() {
            if let Some(position) = positions.remove(&key(label)) {
                add[position].1 = label.trim().to_owned();
                if positions.is_empty() {
                    break;
                }
            }
        }
    }
    let mut affected = 0;
    let mut edit = |tags: &mut Vec<String>| -> VaultResult<()> {
        let previous = tags.len();
        let mut present = HashSet::new();
        tags.retain(|t| {
            let label = key(t);
            !remove.contains(&label) && present.insert(label)
        });
        let mut changed = previous != tags.len();
        for (normalized, name) in &add {
            if !present.contains(normalized) {
                tags.push(name.clone());
                changed = true;
            }
        }
        if tags.len() > MAX_TAGS {
            return Err(VaultError::InvalidInput("每项最多 64 个标签".into()));
        }
        affected += usize::from(changed);
        Ok(())
    };
    for file in &mut index.files {
        if file.deleted_at.is_none() && files.remove(file.id.as_str()) {
            edit(&mut file.tags)?;
        }
    }
    for folder in &mut index.folders {
        if folder.deleted_at.is_none() && folders.remove(folder.id.as_str()) {
            edit(&mut folder.tags)?;
        }
    }
    if !files.is_empty() || !folders.is_empty() {
        return Err(VaultError::Conflict(
            "部分项目已移除，请刷新后重新选择".into(),
        ));
    }
    Ok(affected)
}
