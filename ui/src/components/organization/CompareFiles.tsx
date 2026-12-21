import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, FileQuestion, Loader2, LocateFixed, Trash2 } from "lucide-react";
import { vaultApi } from "../../api";
import { useI18n } from "../../i18n";
import { formatBytes, formatDate } from "../../utils";
import type { CompareFile } from "../../types";
import { useAppDialog } from "../AppDialog";
import type { ResultPosition } from "./duplicateReview";
import type { ReviewSelection } from "./reviewSelection";
import { textExcerpts, type TextExcerpt } from "./textComparison";
import { secondaryClass, type LocateFile, type PanelProps } from "./panel";

export interface ReviewProps {
  selection?: ReviewSelection;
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

export function fullPath(path: ReviewProps["folderPath"], file: CompareFile) {
  return `${path(file.folder_id).replace(/\/$/, "")}/${file.name}`;
}

export function exactSize(bytes: number) {
  return bytes < 1024 ? formatBytes(bytes) : `${formatBytes(bytes)} · ${bytes.toLocaleString()} B`;
}

export function FileActions({ file, onLocate, onTrash, trashDisabled }: Pick<ReviewProps, "onLocate" | "onTrash" | "trashDisabled"> & { file: CompareFile }) {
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

export function SelectionBox({ selection, file, folderPath, trashDisabled }: Pick<ReviewProps,
  "selection" | "folderPath" | "trashDisabled"> & { file: CompareFile }) {
  const { t } = useI18n();
  if (!selection) return null;
  const keep = selection.keep.has(file.id);
  return (
    <input type="checkbox" checked={selection.files.has(file.id)} disabled={trashDisabled || keep}
      aria-label={fullPath(folderPath, file)} title={t(keep ? "duplicates.keep" : "duplicates.mark")}
      onChange={() => selection.toggle(file)}
      className="size-4 shrink-0 cursor-pointer disabled:cursor-default accent-rose-500" />
  );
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

export function CompareView({ pair, selection, folderPath, onLocate, onTrash, trashDisabled, onBack }: ReviewProps & { pair: Comparison; onBack: () => void }) {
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
    <div className="rv-compare-grid grid grid-cols-1 @min-[640px]:grid-cols-2 auto-rows-max gap-3 text-xs min-h-44 overflow-y-auto overscroll-contain"
      onPlayCapture={e => {
        for (const player of e.currentTarget.querySelectorAll<HTMLMediaElement>("audio,video")) {
          if (player !== e.target && !player.paused) player.pause();
        }
      }}>
      {[pair.left, pair.right].map((file, i) => (
        <article key={file.id} className="rounded-xl border border-zinc-800 min-w-0 overflow-hidden">
          <div className="p-3 flex items-center gap-2">
            <SelectionBox selection={selection} file={file} folderPath={folderPath} trashDisabled={trashDisabled} />
            <span className="rounded-md bg-emerald-500/10 text-emerald-300 px-2 py-1 font-semibold">{i ? "B" : "A"}</span>
            <bdi className="min-w-0 break-all font-medium flex-1">{file.name}</bdi>
            <FileActions file={file} onLocate={onLocate} onTrash={onTrash} trashDisabled={trashDisabled || !!selection?.keep.has(file.id)} />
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
