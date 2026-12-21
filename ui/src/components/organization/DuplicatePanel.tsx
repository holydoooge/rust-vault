import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Copy, Loader2, RefreshCw, ScanSearch, Search, Trash2 } from "lucide-react";
import { vaultApi } from "../../api";
import { useI18n } from "../../i18n";
import { formatBytes } from "../../utils";
import type { CompareFile, DuplicateCleanup, DuplicateProgress } from "../../types";
import { useAppDialog } from "../AppDialog";
import { actionClass, footerClass, secondaryClass, type LocateFile, type PanelProps } from "./panel";
import { reconcileReport, reviewedFileIds, type DuplicateSession, type ResultPosition, type ResultTab } from "./duplicateReview";
import { CompareView, fullPath, type Comparison } from "./CompareFiles";
import { ReviewResults } from "./ReviewResults";
import { planCleanup, reviewFamilies } from "./reviewSelection";

type Job = { id: string; cancelling: boolean };
const requestStop = (id: string) => vaultApi.cancelDuplicateJob(id).catch(() => false);

const emptyPositions = (): Record<ResultTab, ResultPosition> => ({ exact: {}, similar: {}, sizes: {} });

export function DuplicatePanel({ busy, setBusy, readOnly, folderPath, onChanged, thumbnails, onLocate, visible, session: saved }: PanelProps & {
  thumbnails: boolean; onLocate?: LocateFile; visible: boolean; session?: DuplicateSession;
}) {
  const { t } = useI18n();
  const { confirm } = useAppDialog();
  const session = useRef<DuplicateSession>(saved ?? {}).current;
  const [positions, setPositions] = useState(() => session.positions ?? emptyPositions());
  const [tab, setTab] = useState<ResultTab>(session.tab ?? "exact");
  const [pair, setPair] = useState<Comparison>();
  const [operation, setOperation] = useState<"scan" | "deep" | "verify" | "trash">("scan");
  const [report, setReport] = useState(session.report);
  const [refreshKey, setRefreshKey] = useState(0);
  const [review, setReview] = useState<"checking" | "failed" | "saved" | null>(session.report ? "checking" : null);
  const [progress, setProgress] = useState<DuplicateProgress | null>(null);
  const [error, setError] = useState<"failed" | "stale" | "running" | "cancelled" | null>(null);
  const [selected, setSelected] = useState(() => new Map<string, CompareFile>());
  const clear = () => setSelected(new Map());
  const families = useMemo(() => report && reviewFamilies(report, tab), [report, tab]);
  const plan = useMemo(() => report && families && planCleanup(report.revision, families, selected),
    [report, families, selected]);
  const possible = useMemo(() => report?.groups.reduce((bytes, group) =>
    bytes + group.size * (group.files.length - 1), 0) ?? 0, [report]);
  const [stopping, setStopping] = useState(false);
  const active = useRef<Job | null>(null);
  const sourceButton = useRef<HTMLElement | null>(null);
  const compare = (files: Comparison, source: HTMLElement) => {
    sourceButton.current = source;
    setPair(files);
  };
  useLayoutEffect(() => {
    if (!pair && sourceButton.current) {
      sourceButton.current.focus();
      sourceButton.current = null;
    }
  }, [pair]);

  useEffect(() => () => {
    const job = active.current;
    active.current = null;
    if (job) void requestStop(job.id);
  }, []);

  // Navigation unmounts the tools. Reconcile the in-memory snapshot against
  // the index on return, and after a write, without hashing or decoding again.
  useEffect(() => {
    const previous = session.report;
    if (!visible || !previous) return;
    let live = true;
    setReview("checking");
    void vaultApi.duplicateReview(previous.revision, reviewedFileIds(previous)).then(state => {
      if (!live || session.report !== previous) return;
      const next = reconcileReport(previous, state);
      session.report = next;
      setReport(next);
      if (next !== previous) {
        clear();
        setPair(undefined);
      }
      setReview("saved");
    }).catch(() => { if (live) setReview("failed"); });
    return () => { live = false; };
  }, [session, visible, refreshKey]);

  const refresh = () => {
    setReview("checking");
    setRefreshKey(key => key + 1);
  };
  const canTrash = !readOnly && review !== "checking" && review !== "failed" && error !== "stale";
  const run = async (request?: DuplicateCleanup | string, deep = false) => {
    if (active.current || review === "checking" || (request && (!canTrash || !report))) return;
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
    const job: Job = { id, cancelling: false };
    active.current = job;
    const trashOnly = typeof request === "string" || request?.groups.length === 0;
    setOperation(trashOnly ? "trash" : request ? "verify" : deep ? "deep" : "scan");
    setStopping(false);
    setBusy(true);
    setProgress(null);
    setError(null);
    let polling = false;
    const timer = trashOnly ? undefined : window.setInterval(async () => {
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
      if (request && report) {
        const manual = typeof request === "string";
        const removed = new Set(manual ? [request] : [
          ...request.groups.flatMap(g => g.file_ids), ...(request.manual_ids ?? []),
        ]);
        let count = 1;
        if (manual) await vaultApi.deleteFile(request, report.revision);
        else count = await vaultApi.trashDuplicates(id, request);
        if (active.current !== job) return;
        // Drop committed deletions even if the subsequent metadata refresh fails.
        const next = reconcileReport(report, { revision: report.revision, files: null }, removed);
        session.report = next;
        setReport(next);
        clear();
        setPair(undefined);
        refresh();
        onChanged(manual ? t("duplicates.trashedOne")
          : t(request.manual_ids?.length ? "duplicates.reviewedDone" : "duplicates.done", { count }));
      } else {
        const scanned = await (deep ? vaultApi.scanSimilar(id) : vaultApi.scanDuplicates(id));
        if (active.current !== job) return;
        if (job.cancelling) { setError("cancelled"); return; }
        // Running a quick scan should not throw away a completed deep scan.
        let retained = !deep && report?.similar ? report : undefined;
        if (retained && retained.revision !== scanned.revision) {
          const state = await vaultApi.duplicateReview(retained.revision, reviewedFileIds(retained));
          if (active.current !== job) return;
          if (job.cancelling) { setError("cancelled"); return; }
          if (state.revision !== scanned.revision) { setError("stale"); return; }
          retained = reconcileReport(retained, state);
        }
        const result = retained ? { ...scanned, similar: retained.similar } : scanned;
        const nextTab = deep && result.similar?.pairs.length ? "similar" : result.groups.length ? "exact" :
          result.same_size_groups?.length ? "sizes" : deep ? "similar" : "exact";
        session.report = result;
        session.tab = nextTab;
        session.positions = emptyPositions();
        if (retained) session.positions.similar = positions.similar;
        setPositions(session.positions);
        setReview(retained ? "saved" : null);
        setReport(result);
        clear();
        setTab(nextTab);
      }
    } catch (err) {
      if (active.current === job) {
        if (request) setPair(undefined);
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

  const toggle = (file: CompareFile) => setSelected(previous => {
    const next = new Map(previous);
    if (!next.delete(file.id)) next.set(file.id, file);
    return next;
  });

  const cleanup = async () => {
    if (busy || !canTrash || !plan?.request) return;
    const { request, bytes } = plan;
    const message = t(request.manual_ids ? "duplicates.confirmReviewed" : "duplicates.confirm", {
      count: selected.size, size: formatBytes(bytes), unverified: request.manual_ids?.length ?? 0,
    });
    const manual = new Set(request.manual_ids);
    const paths: string[] = [];
    const verified: string[] = [];
    for (const file of selected.values()) {
      (manual.has(file.id) ? paths : verified).push(fullPath(folderPath, file));
    }
    const details = paths.length && verified.length
      ? [t("duplicates.manualHeading"), ...paths, "", t("duplicates.exactHeading"), ...verified]
      : paths.length ? paths : verified;
    if (!await confirm({
      title: t("duplicates.trash"),
      message: [message, details.join("\n")].join("\n\n"),
      confirmText: t("duplicates.trash"),
      danger: true,
    })) return;
    await run(request);
  };

  const trashOne = async (file: CompareFile) => {
    if (busy || !canTrash || !report) return;
    const group = report.groups.find(g => g.files.some(f => f.id === file.id));
    const keep = group?.files.find(f => f.id !== file.id);
    const path = fullPath(folderPath, file);
    if (!await confirm({
      title: t("duplicates.trash"),
      message: t(keep ? "duplicates.confirmCopy" : "duplicates.confirmOne", { path, size: formatBytes(file.size) }),
      confirmText: t("duplicates.trash"),
      danger: true,
    })) return;
    // Exact copies always use the byte-verified operation, even from a
    // different tab. A manual choice never includes other checked rows.
    await run(keep ? { revision: report.revision, groups: [{ keep_id: keep.id, file_ids: [file.id] }] } : file.id);
  };

  if (!visible) return null;
  const count = report?.groups.length ?? 0;
  const common = {
    folderPath, onLocate, thumbnails, position: positions[tab],
    onTrash: readOnly ? undefined : trashOne, trashDisabled: !canTrash,
    selection: !readOnly && plan ? { files: selected, keep: plan.keep, toggle, clear } : undefined,
  };
  const sizes = report?.same_size_groups ?? [];
  const tabs = [
    { id: "exact", count },
    { id: "sizes", count: sizes.length },
    ...(report?.similar ? [{ id: "similar", count: report.similar.pairs.length } as const] : []),
  ] as const;

  const hasRows = !!tabs.find(item => item.id === tab)?.count
    || (tab === "similar" && !!report?.similar?.skipped.length);

  if (busy && operation === "trash") return <p role="status" className="text-sm text-zinc-300 flex gap-2 items-center py-5">
    <Loader2 className="size-4 animate-spin" />{t("duplicates.trashing")}
  </p>;
  if (busy) return (
    <div className="space-y-3 py-4 px-2">
      <div role="status" className="flex items-center gap-2 text-sm text-zinc-200">
        <Loader2 className="size-4 animate-spin text-emerald-400" />
        {t(stopping ? "duplicates.stopping" : operation === "verify" ? "duplicates.verifying"
          : operation === "deep" ? "compare.scanning" : "duplicates.scanning")}
      </div>
      <progress className="w-full accent-emerald-500"
        max={progress?.total_bytes || progress?.total_files || 1}
        value={progress ? progress.total_bytes ? progress.completed_bytes : progress.completed_files : undefined} />
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-zinc-400 tabular-nums">
          {progress && `${progress.completed_files} / ${progress.total_files}`}
          {!!progress?.total_bytes && ` · ${formatBytes(progress.completed_bytes)} / ${formatBytes(progress.total_bytes)}`}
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
  );

  const errorMessage = error && <p role="alert" className="text-xs text-amber-300">{t(`duplicates.${error}`)}</p>;
  if (!report) return <>
    <div className="grid gap-3 sm:grid-cols-2 w-full max-w-4xl mx-auto">
      <section className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-4 sm:p-6 flex flex-col items-start gap-3 sm:gap-4">
        <h4 className="flex gap-2 items-center font-medium text-sm"><Copy className="size-4 text-emerald-400" />{t("compare.quick")}</h4>
        <p className="text-xs sm:text-sm text-zinc-400 leading-relaxed flex-1">{t("duplicates.help")}</p>
        <button type="button" className={actionClass} onClick={() => void run()}>
          <Search className="size-3.5" />{t("duplicates.scan")}
        </button>
      </section>
      <section className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-4 sm:p-6 flex flex-col items-start gap-3 sm:gap-4">
        <h4 className="flex gap-2 items-center font-medium text-sm"><ScanSearch className="size-4 text-emerald-400" />{t("compare.similar")}</h4>
        <p className="text-xs sm:text-sm text-zinc-400 leading-relaxed flex-1">{t("compare.deepHint")}</p>
        <button type="button" className={secondaryClass} onClick={() => void run(undefined, true)}>
          <ScanSearch className="size-3.5" />{t("compare.deep")}
        </button>
      </section>
    </div>
    {errorMessage}
  </>;

  return <>
    {pair && <CompareView pair={pair} {...common} onBack={() => setPair(undefined)} />}
    <div className={pair ? "hidden" : "contents"} hidden={!!pair}>
      <div className="flex items-center justify-between flex-wrap gap-2 shrink-0">
        <div className="space-y-1">
          <p className="text-sm text-emerald-300">
            {count ? <>
              {t("compare.exact")} · <span>{t(count === 1 ? "duplicates.oneGroup" : "duplicates.summary", {
                count, size: formatBytes(possible),
              })}</span>
            </> : t("duplicates.none")}
          </p>
          <p className="text-[11px] text-zinc-400">{t("duplicates.checked", {
            total: report.total_files, count: report.checked_files,
          })}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={review === "checking"} className={secondaryClass} onClick={() => void run()}>
            <Search className="size-3.5" />{t("duplicates.rescan")}
          </button>
          <button type="button" disabled={review === "checking"} title={t("compare.deepHint")} className={secondaryClass} onClick={() => void run(undefined, true)}>
            <ScanSearch className="size-3.5" />{t("compare.deep")}
          </button>
        </div>
      </div>
      {(error === "stale" || review === "failed") ? <div className="flex gap-2 items-center text-xs text-amber-300" role="alert">
        {t(error === "stale" ? "duplicates.stale" : "duplicates.refreshFailed")}
        <button type="button" className={secondaryClass} onClick={() => { setError(null); refresh(); }}>
          <RefreshCw className="size-3.5" />{t("common.refresh")}
        </button>
      </div> : errorMessage}
      {review && review !== "failed" && <p role="status" className="text-[11px] text-zinc-400 leading-relaxed">
        {t(review === "checking" ? "duplicates.checking" : "duplicates.saved")}
      </p>}
      {readOnly && tab !== "exact" && <p className="text-xs text-amber-300">{t("tools.readOnly")}</p>}
      {!!report.unreadable_files && <p role="alert" className="text-xs text-amber-300">
        {t("duplicates.unreadable", { count: report.unreadable_files })}
      </p>}
      <div className="flex flex-wrap items-center shrink-0 gap-1 border-b border-zinc-800 pb-2 text-xs">
        {tabs.map(({id, count: n}) => <button key={id} type="button" aria-pressed={id === tab}
          className={`flex items-center gap-1 sm:gap-2 py-2 px-1.5 sm:px-2 rounded-lg cursor-pointer ${id === tab ? "text-emerald-300 bg-emerald-500/10" : "text-zinc-400 hover:text-zinc-200"}`}
          onClick={() => { if (id !== tab) clear(); session.tab = id; setTab(id); }}>
          {t(`compare.${id}`)}<span className="text-[11px] tabular-nums font-semibold">{n}</span>
        </button>)}
      </div>
      <ReviewResults key={`${tab}-${report.revision}`} report={report} tab={tab} {...common} onCompare={compare} />
    </div>
    {!readOnly && (selected.size > 0 || (!pair && hasRows)) && (
      <div className={`${footerClass} rv-review-actions bg-zinc-950`}>
        <span aria-live="polite" className="tabular-nums">
          {t("duplicates.picked", { count: selected.size, size: formatBytes(plan?.bytes ?? 0) })}
        </span>
        <div className="flex flex-wrap gap-1.5 ml-auto">
          {!!selected.size && <button type="button" onClick={clear} className={secondaryClass}>
            {t("duplicates.clear")}
          </button>}
          <button type="button" disabled={!plan?.request || !canTrash} onClick={cleanup}
            className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-2 rounded-xl text-white bg-rose-600 hover:bg-rose-500 cursor-pointer disabled:cursor-default disabled:opacity-40">
            <Trash2 className="size-3.5" />{t("duplicates.trash")}
          </button>
        </div>
      </div>
    )}
  </>;
}
