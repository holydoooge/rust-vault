import type { CompareFile, DuplicateMember, DuplicateReport, DuplicateReview, FileKind } from "../../types";

export type ResultTab = "exact" | "sizes" | "similar";
export interface ResultPosition {
  limit?: number;
  scrollTop?: number;
  filter?: FileKind | "all";
  skipped?: boolean;
  expanded?: Map<string, number>;
}

// Owned by one unlocked App session. Never save these paths to preferences or storage.
export interface DuplicateSession {
  report?: DuplicateReport;
  tab?: ResultTab;
  positions?: Record<ResultTab, ResultPosition>;
}

export function reviewedFileIds(report: DuplicateReport): string[] {
  const ids = new Set<string>();
  const add = ({ id }: DuplicateMember) => ids.add(id);
  for (const group of report.groups) group.files.forEach(add);
  for (const group of report.same_size_groups ?? []) {
    group.versions.forEach(files => files.forEach(add));
    group.unreadable.forEach(add);
  }
  for (const pair of report.similar?.pairs ?? []) { add(pair.left); add(pair.right); }
  for (const entry of report.similar?.skipped ?? []) add(entry.file);
  return [...ids];
}

// The original scan counts remain historical. Only the matches, locations and
// actionable revision change. New files and edited content require a new scan.
export function reconcileReport(
  report: DuplicateReport,
  review: DuplicateReview,
  removed: ReadonlySet<string> = new Set(),
): DuplicateReport {
  if (!review.files && !removed.size) return report;
  const live = review.files && new Map(review.files.map(f => [f.id, f]));
  const current = (f: DuplicateMember, size: number): CompareFile | undefined => {
    if (removed.has(f.id)) return;
    if (!live) return { ...f, size };
    const item = live.get(f.id);
    if (item && item.size === size && item.kind === f.kind && f.content_version &&
      item.content_version === f.content_version) return item;
  };
  const members = (files: DuplicateMember[], size: number) =>
    files.map(f => current(f, size)).filter((f): f is CompareFile => !!f);
  const replacements = new Map<string, CompareFile>();
  const groups = report.groups.map(({ size, files }) => {
    const remaining = members(files, size);
    // A deep scan samples only one representative of identical files of each
    // kind. Keep a valid comparison if that representative was just removed.
    const byKind = new Map(remaining.map(f => [f.kind, f]));
    for (const file of files) {
      const copy = byKind.get(file.kind);
      if (copy) replacements.set(file.id, copy);
    }
    return { size, files: remaining };
  }).filter(group => group.files.length > 1);

  let unreadable_files = 0;
  const same_size_groups = report.same_size_groups?.map(({ size, versions, unreadable }) => ({
    size,
    versions: versions.map(files => members(files, size)).filter(files => files.length > 0),
    unreadable: members(unreadable, size),
  })).filter(group => {
    unreadable_files += group.unreadable.length;
    return group.versions.length + group.unreadable.length >= 2;
  });

  const sample = (f: CompareFile) => current(f, f.size) ?? replacements.get(f.id);
  const similar = report.similar && {
    ...report.similar,
    pairs: report.similar.pairs.flatMap(pair => {
      const left = sample(pair.left), right = sample(pair.right);
      return left && right && left.id !== right.id ? [{ ...pair, left, right }] : [];
    }),
    skipped: report.similar.skipped.flatMap(entry => {
      const file = sample(entry.file);
      return file ? [{ ...entry, file }] : [];
    }),
  };
  return { ...report, revision: review.revision, groups, same_size_groups, similar, unreadable_files };
}
