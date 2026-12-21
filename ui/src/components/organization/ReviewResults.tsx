import { useMemo, useState } from "react";
import { ArrowLeftRight } from "lucide-react";
import { useI18n } from "../../i18n";
import type { CompareFile, DuplicateReport, FileKind, SameSizeGroup, SimilarReport } from "../../types";
import { formatBytes, formatDate } from "../../utils";
import { MediaCover } from "../MediaCover";
import { exactSize, FileActions, fullPath, SelectionBox, useExpanded, useReviewScroll,
  type Comparison, type ReviewProps } from "./CompareFiles";
import { listClass, secondaryClass } from "./panel";
import type { ResultTab } from "./duplicateReview";
import { kinds, reviewRows } from "./reviewFilters";

type ResultsProps = ReviewProps & { onCompare: (pair: Comparison, source: HTMLElement) => void };

function Member({ file, badge, slot, onPick, exact, ...props }: ReviewProps & {
  file: CompareFile; badge?: string; slot?: "A" | "B"; onPick?: () => void; exact?: boolean;
}) {
  const { t } = useI18n();
  const { selection, folderPath, onLocate, onTrash, trashDisabled, thumbnails } = props;
  const path = fullPath(folderPath, file);
  const checked = selection?.files.has(file.id);
  const keep = selection?.keep.has(file.id);
  const contents = <>
    {onPick && <span aria-hidden className={`grid place-items-center size-4 rounded-full border shrink-0 text-[10px] font-bold ${
      slot ? "bg-emerald-500 border-emerald-500 text-zinc-950" : "border-zinc-600"
    }`}>{slot}</span>}
    <MediaCover file={file} compact readOnly thumbnails={thumbnails} />
    <span className="min-w-0 flex-1">
      <bdi className="block break-all text-zinc-200 leading-relaxed">{path}</bdi>
      <span className="flex items-center gap-x-2 gap-y-1 flex-wrap text-zinc-400 text-[11px] tabular-nums">
        {badge && <span className="text-emerald-300">{badge}</span>}
        {!exact && <span>{formatBytes(file.size)}</span>}
        <span>{formatDate(file.created_at)}</span>
        {exact && <span>#{file.id.slice(0, 8)}</span>}
        {keep && <span className="text-emerald-400">{t("duplicates.keep")}</span>}
      </span>
    </span>
  </>;
  const box = <SelectionBox file={file} {...props} />;
  const style = `flex min-w-0 flex-1 gap-1.5 sm:gap-2.5 items-center px-1 sm:px-2 py-2 text-left rounded-lg
    [&>[data-media-cover]]:w-10 [&>[data-media-cover]]:h-8 min-[400px]:[&>[data-media-cover]]:w-14
    min-[400px]:[&>[data-media-cover]]:h-10 sm:[&>[data-media-cover]]:w-[72px] sm:[&>[data-media-cover]]:h-12`;
  return <div className={`flex items-center min-w-0 rounded-lg ${checked ? "bg-rose-500/10" : keep ? "bg-emerald-500/5" : ""}`}>
    {onPick ? <>
      {selection && <label className="p-2 inline-flex items-center cursor-pointer self-stretch">{box}</label>}
      <button type="button" className={`${style} cursor-pointer hover:bg-zinc-800 ${slot ? "bg-emerald-500/5" : ""}`}
        aria-pressed={!!slot} aria-label={t("compare.pick", { name: path })} onClick={onPick}>{contents}</button>
    </> : selection ? (
      <label className={`${style} ${keep || trashDisabled ? "" : "cursor-pointer hover:bg-zinc-800/50"}`}>{box}{contents}</label>
    ) : <div className={style}>{contents}</div>}
    <FileActions file={file} onLocate={onLocate} onTrash={onTrash} trashDisabled={!!keep || trashDisabled} />
  </div>;
}

function ExactGroup({ group, ...props }: ReviewProps & { group: DuplicateReport["groups"][number] }) {
  const { t } = useI18n();
  const { files, size } = group;
  const [limit, expand] = useExpanded(props.position, files[0].id);
  return (
    <section className="px-2 sm:px-3 py-2 space-y-1 text-xs">
      <h4 className="flex flex-wrap gap-1 items-center justify-between py-1 font-medium">
        <span>{t("duplicates.group", { count: files.length, size: formatBytes(size) })}</span>
        <span className="text-emerald-400">{t("duplicates.saving", { size: formatBytes((files.length - 1) * size) })}</span>
      </h4>
      {files.slice(0, limit).map(file => <Member key={file.id} {...props} file={{ ...file, size }} exact />)}
      {files.length > limit && <button type="button" className={secondaryClass} onClick={expand}>
        {t("tools.more", { count: files.length - limit })}
      </button>}
    </section>
  );
}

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
      const slot = picked.findIndex(p => p.file.id === file.id);
      entries.push(<Member key={file.id} {...props} file={{ ...file, size }} badge={t("compare.version", { n: v+1 })}
        slot={slot === 0 ? "A" : slot === 1 ? "B" : undefined} onPick={versions.length < 2 ? undefined : () => {
          setPicked(old => {
            if (slot >= 0) return old.filter(p => p.v !== v);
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

function SimilarPair({ pair, ...props }: ResultsProps & { pair: SimilarReport["pairs"][number] }) {
  const { t } = useI18n();
  const kind = pair.left.kind === "pdf" ? "other" : pair.left.kind;
  return (
    <section className="p-2 sm:p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2 mb-1 px-2">
        <span className="px-2 py-1 tabular-nums font-semibold rounded-lg bg-amber-400/10 text-amber-300">
          {t("compare.score", { score: pair.score })}
        </span>
        <span className="text-zinc-400 grow order-last min-[420px]:order-none max-[419px]:w-full">{t(`compare.${kind}`)}</span>
        <button type="button" onClick={event => props.onCompare(pair, event.currentTarget)} className={`ml-auto ${secondaryClass}`}>
          <ArrowLeftRight className="size-3.5" />{t("compare.open")}
        </button>
      </div>
      <div className="grid grid-cols-1 @min-[768px]:grid-cols-2 gap-1">
        <Member file={pair.left} {...props} />
        <Member file={pair.right} {...props} />
      </div>
    </section>
  );
}

function chipStyle(active: boolean) {
  return `inline-flex gap-1.5 items-center rounded-lg cursor-pointer py-1.5 px-2.5 ${active
    ? "bg-emerald-500/10 text-emerald-300 font-medium" : "bg-zinc-800/60 text-zinc-300 hover:bg-zinc-800"}`;
}

export function ReviewResults({ report, tab, ...props }: ResultsProps & {
  report: DuplicateReport; tab: ResultTab;
}) {
  const { t } = useI18n();
  const { position, selection } = props;
  const scroll = useReviewScroll(position);
  const similar = tab === "similar" ? report.similar : null;
  const pageSize = tab === "exact" ? 50 : 25;
  const [limit, setLimit] = useState(position.limit ?? pageSize);
  const [requested, setFilter] = useState(position.filter ?? "all");
  const [showSkipped, setSkipped] = useState(position.skipped ?? false);
  const skipped = !!similar?.skipped.length && (showSkipped || !similar.pairs.length);
  const { all, byKind, mixed } = useMemo(() => reviewRows(report, tab, skipped), [report, tab, skipped]);
  const filter = requested !== "all" && byKind.has(requested) ? requested : "all";
  const rows = filter === "all" ? all : byKind.get(filter)!;
  const choose = (kind: FileKind | "all", skip = skipped) => {
    if (filter === kind && skipped === skip) return;
    // Never include hidden choices in a later cleanup.
    selection?.clear();
    position.filter = kind;
    position.skipped = skip;
    position.limit = pageSize;
    position.scrollTop = 0;
    setFilter(kind);
    setSkipped(skip);
    setLimit(pageSize);
  };

  return <>
    <div className="space-y-1 shrink-0 text-xs leading-relaxed text-zinc-400">
      {tab === "exact" && !!all.length && <p>{t(selection ? "duplicates.select" : "tools.readOnly")}</p>}
      {tab === "sizes" && <p>{t("compare.sizeHint")}{selection && <> {t("compare.sizeCleanup")}</>}</p>}
      {similar && <>
        <p>
          {t("compare.analyzed", { count: similar.analyzed, skipped: similar.skipped.length })}
          {selection && !skipped && <> {t("compare.manual")}</>}
        </p>
        {similar.limited && <p role="alert" className="text-amber-300">{t("compare.limited")}</p>}
      </>}
      {!!all.length && <div className="flex flex-wrap gap-2 justify-between items-center pt-1">
        <div className="flex flex-wrap gap-1" role="group" aria-label={t(similar ? "compare.filter" : "compare.typeFilter")}>
          {(["all", ...kinds] as const).map(kind => {
            const count = kind === "all" ? all.length : byKind.get(kind)?.length;
            if (!count) return null;
            return (
              <button key={kind} type="button" aria-pressed={kind === filter}
                onClick={() => choose(kind)} className={chipStyle(kind === filter)}>
                {kind === "all" ? t("compare.all") : kind === "pdf" ? "PDF" : t(`kind.${kind}`)}
                <span className="tabular-nums text-[11px]">{count}</span>
              </button>
            );
          })}
        </div>
        {!!similar?.skipped.length && <div className="flex flex-wrap gap-1" role="group" aria-label={t("compare.status")}>
          {!!similar.pairs.length && <button type="button" aria-pressed={!skipped} onClick={() => choose("all", false)}
            className={chipStyle(!skipped)}>{t("compare.matches")} {similar.pairs.length}</button>}
          <button type="button" aria-pressed={skipped} onClick={() => choose("all", true)}
            className={chipStyle(skipped)}>{t("compare.skipped")} {similar.skipped.length}</button>
        </div>}
      </div>}
      {mixed && filter !== "all" && <p className="text-[11px]">{t("compare.mixed")}</p>}
    </div>
    {!rows.length ? <p className="text-zinc-400 text-center text-sm p-6">
      {t(tab === "similar" ? "compare.noSimilar" : tab === "sizes" ? "compare.noSize" : "duplicates.noMatches")}
    </p> : (
      <div key={`${filter}-${skipped}`} {...scroll} className={`${listClass} rv-review-list`}>
        {rows.slice(0, limit).map(row => {
          switch (row.type) {
            case "exact": return <ExactGroup key={row.group.files[0].id} group={row.group} {...props} />;
            case "sizes": return <SameSize key={row.group.size} group={row.group} {...props} />;
            case "similar": return <SimilarPair key={row.pair.left.id+"-"+row.pair.right.id} pair={row.pair} {...props} />;
            case "skipped": return (
              <div key={row.entry.file.id} className="p-1 text-xs">
                <Member {...props} file={row.entry.file} thumbnails={props.thumbnails && !!row.entry.file.thumb_blob_id}
                  badge={t(`compare.skip.${row.entry.reason}`)} />
              </div>
            );
          }
        })}
        {rows.length > limit && <button type="button" className={`w-full ${secondaryClass}`} onClick={() => {
          position.limit = limit + pageSize;
          setLimit(limit + pageSize);
        }}>{t("tools.more", { count: rows.length - limit })}</button>}
      </div>
    )}
  </>;
}
