import type { FileEntry, FileKind, FolderEntry, FolderSummary, TrashedFolderInfo } from "./types";

export type SortField = "updated_at" | "created_at" | "name" | "size" | "kind" | "deleted_at";
export type SortDirection = "asc" | "desc";

export const KIND_ORDER: Record<FileKind, number> = {
  video: 1,
  audio: 2,
  image: 3,
  text: 4,
  pdf: 5,
  other: 6,
};

function codePointOrder(a: string, b: string): number {
  for (let i = 0, j = 0; ; ) {
    const left = a.codePointAt(i);
    const right = b.codePointAt(j);
    if (left === undefined || right === undefined) return (a.length - i) - (b.length - j);
    if (left !== right) return left - right;
    i += left > 0xffff ? 2 : 1;
    j += right > 0xffff ? 2 : 1;
  }
}

function digitEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length && text[i] >= "0" && text[i] <= "9") i++;
  return i;
}

// Match vault-core/src/listing.rs natural_cmp, including arbitrary-length digit
// runs, leading zeros, case ties and Unicode scalar order.
export function naturalCompare(a: string, b: string): number {
  if (a === b) return 0;
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const endA = digitEnd(a, i);
    const endB = digitEnd(b, j);
    if (endA > i && endB > j) {
      const left = a.slice(i, endA).replace(/^0+/, "");
      const right = b.slice(j, endB).replace(/^0+/, "");
      const cmp = left.length - right.length || codePointOrder(left, right) ||
        (endA - i) - (endB - j);
      if (cmp) return cmp;
      i = endA;
      j = endB;
      continue;
    }
    const left = String.fromCodePoint(a.codePointAt(i)!);
    const right = String.fromCodePoint(b.codePointAt(j)!);
    const cmp = codePointOrder(left.toLowerCase(), right.toLowerCase());
    if (cmp) return cmp;
    i += left.length;
    j += right.length;
  }
  return (a.length - i) - (b.length - j) || codePointOrder(a, b);
}

export function sortFolders(
  folders: readonly FolderEntry[],
  folderSummaries: Record<string, FolderSummary> | undefined,
  effectiveSortField: SortField,
  sortDir: SortDirection
): FolderEntry[] {
  const list = [...folders];
  const dir = sortDir === "asc" ? 1 : -1;
  list.sort((a, b) => {
    if (effectiveSortField === "updated_at") {
      const cmp = a.updated_at.localeCompare(b.updated_at);
      if (cmp !== 0) return cmp * dir;
    } else if (effectiveSortField === "created_at") {
      const cmp = a.created_at.localeCompare(b.created_at);
      if (cmp !== 0) return cmp * dir;
    } else if (effectiveSortField === "size") {
      const sizeA = folderSummaries?.[a.id]?.total_bytes ?? 0;
      const sizeB = folderSummaries?.[b.id]?.total_bytes ?? 0;
      if (sizeA !== sizeB) return (sizeA - sizeB) * dir;
    }
    const nameCmp = naturalCompare(a.name, b.name) * (effectiveSortField === "name" ? dir : 1);
    if (nameCmp !== 0) return nameCmp;
    return a.id.localeCompare(b.id);
  });
  return list;
}

export function sortFiles(
  files: readonly FileEntry[],
  effectiveSortField: SortField,
  sortDir: SortDirection
): FileEntry[] {
  const list = [...files];
  const dir = sortDir === "asc" ? 1 : -1;
  list.sort((a, b) => {
    let cmp = 0;
    switch (effectiveSortField) {
      case "name":
        cmp = naturalCompare(a.name, b.name);
        break;
      case "size":
        cmp = a.size - b.size;
        break;
      case "created_at":
        cmp = a.created_at.localeCompare(b.created_at);
        break;
      case "kind":
        cmp = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
        if (cmp === 0) {
          cmp = naturalCompare(a.name, b.name);
        }
        break;
      case "updated_at":
      default:
        cmp = a.updated_at.localeCompare(b.updated_at);
        break;
    }
    if (cmp === 0) {
      cmp = naturalCompare(a.name, b.name);
    }
    if (cmp !== 0) return cmp * dir;
    return a.id.localeCompare(b.id);
  });
  return list;
}

export function sortTrashFolders(
  folders: readonly TrashedFolderInfo[],
  sortField: SortField,
  sortDir: SortDirection
): TrashedFolderInfo[] {
  const list = [...folders];
  const dir = sortDir === "asc" ? 1 : -1;
  list.sort((a, b) => {
    let cmp = 0;
    switch (sortField) {
      case "name":
        cmp = naturalCompare(a.folder.name, b.folder.name);
        break;
      case "size":
        cmp = a.nested_bytes - b.nested_bytes;
        break;
      case "created_at":
        cmp = a.folder.created_at.localeCompare(b.folder.created_at);
        break;
      case "updated_at":
        cmp = a.folder.updated_at.localeCompare(b.folder.updated_at);
        break;
      case "deleted_at":
      default:
        cmp = (a.folder.deleted_at ?? "").localeCompare(b.folder.deleted_at ?? "");
        break;
    }
    if (cmp === 0) cmp = naturalCompare(a.folder.name, b.folder.name);
    if (cmp !== 0) return cmp * dir;
    return a.folder.id.localeCompare(b.folder.id);
  });
  return list;
}

export function sortTrashFiles(
  files: readonly FileEntry[],
  sortField: SortField,
  sortDir: SortDirection
): FileEntry[] {
  const list = [...files];
  const dir = sortDir === "asc" ? 1 : -1;
  list.sort((a, b) => {
    let cmp = 0;
    switch (sortField) {
      case "name":
        cmp = naturalCompare(a.name, b.name);
        break;
      case "size":
        cmp = a.size - b.size;
        break;
      case "kind":
        cmp = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
        break;
      case "created_at":
        cmp = a.created_at.localeCompare(b.created_at);
        break;
      case "updated_at":
        cmp = a.updated_at.localeCompare(b.updated_at);
        break;
      case "deleted_at":
      default:
        cmp = (a.deleted_at ?? "").localeCompare(b.deleted_at ?? "");
        break;
    }
    if (cmp === 0) cmp = naturalCompare(a.name, b.name);
    if (cmp !== 0) return cmp * dir;
    return a.id.localeCompare(b.id);
  });
  return list;
}
