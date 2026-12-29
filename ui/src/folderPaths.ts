import { naturalCompare } from "./sorting";
import type { FileEntry, FolderEntry } from "./types";

export interface MoveItems {
  files: FileEntry[];
  folders: FolderEntry[];
}

/** The chooser and mouse drops must reject the same subtrees, even in search results. */
export function blockedMoveTargets(allFolders: readonly FolderEntry[], selected: readonly FolderEntry[]) {
  const blocked = new Set(selected.map(folder => folder.id));
  if (!blocked.size) return blocked;
  const children = new Map<string, string[]>();
  for (const folder of allFolders) {
    if (folder.deleted_at || !folder.parent_id) continue;
    const list = children.get(folder.parent_id) ?? [];
    list.push(folder.id);
    children.set(folder.parent_id, list);
  }
  for (const id of blocked) {
    for (const child of children.get(id) ?? []) blocked.add(child);
  }
  return blocked;
}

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

  type ResolvedPath = Pick<FolderMoveOption, "fullPath" | "parentPath" | "missingParent">;
  const cache = new Map<string, ResolvedPath>();

  // Descendants can appear before their parents. Walk each unresolved branch
  // iteratively, so even a deeply nested import never consumes the call stack.
  const resolveChain = (folder: FolderEntry): ResolvedPath => {
    const cached = cache.get(folder.id);
    if (cached) return cached;
    const chain: FolderEntry[] = [];
    const seen = new Set<string>();
    let id: string | null = folder.id;
    while (id && !cache.has(id) && !seen.has(id)) {
      const next = byId.get(id);
      if (!next) break;
      chain.push(next);
      seen.add(id);
      id = next.parent_id;
    }
    const ancestor = id ? cache.get(id) : undefined;
    const missingParent = ancestor?.missingParent ?? !!id;
    let path = ancestor?.fullPath ?? (missingParent ? `/${missingParentLabel}` : "");
    while (chain.length) {
      const child = chain.pop()!;
      const parentPath = path || "/";
      path += "/" + child.name;
      cache.set(child.id, { fullPath: path, parentPath, missingParent });
    }
    return cache.get(folder.id)!;
  };

  // Identically named parents can produce duplicate paths for non-sibling children.
  const pathCounts = new Map<string, number>();
  const prefixCounts = new Map<string, number>();
  for (const folder of allFolders) {
    const path = resolveChain(folder).fullPath;
    pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
    const key = path + "\0" + folder.id.slice(0, 6);
    prefixCounts.set(key, (prefixCounts.get(key) ?? 0) + 1);
  }

  const options: FolderMoveOption[] = allFolders.map((folder) => {
    const { fullPath, parentPath, missingParent } = resolveChain(folder);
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
      missingParent,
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
