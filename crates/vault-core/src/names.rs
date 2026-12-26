//! One case-insensitive namespace per live directory, shared by files and folders.
//! Recycle Bin entries reserve no names until they are restored.
use crate::error::{VaultError, VaultResult};
use crate::models::{EntryKind, RenameChange, RenameIssue, RenameProblem, VaultIndex};
use chrono::{DateTime, Utc};
use std::collections::{HashMap, HashSet};

pub(crate) fn key(name: &str) -> String {
    name.trim_end_matches([' ', '.']).to_lowercase()
}

pub(crate) fn sanitize_name(name: &str) -> VaultResult<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(VaultError::InvalidInput("名称不能为空".to_string()));
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed == "." || trimmed == ".." {
        return Err(VaultError::InvalidInput(
            "名称不能包含路径分隔符".to_string(),
        ));
    }
    if trimmed.chars().any(|c| c.is_control()) || key(trimmed).is_empty() {
        return Err(VaultError::InvalidInput(
            "名称不能包含非法控制字符或仅包含句点".to_string(),
        ));
    }
    if trimmed.chars().count() > 255 {
        return Err(VaultError::InvalidInput(
            "名称长度不能超过 255 个字符".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn split_name(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(n) if n > 0 && n + 1 < name.len() => name.split_at(n),
        _ => (name, ""),
    }
}

#[derive(Default)]
struct Directory {
    used: HashSet<String>,
    // Avoid retrying every suffix for every file in a large set of repeated imports.
    next: HashMap<(EntryKind, String), u64>,
}

#[derive(Default)]
pub(crate) struct Names(HashMap<String, Directory>);

impl Names {
    pub(crate) fn from_index(index: &VaultIndex) -> Self {
        Self::excluding(index, &HashSet::new())
    }

    fn excluding(index: &VaultIndex, skip: &HashSet<(EntryKind, &str)>) -> Self {
        let mut names = Self::default();
        for item in active_items(index) {
            if !skip.contains(&(item.kind, item.id)) {
                names.directory(item.parent).used.insert(key(item.name));
            }
        }
        names
    }

    fn directory(&mut self, parent: Option<&str>) -> &mut Directory {
        let id = parent.unwrap_or_default();
        if !self.0.contains_key(id) {
            self.0.insert(id.to_owned(), Directory::default());
        }
        self.0.get_mut(id).unwrap()
    }

    pub(crate) fn claim(&mut self, parent: Option<&str>, name: &str, kind: EntryKind) -> String {
        let dir = self.directory(parent);
        if dir.used.insert(key(name)) {
            return name.to_owned();
        }
        let (stem, ext) = if kind == EntryKind::File {
            split_name(name)
        } else {
            (name, "")
        };
        // If an already numbered copy collides, continue its numbering instead
        // of creating names such as "photo (1) (1).jpg". A different starting
        // number must not skip free lower numbers for a later unnumbered copy.
        let (stem, first) = stem
            .strip_suffix(')')
            .and_then(|s| s.rsplit_once(" ("))
            .filter(|(base, digits)| {
                !base.is_empty()
                    && !digits.starts_with('0')
                    && digits.bytes().all(|d| d.is_ascii_digit())
            })
            .and_then(|(base, digits)| digits.parse::<u32>().ok().map(|n| (base, u64::from(n) + 1)))
            .unwrap_or((stem, 1));
        let n = dir.next.entry((kind, key(name))).or_insert(first);
        loop {
            let suffix = format!(" ({n})");
            *n += 1;
            // Keep UTF-8 code points intact and leave at least one character for the stem.
            let ext = ext.chars().take(254 - suffix.len()).collect::<String>();
            let prefix: String = stem
                .chars()
                .take(255 - suffix.len() - ext.chars().count())
                .collect();
            let candidate = format!("{prefix}{suffix}{ext}");
            if dir.used.insert(key(&candidate)) {
                return candidate;
            }
        }
    }
}

pub(crate) fn check_available(
    index: &VaultIndex,
    parent: Option<&str>,
    name: &str,
    except: Option<(EntryKind, &str)>,
) -> VaultResult<()> {
    let target = key(name);
    if active_items(index).any(|entry| {
        entry.parent == parent
            && Some((entry.kind, entry.id)) != except
            && key(entry.name) == target
    }) {
        return Err(VaultError::Conflict(
            "此目录中已存在同名文件或文件夹".into(),
        ));
    }
    Ok(())
}

struct Item<'a> {
    kind: EntryKind,
    id: &'a str,
    parent: Option<&'a str>,
    name: &'a str,
    created: DateTime<Utc>,
}

fn active_items(index: &VaultIndex) -> impl Iterator<Item = Item<'_>> {
    index
        .folders
        .iter()
        .filter(|f| f.deleted_at.is_none())
        .map(|f| Item {
            kind: EntryKind::Folder,
            id: &f.id,
            parent: f.parent_id.as_deref(),
            name: &f.name,
            created: f.created_at,
        })
        .chain(
            index
                .files
                .iter()
                .filter(|f| f.deleted_at.is_none())
                .map(|f| Item {
                    kind: EntryKind::File,
                    id: &f.id,
                    parent: f.folder_id.as_deref(),
                    name: &f.name,
                    created: f.created_at,
                }),
        )
}

/// Reserve all original names before allocating numbers, including existing "name (1)" entries.
pub(crate) fn repair_plan(index: &VaultIndex) -> Vec<RenameChange> {
    let mut items: Vec<_> = active_items(index).collect();
    items.sort_unstable_by_key(|i| (i.created, i.id));
    let mut seen = HashSet::new();
    let mut names = Names::from_index(index);
    let mut plan = Vec::new();
    for item in items {
        if !seen.insert((item.parent, key(item.name))) {
            plan.push(RenameChange {
                kind: item.kind,
                id: item.id.to_owned(),
                parent_id: item.parent.map(str::to_owned),
                old_name: item.name.to_owned(),
                new_name: names.claim(item.parent, item.name, item.kind),
            });
        }
    }
    plan
}

/// Check the *final* namespace, allowing swaps and cycles. Unchanged legacy collisions
/// elsewhere do not block unrelated work. Repeat this check under the write lock at commit.
pub(crate) fn check_renames(index: &VaultIndex, changes: &[RenameChange]) -> Vec<RenameIssue> {
    let active: HashMap<_, _> = active_items(index).map(|i| ((i.kind, i.id), i)).collect();
    let mut seen = HashSet::new();
    let mut skip = HashSet::new();
    let mut problems = Vec::new();
    for (row, change) in changes.iter().enumerate() {
        let k = (change.kind, change.id.as_str());
        let Some(item) = active.get(&k) else {
            problems.push(RenameIssue {
                row,
                problem: RenameProblem::Stale,
            });
            continue;
        };
        if !seen.insert(k)
            || item.name != change.old_name
            || item.parent != change.parent_id.as_deref()
        {
            problems.push(RenameIssue {
                row,
                problem: RenameProblem::Stale,
            });
        } else if change.old_name != change.new_name {
            if sanitize_name(&change.new_name).as_deref().ok() != Some(&change.new_name)
                || (change.kind == EntryKind::File
                    && split_name(item.name).1 != split_name(&change.new_name).1)
            {
                problems.push(RenameIssue {
                    row,
                    problem: RenameProblem::Invalid,
                });
            }
            skip.insert(k);
        }
    }
    let mut names = Names::excluding(index, &skip);
    let mut requested = HashMap::new();
    let mut conflicts = HashSet::new();
    for (row, change) in changes.iter().enumerate() {
        if change.old_name == change.new_name {
            continue;
        }
        let parent = change.parent_id.as_deref();
        let norm = key(&change.new_name);
        if names.directory(parent).used.contains(&norm) {
            conflicts.insert(row);
        }
        if let Some(first) = requested.insert((parent, norm), row) {
            conflicts.insert(first);
            conflicts.insert(row);
        }
    }
    problems.extend(conflicts.into_iter().map(|row| RenameIssue {
        row,
        problem: RenameProblem::Conflict,
    }));
    problems.sort_by_key(|issue| issue.row);
    problems
}

pub(crate) fn apply_renames(
    index: &mut VaultIndex,
    changes: &[RenameChange],
    now: DateTime<Utc>,
) -> usize {
    let names: HashMap<_, _> = changes
        .iter()
        .filter(|c| c.old_name != c.new_name)
        .map(|c| ((c.kind, c.id.as_str()), &c.new_name))
        .collect();
    for folder in &mut index.folders {
        if let Some(name) = names.get(&(EntryKind::Folder, folder.id.as_str())) {
            folder.name.clone_from(name);
            folder.updated_at = now;
        }
    }
    for file in &mut index.files {
        if let Some(name) = names.get(&(EntryKind::File, file.id.as_str())) {
            // Batch operations preserve extensions, including ambiguous .ts video/text types.
            file.name.clone_from(name);
            file.updated_at = now;
        }
    }
    names.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbered_copies_preserve_extensions_without_stacking_suffixes() {
        let mut names = Names::default();
        for (input, expected) in [
            ("Notes.txt", "Notes.txt"),
            ("Notes (2).txt", "Notes (2).txt"),
            ("Notes (2).txt", "Notes (3).txt"),
            ("notes.txt", "notes (1).txt"),
            ("NOTES (1).txt", "NOTES (4).txt"),
            ("Image (01).jpg", "Image (01).jpg"),
            ("Image (01).jpg", "Image (01) (1).jpg"),
            ("data.tar.gz", "data.tar.gz"),
            ("data.tar.gz", "data.tar (1).gz"),
        ] {
            assert_eq!(names.claim(None, input, EntryKind::File), expected);
        }
        for expected in ["Set.1", "Set.1 (1)", "Set.1 (2)"] {
            assert_eq!(names.claim(None, "Set.1", EntryKind::Folder), expected);
        }
        assert_eq!(
            names.claim(None, "Set.1 (2)", EntryKind::Folder),
            "Set.1 (3)"
        );
    }

    #[test]
    fn thousands_of_collisions_never_reuse_a_live_name_or_cross_directories() {
        let mut names = Names::default();
        assert_eq!(
            names.claim(None, "Photo.jpg", EntryKind::Folder),
            "Photo.jpg"
        );
        for i in 1..=10_000 {
            assert_eq!(
                names.claim(None, "photo.JPG", EntryKind::File),
                format!("photo ({i}).JPG")
            );
        }
        assert_eq!(
            names.claim(Some("another"), "photo.JPG", EntryKind::File),
            "photo.JPG"
        );
    }

    #[test]
    fn repair_reserves_existing_numbers_and_keeps_the_oldest_even_when_stored_last() {
        use crate::models::FolderEntry;
        let now = Utc::now();
        let entry = |id: usize, name: &str| FolderEntry {
            id: format!("folder-{id:05}"),
            parent_id: None,
            name: name.to_owned(),
            created_at: now + chrono::Duration::seconds(id as i64),
            updated_at: now,
            deleted_at: None,
            delete_batch_id: None,
            pinned: false,
            tags: Vec::new(),
        };
        let mut index = VaultIndex {
            folders: (1..=12_000).rev().map(|id| entry(id, "相册")).collect(),
            ..Default::default()
        };
        index.folders.push(entry(0, "相册"));
        index.folders.push(entry(12_001, "相册 (1)"));
        index.folders.push(entry(12_002, "相册 (3)"));
        let changes = repair_plan(&index);
        assert_eq!(changes.len(), 12_000);
        assert_eq!(changes[0].id, "folder-00001");
        assert_eq!(changes[0].new_name, "相册 (2)");
        assert_eq!(changes[1].new_name, "相册 (4)");
        assert_eq!(changes.last().unwrap().new_name, "相册 (12002)");
        assert!(check_renames(&index, &changes).is_empty());
        assert_eq!(apply_renames(&mut index, &changes, now), 12_000);
        assert_eq!(index.folders[12_000].name, "相册");
        assert!(repair_plan(&index).is_empty());
    }
}
