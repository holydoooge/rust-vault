import type { ImportSkip, WebImportSummary } from "./types";
import type { DroppedGroup } from "./dragDrop";

export type UploadFiles = FileList | DroppedGroup[];
type Candidate = { path: string; is_folder: boolean };
export type UploadPlan = { excluded: Array<ImportSkip & { index: number }>; show_skipped: boolean };

// Several files under one excluded directory represent a single skipped tree.
function uniqueSkips(items: ImportSkip[]): ImportSkip[] {
  const dirs = new Set<string>();
  return items.filter(item => {
    if (!item.is_folder) return true;
    if (dirs.has(item.path)) return false;
    dirs.add(item.path);
    return true;
  });
}

export async function prepareWebImport(
  input: UploadFiles,
  plan: (items: Candidate[]) => Promise<UploadPlan>
): Promise<{ form: FormData | null; summary: WebImportSummary }> {
  const groups = Array.isArray(input) ? input : [{
    files: Array.from(input, file => ({ file, relativePath: file.webkitRelativePath || null })),
    emptyDirs: [],
  }];
  const form = new FormData();
  const skipped: ImportSkip[] = [];
  let showSkipped = true;
  let hasFields = false;
  for (const { files, emptyDirs } of groups) {
    const paths = [
      ...files.map(({ file, relativePath }) => ({ path: relativePath || file.name, is_folder: false })),
      ...emptyDirs.map(path => ({ path, is_folder: true })),
    ];
    const excluded = new Set<number>();
    const groupSkips: ImportSkip[] = [];
    const dirs = new Set<string>();
    // Bounded batches keep the request small even for large folder drops.
    for (let start = 0; start < paths.length; start += 512) {
      const result = await plan(paths.slice(start, start + 512));
      showSkipped = result.show_skipped;
      for (const { index, ...skip } of result.excluded) {
        excluded.add(start + index);
        groupSkips.push(skip);
        const slash = skip.path.lastIndexOf("/");
        if (slash > 0) dirs.add(skip.path.slice(0, slash));
      }
    }
    for (const item of uniqueSkips(groupSkips)) skipped.push(item);
    emptyDirs.forEach((dir, i) => {
      if (!excluded.has(files.length + i) && dir.trim()) dirs.add(dir);
    });
    if (!dirs.size && !files.some((_, i) => !excluded.has(i))) continue;
    if (hasFields) form.append("next_group", "1");
    hasFields = true;
    files.forEach(({ file }, i) => {
      if (excluded.has(i)) return;
      const path = paths[i].path;
      if (path.includes("/")) form.append("rel_path", path);
      form.append("files", file, file.name);
    });
    for (const dir of dirs) form.append("empty_dir", dir);
  }

  return {
    form: hasFields ? form : null,
    summary: {
      files_imported: 0, folders_created: 0,
      skipped_items: skipped, show_skipped: showSkipped,
    },
  };
}
