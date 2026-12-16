import { naturalCompare } from "./sorting";
import type { FileEntry, FolderEntry } from "./types";

export interface FolderMoveOption {
  folder: FolderEntry;
  /** Leaf folder name */
  name: string;
  /** Full slash-prefixed path, e.g. "/家庭/照片" or "/未知上级/孤儿目录" */
  fullPath: string;
  /** Parent directory path, e.g. "/" for root children, "/家庭" for nested */
  parentPath: string;
  /** Short ID disambiguator (e.g. "#bbbb22") for duplicate display paths */
  shortId: string | null;
  /** True when folder.parent_id references a folder absent from allFolders or forms a cycle */
  missingParent: boolean;
  /** Precomputed lowercase search haystack */
  searchText: string;
}

/**
 * Deduplicates files by `id` while preserving their original order.
 */
export function dedupeFilesById(files: readonly FileEntry[]): FileEntry[] {
  const seen = new Set<string>();
  const unique: FileEntry[] = [];
  for (const file of files) {
    if (!seen.has(file.id)) {
      seen.add(file.id);
      unique.push(file);
    }
  }
  return unique;
}

/**
 * Builds disambiguated move-target folder options from a flat `all_folders` list in O(N) map construction
 * with memoized ancestor-path resolution, cycle/missing-parent safety, and duplicate-path ID suffixes.
 */
export function buildFolderMoveOptions(
  allFolders: readonly FolderEntry[],
  missingParentLabel: string
): FolderMoveOption[] {
  const byId = new Map<string, FolderEntry>();

  for (const folder of allFolders) {
    byId.set(folder.id, folder);
  }

  interface ResolvedPath {
    segments: string[];
    missingParent: boolean;
  }

  const cache = new Map<string, ResolvedPath>();

  const resolveChain = (folderId: string, visiting: Set<string>): ResolvedPath => {
    const cached = cache.get(folderId);
    if (cached) return cached;

    const folder = byId.get(folderId);
    if (!folder) {
      return { segments: [missingParentLabel], missingParent: true };
    }

    if (!folder.parent_id) {
      const res: ResolvedPath = { segments: [folder.name], missingParent: false };
      cache.set(folderId, res);
      return res;
    }

    if (visiting.has(folder.parent_id)) {
      // Defensive cycle guard
      const res: ResolvedPath = {
        segments: [missingParentLabel, folder.name],
        missingParent: true,
      };
      cache.set(folderId, res);
      return res;
    }

    const parent = byId.get(folder.parent_id);
    if (!parent) {
      const res: ResolvedPath = {
        segments: [missingParentLabel, folder.name],
        missingParent: true,
      };
      cache.set(folderId, res);
      return res;
    }

    visiting.add(folderId);
    const parentResolved = resolveChain(parent.id, visiting);
    visiting.delete(folderId);

    const res: ResolvedPath = {
      segments: [...parentResolved.segments, folder.name],
      missingParent: parentResolved.missingParent,
    };
    cache.set(folderId, res);
    return res;
  };

  // Identically named parents can produce duplicate paths for non-sibling children.
  const pathCounts = new Map<string, number>();
  const prefixCounts = new Map<string, number>();
  for (const folder of allFolders) {
    const path = "/" + resolveChain(folder.id, new Set<string>()).segments.join("/");
    pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
    const key = path + "\0" + folder.id.slice(0, 6);
    prefixCounts.set(key, (prefixCounts.get(key) ?? 0) + 1);
  }

  const options: FolderMoveOption[] = allFolders.map((folder) => {
    const resolved = resolveChain(folder.id, new Set<string>());
    const fullPath = `/${resolved.segments.join("/")}`;
    const parentSegments = resolved.segments.slice(0, -1);
    const parentPath = parentSegments.length > 0 ? `/${parentSegments.join("/")}` : "/";
    const prefix = folder.id.slice(0, 6);
    const prefixKey = fullPath + "\0" + prefix;
    const suffix = (prefixCounts.get(prefixKey) ?? 0) > 1 ? folder.id : prefix;
    const shortId = (pathCounts.get(fullPath) ?? 0) > 1 ? "#" + suffix : null;

    return {
      folder,
      name: folder.name,
      fullPath,
      parentPath,
      shortId,
      missingParent: resolved.missingParent,
      searchText: `${folder.name} ${fullPath} ${shortId ?? ""}`.toLowerCase(),
    };
  });

  options.sort((a, b) => {
    const cmp = naturalCompare(a.fullPath, b.fullPath);
    if (cmp !== 0) return cmp;
    return a.folder.id.localeCompare(b.folder.id);
  });

  return options;
}

export function filterFolderMoveOptions(
  options: readonly FolderMoveOption[],
  query: string
): FolderMoveOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return options as FolderMoveOption[];
  const tokens = q.split(/\s+/).filter(Boolean);
  return options.filter((opt) => tokens.every((tok) => opt.searchText.includes(tok)));
}
