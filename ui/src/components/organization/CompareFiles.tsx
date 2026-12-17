import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowLeftRight, Check, FileQuestion, Loader2, LocateFixed, Trash2 } from "lucide-react";
import { vaultApi } from "../../api";
import { useI18n } from "../../i18n";
import { formatBytes, formatDate } from "../../utils";
import type { CompareFile, SameSizeGroup, SimilarReport } from "../../types";
import { useAppDialog } from "../AppDialog";
import type { ResultPosition } from "./duplicateReview";
import { MediaCover } from "../MediaCover";
import { textExcerpts, type TextExcerpt } from "./textComparison";
import { listClass, secondaryClass, type LocateFile, type PanelProps } from "./panel";

interface Props {
  folderPath: PanelProps["folderPath"];
  onLocate?: LocateFile;
  onTrash?: (file: CompareFile) => void;
  trashDisabled: boolean;
  position: ResultPosition;
  thumbnails: boolean;
}

export interface Comparison {
  left: CompareFile;
  right: CompareFile;
  score?: number;
}

function fullPath(path: Props["folderPath"], file: CompareFile) {
  return `${path(file.folder_id).replace(/\/$/, "")}/${file.name}`;
}

function exactSize(bytes: number) {
  return bytes < 1024 ? formatBytes(bytes) : `${formatBytes(bytes)} · ${bytes.toLocaleString()} B`;
}

export function FileActions({ file, onLocate, onTrash, trashDisabled }: Pick<Props, "onLocate" | "onTrash" | "trashDisabled"> & { file: CompareFile }) {
  const { t } = useI18n();
  return <div className="flex items-center shrink-0">
    {onLocate && <button type="button" className="inline-flex cursor-pointer p-2.5 rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-emerald-300"
      title={t("compare.locate")} aria-label={t("compare.locateFile", { name: file.name })} onClick={() => onLocate(file)}>
      <LocateFixed className="size-4" />
    </button>}
    {onTrash && <button type="button" disabled={trashDisabled}
      className="inline-flex cursor-pointer p-2.5 rounded-lg text-rose-400 hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-30 disabled:cursor-default"
      title={t("duplicates.trash")} aria-label={t("duplicates.trashFile", { name: file.name })} onClick={() => onTrash(file)}>
      <Trash2 className="size-4" />
    </button>}
  </div>;
}

export function useReviewScroll(position: ResultPosition) {
  const ref = useCallback((el: HTMLDivElement | null) => {
    if (el && position.scrollTop) el.scrollTop = position.scrollTop;
  }, [position]);
  return { ref, onScroll: (event: React.UIEvent<HTMLDivElement>) => { position.scrollTop = event.currentTarget.scrollTop; } };
}

export function useExpanded(position: ResultPosition, id: string) {
  const [limit, setLimit] = useState(() => position.expanded?.get(id) ?? 50);
  return [limit, () => {
    (position.expanded ??= new Map()).set(id, limit + 50);
    setLimit(limit + 50);
  }] as const;
}

function Preview({ file, text }: { file: CompareFile; text?: TextExcerpt }) {
  const { t } = useI18n();
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  const mediaFile = ["image", "video", "audio"].includes(file.kind);
  useEffect(() => {
    if (!mediaFile) return;
    let live = true;
    void vaultApi.getStreamUrl(file.id).then(url => {
      if (live) setSrc(url);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [file.id, mediaFile]);
  const unsupported = !mediaFile && file.kind !== "text";
  if (unsupported || failed || (file.kind === "text" && text === null)) return (
    <div className="flex flex-col items-center gap-2 p-5 text-center text-zinc-400">
      <FileQuestion className="size-6" />{t(unsupported ? "compare.unsupported" : "compare.failed")}
    </div>
  );
  if (file.kind === "text" && text) {
    const symbol = ({ "\n": "LF", "\r": "CR", "\t": "TAB", " ": "␣" } as Record<string, string>)[text.mark];
    return <div className="w-full min-w-0">
      <p className="p-2.5 text-zinc-400 text-[11px] flex flex-wrap gap-2">
        <span>{text.encoding}</span>
        {text.line && <span className="text-amber-300">{t("compare.change", { line: text.line })}</span>}
        {text.same && <span>{t("compare.sameText")}</span>}
        {(text.prefix || text.suffix) && <span>{t("compare.excerpt")}</span>}
        {text.lossy && <span>{t("compare.lossy")}</span>}
      </p>
      <pre tabIndex={0} className="overflow-auto max-h-[32dvh] whitespace-pre-wrap break-all leading-relaxed px-3 pb-3">
        {text.prefix && "…"}{text.before}{text.line && <mark className="bg-amber-300 text-zinc-950 rounded-sm px-0.5">
          {symbol ?? (text.mark || t("compare.end"))}
        </mark>}{symbol && text.mark !== " " && text.mark}{text.after}{text.suffix && "…"}
      </pre>
    </div>;
  }
  if (!src) return <Loader2 role="status" className="size-5 animate-spin text-emerald-400" />;
  const handleError = () => setFailed(true);
  const media = {
    src, onError: handleError, controls: true, controlsList: "nodownload noremoteplayback",
    disableRemotePlayback: true, preload: "metadata" as const, "aria-label": file.name,
  };
  if (file.kind === "image") return <img className="w-full h-[clamp(138px,30dvh,320px)] object-contain" src={src} alt={file.name} onError={handleError} />;
  if (file.kind === "audio") return <audio {...media} className="w-full min-w-0" />;
  return <video {...media} playsInline className="w-full h-[clamp(150px,30dvh,320px)] object-contain bg-black" />;
}

export function CompareView({ pair, folderPath, onLocate, onTrash, trashDisabled, onBack }: Props & { pair: Comparison; onBack: () => void }) {
  const { t } = useI18n();
  const { isDialogOpen } = useAppDialog();
  const [texts, setTexts] = useState<TextExcerpt[]>([]);
  useEffect(() => {
    if (pair.left.kind !== "text" && pair.right.kind !== "text") return;
    let live = true;
    const read = (file: CompareFile) => file.kind === "text"
      ? vaultApi.readTextFileWithMeta(file.id).catch(() => null) : null;
    void Promise.all([read(pair.left), read(pair.right)]).then(([left, right]) => {
      if (live) setTexts(textExcerpts(left, right));
    });
    return () => { live = false; };
  }, [pair]);
  useEffect(() => {
    if (isDialogOpen) return;
    const back = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || document.fullscreenElement) return;
      event.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", back, true);
    return () => window.removeEventListener("keydown", back, true);
  }, [onBack, isDialogOpen]);
  return <>
    <div className="flex gap-2 items-center flex-wrap justify-between shrink-0 text-xs">
      <button type="button" autoFocus className={secondaryClass} onClick={onBack}><ArrowLeft className="size-4" />{t("compare.back")}</button>
      <span className="text-zinc-300">{pair.score === undefined ? t("compare.different") : t("compare.score", { score: pair.score })}</span>
    </div>
    <div className="rv-compare-grid grid grid-cols-1 sm:grid-cols-2 auto-rows-max gap-3 text-xs min-h-44 overflow-y-auto overscroll-contain"
      onPlayCapture={e => {
        for (const player of e.currentTarget.querySelectorAll<HTMLMediaElement>("audio,video")) {
          if (player !== e.target && !player.paused) player.pause();
        }
      }}>
      {[pair.left, pair.right].map((file, i) => (
        <article key={file.id} className="rounded-xl border border-zinc-800 min-w-0 overflow-hidden">
          <div className="p-3 flex items-center gap-2">
            <span className="rounded-md bg-emerald-500/10 text-emerald-300 px-2 py-1 font-semibold">{i ? "B" : "A"}</span>
            <bdi className="min-w-0 break-all font-medium flex-1">{file.name}</bdi>
            <FileActions file={file} onLocate={onLocate} onTrash={onTrash} trashDisabled={trashDisabled} />
          </div>
          <div className="flex items-center justify-center min-h-24 bg-zinc-950"><Preview file={file} text={texts[i]} /></div>
          <div className="p-3 space-y-1.5 text-zinc-400 break-all">
            <p className="text-zinc-200 tabular-nums">{exactSize(file.size)}</p>
            <p>{file.mime_type} · {formatDate(file.created_at)}</p>
            <bdi className="block">{folderPath(file.folder_id)}</bdi>
          </div>
        </article>
      ))}
    </div>
    {pair.score !== undefined && <p className="text-[11px] text-zinc-400">{t(onTrash ? "compare.manual" : "tools.readOnly")}</p>}
  </>;
}

function Member({ file, folderPath, onLocate, onTrash, trashDisabled, thumbnails, badge, selected, onPick }: Props & {
  file: CompareFile; badge?: string; selected?: boolean; onPick?: () => void;
}) {
  const { t } = useI18n();
  const path = fullPath(folderPath, file);
  const contents = <>
    {onPick && <span className={`grid place-items-center size-4 rounded-full border shrink-0 ${selected ? "bg-emerald-500 border-emerald-500 text-zinc-950" : "border-zinc-600"}`}>
      {selected && <Check className="size-3.5" />}
    </span>}
    <MediaCover file={file} compact readOnly thumbnails={thumbnails} />
    <span className="min-w-0 flex-1">
      <bdi className="block break-all text-zinc-200 leading-relaxed">{path}</bdi>
      <span className="flex items-center gap-x-2 gap-y-1 flex-wrap text-zinc-400 text-[11px] tabular-nums">
        {badge && <span className="text-emerald-300">{badge}</span>}
        <span>{formatBytes(file.size)}</span><span>{formatDate(file.created_at)}</span>
      </span>
    </span>
  </>;
  const style = "flex w-full min-w-0 gap-2.5 items-center p-2 text-left rounded-lg [&>[data-media-cover]]:w-14 [&>[data-media-cover]]:h-10 sm:[&>[data-media-cover]]:w-[72px] sm:[&>[data-media-cover]]:h-12";
  return <div className="flex items-center min-w-0">
    {onPick ? <button type="button" className={`${style} cursor-pointer hover:bg-zinc-800 ${selected ? "bg-emerald-500/5" : ""}`}
      aria-pressed={!!selected} aria-label={t("compare.pick", { name: path })} onClick={onPick}>{contents}</button> :
      <div className={style}>{contents}</div>}
    <FileActions file={file} onLocate={onLocate} onTrash={onTrash} trashDisabled={trashDisabled} />
  </div>;
}

type ResultsProps = Props & { onCompare: (pair: Comparison, source: HTMLElement) => void };

function SameSize({ group, onCompare, ...props }: ResultsProps & { group: SameSizeGroup }) {
  const { t } = useI18n();
  const { versions, size } = group;
  const [picked, setPicked] = useState(() => versions.slice(0, 2).map((files, v) => ({ file: files[0], v })));
  const [limit, expand] = useExpanded(props.position, String(size));
  const total = versions.reduce((n, files) => n + files.length, group.unreadable.length);
  const entries = [];
  for (let v = 0; v < versions.length && entries.length < limit; v++) {
    for (const file of versions[v]) {
      if (entries.length >= limit) break;
      const selected = picked.some(p => p.file.id === file.id);
      entries.push(<Member key={file.id} {...props} file={{ ...file, size }} badge={t("compare.version", { n: v+1 })}
        selected={selected} onPick={versions.length < 2 ? undefined : () => {
          setPicked(old => {
            if (selected) return old.filter(p => p.v !== v);
            // Choosing a different copy of A should leave B in its original column.
            if (old.some(p => p.v === v)) return old.map(p => p.v === v ? { file, v } : p);
            return [...old.slice(-1), { file, v }];
          });
        }} />);
    }
  }
  for (const file of group.unreadable) {
    if (entries.length >= limit) break;
    entries.push(<Member key={file.id} {...props} file={{ ...file, size }} badge={t("compare.unknown")} />);
  }
  return <section className="px-2 sm:px-3 pb-2 space-y-1 text-xs">
    <div className="sticky top-0 z-10 bg-zinc-900 flex flex-wrap items-center justify-between gap-1 px-2 py-2.5 -mx-2 sm:-mx-3 sm:px-5 border-b border-zinc-800">
      <div>
        <h4 className="font-medium text-zinc-200 tabular-nums">{exactSize(size)}
          {picked.length === 2 && versions.length > 2 && <span className="ml-2 text-emerald-300 text-[11px]">
            {picked.map(p => t("compare.version", { n: p.v + 1 })).join(" ↔ ")}
          </span>}
        </h4>
        <p className="text-[11px] text-zinc-400 mt-1">{t("compare.versions", { count: total, versions: versions.length })}</p>
      </div>
      {versions.length >= 2 && <button type="button" className={secondaryClass} disabled={picked.length !== 2}
        onClick={event => onCompare({ left: { ...picked[0].file, size }, right: { ...picked[1].file, size } }, event.currentTarget)}>
        <ArrowLeftRight className="size-3.5" />{t("compare.open")}
      </button>}
    </div>
    {entries}
    {total > limit && <button type="button" className={secondaryClass} onClick={expand}>{t("tools.more", { count: total-limit })}</button>}
  </section>;
}

export function ReviewResults({ groups, similar, ...props }: ResultsProps & {
  groups?: SameSizeGroup[]; similar?: SimilarReport;
}) {
  const { t } = useI18n();
  const { position } = props;
  const scroll = useReviewScroll(position);
  const [limit, setLimit] = useState(position.limit ?? 25);
  const [requested, setFilter] = useState(position.filter ?? "all");
  const categories = useMemo(() => {
    const pairs = similar?.pairs ?? [];
    return (["image", "video", "audio", "text"] as const)
      .map(kind => ({ kind, count: pairs.filter(p => p.left.kind === kind).length }))
      .filter(c => c.count > 0);
  }, [similar]);
  const filters = [
    { kind: "all" as const, count: similar?.pairs.length ?? 0 },
    ...(categories.length > 1 ? categories : []),
    ...(similar?.skipped.length ? [{ kind: "skipped" as const, count: similar.skipped.length }] : []),
  ];
  const filter = filters.some(f => f.kind === requested) ? requested : "all";
  const matches = filter === "all" ? similar?.pairs : similar?.pairs.filter(p => p.left.kind === filter);
  const skipped = filter === "skipped" ? similar?.skipped : undefined;
  const count = groups?.length ?? skipped?.length ?? matches?.length ?? 0;
  return <>
    {similar ? <div className="space-y-1 shrink-0 text-xs leading-relaxed">
      <p className="text-zinc-300">{t("compare.analyzed", { count: similar.analyzed, skipped: similar.skipped.length })}</p>
      {props.onTrash && <p className="text-zinc-400">{t("compare.manual")}</p>}
      {filters.length > 1 && <div className="flex flex-wrap gap-1 pt-1" role="group" aria-label={t("compare.filter")}>
        {filters.map(({ kind, count: n }) => (
          <button key={kind} type="button" aria-pressed={kind === filter}
            onClick={() => {
              position.filter = kind;
              position.limit = 25;
              position.scrollTop = 0;
              setFilter(kind);
              setLimit(25);
            }}
            className={`inline-flex gap-1 items-center rounded-lg cursor-pointer py-1.5 px-2 ${kind === filter
              ? "bg-emerald-500/10 text-emerald-300" : "bg-zinc-800/60 text-zinc-300 hover:bg-zinc-800"}`}>
            {kind === "all" || kind === "skipped" ? t(`compare.${kind}`) : t(`kind.${kind}`)}
            <span className="tabular-nums text-[11px]">{n}</span>
          </button>
        ))}
      </div>}
      {similar.limited && <p role="alert" className="text-amber-300">{t("compare.limited")}</p>}
    </div> : <p className="text-xs text-zinc-400 leading-relaxed shrink-0">{t("compare.sizeHint")}</p>}
    {count === 0 ? <p className="text-zinc-400 text-center text-sm p-6">{t(similar ? "compare.noSimilar" : "compare.noSize")}</p> :
      <div key={filter} {...scroll} className={`${listClass} rv-review-list basis-[min(50dvh,510px)]`}>
        {skipped?.slice(0, limit).map(({ file, reason }) => (
          <div className="p-1 text-xs" key={file.id}>
            <Member file={file} {...props} thumbnails={props.thumbnails && !!file.thumb_blob_id} badge={t(`compare.skip.${reason}`)} />
          </div>
        ))}
        {groups?.slice(0, limit).map(g => <SameSize key={g.size} group={g} {...props} />)}
        {matches?.slice(0, limit).map(pair => (
          <section key={pair.left.id+"-"+pair.right.id} className="p-2 sm:p-3 text-xs">
            <div className="flex flex-wrap items-center gap-2 mb-1 px-2">
              <span className="px-2 py-1 tabular-nums font-semibold rounded-lg bg-amber-400/10 text-amber-300">
                {t("compare.score", { score: pair.score })}
              </span>
              <span className="text-zinc-400 grow order-last min-[420px]:order-none max-[419px]:w-full">{t(`compare.${pair.left.kind === "pdf" || pair.left.kind === "other" ? "other" : pair.left.kind}`)}</span>
              <button type="button" onClick={event => props.onCompare(pair, event.currentTarget)} className={`ml-auto ${secondaryClass}`}>
                <ArrowLeftRight className="size-3.5" />{t("compare.open")}
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-1">
              <Member file={pair.left} {...props} />
              <Member file={pair.right} {...props} />
            </div>
          </section>
        ))}
        {count > limit && <button type="button" className={`w-full ${secondaryClass}`} onClick={() => { position.limit = limit + 25; setLimit(limit + 25); }}>{t("tools.more", { count: count-limit })}</button>}
      </div>}
  </>;
}
