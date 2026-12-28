import { useMemo, useState } from "react";
import { ClipboardList, File, Folder, Search, X } from "lucide-react";
import type { ImportSkip, WebImportSummary } from "../types";
import { useI18n } from "../i18n";
import { TabbedDialog } from "./TabbedDialog";
import { secondaryClass } from "./organization/panel";

export type ImportReport = Pick<WebImportSummary,
  "files_imported" | "folders_created" | "skipped_items" | "shred_report"
> & { completedAt: number };

type CleanupReason = "linked_source" | "changed_source" | "cleanup_failed";
type Row = ImportSkip | { reason: CleanupReason; path: string; is_folder: false };

export function ImportReportDialog({ report, onClose, onClear }: {
  report: ImportReport;
  onClose: () => void;
  onClear: () => void;
}) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const shred = report.shred_report;
  const cleanup = useMemo(() => {
    const rows: Row[] = [];
    const add = (paths: string[] | undefined, reason: CleanupReason) =>
      paths?.forEach(path => rows.push({ path, reason, is_folder: false }));
    add(shred?.skipped_linked, "linked_source");
    add(shred?.skipped_changed, "changed_source");
    add(shred?.failed_paths, "cleanup_failed");
    return rows;
  }, [shred]);
  const [mode, setMode] = useState(report.skipped_items.length ? "skipped" : "cleanup");
  const selected = mode === "skipped" ? report.skipped_items : cleanup;
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? selected.filter(row => row.path.toLowerCase().includes(needle)) : selected;
  }, [query, selected]);

  return (
    <TabbedDialog icon={ClipboardList} title={t("imports.report")} onClose={onClose}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-zinc-400">
        <span className="text-emerald-300 font-medium">
          {t("imports.summary", { files: report.files_imported, folders: report.folders_created })}
        </span>
        {shred?.requested && <span>{t("toast.shredPartDeleted", { count: shred.deleted_count })}</span>}
        <time className="ml-auto tabular-nums">{new Date(report.completedAt).toLocaleString(locale)}</time>
      </div>
      {shred?.paused_reason && <p className="text-xs text-amber-300 select-text">{shred.paused_reason}</p>}
      <div className="flex flex-wrap gap-1.5">
        {(["skipped", "cleanup"] as const).map(key => {
          const count = key === "skipped" ? report.skipped_items.length : cleanup.length;
          if (count === 0) return null;
          return (
            <button type="button" key={key} aria-pressed={mode === key}
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${mode === key
                ? "text-emerald-300 border-emerald-500/30 bg-emerald-500/10"
                : "text-zinc-400 border-zinc-800 hover:text-zinc-200"}`}
              onClick={() => { setMode(key); setLimit(50); setQuery(""); }}>
              {t(key === "skipped" ? "imports.notImported" : "imports.cleanup", { count })}
            </button>
          );
        })}
      </div>
      {selected.length > 0 && <>
        <label className="shrink-0 flex items-center gap-2 rounded-xl bg-zinc-950/60 border border-zinc-800 px-3 py-2 focus-within:border-emerald-500/60">
          <Search className="size-4 text-zinc-500" />
          <input type="search" autoComplete="off" placeholder={t("imports.search")} aria-label={t("imports.search")}
            value={query} onChange={e => { setQuery(e.target.value); setLimit(50); }}
            className="flex-1 min-w-0 text-xs text-zinc-100 bg-transparent outline-none" />
          {query && <span className="text-xs tabular-nums text-zinc-500">{matches.length} / {selected.length}</span>}
        </label>
        <div className="min-h-20 max-h-[45dvh] overflow-y-auto overscroll-contain border border-zinc-800 rounded-xl bg-zinc-950/40">
          <ul className="divide-y divide-zinc-800">
            {matches.slice(0, limit).map((item, i) => {
              const Icon = item.is_folder ? Folder : File;
              return (
                <li key={i} className="flex gap-2.5 items-start px-3 py-2.5">
                  <Icon className={`mt-0.5 size-4 shrink-0 ${item.is_folder ? "text-amber-400" : "text-zinc-400"}`} />
                  <div className="min-w-0 leading-relaxed text-xs">
                    <p className="text-zinc-100 font-medium whitespace-pre-wrap [overflow-wrap:anywhere] select-text" dir="auto">{item.path}</p>
                    <p className="text-zinc-400 mt-0.5">
                      {t(`imports.reason.${item.reason}`)}
                      {item.is_folder && item.reason !== "incomplete_folder" && <span> · {t("imports.wholeFolder")}</span>}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
          {!matches.length && <p className="p-5 text-center text-xs text-zinc-400">{t("imports.noMatch")}</p>}
          {matches.length > limit && <button type="button" className="w-full py-3 text-xs text-emerald-300 cursor-pointer"
            onClick={() => setLimit(n => n + 50)}>{t("list.loadMore")}</button>}
        </div>
      </>}
      <div className="flex flex-wrap justify-between items-center gap-2">
        <p className="text-[11px] leading-relaxed text-zinc-400">{t("imports.private")}</p>
        <button type="button" className={secondaryClass} onClick={onClear}>
          <X className="size-3.5" />{t("imports.clear")}
        </button>
      </div>
    </TabbedDialog>
  );
}
