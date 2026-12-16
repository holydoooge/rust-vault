import { useEffect, useState } from "react";
import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight, SlidersHorizontal } from "lucide-react";
import { useI18n } from "../i18n";
import type { LibraryPreferences } from "../types";
import { OptionMenu } from "./OptionMenu";

export interface PreferenceProps {
  library: LibraryPreferences;
  updateLibrary: (patch: Partial<LibraryPreferences>) => void;
}

function PageMenu({ library, updateLibrary, compact }: PreferenceProps & { compact?: boolean }) {
  const { t } = useI18n();
  const options = [
    ...([50, 100, 200] as const).map((count) => ({
      value: String(count), label: t("pages.perPage", { count }),
    })),
    { value: "scroll", label: t("pages.continuous") },
  ];
  return (
    <OptionMenu
      compact={compact}
      label={t("pages.mode")}
      options={options}
      value={library.continuous ? "scroll" : String(library.pageSize)}
      onChange={(value) => updateLibrary(value === "scroll"
        ? { continuous: true }
        : { continuous: false, pageSize: Number(value) as LibraryPreferences["pageSize"] })}
    />
  );
}

export function BrowsingPreferences(props: PreferenceProps) {
  const { t } = useI18n();
  const { library, updateLibrary } = props;
  return (
    <section className="space-y-3 text-xs">
      <div className="flex flex-wrap gap-2 items-center justify-between">
        <h4 className="flex gap-1.5 items-center font-medium text-zinc-200">
          <SlidersHorizontal className="w-4 h-4 text-emerald-400" />
          {t("display.title")}
        </h4>
        <PageMenu {...props} />
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-3">
        {(["fileThumbnails", "folderThumbnails"] as const).map((key) => (
          <label className="inline-flex gap-2 items-center cursor-pointer text-zinc-200" key={key}>
            <input type="checkbox" checked={library[key]} onChange={(e) => updateLibrary({ [key]: e.target.checked })}
              className="w-4 h-4 cursor-pointer accent-emerald-500" />
            {t(key === "fileThumbnails" ? "display.files" : "display.folders")}
          </label>
        ))}
      </div>
      <p className="text-[11px] text-zinc-400">{t("display.help")}</p>
    </section>
  );
}

interface PageProps extends PreferenceProps {
  total: number;
  page: number;
  pages: number;
  onPage: (page: number) => void;
  busy: boolean;
}

export function PageBar({ page, total, pages, onPage, busy, ...prefs }: PageProps) {
  const { t } = useI18n();
  const { continuous, pageSize } = prefs.library;
  const [draft, setDraft] = useState(String(page));
  useEffect(() => { setDraft(String(page)); }, [page]);
  const jump = () => {
    const target = Number(draft);
    const next = !Number.isSafeInteger(target) || !draft ? page : Math.min(pages, Math.max(1, target));
    setDraft(String(next));
    if (next !== page && !busy) onPage(next);
  };
  if (!total) return null;
  const start = (page - 1) * pageSize + 1;
  const controls = !continuous && pages > 1;
  const button = "p-1.5 rounded-lg hover:bg-zinc-800 cursor-pointer disabled:opacity-35 disabled:cursor-default shrink-0";
  return (
    <nav aria-label={t("pages.nav")} className="@container shrink-0 border-t border-zinc-800/80 bg-zinc-950/70 px-2 sm:px-4 pt-1 pb-[max(.25rem,env(safe-area-inset-bottom))]">
      <div className="flex items-center justify-between flex-wrap gap-1 text-xs text-zinc-400 tabular-nums">
        <span className="hidden @[495px]:inline">
          {controls ? t("pages.range", { start, end: Math.min(total, page * pageSize), total }) : t("pages.total", { total })}
        </span>
        <span className={controls ? "text-[11px] @[495px]:hidden" : "@[495px]:hidden"}>{t("pages.total", { total })}</span>
        {!continuous && pages === 1 && (
          <span className="text-zinc-400" aria-label={t("pages.current", { page: 1, pages: 1 })}>1 / 1</span>
        )}
        {controls && (
          <div className="flex items-center justify-center gap-0.5 text-zinc-300" title={t("pages.current", { page, pages })}>
            <button type="button" className={`hidden @[580px]:block ${button}`} aria-label={t("pages.first")}
              disabled={busy || page === 1} onClick={() => onPage(1)}><ChevronFirst className="w-4 h-4" /></button>
            <button type="button" className={button} aria-label={t("pages.prev")} disabled={busy || page === 1}
              onClick={() => onPage(page - 1)}><ChevronLeft className="w-4 h-4" /></button>
            <input type="text" inputMode="numeric" aria-label={t("pages.jump")} disabled={busy}
              value={draft} onFocus={(e) => e.target.select()}
              onChange={(e) => setDraft(e.target.value.replace(/\D/g, "").slice(0, 9))}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
                if (e.key === "Escape") { e.stopPropagation(); setDraft(String(page)); }
              }} onBlur={jump}
              style={{ width: `${Math.max(3.5, String(pages).length + 2)}ch` }}
              className="rounded-md border border-zinc-700/80 bg-zinc-900 text-zinc-100 text-center py-1 px-1 outline-none focus:border-emerald-500" />
            <span className="px-1 whitespace-nowrap">/ {pages}</span>
            <button type="button" className={button} aria-label={t("pages.next")} disabled={busy || page >= pages}
              onClick={() => onPage(page + 1)}><ChevronRight className="w-4 h-4" /></button>
            <button type="button" className={`hidden @[580px]:block ${button}`} aria-label={t("pages.last")}
              disabled={busy || page >= pages} onClick={() => onPage(pages)}><ChevronLast className="w-4 h-4" /></button>
          </div>
        )}
        <PageMenu {...prefs} compact />
      </div>
    </nav>
  );
}
