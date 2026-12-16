import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, Folder, HardDrive, Search, X } from "lucide-react";
import type { FileEntry, FolderEntry } from "../types";
import { useI18n } from "../i18n";
import {
  buildFolderMoveOptions,
  dedupeFilesById,
  filterFolderMoveOptions,
  type FolderMoveOption,
} from "../folderPaths";

interface MoveFilesModalProps {
  files: FileEntry[];
  allFolders: FolderEntry[];
  submitting?: boolean;
  onSelectTarget: (targetFolderId: string | null) => void | Promise<void>;
  onClose: () => void;
}

interface RenderTargetItem {
  key: string;
  targetFolderId: string | null;
  option?: FolderMoveOption;
}

export const MoveFilesModal: React.FC<MoveFilesModalProps> = ({
  files,
  allFolders,
  submitting = false,
  onSelectTarget,
  onClose,
}) => {
  const { t } = useI18n();
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const uniqueFiles = useMemo(() => dedupeFilesById(files), [files]);
  const missingParentLabel = t("modal.moveMissingParent");
  const rootLabel = t("common.rootFolder");

  const folderOptions = useMemo(
    () => buildFolderMoveOptions(allFolders, missingParentLabel),
    [allFolders, missingParentLabel]
  );

  const filteredFolders = useMemo(
    () => filterFolderMoveOptions(folderOptions, query),
    [folderOptions, query]
  );

  const showRoot = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return q === "/" || rootLabel.toLowerCase().includes(q) || "root".includes(q);
  }, [query, rootLabel]);

  const items = useMemo<RenderTargetItem[]>(() => {
    const list: RenderTargetItem[] = [];
    if (showRoot) {
      list.push({ key: "__root__", targetFolderId: null });
    }
    for (const option of filteredFolders) {
      list.push({ key: option.folder.id, targetFolderId: option.folder.id, option });
    }
    return list;
  }, [showRoot, filteredFolders]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, items.length]);

  useEffect(() => {
    const el = itemRefs.current[activeIndex];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.isComposing && e.key === "Escape" && !submitting) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, submitting]);

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // An input method may use Enter to confirm a candidate.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (submitting || items.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActiveIndex(items.length - 1);
    } else if (e.key === "Enter") {
      const selected = items[activeIndex];
      if (selected) {
        e.preventDefault();
        void onSelectTarget(selected.targetFolderId);
      }
    }
  };

  const heading =
    uniqueFiles.length === 1
      ? t("modal.moveSingleTitle", { name: uniqueFiles[0].name })
      : t("modal.moveBatchTitle", { count: uniqueFiles.length });

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl bg-zinc-900 border border-zinc-800 p-5 space-y-3 shadow-2xl"
      >
        <h3 id={titleId} className="text-sm font-semibold text-zinc-100 truncate" title={heading}>
          {heading}
        </h3>

        {/* Path / Name Search */}
        <div className="relative">
          <Search
            className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            onKeyDown={handleSearchKeyDown}
            autoFocus
            disabled={submitting}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("modal.moveSearchAria")}
            placeholder={t("modal.moveSearchPlaceholder")}
            className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/60 outline-none pl-8 pr-8 py-2 text-xs text-zinc-100 placeholder:text-zinc-500"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label={t("common.clear")}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Disambiguated Folder List */}
        <div className="space-y-1 max-h-64 overflow-y-auto pr-0.5">
          {items.length === 0 ? (
            <div className="py-6 text-center text-xs text-zinc-500">{t("modal.moveNoMatch")}</div>
          ) : (
            items.map((item, idx) => {
              const isHighlighted = idx === activeIndex;
              if (!item.option) {
                return (
                  <button
                    key={item.key}
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    type="button"
                    disabled={submitting}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => void onSelectTarget(null)}
                    aria-label={`${rootLabel} (/)`}
                    title={`${rootLabel} (/)`}
                    className={`w-full text-left px-3 py-2 rounded-xl text-xs flex items-center justify-between gap-2 transition cursor-pointer disabled:opacity-50 ${
                      isHighlighted
                        ? "bg-emerald-500/15 border border-emerald-500/35 text-emerald-100"
                        : "border border-transparent hover:bg-zinc-800 text-zinc-200"
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <HardDrive className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      <span className="font-medium truncate">{rootLabel}</span>
                    </span>
                    <span className="text-[10px] font-mono text-zinc-500 shrink-0">/</span>
                  </button>
                );
              }

              const opt = item.option;
              const accessibleLabel = opt.shortId
                ? `${opt.fullPath} ${opt.shortId}`
                : opt.fullPath;

              return (
                <button
                  key={item.key}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  disabled={submitting}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => void onSelectTarget(opt.folder.id)}
                  aria-label={accessibleLabel}
                  title={accessibleLabel}
                  className={`w-full text-left px-3 py-2 rounded-xl text-xs flex items-start gap-2.5 transition cursor-pointer disabled:opacity-50 ${
                    isHighlighted
                      ? "bg-emerald-500/15 border border-emerald-500/35 text-emerald-100"
                      : "border border-transparent hover:bg-zinc-800 text-zinc-200"
                  }`}
                >
                  <Folder className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-medium truncate">{opt.name}</span>
                      {opt.shortId && (
                        <span className="px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-700/80 font-mono text-[10px] leading-none text-zinc-300 shrink-0">
                          {opt.shortId}
                        </span>
                      )}
                      {opt.missingParent && (
                        <AlertTriangle
                          className="w-3 h-3 text-amber-400 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                    <div className="text-[11px] text-zinc-500 truncate mt-0.5" title={opt.fullPath}>
                      {opt.parentPath}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-zinc-800/80">
          <span className="text-[11px] text-zinc-500 truncate">{t("modal.moveKeyboardHint")}</span>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-300 shrink-0 cursor-pointer disabled:opacity-50"
          >
            {t("common.cancel")}
          </button>
        </div>
      </div>
    </div>
  );
};
