import { useEffect, useId, useMemo, useState } from "react";
import { Copy, Files, FolderSearch, LayoutGrid, Pencil, SlidersHorizontal, X } from "lucide-react";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { useI18n } from "../../i18n";
import { buildFolderMoveOptions } from "../../folderPaths";
import type { FolderEntry, RenameChange } from "../../types";
import { useAppDialog } from "../AppDialog";
import { BrowsingPreferences, type PreferenceProps } from "../BrowsingPreferences";
import { RenamePanel } from "./RenamePanel";
import type { DuplicateSession } from "./duplicateReview";
import { DuplicatePanel } from "./DuplicatePanel";
import { SpacePanel } from "./SpacePanel";
import type { LocateFile } from "./panel";

export type FileToolsRequest = { type: "tools" } | { type: "rename"; entries: RenameChange[] };

interface Props extends PreferenceProps {
  request: FileToolsRequest;
  duplicateSession?: DuplicateSession;
  onScanChanged?: (message: string) => void;
  allFolders: FolderEntry[];
  readOnly: boolean;
  onClose: () => void;
  onLocate?: LocateFile;
  onChanged: (message: string) => void;
}

const tabs = [
  { id: "duplicates", label: "duplicates.title", icon: Copy },
  { id: "space", label: "space.title", icon: LayoutGrid },
  { id: "repair", label: "repair.title", icon: Files },
  { id: "display", label: "display.title", icon: SlidersHorizontal },
] as const;

export function FileToolsModal({ request, allFolders, readOnly, onClose, onChanged, onLocate, duplicateSession, onScanChanged, ...prefs }: Props) {
  const { t, locale } = useI18n();
  const { isDialogOpen } = useAppDialog();
  const titleId = useId();
  const modal = useDialogFocus(true, isDialogOpen);
  const [tab, setTab] = useState<(typeof tabs)[number]["id"]>("duplicates");
  const [busy, setBusy] = useState(false);
  const missing = t("modal.moveMissingParent");
  const folderPath = useMemo(() => {
    // Most visits only change preferences or find no matches.
    let paths: Map<string, string> | undefined;
    return (id: string | null) => {
      if (id === null) return "/";
      paths ??= new Map(buildFolderMoveOptions(allFolders, missing).map((o) =>
        [o.folder.id, o.shortId ? `${o.fullPath} ${o.shortId}` : o.fullPath]));
      return paths.get(id) ?? `/${missing}`;
    };
  }, [allFolders, missing]);

  useEffect(() => {
    if (isDialogOpen) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [isDialogOpen, busy, onClose]);
  const props = { readOnly, folderPath, busy, setBusy, onChanged };
  const Icon = request.type === "rename" ? Pencil : FolderSearch;
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-2 sm:p-5 bg-black/65 backdrop-blur-sm"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="dialog" ref={modal} aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
        className={`rv-file-tools flex flex-col w-full min-w-0 ${request.type === "tools" && tab === "space" ? "max-w-[1400px]" : request.type === "tools" && tab === "duplicates" ? "max-w-[910px]" : "max-w-2xl"} max-h-[95dvh] gap-3 p-3 sm:p-5 rounded-2xl bg-zinc-900 border border-zinc-800 shadow-2xl text-zinc-100 outline-none overflow-y-auto`}>
        <div className="flex items-center justify-between shrink-0">
          <h3 id={titleId} className="flex items-center gap-2 font-semibold text-sm">
            <Icon className="size-4 text-emerald-400" />
            {t(request.type === "rename" ? "rename.batch" : "tools.title")}
          </h3>
          <button type="button" disabled={busy} aria-label={t("common.close")} onClick={onClose}
            className="rounded-lg p-2 text-zinc-400 hover:text-zinc-50 hover:bg-zinc-800 cursor-pointer disabled:opacity-30">
            <X className="size-4" />
          </button>
        </div>
        {request.type === "rename" ? (
          <RenamePanel {...props} entries={request.entries} />
        ) : (
          <>
            <div className={`grid shrink-0 bg-zinc-950/60 rounded-xl p-1 gap-0.5 ${
              locale === "zh-CN" ? "grid-cols-4" : "grid-cols-2 min-[480px]:grid-cols-4"
            }`}>
              {tabs.map(({ id, label, icon: TabIcon }) => (
                <button key={label} type="button" disabled={busy} aria-pressed={tab === id} onClick={() => setTab(id)}
                  className={`flex items-center justify-center gap-1.5 px-1 py-2 rounded-lg text-xs cursor-pointer ${
                    tab === id ? "bg-zinc-800 text-emerald-300 shadow-sm" : "text-zinc-400 hover:text-zinc-100"
                  }`}>
                  <TabIcon className="hidden sm:block size-3.5" />
                  {t(label)}
                </button>
              ))}
            </div>
            <DuplicatePanel {...props} session={duplicateSession} onChanged={onScanChanged ?? onChanged}
              visible={tab === "duplicates"} thumbnails={prefs.library.fileThumbnails} onLocate={onLocate} />
            {tab === "space" && <SpacePanel folderPath={folderPath} onLocate={onLocate} />}
            {tab === "repair" && <RenamePanel {...props} />}
            {tab === "display" && <BrowsingPreferences {...prefs} />}
          </>
        )}
      </div>
    </div>
  );
}
