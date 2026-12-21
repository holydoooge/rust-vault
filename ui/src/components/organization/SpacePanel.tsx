import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft, ChevronRight, File, FolderOpen, HardDrive, Layers,
  Loader2, LocateFixed, RefreshCw, Trash2,
} from "lucide-react";
import { vaultApi } from "../../api";
import { useI18n } from "../../i18n";
import { formatBytes } from "../../utils";
import type { FileKind, SpaceUsage } from "../../types";
import { secondaryClass, type LocateFile, type PanelProps } from "./panel";
import {
  buildSpaceTree, followSteps, kindBreakdown, type SpaceMetric, type SpaceMode, type SpaceNode, type SpaceStep,
} from "./spaceMap";
import { SpaceTreemap, spacePalette } from "./SpaceTreemap";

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
  const [hover, setHover] = useState<SpaceNode[]>();
  const [pinned, setPinned] = useState<SpaceNode[]>();
  const [limit, setLimit] = useState(60);
  const root = useMemo(() => buildSpaceTree(data, metric, mode), [data, metric, mode]);
  const trail = useMemo(() => followSteps(root, steps), [root, steps]);
  const active = trail.at(-1) ?? root;
  const rows = active.children;
  const kindName = useCallback((kind: FileKind) => kind === "pdf" ? "PDF" : t(`kind.${kind}`), [t]);
  const title = useCallback((n: SpaceNode) => n.key === "rest" ? t("space.remainder", { count: n.children.length })
    : n.key === "root" ? t("space.root")
    : n.kind ? kindName(n.kind) : n.name, [t, kindName]);
  const types = useMemo(() => kindBreakdown(active), [active]);
  const focus = hover ?? pinned;
  const detail = focus?.at(-1) ?? active;
  const path = (n: SpaceNode) => n.file ? `${folderPath(n.file.folder_id).replace(/\/$/, "")}/${n.name}`
    : n.key.startsWith("folder-") ? folderPath(n.key.slice(7)) : title(n);
  const go = (next: SpaceStep[]) => {
    setSteps(next.map(({ key, range }) => ({ key, range })));
    setHover(undefined);
    setPinned(undefined);
    setLimit(60);
  };
  const select = (childPath: SpaceNode[]) => {
    if (childPath.at(-1)?.file) setPinned(childPath);
    else go([...trail, ...childPath]);
  };
  const locate = detail.file;
  return (
    <section className="flex flex-col gap-2 @min-[620px]:gap-3 min-w-0 text-xs shrink-0 @min-[720px]:flex-1 @min-[720px]:min-h-0" aria-label={t("space.title")}>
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
              onClick={() => {
                if (metric === m) return;
                setMetric(m);
                const range = steps.findIndex(step => step.range);
                go(range < 0 ? steps : steps.slice(0, range));
              }}>{t(`space.${m}`)}</button>)}
          </div>
          <button type="button" onClick={onRefresh} className="p-2 text-zinc-400 hover:text-emerald-300 cursor-pointer"
            title={t("common.refresh")} aria-label={t("common.refresh")}><RefreshCw className="size-4" /></button>
        </div>
      </div>
      {!!data.missing_blobs && <p role="alert" className="text-amber-300">{t("space.missing", { count: data.missing_blobs })}</p>}
      <div className="flex flex-wrap gap-x-3 gap-y-1 items-center justify-between border-t border-zinc-800 pt-2.5">
        <nav className="flex min-w-0 max-w-full gap-1 items-center" aria-label={t("space.folders")}>
          <button type="button" disabled={!trail.length} onClick={() => go(trail.slice(0,-1))}
            className="p-1 text-zinc-300 disabled:opacity-30 cursor-pointer" aria-label={t("space.up")}><ArrowLeft className="size-4" /></button>
          <button type="button" onClick={() => go([])} className="shrink-0 cursor-pointer hover:text-emerald-300">{t("space.root")}</button>
          {trail.length > 3 && <span className="text-zinc-500"> / … </span>}
          {trail.slice(-3).map((entry, i, shown) => (
            <span key={i} className="flex min-w-0 items-center gap-1">
              <ChevronRight className="size-3.5 shrink-0 text-zinc-500" />
              <button type="button" title={title(entry)} onClick={() => go(trail.slice(0, trail.length - shown.length + i + 1))}
                className="font-medium truncate max-w-36 cursor-pointer hover:text-emerald-300"><bdi>{title(entry)}</bdi></button>
            </span>
          ))}
          {!!trail.length && <span className="text-emerald-300 shrink-0 tabular-nums">{formatBytes(active.bytes)}</span>}
        </nav>
        <div className="flex gap-1">
          {(["folders", "kinds", "files"] as const).map(m => <button type="button" key={m} aria-pressed={mode === m}
            className={`px-2 py-1.5 cursor-pointer rounded-lg ${mode === m ? "text-emerald-300 bg-emerald-500/10 font-medium" : "text-zinc-400 hover:text-zinc-200"}`}
            onClick={() => { if (mode !== m) { setMode(m); go([]); } }}>{t(`space.${m}`)}</button>)}
        </div>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 items-center text-[11px] text-zinc-400">
        {types.map(([kind, bytes]) => <span className="inline-flex items-center gap-1.5 tabular-nums" key={kind}>
          <span className="size-2.5 rounded-[3px]" style={{ backgroundColor: spacePalette[kind] }} />
          <span className="font-medium text-zinc-200">{kindName(kind)}</span>
          {percent(bytes, active.bytes)}
        </span>)}
        <span className="@min-[720px]:ml-auto">{t("space.hint")}</span>
      </div>
      <div className="grid grid-cols-1 @min-[720px]:grid-cols-[minmax(0,1fr)_clamp(232px,24cqw,310px)] gap-3 @min-[720px]:grid-rows-[minmax(0,1fr)] @min-[720px]:flex-1 @min-[720px]:min-h-[285px]">
        <div className="min-w-0 min-h-0 flex flex-col">
          <SpaceTreemap active={active} title={title} highlight={focus?.at(-1)} onHover={setHover} onSelect={select} />
          <div className="flex items-center gap-2 px-1 min-w-0 min-h-10 tabular-nums text-zinc-300">
            {!focus ? <span className="text-[11px] text-zinc-400 leading-snug">{t("space.inspect")}</span> : <>
              {detail.file ? <File className="size-4 shrink-0" style={{ color: spacePalette[detail.file.kind] }} />
                : <FolderOpen className="size-4 text-emerald-400 shrink-0" />}
              <bdi className="flex-1 break-all py-1 sm:truncate font-medium" title={path(detail)}>{path(detail)}</bdi>
              {!detail.file && <span className="hidden sm:block text-zinc-400">{t("space.count", { count: detail.count })}</span>}
              <span className="font-semibold shrink-0">{formatBytes(detail.bytes)}</span>
              <span className="text-zinc-400 shrink-0">{percent(detail.bytes, active.bytes)}</span>
              {locate && onLocate && <button type="button" onClick={() => onLocate(locate)}
                aria-label={t("compare.locateFile", { name: locate.name })} title={t("compare.locate")}
                className="inline-flex gap-1.5 items-center p-1.5 rounded-lg cursor-pointer text-emerald-300 bg-emerald-500/10">
                <LocateFixed className="size-4" /><span className="hidden sm:block">{t("compare.locate")}</span>
              </button>}
            </>}
          </div>
        </div>
        <div key={`${mode}-${metric}-${trail.map(n => n.key).join("/")}`} className="min-w-0 overflow-y-auto overscroll-contain divide-y divide-zinc-800 max-h-[31dvh] @min-[720px]:max-h-none @min-[720px]:mb-10 @min-[720px]:min-h-0">
          {rows.slice(0,limit).map(node => {
            const Icon = node.file ? File : node.kind ? Layers : FolderOpen;
            return <button key={node.key} type="button"
              onPointerEnter={() => setHover([node])} onPointerLeave={() => setHover(undefined)}
              onFocus={() => setHover([node])} onBlur={() => setHover(undefined)}
              title={`${path(node)} · ${formatBytes(node.bytes)} · ${percent(node.bytes, active.bytes)}`}
              onClick={() => node.file ? onLocate?.(node.file) : go([...trail, node])}
              className={`flex cursor-pointer items-center w-full gap-2 px-2 py-2.5 text-left rounded-lg hover:bg-zinc-800/70 ${focus?.[0] === node ? "bg-emerald-500/10" : ""}`}>
              <Icon className="size-4 shrink-0 text-emerald-400" style={{ color: node.file ? spacePalette[node.file.kind] : node.kind && spacePalette[node.kind] }} />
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
      <p className="text-zinc-400 text-[11px] leading-relaxed">{t(metric === "disk_size" ? "space.diskHint" : "space.originalHint")}</p>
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
