import { useMemo } from "react";
import { buildFolderMoveOptions } from "../../folderPaths";
import { useI18n } from "../../i18n";
import type { FolderEntry } from "../../types";

export type LocateFile = (file: { id: string; folder_id: string | null }) => void;

export function useFolderPath(allFolders: FolderEntry[]) {
  const { t } = useI18n();
  const missing = t("modal.moveMissingParent");
  return useMemo(() => {
    // Most visits only change preferences or find no matches.
    let paths: Map<string, string> | undefined;
    return (id: string | null) => {
      if (id === null) return "/";
      paths ??= new Map(buildFolderMoveOptions(allFolders, missing).map((o) =>
        [o.folder.id, o.shortId ? `${o.fullPath} ${o.shortId}` : o.fullPath]));
      return paths.get(id) ?? `/${missing}`;
    };
  }, [allFolders, missing]);
}

export interface PanelProps {
  readOnly: boolean;
  folderPath: (id: string | null) => string;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onChanged: (message: string) => void;
}

export const actionClass = "shrink-0 inline-flex gap-1.5 items-center justify-center px-3 py-2 rounded-xl bg-emerald-500 text-zinc-950 text-xs font-semibold hover:bg-emerald-400 cursor-pointer disabled:opacity-45 disabled:cursor-default";
export const secondaryClass = "shrink-0 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-zinc-800 text-zinc-200 text-xs hover:bg-zinc-700 cursor-pointer disabled:opacity-45 disabled:cursor-default";
export const footerClass = "shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 pt-3 text-xs text-zinc-400";
export const listClass = "min-h-14 flex-1 overflow-y-auto overscroll-contain divide-y divide-zinc-800 rounded-xl border border-zinc-800 bg-zinc-950/50";
