import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, ChevronRight, File, Folder, FolderOpen, HardDrive, Layers,
  Loader2, LocateFixed, RefreshCw, Trash2,
} from "lucide-react";
import { vaultApi } from "../../api";
import { useI18n } from "../../i18n";
import { formatBytes } from "../../utils";
import type { SpaceUsage } from "../../types";
import { secondaryClass, type LocateFile, type PanelProps } from "./panel";
import {
  buildSpaceTree, followSteps, packSpaceMap, visibleBlocks, type SpaceMetric, type SpaceMode, type SpaceNode, type SpaceStep,
} from "./spaceMap";

const colors = [
  ["#097563", "#ffffff"], ["#0c827d", "#ffffff"], ["#38c8ab", "#053e39"],
  ["#64d6c6", "#11473f"], ["#91e5ce", "#134e47"], ["#b2eddf", "#17534a"],
  ["#2faca4", "#082e30"], ["#79d5b1", "#164a36"],
];
const percent = (bytes: number, total: number) => {
  const n = total ? bytes * 100 / total : 0;
  return n === 0 ? "0%" : n < 0.1 ? "<0.1%" : `${+n.toFixed(1)}%`;
};

interface Props {
  onLocate?: LocateFile;
  folderPath: PanelProps["folderPath"];
}

function SpaceDashboard({ data, onLocate, folderPath, onRefresh }: Props & {
  data: SpaceUsage;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<SpaceMode>("folders");
  const [metric, setMetric] = useState<SpaceMetric>("disk_size");
  const [steps, setSteps] = useState<SpaceStep[]>([]);
  const [highlight, setHighlight] = useState("");
  const [limit, setLimit] = useState(60);
  const chart = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState([0, 0]);
  const root = useMemo(() => buildSpaceTree(data, metric, mode), [data, metric, mode]);
  const trail = useMemo(() => followSteps(root, steps), [root, steps]);
  const active = trail.at(-1) ?? root;
  const rows = active.children;
  const [w, h] = bounds;
  const tiles = useMemo(() => packSpaceMap(visibleBlocks(rows, active.bytes, w, h), w, h), [rows, active.bytes, w, h]);
  const title = (n: SpaceNode) => n.key === "rest" ? t("space.remainder", { count: n.children.length })
    : n.key === "root" ? t("space.root")
    : n.kind ? n.kind === "pdf" ? "PDF" : t(`kind.${n.kind}`) : n.name;
  const path = (n: SpaceNode) => n.file ? `${folderPath(n.file.folder_id).replace(/\/$/, "")}/${n.name}` : title(n);
  const description = (n: SpaceNode) => `${path(n)} · ${formatBytes(n.bytes)} · ${percent(n.bytes, active.bytes)}`;
  const go = (next: SpaceStep[]) => {
    setSteps(next.map(({ key, range }) => ({ key, range })));
    setHighlight("");
    setLimit(60);
  };
  const choose = (n: SpaceNode) => n.file ? onLocate?.(n.file) : go([...trail, n]);
  const identify = (n: SpaceNode) => ({
    onPointerEnter: () => setHighlight(n.key), onPointerLeave: () => setHighlight(""),
    onFocus: () => setHighlight(n.key), onBlur: () => setHighlight(""),
    onClick: () => choose(n), title: description(n),
  });
  useEffect(() => {
    const el = chart.current;
    if (!el) return;
    const measure = () => setBounds([el.clientWidth, el.clientHeight]);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <section className="space-y-2 sm:space-y-3 min-w-0 text-xs shrink-0" aria-label={t("space.title")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="rounded-xl bg-emerald-500/10 p-2.5 text-emerald-400"><HardDrive className="size-5" /></span>
          <div>
            <div className="text-[11px] text-zinc-400">{t("space.active")} · {t("space.count", { count: root.count })}</div>
            <div className="font-semibold text-xl tabular-nums tracking-tight">{formatBytes(root.bytes)}</div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 text-zinc-400" title={t("space.trashNote", { count: data.trash_files })}>
          <Trash2 className="size-3.5" />{t("nav.trash")}
          <span className="font-medium text-zinc-200 tabular-nums">{formatBytes(metric === "disk_size" ? data.trash_disk_size : data.trash_size)}</span>
        </div>
        <div className="flex gap-1.5 items-center">
          <div className="inline-flex items-center rounded-xl bg-zinc-950 p-1 border border-zinc-800">
            {(["disk_size", "size"] as const).map(m => <button key={m} type="button" aria-pressed={metric === m}
              className={`rounded-lg px-2 py-1.5 cursor-pointer ${metric === m ? "text-emerald-300 bg-zinc-800" : "text-zinc-400 hover:text-zinc-100"}`}
              onClick={() => { if (metric !== m) { setMetric(m); go(steps.filter(s => !s.range)); } }}>{t(`space.${m}`)}</button>)}
          </div>
          <button type="button" onClick={onRefresh} className="p-2 text-zinc-400 hover:text-emerald-300 cursor-pointer"
            title={t("common.refresh")} aria-label={t("common.refresh")}><RefreshCw className="size-4" /></button>
        </div>
      </div>
      {!!data.missing_blobs && <p role="alert" className="text-amber-300">{t("space.missing", { count: data.missing_blobs })}</p>}
      <div className="flex flex-wrap gap-x-3 gap-y-1 items-center justify-between border-t border-zinc-800 pt-2.5">
        <div className="flex min-w-0 gap-1 items-center">
          <button type="button" disabled={!trail.length} onClick={() => go(trail.slice(0,-1))}
            className="p-1 text-zinc-300 disabled:opacity-30 cursor-pointer" aria-label={t("space.up")}><ArrowLeft className="size-4" /></button>
          <button type="button" onClick={() => go([])} className="shrink-0 cursor-pointer hover:text-emerald-300">{t("space.root")}</button>
          {trail.length > 1 && <span className="text-zinc-500"> / … </span>}
          {!!trail.length && <>
            <ChevronRight className="size-3.5 shrink-0 text-zinc-500" />
            <bdi className="font-semibold truncate max-w-40" title={title(active)}>{title(active)}</bdi>
            <span className="text-emerald-300 shrink-0 tabular-nums">{formatBytes(active.bytes)}</span>
          </>}
        </div>
        <div className="flex gap-1">
          {(["folders", "kinds", "files"] as const).map(m => <button type="button" key={m} aria-pressed={mode === m}
            className={`px-2 py-1.5 cursor-pointer rounded-lg ${mode === m ? "text-emerald-300 bg-emerald-500/10 font-medium" : "text-zinc-400 hover:text-zinc-200"}`}
            onClick={() => { if (mode !== m) { setMode(m); go([]); } }}>{t(`space.${m}`)}</button>)}
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1.55fr)_minmax(260px,1fr)] gap-3">
        <div className="relative min-w-0 h-[clamp(172px,27dvh,270px)] md:h-[clamp(245px,43dvh,404px)]" ref={chart}
          role="group" aria-label={t("space.map")}>
          {tiles.map(({ node, x, y, w: width, h: height }, i) => {
            const [bg, ink] = node.key === "rest" ? ["#d3e6e2", "#254946"] : colors[i % colors.length];
            const Icon = node.range || node.kind ? Layers : node.file ? File : Folder;
            const large = width > 125 && height > 100;
            if (width < 6 || height < 6) return null;
            return <button key={node.key} type="button" {...identify(node)} aria-label={description(node)}
              style={{ left: x + 2, top: y + 2, width: width - 4, height: height - 4, backgroundColor: bg, color: ink }}
              className={`absolute overflow-hidden cursor-pointer rounded-[10px] flex flex-col justify-between text-left transition-[filter] focus-visible:outline-2 focus-visible:outline-emerald-300 ${
                highlight && node.key !== highlight ? "brightness-[.83]" : "hover:brightness-105"
              } ${large ? "p-3.5" : width > 65 && height > 40 ? "p-2" : "p-0.5"}`}>
              {height >= 32 && width > 43 && <span className={`w-full flex items-center gap-1.5 font-semibold ${large ? "text-sm" : "text-xs"}`}>
                {width > 110 && <Icon className={large ? "size-4 shrink-0" : "size-3.5 shrink-0"} />}
                <bdi className="truncate">{title(node)}</bdi>
              </span>}
              {height >= 58 && width > 48 && <span className="w-full flex items-baseline justify-between gap-1 tabular-nums">
                <span className={`font-semibold tracking-tight truncate ${large ? "text-lg" : "text-xs"}`}>{formatBytes(node.bytes)}</span>
                {width > 135 && <span className="text-[11px] opacity-90">{percent(node.bytes, active.bytes)}</span>}
              </span>}
            </button>;
          })}
          {!active.bytes && <div className="absolute inset-0 grid place-items-center rounded-2xl bg-zinc-950 text-zinc-400">
            {t(active.count ? "space.noBytes" : "space.empty")}
          </div>}
        </div>
        <div key={`${mode}-${metric}-${trail.map(n => n.key).join("/")}`} className="min-w-0 overflow-y-auto overscroll-contain divide-y divide-zinc-800 max-h-[27dvh] md:max-h-none md:h-[clamp(245px,43dvh,404px)]">
          {rows.slice(0,limit).map(node => {
            const Icon = node.file ? File : node.kind ? Layers : FolderOpen;
            return <button key={node.key} type="button" {...identify(node)}
              className={`flex cursor-pointer items-center w-full gap-2 px-2 py-2.5 text-left rounded-lg hover:bg-zinc-800/70 ${highlight === node.key ? "bg-zinc-800/80" : ""}`}>
              <Icon className="size-4 shrink-0 text-emerald-400" />
              <span className="min-w-0 flex-1">
                <bdi className="block truncate font-medium text-zinc-200">{title(node)}</bdi>
                <span className="block text-[10px] text-zinc-400 mt-1 truncate">{node.file ? folderPath(node.file.folder_id) : t("space.count", { count: node.count })}</span>
              </span>
              <span className="text-right tabular-nums shrink-0">{formatBytes(node.bytes)}
                <span className="block text-[10px] text-zinc-400 mt-1">{percent(node.bytes, active.bytes)}</span>
              </span>
              {node.file ? <LocateFixed className="size-3.5 shrink-0 text-zinc-400" /> : <ChevronRight className="size-3.5 shrink-0 text-zinc-500" />}
            </button>;
          })}
          {rows.length > limit && <button type="button" className={`w-full ${secondaryClass}`} onClick={() => setLimit(limit+60)}>
            {t("tools.more", { count: rows.length - limit })}
          </button>}
        </div>
      </div>
      <p className="text-zinc-400 text-[11px] leading-relaxed">{t(metric === "disk_size" ? "space.diskHint" : "space.originalHint")} {t("space.hint")}</p>
    </section>
  );
}

export function SpacePanel(props: Props) {
  const { t } = useI18n();
  const [generation, setGeneration] = useState(0);
  const [report, setReport] = useState<SpaceUsage>();
  const [failed, setFailed] = useState(false);
  const refresh = () => setGeneration(v => v + 1);
  useEffect(() => {
    let live = true;
    setFailed(false);
    setReport(undefined);
    void vaultApi.spaceUsage().then(data => { if (live) setReport(data); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [generation]);
  if (failed) return <div role="alert" className="flex items-center gap-2 py-5 text-xs text-amber-300">
    {t("space.failed")}<button type="button" onClick={refresh} className={secondaryClass}>{t("common.retry")}</button>
  </div>;
  if (!report) return <div role="status" className="flex justify-center gap-2 py-12 text-sm text-zinc-400">
    <Loader2 className="size-4 animate-spin" />{t("space.loading")}
  </div>;
  return <SpaceDashboard {...props} data={report} onRefresh={refresh} />;
}
