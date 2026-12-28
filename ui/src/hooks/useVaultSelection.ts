import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FileEntry, FileKind, FolderEntry, TrashedFolderInfo } from "../types";
import type { TranslationKey } from "../i18n";

export interface UseVaultSelectionParams {
  isAuthenticated: boolean;
  trashMode: boolean;
  currentFolderId: string | null;
  kindFilter: FileKind | null;
  deferredSearch: string;
  trashFolderId: string | null;
  sortedFolders: FolderEntry[];
  sortedFiles: FileEntry[];
  sortedTrashFolders: TrashedFolderInfo[];
  sortedTrashFiles: FileEntry[];
  shortcutsBlocked: boolean;
  mobileNavOpen: boolean;
  setMobileNavOpen: (open: boolean) => void;
  mobileCreateOpen: boolean;
  setMobileCreateOpen: (open: boolean) => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}

export function useVaultSelection({
  isAuthenticated,
  trashMode,
  currentFolderId,
  kindFilter,
  deferredSearch,
  trashFolderId,
  sortedFolders,
  sortedFiles,
  sortedTrashFolders,
  sortedTrashFiles,
  shortcutsBlocked,
  mobileNavOpen,
  setMobileNavOpen,
  mobileCreateOpen,
  setMobileCreateOpen,
  t,
}: UseVaultSelectionParams) {
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(() => new Set());
  const [selectedFolderIds, setSelectedFolderIds] = useState<Set<string>>(() => new Set());
  const [selectionMode, setSelectionMode] = useState(false);
  const selectionAnchorRef = useRef<string | null>(null);

  const clearSelection = useCallback(() => {
    setSelectedFileIds(new Set());
    setSelectedFolderIds(new Set());
    setSelectionMode(false);
    selectionAnchorRef.current = null;
  }, []);

  const applyMarquee = useCallback((keys: string[], anchor: string | null) => {
    const files = new Set<string>();
    const folders = new Set<string>();
    for (const key of keys) {
      if (key.startsWith("file:")) files.add(key.slice(5));
      if (key.startsWith("folder:")) folders.add(key.slice(7));
    }
    setSelectedFileIds(files);
    setSelectedFolderIds(folders);
    setSelectionMode(false);
    selectionAnchorRef.current = anchor ?? keys.at(-1) ?? null;
  }, []);

  useEffect(() => {
    clearSelection();
  }, [currentFolderId, kindFilter, deferredSearch, trashMode, trashFolderId, clearSelection]);

  const orderedSelectableKeys = useMemo(() => {
    if (trashMode) {
      return [
        ...sortedTrashFolders.map((info) => `folder:${info.folder.id}`),
        ...sortedTrashFiles.map((f) => `file:${f.id}`),
      ];
    }
    return [
      ...sortedFolders.map((f) => `folder:${f.id}`),
      ...sortedFiles.map((f) => `file:${f.id}`),
    ];
  }, [trashMode, sortedTrashFolders, sortedTrashFiles, sortedFolders, sortedFiles]);

  // Retain selected items when appending pages, drop IDs no longer in this listing.
  useLayoutEffect(() => {
    if (!selectedFileIds.size && !selectedFolderIds.size && !selectionAnchorRef.current) return;
    const keys = new Set(orderedSelectableKeys);
    const keepLoaded = (ids: Set<string>, prefix: string) => {
      const kept = new Set<string>();
      for (const id of ids) {
        if (keys.has(prefix + id)) kept.add(id);
      }
      return kept.size === ids.size ? ids : kept;
    };
    setSelectedFileIds((ids) => keepLoaded(ids, "file:"));
    setSelectedFolderIds((ids) => keepLoaded(ids, "folder:"));
    if (selectionAnchorRef.current && !keys.has(selectionAnchorRef.current)) {
      selectionAnchorRef.current = null;
    }
  }, [orderedSelectableKeys, selectedFileIds.size, selectedFolderIds.size]);

  const selectedCount = selectedFileIds.size + selectedFolderIds.size;
  const isSelecting = selectionMode || selectedCount > 0;
  const totalSelectableCount = orderedSelectableKeys.length;
  const isAllSelected = totalSelectableCount > 0 && selectedCount === totalSelectableCount;

  const toggleSelectItem = useCallback(
    (kind: "file" | "folder", id: string, shiftKey = false) => {
      const targetKey = `${kind}:${id}`;
      if (shiftKey && selectionAnchorRef.current) {
        const anchorIdx = orderedSelectableKeys.indexOf(selectionAnchorRef.current);
        const targetIdx = orderedSelectableKeys.indexOf(targetKey);
        if (anchorIdx !== -1 && targetIdx !== -1) {
          const [start, end] =
            anchorIdx < targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
          const rangeKeys = orderedSelectableKeys.slice(start, end + 1);
          setSelectedFolderIds((prev) => {
            const next = new Set(prev);
            for (const k of rangeKeys) {
              if (k.startsWith("folder:")) next.add(k.slice(7));
            }
            return next;
          });
          setSelectedFileIds((prev) => {
            const next = new Set(prev);
            for (const k of rangeKeys) {
              if (k.startsWith("file:")) next.add(k.slice(5));
            }
            return next;
          });
          return;
        }
      }

      if (kind === "file") {
        setSelectedFileIds((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      } else {
        setSelectedFolderIds((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      }
      selectionAnchorRef.current = targetKey;
    },
    [orderedSelectableKeys]
  );

  const selectAllCurrent = useCallback(() => {
    if (trashMode) {
      setSelectedFolderIds(new Set(sortedTrashFolders.map((i) => i.folder.id)));
      setSelectedFileIds(new Set(sortedTrashFiles.map((f) => f.id)));
    } else {
      setSelectedFolderIds(new Set(sortedFolders.map((f) => f.id)));
      setSelectedFileIds(new Set(sortedFiles.map((f) => f.id)));
    }
  }, [trashMode, sortedTrashFolders, sortedTrashFiles, sortedFolders, sortedFiles]);

  const toggleSelectAllCurrent = useCallback(() => {
    if (isAllSelected) {
      setSelectedFileIds(new Set());
      setSelectedFolderIds(new Set());
      selectionAnchorRef.current = null;
    } else {
      selectAllCurrent();
    }
  }, [isAllSelected, selectAllCurrent]);

  // Workspace keyboard shortcuts: Ctrl+A selects all loaded items, Escape closes mobile overlays or clears selection
  useEffect(() => {
    if (!isAuthenticated) return;
    const onSelectionKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (mobileCreateOpen) {
          e.preventDefault();
          setMobileCreateOpen(false);
          return;
        }
        if (mobileNavOpen) {
          e.preventDefault();
          setMobileNavOpen(false);
          return;
        }
      }
      if (shortcutsBlocked || mobileNavOpen || mobileCreateOpen) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const inEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement;
      if (inEditable) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        if (orderedSelectableKeys.length > 0) {
          e.preventDefault();
          selectAllCurrent();
        }
      } else if (e.key === "Escape" && isSelecting) {
        e.preventDefault();
        clearSelection();
      }
    };
    window.addEventListener("keydown", onSelectionKeyDown);
    return () => window.removeEventListener("keydown", onSelectionKeyDown);
  }, [
    isAuthenticated,
    shortcutsBlocked,
    mobileNavOpen,
    setMobileNavOpen,
    mobileCreateOpen,
    setMobileCreateOpen,
    orderedSelectableKeys.length,
    selectAllCurrent,
    isSelecting,
    clearSelection,
  ]);

  const selectedSummaryText = useMemo(() => {
    const parts: string[] = [];
    if (selectedFolderIds.size > 0) {
      parts.push(t("common.folderCount", { count: selectedFolderIds.size }));
    }
    if (selectedFileIds.size > 0) {
      parts.push(t("common.fileCount", { count: selectedFileIds.size }));
    }
    return parts.join(t("common.listSeparator"));
  }, [selectedFolderIds.size, selectedFileIds.size, t]);

  return {
    selectedFileIds,
    selectedFolderIds,
    selectionMode,
    setSelectionMode,
    selectedCount,
    isSelecting,
    totalSelectableCount,
    isAllSelected,
    selectedSummaryText,
    clearSelection,
    applyMarquee,
    toggleSelectItem,
    selectAllCurrent,
    toggleSelectAllCurrent,
  };
}
