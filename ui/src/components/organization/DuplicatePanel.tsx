import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Search, Trash2 } from "lucide-react";
import { vaultApi } from "../../api";
import { useI18n } from "../../i18n";
import { formatBytes, formatDate } from "../../utils";
import type { DuplicateCleanup, DuplicateProgress, DuplicateReport } from "../../types";
import { MediaCover } from "../MediaCover";
import { useAppDialog } from "../AppDialog";
import { actionClass, footerClass, listClass, secondaryClass, type PanelProps } from "./panel";

function DuplicateGroup({ group, folderPath, selected, toggle, readOnly, thumbnails }: {
  group: DuplicateReport["groups"][number];
  folderPath: PanelProps["folderPath"];
  selected: Set<string>;
  toggle: (id: string) => void;
  readOnly: boolean;
  thumbnails: boolean;
}) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(50);
  const { files, size } = group;
  const last = files.filter((f) => !selected.has(f.id)).length === 1;
  return (
    <section className="px-3 py-2 space-y-1 text-xs">
      <h4 className="flex flex-wrap gap-1 items-center justify-between py-1 font-medium">
        <span>{t("duplicates.group", { count: files.length, size: formatBytes(size) })}</span>
        <span className="text-emerald-400">{t("duplicates.saving", { size: formatBytes((files.length - 1) * size) })}</span>
      </h4>
      {files.slice(0, limit).map((file) => {
        const dir = folderPath(file.folder_id);
        const path = (dir === "/" ? dir : dir + "/") + file.name;
        const checked = selected.has(file.id);
        const keep = !checked && last;
        return (
          <label key={file.id} className={`flex items-center gap-2.5 rounded-lg p-2 [&>[data-media-cover]]:w-14 [&>[data-media-cover]]:h-10 sm:[&>[data-media-cover]]:w-[72px] sm:[&>[data-media-cover]]:h-12 ${
            checked ? "bg-rose-500/10" : keep ? "bg-emerald-500/5" : "hover:bg-zinc-800"
          } ${readOnly || keep ? "" : "cursor-pointer"}`}>
            {!readOnly && <input type="checkbox" checked={checked} disabled={keep}
              aria-label={path} onChange={() => toggle(file.id)} className="size-4 shrink-0 accent-rose-500" />}
            <MediaCover file={file} compact readOnly thumbnails={thumbnails} />
            <span className="min-w-0 flex-1 space-y-1">
              <bdi className="block break-all text-zinc-200">{path}</bdi>
              <span className="flex flex-wrap gap-x-2 text-[11px] text-zinc-400">
                <span>{formatDate(file.created_at)}</span>
                <span>#{file.id.slice(0, 8)}</span>
              </span>
            </span>
            {keep && <span className="text-emerald-400 shrink-0">{t("duplicates.keep")}</span>}
          </label>
        );
      })}
      {files.length > limit && <button className={secondaryClass} onClick={() => setLimit(limit + 50)}>
        {t("tools.more", { count: files.length - limit })}
      </button>}
    </section>
  );
}

type Job = { id: string; cancelling: boolean };
const requestStop = (id: string) => vaultApi.cancelDuplicateJob(id).catch(() => false);

export function DuplicatePanel({ busy, setBusy, readOnly, folderPath, onChanged, thumbnails }: PanelProps & { thumbnails: boolean }) {
  const { t } = useI18n();
  const { confirm } = useAppDialog();
  const [report, setReport] = useState<DuplicateReport>();
  const [progress, setProgress] = useState<DuplicateProgress | null>(null);
  const [error, setError] = useState<"failed" | "stale" | "running" | "cancelled" | null>(null);
  const [selected, setSelected] = useState(() => new Set<string>());
  const [limit, setLimit] = useState(50);
  const [stopping, setStopping] = useState(false);
  const active = useRef<Job | null>(null);

  useEffect(() => () => {
    const job = active.current;
    active.current = null;
    if (job) void requestStop(job.id);
  }, []);

  const run = async (request?: DuplicateCleanup) => {
    if (active.current || (request && readOnly)) return;
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
    const job: Job = { id, cancelling: false };
    active.current = job;
    setStopping(false);
    setBusy(true);
    setProgress(null);
    setError(null);
    if (!request) {
      setReport(undefined);
      setSelected(new Set());
      setLimit(50);
    }
    let polling = false;
    const timer = window.setInterval(async () => {
      if (polling || active.current !== job) return;
      polling = true;
      try {
        if (job.cancelling) await requestStop(id);
        else {
          const value = await vaultApi.duplicateProgress(id);
          if (active.current === job && value) setProgress(value);
        }
      } catch {
        // An individual progress request may fail without stopping the worker.
      } finally {
        polling = false;
      }
    }, 500);
    try {
      if (request) {
        const count = await vaultApi.trashDuplicates(id, request);
        if (active.current === job) onChanged(t("duplicates.done", { count }));
      } else {
        const result = await vaultApi.scanDuplicates(id);
        if (active.current === job) setReport(result);
      }
    } catch (err) {
      if (active.current === job) {
        const message = String(err);
        setError(job.cancelling || message.includes("已取消") ? "cancelled"
          : message.includes("正在运行") ? "running"
          : request || message.includes("重新扫描") ? "stale" : "failed");
      }
    } finally {
      window.clearInterval(timer);
      if (active.current === job) {
        active.current = null;
        setBusy(false);
      }
    }
  };

  const toggle = (id: string) => setSelected((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const { possible, picked } = useMemo(() => {
    let possible = 0, picked = 0;
    for (const group of report?.groups ?? []) {
      possible += group.size * (group.files.length - 1);
      for (const file of group.files) if (selected.has(file.id)) picked += group.size;
    }
    return { possible, picked };
  }, [report, selected]);

  const cleanup = async () => {
    if (busy || readOnly || !report || !selected.size || error === "stale") return;
    const groups: DuplicateCleanup["groups"] = [];
    for (const group of report.groups) {
      const file_ids = group.files.filter((file) => selected.has(file.id)).map((file) => file.id);
      if (!file_ids.length) continue;
      const keep = group.files.find((file) => !selected.has(file.id));
      if (!keep) return;
      groups.push({ keep_id: keep.id, file_ids });
    }
    if (!await confirm({
      title: t("duplicates.trash"),
      message: t("duplicates.confirm", { count: selected.size, size: formatBytes(picked) }),
      confirmText: t("duplicates.trash"),
      danger: true,
    })) return;
    await run({ revision: report.revision, groups });
  };

  const count = report?.groups.length ?? 0;
  return (
    <>
      <p className="shrink-0 text-xs leading-relaxed text-zinc-400">{t("duplicates.help")}</p>
      {busy ? (
        <div className="space-y-3 py-4 px-2">
          <div role="status" className="flex items-center gap-2 text-sm text-zinc-200">
            <Loader2 className="size-4 animate-spin text-emerald-400" />
            {t(stopping ? "duplicates.stopping" : report ? "duplicates.verifying" : "duplicates.scanning")}
          </div>
          <progress className="w-full accent-emerald-500"
            max={progress?.total_bytes || progress?.total_files || 1}
            value={progress ? progress.total_bytes ? progress.completed_bytes : progress.completed_files : undefined} />
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-zinc-400 tabular-nums">
              {progress && `${progress.completed_files} / ${progress.total_files} · ${formatBytes(progress.completed_bytes)} / ${formatBytes(progress.total_bytes)}`}
            </span>
            <button type="button" className={secondaryClass} disabled={stopping} onClick={() => {
              const job = active.current;
              if (job) {
                job.cancelling = true;
                setStopping(true);
                void requestStop(job.id);
              }
            }}>{t("common.cancel")}</button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between flex-wrap gap-2 shrink-0">
            {report && (
              <div className="space-y-1">
                <p className="text-sm text-emerald-300">
                  {count ? t("duplicates.summary", { count, size: formatBytes(possible) }) : t("duplicates.none")}
                </p>
                <p className="text-[11px] text-zinc-400">{t("duplicates.checked", {
                  total: report.total_files, count: report.checked_files,
                })}</p>
              </div>
            )}
            <button type="button" className={report ? secondaryClass : actionClass} onClick={() => void run()}>
              <Search className="size-3.5" />{t(report ? "duplicates.rescan" : "duplicates.scan")}
            </button>
          </div>
          {error && <p role="alert" className="text-xs text-amber-300">{t(`duplicates.${error}`)}</p>}
          {!!report?.unreadable_files && <p role="alert" className="text-xs text-amber-300">
            {t("duplicates.unreadable", { count: report.unreadable_files })}
          </p>}
          {!!count && (
            <>
              <p className="text-xs text-zinc-400 shrink-0">{t(readOnly ? "tools.readOnly" : "duplicates.select")}</p>
              <div className={listClass} style={{ flexBasis: "min(45dvh, 480px)" }}>
                {report!.groups.slice(0, limit).map((group) => (
                  <DuplicateGroup key={group.files[0].id} group={group} selected={selected}
                    toggle={toggle} folderPath={folderPath} readOnly={readOnly} thumbnails={thumbnails} />
                ))}
                {count > limit && <button className={`w-full ${secondaryClass}`} onClick={() => setLimit(limit + 50)}>
                  {t("tools.more", { count: count - limit })}
                </button>}
              </div>
              {!readOnly && <div className={footerClass}>
                <span>{t("duplicates.picked", { count: selected.size, size: formatBytes(picked) })}</span>
                <button type="button" disabled={!selected.size || error === "stale"} onClick={cleanup}
                  className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-2 rounded-xl text-white bg-rose-600 hover:bg-rose-500 cursor-pointer disabled:cursor-default disabled:opacity-40">
                  <Trash2 className="size-3.5" />{t("duplicates.trash")}
                </button>
              </div>}
            </>
          )}
        </>
      )}
    </>
  );
}
