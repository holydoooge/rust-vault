import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Copy, Loader2, RefreshCw, ScanSearch, Search, Trash2 } from "lucide-react";
import { vaultApi } from "../../api";
import { useI18n } from "../../i18n";
import { formatBytes, formatDate } from "../../utils";
import type { CompareFile, DuplicateCleanup, DuplicateProgress, DuplicateReport } from "../../types";
import { MediaCover } from "../MediaCover";
import { useAppDialog } from "../AppDialog";
import { actionClass, footerClass, listClass, secondaryClass, type LocateFile, type PanelProps } from "./panel";
import { reconcileReport, reviewedFileIds, type DuplicateSession, type ResultPosition, type ResultTab } from "./duplicateReview";
import { CompareView, FileActions, ReviewResults, useExpanded, useReviewScroll, type Comparison } from "./CompareFiles";

function DuplicateGroup({ group, folderPath, selected, toggle, readOnly, thumbnails, onLocate, onTrash, trashDisabled, position }: {
  onLocate?: LocateFile;
  onTrash?: (file: CompareFile) => void;
  trashDisabled: boolean;
  position: ResultPosition;
  group: DuplicateReport["groups"][number];
  folderPath: PanelProps["folderPath"];
  selected: Set<string>;
  toggle: (id: string) => void;
  readOnly: boolean;
  thumbnails: boolean;
}) {
  const { t } = useI18n();
  const { files, size } = group;
  const [limit, expand] = useExpanded(position, files[0].id);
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
          <div key={file.id} className="flex items-center gap-1">
          <label className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-lg p-2 [&>[data-media-cover]]:w-14 [&>[data-media-cover]]:h-10 sm:[&>[data-media-cover]]:w-[72px] sm:[&>[data-media-cover]]:h-12 ${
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
          <FileActions file={{ ...file, size }} onLocate={onLocate} onTrash={onTrash} trashDisabled={keep || trashDisabled} />
          </div>
        );
      })}
      {files.length > limit && <button className={secondaryClass} onClick={expand}>
        {t("tools.more", { count: files.length - limit })}
      </button>}
    </section>
  );
}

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
  const scroll = useReviewScroll(positions.exact);
  const [progress, setProgress] = useState<DuplicateProgress | null>(null);
  const [error, setError] = useState<"failed" | "stale" | "running" | "cancelled" | null>(null);
  const [selected, setSelected] = useState(() => new Set<string>());
  const [limit, setLimit] = useState(positions.exact.limit ?? 50);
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
        setSelected(new Set());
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
    setOperation(typeof request === "string" ? "trash" : request ? "verify" : deep ? "deep" : "scan");
    setStopping(false);
    setBusy(true);
    setProgress(null);
    setError(null);
    let polling = false;
    const timer = typeof request === "string" ? undefined : window.setInterval(async () => {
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
        const removed = new Set(manual ? [request] : request.groups.flatMap(g => g.file_ids));
        let count = 1;
        if (manual) await vaultApi.deleteFile(request, report.revision);
        else count = await vaultApi.trashDuplicates(id, request);
        if (active.current !== job) return;
        // Drop committed deletions even if the subsequent metadata refresh fails.
        const next = reconcileReport(report, { revision: report.revision, files: null }, removed);
        session.report = next;
        setReport(next);
        setSelected(new Set());
        setPair(undefined);
        refresh();
        onChanged(manual ? t("duplicates.trashedOne") : t("duplicates.done", { count }));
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
        setSelected(new Set());
        setLimit(50);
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
    if (busy || !canTrash || !report || !selected.size) return;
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

  const trashOne = async (file: CompareFile) => {
    if (busy || !canTrash || !report) return;
    const group = report.groups.find(g => g.files.some(f => f.id === file.id));
    const keep = group?.files.find(f => f.id !== file.id);
    const path = `${folderPath(file.folder_id).replace(/\/$/, "")}/${file.name}`;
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
  };
  const sizes = report?.same_size_groups ?? [];
  const tabs = [
    { id: "exact", count },
    { id: "sizes", count: sizes.length },
    ...(report?.similar ? [{ id: "similar", count: report.similar.pairs.length } as const] : []),
  ] as const;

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
    <div className="grid gap-3 sm:grid-cols-2">
      <section className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-4 flex flex-col items-start gap-3">
        <h4 className="flex gap-2 items-center font-medium text-sm"><Copy className="size-4 text-emerald-400" />{t("compare.quick")}</h4>
        <p className="text-xs text-zinc-400 leading-relaxed flex-1">{t("duplicates.help")}</p>
        <button type="button" className={actionClass} onClick={() => void run()}>
          <Search className="size-3.5" />{t("duplicates.scan")}
        </button>
      </section>
      <section className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-4 flex flex-col items-start gap-3">
        <h4 className="flex gap-2 items-center font-medium text-sm"><ScanSearch className="size-4 text-emerald-400" />{t("compare.similar")}</h4>
        <p className="text-xs text-zinc-400 leading-relaxed flex-1">{t("compare.deepHint")}</p>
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
          onClick={() => { session.tab = id; setTab(id); }}>
          {t(`compare.${id}`)}<span className="text-[11px] tabular-nums font-semibold">{n}</span>
        </button>)}
      </div>
      {tab === "exact" && !count && <p className="text-zinc-400 text-center text-sm p-6">{t("duplicates.noMatches")}</p>}
      {tab === "exact" && !!count && <>
        <p className="text-xs text-zinc-400 shrink-0">{t(readOnly ? "tools.readOnly" : "duplicates.select")}</p>
        <div {...scroll} className={`${listClass} rv-review-list basis-[min(45dvh,480px)]`}>
          {report.groups.slice(0, limit).map(group => (
            <DuplicateGroup key={group.files[0].id} group={group} selected={selected} {...common}
              toggle={toggle} readOnly={readOnly} />
          ))}
          {count > limit && <button type="button" className={`w-full ${secondaryClass}`} onClick={() => { positions.exact.limit = limit + 50; setLimit(limit + 50); }}>
            {t("tools.more", { count: count-limit })}
          </button>}
        </div>
        {!readOnly && <div className={footerClass}>
          <span>{t("duplicates.picked", { count: selected.size, size: formatBytes(picked) })}</span>
          <button type="button" disabled={!selected.size || !canTrash} onClick={cleanup}
            className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-2 rounded-xl text-white bg-rose-600 hover:bg-rose-500 cursor-pointer disabled:cursor-default disabled:opacity-40">
            <Trash2 className="size-3.5" />{t("duplicates.trash")}
          </button>
        </div>}
      </>}
      {tab === "sizes" && <ReviewResults key={`sizes-${report.revision}`} groups={sizes} {...common} onCompare={compare} />}
      {tab === "similar" && report.similar && <ReviewResults key={`similar-${report.revision}`} similar={report.similar} {...common} onCompare={compare} />}
    </div>
  </>;
}
