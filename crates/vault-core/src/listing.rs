//! Pure directory listing, revision-cached metadata snapshots, deterministic natural sorting,
//! and keyset-cursor pagination extracted from `vault.rs` (A1 / PERF-2).

use crate::models::{
    FileEntry, FileKind, FolderEntry, FolderPreviewItem, FolderSummary, ListSortDir, ListSortField,
    ListingFileItem, ListingResponse, PagedListingQuery, PagedListingResponse, SearchFilters,
    SearchScope, TagCount, TagMatch, VaultIndex, VaultStats,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const DEFAULT_PAGE_LIMIT: usize = 200;
pub const MAX_PAGE_LIMIT: usize = 1000;

/// Immutable metadata snapshot derived from a specific `(session_epoch, revision)` of `VaultIndex`.
/// Reused across directory switches, pagination, and searches until the index revision changes.
#[derive(Debug, Clone)]
pub struct RevisionMetaSnapshot {
    pub session_epoch: u64,
    pub revision: u64,
    pub files_len: usize,
    pub folders_len: usize,
    pub stats: VaultStats,
    pub all_folders: Vec<FolderEntry>,
    pub tag_catalog: Vec<TagCount>,
    pub children_by_parent: HashMap<Option<String>, Vec<FolderEntry>>,
    pub folder_summaries: HashMap<String, FolderSummary>,
}

impl RevisionMetaSnapshot {
    pub fn matches(&self, session_epoch: u64, index: &VaultIndex) -> bool {
        self.session_epoch == session_epoch
            && self.revision == index.revision
            && self.files_len == index.files.len()
            && self.folders_len == index.folders.len()
    }

    pub fn build(session_epoch: u64, index: &VaultIndex) -> Arc<Self> {
        let stats = compute_stats(index);

        let mut all_folders: Vec<FolderEntry> = index
            .folders
            .iter()
            .filter(|f| f.deleted_at.is_none())
            .cloned()
            .collect();
        all_folders.sort_by(|a, b| natural_cmp(&a.name, &b.name).then_with(|| a.id.cmp(&b.id)));

        let mut children_by_parent: HashMap<Option<String>, Vec<FolderEntry>> = HashMap::new();
        let mut parent_of: HashMap<&str, Option<&str>> = HashMap::with_capacity(all_folders.len());
        let mut folder_ids_set: HashSet<&str> = HashSet::with_capacity(all_folders.len());

        for f in &all_folders {
            folder_ids_set.insert(f.id.as_str());
            parent_of.insert(f.id.as_str(), f.parent_id.as_deref());
            children_by_parent
                .entry(f.parent_id.clone())
                .or_default()
                .push(f.clone());
        }

        // Precompute recursive FolderSummary for EVERY active folder in a single O(F * depth + N * depth) pass!
        let mut folder_summaries: HashMap<String, FolderSummary> =
            HashMap::with_capacity(all_folders.len());
        let mut preview_candidates: HashMap<&str, Vec<(DateTime<Utc>, FolderPreviewItem)>> =
            HashMap::new();

        for f in &all_folders {
            folder_summaries.insert(f.id.clone(), FolderSummary::default());
        }

        // Count recursive subfolders by walking ancestors of each active folder (with cycle guard)
        for f in &all_folders {
            let mut cur = f.parent_id.as_deref();
            let mut seen: HashSet<&str> = HashSet::new();
            seen.insert(f.id.as_str());
            while let Some(pid) = cur {
                if !seen.insert(pid) || !folder_ids_set.contains(pid) {
                    break;
                }
                if let Some(sum) = folder_summaries.get_mut(pid) {
                    sum.subfolder_count += 1;
                }
                cur = parent_of.get(pid).copied().flatten();
            }
        }

        // Accumulate recursive file counts, bytes, and top-4 recent cover-ready previews upward
        for file in &index.files {
            if file.deleted_at.is_some() {
                continue;
            }
            let Some(mut cur_fid) = file.folder_id.as_deref() else {
                continue;
            };
            if !folder_ids_set.contains(cur_fid) {
                continue;
            }
            let has_fast_cover = file.kind == FileKind::Image
                || ((file.kind == FileKind::Video || file.kind == FileKind::Audio)
                    && file.thumb_blob_id.is_some());

            let mut seen: HashSet<&str> = HashSet::new();
            while seen.insert(cur_fid) {
                if let Some(sum) = folder_summaries.get_mut(cur_fid) {
                    sum.file_count += 1;
                    sum.total_bytes = sum.total_bytes.saturating_add(file.size);
                }
                if has_fast_cover {
                    let cand = preview_candidates.entry(cur_fid).or_default();
                    let should_insert = if cand.len() < 4 {
                        true
                    } else {
                        cand.iter()
                            .min_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.id.cmp(&a.1.id)))
                            .map(|(min_ts, _)| file.updated_at > *min_ts)
                            .unwrap_or(false)
                    };
                    if should_insert {
                        let item = FolderPreviewItem {
                            id: file.id.clone(),
                            name: file.name.clone(),
                            kind: file.kind,
                            thumb_blob_id: file.thumb_blob_id.clone(),
                        };
                        if cand.len() < 4 {
                            cand.push((file.updated_at, item));
                        } else if let Some((min_i, _)) =
                            cand.iter().enumerate().min_by(|(_, a), (_, b)| {
                                a.0.cmp(&b.0).then_with(|| b.1.id.cmp(&a.1.id))
                            })
                        {
                            cand[min_i] = (file.updated_at, item);
                        }
                    }
                }
                match parent_of.get(cur_fid).copied().flatten() {
                    Some(pid) if folder_ids_set.contains(pid) => cur_fid = pid,
                    _ => break,
                }
            }
        }

        for (fid, mut cand) in preview_candidates {
            cand.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));
            if let Some(sum) = folder_summaries.get_mut(fid) {
                sum.preview_files = cand.into_iter().map(|(_, item)| item).collect();
            }
        }

        Arc::new(Self {
            session_epoch,
            revision: index.revision,
            files_len: index.files.len(),
            folders_len: index.folders.len(),
            stats,
            all_folders,
            tag_catalog: crate::tags::catalog(index),
            children_by_parent,
            folder_summaries,
        })
    }

    fn visible_folders_and_summaries(
        &self,
        folder_id: Option<&str>,
        filter: &ListingFilter<'_>,
    ) -> (Vec<FolderEntry>, HashMap<String, FolderSummary>) {
        if filter.kind.is_some() {
            return (Vec::new(), HashMap::new());
        }
        let folders = if filter.active() {
            self.all_folders
                .iter()
                .filter(|folder| {
                    filter.matches(folder.parent_id.as_deref(), &folder.name, &folder.tags)
                })
                .cloned()
                .collect()
        } else {
            self.children_by_parent
                .get(&folder_id.map(str::to_owned))
                .cloned()
                .unwrap_or_default()
        };
        let mut summaries = HashMap::with_capacity(folders.len());
        for f in &folders {
            if let Some(sum) = self.folder_summaries.get(&f.id) {
                summaries.insert(f.id.clone(), sum.clone());
            }
        }
        (folders, summaries)
    }
}

pub fn compute_stats(index: &VaultIndex) -> VaultStats {
    let trashed_folder_ids: HashSet<&str> = index
        .folders
        .iter()
        .filter(|f| f.deleted_at.is_some())
        .map(|f| f.id.as_str())
        .collect();

    let top_trashed_folders = index
        .folders
        .iter()
        .filter(|f| {
            f.deleted_at.is_some()
                && f.parent_id
                    .as_deref()
                    .map(|pid| !trashed_folder_ids.contains(pid))
                    .unwrap_or(true)
        })
        .count();

    let top_trashed_files = index
        .files
        .iter()
        .filter(|f| {
            f.deleted_at.is_some()
                && f.folder_id
                    .as_deref()
                    .map(|fid| !trashed_folder_ids.contains(fid))
                    .unwrap_or(true)
        })
        .count();

    let mut stats = VaultStats {
        total_files: 0,
        total_folders: index
            .folders
            .iter()
            .filter(|f| f.deleted_at.is_none())
            .count(),
        total_plaintext_bytes: 0,
        text_count: 0,
        audio_count: 0,
        video_count: 0,
        image_count: 0,
        other_count: 0,
        trash_items_count: top_trashed_folders + top_trashed_files,
        trash_files_count: 0,
        trash_bytes: 0,
    };
    for f in &index.files {
        if f.deleted_at.is_some() {
            stats.trash_files_count += 1;
            stats.trash_bytes += f.size;
            continue;
        }
        stats.total_files += 1;
        stats.total_plaintext_bytes += f.size;
        match f.kind {
            FileKind::Text => stats.text_count += 1,
            FileKind::Audio => stats.audio_count += 1,
            FileKind::Video => stats.video_count += 1,
            FileKind::Image => stats.image_count += 1,
            FileKind::Pdf | FileKind::Other => stats.other_count += 1,
        }
    }
    stats
}

#[inline]
pub fn kind_rank(kind: FileKind) -> u8 {
    match kind {
        FileKind::Video => 1,
        FileKind::Audio => 2,
        FileKind::Image => 3,
        FileKind::Text => 4,
        FileKind::Pdf => 5,
        FileKind::Other => 6,
    }
}

/// Zero-allocation deterministic natural string comparison:
/// - Digit runs compare numerically (`Item-2.txt < Item-10.txt`, `第2章 < 第10章`).
/// - ASCII non-digit bytes use branch-fast `to_ascii_lowercase()`; non-ASCII chars use Unicode lowercase.
/// - Exact raw-string tie-break ensures a strict total order (`"alpha"` vs `"ALPHA"`, `"01"` vs `"1"`).
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let mut i = 0usize;
    let mut j = 0usize;

    while i < ab.len() && j < bb.len() {
        let ac = ab[i];
        let bc = bb[j];

        if ac.is_ascii_digit() && bc.is_ascii_digit() {
            let a_start = i;
            while i < ab.len() && ab[i].is_ascii_digit() {
                i += 1;
            }
            let b_start = j;
            while j < bb.len() && bb[j].is_ascii_digit() {
                j += 1;
            }

            let a_run = &ab[a_start..i];
            let b_run = &bb[b_start..j];
            let a_nz = a_run
                .iter()
                .position(|&c| c != b'0')
                .map(|p| &a_run[p..])
                .unwrap_or(&[]);
            let b_nz = b_run
                .iter()
                .position(|&c| c != b'0')
                .map(|p| &b_run[p..])
                .unwrap_or(&[]);

            let ord = a_nz
                .len()
                .cmp(&b_nz.len())
                .then_with(|| a_nz.cmp(b_nz))
                .then_with(|| a_run.len().cmp(&b_run.len()));
            if ord != Ordering::Equal {
                return ord;
            }
            continue;
        }

        if ac < 0x80 && bc < 0x80 {
            let ord = ac.to_ascii_lowercase().cmp(&bc.to_ascii_lowercase());
            if ord != Ordering::Equal {
                return ord;
            }
            i += 1;
            j += 1;
        } else {
            let a_ch = a[i..].chars().next().unwrap();
            let b_ch = b[j..].chars().next().unwrap();
            i += a_ch.len_utf8();
            j += b_ch.len_utf8();
            let ord = a_ch.to_lowercase().cmp(b_ch.to_lowercase());
            if ord != Ordering::Equal {
                return ord;
            }
        }
    }

    (ab.len() - i).cmp(&(bb.len() - j)).then_with(|| a.cmp(b))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CursorPayload {
    #[serde(default)]
    before: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preview_kind: Option<FileKind>,
    scope: String,
    rev: u64,
    sf: ListSortField,
    sd: ListSortDir,
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ts_secs: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ts_nanos: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<FileKind>,
}

fn encode_cursor(
    before: bool,
    preview_kind: Option<FileKind>,
    scope: &str,
    revision: u64,
    field: ListSortField,
    dir: ListSortDir,
    last: &FileEntry,
) -> String {
    let (ts_secs, ts_nanos) = match field {
        ListSortField::UpdatedAt => (
            Some(last.updated_at.timestamp()),
            Some(last.updated_at.timestamp_subsec_nanos()),
        ),
        ListSortField::CreatedAt => (
            Some(last.created_at.timestamp()),
            Some(last.created_at.timestamp_subsec_nanos()),
        ),
        _ => (None, None),
    };
    let payload = CursorPayload {
        before,
        preview_kind,
        scope: scope.to_owned(),
        rev: revision,
        sf: field,
        sd: dir,
        id: last.id.clone(),
        name: last.name.clone(),
        ts_secs,
        ts_nanos,
        size: matches!(field, ListSortField::Size).then_some(last.size),
        kind: matches!(field, ListSortField::Kind).then_some(last.kind),
    };
    let json = serde_json::to_vec(&payload).unwrap_or_default();
    URL_SAFE_NO_PAD.encode(json)
}

fn decode_cursor(raw: &str) -> Option<CursorPayload> {
    let bytes = URL_SAFE_NO_PAD.decode(raw.trim()).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Strictly total ordering across all active files for pagination & keyset cursors:
/// 1) Primary sort key (`field`),
/// 2) Natural name tie-breaker,
/// 3) Applied with `dir` (`Asc` or `Desc`),
/// 4) Final strict tie-breaker by `id` ascending (guarantees zero duplicates/gaps across pages).
pub fn compare_file_entry(
    a: &FileEntry,
    b: &FileEntry,
    field: ListSortField,
    dir: ListSortDir,
) -> Ordering {
    let primary = match field {
        ListSortField::UpdatedAt => a.updated_at.cmp(&b.updated_at),
        ListSortField::CreatedAt => a.created_at.cmp(&b.created_at),
        ListSortField::Name => natural_cmp(&a.name, &b.name),
        ListSortField::Size => a.size.cmp(&b.size),
        ListSortField::Kind => kind_rank(a.kind).cmp(&kind_rank(b.kind)),
    };
    let base = primary.then_with(|| natural_cmp(&a.name, &b.name));
    let directed = match dir {
        ListSortDir::Asc => base,
        ListSortDir::Desc => base.reverse(),
    };
    directed.then_with(|| a.id.cmp(&b.id))
}

fn compare_file_vs_cursor(entry: &FileEntry, cursor: &CursorPayload) -> Ordering {
    let primary = match cursor.sf {
        ListSortField::UpdatedAt => {
            let a_ts = (
                entry.updated_at.timestamp(),
                entry.updated_at.timestamp_subsec_nanos(),
            );
            let b_ts = (cursor.ts_secs.unwrap_or(0), cursor.ts_nanos.unwrap_or(0));
            a_ts.cmp(&b_ts)
        }
        ListSortField::CreatedAt => {
            let a_ts = (
                entry.created_at.timestamp(),
                entry.created_at.timestamp_subsec_nanos(),
            );
            let b_ts = (cursor.ts_secs.unwrap_or(0), cursor.ts_nanos.unwrap_or(0));
            a_ts.cmp(&b_ts)
        }
        ListSortField::Name => natural_cmp(&entry.name, &cursor.name),
        ListSortField::Size => entry.size.cmp(&cursor.size.unwrap_or(0)),
        ListSortField::Kind => {
            kind_rank(entry.kind).cmp(&kind_rank(cursor.kind.unwrap_or(FileKind::Other)))
        }
    };
    let base = primary.then_with(|| natural_cmp(&entry.name, &cursor.name));
    let directed = match cursor.sd {
        ListSortDir::Asc => base,
        ListSortDir::Desc => base.reverse(),
    };
    directed.then_with(|| entry.id.cmp(&cursor.id))
}

enum Location<'a> {
    All,
    Direct(Option<&'a str>),
    Descendants(HashSet<&'a str>),
}

/// Construct the allowed parent set once per query, including a cycle guard for
/// older indexes. All listing paths use this same predicate before pagination.
struct ListingFilter<'a> {
    location: Location<'a>,
    kind: Option<FileKind>,
    text: String,
    labels: Vec<String>,
    mode: TagMatch,
}

impl<'a> ListingFilter<'a> {
    fn new(
        meta: &'a RevisionMetaSnapshot,
        folder: Option<&'a str>,
        kind: Option<FileKind>,
        search: Option<&str>,
        options: &SearchFilters,
    ) -> Self {
        let text = search.unwrap_or_default().trim().to_lowercase();
        let mut labels: Vec<_> = options.tags.iter().map(|t| crate::tags::key(t)).collect();
        labels.sort_unstable();
        labels.dedup();
        let scope = if text.is_empty() && labels.is_empty() {
            if kind.is_some() {
                SearchScope::All
            } else {
                SearchScope::Current
            }
        } else {
            options.scope
        };
        let location = match (scope, folder) {
            (SearchScope::Current, _) => Location::Direct(folder),
            (SearchScope::Subtree, Some(root)) => {
                let mut parents = HashSet::new();
                let mut pending = vec![root];
                while let Some(id) = pending.pop() {
                    if parents.insert(id) {
                        if let Some(children) = meta.children_by_parent.get(&Some(id.to_owned())) {
                            pending.extend(children.iter().map(|f| f.id.as_str()));
                        }
                    }
                }
                Location::Descendants(parents)
            }
            _ => Location::All,
        };
        Self {
            location,
            kind,
            text,
            labels,
            mode: options.tag_match,
        }
    }

    fn active(&self) -> bool {
        !self.text.is_empty() || !self.labels.is_empty()
    }

    fn matches(&self, parent: Option<&str>, name: &str, tags: &[String]) -> bool {
        match &self.location {
            Location::Direct(folder) if *folder != parent => return false,
            Location::Descendants(ids) if !parent.is_some_and(|id| ids.contains(id)) => {
                return false
            }
            _ => {}
        }
        if !self.labels.is_empty() {
            if tags.is_empty() {
                return false;
            }
            let contains = |tag: &String| tags.iter().any(|t| crate::tags::key(t) == *tag);
            let ok = match self.mode {
                TagMatch::Any => tags
                    .iter()
                    .any(|t| self.labels.binary_search(&crate::tags::key(t)).is_ok()),
                TagMatch::All => {
                    tags.len() >= self.labels.len() && self.labels.iter().all(contains)
                }
            };
            if !ok {
                return false;
            }
        }
        self.text.is_empty()
            || name.to_lowercase().contains(&self.text)
            || tags.iter().any(|t| t.to_lowercase().contains(&self.text))
    }

    fn file(&self, f: &FileEntry) -> bool {
        f.deleted_at.is_none()
            && self.kind.is_none_or(|kind| kind == f.kind)
            && self.matches(f.folder_id.as_deref(), &f.name, &f.tags)
    }
}

pub fn query_legacy_listing(
    index: &VaultIndex,
    meta: &RevisionMetaSnapshot,
    folder_id: Option<&str>,
    kind_filter: Option<FileKind>,
    search: Option<&str>,
) -> ListingResponse {
    query_filtered_listing(
        index,
        meta,
        folder_id,
        kind_filter,
        search,
        &SearchFilters::default(),
    )
}

pub(crate) fn query_filtered_listing(
    index: &VaultIndex,
    meta: &RevisionMetaSnapshot,
    folder_id: Option<&str>,
    kind_filter: Option<FileKind>,
    search: Option<&str>,
    filters: &SearchFilters,
) -> ListingResponse {
    let filter = ListingFilter::new(meta, folder_id, kind_filter, search, filters);
    let (folders, folder_summaries) = meta.visible_folders_and_summaries(folder_id, &filter);

    let mut files: Vec<FileEntry> = index
        .files
        .iter()
        .filter(|f| filter.file(f))
        .cloned()
        .collect();

    files.sort_by_key(|f| std::cmp::Reverse(f.updated_at));

    ListingResponse {
        folders,
        files,
        all_folders: meta.all_folders.clone(),
        tag_catalog: meta.tag_catalog.clone(),
        folder_summaries,
        stats: meta.stats.clone(),
    }
}

/// High-performance paginated listing (PERF-2):
/// - Uses zero-clone `&FileEntry` filtering and O(N + k log k) partial selection (`select_nth_unstable_by`)
///   so page 1 of 50,000 files only clones and serializes `limit` lightweight DTOs (default 200).
/// - A changed query or a membership/order change restarts the listing with fresh metadata.
pub fn query_paged_listing(
    index: &VaultIndex,
    meta: &RevisionMetaSnapshot,
    query: &PagedListingQuery,
) -> PagedListingResponse {
    query_paged_listing_since(index, meta, query, index.revision)
}

pub(crate) fn query_paged_listing_since(
    index: &VaultIndex,
    meta: &RevisionMetaSnapshot,
    query: &PagedListingQuery,
    min_cursor_revision: u64,
) -> PagedListingResponse {
    let filter = ListingFilter::new(
        meta,
        query.folder_id.as_deref(),
        query.kind,
        query.search.as_deref(),
        &query.filters,
    );

    let limit = query
        .limit
        .unwrap_or(DEFAULT_PAGE_LIMIT)
        .min(MAX_PAGE_LIMIT);

    // Bind a cursor to its normalized filters without copying the whole search into the URL.
    let filters = serde_json::to_vec(&(
        &query.folder_id,
        query.kind,
        &filter.text,
        query.filters.scope,
        &filter.labels,
        filter.mode,
    ))
    .expect("string and enum filters serialize to JSON");
    let scope = URL_SAFE_NO_PAD.encode(Sha256::digest(filters));
    let active_cursor = query.cursor.as_deref().and_then(decode_cursor).filter(|c| {
        (min_cursor_revision..=index.revision).contains(&c.rev)
            && c.sf == query.sort_field
            && c.sd == query.sort_dir
            && c.scope == scope
            && (c.preview_kind.is_none() || c.preview_kind == query.preview_kind)
    });
    let revision_changed = query.cursor.is_some() && active_cursor.is_none();
    let page_start = query.page_start.filter(|_| query.cursor.is_none());
    let locate = query
        .locate_file_id
        .as_deref()
        .filter(|_| query.cursor.is_none() && limit > 0);
    let include_meta = page_start.is_some()
        || locate.is_some()
        || revision_changed
        || query.include_meta.unwrap_or(active_cursor.is_none());

    let tag_catalog = (include_meta && query.include_tags).then(|| meta.tag_catalog.clone());
    let (folders, folder_summaries, all_folders, stats) = if include_meta {
        let (vis_folders, vis_summaries) =
            meta.visible_folders_and_summaries(query.folder_id.as_deref(), &filter);
        (
            Some(vis_folders),
            Some(vis_summaries),
            Some(meta.all_folders.clone()),
            Some(meta.stats.clone()),
        )
    } else {
        (None, None, None, None)
    };

    let matches =
        |file: &FileEntry| query.preview_kind.is_none_or(|k| file.kind == k) && filter.file(file);

    // The client already sorts the folder metadata. Count its occupied rows here
    // so a mixed page never fetches a whole prefix of files to skip over them.
    let folder_count = folders.as_ref().map_or(0, Vec::len);
    // Find the rank under exactly the same filter and total order as pagination.
    // No extra page requests or full-list sort, even when names or sizes tie.
    let located_index = locate
        .and_then(|id| index.files.iter().find(|f| f.id == id && matches(f)))
        .map(|target| {
            folder_count
                + index
                    .files
                    .iter()
                    .filter(|f| {
                        matches(f)
                            && compare_file_entry(f, target, query.sort_field, query.sort_dir)
                                == Ordering::Less
                    })
                    .count()
        });
    let (skip, limit) = if let Some(start) = page_start {
        let start = located_index.map_or(start, |i| i / limit * limit);
        (
            start.saturating_sub(folder_count),
            limit.saturating_sub(folder_count.saturating_sub(start)),
        )
    } else {
        let rank = located_index.map_or(0, |i| i - folder_count);
        let skip = if rank < limit { 0 } else { rank - limit / 2 };
        (skip, limit)
    };

    // Fast path for metadata-only queries (limit == 0, e.g. Recycle Bin sidebar refresh)
    if limit == 0 {
        let total_files = index.files.iter().filter(|f| matches(f)).count();
        return PagedListingResponse {
            tag_catalog,
            located_index,
            revision: index.revision,
            files: Vec::new(),
            total_files,
            has_more: total_files > 0,
            next_cursor: None,
            previous_cursor: None,
            revision_changed,
            folders,
            all_folders,
            folder_summaries,
            stats,
        };
    }

    let before = active_cursor.as_ref().is_some_and(|c| c.before);
    let direction = if before {
        Ordering::Less
    } else {
        Ordering::Greater
    };
    // Collect matching references without cloning FileEntry payloads
    let mut total_files = 0usize;
    let mut candidates: Vec<&FileEntry> = Vec::new();
    for f in &index.files {
        if !matches(f) {
            continue;
        }
        total_files += 1;
        if let Some(ref cur) = active_cursor {
            if compare_file_vs_cursor(f, cur) != direction {
                continue;
            }
        }
        candidates.push(f);
    }

    let sort_field = query.sort_field;
    let sort_dir = query.sort_dir;
    let cmp = |a: &&FileEntry, b: &&FileEntry| compare_file_entry(a, b, sort_field, sort_dir);

    // Partition once at the start of the requested page and once at its end.
    // No work proportional to the number of intermediate pages is required.
    // A reverse cursor selects the closest preceding files in normal display order.
    let skip = if before {
        candidates.len().saturating_sub(limit)
    } else {
        skip.min(candidates.len())
    };
    if skip > 0 && skip < candidates.len() {
        candidates.select_nth_unstable_by(skip, cmp);
    }
    let candidates = &mut candidates[skip..];
    let has_more = if before {
        skip > 0
    } else {
        candidates.len() > limit
    };
    let page_slice: &[&FileEntry] = if candidates.len() > limit {
        // O(N) quickselect partition to place the smallest `limit` elements at index 0..limit,
        // then sort ONLY those `limit` elements in O(k log k)!
        let (left, _, _) = candidates.select_nth_unstable_by(limit, cmp);
        left.sort_by(cmp);
        left
    } else {
        candidates.sort_by(cmp);
        &candidates[..]
    };

    let previous_cursor = if skip > 0 {
        page_slice.first().map(|first| {
            encode_cursor(
                true,
                query.preview_kind,
                &scope,
                index.revision,
                sort_field,
                sort_dir,
                first,
            )
        })
    } else {
        None
    };
    let next_cursor = if has_more && !before {
        page_slice.last().map(|last| {
            encode_cursor(
                false,
                query.preview_kind,
                &scope,
                index.revision,
                sort_field,
                sort_dir,
                last,
            )
        })
    } else {
        None
    };

    let files: Vec<ListingFileItem> = page_slice
        .iter()
        .map(|&f| {
            let mut item = ListingFileItem::from(f);
            if query.include_tags {
                item.tags.clone_from(&f.tags);
            }
            item
        })
        .collect();

    PagedListingResponse {
        tag_catalog,
        located_index,
        revision: index.revision,
        files,
        total_files,
        has_more,
        next_cursor,
        previous_cursor,
        revision_changed,
        folders,
        all_folders,
        folder_summaries,
        stats,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    fn make_file(id: &str, name: &str, size: u64, ts: DateTime<Utc>, kind: FileKind) -> FileEntry {
        FileEntry {
            id: id.to_string(),
            folder_id: None,
            blob_id: format!("blob-{id}"),
            thumb_blob_id: None,
            name: name.to_string(),
            mime_type: "text/plain".to_string(),
            kind,
            size,
            created_at: ts,
            updated_at: ts,
            tags: Vec::new(),
            deleted_at: None,
            delete_batch_id: None,
        }
    }

    #[test]
    fn natural_cmp_handles_numbers_and_chinese_deterministically() {
        assert_eq!(natural_cmp("Item-2.txt", "Item-10.txt"), Ordering::Less);
        assert_eq!(natural_cmp("第2章.md", "第10章.md"), Ordering::Less);
        assert_eq!(natural_cmp("alpha", "ALPHA"), Ordering::Greater); // lowercase 'a' > 'A' tie-break
        assert_eq!(natural_cmp("file01", "file1"), Ordering::Greater);
    }

    #[test]
    fn keyset_pagination_produces_exact_global_order_with_zero_gaps_or_dups_on_identical_timestamps(
    ) {
        let same_ts = Utc::now();
        let mut files = Vec::new();
        for i in 0..55 {
            // Mix identical names & identical timestamps to stress strict ID tie-breaking
            let name = if i % 5 == 0 {
                "重复名.txt".to_string()
            } else {
                format!("第{i}章.txt")
            };
            files.push(make_file(
                &format!("id-{:03}", 100 - i),
                &name,
                (i as u64 % 7) * 100,
                same_ts,
                if i % 3 == 0 {
                    FileKind::Video
                } else {
                    FileKind::Text
                },
            ));
        }

        let index = VaultIndex {
            version: 1,
            revision: 7,
            folders: Vec::new(),
            files,
            pending_purge_blobs: Vec::new(),
        };
        let meta = RevisionMetaSnapshot::build(1, &index);

        for field in [
            ListSortField::UpdatedAt,
            ListSortField::Name,
            ListSortField::Size,
            ListSortField::Kind,
        ] {
            for dir in [ListSortDir::Asc, ListSortDir::Desc] {
                let mut expected: Vec<&FileEntry> = index.files.iter().collect();
                expected.sort_by(|a, b| compare_file_entry(a, b, field, dir));
                let expected_ids: Vec<String> = expected.iter().map(|f| f.id.clone()).collect();

                let mut collected_ids = Vec::new();
                let mut cursor: Option<String> = None;
                let mut page_num = 0usize;
                loop {
                    page_num += 1;
                    let page = query_paged_listing(
                        &index,
                        &meta,
                        &PagedListingQuery {
                            folder_id: None,
                            page_start: None,
                            locate_file_id: None,
                            preview_kind: None,
                            kind: None,
                            search: None,
                            sort_field: field,
                            sort_dir: dir,
                            limit: Some(12),
                            cursor: cursor.clone(),
                            include_meta: None,
                            ..Default::default()
                        },
                    );
                    assert_eq!(page.total_files, 55);
                    assert!(!page.revision_changed);
                    if page_num == 1 {
                        assert!(page.stats.is_some());
                    } else {
                        assert!(
                            page.stats.is_none(),
                            "subsequent pages omit repeated meta by default"
                        );
                    }
                    collected_ids.extend(page.files.iter().map(|f| f.id.clone()));
                    if !page.has_more {
                        assert!(page.next_cursor.is_none());
                        break;
                    }
                    cursor = page.next_cursor;
                    assert!(cursor.is_some());
                }

                assert_eq!(
                    collected_ids, expected_ids,
                    "pagination mismatch for {field:?}/{dir:?}"
                );
            }
        }
    }

    #[test]
    fn stale_revision_cursor_signals_revision_changed_and_restarts_cleanly() {
        let t0 = Utc::now() - Duration::seconds(10);
        let mut index = VaultIndex {
            version: 1,
            revision: 3,
            folders: Vec::new(),
            files: (0..10)
                .map(|i| {
                    make_file(
                        &format!("f-{i}"),
                        &format!("f-{i}.txt"),
                        10,
                        t0,
                        FileKind::Text,
                    )
                })
                .collect(),
            pending_purge_blobs: Vec::new(),
        };
        let meta1 = RevisionMetaSnapshot::build(1, &index);
        let p1 = query_paged_listing(
            &index,
            &meta1,
            &PagedListingQuery {
                limit: Some(4),
                ..Default::default()
            },
        );
        assert!(p1.has_more);
        let stale_cursor = p1.next_cursor.clone();

        // Simulate concurrent mutation bumping index revision
        index.revision = 4;
        let meta2 = RevisionMetaSnapshot::build(1, &index);
        let p2 = query_paged_listing(
            &index,
            &meta2,
            &PagedListingQuery {
                limit: Some(4),
                cursor: stale_cursor,
                ..Default::default()
            },
        );
        assert!(p2.revision_changed);
        assert_eq!(p2.revision, 4);
        assert_eq!(p2.files.len(), 4);
        assert!(p2.stats.is_some());
    }
}
