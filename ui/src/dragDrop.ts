import type { ImportSkip } from "./types";

export interface DroppedUploadFile {
  file: File;
  relativePath: string | null;
}

export interface DroppedGroup {
  files: DroppedUploadFile[];
  emptyDirs: string[];
}

export interface ExtractedDropResult {
  groups: DroppedGroup[];
  folderCount: number;
  skippedItems: ImportSkip[];
}

interface WebkitEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
}

interface WebkitFileEntry extends WebkitEntry {
  isFile: true;
  isDirectory: false;
  file(success: (file: File) => void, error?: (err: DOMException) => void): void;
}

interface WebkitDirectoryReader {
  readEntries(
    success: (entries: WebkitEntry[]) => void,
    error?: (err: DOMException) => void
  ): void;
}

interface WebkitDirectoryEntry extends WebkitEntry {
  isFile: false;
  isDirectory: true;
  createReader(): WebkitDirectoryReader;
}

type DataTransferItemWithEntry = DataTransferItem & {
  webkitGetAsEntry?: () => WebkitEntry | null;
};

export function hasDraggedFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  if (dt.types && Array.from(dt.types).includes("Files")) {
    return true;
  }
  if (dt.items && dt.items.length > 0) {
    return Array.from(dt.items).some((item) => item.kind === "file");
  }
  return Boolean(dt.files && dt.files.length > 0);
}

function readFileEntry(entry: WebkitFileEntry): Promise<File | null> {
  return new Promise((resolve) => {
    entry.file(
      (f) => resolve(f),
      () => resolve(null)
    );
  });
}

async function readAllDirectoryEntries(dir: WebkitDirectoryEntry, path: string, skipped: ImportSkip[]): Promise<WebkitEntry[]> {
  const reader = dir.createReader();
  const all: WebkitEntry[] = [];
  // Chromium / Edge return at most 100 entries per readEntries() call; loop until empty.
  while (true) {
    const batch = await new Promise<WebkitEntry[]>((resolve) => {
      reader.readEntries(
        (entries) => resolve(entries),
        () => {
          skipped.push({ path, is_folder: true, reason: "incomplete_folder" });
          resolve([]);
        }
      );
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function walkEntry(
  entry: WebkitEntry,
  parentPrefix: string,
  files: DroppedUploadFile[],
  emptyDirs: string[],
  skipped: ImportSkip[]
): Promise<boolean> {
  if (entry.isFile) {
    const f = await readFileEntry(entry as WebkitFileEntry);
    if (!f) {
      skipped.push({
        path: parentPrefix ? `${parentPrefix}/${entry.name}` : entry.name,
        is_folder: false, reason: "unreadable",
      });
      return false;
    }
    files.push({
      file: f,
      relativePath: parentPrefix ? `${parentPrefix}/${f.name}` : null,
    });
    return true;
  }

  if (entry.isDirectory) {
    const dirPath = parentPrefix ? `${parentPrefix}/${entry.name}` : entry.name;
    const children = await readAllDirectoryEntries(entry as WebkitDirectoryEntry, dirPath, skipped);
    let hasMaterializedChild = false;
    for (const child of children) {
      const childAdded = await walkEntry(child, dirPath, files, emptyDirs, skipped);
      if (childAdded) hasMaterializedChild = true;
    }
    if (!hasMaterializedChild) {
      emptyDirs.push(dirPath);
    }
    return true;
  }

  return false;
}

/**
 * Extracts all dropped files and nested directories from a browser DataTransfer.
 * Synchronously snapshots DataTransferItem entries before the first await so browsers
 * cannot clear DataTransferItemList mid-traversal.
 */
export async function extractDroppedEntries(
  dt: DataTransfer | null | undefined
): Promise<ExtractedDropResult> {
  if (!dt) {
    return { groups: [], folderCount: 0, skippedItems: [] };
  }

  const skippedItems: ImportSkip[] = [];
  const entries: WebkitEntry[] = [];
  const itemFallbackFiles: File[] = [];

  if (dt.items && dt.items.length > 0) {
    for (const rawItem of Array.from(dt.items)) {
      const item = rawItem as DataTransferItemWithEntry;
      if (item.kind && item.kind !== "file") continue;
      const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      if (entry) {
        entries.push(entry);
      } else {
        const f = typeof item.getAsFile === "function" ? item.getAsFile() : null;
        if (f) itemFallbackFiles.push(f);
      }
    }
  }

  const fallbackFiles = dt.files ? Array.from(dt.files) : [];

  if (entries.length > 0) {
    const groups: DroppedGroup[] = [{ files: [], emptyDirs: [] }];
    let folderCount = 0;
    // Keep original names through filtering. Directory prefixes can be shared
    // within a group, but two dropped roots with the same name need separate
    // groups. The vault allocates destination suffixes after filtering.
    const seen = new Map<string, number>();
    for (const entry of entries) {
      let index = 0;
      if (entry.isDirectory) {
        folderCount++;
        const key = entry.name.trim().toLowerCase();
        index = seen.get(key) ?? 0;
        seen.set(key, index + 1);
      }
      const group = groups[index] ??= { files: [], emptyDirs: [] };
      await walkEntry(entry, "", group.files, group.emptyDirs, skippedItems);
    }
    for (const f of itemFallbackFiles) {
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
      groups[0].files.push({
        file: f,
        relativePath: rel && rel.includes("/") ? rel : null,
      });
    }
    return { groups, folderCount, skippedItems };
  }

  const list = itemFallbackFiles.length > 0 ? itemFallbackFiles : fallbackFiles;
  const files: DroppedUploadFile[] = list.map((f) => {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
    return {
      file: f,
      relativePath: rel && rel.includes("/") ? rel : null,
    };
  });
  const topFolders = new Set<string>();
  for (const item of files) {
    if (item.relativePath && item.relativePath.includes("/")) {
      topFolders.add(item.relativePath.split("/")[0]);
    }
  }
  return {
    groups: [{ files, emptyDirs: [] }],
    folderCount: topFolders.size,
    skippedItems,
  };
}
