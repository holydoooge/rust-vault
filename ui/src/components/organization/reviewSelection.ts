import type { CompareFile, DuplicateCleanup, DuplicateReport } from "../../types";
import type { ResultTab } from "./duplicateReview";

export interface ReviewSelection {
  files: ReadonlyMap<string, CompareFile>;
  keep: ReadonlySet<string>;
  toggle: (file: CompareFile) => void;
  clear: () => void;
}

type Families = Map<string, string[]>;

function indexFamily(index: Families, members: string[]) {
  for (const id of members) index.set(id, members);
}

// A file can occur in many scored pairs. Treat connected matches as one
// family for the last-file guard, never as proof that their bytes are equal.
function similarFamilies(report: DuplicateReport) {
  const edges = new Map<string, string[]>();
  for (const { left, right } of report.similar?.pairs ?? []) {
    for (const [a, b] of [[left.id, right.id], [right.id, left.id]]) {
      if (!edges.has(a)) edges.set(a, []);
      edges.get(a)!.push(b);
    }
  }
  const index: Families = new Map();
  for (const id of edges.keys()) {
    if (index.has(id)) continue;
    const family = new Set([id]);
    for (const item of family) {
      for (const neighbor of edges.get(item)!) family.add(neighbor);
    }
    indexFamily(index, [...family]);
  }
  return index;
}

export function reviewFamilies(report: DuplicateReport, tab: ResultTab) {
  const exact: Families = new Map();
  for (const group of report.groups) indexFamily(exact, group.files.map(f => f.id));
  const related: Families = tab === "similar" ? similarFamilies(report) : new Map();
  if (tab === "sizes") {
    for (const group of report.same_size_groups ?? []) {
      const ids = group.versions.flatMap(files => files.map(f => f.id));
      for (const file of group.unreadable) ids.push(file.id);
      indexFamily(related, ids);
    }
  }
  return { exact, related };
}

export function planCleanup(
  revision: number,
  { exact, related }: ReturnType<typeof reviewFamilies>,
  selection: ReadonlyMap<string, CompareFile>,
) {
  const keep = new Set<string>();
  const groups: DuplicateCleanup["groups"] = [];
  const manual: string[] = [];
  const seen = new Set<string[]>();
  let bytes = 0;
  let valid = selection.size > 0;
  for (const [id, file] of selection) {
    bytes += file.size;
    const copies = exact.get(id);
    if (!copies) manual.push(id);
    for (const family of [copies, related.get(id)]) {
      if (!family || seen.has(family)) continue;
      seen.add(family);
      const remaining = family.filter(member => !selection.has(member));
      if (!remaining.length) valid = false;
      if (remaining.length === 1) keep.add(remaining[0]);
      if (family === copies) {
        groups.push({ keep_id: remaining[0], file_ids: family.filter(member => selection.has(member)) });
      }
    }
  }
  const request: DuplicateCleanup = { revision, groups };
  if (manual.length) request.manual_ids = manual;
  return { keep, bytes, request: valid ? request : undefined };
}
