import type { DuplicateReport, FileKind, SameSizeGroup, SimilarReport } from "../../types";
import type { ResultTab } from "./duplicateReview";

export type ReviewRow =
  | { type: "exact"; group: DuplicateReport["groups"][number] }
  | { type: "sizes"; group: SameSizeGroup }
  | { type: "similar"; pair: SimilarReport["pairs"][number] }
  | { type: "skipped"; entry: SimilarReport["skipped"][number] };

export const kinds: FileKind[] = ["image", "video", "audio", "text", "pdf", "other"];

// Filter groups, not individual members. A file with a different extension
// can still be the only copy retained, or the other side of a comparison.
export function reviewRows(report: DuplicateReport, tab: ResultTab, skipped: boolean) {
  const all: ReviewRow[] = [];
  const byKind = new Map<FileKind, ReviewRow[]>();
  let mixed = false;
  const add = (row: ReviewRow, types: Set<FileKind>) => {
    all.push(row);
    if (types.size > 1) mixed = true;
    for (const kind of types) {
      if (!byKind.has(kind)) byKind.set(kind, []);
      byKind.get(kind)!.push(row);
    }
  };
  if (tab === "exact") {
    for (const group of report.groups) {
      add({ type: "exact", group }, new Set(group.files.map(f => f.kind)));
    }
  } else if (tab === "sizes") {
    for (const group of report.same_size_groups ?? []) {
      const types = new Set(group.unreadable.map(f => f.kind));
      for (const version of group.versions) for (const file of version) types.add(file.kind);
      add({ type: "sizes", group }, types);
    }
  } else if (skipped) {
    for (const entry of report.similar?.skipped ?? []) {
      add({ type: "skipped", entry }, new Set([entry.file.kind]));
    }
  } else {
    for (const pair of report.similar?.pairs ?? []) {
      add({ type: "similar", pair }, new Set([pair.left.kind, pair.right.kind]));
    }
  }
  return { all, byKind, mixed };
}
