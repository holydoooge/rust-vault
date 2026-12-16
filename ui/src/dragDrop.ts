export interface DroppedUploadFile {
  file: File;
  relativePath: string | null;
}

export interface ExtractedDropResult {
  files: DroppedUploadFile[];
  emptyDirs: string[];
  folderCount: number;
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

const OS_JUNK_FILES = new Set(["thumbs.db", "desktop.ini", ".ds_store"]);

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

async function readAllDirectoryEntries(dir: WebkitDirectoryEntry): Promise<WebkitEntry[]> {
  const reader = dir.createReader();
  const all: WebkitEntry[] = [];
  // Chromium / Edge return at most 100 entries per readEntries() call; loop until empty.
  while (true) {
    const batch = await new Promise<WebkitEntry[]>((resolve) => {
      reader.readEntries(
        (entries) => resolve(entries),
        () => resolve([])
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
  rootName = entry.name
): Promise<boolean> {
  if (entry.isFile) {
    if (parentPrefix && OS_JUNK_FILES.has(entry.name.toLowerCase())) {
      return false;
    }
    const f = await readFileEntry(entry as WebkitFileEntry);
    if (!f) return false;
    files.push({
      file: f,
      relativePath: parentPrefix ? `${parentPrefix}/${f.name}` : null,
    });
    return true;
  }

  if (entry.isDirectory) {
    const dirPath = parentPrefix ? `${parentPrefix}/${entry.name}` : rootName;
    const children = await readAllDirectoryEntries(entry as WebkitDirectoryEntry);
    let hasMaterializedChild = false;
    for (const child of children) {
      const childAdded = await walkEntry(child, dirPath, files, emptyDirs);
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
    return { files: [], emptyDirs: [], folderCount: 0 };
  }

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
    const files: DroppedUploadFile[] = [];
    const emptyDirs: string[] = [];
    let folderCount = 0;

    // Dropping results from different source locations can yield identical root
    // paths. The multipart API groups parts by relative path within a request.
    // Give each distinct tree its own prefix, including its empty directories.
    const reserved = new Set(entries.map((e) => e.name.trim().toLowerCase()));
    const nextNumber = new Map<string, number>();
    for (const entry of entries) {
      let rootName = entry.name.trim();
      if (entry.isDirectory) {
        folderCount += 1;
        const key = rootName.toLowerCase();
        const next = nextNumber.get(key);
        if (next === undefined) {
          nextNumber.set(key, 1);
        } else {
          const match = /^(.+) \(([1-9]\d{0,9})\)$/.exec(rootName);
          const stem = Array.from(match?.[1] ?? rootName);
          let n = Math.max(next, match ? Number(match[2]) + 1 : 1);
          do {
            const suffix = ` (${n++})`;
            rootName = stem.slice(0, 255 - suffix.length).join("") + suffix;
          } while (reserved.has(rootName.toLowerCase()));
          reserved.add(rootName.toLowerCase());
          nextNumber.set(key, n);
        }
      }
      await walkEntry(entry, "", files, emptyDirs, rootName);
    }
    for (const f of itemFallbackFiles) {
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
      files.push({
        file: f,
        relativePath: rel && rel.includes("/") ? rel : null,
      });
    }
    return { files, emptyDirs, folderCount };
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
    files,
    emptyDirs: [],
    folderCount: topFolders.size,
  };
}
