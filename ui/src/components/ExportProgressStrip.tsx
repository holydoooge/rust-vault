import { useSyncExternalStore } from "react";
import { Download, Loader2 } from "lucide-react";
import type { ExportTask } from "../hooks/useVaultExport";
import { useI18n } from "../i18n";
import { formatBytes } from "../utils";

export function ExportProgressStrip({ task }: { task: ExportTask }) {
  const { t } = useI18n();
  const progress = useSyncExternalStore(task.subscribe, task.snapshot);
  const total = progress?.total_files ?? 0;
  const done = progress?.completed_files ?? 0;
  const size = progress?.total_bytes ?? 0;
  const written = progress?.processed_bytes ?? 0;
  const pct = !total ? undefined : done === total ? 100
    : Math.min(99, Math.floor(100 * (size ? written / size : done / total)));
  const label = !total ? t("banner.exportPreparing")
    : total === 1 ? t("banner.exporting") : t("banner.exportingProgress", { done, total });
  const bytes = size ? `${formatBytes(written)} / ${formatBytes(size)}` : "";

  return (
    <div className="@container/export shrink-0 bg-emerald-500/5 border-b border-emerald-500/20">
      <div className="flex flex-wrap @min-[40rem]/export:flex-nowrap items-center gap-x-4 gap-y-1.5 px-3 sm:px-5 py-2 text-xs">
        <div className="flex items-center min-w-0 w-full @min-[40rem]/export:flex-1 gap-2">
          {total
            ? <Download className="size-3.5 text-emerald-400 shrink-0" />
            : <Loader2 className="size-3.5 animate-spin text-emerald-400 shrink-0" />}
          <span className="font-medium text-emerald-300 tabular-nums shrink-0">{label}</span>
          <bdi className="truncate text-zinc-300" title={progress?.current_name}>{progress?.current_name}</bdi>
        </div>
        {bytes && <span className="tabular-nums text-zinc-400 whitespace-nowrap">{bytes}</span>}
        <div className="flex-1 @min-[40rem]/export:flex-none @min-[40rem]/export:w-36 h-1.5 rounded-full bg-zinc-800 overflow-hidden"
          role="progressbar" aria-label={label} aria-valuenow={pct}
          aria-valuetext={pct === undefined ? undefined : [`${pct}%`, bytes].filter(Boolean).join(" · ")}>
          {pct !== undefined && <div className="h-full bg-emerald-500 rounded-full motion-safe:transition-[width] duration-100"
            style={{ width: `${pct}%` }} />}
        </div>
        {pct !== undefined && <span className="w-9 text-right font-medium tabular-nums text-emerald-300">{pct}%</span>}
      </div>
    </div>
  );
}
