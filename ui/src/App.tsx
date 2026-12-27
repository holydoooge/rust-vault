import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Shield,
  Lock,
  Settings,
  FolderPlus,
  FilePlus2,
  Upload,
  Tags,
  LayoutGrid,
  List,
  Folder,
  FolderOpen,
  FolderUp,
  FileText,
  Film,
  Music,
  Image as ImageIcon,
  ChevronRight,
  Trash2,
  Pencil,
  FolderInput,
  FolderSearch,
  Download,
  Clock,
  LogOut,
  X,
  HardDrive,
  Loader2,
  ShieldAlert,
  Eye,
  RefreshCw,
  Copy,
  Scissors,
  ClipboardPaste,
  ClipboardList,
  CheckSquare,
  Check,
  RotateCcw,
  ArrowUpNarrowWide,
  ArrowDownWideNarrow,
  ArrowLeft,
  Info,
  Menu,
  Plus,
  MoreVertical,
  Pin,
  PinOff,
  Wifi,
  WifiOff,
} from "lucide-react";
import type {
  AudioDesktopView,
  AudioPlayMode,
  VideoPlayMode,
  ExportProgress,
  FileEntry,
  FileKind,
  FolderEntry,
  ImportProgress,
  WebImportSummary,
  LanAuthStatus,
  LanServerStatus,
  RenameChange,
  ShredReport,
  TrashedFolderInfo,
  VaultStatus,
} from "./types";
import { vaultApi } from "./api";
import { ImportReportDialog, type ImportReport } from "./components/ImportReportDialog";
import {
  extractDroppedEntries,
  hasDraggedFiles,
  type ExtractedDropResult,
} from "./dragDrop";
import {
  formatBytes,
  formatCountdown,
  formatDate,
  isCopyableRasterImage,
  kindLabel,
} from "./utils";
import { LockScreen } from "./components/LockScreen";
import { WindowTitleBar } from "./components/WindowTitleBar";
import portableIcon from "../../crates/rust-vault-portable/portable.svg";
import { LazyBoundary } from "./components/LazyBoundary";
import {
  SettingsPage,
  computeHealthCheckMetrics,
  summarizeHealthReport,
  type HealthCheckTaskState,
  type SettingsTab,
} from "./components/SettingsPage";
import { MediaCover, clearSessionCoverCache } from "./components/MediaCover";
import { FolderCover } from "./components/FolderCover";
import {
  ContextMenu,
  type ContextMenuItem,
  type ContextMenuState,
} from "./components/ContextMenu";
import { useAppTheme } from "./theme";
import { useAppDialog } from "./components/AppDialog";
import { FileDetailsModal } from "./components/FileDetailsPanel";
import { ThemeCapsule } from "./components/ThemeCapsule";
import { AnimatedGrid } from "./components/AnimatedGrid";
import {
  ROOT_WEB_ROUTE,
  buildSeedHistoryChain,
  isSamePreviewSiblingSwitch,
  parseWebRouteHash,
  serializeWebRouteHash,
  webRouteKey,
  type FileToolTab,
  type WebOverlayKind,
  type WebRouteState,
} from "./webRoute";
import { tGlobal, useI18n } from "./i18n";
import { LanguageSelector } from "./components/LanguageSelector";
import { MoveFilesModal } from "./components/MoveFilesModal";
import { dedupeFilesById } from "./folderPaths";
import { renameSelection, splitFilename } from "./rename";
import type { DuplicateSession } from "./components/organization/duplicateReview";
import type { SortDirection, SortField } from "./sorting";
import { ListingDetails, ListingHeaders, SortSelector } from "./components/ListingColumns";
import { PageBar, thumbnailStyle } from "./components/BrowsingPreferences";
import { useLibraryPreferences } from "./hooks/useLibraryPreferences";
import { useSessionPolling } from "./hooks/useSessionPolling";
import { useLibrarySearch } from "./hooks/useLibrarySearch";
import { EntryMetadata, SearchBar, SearchBox } from "./components/LibrarySearch";
import { TagEditor, type TagTargets } from "./components/TagEditor";
import { useFolderPath } from "./components/organization/panel";
import { useVaultListing } from "./hooks/useVaultListing";
import { useVaultSelection } from "./hooks/useVaultSelection";

const loadPreviewModal = () =>
  import("./components/PreviewModal").then((m) => ({ default: m.PreviewModal }));
const LazyPreviewModal = React.lazy(loadPreviewModal);
const loadFileTools = () =>
  import("./components/organization/FileToolsPage").then((m) => ({ default: m.FileToolsPage }));
const LazyFileTools = React.lazy(loadFileTools);
const loadBatchRename = () =>
  import("./components/organization/BatchRenameDialog").then((m) => ({ default: m.BatchRenameDialog }));
const LazyBatchRename = React.lazy(loadBatchRename);

function formatShredOutcome(shred?: ShredReport | null): { suffix: string; hasIssue: boolean } {
  if (!shred || !shred.requested) {
    return { suffix: "", hasIssue: false };
  }
  if (shred.paused_reason) {
    return {
      suffix: tGlobal("toast.shredPaused", { reason: shred.paused_reason }),
      hasIssue: true,
    };
  }
  const skipped = shred.skipped_changed?.length ?? 0;
  const linked = shred.skipped_linked?.length ?? 0;
  const failed = shred.failed_paths?.length ?? 0;
  if (skipped === 0 && failed === 0 && linked === 0) {
    return {
      suffix: tGlobal("toast.shredDeleted", { count: shred.deleted_count }),
      hasIssue: false,
    };
  }
  const parts: string[] = [tGlobal("toast.shredPartDeleted", { count: shred.deleted_count })];
  if (skipped > 0) parts.push(tGlobal("toast.shredPartSkipped", { count: skipped }));
  if (linked > 0) parts.push(tGlobal("imports.linkedCount", { count: linked }));
  if (failed > 0) parts.push(tGlobal("toast.shredPartFailed", { count: failed }));
  return {
    suffix: tGlobal("toast.shredSummarySuffix", { parts: parts.join(", ") }),
    hasIssue: true,
  };
}

type WorkspacePage = { kind: "tools" } | { kind: "settings"; tab: SettingsTab };
type CurrentDropFolder = { id: string | null; path: string };
type DestinationRequest =
  | { type: "move"; files: FileEntry[]; folders: FolderEntry[] }
  | { type: "desktop"; paths: string[]; current?: CurrentDropFolder }
  | { type: "web"; drop: ExtractedDropResult; current?: CurrentDropFolder };

function nameError(err: unknown) {
  const text = err instanceof Error ? err.message : String(err);
  return text.includes("此目录中已存在同名") ? tGlobal("toast.nameConflict") : text;
}

function libraryScroller(workspace: HTMLDivElement | null) {
  return workspace?.querySelector<HTMLElement>("[data-list-scroller]") ?? workspace;
}

export default function App() {
  const isDesktop = vaultApi.isDesktop();
  const captionHeight = isDesktop ? window.__RV_CAPTION_HEIGHT__ : undefined;
  const previewDirtyRef = useRef(false);

  return (
    <>
      {captionHeight && <WindowTitleBar height={captionHeight} hasUnsavedText={() => previewDirtyRef.current} />}
      <VaultContent isDesktop={isDesktop} previewDirtyRef={previewDirtyRef} />
    </>
  );
}

function VaultContent({ isDesktop, previewDirtyRef }: {
  isDesktop: boolean;
  previewDirtyRef: React.MutableRefObject<boolean>;
}) {
  const { t } = useI18n();
  const { themeMode, setThemeMode } = useAppTheme(isDesktop);
  const { confirm, prompt, dismissDialog, isDialogOpen } = useAppDialog();

  const [bootLoading, setBootLoading] = useState(true);
  const [desktopStatus, setDesktopStatus] = useState<VaultStatus | null>(null);
  const isPortable = isDesktop && desktopStatus?.portable === true;
  useEffect(() => {
    if (!isPortable) return;
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) return;
    const previous = link.href;
    link.href = portableIcon;
    return () => { link.href = previous; };
  }, [isPortable]);
  const [lanAuth, setLanAuth] = useState<LanAuthStatus | null>(null);
  const [lanServer, setLanServer] = useState<LanServerStatus | null>(null);

  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<FileKind | null>(null);
  const [trashMode, setTrashMode] = useState(false);
  const [workspacePage, setWorkspacePage] = useState<WorkspacePage | null>(null);
  const libraryOpen = workspacePage === null;
  const toolsOpen = workspacePage?.kind === "tools";
  const settingsTab = workspacePage?.kind === "settings" ? workspacePage.tab : null;
  const [toolTab, setToolTab] = useState<FileToolTab>("space");
  const [toolsBusy, setToolsBusy] = useState(false);
  const [trashFolderId, setTrashFolderId] = useState<string | null>(null);
  const inFolder = !!currentFolderId && !kindFilter;
  const search = useLibrarySearch(inFolder);
  const { deferredSearch, reset: resetSearch, collapse: collapseSearch } = search;
  const [tagTargets, setTagTargets] = useState<TagTargets | null>(null);
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [normalField, setNormalField] = useState<SortField>("name");
  const [normalDir, setNormalDir] = useState<SortDirection>("asc");
  const [trashField, setTrashField] = useState<SortField>("deleted_at");
  const [trashDir, setTrashDir] = useState<SortDirection>("desc");
  const [sortField, setSortField] = trashMode ? [trashField, setTrashField] as const : [normalField, setNormalField] as const;
  const [sortDir, setSortDir] = trashMode ? [trashDir, setTrashDir] as const : [normalDir, setNormalDir] as const;

  const [previewFile, setPreviewFile] = useState<FileEntry | null>(null);
  const [previewInfoOpen, setPreviewInfoOpen] = useState(false);
  const [previewWebFs, setPreviewWebFs] = useState(false);
  const [exitWebFsSignal, setExitWebFsSignal] = useState(0);
  const handlePreviewDirtyChange = useCallback((dirty: boolean) => {
    previewDirtyRef.current = dirty;
  }, [previewDirtyRef]);
  const [videoPlayMode, setVideoPlayMode] = useState<VideoPlayMode>("stop");
  const [audioPlayMode, setAudioPlayMode] = useState<AudioPlayMode>("list-loop");
  const [audioDesktopView, setAudioDesktopView] = useState<AudioDesktopView>("split");
  const [detailsFile, setDetailsFile] = useState<FileEntry | null>(null);
  const [dismissRecoveryBanner, setDismissRecoveryBanner] = useState(false);

  // Dialog states
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [showNewText, setShowNewText] = useState(false);
  const [newTextName, setNewTextName] = useState("");
  const [newTextContent, setNewTextContent] = useState("");
  const [showImportOptions, setShowImportOptions] = useState(false);
  const [shredAfterImport, setShredAfterImport] = useState(false);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  const [showImportReport, setShowImportReport] = useState(false);
  const [importMode, setImportMode] = useState<"copy" | "shred" | null>(null);
  const importing = importMode !== null;
  const [importProgress, setImportProgress] = useState<ImportProgress | null>(null);
  const checkingOriginals = importMode === "shred" && importProgress !== null
    && importProgress.completed_files === importProgress.total_files;
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  const [healthCheckState, setHealthCheckState] = useState<HealthCheckTaskState>({
    running: false,
    deep: false,
    cancelling: false,
    progress: null,
    startedAt: null,
    report: null,
    msg: null,
    error: null,
  });
  const healthCheckEpochRef = useRef(0);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [duplicateSession, setDuplicateSession] = useState<DuplicateSession>({});
  const [batchRename, setBatchRename] = useState<RenameChange[] | null>(null);
  const [destination, setDestination] = useState<DestinationRequest | null>(null);
  // Navigation can leave a settings save or a dropped file read in flight.
  // Only the session that started the operation may apply its result.
  const sessionEpochRef = useRef(0);
  const sessionEpoch = sessionEpochRef.current;
  const handleLanStatusChanged = useCallback((st: LanServerStatus) => {
    if (sessionEpoch === sessionEpochRef.current) setLanServer(st);
  }, [sessionEpoch]);
  const moveFile = (file: FileEntry) => setDestination({ type: "move", files: [file], folders: [] });
  const moveFolder = (folder: FolderEntry) => setDestination({ type: "move", files: [], folders: [folder] });
  const [movingBusy, setMovingBusy] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileCreateOpen, setMobileCreateOpen] = useState(false);
  const [toast, setToast] = useState<{
    id: number;
    text: string;
    tone: "ok" | "err";
    action?: { label: string; onClick: () => void };
  } | null>(null);
  const toastIdRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const [dragOverlay, setDragOverlay] = useState<{
    allowed: boolean;
    reason?: string;
    itemCount?: number;
  } | null>(null);
  const dragDepthRef = useRef(0);

  const webFileInputRef = useRef<HTMLInputElement | null>(null);
  const webFolderInputRef = useRef<HTMLInputElement | null>(null);
  const statusReqSeqRef = useRef(0);

  // WebUI-only privacy-safe opaque Hash + History API routing (disabled in Desktop Tauri)
  const initialWebRouteRef = useRef<WebRouteState | null>(
    !isDesktop && typeof window !== "undefined" && window.location.hash
      ? parseWebRouteHash(window.location.hash)
      : null
  );
  const [webRouteHydrated, setWebRouteHydrated] = useState<boolean>(isDesktop);
  const [webRouteSyncTick, setWebRouteSyncTick] = useState(0);
  const bumpWebRouteSyncTick = useCallback(() => {
    setWebRouteSyncTick((n) => n + 1);
  }, []);
  const pendingRestorePreviewIdRef = useRef<string | null>(null);
  const pendingRestoreDetailsIdRef = useRef<string | null>(null);
  const replaceNextWebRouteRef = useRef(false);
  const navStackRef = useRef<WebRouteState[]>([{ ...ROOT_WEB_ROUTE }]);
  const lastSyncedRouteRef = useRef<WebRouteState>({ ...ROOT_WEB_ROUTE });
  const skipNextPopstateCountRef = useRef(0);
  const previewFileRef = useRef<FileEntry | null>(null);
  previewFileRef.current = previewFile;
  const previewWebFsRef = useRef(false);
  previewWebFsRef.current = previewWebFs;

  const showToast = useCallback(
    (
      text: string,
      tone: "ok" | "err" = "ok",
      action?: { label: string; onClick: () => void }
    ) => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      const id = ++toastIdRef.current;
      setToast({ id, text, tone, action });
      const duration = action ? 6500 : 3500;
      toastTimerRef.current = window.setTimeout(() => {
        setToast((prev) => (prev?.id === id ? null : prev));
        toastTimerRef.current = null;
      }, duration);
    },
    []
  );

  const { library, updateLibrary, libraryReady } = useLibraryPreferences(isDesktop, showToast);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const libraryOrigin = useRef<{ scope: string; page: number; top: number } | null>(null);
  const isAuthenticated = isDesktop
    ? desktopStatus?.state === "unlocked"
    : Boolean(lanAuth?.unlocked && lanAuth?.authenticated);

  const readOnly = !isDesktop && Boolean(lanAuth?.read_only);
  useEffect(() => {
    if (readOnly) setTagTargets(null);
  }, [readOnly]);
  const idleRemainingSecs = isDesktop
    ? desktopStatus?.idle_remaining_secs ?? null
    : lanAuth?.idle_remaining_secs ?? null;

  const refreshStatusRef = useRef<() => Promise<boolean>>(async () => false);
  const handleAuthExpired = useCallback(() => refreshStatusRef.current(), []);

  const {
    listing,
    listingRef,
    previewSiblings,
    nextPagePending,
    page,
    pages,
    setPage,
    pageScope,
    revealInFolder,
    revealedFileId,
    loadNextPage,
    totalItems,
    trashListing,
    trashListingRef,
    listLoading,
    pagedMeta,
    visibleLimit,
    loadMoreRef,
    effectiveSortField,
    breadcrumbs,
    sortedFolders,
    sortedFiles,
    sortedTrashFolders,
    sortedTrashFiles,
    totalDisplayedFiles,
    visibleFiles,
    visibleTrashFiles,
    hasMoreFiles,
    totalKnownFiles,
    refreshListing,
    handleLoadMore,
    resetListingState,
    markPendingTrashMetaRefresh,
    handleThumbnailPersisted,
  } = useVaultListing({
    workspaceVisible: libraryOpen,
    continuous: library.continuous,
    pageSize: library.pageSize,
    previewFile,
    isAuthenticated,
    isDesktop,
    currentFolderId,
    setCurrentFolderId,
    kindFilter,
    deferredSearch,
    searchFilters: search.filters,
    trashMode,
    trashFolderId,
    setTrashFolderId,
    viewMode,
    sortField,
    sortDir,
    replaceNextWebRouteRef,
    pendingRestorePreviewIdRef,
    pendingRestoreDetailsIdRef,
    onRestorePreviewFile: setPreviewFile,
    onRestoreDetailsFile: setDetailsFile,
    onBumpWebRouteSyncTick: bumpWebRouteSyncTick,
    onAuthExpired: handleAuthExpired,
    showToast,
  });

  const folderPath = useFolderPath(listing?.all_folders ?? []);
  const selectionShortcutsBlocked = Boolean(
    previewFile ||
      detailsFile ||
      showNewFolder ||
      showNewText ||
      showImportOptions ||
      showImportReport ||
      destination ||
      batchRename ||
      tagTargets ||
      !libraryOpen ||
      isDialogOpen ||
      contextMenu
  );

  const {
    selectedFileIds,
    selectedFolderIds,
    setSelectionMode,
    selectedCount,
    isSelecting,
    totalSelectableCount,
    isAllSelected,
    selectedSummaryText,
    clearSelection,
    toggleSelectItem,
    toggleSelectAllCurrent,
  } = useVaultSelection({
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
    shortcutsBlocked: selectionShortcutsBlocked,
    mobileNavOpen,
    setMobileNavOpen,
    mobileCreateOpen,
    setMobileCreateOpen,
    t,
  });

  useEffect(() => {
    const scroll = libraryScroller(workspaceRef.current);
    if (scroll) scroll.scrollTop = 0;
    clearSelection();
  }, [page, pageScope, clearSelection]);

  const openWorkspacePage = (target: WorkspacePage) => {
    setMobileNavOpen(false);
    setMobileCreateOpen(false);
    // Keep the original listing position when switching directly between pages.
    if (libraryOpen) {
      const scroll = libraryScroller(workspaceRef.current);
      libraryOrigin.current = { scope: pageScope, page, top: scroll?.scrollTop ?? 0 };
      collapseSearch();
      clearSelection();
    }
    setWorkspacePage(target);
  };

  const openSettings = (tab: SettingsTab) => openWorkspacePage({ kind: "settings", tab });
  // A background report may finish after the user has navigated to another folder.
  const settingsNav = useRef({ settingsTab, openSettings });
  settingsNav.current = { settingsTab, openSettings };

  React.useLayoutEffect(() => {
    if (!libraryOpen || !libraryOrigin.current) return;
    const origin = libraryOrigin.current;
    libraryOrigin.current = null;
    if (origin.scope !== pageScope || origin.page !== page) return;
    const scroll = libraryScroller(workspaceRef.current);
    if (scroll) scroll.scrollTop = origin.top;
  }, [libraryOpen, page, pageScope]);

  useEffect(() => {
    if (revealedFileId === undefined) return;
    if (revealedFileId === null) {
      showToast(tGlobal("list.locateMissing"), "err");
      return;
    }
    let target: HTMLElement | undefined;
    let timer: number | undefined;
    const frame = requestAnimationFrame(() => {
      const rows = workspaceRef.current?.querySelectorAll<HTMLElement>("[data-file-id]");
      target = Array.from(rows ?? []).find((row) => row.dataset.fileId === revealedFileId);
      if (!target) return;
      target.dataset.located = "true";
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
      timer = window.setTimeout(() => { if (target) delete target.dataset.located; }, 3500);
    });
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      if (target) delete target.dataset.located;
    };
  }, [revealedFileId, showToast]);

  const scrubAllSessionState = useCallback(() => {
    resetListingState();
    clearSessionCoverCache();
    setDuplicateSession({});
    dismissDialog();
    setPreviewFile(null);
    setPreviewInfoOpen(false);
    setPreviewWebFs(false);
    previewDirtyRef.current = false;
    setVideoPlayMode("stop");
    setAudioPlayMode("list-loop");
    setAudioDesktopView("split");
    setDetailsFile(null);
    setShowNewFolder(false);
    setNewFolderName("");
    setShowNewText(false);
    setNewTextName("");
    setNewTextContent("");
    setShowImportOptions(false);
    setShredAfterImport(false);
    setImportMode(null);
    setImportReport(null);
    setShowImportReport(false);
    sessionEpochRef.current++;
    setDestination(null);
    libraryOrigin.current = null;
    setWorkspacePage(null);
    setToolTab("space");
    setToolsBusy(false);
    setBatchRename(null);
    setTagTargets(null);
    clearSelection();
    setContextMenu(null);
    setMobileNavOpen(false);
    setMobileCreateOpen(false);
    resetSearch();
    setTrashMode(false);
    setTrashFolderId(null);
    setKindFilter(null);
    setCurrentFolderId(null);
    setDragOverlay(null);
    dragDepthRef.current = 0;
    setImportProgress(null);
    setExporting(false);
    setExportProgress(null);
    healthCheckEpochRef.current += 1;
    setHealthCheckState({
      running: false,
      deep: false,
      cancelling: false,
      progress: null,
      startedAt: null,
      report: null,
      msg: null,
      error: null,
    });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
    if (!isDesktop) {
      initialWebRouteRef.current = null;
      pendingRestorePreviewIdRef.current = null;
      pendingRestoreDetailsIdRef.current = null;
      replaceNextWebRouteRef.current = false;
      setWebRouteHydrated(false);
      navStackRef.current = [{ ...ROOT_WEB_ROUTE }];
      lastSyncedRouteRef.current = { ...ROOT_WEB_ROUTE };
      skipNextPopstateCountRef.current = 0;
      if (typeof window !== "undefined" && window.location.hash) {
        try {
          window.history.replaceState(null, "", window.location.pathname + window.location.search);
        } catch {
          // ignore restricted history environments
        }
      }
    }
  }, [clearSelection, dismissDialog, isDesktop, resetListingState, resetSearch]);

  const closeSession = useCallback(() => {
    // A status request started before a desktop lock must not restore the old view.
    statusReqSeqRef.current++;
    setDesktopStatus(prev => prev?.state === "unlocked"
      ? { ...prev, state: "locked", idle_remaining_secs: null, stats: null }
      : prev);
    setLanServer(null);
    setLanAuth(null);
    scrubAllSessionState();
  }, [scrubAllSessionState]);

  const refreshStatus = useCallback(async (activity = false): Promise<boolean> => {
    const reqSeq = ++statusReqSeqRef.current;
    try {
      if (isDesktop) {
        const st = await vaultApi.getDesktopStatus(activity);
        if (reqSeq !== statusReqSeqRef.current) {
          return st.state === "unlocked";
        }
        setDesktopStatus(st);
        if (st.state !== "unlocked") {
          setLanServer(null);
          scrubAllSessionState();
          return false;
        }
        // Device details require a desktop grant. A failed LAN status refresh
        // should never delay a local lock or fail a valid desktop login.
        void vaultApi.getLanStatus().then(lan => {
          if (reqSeq === statusReqSeqRef.current) setLanServer(lan);
        }).catch(() => {});
        return true;
      } else {
        const epochBefore = vaultApi.getLanAuthEpoch?.() ?? 0;
        const st = await vaultApi.getLanAuthStatus(activity);
        const epochAfter = vaultApi.getLanAuthEpoch?.() ?? 0;
        if (reqSeq !== statusReqSeqRef.current || epochBefore !== epochAfter) {
          return Boolean(st.unlocked && st.authenticated);
        }
        setLanAuth(st);
        if (!st.unlocked || !st.authenticated) {
          scrubAllSessionState();
          return false;
        }
        return true;
      }
    } catch {
      // ignore transient network glitches
      return false;
    } finally {
      if (reqSeq === statusReqSeqRef.current) {
        setBootLoading(false);
      }
    }
  }, [isDesktop, scrubAllSessionState]);
  refreshStatusRef.current = refreshStatus;

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  // WebUI hydration: restore opaque URL hash route on authenticated load/refresh & seed Back chain
  useEffect(() => {
    if (isDesktop || !isAuthenticated || webRouteHydrated) return;
    const target = initialWebRouteRef.current
      ? initialWebRouteRef.current
      : parseWebRouteHash(window.location.hash);
    initialWebRouteRef.current = null;

    const chain = buildSeedHistoryChain(target);
    const baseUrl = window.location.pathname + window.location.search;
    try {
      window.history.replaceState(
        { __rvWebRoute: chain[0] },
        "",
        baseUrl + serializeWebRouteHash(chain[0])
      );
      for (let i = 1; i < chain.length; i++) {
        window.history.pushState(
          { __rvWebRoute: chain[i] },
          "",
          baseUrl + serializeWebRouteHash(chain[i])
        );
      }
    } catch {
      // ignore restricted history environments
    }

    const finalRoute = chain[chain.length - 1];
    navStackRef.current = [...chain];
    lastSyncedRouteRef.current = finalRoute;

    if (finalRoute.tool) {
      setWorkspacePage({ kind: "tools" });
      setToolTab(finalRoute.tool);
    } else if (finalRoute.trashMode) {
      setTrashMode(true);
      setTrashFolderId(finalRoute.trashFolderId);
      setKindFilter(null);
      setCurrentFolderId(null);
    } else if (finalRoute.kind) {
      setTrashMode(false);
      setTrashFolderId(null);
      setKindFilter(finalRoute.kind);
      setCurrentFolderId(null);
    } else if (finalRoute.folderId) {
      setTrashMode(false);
      setTrashFolderId(null);
      setKindFilter(null);
      setCurrentFolderId(finalRoute.folderId);
    }

    if (finalRoute.previewFileId) {
      pendingRestorePreviewIdRef.current = finalRoute.previewFileId;
    } else if (finalRoute.detailsFileId) {
      pendingRestoreDetailsIdRef.current = finalRoute.detailsFileId;
    }

    setWebRouteHydrated(true);
  }, [isDesktop, isAuthenticated, webRouteHydrated]);

  useEffect(() => {
    if (libraryReady && isAuthenticated && (isDesktop || webRouteHydrated)) {
      refreshListing();
    }
  }, [isAuthenticated, isDesktop, webRouteHydrated, refreshListing, libraryReady]);

  useEffect(() => {
    if (!previewFile) {
      setPreviewInfoOpen(false);
      setPreviewWebFs(false);
      previewDirtyRef.current = false;
    }
  }, [previewFile]);

  const currentWebRoute = useMemo<WebRouteState>(() => {
    if (toolsOpen) {
      return { ...ROOT_WEB_ROUTE, tool: toolTab, overlay: mobileNavOpen ? "drawer" : null };
    }
    let overlay: WebOverlayKind | null = null;
    if (previewFile) {
      if (previewInfoOpen) overlay = "preview-info";
      else if (previewWebFs) overlay = "webfs";
    } else if (mobileCreateOpen) {
      overlay = "create";
    } else if (mobileNavOpen) {
      overlay = "drawer";
    }
    return {
      tool: null,
      folderId: !trashMode && !kindFilter ? currentFolderId : null,
      kind: !trashMode ? kindFilter : null,
      trashMode,
      trashFolderId: trashMode ? trashFolderId : null,
      previewFileId: previewFile?.id ?? null,
      detailsFileId: !previewFile ? (detailsFile?.id ?? null) : null,
      overlay,
    };
  }, [
    toolsOpen,
    toolTab,
    currentFolderId,
    kindFilter,
    trashMode,
    trashFolderId,
    previewFile,
    detailsFile,
    previewInfoOpen,
    previewWebFs,
    mobileCreateOpen,
    mobileNavOpen,
  ]);

  // WebUI forward sync: mirror opaque view/modal/overlay state into URL hash + History API
  useEffect(() => {
    if (isDesktop || !isAuthenticated || !webRouteHydrated) return;
    if (pendingRestorePreviewIdRef.current || pendingRestoreDetailsIdRef.current) return;

    const prevRoute = lastSyncedRouteRef.current;
    const nextKey = webRouteKey(currentWebRoute);
    const prevKey = webRouteKey(prevRoute);
    if (nextKey === prevKey) return;

    const baseUrl = window.location.pathname + window.location.search;
    const nextHash = serializeWebRouteHash(currentWebRoute);
    const stack = navStackRef.current;

    try {
      if (replaceNextWebRouteRef.current) {
        replaceNextWebRouteRef.current = false;
        window.history.replaceState({ __rvWebRoute: currentWebRoute }, "", baseUrl + nextHash);
        if (stack.length > 0) {
          stack[stack.length - 1] = currentWebRoute;
        } else {
          navStackRef.current = [currentWebRoute];
        }
      } else if (isSamePreviewSiblingSwitch(prevRoute, currentWebRoute) ||
        (prevRoute.tool && currentWebRoute.tool && !prevRoute.overlay && !currentWebRoute.overlay)) {
        window.history.replaceState({ __rvWebRoute: currentWebRoute }, "", baseUrl + nextHash);
        if (stack.length > 0) {
          stack[stack.length - 1] = currentWebRoute;
        }
      } else {
        let matchIdx = -1;
        // A located file may be in the folder we just came from. Keep the tools
        // page in history so Back still returns to the review at that folder.
        const changingPage = Boolean(prevRoute.tool) !== Boolean(currentWebRoute.tool);
        const minIdx = changingPage ? stack.length : Math.max(0, stack.length - 4);
        for (let i = stack.length - 2; i >= minIdx; i--) {
          if (webRouteKey(stack[i]) === nextKey) {
            matchIdx = i;
            break;
          }
        }
        if (matchIdx >= 0) {
          const delta = stack.length - 1 - matchIdx;
          navStackRef.current = stack.slice(0, matchIdx + 1);
          lastSyncedRouteRef.current = currentWebRoute;
          skipNextPopstateCountRef.current += 1;
          if (delta === 1) {
            window.history.back();
          } else {
            window.history.go(-delta);
          }
          return;
        }
        if (
          (prevRoute.overlay === "drawer" || prevRoute.overlay === "create") &&
          currentWebRoute.overlay === null
        ) {
          // Navigating out of a transient mobile drawer/sheet replaces the drawer entry
          // so pressing Back from the destination won't re-open the drawer.
          window.history.replaceState({ __rvWebRoute: currentWebRoute }, "", baseUrl + nextHash);
          if (stack.length > 0) {
            stack[stack.length - 1] = currentWebRoute;
          } else {
            navStackRef.current = [currentWebRoute];
          }
        } else {
          window.history.pushState({ __rvWebRoute: currentWebRoute }, "", baseUrl + nextHash);
          stack.push(currentWebRoute);
          if (stack.length > 100) {
            navStackRef.current = stack.slice(stack.length - 100);
          }
        }
      }
    } catch {
      // ignore restricted history environments
    }

    lastSyncedRouteRef.current = currentWebRoute;
  }, [isDesktop, isAuthenticated, webRouteHydrated, currentWebRoute, webRouteSyncTick]);

  // WebUI popstate listener: step back smoothly through WebFS -> Details -> Preview -> Drawer -> Folder -> Root
  useEffect(() => {
    if (isDesktop || !isAuthenticated || !webRouteHydrated) return;

    const applyPoppedRoute = (target: WebRouteState) => {
      const stack = navStackRef.current;
      const targetKey = webRouteKey(target);
      const idx = stack.map(webRouteKey).lastIndexOf(targetKey);
      if (idx >= 0) {
        navStackRef.current = stack.slice(0, idx + 1);
      } else {
        navStackRef.current = [{ ...ROOT_WEB_ROUTE }, target];
      }
      lastSyncedRouteRef.current = target;

      setWorkspacePage(target.tool ? { kind: "tools" } : null);
      if (target.tool) {
        setToolTab(target.tool);
        clearSelection();
        collapseSearch();
      } else {
        if (target.trashMode !== trashMode || target.kind !== kindFilter ||
            (!target.kind && target.folderId !== currentFolderId)) resetSearch();
        setTrashMode(target.trashMode);
        setTrashFolderId(target.trashFolderId);
        setKindFilter(target.kind);
        setCurrentFolderId(target.folderId);
      }
      setMobileNavOpen(target.overlay === "drawer");
      setMobileCreateOpen(target.overlay === "create");

      if (target.previewFileId) {
        const currentPreview = previewFileRef.current;
        if (currentPreview && currentPreview.id === target.previewFileId) {
          setPreviewInfoOpen(target.overlay === "preview-info");
          if (target.overlay !== "webfs" && previewWebFsRef.current) {
            setPreviewWebFs(false);
            setExitWebFsSignal((n) => n + 1);
          }
        } else {
          const pool = target.trashMode
            ? (trashListingRef.current?.files ?? [])
            : (listingRef.current?.files ?? []);
          const matched = pool.find((f) => f.id === target.previewFileId);
          if (matched) {
            pendingRestorePreviewIdRef.current = null;
            setPreviewFile(matched);
            setPreviewInfoOpen(target.overlay === "preview-info");
            setPreviewWebFs(false);
          } else {
            setPreviewFile(null);
            setPreviewInfoOpen(false);
            setPreviewWebFs(false);
            pendingRestorePreviewIdRef.current = target.previewFileId;
          }
        }
        setDetailsFile(null);
      } else {
        pendingRestorePreviewIdRef.current = null;
        setPreviewFile(null);
        setPreviewInfoOpen(false);
        if (previewWebFsRef.current) {
          setPreviewWebFs(false);
          setExitWebFsSignal((n) => n + 1);
        }
        previewDirtyRef.current = false;

        if (target.detailsFileId) {
          const pool = target.trashMode
            ? (trashListingRef.current?.files ?? [])
            : (listingRef.current?.files ?? []);
          const matched = pool.find((f) => f.id === target.detailsFileId);
          if (matched) {
            pendingRestoreDetailsIdRef.current = null;
            setDetailsFile(matched);
          } else {
            setDetailsFile(null);
            pendingRestoreDetailsIdRef.current = target.detailsFileId;
          }
        } else {
          pendingRestoreDetailsIdRef.current = null;
          setDetailsFile(null);
        }
      }
    };

    const onPopState = (e: PopStateEvent) => {
      const stateRoute = (e.state as { __rvWebRoute?: WebRouteState } | null)?.__rvWebRoute;
      const target: WebRouteState = stateRoute
        ? { ...ROOT_WEB_ROUTE, ...stateRoute }
        : parseWebRouteHash(window.location.hash);

      const targetKey = webRouteKey(target);
      const currentKey = webRouteKey(lastSyncedRouteRef.current);

      if (skipNextPopstateCountRef.current > 0) {
        if (targetKey === currentKey) {
          skipNextPopstateCountRef.current -= 1;
          return;
        }
        skipNextPopstateCountRef.current = 0;
      }

      if (targetKey === currentKey) return;

      const prevRoute = lastSyncedRouteRef.current;
      if (
        previewDirtyRef.current &&
        prevRoute.previewFileId !== null &&
        target.previewFileId !== prevRoute.previewFileId
      ) {
        const baseUrl = window.location.pathname + window.location.search;
        try {
          window.history.pushState(
            { __rvWebRoute: prevRoute },
            "",
            baseUrl + serializeWebRouteHash(prevRoute)
          );
        } catch {
          // ignore
        }
        void confirm({
          title: tGlobal("dialog.discardNavTitle"),
          message: tGlobal("dialog.discardNavMsg"),
          confirmText: tGlobal("dialog.discardNavConfirm"),
          danger: true,
        }).then((ok) => {
          if (!ok) return;
          previewDirtyRef.current = false;
          applyPoppedRoute(target);
          skipNextPopstateCountRef.current += 1;
          try {
            window.history.back();
          } catch {
            // ignore
          }
        });
        return;
      }

      applyPoppedRoute(target);
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [isDesktop, isAuthenticated, webRouteHydrated, confirm, clearSelection,
    collapseSearch, resetSearch, trashMode, kindFilter, currentFolderId]);

  useEffect(() => {
    if (!isDesktop) return;
    let unlistenImport: (() => void) | null = null;
    let unlistenExport: (() => void) | null = null;
    let unlistenHealth: (() => void) | null = null;
    vaultApi.onImportProgress((p) => setImportProgress(p)).then((fn) => {
      unlistenImport = fn;
    });
    vaultApi.onExportProgress((p) => setExportProgress(p)).then((fn) => {
      unlistenExport = fn;
    });
    vaultApi.onHealthCheckProgress?.((p) => {
      setHealthCheckState((prev) => (prev.running ? { ...prev, progress: p } : prev));
    })?.then((fn) => {
      unlistenHealth = fn;
    });
    return () => {
      unlistenImport?.();
      unlistenExport?.();
      unlistenHealth?.();
    };
  }, [isDesktop]);

  const handleStartHealthCheck = useCallback(
    async (deep: boolean) => {
      if (importing) {
        showToast(tGlobal("toast.healthBlockedByImport"), "err");
        return;
      }
      const runEpoch = ++healthCheckEpochRef.current;
      setHealthCheckState((prev) => ({
        ...prev,
        running: true,
        deep,
        cancelling: false,
        progress: null,
        startedAt: Date.now(),
        msg: null,
        error: null,
      }));
      try {
        const report = await vaultApi.verifyAndSalvageVault(deep);
        if (runEpoch !== healthCheckEpochRef.current) return;
        const summary = summarizeHealthReport(report);
        setHealthCheckState({
          running: false,
          deep,
          cancelling: false,
          progress: null,
          startedAt: null,
          report,
          msg: summary.msg,
          error: summary.error,
        });
        if (report.salvaged_files > 0) {
          await refreshListing();
        }
        await refreshStatus();
        if (runEpoch !== healthCheckEpochRef.current) return;
        if (settingsNav.current.settingsTab !== "security") {
          const toastText =
            summary.error ??
            summary.msg ??
            (deep ? tGlobal("toast.healthDeepDone") : tGlobal("toast.healthQuickDone"));
          showToast(toastText, summary.healthy ? "ok" : "err", {
            label: tGlobal("common.viewReport"),
            onClick: () => settingsNav.current.openSettings("security"),
          });
        }
      } catch (err) {
        if (runEpoch !== healthCheckEpochRef.current) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        setHealthCheckState((prev) => ({
          ...prev,
          running: false,
          cancelling: false,
          progress: null,
          startedAt: null,
          msg: null,
          error: errMsg,
        }));
        if (settingsNav.current.settingsTab !== "security") {
          showToast(errMsg, "err");
        }
      }
    },
    [importing, refreshListing, refreshStatus, showToast]
  );

  const handleCancelHealthCheck = useCallback(async () => {
    setHealthCheckState((prev) => (prev.running ? { ...prev, cancelling: true } : prev));
    try {
      await vaultApi.cancelHealthCheck?.();
    } catch {
      // ignore cancel race
    }
  }, []);

  // The tray and idle watchdog run outside React, even while the window is hidden.
  useEffect(() => {
    if (!isDesktop || !isAuthenticated) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    vaultApi.onDesktopLocked?.(() => {
      if (!disposed) closeSession();
    })?.then(unlisten => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch(() => {});
    return () => { disposed = true; stop?.(); };
  }, [isDesktop, isAuthenticated, closeSession]);

  useSessionPolling(isAuthenticated, refreshStatus);

  // Suppress default browser context menu & desktop browser shortcuts so it behaves like a native Windows app
  useEffect(() => {
    const onGlobalContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      const target = e.target as HTMLElement | null;
      const isEditable =
        target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
      const isPasswordInput =
        target instanceof HTMLInputElement && target.type === "password";
      const selection = window.getSelection()?.toString() ?? "";

      if (isEditable) {
        const editable = target as HTMLInputElement | HTMLTextAreaElement;
        const hasSel =
          (editable.selectionStart ?? 0) !== (editable.selectionEnd ?? 0);
        const items: ContextMenuItem[] = [];
        if (!isPasswordInput) {
          items.push(
            {
              id: "cut",
              label: tGlobal("menu.cut"),
              icon: <Scissors className="w-3.5 h-3.5" />,
              shortcut: "Ctrl+X",
              disabled: !hasSel || editable.readOnly,
              onSelect: () => {
                editable.focus();
                document.execCommand("cut");
              },
            },
            {
              id: "copy",
              label: tGlobal("menu.copy"),
              icon: <Copy className="w-3.5 h-3.5" />,
              shortcut: "Ctrl+C",
              disabled: !hasSel,
              onSelect: () => {
                editable.focus();
                document.execCommand("copy");
              },
            }
          );
        }
        items.push(
          {
            id: "paste",
            label: tGlobal("menu.paste"),
            icon: <ClipboardPaste className="w-3.5 h-3.5" />,
            shortcut: "Ctrl+V",
            disabled: editable.readOnly,
            onSelect: async () => {
              editable.focus();
              try {
                const txt = await navigator.clipboard.readText();
                const start = editable.selectionStart ?? editable.value.length;
                const end = editable.selectionEnd ?? editable.value.length;
                const nextVal =
                  editable.value.slice(0, start) + txt + editable.value.slice(end);
                const proto =
                  editable instanceof HTMLTextAreaElement
                    ? HTMLTextAreaElement.prototype
                    : HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
                setter?.call(editable, nextVal);
                editable.dispatchEvent(new Event("input", { bubbles: true }));
                editable.setSelectionRange(start + txt.length, start + txt.length);
              } catch {
                document.execCommand("paste");
              }
            },
          },
          { type: "divider", id: "div-edit" },
          {
            id: "select-all",
            label: tGlobal("menu.selectAll"),
            icon: <CheckSquare className="w-3.5 h-3.5" />,
            shortcut: "Ctrl+A",
            onSelect: () => {
              editable.focus();
              editable.select();
            },
          }
        );
        setContextMenu({ x: e.clientX, y: e.clientY, items });
        return;
      }

      if (selection.trim().length > 0) {
        setContextMenu({
          x: e.clientX,
          y: e.clientY,
          items: [
            {
              id: "copy-sel",
              label: tGlobal("menu.copySelection"),
              icon: <Copy className="w-3.5 h-3.5" />,
              shortcut: "Ctrl+C",
              onSelect: () => {
                navigator.clipboard.writeText(selection).catch(() => {
                  document.execCommand("copy");
                });
              },
            },
          ],
        });
        return;
      }

      setContextMenu(null);
    };

    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (!isDesktop) return;
      const key = e.key.toLowerCase();
      if (
        e.key === "F5" ||
        e.key === "F12" ||
        ((e.ctrlKey || e.metaKey) && (key === "r" || key === "p" || key === "u")) ||
        (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight"))
      ) {
        e.preventDefault();
      }
    };

    window.addEventListener("contextmenu", onGlobalContextMenu);
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => {
      window.removeEventListener("contextmenu", onGlobalContextMenu);
      window.removeEventListener("keydown", onGlobalKeyDown);
    };
  }, [isDesktop]);

  const isAllFilesView = libraryOpen && !trashMode && kindFilter === null;
  const canImportInCurrentView = isAllFilesView && !readOnly;
  const canCreateFolderInCurrentView = isAllFilesView && !readOnly;
  const canCreateTextInCurrentView =
    libraryOpen && !trashMode && !readOnly && (kindFilter === null || kindFilter === "text");

  const handleSortHeaderClick = (field: SortField) => {
    if (effectiveSortField === field) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir(field === "name" || field === "kind" ? "asc" : "desc");
    }
  };

  const sortControl = {
    field: effectiveSortField,
    dir: sortDir,
    trash: trashMode,
    showKind: trashMode || !kindFilter,
    onSort: handleSortHeaderClick,
  };

  const handleLock = async () => {
    try {
      if (isDesktop) await vaultApi.lockVault();
      else await vaultApi.logoutLan();
      closeSession();
      await refreshStatus();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    try {
      await vaultApi.createFolder(newFolderName.trim(), currentFolderId);
      setNewFolderName("");
      setShowNewFolder(false);
      await refreshListing();
      showToast(t("toast.folderCreated"));
    } catch (err) {
      showToast(nameError(err), "err");
    }
  };

  const handleCreateText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTextName.trim()) return;
    try {
      const targetFolderId = kindFilter ? null : currentFolderId;
      const created = await vaultApi.createTextFile(
        newTextName.trim(),
        targetFolderId,
        newTextContent
      );
      setNewTextName("");
      setNewTextContent("");
      setShowNewText(false);
      await refreshListing();
      setPreviewFile(created);
      showToast(t("toast.textCreated"));
    } catch (err) {
      showToast(nameError(err), "err");
    }
  };

  const viewImportReport = useCallback(() => {
    setToast(null);
    setMobileNavOpen(false);
    setShowImportOptions(false);
    setShowImportReport(true);
  }, []);

  // Keep only the last import with skips or cleanup issues, in this session.
  // A late result from a previous vault must not restore its filenames.
  const finishImport = useCallback(async (result: WebImportSummary, message: string) => {
    if (sessionEpoch !== sessionEpochRef.current) return;
    const skipped = result.skipped_items?.length ?? 0;
    const shred = formatShredOutcome(result.shred_report);
    const hasReport = skipped > 0 || shred.hasIssue;
    if (hasReport) {
      // Don't retain metadata for every successfully imported file.
      setImportReport({
        files_imported: result.files_imported,
        folders_created: result.folders_created,
        skipped_items: result.skipped_items ?? [],
        shred_report: result.shred_report,
        completedAt: Date.now(),
      });
    }
    await refreshListing();
    await refreshStatus();
    if (sessionEpoch !== sessionEpochRef.current) return;
    const showCount = skipped > 0 && result.show_skipped !== false;
    const label = showCount ? tGlobal("imports.skippedCount", { count: skipped }) : "";
    const allSkipped = skipped && !result.files_imported && !result.folders_created;
    const text = allSkipped ? tGlobal("imports.none") : message;
    showToast([label, text + shred.suffix].filter(Boolean).join(" · "), shred.hasIssue ? "err" : "ok",
      showCount || shred.hasIssue ? { label: tGlobal("common.viewDetails"), onClick: viewImportReport } : undefined);
  }, [sessionEpoch, refreshListing, refreshStatus, showToast, viewImportReport]);

  const handleDesktopImport = async () => {
    try {
      const paths = await vaultApi.pickLocalFilesToImport();
      if (paths.length === 0 || sessionEpoch !== sessionEpochRef.current) return;
      if (shredAfterImport) {
        const ok = await confirm({
          title: t("dialog.shredFilesTitle"),
          message: t("dialog.shredFilesMsg", { count: paths.length }),
          confirmText: t("dialog.shredFilesConfirm"),
          danger: true,
        });
        if (!ok || sessionEpoch !== sessionEpochRef.current) return;
      }
      setImportMode(shredAfterImport ? "shred" : "copy");
      setImportProgress(null);
      setShowImportOptions(false);
      const summary = await vaultApi.importLocalFilesDetailed(paths, currentFolderId, shredAfterImport);
      await finishImport(
        { ...summary, files_imported: summary.entries.length, folders_created: 0 },
        t("toast.importFilesSuccess", { count: summary.entries.length, suffix: "" })
      );
    } catch (err) {
      if (sessionEpoch === sessionEpochRef.current) showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setImportMode(null);
      setImportProgress(null);
    }
  };

  const handleDesktopImportFolder = async (useShred = shredAfterImport) => {
    try {
      const dir = await vaultApi.pickLocalFolderToImport();
      if (!dir || sessionEpoch !== sessionEpochRef.current) return;
      if (useShred) {
        const ok = await confirm({
          title: t("dialog.shredFolderTitle"),
          message: t("dialog.shredFolderMsg", { dir }),
          confirmText: t("dialog.shredFolderConfirm"),
          danger: true,
        });
        if (!ok || sessionEpoch !== sessionEpochRef.current) return;
      }
      setImportMode(useShred ? "shred" : "copy");
      setImportProgress(null);
      setShowImportOptions(false);
      const summary = await vaultApi.importLocalFolder(dir, currentFolderId, useShred);
      await finishImport(summary, summary.root_folder ? t("toast.importFolderSuccess", {
        name: summary.root_folder.name,
        files: summary.files_imported,
        folders: summary.folders_created,
        suffix: "",
      }) : t("imports.none"));
    } catch (err) {
      if (sessionEpoch === sessionEpochRef.current) showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setImportMode(null);
      setImportProgress(null);
    }
  };

  const handleWebUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploadProgress(0);
    try {
      const result = await vaultApi.uploadWebFiles(files, currentFolderId, setUploadProgress);
      await finishImport(result, t("toast.uploadStreamSuccess", { count: result.files_imported }));
    } catch (err) {
      if (sessionEpoch === sessionEpochRef.current) showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setUploadProgress(null);
      if (webFileInputRef.current) webFileInputRef.current.value = "";
      if (webFolderInputRef.current) webFolderInputRef.current.value = "";
    }
  };

  const handleDesktopDropPaths = useCallback(
    async (paths: string[], targetFolderId: string | null) => {
      if (paths.length === 0 || sessionEpoch !== sessionEpochRef.current) return;
      setImportMode("copy");
      setImportProgress(null);
      try {
        const summary = await vaultApi.importLocalPaths(paths, targetFolderId, false);
        const parts: string[] = [];
        if (summary.files_imported) parts.push(tGlobal("common.fileCount", { count: summary.files_imported }));
        if (summary.folders_created) parts.push(tGlobal("common.folderCount", { count: summary.folders_created }));
        await finishImport(summary, parts.length
          ? tGlobal("toast.dropImportSuccess", { parts: parts.join(tGlobal("common.listSeparator")), skipped: "" })
          : tGlobal("toast.noDropItems"));
      } catch (err) {
        if (sessionEpoch === sessionEpochRef.current) showToast(err instanceof Error ? err.message : String(err), "err");
      } finally {
        setImportMode(null);
        setImportProgress(null);
      }
    },
    [finishImport, showToast, sessionEpoch]
  );

  const handleWebDropUpload = useCallback(
    async (result: ExtractedDropResult, targetFolderId: string | null) => {
      setUploadProgress(0);
      try {
        const uploaded = await vaultApi.uploadWebFiles(result.groups, targetFolderId, setUploadProgress);
        const files = uploaded.files_imported;
        const folders = uploaded.folders_created;
        const message = files && folders ? tGlobal("toast.dropUploadWithFolders", { files, folders })
          : files ? tGlobal("toast.dropUploadFiles", { files })
          : folders ? tGlobal("toast.dropCreateDirs", { count: folders })
          : tGlobal("toast.dropDone");
        await finishImport({
          ...uploaded,
          skipped_items: [...result.skippedItems, ...uploaded.skipped_items],
        }, message);
      } catch (err) {
        if (sessionEpoch === sessionEpochRef.current) showToast(err instanceof Error ? err.message : String(err), "err");
      } finally {
        setUploadProgress(null);
      }
    },
    [finishImport, showToast, sessionEpoch]
  );

  const currentFolderDisplayName =
    breadcrumbs.length > 0 ? breadcrumbs[breadcrumbs.length - 1].name : t("common.rootFolder");
  const hasOpenModal = Boolean(
    previewFile ||
      detailsFile ||
      showNewFolder ||
      showNewText ||
      showImportOptions ||
      showImportReport ||
      destination ||
      batchRename ||
      tagTargets ||
      isDialogOpen ||
      mobileNavOpen ||
      mobileCreateOpen
  );

  const dropState = {
    isAuthenticated,
    libraryOpen,
    hasOpenModal,
    current: kindFilter === null && !search.active
      ? { id: currentFolderId, path: breadcrumbs.length ? "/" + breadcrumbs.map((f) => f.name).join("/") : currentFolderDisplayName }
      : undefined,
    readOnly,
    trashMode,
    busy: importing || uploadProgress !== null,
    showToast,
  };
  const dropStateRef = useRef(dropState);
  dropStateRef.current = dropState;

  const evaluateDropPolicy = useCallback((): { allowed: boolean; reason?: string } | null => {
    const st = dropStateRef.current;
    if (!st.isAuthenticated || !st.libraryOpen || st.hasOpenModal) return null;
    if (st.busy) {
      return { allowed: false, reason: tGlobal("drag.errImporting") };
    }
    if (st.readOnly) {
      return { allowed: false, reason: tGlobal("drag.errReadOnly") };
    }
    if (st.trashMode) {
      return { allowed: false, reason: tGlobal("drag.errTrash") };
    }
    return { allowed: true };
  }, []);

  // Desktop native Tauri v2 drag-and-drop (handles files, nested folders, and mixed drops directly in Rust)
  useEffect(() => {
    if (!isDesktop) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const preventBrowserNav = (e: DragEvent) => {
      if (hasDraggedFiles(e.dataTransfer)) {
        e.preventDefault();
      }
    };
    window.addEventListener("dragover", preventBrowserNav);
    window.addEventListener("drop", preventBrowserNav);

    vaultApi
      .onDesktopDragDrop?.((ev) => {
        if (cancelled) return;
        if (ev.type === "enter") {
          const policy = evaluateDropPolicy();
          if (!policy) {
            setDragOverlay(null);
            return;
          }
          setDragOverlay({
            allowed: policy.allowed,
            reason: policy.reason,
            itemCount: ev.paths.length,
          });
        } else if (ev.type === "over") {
          const policy = evaluateDropPolicy();
          if (!policy) {
            setDragOverlay(null);
          }
        } else if (ev.type === "leave") {
          setDragOverlay(null);
        } else if (ev.type === "drop") {
          setDragOverlay(null);
          const policy = evaluateDropPolicy();
          if (!policy) return;
          if (!policy.allowed) {
            if (policy.reason) dropStateRef.current.showToast(policy.reason, "err");
            return;
          }
          if (ev.paths.length > 0) {
            setDestination({ type: "desktop", paths: ev.paths, current: dropStateRef.current.current });
          }
        }
      })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Non-Tauri environment or listener unavailable
      });

    return () => {
      cancelled = true;
      unlisten?.();
      window.removeEventListener("dragover", preventBrowserNav);
      window.removeEventListener("drop", preventBrowserNav);
    };
  }, [isDesktop, evaluateDropPolicy]);

  // WebUI HTML5 drag-and-drop (supports single/multiple files, nested folders & empty folders)
  useEffect(() => {
    if (isDesktop) return;

    const resetDrag = () => {
      dragDepthRef.current = 0;
      setDragOverlay(null);
    };

    const onDragEnter = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      const policy = evaluateDropPolicy();
      if (!policy) {
        setDragOverlay(null);
        return;
      }
      setDragOverlay({
        allowed: policy.allowed,
        reason: policy.reason,
      });
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      const policy = evaluateDropPolicy();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = policy?.allowed ? "copy" : "none";
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setDragOverlay(null);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragOverlay(null);
      const policy = evaluateDropPolicy();
      if (!policy) return;
      if (!policy.allowed) {
        if (policy.reason) dropStateRef.current.showToast(policy.reason, "err");
        return;
      }
      const { current } = dropStateRef.current;
      const epoch = sessionEpochRef.current;
      // Browser drag data can only be read synchronously in this event.
      void extractDroppedEntries(e.dataTransfer).then((drop) => {
        if (epoch !== sessionEpochRef.current || !evaluateDropPolicy()?.allowed) return;
        if (drop.groups.some(g => g.files.length || g.emptyDirs.length) || drop.skippedItems.length) {
          setDestination({ type: "web", drop, current });
        } else {
          dropStateRef.current.showToast(tGlobal("drag.empty"), "err");
        }
      }).catch((err) => {
        if (epoch === sessionEpochRef.current) dropStateRef.current.showToast(String(err), "err");
      });
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);

    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", resetDrag);
      window.removeEventListener("blur", resetDrag);
    };
  }, [isDesktop, evaluateDropPolicy]);

  const handleRenameFolder = async (folder: FolderEntry) => {
    const next = await prompt({
      title: t("dialog.renameFolderTitle"),
      label: t("dialog.renameFolderLabel"),
      defaultValue: folder.name,
      placeholder: t("dialog.renameFolderPlaceholder"),
      confirmText: t("common.rename"),
    });
    if (!next || next.trim() === folder.name) return;
    try {
      await vaultApi.renameFolder(folder.id, next.trim());
      await refreshListing();
    } catch (err) {
      showToast(nameError(err), "err");
    }
  };

  const handleTogglePinFolder = async (folder: FolderEntry) => {
    const nextPinned = !folder.pinned;
    try {
      await vaultApi.setFolderPinned(folder.id, nextPinned);
      await refreshListing();
      showToast(
        nextPinned
          ? t("toast.folderPinned", { name: folder.name })
          : t("toast.folderUnpinned", { name: folder.name })
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleDeleteFolder = async (folder: FolderEntry) => {
    const ok = await confirm({
      title: t("dialog.trashFolderTitle"),
      message: t("dialog.trashFolderMsg", { name: folder.name }),
      confirmText: t("list.moveToTrash"),
      danger: false,
    });
    if (!ok) return;
    try {
      await vaultApi.deleteFolder(folder.id);
      if (currentFolderId === folder.id) setCurrentFolderId(folder.parent_id);
      await refreshListing();
      await refreshStatus();
      showToast(t("toast.folderTrashed"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleRenameFile = async (file: FileEntry) => {
    const next = await prompt({
      title: t("dialog.renameFileTitle"),
      label: t("dialog.renameFileLabel"),
      defaultValue: file.name,
      selectionEnd: splitFilename(file.name)[0].length,
      placeholder: t("dialog.renameFilePlaceholder"),
      confirmText: t("common.rename"),
    });
    if (!next || next.trim() === file.name) return;
    try {
      await vaultApi.renameFile(file.id, next.trim());
      await refreshListing();
    } catch (err) {
      showToast(nameError(err), "err");
    }
  };

  const handleDeleteFile = async (file: FileEntry) => {
    try {
      await vaultApi.deleteFile(file.id);
      await refreshListing();
      await refreshStatus();
      showToast(t("toast.fileTrashed", { name: file.name }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleRestoreFile = async (file: FileEntry) => {
    try {
      await vaultApi.restoreFile(file.id);
      await refreshListing({ includeMetaInTrash: true });
      await refreshStatus();
      showToast(t("toast.fileRestored", { name: file.name }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleRestoreFolder = async (info: TrashedFolderInfo) => {
    try {
      await vaultApi.restoreFolder(info.folder.id);
      await refreshListing({ includeMetaInTrash: true });
      await refreshStatus();
      showToast(
        t("toast.folderRestored", { name: info.folder.name, count: info.nested_files })
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handlePurgeFile = async (file: FileEntry) => {
    const ok = await confirm({
      title: t("dialog.purgeFileTitle"),
      message: t("dialog.purgeFileMsg", { name: file.name }),
      confirmText: t("common.deletePermanently"),
      danger: true,
    });
    if (!ok) return;
    try {
      await vaultApi.purgeFile(file.id);
      await refreshListing({ includeMetaInTrash: true });
      await refreshStatus();
      showToast(t("toast.filePurged"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handlePurgeFolder = async (
    info: TrashedFolderInfo,
    navigateToAfterPurge?: string | null
  ): Promise<boolean> => {
    const ok = await confirm({
      title: t("dialog.purgeFolderTitle"),
      message: t("dialog.purgeFolderMsg", { name: info.folder.name, count: info.nested_files }),
      confirmText: t("common.deletePermanently"),
      danger: true,
    });
    if (!ok) return false;
    try {
      await vaultApi.purgeFolder(info.folder.id);
      if (navigateToAfterPurge !== undefined) {
        markPendingTrashMetaRefresh();
        setTrashFolderId(navigateToAfterPurge);
      } else {
        await refreshListing({ includeMetaInTrash: true });
      }
      await refreshStatus();
      showToast(t("toast.folderPurged"));
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
      return false;
    }
  };

  const handleEmptyTrash = async () => {
    const count = trashListing?.total_trashed_files ?? 0;
    const size = trashListing?.total_trashed_bytes ?? 0;
    const ok = await confirm({
      title: t("dialog.emptyTrashTitle"),
      message: t("dialog.emptyTrashMsg", { count, size: formatBytes(size) }),
      confirmText: t("dialog.emptyTrashConfirm"),
      danger: true,
    });
    if (!ok) return;
    try {
      await vaultApi.emptyTrash();
      clearSessionCoverCache();
      markPendingTrashMetaRefresh();
      setTrashFolderId(null);
      await refreshListing({ includeMetaInTrash: true });
      await refreshStatus();
      showToast(t("toast.trashEmptied"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleRevealInExplorer = useCallback(
    async (path: string, select = true) => {
      if (!isDesktop) return;
      try {
        await vaultApi.revealInExplorer(path, select);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "err");
      }
    },
    [isDesktop, showToast]
  );

  const handleCopyImage = async (file: FileEntry) => {
    if (!isDesktop || !isCopyableRasterImage(file)) return;
    try {
      const info = await vaultApi.copyImageToClipboard(file.id);
      showToast(t("toast.imageCopied", { width: info.width, height: info.height }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleExportFile = async (file: FileEntry) => {
    if (!isDesktop) return;
    try {
      const dest = await vaultApi.pickExportPath(file.name);
      if (!dest) return;
      await vaultApi.exportFile(file.id, dest);
      showToast(t("toast.fileExported", { name: file.name }), "ok", {
        label: t("common.openDirectory"),
        onClick: () => {
          void handleRevealInExplorer(dest, true);
        },
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleExportFolder = async (folder: FolderEntry) => {
    if (!isDesktop || exporting) return;
    try {
      const destDir = await vaultApi.pickExportDirectory(
        t("toast.pickExportFolderPrompt", { name: folder.name })
      );
      if (!destDir) return;
      setExporting(true);
      setExportProgress(null);
      const summary = await vaultApi.exportItemsToDir([], [folder.id], destDir);
      const failedCount = summary.failed_files?.length ?? 0;
      const msg =
        failedCount > 0
          ? t("toast.folderExportPartial", {
              name: folder.name,
              failed: failedCount,
              ok: summary.files_exported,
            })
          : summary.files_exported === 0
            ? t("toast.folderExportEmpty", {
                name: folder.name,
                folders: summary.folders_created,
              })
            : t("toast.folderExportSuccess", {
                name: folder.name,
                files: summary.files_exported,
                folders: summary.folders_created,
              });
      showToast(msg, failedCount > 0 ? "err" : "ok", {
        label: t("common.openDirectory"),
        onClick: () => {
          void handleRevealInExplorer(summary.target_path, true);
        },
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setExporting(false);
      setExportProgress(null);
    }
  };

  const handleMoveFiles = async (targetFolderId: string | null) => {
    if (!destination || movingBusy || readOnly) return;
    if (destination.type !== "move") {
      setDestination(null);
      if (destination.type === "desktop") await handleDesktopDropPaths(destination.paths, targetFolderId);
      else await handleWebDropUpload(destination.drop, targetFolderId);
      return;
    }
    const uniqueFiles = dedupeFilesById(destination.files);
    const folderIds = destination.folders.map((folder) => folder.id);
    const total = uniqueFiles.length + folderIds.length;
    if (total === 0) return;

    setMovingBusy(true);
    let movedCount = 0;
    try {
      if (total === 1 && !folderIds.length) {
        const single = uniqueFiles[0];
        const updated = await vaultApi.moveFile(single.id, targetFolderId);
        if (updated && (updated.folder_id ?? null) !== (targetFolderId ?? null)) {
          throw new Error(t("toast.moveFailed"));
        }
        const sameTargetUnchanged =
          (single.folder_id ?? null) === (targetFolderId ?? null) &&
          (!updated || updated.updated_at === single.updated_at);
        movedCount = sameTargetUnchanged ? 0 : 1;
      } else {
        const ids = uniqueFiles.map((f) => f.id);
        const rawMoved = folderIds.length
          ? await vaultApi.batchMoveFiles(ids, targetFolderId, folderIds)
          : await vaultApi.batchMoveFiles(ids, targetFolderId);
        movedCount =
          typeof rawMoved === "number" && Number.isFinite(rawMoved)
            ? Math.max(0, Math.min(total, Math.trunc(rawMoved)))
            : 0;
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
      setMovingBusy(false);
      return;
    }

    const skipped = Math.max(0, total - movedCount);
    const resultMsg =
      movedCount === 0
        ? t("toast.fileMovedNone")
        : skipped > 0
          ? t("toast.fileMovedPartial", { moved: movedCount, skipped })
          : total === 1
            ? t("toast.fileMovedOne")
            : t("toast.fileMovedMany", { count: movedCount });

    setDestination(null);
    clearSelection();
    try {
      const refreshRes = await refreshListing({ suppressErrorToast: true });
      if (!refreshRes.ok) {
        showToast(
          t("toast.moveRefreshFailed", {
            result: movedCount === 0 ? t("toast.batchNoChangeOnly") : resultMsg,
            reason: refreshRes.error ?? "",
          }),
          "err"
        );
      } else {
        showToast(resultMsg);
      }
    } finally {
      setMovingBusy(false);
    }
  };

  const handleBatchMoveOpen = () => {
    if (!listing || !selectedCount || readOnly) return;
    setDestination({
      type: "move",
      files: sortedFiles.filter((f) => selectedFileIds.has(f.id)),
      folders: sortedFolders.filter((f) => selectedFolderIds.has(f.id)),
    });
  };

  const editTags = (item: FileEntry | FolderEntry) => {
    setMobileNavOpen(false);
    setTagTargets("folder_id" in item ? { files: [item], folders: [] } : { files: [], folders: [item] });
  };

  const tagAction = (item: FileEntry | FolderEntry) => (
    <button type="button" onClick={() => editTags(item)} title={t("tags.edit")}
      aria-label={t("tags.editItem", { name: item.name })}
      className="p-1 rounded-md hover:bg-zinc-700 text-zinc-300 hover:text-emerald-300 cursor-pointer">
      <Tags className="size-3.5" />
    </button>
  );

  const handleBatchTagsOpen = () => {
    if (!listing || !selectedCount || readOnly || trashMode) return;
    setTagTargets({
      folders: sortedFolders.filter(item => selectedFolderIds.has(item.id)),
      files: sortedFiles.filter(item => selectedFileIds.has(item.id)),
    });
  };

  const entryMetadata = (item: FolderEntry | FileEntry) => (
    <EntryMetadata tags={item.tags} search={search} selecting={isSelecting}
      path={search.active ? folderPath("folder_id" in item ? item.folder_id : item.parent_id) : undefined} />
  );

  const handleBatchRenameOpen = () => {
    if (!listing || !selectedCount || readOnly || trashMode) return;
    const entries = renameSelection(
      sortedFolders.filter((f) => selectedFolderIds.has(f.id)),
      sortedFiles.filter((f) => selectedFileIds.has(f.id))
    );
    if (entries.length) setBatchRename(entries);
  };

  const backToLibrary = () => {
    if (!isDesktop && navStackRef.current.length > 1) {
      window.history.back();
    } else {
      setWorkspacePage(null);
    }
  };

  const openLibrary = (kind: FileKind | null, folderId: string | null = null, keepFilters = false) => {
    if (keepFilters && search.active) {
      collapseSearch();
      search.setOptions({ ...search.options, scope: "all" });
    } else {
      resetSearch();
    }
    setWorkspacePage(null);
    setTrashMode(false);
    setTrashFolderId(null);
    setKindFilter(kind);
    if (!kind) setCurrentFolderId(folderId);
    setMobileNavOpen(false);
    setMobileCreateOpen(false);
  };

  const openTrash = () => {
    setWorkspacePage(null);
    setTrashMode(true);
    setTrashFolderId(null);
    setTrashField("deleted_at");
    setTrashDir("desc");
    setKindFilter(null);
    resetSearch();
    setMobileNavOpen(false);
    setMobileCreateOpen(false);
  };

  const locateFile = (file: Pick<FileEntry, "id" | "folder_id">) => {
    libraryOrigin.current = null;
    openLibrary(null, file.folder_id);
    revealInFolder(file);
  };

  const finishFileChange = async (result: string) => {
    const refreshed = await refreshListing({ includeMetaInTrash: true, suppressErrorToast: true });
    await refreshStatus();
    if (refreshed.ok) showToast(result);
    else showToast(t("toast.moveRefreshFailed", { result, reason: refreshed.error ?? "" }), "err");
  };

  const finishTrashBatch = async (
    action: "toast.batchTrashed" | "toast.batchRestored" | "toast.batchPurged",
    affected: number
  ) => {
    // Folder operations count descendants, so the count is not a count of selected roots.
    const includesFolders = selectedFolderIds.size > 0;
    const summary = includesFolders
      ? t("toast.batchAffectedTree", { count: affected })
      : t("common.fileCount", { count: affected });
    const skipped = includesFolders ? 0 : Math.max(0, selectedFileIds.size - affected);
    clearSelection();
    const refreshed = await refreshListing({ includeMetaInTrash: true, suppressErrorToast: true });
    await refreshStatus();
    const result = affected === 0
      ? (refreshed.ok ? t("toast.batchNoChange") : t("toast.batchNoChangeOnly"))
      : t(action, { summary }) + (skipped ? t("toast.batchSkipped", { count: skipped }) : "");
    if (!refreshed.ok) {
      showToast(t("toast.moveRefreshFailed", { result, reason: refreshed.error ?? "" }), "err");
    } else {
      showToast(result, skipped && affected > 0 ? "err" : "ok");
    }
  };

  const handleBatchDelete = async () => {
    if (selectedCount === 0 || batchBusy) return;
    const ok = await confirm({
      title: t("dialog.batchTrashTitle"),
      message: t("dialog.batchTrashMsg", { summary: selectedSummaryText }),
      confirmText: t("list.moveToTrash"),
      danger: false,
    });
    if (!ok) return;
    setBatchBusy(true);
    try {
      const folderIds = Array.from(selectedFolderIds);
      const fileIds = Array.from(selectedFileIds);
      const affected = await vaultApi.batchDeleteItems(fileIds, folderIds);
      if (currentFolderId && selectedFolderIds.has(currentFolderId)) {
        setCurrentFolderId(null);
      }
      await finishTrashBatch("toast.batchTrashed", affected);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchExport = async () => {
    if (!isDesktop || selectedCount === 0 || batchBusy || exporting) return;
    try {
      const destDir = await vaultApi.pickExportDirectory(t("toast.pickBatchExportPrompt"));
      if (!destDir) return;
      setBatchBusy(true);
      setExporting(true);
      setExportProgress(null);
      const fileIds = Array.from(selectedFileIds);
      const folderIds = Array.from(selectedFolderIds);
      const summary = await vaultApi.exportItemsToDir(fileIds, folderIds, destDir);
      const parts: string[] = [];
      if (summary.files_exported > 0) {
        parts.push(t("common.fileCount", { count: summary.files_exported }));
      }
      if (summary.folders_created > 0) {
        parts.push(t("common.folderCount", { count: summary.folders_created }));
      }
      const failedCount = summary.failed_files?.length ?? 0;
      const singleFolderOnly = fileIds.length === 0 && folderIds.length === 1;
      showToast(
        failedCount > 0
          ? t("toast.batchExportPartial", {
              ok: summary.files_exported,
              failed: failedCount,
            })
          : parts.length > 0
            ? t("toast.batchExportSuccess", { parts: parts.join(t("common.listSeparator")) })
            : t("toast.batchExportDone"),
        failedCount > 0 ? "err" : "ok",
        {
          label: t("common.openDirectory"),
          onClick: () => {
            void handleRevealInExplorer(summary.target_path, singleFolderOnly);
          },
        }
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBatchBusy(false);
      setExporting(false);
      setExportProgress(null);
    }
  };

  const handleBatchRestore = async () => {
    if (selectedCount === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      const affected = await vaultApi.batchRestoreItems(
        Array.from(selectedFileIds),
        Array.from(selectedFolderIds)
      );
      await finishTrashBatch("toast.batchRestored", affected);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchPurge = async () => {
    if (selectedCount === 0 || batchBusy) return;
    const ok = await confirm({
      title: t("dialog.batchPurgeTitle"),
      message: t("dialog.batchPurgeMsg", { summary: selectedSummaryText }),
      confirmText: t("common.deletePermanently"),
      danger: true,
    });
    if (!ok) return;
    setBatchBusy(true);
    try {
      const affected = await vaultApi.batchPurgeItems(
        Array.from(selectedFileIds),
        Array.from(selectedFolderIds)
      );
      await finishTrashBatch("toast.batchPurged", affected);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBatchBusy(false);
    }
  };

  const openBatchWorkspaceContextMenu = (e: React.MouseEvent) => {
    const items: ContextMenuItem[] = [];
    if (!readOnly && selectedCount > 0) {
      items.push({
        id: "batch-move",
        label: t("menu.batchMoveFiles", { count: selectedCount }),
        icon: <FolderInput className="w-3.5 h-3.5 text-emerald-400" />,
        onSelect: () => handleBatchMoveOpen(),
      }, {
        id: "batch-rename",
        label: t("rename.batch"),
        icon: <Pencil className="w-3.5 h-3.5 text-emerald-400" />,
        onSelect: handleBatchRenameOpen,
      }, {
        id: "batch-tags",
        label: t("tags.edit"),
        icon: <Tags className="size-3.5 text-emerald-400" />,
        onSelect: handleBatchTagsOpen,
      });
    }
    if (isDesktop && selectedCount > 0) {
      items.push({
        id: "batch-export",
        label: t("menu.batchExport", { summary: selectedSummaryText }),
        icon: <Download className="w-3.5 h-3.5 text-emerald-400" />,
        onSelect: () => handleBatchExport(),
      });
    }
    if (!readOnly) {
      if (items.length > 0) items.push({ type: "divider", id: "div-batch-ws" });
      items.push({
        id: "batch-delete",
        label: t("menu.batchTrash", { count: selectedCount }),
        icon: <Trash2 className="w-3.5 h-3.5" />,
        danger: true,
        onSelect: () => handleBatchDelete(),
      });
    }
    if (items.length > 0) {
      items.push(
        { type: "divider", id: "div-batch-clear" },
        {
          id: "batch-clear",
          label: t("batch.clearSelection"),
          icon: <X className="w-3.5 h-3.5" />,
          onSelect: () => clearSelection(),
        }
      );
      setContextMenu({ x: e.clientX, y: e.clientY, items });
    }
  };

  const openBatchTrashContextMenu = (e: React.MouseEvent) => {
    if (readOnly) return;
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          id: "batch-trash-restore",
          label: t("menu.batchRestore", { count: selectedCount }),
          icon: <RotateCcw className="w-3.5 h-3.5 text-emerald-400" />,
          onSelect: () => handleBatchRestore(),
        },
        { type: "divider", id: "div-batch-trash" },
        {
          id: "batch-trash-purge",
          label: t("menu.batchPurge", { count: selectedCount }),
          icon: <Trash2 className="w-3.5 h-3.5" />,
          danger: true,
          onSelect: () => handleBatchPurge(),
        },
        { type: "divider", id: "div-batch-trash-clear" },
        {
          id: "batch-trash-clear",
          label: t("batch.clearSelection"),
          icon: <X className="w-3.5 h-3.5" />,
          onSelect: () => clearSelection(),
        },
      ],
    });
  };

  const openFileContextMenu = (e: React.MouseEvent, file: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    if (selectedCount > 1 && selectedFileIds.has(file.id)) {
      openBatchWorkspaceContextMenu(e);
      return;
    }
    const items: ContextMenuItem[] = [
      {
        id: "open",
        label: t("menu.openPreview"),
        icon: <Eye className="w-3.5 h-3.5 text-emerald-400" />,
        onSelect: () => setPreviewFile(file),
      },
      {
        id: "file-details",
        label: t("menu.viewDetails"),
        icon: <Info className="w-3.5 h-3.5 text-sky-400" />,
        onSelect: () => setDetailsFile(file),
      },
    ];
    if (kindFilter !== null || search.active) {
      const parentName = file.folder_id
        ? listing?.all_folders.find((f) => f.id === file.folder_id)?.name ??
          t("common.parentFolderFallback")
        : t("common.rootFolder");
      items.push({
        id: "locate-folder",
        label: t("menu.locateParent", { name: parentName }),
        icon: <Folder className="w-3.5 h-3.5 text-amber-400" />,
        onSelect: () => {
          locateFile(file);
        },
      });
    }
    if (!readOnly || isDesktop) {
      items.push({
        id: "toggle-sel-file",
        label: selectedFileIds.has(file.id) ? t("menu.uncheckFile") : t("menu.checkFile"),
        icon: <CheckSquare className="w-3.5 h-3.5" />,
        onSelect: () => toggleSelectItem("file", file.id),
      });
    }
    if (!readOnly) {
      items.push(
        {
          id: "rename",
          label: t("common.rename"),
          icon: <Pencil className="w-3.5 h-3.5" />,
          onSelect: () => handleRenameFile(file),
        },
        {
          id: "file-tags",
          label: t("tags.edit"),
          icon: <Tags className="size-3.5 text-emerald-400" />,
          onSelect: () => editTags(file),
        },
        {
          id: "move",
          label: t("menu.moveToDirDots"),
          icon: <FolderInput className="w-3.5 h-3.5" />,
          onSelect: () => moveFile(file),
        }
      );
    }
    if (isDesktop && isCopyableRasterImage(file)) {
      items.push({
        id: "copy-image",
        label: t("menu.copyImage"),
        icon: <Copy className="w-3.5 h-3.5 text-emerald-400" />,
        onSelect: () => void handleCopyImage(file),
      });
    }
    if (isDesktop) {
      items.push({
        id: "export",
        label: t("menu.exportExternalDots"),
        icon: <Download className="w-3.5 h-3.5" />,
        onSelect: () => handleExportFile(file),
      });
    }
    if (!readOnly) {
      items.push(
        { type: "divider", id: "div-file-del" },
        {
          id: "delete",
          label: t("list.moveToTrash"),
          icon: <Trash2 className="w-3.5 h-3.5" />,
          danger: true,
          onSelect: () => handleDeleteFile(file),
        }
      );
    }
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const openTrashFileContextMenu = (e: React.MouseEvent, file: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    if (selectedCount > 1 && selectedFileIds.has(file.id)) {
      openBatchTrashContextMenu(e);
      return;
    }
    const items: ContextMenuItem[] = [
      {
        id: "trash-preview",
        label: t("menu.readOnlyPreview"),
        icon: <Eye className="w-3.5 h-3.5 text-emerald-400" />,
        onSelect: () => setPreviewFile(file),
      },
      {
        id: "trash-details",
        label: t("menu.viewDetails"),
        icon: <Info className="w-3.5 h-3.5 text-sky-400" />,
        onSelect: () => setDetailsFile(file),
      },
    ];
    if (!readOnly) {
      items.push(
        {
          id: "trash-toggle-sel-file",
          label: selectedFileIds.has(file.id) ? t("menu.uncheckFile") : t("menu.checkFile"),
          icon: <CheckSquare className="w-3.5 h-3.5" />,
          onSelect: () => toggleSelectItem("file", file.id),
        },
        {
          id: "trash-restore",
          label: t("menu.restoreFile"),
          icon: <RotateCcw className="w-3.5 h-3.5 text-emerald-400" />,
          onSelect: () => handleRestoreFile(file),
        },
        { type: "divider", id: "div-trash-f" },
        {
          id: "trash-purge",
          label: t("menu.purgeIrreversible"),
          icon: <Trash2 className="w-3.5 h-3.5" />,
          danger: true,
          onSelect: () => handlePurgeFile(file),
        }
      );
    }
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const openTrashFolderContextMenu = (e: React.MouseEvent, info: TrashedFolderInfo) => {
    e.preventDefault();
    e.stopPropagation();
    if (!readOnly && selectedCount > 1 && selectedFolderIds.has(info.folder.id)) {
      openBatchTrashContextMenu(e);
      return;
    }
    const items: ContextMenuItem[] = [
      {
        id: "trash-open-dir",
        label: t("menu.openViewInside"),
        icon: <Folder className="w-3.5 h-3.5 text-amber-400" />,
        onSelect: () => setTrashFolderId(info.folder.id),
      },
    ];
    if (!readOnly) {
      items.push(
        {
          id: "trash-toggle-sel-dir",
          label: selectedFolderIds.has(info.folder.id) ? t("menu.uncheckFile") : t("menu.checkFolder"),
          icon: <CheckSquare className="w-3.5 h-3.5" />,
          onSelect: () => toggleSelectItem("folder", info.folder.id),
        },
        {
          id: "trash-restore-dir",
          label: t("menu.restoreWholeFolder"),
          icon: <RotateCcw className="w-3.5 h-3.5 text-emerald-400" />,
          onSelect: () => handleRestoreFolder(info),
        },
        { type: "divider", id: "div-trash-d" },
        {
          id: "trash-purge-dir",
          label: t("menu.purgeFolderAndFiles"),
          icon: <Trash2 className="w-3.5 h-3.5" />,
          danger: true,
          onSelect: () => handlePurgeFolder(info),
        }
      );
    }
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const openFolderContextMenu = (
    e: React.MouseEvent,
    folder: FolderEntry,
    fromSidebar = false
  ) => {
    e.preventDefault();
    e.stopPropagation();
    if (!fromSidebar && selectedCount > 1 && selectedFolderIds.has(folder.id)) {
      openBatchWorkspaceContextMenu(e);
      return;
    }
    const items: ContextMenuItem[] = [
      {
        id: "open-folder",
        label: t("menu.openFolder"),
        icon: <Folder className="w-3.5 h-3.5 text-amber-400" />,
        onSelect: () => openLibrary(null, folder.id),
      },
    ];
    if (!readOnly && !fromSidebar) {
      items.push({
        id: "toggle-sel-folder",
        label: selectedFolderIds.has(folder.id) ? t("menu.uncheckFile") : t("menu.checkFolder"),
        icon: <CheckSquare className="w-3.5 h-3.5" />,
        onSelect: () => toggleSelectItem("folder", folder.id),
      });
    }
    if (!readOnly) {
      items.push(
        {
          id: "pin-folder",
          label: folder.pinned ? t("nav.unpin") : t("nav.pinToSidebar"),
          icon: folder.pinned ? (
            <PinOff className="w-3.5 h-3.5 text-zinc-400" />
          ) : (
            <Pin className="w-3.5 h-3.5 text-emerald-400" />
          ),
          onSelect: () => void handleTogglePinFolder(folder),
        },
        {
          id: "move-folder",
          label: t("menu.moveToDirDots"),
          icon: <FolderInput className="w-3.5 h-3.5" />,
          onSelect: () => { setMobileNavOpen(false); moveFolder(folder); },
        },
        {
          id: "rename-folder",
          label: t("menu.renameFolder"),
          icon: <Pencil className="w-3.5 h-3.5" />,
          onSelect: () => handleRenameFolder(folder),
        },
        {
          id: "folder-tags",
          label: t("tags.edit"),
          icon: <Tags className="size-3.5 text-emerald-400" />,
          onSelect: () => editTags(folder),
        }
      );
    }
    if (isDesktop) {
      items.push({
        id: "export-folder",
        label: t("menu.exportFolderDots"),
        icon: <Download className="w-3.5 h-3.5 text-emerald-400" />,
        onSelect: () => void handleExportFolder(folder),
      });
    }
    if (!readOnly) {
      items.push(
        { type: "divider", id: "div-folder-del" },
        {
          id: "delete-folder",
          label: t("list.moveToTrash"),
          icon: <Trash2 className="w-3.5 h-3.5" />,
          danger: true,
          onSelect: () => handleDeleteFolder(folder),
        }
      );
    }
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const openWorkspaceContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const items: ContextMenuItem[] = [];
    if (canImportInCurrentView) {
      items.push(
        {
          id: "ctx-import",
          label: isDesktop ? t("menu.importLocalFilesDots") : t("menu.uploadFilesDots"),
          icon: <Upload className="w-3.5 h-3.5 text-emerald-400" />,
          onSelect: () =>
            isDesktop ? setShowImportOptions(true) : webFileInputRef.current?.click(),
        },
        {
          id: "ctx-import-folder",
          label: isDesktop ? t("menu.importWholeFolderDots") : t("menu.uploadWholeFolderDots"),
          icon: <FolderUp className="w-3.5 h-3.5 text-emerald-400" />,
          onSelect: () =>
            isDesktop ? handleDesktopImportFolder(false) : webFolderInputRef.current?.click(),
        }
      );
    }
    if (canCreateTextInCurrentView) {
      items.push({
        id: "ctx-new-text",
        label: t("menu.newEncryptedText"),
        icon: <FilePlus2 className="w-3.5 h-3.5 text-emerald-400" />,
        onSelect: () => setShowNewText(true),
      });
    }
    if (canCreateFolderInCurrentView) {
      items.push({
        id: "ctx-new-folder",
        label: t("menu.newEncryptedFolder"),
        icon: <FolderPlus className="w-3.5 h-3.5 text-amber-400" />,
        onSelect: () => setShowNewFolder(true),
      });
    }
    if (items.length > 0) {
      items.push({ type: "divider", id: "div-ws-1" });
    }
    if (isAllFilesView && currentFolderId !== null) {
      items.push({
        id: "ctx-parent-dir",
        label: t("toolbar.backUpFolder"),
        icon: <ArrowLeft className="w-3.5 h-3.5" />,
        onSelect: () => {
          const parentId =
            breadcrumbs.length >= 2 ? breadcrumbs[breadcrumbs.length - 2].id : null;
          openLibrary(null, parentId);
        },
      });
    }
    items.push(
      ...(totalSelectableCount > 0 && (!readOnly || isDesktop)
        ? [
            {
              id: "ctx-select-all",
              label: isAllSelected
                ? t("batch.unselectAll")
                : partialSelection ? selectLoadedLabel : t("menu.selectAllCurrent", { count: totalSelectableCount }),
              icon: <CheckSquare className="w-3.5 h-3.5 text-emerald-400" />,
              shortcut: "Ctrl+A",
              onSelect: () => toggleSelectAllCurrent(),
            },
          ]
        : []),
      {
        id: "ctx-toggle-view",
        label: viewMode === "grid" ? t("menu.switchListView") : t("menu.switchGridView"),
        icon:
          viewMode === "grid" ? (
            <List className="w-3.5 h-3.5" />
          ) : (
            <LayoutGrid className="w-3.5 h-3.5" />
          ),
        onSelect: () => setViewMode((v) => (v === "grid" ? "list" : "grid")),
      },
      {
        id: "ctx-refresh",
        label: t("menu.refreshList"),
        icon: <RefreshCw className="w-3.5 h-3.5" />,
        onSelect: () => {
          refreshListing();
        },
      }
    );
    if (kindFilter !== null) {
      items.push(
        { type: "divider", id: "div-ws-nav" },
        {
          id: "ctx-go-all-files",
          label: t("menu.goAllFilesManage"),
          icon: <HardDrive className="w-3.5 h-3.5 text-emerald-400" />,
          onSelect: () => openLibrary(null),
        }
      );
    }
    items.push(
      { type: "divider", id: "div-ws-2" },
      {
        id: "ctx-lock",
        label: t(isDesktop ? "nav.lockVaultNow" : "nav.logout"),
        icon: isDesktop ? <Lock className="w-3.5 h-3.5" /> : <LogOut className="w-3.5 h-3.5" />,
        danger: true,
        onSelect: handleLock,
      }
    );
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const openTrashWorkspaceContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const items: ContextMenuItem[] = [];
    if (trashFolderId) {
      items.push(
        {
          id: "ctx-trash-parent",
          label: t("toolbar.backUpFolder"),
          icon: <ArrowLeft className="w-3.5 h-3.5" />,
          onSelect: () => {
            const bc = trashListing?.breadcrumbs ?? [];
            setTrashFolderId(bc.length >= 2 ? bc[bc.length - 2].id : null);
          },
        },
        { type: "divider", id: "div-trash-nav" }
      );
    }
    if (totalSelectableCount > 0 && !readOnly) {
      items.push({
        id: "ctx-trash-select-all",
        label: isAllSelected
          ? t("batch.unselectAll")
          : partialSelection
            ? selectLoadedLabel
            : trashFolderId
              ? t("menu.selectAllTrashDir", { count: totalSelectableCount })
              : t("menu.selectAllTrashRoot", { count: totalSelectableCount }),
        icon: <CheckSquare className="w-3.5 h-3.5 text-emerald-400" />,
        shortcut: "Ctrl+A",
        onSelect: () => toggleSelectAllCurrent(),
      });
    }
    items.push(
      {
        id: "ctx-trash-toggle-view",
        label: viewMode === "grid" ? t("menu.switchListView") : t("menu.switchGridView"),
        icon:
          viewMode === "grid" ? (
            <List className="w-3.5 h-3.5" />
          ) : (
            <LayoutGrid className="w-3.5 h-3.5" />
          ),
        onSelect: () => setViewMode((v) => (v === "grid" ? "list" : "grid")),
      },
      {
        id: "ctx-trash-refresh",
        label: t("menu.refreshTrash"),
        icon: <RefreshCw className="w-3.5 h-3.5" />,
        onSelect: () => {
          refreshListing();
        },
      }
    );
    const hasTrashItems = Boolean(
      trashListing && (trashListing.folders.length > 0 || trashListing.files.length > 0)
    );
    if (!trashFolderId && !readOnly && hasTrashItems) {
      items.push(
        { type: "divider", id: "div-trash-empty" },
        {
          id: "ctx-trash-empty",
          label: t("toolbar.emptyTrash"),
          icon: <Trash2 className="w-3.5 h-3.5" />,
          danger: true,
          onSelect: () => handleEmptyTrash(),
        }
      );
    }
    items.push(
      { type: "divider", id: "div-trash-lock" },
      {
        id: "ctx-trash-lock",
        label: t(isDesktop ? "nav.lockVaultNow" : "nav.logout"),
        icon: isDesktop ? <Lock className="w-3.5 h-3.5" /> : <LogOut className="w-3.5 h-3.5" />,
        danger: true,
        onSelect: handleLock,
      }
    );
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const openMenuAtButton = (
    e: React.MouseEvent<HTMLButtonElement>,
    handler: (ev: React.MouseEvent) => void
  ) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    const synthetic = {
      preventDefault: () => {},
      stopPropagation: () => {},
      clientX: r.right,
      clientY: r.bottom + 4,
    } as React.MouseEvent;
    handler(synthetic);
  };

  if (bootLoading) {
    return (
      <div className="rv-viewport bg-zinc-950 flex items-center justify-center text-zinc-400 gap-3">
        <Loader2 className="w-5 h-5 animate-spin text-emerald-500" />
        <span className="text-sm">{t("app.initializing")}</span>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <>
        <LockScreen
          isDesktop={isDesktop}
          desktopStatus={desktopStatus}
          lanStatus={lanAuth}
          themeMode={themeMode}
          onThemeChange={setThemeMode}
          onUnlocked={refreshStatus}
          onStatusRefresh={refreshStatus}
        />
        <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
      </>
    );
  }

  const stats = listing?.stats ?? desktopStatus?.stats ?? null;

  const isTrashListView =
    trashMode &&
    viewMode === "list" &&
    Boolean(trashListing && (trashListing.folders.length > 0 || trashListing.files.length > 0));
  const isMainListView =
    !trashMode &&
    viewMode === "list" &&
    Boolean(listing && (listing.folders.length > 0 || listing.files.length > 0));
  const isListTableScroll = isTrashListView || isMainListView;

  const partialSelection = !library.continuous ? pages > 1 : totalSelectableCount < totalItems;
  const selectLoadedLabel = t(library.continuous ? "batch.selectLoaded" : "pages.select", { count: totalSelectableCount });

  const loadMoreSentinel = hasMoreFiles ? (
    <div
      ref={loadMoreRef}
      className="py-4 flex items-center justify-center gap-3 text-xs text-zinc-500"
    >
      <span>
        {t("list.loadedPartial", {
          shown: Math.min(visibleLimit, totalDisplayedFiles),
          total: totalKnownFiles,
        })}
      </span>
      <button
        type="button"
        disabled={pagedMeta.loadingMore}
        onClick={handleLoadMore}
        className="px-3 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 transition cursor-pointer disabled:opacity-60 disabled:cursor-wait inline-flex items-center gap-1.5"
      >
        {pagedMeta.loadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
        {pagedMeta.loadingMore ? t("list.loadingMore") : t("list.loadMore")}
      </button>
    </div>
  ) : null;

  const renderSidebarContent = (isDrawer: boolean) => (
    <>
      {/* Brand */}
      <div className="h-14 px-4 border-b border-zinc-800/80 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5">
          {isPortable ? (
            <img src={portableIcon} alt="" className="size-8" />
          ) : (
            <div className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <Shield className="w-4 h-4" />
            </div>
          )}
          <div>
            <div className="text-sm font-semibold tracking-tight leading-none">RustVault</div>
            {!isDesktop && (
              <div className="text-[10px] text-emerald-400/80 mt-1">
                {t(readOnly ? "app.taglineWebReadOnly" : "app.taglineWeb")}
              </div>
            )}
          </div>
        </div>
        {isDrawer && (
          <button
            type="button"
            aria-label={t("nav.closeMenu")}
            onClick={() => setMobileNavOpen(false)}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Category Filters */}
      <div className="p-3 space-y-1 flex-1 overflow-y-auto">
        <div className="px-2.5 py-1 text-[11px] font-medium text-zinc-500 uppercase tracking-wider">
          {t("nav.categories")}
        </div>
        {[
          { key: "all", label: t("nav.allFiles"), kind: null as FileKind | null, count: stats?.total_files, icon: HardDrive },
          { key: "text", label: t("nav.textAndNotes"), kind: "text" as FileKind, count: stats?.text_count, icon: FileText },
          { key: "video", label: t("nav.videos"), kind: "video" as FileKind, count: stats?.video_count, icon: Film },
          { key: "audio", label: t("nav.audios"), kind: "audio" as FileKind, count: stats?.audio_count, icon: Music },
          { key: "image", label: t("nav.images"), kind: "image" as FileKind, count: stats?.image_count, icon: ImageIcon },
        ].map((item) => {
          const Icon = item.icon;
          const active =
            libraryOpen && !trashMode &&
            kindFilter === item.kind &&
            (item.kind !== null || currentFolderId === null);
          return (
            <button
              key={item.key}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => openLibrary(item.kind, null, !!item.kind || !!kindFilter)}
              className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-sm transition cursor-pointer ${
                active
                  ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/25"
                  : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60 border border-transparent"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Icon className="w-4 h-4" />
                {item.label}
              </span>
              {item.count !== undefined && (
                <span className="text-xs font-mono text-zinc-500">{item.count}</span>
              )}
            </button>
          );
        })}

        {/* Recycle Bin Entry */}
        <div className="pt-2">
          <button
            type="button"
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const items: ContextMenuItem[] = [
                {
                  id: "side-open-trash",
                  label: t("menu.openTrash"),
                  icon: <Trash2 className="w-3.5 h-3.5 text-rose-400" />,
                  onSelect: openTrash,
                },
              ];
              if (!readOnly && stats && stats.trash_items_count > 0) {
                items.push(
                  { type: "divider", id: "div-side-trash" },
                  {
                    id: "side-empty-trash",
                    label: t("menu.emptyTrashWithCount", { count: stats.trash_files_count }),
                    icon: <Trash2 className="w-3.5 h-3.5" />,
                    danger: true,
                    onSelect: async () => {
                      const ok = await confirm({
                        title: t("dialog.emptyTrashTitle"),
                        message: t("dialog.emptyTrashMsg", {
                          count: stats.trash_files_count,
                          size: formatBytes(stats.trash_bytes),
                        }),
                        confirmText: t("dialog.emptyTrashConfirm"),
                        danger: true,
                      });
                      if (!ok) return;
                      try {
                        await vaultApi.emptyTrash();
                        clearSessionCoverCache();
                        setTrashFolderId(null);
                        await refreshListing();
                        await refreshStatus();
                        showToast(t("toast.trashEmptied"));
                      } catch (err) {
                        showToast(err instanceof Error ? err.message : String(err), "err");
                      }
                    },
                  }
                );
              }
              setContextMenu({ x: e.clientX, y: e.clientY, items });
            }}
            aria-current={libraryOpen && trashMode ? "page" : undefined}
            onClick={openTrash}
            className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-sm transition cursor-pointer ${
              libraryOpen && trashMode
                ? "bg-rose-500/15 text-rose-300 border border-rose-500/30"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60 border border-transparent"
            }`}
          >
            <span className="flex items-center gap-2.5">
              <Trash2 className="w-4 h-4" />
              {t("nav.trash")}
            </span>
            {stats && stats.trash_items_count > 0 && (
              <span
                className={`px-1.5 py-0.5 rounded-md text-[11px] font-mono ${
                  libraryOpen && trashMode
                    ? "bg-rose-500/25 text-rose-200"
                    : "bg-amber-500/15 text-amber-300"
                }`}
              >
                {stats.trash_items_count}
              </span>
            )}
          </button>
          <button type="button" aria-current={toolsOpen ? "page" : undefined}
            onClick={() => openWorkspacePage({ kind: "tools" })}
            className={`mt-1 w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-sm transition cursor-pointer ${
              toolsOpen
                ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/25"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60 border border-transparent"
            }`}>
            <FolderSearch className="w-4 h-4" />
            {t("tools.title")}
            {toolsBusy && <Loader2 className="ml-auto size-3.5 animate-spin text-emerald-400" aria-hidden="true" />}
          </button>
        </div>

        {/* Pinned Folders Quick Access (shows ONLY pinned folders) */}
        {(() => {
          const pinnedFolders = (listing?.all_folders ?? []).filter((f) => Boolean(f.pinned));
          if (pinnedFolders.length === 0 && (readOnly || !listing || listing.all_folders.length === 0)) {
            return null;
          }
          return (
            <div className="pt-4" data-pinned-folders-section="">
              <div className="px-2.5 py-1 text-[11px] font-medium text-zinc-500 uppercase tracking-wider flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5">
                  <Pin className="w-3 h-3 text-emerald-400/80" />
                  {t("nav.pinnedFolders")}
                </span>
                {pinnedFolders.length > 0 && (
                  <span className="font-mono text-[10px] text-zinc-500">{pinnedFolders.length}</span>
                )}
              </div>
              {pinnedFolders.length === 0 ? (
                <div className="px-2.5 py-1.5 text-[11px] text-zinc-500">
                  {t("nav.pinHint")}
                </div>
              ) : (
                <div className="space-y-0.5 mt-1">
                  {pinnedFolders.map((folder) => {
                    const active = libraryOpen && !trashMode && kindFilter === null && currentFolderId === folder.id;
                    return (
                      <div
                        key={folder.id}
                        className={`group flex items-center rounded-lg transition ${
                          active
                            ? "bg-zinc-800 text-zinc-100"
                            : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50"
                        }`}
                      >
                        <button
                          type="button"
                          onContextMenu={(e) => openFolderContextMenu(e, folder, true)}
                          aria-current={active ? "page" : undefined}
                          onClick={() => openLibrary(null, folder.id)}
                          className="flex-1 min-w-0 flex items-center gap-2 pl-3 pr-1.5 py-2 md:py-1.5 text-xs truncate cursor-pointer text-left"
                        >
                          <Folder className="w-3.5 h-3.5 text-amber-400/90 shrink-0" />
                          <span className="truncate">{folder.name}</span>
                        </button>
                        {!readOnly && (
                          <button
                            type="button"
                            aria-label={t("nav.unpinTarget", { name: folder.name })}
                            title={t("nav.unpin")}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleTogglePinFolder(folder);
                            }}
                            className="opacity-0 group-hover:opacity-100 focus:opacity-100 mr-1 p-1 rounded-md text-zinc-500 hover:text-zinc-100 hover:bg-zinc-700/70 transition cursor-pointer shrink-0"
                          >
                            <PinOff className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })()}
      </div>

      {/* Bottom Storage & Controls */}
      <div className="p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-zinc-800/80 space-y-2.5 bg-zinc-950/40">
        {!isDesktop && (
          <LanguageSelector
            variant="sidebar"
            includeSystem
            preferredPlacement="up"
            align="stretch"
            testId="sidebar-language-selector"
          />
        )}

        {importReport && (
          <button type="button" onClick={viewImportReport}
            className="flex items-center gap-2 w-full rounded-xl border border-zinc-800 bg-zinc-900/80 hover:bg-zinc-800 text-xs text-zinc-200 px-3 py-2 cursor-pointer">
            <ClipboardList className="size-4 shrink-0 text-emerald-400" />
            <span className="truncate">{t("imports.lastReport")}</span>
            <ChevronRight className="size-3.5 ml-auto text-zinc-500" />
          </button>
        )}
        <ThemeCapsule
          value={themeMode}
          onChange={(mode) => void setThemeMode(mode)}
          className="w-full"
        />

        {stats && (
          <div className="px-2.5 py-2 rounded-xl bg-zinc-900/80 border border-zinc-800/80 text-xs space-y-1">
            <div className="flex justify-between text-zinc-400">
              <span>{t("nav.encryptedCapacity")}</span>
              <span className="font-mono text-zinc-200">
                {formatBytes(stats.total_plaintext_bytes)}
              </span>
            </div>
            <div className="flex justify-between text-zinc-500 text-[11px]">
              <span className="flex items-center gap-1">
                <Clock className="w-3 h-3" />
                {t("nav.autoLock")}
              </span>
              <span className="font-mono">{formatCountdown(idleRemainingSecs)}</span>
            </div>
          </div>
        )}

        {isDesktop && (
          <div className="space-y-2">
            {/* Standalone WebUI Service Status Card (decoupled from Settings button) */}
            <button
              type="button"
              data-testid="sidebar-webui-status"
              onClick={() => openSettings("lan")}
              className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl text-xs border transition cursor-pointer ${
                lanServer?.running
                  ? "bg-emerald-500/10 hover:bg-emerald-500/15 border-emerald-500/30 text-emerald-200"
                  : "bg-zinc-900/75 hover:bg-zinc-800/80 border-zinc-800/90 text-zinc-400 hover:text-zinc-200"
              }`}
              title={
                lanServer?.running
                  ? t("nav.webuiRunningTitle", { port: lanServer.port })
                  : t("nav.webuiStoppedTitle")
              }
            >
              <span className="flex items-center gap-2 min-w-0">
                {lanServer?.running ? (
                  <Wifi className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                ) : (
                  <WifiOff className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                )}
                <span className="truncate font-medium">
                  {lanServer?.running ? t("nav.webuiRunning") : t("nav.webuiStopped")}
                </span>
              </span>
              {lanServer?.running ? (
                <span className="inline-flex items-center gap-1 shrink-0 font-mono text-[10px] text-emerald-300">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]" />
                  {(lanServer.active_sessions ?? 0) > 0
                    ? t("nav.onlineCount", { count: lanServer.active_sessions })
                    : `:${lanServer.port}`}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 shrink-0 text-[10px] text-zinc-500">
                  <span className="w-1.5 h-1.5 rounded-full bg-zinc-600" />
                  {t("nav.stopped")}
                </span>
              )}
            </button>

            <button
              type="button"
              aria-current={settingsTab !== null ? "page" : undefined}
              onClick={() => openSettings("general")}
              className={`w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl text-xs font-medium border transition cursor-pointer ${
                settingsTab !== null
                  ? "bg-emerald-500/15 border-emerald-500/25 text-emerald-300"
                  : "bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-200"
              }`}
            >
              <Settings className="w-3.5 h-3.5" />
              {t("nav.settings")}
            </button>
          </div>
        )}

        <div className="flex gap-1.5">
          {isDesktop ? (
            <button
              type="button"
              title={t("nav.lockVaultNow")}
              onClick={() => {
                setMobileNavOpen(false);
                void handleLock();
              }}
              className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl text-xs font-medium bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 transition cursor-pointer"
            >
              <Lock className="w-3.5 h-3.5" />
              {t("nav.lockNow")}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setMobileNavOpen(false);
                void handleLock();
              }}
              className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-200 transition cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              {t("nav.logout")}
            </button>
          )}
        </div>
      </div>
    </>
  );

  // Keep navigation stationary as notices and progress bars appear or disappear.
  const workspaceNotices = (
    <>
      {/* Auto-heal / Disaster recovery notification banner */}
      {isDesktop && desktopStatus?.recovery_notice && (
        <div className="px-5 py-2 bg-emerald-500/15 border-b border-emerald-500/30 flex items-center justify-between gap-3 text-xs text-emerald-200">
          <span className="truncate">{desktopStatus.recovery_notice}</span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => openSettings("security")}
              className="px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/35 text-emerald-100 font-medium cursor-pointer"
            >
              {t("banner.openHealthRecovery")}
            </button>
            <button
              type="button"
              onClick={async () => {
                await vaultApi.clearRecoveryNotice();
                await refreshStatus();
              }}
              className="p-1 text-emerald-300/70 hover:text-emerald-100 cursor-pointer"
              title={t("common.closeNotice")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Backup degradation warning banner */}
      {isDesktop && settingsTab === null && desktopStatus?.backup_warning && (
        <div
          role="alert"
          className="px-5 py-2 bg-amber-500/15 border-b border-amber-500/35 flex items-center justify-between gap-3 text-xs text-amber-200"
        >
          <span className="truncate">
            {t("banner.backupWarning", { warning: desktopStatus.backup_warning })}
          </span>
          <button
            type="button"
            onClick={() => openSettings("security")}
            className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/35 text-amber-100 font-medium cursor-pointer shrink-0"
          >
            {t("banner.viewBackupHealth")}
          </button>
        </div>
      )}

      {/* Gentle Desktop reminder if no offline Recovery Key has been generated yet */}
      {isDesktop &&
        desktopStatus &&
        settingsTab !== "security" &&
        !desktopStatus.has_recovery_key &&
        !dismissRecoveryBanner && (
          <div className="px-5 py-2 bg-amber-500/10 border-b border-amber-500/20 flex items-center justify-between gap-3 text-xs text-amber-200">
            <span className="truncate">{t("banner.recoveryPrompt")}</span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => openSettings("security")}
                className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/35 text-amber-100 font-medium cursor-pointer"
              >
                {t("banner.goGenerateRecovery")}
              </button>
              <button
                type="button"
                onClick={() => setDismissRecoveryBanner(true)}
                className="p-1 text-amber-300/70 hover:text-amber-100 cursor-pointer"
                title={t("common.dismiss")}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

      {/* Upload or Folder Import progress strip */}
      {uploadProgress !== null && (
        <div className="h-1 bg-zinc-900">
          <div
            className="h-full bg-emerald-500 transition-all duration-150"
            style={{ width: `${uploadProgress}%` }}
          />
        </div>
      )}
      {importing && importProgress && importProgress.total_files > 0 && (
        <div className="px-5 py-2 bg-emerald-950/40 border-b border-emerald-500/20 flex items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-2 text-emerald-200 min-w-0">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400 shrink-0" />
            <span className="truncate">
              {checkingOriginals ? t("banner.verifyingOriginals") : t("banner.importingProgress", {
                done: importProgress.completed_files,
                total: importProgress.total_files,
              })}
              {importProgress.current_name ? `：${importProgress.current_name}` : ""}
            </span>
          </div>
          {!checkingOriginals && (
            <div className="w-24 sm:w-36 h-1.5 rounded-full bg-zinc-900 overflow-hidden shrink-0">
              <div
                className="h-full bg-emerald-500 transition-all duration-150"
                style={{ width: `${Math.round(importProgress.completed_files / importProgress.total_files * 100)}%` }}
              />
            </div>
          )}
        </div>
      )}
      {exporting && exportProgress && exportProgress.total_files > 0 && (
        <div className="px-5 py-2 bg-sky-950/40 border-b border-sky-500/20 flex items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-2 text-sky-200 min-w-0">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400 shrink-0" />
            <span className="truncate">
              {t("banner.exportingProgress", {
                done: exportProgress.completed_files,
                total: exportProgress.total_files,
              })}
              {exportProgress.current_name ? `：${exportProgress.current_name}` : ""}
            </span>
          </div>
          <div className="w-36 h-1.5 rounded-full bg-zinc-900 overflow-hidden shrink-0">
            <div
              className="h-full bg-sky-500 transition-all duration-150"
              style={{
                width: `${Math.round(
                  (exportProgress.completed_files / exportProgress.total_files) * 100
                )}%`,
              }}
            />
          </div>
        </div>
      )}
      {isDesktop && settingsTab !== "security" && healthCheckState.running && (() => {
        const metrics = computeHealthCheckMetrics(
          healthCheckState.progress,
          healthCheckState.startedAt,
          healthCheckState.deep
        );
        const p = healthCheckState.progress;
        return (
          <div
            data-testid="bg-health-check-banner"
            className="px-4 sm:px-5 py-2 bg-emerald-950/45 border-b border-emerald-500/25 flex flex-wrap items-center justify-between gap-3 text-xs"
          >
            <div className="flex items-center gap-2 text-emerald-200 min-w-0 flex-1">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400 shrink-0" />
              <span className="font-medium shrink-0">
                {healthCheckState.cancelling ? t("banner.healthCancelling") : metrics.phaseLabel}
              </span>
              <span className="font-mono text-emerald-300 shrink-0">
                {metrics.percent.toFixed(1)}%
              </span>
              {p && (
                <span className="text-zinc-300 font-mono text-[11px] shrink-0">
                  ({p.completed_files}/{p.total_files}
                  {p.total_bytes > 0
                    ? ` · ${formatBytes(p.processed_bytes)}/${formatBytes(p.total_bytes)}`
                    : ""}
                  )
                </span>
              )}
              {metrics.speedText && (
                <span className="hidden lg:inline text-emerald-300/90 font-mono text-[11px] shrink-0">
                  {metrics.speedText}
                  {metrics.etaText ? t("banner.etaLeft", { eta: metrics.etaText }) : ""}
                </span>
              )}
              {p?.current_name && (
                <span className="hidden xl:inline truncate text-zinc-400 font-mono text-[11px]">
                  {p.current_name}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <div className="hidden sm:block w-28 h-1.5 rounded-full bg-zinc-900 overflow-hidden">
                <div
                  className="h-full bg-emerald-500 transition-[width] duration-150"
                  style={{ width: `${Math.min(100, Math.max(2, metrics.percent))}%` }}
                />
              </div>
              <button
                type="button"
                onClick={() => openSettings("security")}
                className="px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/35 text-[11px] font-medium text-emerald-100 transition cursor-pointer"
              >
                {t("common.viewDetails")}
              </button>
              <button
                type="button"
                disabled={healthCheckState.cancelling}
                onClick={() => void handleCancelHealthCheck()}
                className="px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-[11px] font-medium text-rose-200 transition cursor-pointer disabled:opacity-50"
              >
                {healthCheckState.cancelling ? t("banner.cancelling") : t("common.cancel")}
              </button>
            </div>
          </div>
        );
      })()}
    </>
  );

  return (
    <div className="rv-viewport flex bg-zinc-950 text-zinc-100 overflow-hidden"
      data-window-fullscreen={previewWebFs || undefined}
      style={library.blurThumbnails ? thumbnailStyle(library) : undefined}
      data-blur-thumbnails={!libraryReady || library.blurThumbnails || undefined}>
      {/* Hidden web file & folder inputs for LAN upload */}
      <input
        ref={webFileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => handleWebUpload(e.target.files)}
      />
      <input
        ref={webFolderInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        className="hidden"
        onChange={(e) => handleWebUpload(e.target.files)}
      />

      {/* Desktop Left Sidebar (hidden on mobile < 768px) */}
      <aside className="hidden md:flex w-56 lg:w-64 shrink-0 border-r border-zinc-800/80 bg-zinc-900/40 flex-col transition-[width] duration-200 ease-out">
        {renderSidebarContent(false)}
      </aside>

      {/* Mobile Slide-Over Navigation Drawer (< 768px) */}
      {mobileNavOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t("nav.ariaMenu")}
          className="fixed inset-0 z-40 flex md:hidden"
        >
          <div
            className="fixed inset-0 bg-black/65 backdrop-blur-xs"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="animate-mobile-drawer relative z-10 w-72 max-w-[82vw] h-full border-r border-zinc-800 bg-zinc-950 flex flex-col shadow-2xl">
            {renderSidebarContent(true)}
          </aside>
        </div>
      )}

      {/* Main Content */}
      <main aria-labelledby={libraryOpen ? undefined : "workspace-title"} className="@container relative flex-1 min-w-0 flex flex-col">
        {/* Top Header: Row 1 (Path / Breadcrumbs) + Row 2 (Dedicated Toolbar) */}
        <header className={`shrink-0 bg-zinc-950/80 ${libraryOpen ? "border-b border-zinc-800/80" : ""}`}>
          {/* Row 1: Path & Breadcrumbs (aligned h-14 with sidebar brand header) */}
          <div
            data-header-path-row=""
            className="h-14 px-3 @min-[700px]:px-5 border-b border-zinc-800/70 flex items-center justify-between gap-3 transition-[padding] duration-200 ease-out"
          >
            <div className="flex items-center gap-1.5 text-sm min-w-0 flex-1 overflow-x-auto">
              <button
                type="button"
                data-mobile-menu-btn=""
                aria-label={t("nav.openMenu")}
                title={t("nav.openMenuTitle")}
                onClick={() => setMobileNavOpen(true)}
                className="md:hidden inline-flex items-center justify-center w-8 h-8 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-zinc-100 shrink-0 cursor-pointer transition"
              >
                <Menu className="w-4 h-4" />
              </button>
              {!libraryOpen ? (
                <>
                  <button type="button" onClick={backToLibrary} aria-label={t("tools.back")} title={t("tools.back")}
                    className="inline-flex items-center justify-center size-8 md:size-7 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-zinc-100 shrink-0 cursor-pointer transition mr-0.5">
                    <ArrowLeft className="size-3.5" />
                  </button>
                  <h1 id="workspace-title" className="inline-flex items-center gap-2 font-medium">
                    {toolsOpen ? <FolderSearch className="size-4 text-emerald-400" /> : <Settings className="size-4 text-emerald-400" />}
                    {t(toolsOpen ? "tools.title" : "settings.title")}
                  </h1>
                </>
              ) : trashMode ? (
                <div className="flex items-center gap-1.5 min-w-0">
                  {trashFolderId && (
                    <button
                      type="button"
                      aria-label={t("toolbar.backUpTrash")}
                      title={t("toolbar.backUp")}
                      onClick={() => {
                        const bc = trashListing?.breadcrumbs ?? [];
                        setTrashFolderId(bc.length >= 2 ? bc[bc.length - 2].id : null);
                      }}
                      className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-zinc-100 shrink-0 cursor-pointer transition mr-0.5"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setTrashFolderId(null)}
                    className={`inline-flex items-center gap-1.5 font-medium shrink-0 cursor-pointer transition ${
                      trashFolderId
                        ? "text-rose-300/80 hover:text-rose-200"
                        : "text-rose-300 hover:text-rose-200"
                    }`}
                    title={t("nav.encryptedTrash")}
                  >
                    <Trash2 className="w-4 h-4 shrink-0" />
                    <span className="whitespace-nowrap">{t("nav.encryptedTrash")}</span>
                  </button>
                  {(trashListing?.breadcrumbs ?? []).map((b, idx, arr) => {
                    const isLast = idx === arr.length - 1;
                    return (
                      <React.Fragment key={b.id}>
                        <ChevronRight className="w-4 h-4 text-zinc-600 shrink-0" />
                        <button
                          type="button"
                          onClick={() => setTrashFolderId(b.id)}
                          className={`truncate max-w-[180px] @min-[700px]:max-w-[260px] shrink-0 cursor-pointer transition ${
                            isLast
                              ? "text-zinc-100 font-medium"
                              : "text-zinc-400 hover:text-emerald-300"
                          }`}
                          title={b.name}
                        >
                          {b.name}
                        </button>
                      </React.Fragment>
                    );
                  })}
                </div>
              ) : (
                <div className="flex items-center gap-1.5 min-w-0">
                  {!kindFilter && currentFolderId !== null && (
                    <button
                      type="button"
                      aria-label={t("toolbar.backUpFolder")}
                      title={t("toolbar.backUpFolder")}
                      onClick={() => {
                        const parentId =
                          breadcrumbs.length >= 2 ? breadcrumbs[breadcrumbs.length - 2].id : null;
                        openLibrary(null, parentId);
                      }}
                      className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-zinc-100 shrink-0 cursor-pointer transition mr-0.5"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openLibrary(null)}
                    className={`transition shrink-0 whitespace-nowrap cursor-pointer ${
                      !kindFilter && breadcrumbs.length === 0
                        ? "text-zinc-100 font-medium"
                        : "text-zinc-400 hover:text-zinc-100"
                    }`}
                  >
                    {kindFilter
                      ? t("toolbar.categoryPrefix", { kind: kindLabel(kindFilter) })
                      : t("common.rootFolder")}
                  </button>
                  {!kindFilter &&
                    breadcrumbs.map((b, idx) => {
                      const isLast = idx === breadcrumbs.length - 1;
                      return (
                        <React.Fragment key={b.id}>
                          <ChevronRight className="w-4 h-4 text-zinc-600 shrink-0" />
                          <button
                            type="button"
                            onClick={() => openLibrary(null, b.id)}
                            className={`truncate max-w-[180px] @min-[700px]:max-w-[260px] shrink-0 cursor-pointer transition ${
                              isLast
                                ? "text-zinc-100 font-medium"
                                : "text-zinc-400 hover:text-emerald-300"
                            }`}
                            title={b.name}
                          >
                            {b.name}
                          </button>
                        </React.Fragment>
                      );
                    })}
                </div>
              )}
            </div>

            {/* Right-side quiet location summary (never collides with path or toolbar) */}
            {libraryOpen && <div className="hidden @min-[480px]:flex items-center text-xs text-zinc-500 shrink-0 whitespace-nowrap">
              {trashMode
                ? !trashFolderId && trashListing && trashListing.total_trashed_files > 0
                  ? t("toolbar.trashSummary", {
                      count: trashListing.total_trashed_files,
                      size: formatBytes(trashListing.total_trashed_bytes),
                    })
                  : trashListing
                    ? t("common.itemCount", {
                        count: trashListing.folders.length + trashListing.files.length,
                      })
                    : null
                : listing
                  ? listing.folders.length > 0 && totalKnownFiles > 0
                    ? t("common.countFilesFolders", {
                        folders: listing.folders.length,
                        files: totalKnownFiles,
                      })
                    : listing.folders.length > 0
                      ? t("common.folderCount", { count: listing.folders.length })
                      : t("common.fileCount", { count: totalKnownFiles })
                  : null}
            </div>}
          </div>

          {/* Row 2: Dedicated Toolbar (Primary Actions on Left, Search / Multi-Select / Sort / View on Right) */}
          {libraryOpen && <div
            data-header-toolbar-row=""
            className="relative h-12 px-3 @min-[700px]:px-5 flex items-center justify-between gap-2 bg-zinc-900/25 transition-[padding] duration-200 ease-out"
          >
            {trashMode ? (
              <>
                <div className="flex items-center gap-1.5 @min-[700px]:gap-2 min-w-0">
                  {trashFolderId ? (
                    <button
                      type="button"
                      aria-label={t("toolbar.backUp")}
                      title={t("toolbar.backUp")}
                      onClick={() => {
                        const bc = trashListing?.breadcrumbs ?? [];
                        setTrashFolderId(bc.length >= 2 ? bc[bc.length - 2].id : null);
                      }}
                      className="inline-flex items-center justify-center px-2.5 @min-[560px]:px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium text-zinc-200 whitespace-nowrap transition-all duration-200 ease-out cursor-pointer"
                    >
                      <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
                      <span className="inline-grid grid-cols-[0fr] opacity-0 ml-0 @min-[560px]:grid-cols-[1fr] @min-[560px]:opacity-100 @min-[560px]:ml-1.5 transition-[grid-template-columns,opacity,margin] duration-200 ease-out">
                        <span className="overflow-hidden whitespace-nowrap">
                          {t("toolbar.backUp")}
                        </span>
                      </span>
                    </button>
                  ) : (
                    !readOnly &&
                    trashListing &&
                    (trashListing.folders.length > 0 || trashListing.files.length > 0) && (
                      <button
                        type="button"
                        aria-label={t("toolbar.emptyTrash")}
                        title={t("toolbar.emptyTrash")}
                        onClick={handleEmptyTrash}
                        className="inline-flex items-center justify-center px-2.5 @min-[560px]:px-3.5 py-1.5 rounded-xl bg-rose-600/90 hover:bg-rose-500 text-xs font-medium text-white whitespace-nowrap transition-all duration-200 ease-out cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        <span className="inline-grid grid-cols-[0fr] opacity-0 ml-0 @min-[560px]:grid-cols-[1fr] @min-[560px]:opacity-100 @min-[560px]:ml-1.5 transition-[grid-template-columns,opacity,margin] duration-200 ease-out">
                          <span className="overflow-hidden whitespace-nowrap">
                            {t("toolbar.emptyTrash")}
                          </span>
                        </span>
                      </button>
                    )
                  )}
                </div>

                <div className="flex items-center gap-1.5 @min-[700px]:gap-2 shrink-0">
                  {!readOnly && totalSelectableCount > 0 && (
                    <button
                      type="button"
                      onClick={() => (isSelecting ? clearSelection() : setSelectionMode(true))}
                      aria-label={
                        isSelecting ? t("toolbar.exitMultiSelect") : t("toolbar.multiSelect")
                      }
                      className={`inline-flex items-center justify-center px-2 @min-[560px]:px-3 py-1.5 rounded-xl text-xs font-medium border transition-all duration-200 ease-out cursor-pointer whitespace-nowrap ${
                        isSelecting
                          ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                          : "bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-200"
                      }`}
                      title={
                        isSelecting
                          ? t("toolbar.exitMultiSelectTitle")
                          : t("toolbar.enterMultiSelectTitle")
                      }
                    >
                      <CheckSquare className="w-3.5 h-3.5 shrink-0" />
                      <span className="inline-grid grid-cols-[0fr] opacity-0 ml-0 @min-[560px]:grid-cols-[1fr] @min-[560px]:opacity-100 @min-[560px]:ml-1.5 transition-[grid-template-columns,opacity,margin] duration-200 ease-out">
                        <span className="overflow-hidden whitespace-nowrap">
                          {isSelecting ? t("toolbar.exitMultiSelect") : t("toolbar.multiSelect")}
                        </span>
                      </span>
                    </button>
                  )}
                  <div className="flex items-center gap-0.5 bg-zinc-900 border border-zinc-800 rounded-xl p-0.5">
                    <SortSelector {...sortControl} />
                    <span className="w-px h-4 bg-zinc-800 shrink-0" />
                    <button
                      type="button"
                      onClick={() => setSortDir((d) => (d === "asc" ? "desc" : "asc"))}
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition cursor-pointer"
                      title={
                        sortDir === "asc" ? t("toolbar.sortAscTitle") : t("toolbar.sortDescTitle")
                      }
                    >
                      {sortDir === "asc" ? (
                        <ArrowUpNarrowWide className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <ArrowDownWideNarrow className="w-3.5 h-3.5 text-emerald-400" />
                      )}
                    </button>
                  </div>
                  {/* Single-tap view toggle on ultra-narrow phones (< 420px) */}
                  <button
                    type="button"
                    aria-label={
                      viewMode === "grid" ? t("toolbar.switchToList") : t("toolbar.switchToGrid")
                    }
                    title={
                      viewMode === "grid"
                        ? t("toolbar.switchToListTitle")
                        : t("toolbar.switchToGridTitle")
                    }
                    onClick={() => setViewMode((v) => (v === "grid" ? "list" : "grid"))}
                    className="inline-flex @min-[420px]:hidden items-center justify-center w-8 h-8 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 cursor-pointer transition"
                  >
                    {viewMode === "grid" ? (
                      <List className="w-3.5 h-3.5" />
                    ) : (
                      <LayoutGrid className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <div className="hidden @min-[420px]:flex items-center bg-zinc-900 border border-zinc-800 rounded-xl p-0.5">
                    <button
                      type="button"
                      aria-label={t("toolbar.gridView")}
                      title={t("toolbar.gridViewTitle")}
                      onClick={() => setViewMode("grid")}
                      className={`p-1.5 rounded-lg cursor-pointer transition-colors ${
                        viewMode === "grid"
                          ? "bg-zinc-800 text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      <LayoutGrid className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("toolbar.listView")}
                      title={t("toolbar.listViewTitle")}
                      onClick={() => setViewMode("list")}
                      className={`p-1.5 rounded-lg cursor-pointer transition-colors ${
                        viewMode === "list"
                          ? "bg-zinc-800 text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      <List className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                {/* Left: Create & Import Actions */}
                <div className="flex items-center gap-1.5 @min-[700px]:gap-2 min-w-0">
                  {!readOnly && (canImportInCurrentView || canCreateTextInCurrentView) && (
                    <>
                      {/* Mobile Compact '+' Quick Action Trigger (< 440px container) */}
                      {canImportInCurrentView ? (
                        <button
                          type="button"
                          data-mobile-create-btn=""
                          aria-label={t("toolbar.newOrUpload")}
                          title={t("toolbar.newOrUploadTitle")}
                          onClick={() => setMobileCreateOpen(true)}
                          className="inline-flex @min-[440px]:hidden items-center justify-center w-8 h-8 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white transition cursor-pointer shrink-0"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      ) : canCreateTextInCurrentView ? (
                        <button
                          type="button"
                          data-mobile-create-btn=""
                          aria-label={t("toolbar.newEncryptedText")}
                          title={t("toolbar.newEncryptedTextTitle")}
                          onClick={() => setShowNewText(true)}
                          className="inline-flex @min-[440px]:hidden items-center justify-center w-8 h-8 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white transition cursor-pointer shrink-0"
                        >
                          <FilePlus2 className="w-4 h-4" />
                        </button>
                      ) : null}

                      {canImportInCurrentView &&
                        (isDesktop ? (
                          <button
                            type="button"
                            disabled={importing}
                            aria-label={importing ? t("toolbar.importing") : t("toolbar.import")}
                            title={importing ? t("toolbar.importing") : t("toolbar.import")}
                            onClick={() => setShowImportOptions(true)}
                            className="hidden @min-[440px]:inline-flex items-center justify-center px-2.5 @min-[960px]:px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white whitespace-nowrap transition-all duration-200 ease-out cursor-pointer"
                          >
                            {importing ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                            ) : (
                              <Upload className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span className="inline-grid grid-cols-[0fr] opacity-0 ml-0 @min-[960px]:grid-cols-[1fr] @min-[960px]:opacity-100 @min-[960px]:ml-1.5 transition-[grid-template-columns,opacity,margin] duration-200 ease-out">
                              <span className="overflow-hidden whitespace-nowrap">
                                {importing ? t("toolbar.importing") : t("toolbar.import")}
                              </span>
                            </span>
                          </button>
                        ) : (
                          <div className="hidden @min-[440px]:flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={uploadProgress !== null}
                              aria-label={
                                uploadProgress !== null
                                  ? t("toolbar.uploading", { pct: uploadProgress })
                                  : t("toolbar.uploadFile")
                              }
                              title={
                                uploadProgress !== null
                                  ? t("toolbar.uploading", { pct: uploadProgress })
                                  : t("toolbar.uploadFile")
                              }
                              onClick={() => webFileInputRef.current?.click()}
                              className="inline-flex items-center justify-center px-2.5 @min-[960px]:px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white whitespace-nowrap transition-all duration-200 ease-out cursor-pointer"
                            >
                              <Upload className="w-3.5 h-3.5 shrink-0" />
                              <span className="inline-grid grid-cols-[0fr] opacity-0 ml-0 @min-[960px]:grid-cols-[1fr] @min-[960px]:opacity-100 @min-[960px]:ml-1.5 transition-[grid-template-columns,opacity,margin] duration-200 ease-out">
                                <span className="overflow-hidden whitespace-nowrap">
                                  {uploadProgress !== null
                                    ? t("toolbar.uploading", { pct: uploadProgress })
                                    : t("toolbar.uploadFile")}
                                </span>
                              </span>
                            </button>
                            <button
                              type="button"
                              disabled={uploadProgress !== null}
                              aria-label={t("toolbar.uploadFolder")}
                              title={t("toolbar.uploadFolder")}
                              onClick={() => webFolderInputRef.current?.click()}
                              className="inline-flex items-center justify-center px-2 @min-[960px]:px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 disabled:opacity-50 text-xs text-zinc-200 whitespace-nowrap transition-all duration-200 ease-out cursor-pointer"
                            >
                              <FolderUp className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                              <span className="inline-grid grid-cols-[0fr] opacity-0 ml-0 @min-[960px]:grid-cols-[1fr] @min-[960px]:opacity-100 @min-[960px]:ml-1.5 transition-[grid-template-columns,opacity,margin] duration-200 ease-out">
                                <span className="overflow-hidden whitespace-nowrap">
                                  {t("toolbar.uploadFolder")}
                                </span>
                              </span>
                            </button>
                          </div>
                        ))}
                      {canCreateFolderInCurrentView && (
                        <button
                          type="button"
                          aria-label={t("toolbar.newFolder")}
                          title={t("toolbar.newFolder")}
                          onClick={() => setShowNewFolder(true)}
                          className="hidden @min-[440px]:inline-flex items-center justify-center px-2 @min-[960px]:px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs text-zinc-200 whitespace-nowrap transition-all duration-200 ease-out cursor-pointer"
                        >
                          <FolderPlus className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                          <span className="inline-grid grid-cols-[0fr] opacity-0 ml-0 @min-[960px]:grid-cols-[1fr] @min-[960px]:opacity-100 @min-[960px]:ml-1.5 transition-[grid-template-columns,opacity,margin] duration-200 ease-out">
                            <span className="overflow-hidden whitespace-nowrap">
                              {t("toolbar.newFolder")}
                            </span>
                          </span>
                        </button>
                      )}
                      {canCreateTextInCurrentView && (
                        <button
                          type="button"
                          aria-label={t("toolbar.newText")}
                          title={t("toolbar.newText")}
                          onClick={() => setShowNewText(true)}
                          className="hidden @min-[440px]:inline-flex items-center justify-center px-2 @min-[960px]:px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs text-zinc-200 whitespace-nowrap transition-all duration-200 ease-out cursor-pointer"
                        >
                          <FilePlus2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          <span className="inline-grid grid-cols-[0fr] opacity-0 ml-0 @min-[960px]:grid-cols-[1fr] @min-[960px]:opacity-100 @min-[960px]:ml-1.5 transition-[grid-template-columns,opacity,margin] duration-200 ease-out">
                            <span className="overflow-hidden whitespace-nowrap">
                              {t("toolbar.newText")}
                            </span>
                          </span>
                        </button>
                      )}
                    </>
                  )}
                </div>

                {/* Right: Search, Multi-Select, Sort & View Toggle */}
                <div className="flex items-center gap-1.5 @min-[700px]:gap-2 shrink-0">
                  <SearchBox search={search} blocked={hasOpenModal} />

                  {/* Multi-select quick toggle */}
                  {(!readOnly || isDesktop) && totalSelectableCount > 0 && (
                    <button
                      type="button"
                      aria-label={
                        isSelecting ? t("toolbar.exitMultiSelect") : t("toolbar.multiSelect")
                      }
                      onClick={() => (isSelecting ? clearSelection() : setSelectionMode(true))}
                      className={`inline-flex items-center justify-center px-2 @min-[620px]:px-2.5 py-1.5 rounded-xl text-xs font-medium border transition-all duration-200 ease-out cursor-pointer whitespace-nowrap ${
                        isSelecting
                          ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                          : "bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300"
                      }`}
                      title={
                        isSelecting
                          ? t("toolbar.exitMultiSelectTitle")
                          : t("toolbar.enterMultiSelectTitle")
                      }
                    >
                      <CheckSquare className="w-3.5 h-3.5 shrink-0" />
                      <span className="inline-grid grid-cols-[0fr] opacity-0 ml-0 @min-[620px]:grid-cols-[1fr] @min-[620px]:opacity-100 @min-[620px]:ml-1.5 transition-[grid-template-columns,opacity,margin] duration-200 ease-out">
                        <span className="overflow-hidden whitespace-nowrap">
                          {isSelecting ? t("toolbar.exitMultiSelect") : t("toolbar.multiSelect")}
                        </span>
                      </span>
                    </button>
                  )}

                  {/* Sort Selector */}
                  <div className="flex items-center gap-0.5 bg-zinc-900 border border-zinc-800 rounded-xl p-0.5">
                    <SortSelector {...sortControl} />
                    <span className="w-px h-4 bg-zinc-800 shrink-0" />
                    <button
                      type="button"
                      onClick={() => setSortDir((d) => (d === "asc" ? "desc" : "asc"))}
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition cursor-pointer"
                      title={
                        sortDir === "asc" ? t("toolbar.sortAscTitle") : t("toolbar.sortDescTitle")
                      }
                    >
                      {sortDir === "asc" ? (
                        <ArrowUpNarrowWide className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <ArrowDownWideNarrow className="w-3.5 h-3.5 text-emerald-400" />
                      )}
                    </button>
                  </div>

                  {/* Single-tap view toggle on ultra-narrow phones (< 420px) */}
                  <button
                    type="button"
                    aria-label={
                      viewMode === "grid" ? t("toolbar.switchToList") : t("toolbar.switchToGrid")
                    }
                    title={
                      viewMode === "grid"
                        ? t("toolbar.switchToListTitle")
                        : t("toolbar.switchToGridTitle")
                    }
                    onClick={() => setViewMode((v) => (v === "grid" ? "list" : "grid"))}
                    className="inline-flex @min-[420px]:hidden items-center justify-center w-8 h-8 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 cursor-pointer transition"
                  >
                    {viewMode === "grid" ? (
                      <List className="w-3.5 h-3.5" />
                    ) : (
                      <LayoutGrid className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <div className="hidden @min-[420px]:flex items-center bg-zinc-900 border border-zinc-800 rounded-xl p-0.5">
                    <button
                      type="button"
                      aria-label={t("toolbar.gridView")}
                      title={t("toolbar.gridViewTitle")}
                      onClick={() => setViewMode("grid")}
                      className={`p-1.5 rounded-lg cursor-pointer transition-colors ${
                        viewMode === "grid"
                          ? "bg-zinc-800 text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      <LayoutGrid className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("toolbar.listView")}
                      title={t("toolbar.listViewTitle")}
                      onClick={() => setViewMode("list")}
                      className={`p-1.5 rounded-lg cursor-pointer transition-colors ${
                        viewMode === "list"
                          ? "bg-zinc-800 text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      <List className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </>
            )}

          </div>}
          {libraryOpen && !trashMode && (search.expanded || search.active) && (
            <SearchBar search={search} catalog={listing?.tag_catalog ?? []} inFolder={inFolder} kind={kindFilter} />
          )}
        </header>

        {/* Keep an in-flight scan mounted across navigation. Locking the vault
            still unmounts it and discards the session. */}
        {(toolsOpen || toolsBusy) && (
          <div className={toolsOpen ? "flex flex-col min-h-0 min-w-0 flex-1" : "hidden"} hidden={!toolsOpen}>
            <LazyBoundary initialComponent={LazyFileTools} loader={loadFileTools} loadingText={t("tools.loading")}>
              {(FileToolsPage) => (
                <FileToolsPage tab={toolTab} onSelect={setToolTab} busy={toolsBusy} setBusy={setToolsBusy}
                  notices={toolsOpen && workspaceNotices}
                  allFolders={listing?.all_folders ?? []} readOnly={readOnly} duplicateSession={duplicateSession}
                  library={library} updateLibrary={updateLibrary} onLocate={locateFile} onChanged={finishFileChange} />
              )}
            </LazyBoundary>
          </div>
        )}

        {settingsTab !== null && desktopStatus && (
          <SettingsPage
            notices={workspaceNotices}
            preferences={{ library, updateLibrary }}
            status={desktopStatus}
            themeMode={themeMode}
            tab={settingsTab}
            onSelect={openSettings}
            importing={importing}
            onViewImportReport={importReport ? viewImportReport : undefined}
            healthCheckState={healthCheckState}
            onStartHealthCheck={handleStartHealthCheck}
            onCancelHealthCheck={handleCancelHealthCheck}
            onThemeChange={setThemeMode}
            onStatusUpdated={(st) => {
              if (sessionEpoch !== sessionEpochRef.current) return;
              setDesktopStatus(st);
              if (st.state !== "unlocked") {
                statusReqSeqRef.current++;
                setLanServer(null);
                scrubAllSessionState();
              }
            }}
            onConfigUpdated={(cfg) => {
              if (sessionEpoch !== sessionEpochRef.current) return;
              setDesktopStatus((prev) => (prev ? { ...prev, config: cfg } : prev));
            }}
            onLanStatusChanged={handleLanStatusChanged}
            onVaultRepaired={async () => {
              await refreshListing();
              await refreshStatus();
            }}
          />
        )}

        {/* File & Folder Workspace */}
        {libraryOpen && <>
        {workspaceNotices}
        <div
          ref={workspaceRef}
          className={`flex-1 min-h-0 p-3 sm:p-5 ${
            isListTableScroll ? "flex flex-col overflow-hidden" : "overflow-y-auto"
          }`}
          onContextMenu={trashMode ? openTrashWorkspaceContextMenu : openWorkspaceContextMenu}
        >
          {library.continuous && !trashMode && pagedMeta.previousCursor && (
            <button
              type="button"
              className="block shrink-0 mx-auto mb-3 rounded-xl px-4 py-2 text-xs text-emerald-300 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-60 cursor-pointer"
              disabled={listLoading || pagedMeta.loadingMore}
              onClick={() => void loadNextPage(true)}
            >
              {t("list.loadPrevious")}
            </button>
          )}
          {trashMode ? (
            !trashListing ||
            (trashListing.folders.length === 0 && trashListing.files.length === 0) ? (
              <div className="h-full flex flex-col items-center justify-center text-center max-w-sm mx-auto">
                <div className="w-16 h-16 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center text-zinc-600 mb-4">
                  <Trash2 className="w-8 h-8" />
                </div>
                <div className="text-base font-medium text-zinc-200">
                  {trashFolderId ? t("trash.emptyFolderTitle") : t("trash.emptyTitle")}
                </div>
                <p className="text-xs text-zinc-500 mt-1.5 leading-relaxed">
                  {trashFolderId ? t("trash.emptyFolderDesc") : t("trash.emptyDesc")}
                </p>
                {trashFolderId && (
                  <div className="flex items-center gap-2 mt-5">
                    <button
                      type="button"
                      onClick={() => {
                        const bc = trashListing?.breadcrumbs ?? [];
                        setTrashFolderId(bc.length >= 2 ? bc[bc.length - 2].id : null);
                      }}
                      className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-zinc-100 cursor-pointer"
                    >
                      {t("toolbar.backUp")}
                    </button>
                    {!readOnly &&
                      trashListing?.breadcrumbs &&
                      trashListing.breadcrumbs.length > 0 && (
                        <button
                          type="button"
                          onClick={async () => {
                            const cur =
                              trashListing.breadcrumbs![trashListing.breadcrumbs!.length - 1];
                            const parent =
                              trashListing.breadcrumbs!.length >= 2
                                ? trashListing.breadcrumbs![trashListing.breadcrumbs!.length - 2].id
                                : null;
                            await handlePurgeFolder(
                              {
                                folder: cur,
                                nested_files: 0,
                                nested_bytes: 0,
                              },
                              parent
                            );
                          }}
                          className="px-3.5 py-2 rounded-xl bg-rose-600/90 hover:bg-rose-500 text-xs font-medium text-white cursor-pointer"
                        >
                          {t("trash.deleteEmptyFolder")}
                        </button>
                      )}
                  </div>
                )}
              </div>
            ) : (
              <div
                className={
                  viewMode === "list"
                    ? "flex-1 min-h-0 flex flex-col gap-4"
                    : "space-y-4"
                }
              >
                <div className="shrink-0 rounded-xl bg-zinc-900/70 border border-zinc-800 px-4 py-2.5 text-xs text-zinc-400 flex items-center gap-2">
                  <Shield className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>
                    {trashFolderId ? t("trash.hintInFolder") : t("trash.hintRoot")}
                  </span>
                </div>

                {viewMode === "grid" ? (
                  <AnimatedGrid
                    scopeKey={`trash-${trashFolderId ?? "root"}`}
                    layoutTrigger={`${sortField}-${sortDir}`}
                    className="grid grid-cols-1 @min-[460px]:grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3"
                  >
                    {sortedTrashFolders.map((info) => {
                      const isSel = selectedFolderIds.has(info.folder.id);
                      const trashFolderSummary = {
                        file_count: info.nested_files,
                        subfolder_count: 0,
                        total_bytes: info.nested_bytes,
                        preview_files: [],
                      };
                      return (
                        <div
                          key={info.folder.id}
                          data-flip-key={`tdir-${info.folder.id}`}
                          onContextMenu={(e) => openTrashFolderContextMenu(e, info)}
                          onClick={(e) => {
                            if (!readOnly && (isSelecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
                              e.preventDefault();
                              toggleSelectItem("folder", info.folder.id, e.shiftKey);
                              return;
                            }
                            setTrashFolderId(info.folder.id);
                          }}
                          className={`group relative rounded-2xl border p-2.5 flex flex-col justify-between gap-2.5 cursor-pointer transition ${
                            !readOnly && isSelecting ? "select-none" : ""
                          } ${
                            isSel
                              ? "bg-emerald-500/10 border-emerald-500 ring-2 ring-emerald-500/30"
                              : "bg-zinc-900/70 hover:bg-zinc-900 border-zinc-800/90 hover:border-amber-500/40"
                          }`}
                          title={t("trash.openFolderTitle")}
                        >
                          <div className="relative">
                            <FolderCover thumbnails={library.folderThumbnails} summary={trashFolderSummary} trashed />
                            {isSelecting && !readOnly && (
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={isSel}
                                aria-label={t("common.selectItem", { name: info.folder.name })}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleSelectItem("folder", info.folder.id, e.shiftKey);
                                }}
                                className="absolute top-1 left-1 z-10 w-9 h-9 rounded-xl flex items-center justify-center transition cursor-pointer hover:bg-black/30"
                              >
                                <span
                                  className={`w-[22px] h-[22px] rounded-md border-2 flex items-center justify-center shadow-md transition ${
                                    isSel
                                      ? "bg-emerald-500 border-emerald-400 text-white"
                                      : "bg-zinc-950/90 border-zinc-400 text-transparent hover:border-emerald-400"
                                  }`}
                                >
                                  <Check className="w-3.5 h-3.5 stroke-[3]" />
                                </span>
                              </button>
                            )}
                            <div className="px-1 pt-2.5">
                              <div
                                className="text-sm leading-5 font-medium text-zinc-100 truncate"
                                title={info.folder.name}
                              >
                                {info.folder.name}
                              </div>
                              <div className="text-[11px] leading-4 text-zinc-400 mt-1 flex items-center justify-between gap-2">
                                <span
                                  data-folder-meta-pill=""
                                  className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] leading-4 font-medium truncate ${
                                    info.nested_files > 0
                                      ? "bg-amber-500/15 border-amber-500/30 text-amber-300"
                                      : "bg-zinc-800/70 border-zinc-700/80 text-zinc-400"
                                  }`}
                                >
                                  {info.nested_files > 0
                                    ? t("trash.folderNestedFiles", { count: info.nested_files })
                                    : t("common.emptyFolder")}
                                </span>
                                <span className="font-mono shrink-0">
                                  {info.nested_bytes > 0 ? formatBytes(info.nested_bytes) : "—"}
                                </span>
                              </div>
                              <div className="text-[10px] leading-4 text-zinc-500 mt-0.5 truncate">
                                {info.folder.deleted_at
                                  ? t("trash.deletedAt", { date: formatDate(info.folder.deleted_at) })
                                  : "\u00A0"}
                              </div>
                            </div>
                          </div>
                          {!readOnly && (
                            <div
                              className="flex items-center gap-1.5 pt-2 border-t border-zinc-800/70"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => handleRestoreFolder(info)}
                                className="flex-1 min-w-0 inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-xs font-medium text-emerald-300 whitespace-nowrap transition cursor-pointer"
                              >
                                <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                                {t("common.restore")}
                              </button>
                              <button
                                type="button"
                                onClick={() => handlePurgeFolder(info)}
                                className="flex-1 min-w-0 inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-xs font-medium text-rose-300 whitespace-nowrap transition cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                {t("common.deletePermanently")}
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {visibleTrashFiles.map((file) => {
                      const isSel = selectedFileIds.has(file.id);
                      return (
                        <div
                          key={file.id}
                          data-flip-key={`tfile-${file.id}`}
                          onContextMenu={(e) => openTrashFileContextMenu(e, file)}
                          onClick={(e) => {
                            if (!readOnly && (isSelecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
                              e.preventDefault();
                              toggleSelectItem("file", file.id, e.shiftKey);
                              return;
                            }
                            setPreviewFile(file);
                          }}
                          className={`group relative rounded-2xl border p-2.5 flex flex-col justify-between gap-2.5 cursor-pointer transition ${
                            isSelecting ? "select-none" : ""
                          } ${
                            isSel
                              ? "bg-emerald-500/10 border-emerald-500 ring-2 ring-emerald-500/30"
                              : "bg-zinc-900/70 hover:bg-zinc-900 border-zinc-800/90 hover:border-zinc-700"
                          }`}
                        >
                          <div className="relative">
                            <MediaCover thumbnails={library.fileThumbnails} file={file} readOnly />
                            {isSelecting && !readOnly && (
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={isSel}
                                aria-label={t("common.selectItem", { name: file.name })}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleSelectItem("file", file.id, e.shiftKey);
                                }}
                                className="absolute top-1 left-1 z-10 w-9 h-9 rounded-xl flex items-center justify-center transition cursor-pointer hover:bg-black/30"
                              >
                                <span
                                  className={`w-[22px] h-[22px] rounded-md border-2 flex items-center justify-center shadow-md transition ${
                                    isSel
                                      ? "bg-emerald-500 border-emerald-400 text-white"
                                      : "bg-zinc-950/90 border-zinc-400 text-transparent hover:border-emerald-400"
                                  }`}
                                >
                                  <Check className="w-3.5 h-3.5 stroke-[3]" />
                                </span>
                              </button>
                            )}
                            <div className="px-1 pt-2.5">
                              <div
                                className="text-sm leading-5 font-medium text-zinc-100 truncate"
                                title={file.name}
                              >
                                {file.name}
                              </div>
                              <div className="text-[11px] leading-4 text-zinc-500 mt-0.5 flex items-center justify-between gap-2">
                                <span className="truncate">{kindLabel(file.kind)}</span>
                                <span className="font-mono shrink-0">{formatBytes(file.size)}</span>
                              </div>
                              <div className="text-[10px] leading-4 text-zinc-500 mt-0.5 truncate">
                                {file.deleted_at
                                  ? t("trash.deletedAt", { date: formatDate(file.deleted_at) })
                                  : "\u00A0"}
                              </div>
                            </div>
                          </div>
                          {!readOnly && (
                            <div
                              className="flex items-center gap-1.5 pt-2 border-t border-zinc-800/70"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => handleRestoreFile(file)}
                                className="flex-1 min-w-0 inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-xs font-medium text-emerald-300 whitespace-nowrap transition cursor-pointer"
                              >
                                <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                                {t("common.restore")}
                              </button>
                              <button
                                type="button"
                                onClick={() => handlePurgeFile(file)}
                                className="flex-1 min-w-0 inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-xs font-medium text-rose-300 whitespace-nowrap transition cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                {t("common.deletePermanently")}
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </AnimatedGrid>
                ) : (
                  <div
                    data-list-scroller=""
                    className="flex-1 min-h-0 overflow-auto rounded-2xl border border-zinc-800/80 bg-zinc-900/40"
                  >
                    <table className="w-full text-left text-xs border-separate border-spacing-0">
                      <thead className="sticky top-0 z-20 bg-zinc-900 text-zinc-400 select-none">
                        <tr>
                          {isSelecting && !readOnly && (
                            <th
                              onClick={toggleSelectAllCurrent}
                              className="py-1 pl-0.5 pr-0.5 @min-[720px]:pl-3 @min-[720px]:w-12 bg-zinc-900 border-b border-zinc-800 cursor-pointer"
                            >
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={isAllSelected}
                                aria-label={partialSelection ? selectLoadedLabel : t("list.selectAllTrash")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleSelectAllCurrent();
                                }}
                                className="w-8 h-8 rounded-lg hover:bg-zinc-800/80 flex items-center justify-center transition cursor-pointer"
                              >
                                <span
                                  className={`w-[18px] h-[18px] rounded-[5px] border-2 flex items-center justify-center transition ${
                                    isAllSelected
                                      ? "bg-emerald-500 border-emerald-400 text-white"
                                      : "bg-zinc-950 border-zinc-500 text-transparent hover:border-emerald-400"
                                  }`}
                                >
                                  <Check className="w-3 h-3 stroke-[3]" />
                                </span>
                              </button>
                            </th>
                          )}
                          <ListingHeaders {...sortControl} />
                        </tr>
                      </thead>
                      <tbody>
                        {sortedTrashFolders.map((info) => {
                          const isSel = selectedFolderIds.has(info.folder.id);
                          return (
                            <tr
                              key={info.folder.id}
                              onContextMenu={(e) => openTrashFolderContextMenu(e, info)}
                              onClick={(e) => {
                                if (!readOnly && (isSelecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
                                  e.preventDefault();
                                  toggleSelectItem("folder", info.folder.id, e.shiftKey);
                                  return;
                                }
                                setTrashFolderId(info.folder.id);
                              }}
                              className={`cursor-pointer transition ${
                                !readOnly && isSelecting ? "select-none" : ""
                              } ${
                                isSel ? "bg-emerald-500/10" : "hover:bg-zinc-800/40"
                              }`}
                            >
                              {isSelecting && !readOnly && (
                                <td
                                  className="py-1.5 pl-0.5 @min-[720px]:pl-3 pr-0.5 border-b border-zinc-800/60 cursor-pointer"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleSelectItem("folder", info.folder.id, e.shiftKey);
                                  }}
                                >
                                  <button
                                    type="button"
                                    role="checkbox"
                                    aria-checked={isSel}
                                    aria-label={t("common.selectItem", { name: info.folder.name })}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      toggleSelectItem("folder", info.folder.id, e.shiftKey);
                                    }}
                                    className="w-8 h-8 rounded-lg hover:bg-zinc-800/80 flex items-center justify-center transition cursor-pointer"
                                  >
                                    <span
                                      className={`w-[18px] h-[18px] rounded-[5px] border-2 flex items-center justify-center transition ${
                                        isSel
                                          ? "bg-emerald-500 border-emerald-400 text-white"
                                          : "bg-zinc-950 border-zinc-500 text-transparent hover:border-emerald-400"
                                      }`}
                                    >
                                      <Check className="w-3 h-3 stroke-[3]" />
                                    </span>
                                  </button>
                                </td>
                              )}
                              <td className="py-3 px-2 @min-[720px]:px-4 max-w-0 w-full border-b border-zinc-800/60">
                                <div className="flex items-center gap-2.5 min-w-0 text-zinc-100 font-medium">
                                  <Folder className="w-4 h-4 text-amber-400 shrink-0" />
                                  <span className="truncate" title={info.folder.name}>
                                    {info.folder.name}
                                  </span>
                                  <span className="hidden @min-[480px]:inline text-[11px] text-zinc-500 font-normal shrink-0 whitespace-nowrap">
                                    {t("trash.folderNestedParen", { count: info.nested_files })}
                                  </span>
                                </div>
                              </td>
                              <ListingDetails
                                column={effectiveSortField} showKind={sortControl.showKind}
                                kind={t("common.folder")} size={info.nested_bytes}
                                date={info.folder.deleted_at}
                              />
                              <td
                                className="py-3 px-1.5 @min-[720px]:px-4 text-right whitespace-nowrap border-b border-zinc-800/60"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {!readOnly && (
                                  <>
                                    <button type="button" className="@min-[720px]:hidden p-1.5 rounded-lg hover:bg-zinc-800 cursor-pointer"
                                      aria-label={t("common.moreActionsTarget", { name: info.folder.name })}
                                      onClick={(e) => openMenuAtButton(e, (ev) => openTrashFolderContextMenu(ev, info))}>
                                      <MoreVertical className="w-4 h-4" />
                                    </button>
                                    <div className="hidden @min-[720px]:inline-flex items-center justify-end gap-1.5 flex-nowrap">
                                    <button
                                      type="button"
                                      onClick={() => handleRestoreFolder(info)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/25 text-emerald-300 font-medium whitespace-nowrap shrink-0 transition cursor-pointer"
                                    >
                                      <RotateCcw className="w-3 h-3 shrink-0" />
                                      {t("common.restore")}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handlePurgeFolder(info)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-300 font-medium whitespace-nowrap shrink-0 transition cursor-pointer"
                                    >
                                      <Trash2 className="w-3 h-3 shrink-0" />
                                      {t("common.deletePermanently")}
                                    </button>
                                    </div>
                                  </>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                        {visibleTrashFiles.map((file) => {
                          const isSel = selectedFileIds.has(file.id);
                          return (
                            <tr
                              key={file.id}
                              onContextMenu={(e) => openTrashFileContextMenu(e, file)}
                              onClick={(e) => {
                                if (!readOnly && (isSelecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
                                  e.preventDefault();
                                  toggleSelectItem("file", file.id, e.shiftKey);
                                  return;
                                }
                                setPreviewFile(file);
                              }}
                              className={`cursor-pointer transition ${
                                isSelecting ? "select-none" : ""
                              } ${
                                isSel ? "bg-emerald-500/10" : "hover:bg-zinc-800/40"
                              }`}
                            >
                              {isSelecting && !readOnly && (
                                <td
                                  className="py-1.5 pl-0.5 @min-[720px]:pl-3 pr-0.5 border-b border-zinc-800/60 cursor-pointer"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleSelectItem("file", file.id, e.shiftKey);
                                  }}
                                >
                                  <button
                                    type="button"
                                    role="checkbox"
                                    aria-checked={isSel}
                                    aria-label={t("common.selectItem", { name: file.name })}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      toggleSelectItem("file", file.id, e.shiftKey);
                                    }}
                                    className="w-8 h-8 rounded-lg hover:bg-zinc-800/80 flex items-center justify-center transition cursor-pointer"
                                  >
                                    <span
                                      className={`w-[18px] h-[18px] rounded-[5px] border-2 flex items-center justify-center transition ${
                                        isSel
                                          ? "bg-emerald-500 border-emerald-400 text-white"
                                          : "bg-zinc-950 border-zinc-500 text-transparent hover:border-emerald-400"
                                      }`}
                                    >
                                      <Check className="w-3 h-3 stroke-[3]" />
                                    </span>
                                  </button>
                                </td>
                              )}
                              <td className="py-2.5 px-2 @min-[720px]:px-4 max-w-0 w-full border-b border-zinc-800/60">
                                <div className="flex items-center gap-1.5 @min-[480px]:gap-3 min-w-0 text-zinc-100">
                                  <MediaCover thumbnails={library.fileThumbnails} file={file} readOnly compact />
                                  <span className="truncate" title={file.name}>
                                    {file.name}
                                  </span>
                                </div>
                              </td>
                              <ListingDetails
                                column={effectiveSortField} showKind={sortControl.showKind}
                                kind={kindLabel(file.kind)} size={file.size}
                                date={file.deleted_at}
                              />
                              <td
                                className="py-3 px-1.5 @min-[720px]:px-4 text-right whitespace-nowrap border-b border-zinc-800/60"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {!readOnly && (
                                  <>
                                    <button type="button" className="@min-[720px]:hidden p-1.5 rounded-lg hover:bg-zinc-800 cursor-pointer"
                                      aria-label={t("common.moreActionsTarget", { name: file.name })}
                                      onClick={(e) => openMenuAtButton(e, (ev) => openTrashFileContextMenu(ev, file))}>
                                      <MoreVertical className="w-4 h-4" />
                                    </button>
                                    <div className="hidden @min-[720px]:inline-flex items-center justify-end gap-1.5 flex-nowrap">
                                    <button
                                      type="button"
                                      onClick={() => handleRestoreFile(file)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/25 text-emerald-300 font-medium whitespace-nowrap shrink-0 transition cursor-pointer"
                                    >
                                      <RotateCcw className="w-3 h-3 shrink-0" />
                                      {t("common.restore")}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handlePurgeFile(file)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-300 font-medium whitespace-nowrap shrink-0 transition cursor-pointer"
                                    >
                                      <Trash2 className="w-3 h-3 shrink-0" />
                                      {t("common.deletePermanently")}
                                    </button>
                                    </div>
                                  </>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {loadMoreSentinel}
                  </div>
                )}
              </div>
            )
          ) : listLoading && !listing ? (
            <div className="h-full flex items-center justify-center text-zinc-500 gap-2">
              <Loader2 className="w-5 h-5 animate-spin text-emerald-500" />
              <span className="text-sm">{t("list.loadingIndex")}</span>
            </div>
          ) : listing && listing.folders.length === 0 && listing.files.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-sm mx-auto">
              <div className="w-16 h-16 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center text-zinc-600 mb-4">
                <Shield className="w-8 h-8" />
              </div>
              <div className="text-base font-medium text-zinc-200">
                {search.active
                  ? t("list.emptySearch")
                  : kindFilter
                    ? t("list.emptyKind", { kind: kindLabel(kindFilter) })
                    : t("list.emptyDir")}
              </div>
              <p className="text-xs text-zinc-500 mt-1.5 leading-relaxed">
                {search.active ? t("search.noResultsHint") : kindFilter
                  ? kindFilter === "text"
                    ? t("list.emptyTextHint")
                    : t("list.emptyKindHint")
                  : t("list.emptyDirHint")}
              </p>
              {!search.active && (
                <div className="flex items-center gap-2 mt-5">
                  {canCreateTextInCurrentView && (
                    <button
                      type="button"
                      onClick={() => setShowNewText(true)}
                      className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-zinc-100 cursor-pointer"
                    >
                      {t("toolbar.newEncryptedText")}
                    </button>
                  )}
                  {canImportInCurrentView && (
                    <button
                      type="button"
                      onClick={() =>
                        isDesktop ? setShowImportOptions(true) : webFileInputRef.current?.click()
                      }
                      className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
                    >
                      {isDesktop ? t("list.importMediaOrFiles") : t("toolbar.uploadFile")}
                    </button>
                  )}
                  {kindFilter !== null && (
                    <button
                      type="button"
                      onClick={() => openLibrary(null)}
                      className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
                    >
                      {t("list.goAllFiles")}
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : listing && viewMode === "grid" ? (
            <AnimatedGrid
              scopeKey={`main-${currentFolderId ?? "root"}-${kindFilter ?? "all"}`}
              layoutTrigger={`${effectiveSortField}-${sortDir}`}
              className="grid grid-cols-2 @min-[480px]:grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-2.5 sm:gap-3.5"
            >
              {/* Folders */}
              {sortedFolders.map((folder) => {
                const isSel = selectedFolderIds.has(folder.id);
                const summary = listing.folder_summaries?.[folder.id];
                const fileCount = summary?.file_count ?? 0;
                const subfolderCount = summary?.subfolder_count ?? 0;
                const totalBytes = summary?.total_bytes ?? 0;
                const hasItems = fileCount > 0 || subfolderCount > 0;
                const metaLabel =
                  fileCount > 0 && subfolderCount > 0
                    ? t("common.folderStatsBoth", { files: fileCount, folders: subfolderCount })
                    : fileCount > 0
                      ? t("common.fileCount", { count: fileCount })
                      : subfolderCount > 0
                        ? t("common.subfolderCount", { count: subfolderCount })
                        : t("common.emptyFolderCard");
                return (
                  <div
                    key={folder.id}
                    data-flip-key={`folder-${folder.id}`}
                    onContextMenu={(e) => openFolderContextMenu(e, folder)}
                    onClick={(e) => {
                      if (!readOnly && (isSelecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
                        e.preventDefault();
                        toggleSelectItem("folder", folder.id, e.shiftKey);
                        return;
                      }
                      openLibrary(null, folder.id);
                    }}
                    className={`group relative rounded-2xl border p-2.5 transition cursor-pointer flex flex-col ${
                      isSelecting ? "select-none" : ""
                    } ${
                      isSel
                        ? "bg-emerald-500/10 border-emerald-500 ring-2 ring-emerald-500/30"
                        : hasItems
                          ? "bg-zinc-900/75 hover:bg-zinc-900 border-zinc-800/90 hover:border-amber-500/45"
                          : "bg-zinc-900/55 hover:bg-zinc-900/90 border-zinc-800/70 hover:border-zinc-700"
                    }`}
                  >
                    <div className="relative">
                      <FolderCover thumbnails={library.folderThumbnails} summary={summary} />
                      {isSelecting && !readOnly && (
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={isSel}
                          aria-label={t("common.selectItem", { name: folder.name })}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleSelectItem("folder", folder.id, e.shiftKey);
                          }}
                          className="absolute top-1 left-1 z-10 w-9 h-9 rounded-xl flex items-center justify-center transition cursor-pointer hover:bg-black/30"
                        >
                          <span
                            className={`w-[22px] h-[22px] rounded-md border-2 flex items-center justify-center shadow-md transition ${
                              isSel
                                ? "bg-emerald-500 border-emerald-400 text-white"
                                : "bg-zinc-950/90 border-zinc-400 text-transparent hover:border-emerald-400"
                            }`}
                          >
                            <Check className="w-3.5 h-3.5 stroke-[3]" />
                          </span>
                        </button>
                      )}
                      {folder.pinned && (
                        <span
                          title={t("nav.pinnedTitle")}
                          className={`pointer-events-none absolute top-1.5 right-1.5 z-10 w-6 h-6 rounded-lg bg-zinc-950/80 backdrop-blur-sm border border-emerald-500/40 text-emerald-400 hidden md:flex items-center justify-center shadow transition ${
                            !readOnly ? "group-hover:opacity-0" : ""
                          }`}
                        >
                          <Pin className="w-3 h-3" />
                        </span>
                      )}
                      {!readOnly && (
                        <>
                          <button
                            type="button"
                            aria-label={t("common.moreActionsTarget", { name: folder.name })}
                            onClick={(e) => openMenuAtButton(e, (ev) => openFolderContextMenu(ev, folder))}
                            className="md:hidden absolute top-1.5 right-1.5 z-10 w-7 h-7 rounded-lg bg-zinc-950/75 backdrop-blur-sm border border-zinc-700/70 text-zinc-200 flex items-center justify-center shadow cursor-pointer"
                            title={t("common.moreActions")}
                          >
                            <MoreVertical className="w-3.5 h-3.5" />
                          </button>
                          <div
                            className="hidden md:flex opacity-0 group-hover:opacity-100 absolute top-1.5 right-1.5 items-center gap-0.5 rounded-lg bg-zinc-950/85 backdrop-blur-md border border-zinc-800/90 p-0.5 transition shadow-lg"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              onClick={() => void handleTogglePinFolder(folder)}
                              className={`p-1 rounded-md hover:bg-zinc-800 cursor-pointer ${
                                folder.pinned
                                  ? "text-emerald-400 hover:text-emerald-300"
                                  : "text-zinc-300 hover:text-zinc-100"
                              }`}
                              title={folder.pinned ? t("nav.unpin") : t("nav.pinToSidebar")}
                            >
                              {folder.pinned ? (
                                <PinOff className="w-3.5 h-3.5" />
                              ) : (
                                <Pin className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => moveFolder(folder)}
                              title={t("list.moveToFolder")}
                              className="p-1 rounded-md hover:bg-zinc-700 text-zinc-300 hover:text-emerald-300 cursor-pointer"
                            >
                              <FolderInput className="w-3.5 h-3.5" />
                            </button>
                            {tagAction(folder)}
                            <button
                              type="button"
                              onClick={() => handleRenameFolder(folder)}
                              className="p-1 rounded-md hover:bg-zinc-800 text-zinc-300 hover:text-zinc-100 cursor-pointer"
                              title={t("common.rename")}
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            {isDesktop && (
                              <button
                                type="button"
                                onClick={() => void handleExportFolder(folder)}
                                className="p-1 rounded-md hover:bg-zinc-800 text-zinc-300 hover:text-emerald-300 cursor-pointer"
                                title={t("list.decryptExportFolder")}
                              >
                                <Download className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleDeleteFolder(folder)}
                              className="p-1 rounded-md hover:bg-rose-500/20 text-zinc-300 hover:text-rose-300 cursor-pointer"
                              title={t("list.moveToTrash")}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                    <div className="px-1 pt-2.5 pb-1">
                      <div
                        className="text-sm leading-5 font-medium text-zinc-100 truncate"
                        title={folder.name}
                      >
                        {folder.name}
                      </div>
                      {entryMetadata(folder)}
                      <div className="text-[11px] leading-4 text-zinc-500 mt-1.5 flex items-center justify-between gap-2">
                        <span
                          data-folder-meta-pill=""
                          className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] leading-4 font-medium truncate ${
                            hasItems
                              ? "bg-amber-500/15 border-amber-500/30 text-amber-300"
                              : "bg-zinc-800/70 border-zinc-700/80 text-zinc-400"
                          }`}
                        >
                          {metaLabel}
                        </span>
                        <span className="font-mono shrink-0">
                          {totalBytes > 0 ? formatBytes(totalBytes) : "—"}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* Files */}
              {visibleFiles.map((file) => {
                const isSel = selectedFileIds.has(file.id);
                return (
                  <div
                    key={file.id}
                    data-flip-key={`file-${file.id}`}
                    data-file-id={file.id}
                    tabIndex={-1}
                    onContextMenu={(e) => openFileContextMenu(e, file)}
                    onClick={(e) => {
                      if ((!readOnly || isDesktop) && (isSelecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
                        e.preventDefault();
                        toggleSelectItem("file", file.id, e.shiftKey);
                        return;
                      }
                      setPreviewFile(file);
                    }}
                    className={`group relative rounded-2xl border p-2.5 transition cursor-pointer flex flex-col ${
                      isSelecting ? "select-none" : ""
                    } ${
                      isSel
                        ? "bg-emerald-500/10 border-emerald-500 ring-2 ring-emerald-500/30"
                        : "bg-zinc-900/70 hover:bg-zinc-900 border-zinc-800/80 hover:border-emerald-500/40"
                    }`}
                  >
                    <div className="relative">
                      <MediaCover
                        thumbnails={library.fileThumbnails}
                        file={file}
                        readOnly={readOnly}
                        onThumbnailPersisted={handleThumbnailPersisted}
                      />
                      {isSelecting && (!readOnly || isDesktop) && (
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={isSel}
                          aria-label={t("common.selectItem", { name: file.name })}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleSelectItem("file", file.id, e.shiftKey);
                          }}
                          className="absolute top-1 left-1 z-10 w-9 h-9 rounded-xl flex items-center justify-center transition cursor-pointer hover:bg-black/30"
                        >
                          <span
                            className={`w-[22px] h-[22px] rounded-md border-2 flex items-center justify-center shadow-md transition ${
                              isSel
                                ? "bg-emerald-500 border-emerald-400 text-white"
                                : "bg-zinc-950/90 border-zinc-400 text-transparent hover:border-emerald-400"
                            }`}
                          >
                            <Check className="w-3.5 h-3.5 stroke-[3]" />
                          </span>
                        </button>
                      )}
                      {/* Mobile touch menu trigger (always accessible without hover/right-click) */}
                      <button
                        type="button"
                        aria-label={t("common.moreActionsTarget", { name: file.name })}
                        onClick={(e) => openMenuAtButton(e, (ev) => openFileContextMenu(ev, file))}
                        className="md:hidden absolute top-1.5 right-1.5 z-10 w-7 h-7 rounded-lg bg-zinc-950/75 backdrop-blur-sm border border-zinc-700/70 text-zinc-200 flex items-center justify-center shadow cursor-pointer"
                        title={t("common.moreActions")}
                      >
                        <MoreVertical className="w-3.5 h-3.5" />
                      </button>
                      <div
                        className="hidden md:flex opacity-0 group-hover:opacity-100 absolute top-1.5 right-1.5 items-center gap-0.5 rounded-lg bg-zinc-950/85 backdrop-blur-md border border-zinc-800/90 p-0.5 transition shadow-lg"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {!readOnly && (
                          <>
                            {tagAction(file)}
                            <button
                              type="button"
                              onClick={() => handleRenameFile(file)}
                              className="p-1 rounded-md hover:bg-zinc-800 text-zinc-300 hover:text-zinc-100 cursor-pointer"
                              title={t("common.rename")}
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => moveFile(file)}
                              className="p-1 rounded-md hover:bg-zinc-800 text-zinc-300 hover:text-zinc-100 cursor-pointer"
                              title={t("list.moveToFolder")}
                            >
                              <FolderInput className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                        {isDesktop && isCopyableRasterImage(file) && (
                          <button
                            type="button"
                            onClick={() => void handleCopyImage(file)}
                            className="p-1 rounded-md hover:bg-zinc-800 text-zinc-300 hover:text-emerald-300 cursor-pointer"
                            title={t("list.copyImageTitle")}
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {isDesktop && (
                          <button
                            type="button"
                            onClick={() => handleExportFile(file)}
                            className="p-1 rounded-md hover:bg-zinc-800 text-zinc-300 hover:text-zinc-100 cursor-pointer"
                            title={t("list.decryptExport")}
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {!readOnly && (
                          <button
                            type="button"
                            onClick={() => handleDeleteFile(file)}
                            className="p-1 rounded-md hover:bg-rose-500/20 text-zinc-300 hover:text-rose-300 cursor-pointer"
                            title={t("list.moveToTrash")}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="px-1 pt-2.5 pb-1">
                      <div
                        className="text-sm leading-5 font-medium text-zinc-100 truncate"
                        title={file.name}
                      >
                        {file.name}
                      </div>
                      {entryMetadata(file)}
                      <div className="text-[11px] leading-4 text-zinc-500 mt-1 flex items-center justify-between gap-2">
                        <span className="truncate">{kindLabel(file.kind)}</span>
                        <span className="font-mono shrink-0">{formatBytes(file.size)}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </AnimatedGrid>
          ) : (
            listing && (
              <div
                data-list-scroller=""
                className="flex-1 min-h-0 overflow-auto rounded-2xl border border-zinc-800/80 bg-zinc-900/40"
              >
                <table className="w-full text-left text-xs border-separate border-spacing-0">
                  <thead className="sticky top-0 z-20 bg-zinc-900 text-zinc-400 select-none">
                    <tr>
                      {isSelecting && (!readOnly || isDesktop) && (
                        <th
                          onClick={toggleSelectAllCurrent}
                          className="py-1 pl-0.5 pr-0.5 @min-[720px]:pl-3 @min-[720px]:w-12 bg-zinc-900 border-b border-zinc-800 cursor-pointer"
                        >
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={isAllSelected}
                            aria-label={partialSelection ? selectLoadedLabel : t("list.selectAllDir")}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleSelectAllCurrent();
                            }}
                            className="w-8 h-8 rounded-lg hover:bg-zinc-800/80 flex items-center justify-center transition cursor-pointer"
                          >
                            <span
                              className={`w-[18px] h-[18px] rounded-[5px] border-2 flex items-center justify-center transition ${
                                isAllSelected
                                  ? "bg-emerald-500 border-emerald-400 text-white"
                                  : "bg-zinc-950 border-zinc-500 text-transparent hover:border-emerald-400"
                              }`}
                            >
                              <Check className="w-3 h-3 stroke-[3]" />
                            </span>
                          </button>
                        </th>
                      )}
                      <ListingHeaders {...sortControl} />
                    </tr>
                  </thead>
                  <tbody>
                    {sortedFolders.map((folder) => {
                      const isSel = selectedFolderIds.has(folder.id);
                      const summary = listing.folder_summaries?.[folder.id];
                      const fileCount = summary?.file_count ?? 0;
                      const subfolderCount = summary?.subfolder_count ?? 0;
                      const totalBytes = summary?.total_bytes ?? 0;
                      const hasItems = fileCount > 0 || subfolderCount > 0;
                      const countTag =
                        fileCount > 0 && subfolderCount > 0
                          ? t("common.folderStatsBoth", { files: fileCount, folders: subfolderCount })
                          : fileCount > 0
                            ? t("common.fileCount", { count: fileCount })
                            : subfolderCount > 0
                              ? t("common.subfolderCount", { count: subfolderCount })
                              : t("common.empty");
                      return (
                        <tr
                          key={folder.id}
                          onContextMenu={(e) => openFolderContextMenu(e, folder)}
                          onClick={(e) => {
                            if (!readOnly && (isSelecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
                              e.preventDefault();
                              toggleSelectItem("folder", folder.id, e.shiftKey);
                              return;
                            }
                            openLibrary(null, folder.id);
                          }}
                          className={`cursor-pointer transition ${
                            isSelecting ? "select-none" : ""
                          } ${
                            isSel ? "bg-emerald-500/10" : "hover:bg-zinc-800/40"
                          }`}
                        >
                          {isSelecting && (!readOnly || isDesktop) && (
                            <td
                              className={`py-1.5 pl-0.5 @min-[720px]:pl-3 pr-0.5 border-b border-zinc-800/60 ${
                                !readOnly ? "cursor-pointer" : ""
                              }`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (!readOnly) toggleSelectItem("folder", folder.id, e.shiftKey);
                              }}
                            >
                              {!readOnly && (
                                <button
                                  type="button"
                                  role="checkbox"
                                  aria-checked={isSel}
                                  aria-label={t("common.selectItem", { name: folder.name })}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleSelectItem("folder", folder.id, e.shiftKey);
                                  }}
                                  className="w-8 h-8 rounded-lg hover:bg-zinc-800/80 flex items-center justify-center transition cursor-pointer"
                                >
                                  <span
                                    className={`w-[18px] h-[18px] rounded-[5px] border-2 flex items-center justify-center transition ${
                                      isSel
                                        ? "bg-emerald-500 border-emerald-400 text-white"
                                        : "bg-zinc-950 border-zinc-500 text-transparent hover:border-emerald-400"
                                    }`}
                                  >
                                    <Check className="w-3 h-3 stroke-[3]" />
                                  </span>
                                </button>
                              )}
                            </td>
                          )}
                          <td className="py-3 px-2 @min-[720px]:px-4 max-w-0 w-full border-b border-zinc-800/60">
                            <div className="flex items-center gap-2.5 min-w-0 text-zinc-100 font-medium">
                              {hasItems ? (
                                <FolderOpen className="w-4 h-4 text-amber-400 fill-amber-400/20 shrink-0" />
                              ) : (
                                <Folder className="w-4 h-4 text-zinc-500 shrink-0" />
                              )}
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="truncate" title={folder.name}>
                                    {folder.name}
                                  </span>
                                  {folder.pinned && (
                                    <Pin
                                      className="w-3 h-3 text-emerald-400 shrink-0"
                                      aria-label={t("nav.pinnedAria")}
                                    />
                                  )}
                                  <span
                                    className={`hidden @min-[480px]:inline text-[11px] font-normal shrink-0 whitespace-nowrap ${
                                      hasItems ? "text-amber-400/80" : "text-zinc-500"
                                    }`}
                                  >
                                    ({countTag})
                                  </span>
                                </div>
                                {entryMetadata(folder)}
                              </div>
                            </div>
                          </td>
                          <ListingDetails
                            column={effectiveSortField} showKind={sortControl.showKind}
                            kind={hasItems ? t("common.folder") : t("common.emptyFolder")} size={totalBytes || null}
                            date={effectiveSortField === "created_at" ? folder.created_at : folder.updated_at}
                          />
                          <td
                            className="py-3 px-1.5 @min-[720px]:px-4 text-right whitespace-nowrap border-b border-zinc-800/60"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {!readOnly && (
                              <>
                                <button
                                  type="button"
                                  aria-label={t("common.moreActionsTarget", { name: folder.name })}
                                  onClick={(e) =>
                                    openMenuAtButton(e, (ev) => openFolderContextMenu(ev, folder))
                                  }
                                  className="@min-[720px]:hidden p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                                >
                                  <MoreVertical className="w-4 h-4" />
                                </button>
                                <div className="hidden @min-[720px]:inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => void handleTogglePinFolder(folder)}
                                    className={`p-1 rounded hover:bg-zinc-700 cursor-pointer ${
                                      folder.pinned
                                        ? "text-emerald-400 hover:text-emerald-300"
                                        : "text-zinc-400 hover:text-zinc-100"
                                    }`}
                                    title={folder.pinned ? t("nav.unpin") : t("nav.pinToSidebar")}
                                  >
                                    {folder.pinned ? (
                                      <PinOff className="w-3.5 h-3.5" />
                                    ) : (
                                      <Pin className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => moveFolder(folder)}
                                    title={t("list.moveToFolder")}
                                    className="p-1 rounded-md hover:bg-zinc-700 text-zinc-300 hover:text-emerald-300 cursor-pointer"
                                  >
                                    <FolderInput className="w-3.5 h-3.5" />
                                  </button>
                                  {tagAction(folder)}
                                  <button
                                    type="button"
                                    onClick={() => handleRenameFolder(folder)}
                                    className="p-1 rounded hover:bg-zinc-700 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                                    title={t("common.rename")}
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                  {isDesktop && (
                                    <button
                                      type="button"
                                      onClick={() => void handleExportFolder(folder)}
                                      className="p-1 rounded hover:bg-zinc-700 text-zinc-400 hover:text-emerald-300 cursor-pointer"
                                      title={t("list.decryptExportFolder")}
                                    >
                                      <Download className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteFolder(folder)}
                                    className="p-1 rounded hover:bg-rose-500/20 text-zinc-400 hover:text-rose-300 cursor-pointer"
                                    title={t("list.moveToTrash")}
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                    {visibleFiles.map((file) => {
                      const isSel = selectedFileIds.has(file.id);
                      return (
                        <tr
                          key={file.id}
                          data-file-id={file.id}
                          tabIndex={-1}
                          onContextMenu={(e) => openFileContextMenu(e, file)}
                          onClick={(e) => {
                            if ((!readOnly || isDesktop) && (isSelecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
                              e.preventDefault();
                              toggleSelectItem("file", file.id, e.shiftKey);
                              return;
                            }
                            setPreviewFile(file);
                          }}
                          className={`cursor-pointer transition ${
                            isSelecting ? "select-none" : ""
                          } ${
                            isSel ? "bg-emerald-500/10" : "hover:bg-zinc-800/40"
                          }`}
                        >
                          {isSelecting && (!readOnly || isDesktop) && (
                            <td
                              className="py-1.5 pl-0.5 @min-[720px]:pl-3 pr-0.5 border-b border-zinc-800/60 cursor-pointer"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleSelectItem("file", file.id, e.shiftKey);
                              }}
                            >
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={isSel}
                                aria-label={t("common.selectItem", { name: file.name })}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleSelectItem("file", file.id, e.shiftKey);
                                }}
                                className="w-8 h-8 rounded-lg hover:bg-zinc-800/80 flex items-center justify-center transition cursor-pointer"
                              >
                                <span
                                  className={`w-[18px] h-[18px] rounded-[5px] border-2 flex items-center justify-center transition ${
                                    isSel
                                      ? "bg-emerald-500 border-emerald-400 text-white"
                                      : "bg-zinc-950 border-zinc-500 text-transparent hover:border-emerald-400"
                                  }`}
                                >
                                  <Check className="w-3 h-3 stroke-[3]" />
                                </span>
                              </button>
                            </td>
                          )}
                          <td className="py-2.5 px-2 @min-[720px]:px-4 max-w-0 w-full border-b border-zinc-800/60">
                            <div className="flex items-center gap-1.5 @min-[480px]:gap-3 min-w-0 text-zinc-100">
                              <MediaCover thumbnails={library.fileThumbnails} file={file} readOnly={readOnly} compact />
                              <div className="min-w-0">
                                <div className="truncate" title={file.name}>{file.name}</div>
                                {entryMetadata(file)}
                              </div>
                            </div>
                          </td>
                          <ListingDetails
                            column={effectiveSortField} showKind={sortControl.showKind}
                            kind={kindLabel(file.kind)} size={file.size}
                            date={effectiveSortField === "created_at" ? file.created_at : file.updated_at}
                          />
                          <td
                            className="py-3 px-1.5 @min-[720px]:px-4 text-right whitespace-nowrap border-b border-zinc-800/60"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              aria-label={t("common.moreActionsTarget", { name: file.name })}
                              onClick={(e) => openMenuAtButton(e, (ev) => openFileContextMenu(ev, file))}
                              className="@min-[720px]:hidden p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                            >
                              <MoreVertical className="w-4 h-4" />
                            </button>
                            <div className="hidden @min-[720px]:inline-flex items-center gap-1">
                              {!readOnly && (
                                <>
                                  {tagAction(file)}
                                  <button
                                    type="button"
                                    onClick={() => handleRenameFile(file)}
                                    className="p-1 rounded hover:bg-zinc-700 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                                    title={t("common.rename")}
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => moveFile(file)}
                                    className="p-1 rounded hover:bg-zinc-700 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                                    title={t("common.move")}
                                  >
                                    <FolderInput className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}
                              {isDesktop && isCopyableRasterImage(file) && (
                                <button
                                  type="button"
                                  onClick={() => void handleCopyImage(file)}
                                  className="p-1 rounded hover:bg-zinc-700 text-zinc-400 hover:text-emerald-300 cursor-pointer"
                                  title={t("list.copyImageTitle")}
                                >
                                  <Copy className="w-3.5 h-3.5" />
                                </button>
                              )}
                              {isDesktop && (
                                <button
                                  type="button"
                                  onClick={() => handleExportFile(file)}
                                  className="p-1 rounded hover:bg-zinc-700 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                                  title={t("common.export")}
                                >
                                  <Download className="w-3.5 h-3.5" />
                                </button>
                              )}
                              {!readOnly && (
                                <button
                                  type="button"
                                  onClick={() => handleDeleteFile(file)}
                                  className="p-1 rounded hover:bg-rose-500/20 text-zinc-400 hover:text-rose-300 cursor-pointer"
                                  title={t("list.moveToTrash")}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {loadMoreSentinel}
              </div>
            )
          )}

          {/* Progressive infinite-scroll sentinel for Grid views (1,000+ files) */}
          {!isListTableScroll && loadMoreSentinel}
        </div>

        <PageBar library={library} updateLibrary={updateLibrary} busy={listLoading}
          page={page} pages={pages} total={totalItems} onPage={setPage} />

        {/* Keep the selection actions clear of the pager, including wrapped rows on phones. */}
        {isSelecting && (
          <div className="pointer-events-none shrink-0 z-30 flex justify-center px-2.5 sm:px-4 pb-[max(.5rem,env(safe-area-inset-bottom))]">
            <div
              role="toolbar"
              aria-label={t("batch.ariaBar")}
              className="pointer-events-auto animate-float-dock max-w-full rounded-2xl bg-zinc-900/95 backdrop-blur-md border border-emerald-500/35 shadow-2xl px-2.5 sm:px-3.5 py-2 flex flex-wrap items-center justify-center gap-1.5 sm:gap-2.5 text-xs"
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-emerald-300 whitespace-nowrap">
                <CheckSquare className="w-4 h-4 shrink-0" />
                {selectedCount > 0
                  ? t("batch.selectedPrefix", { summary: selectedSummaryText })
                  : t("batch.modeLabel")}
              </span>
              <button
                type="button"
                onClick={toggleSelectAllCurrent}
                className="px-2.5 py-1 rounded-lg bg-zinc-800/80 hover:bg-zinc-700/80 border border-zinc-700/80 text-zinc-200 whitespace-nowrap transition cursor-pointer"
              >
                {isAllSelected
                  ? t("batch.unselectAll")
                  : partialSelection ? selectLoadedLabel : t("batch.selectAllCount", { count: totalSelectableCount })}
              </button>

              {selectedCount === 0 ? (
                <span className="hidden sm:inline text-[11px] text-zinc-400 whitespace-nowrap">
                  {t("batch.shortcutHint")}
                </span>
              ) : (
                <>
                  <span className="w-px h-4 bg-zinc-700/80 shrink-0" aria-hidden="true" />
                  <div className="flex flex-wrap items-center gap-1.5">
                    {trashMode ? (
                      !readOnly && (
                        <>
                          <button
                            type="button"
                            disabled={batchBusy}
                            onClick={handleBatchRestore}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-medium whitespace-nowrap transition cursor-pointer"
                          >
                            <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                            {t("batch.restore")}
                          </button>
                          <button
                            type="button"
                            disabled={batchBusy}
                            onClick={handleBatchPurge}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white font-medium whitespace-nowrap transition cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5 shrink-0" />
                            {t("batch.purge")}
                          </button>
                        </>
                      )
                    ) : (
                      <>
                        {!readOnly && selectedCount > 0 && (
                          <button
                            type="button"
                            disabled={batchBusy}
                            onClick={handleBatchMoveOpen}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-800/90 hover:bg-zinc-700/90 border border-zinc-700 text-zinc-100 font-medium whitespace-nowrap transition cursor-pointer"
                          >
                            <FolderInput className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            {t("list.moveToFolder")}
                          </button>
                        )}
                        {!readOnly && selectedCount > 0 && (
                          <button type="button" disabled={batchBusy} onClick={handleBatchTagsOpen}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-800/90 hover:bg-zinc-700/90 border border-zinc-700 text-zinc-100 font-medium whitespace-nowrap transition cursor-pointer disabled:opacity-50">
                            <Tags className="size-3.5 text-emerald-400 shrink-0" />
                            {t("tags.edit")}
                          </button>
                        )}
                        {!readOnly && (
                          <button type="button" disabled={batchBusy} onClick={handleBatchRenameOpen}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-800/90 hover:bg-zinc-700/90 border border-zinc-700 text-zinc-100 font-medium whitespace-nowrap transition cursor-pointer disabled:opacity-50">
                            <Pencil className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            {t("rename.batch")}
                          </button>
                        )}
                        {isDesktop && selectedCount > 0 && (
                          <button
                            type="button"
                            disabled={batchBusy || exporting}
                            onClick={handleBatchExport}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-800/90 hover:bg-zinc-700/90 border border-zinc-700 text-zinc-100 font-medium whitespace-nowrap transition cursor-pointer disabled:opacity-50"
                          >
                            <Download className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            {t("batch.export")}
                          </button>
                        )}
                        {!readOnly && (
                          <button
                            type="button"
                            disabled={batchBusy}
                            onClick={handleBatchDelete}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600/90 hover:bg-rose-500 disabled:opacity-50 text-white font-medium whitespace-nowrap transition cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5 shrink-0" />
                            {t("batch.trash")}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </>
              )}

              <button
                type="button"
                onClick={clearSelection}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-zinc-800/70 hover:bg-zinc-700/80 border border-zinc-700/70 text-zinc-300 hover:text-zinc-100 whitespace-nowrap transition cursor-pointer"
                title={t("toolbar.exitMultiSelectTitle")}
              >
                <X className="w-3.5 h-3.5 shrink-0" />
                {selectedCount > 0 ? t("batch.clearSelection") : t("toolbar.exitMultiSelect")}
              </button>
            </div>
          </div>
        )}

        </>}

        {/* Drag-and-Drop Import Visual Overlay */}
        {dragOverlay && (
          <div
            data-drop-overlay=""
            data-drop-allowed={dragOverlay.allowed ? "true" : "false"}
            className={`pointer-events-none absolute inset-3 z-40 rounded-2xl border-2 border-dashed backdrop-blur-xs flex flex-col items-center justify-center gap-3 p-6 text-center transition-all ${
              dragOverlay.allowed
                ? "bg-emerald-950/85 border-emerald-400/80 text-emerald-100"
                : "bg-zinc-950/90 border-amber-500/65 text-zinc-100"
            }`}
          >
            {dragOverlay.allowed ? (
              <>
                <div className="flex items-center justify-center gap-2.5 w-16 h-16 rounded-2xl bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 shadow-lg">
                  <Upload className="w-7 h-7" />
                </div>
                <div className="text-base font-semibold">
                  {kindFilter || search.active
                    ? t("drag.pickFolder")
                    : t("drag.dropToImport", { folder: currentFolderDisplayName })}
                </div>
                {typeof dragOverlay.itemCount === "number" && dragOverlay.itemCount > 0 && (
                  <div className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/35 text-xs font-medium text-emerald-200">
                    {t("drag.itemCount", { count: dragOverlay.itemCount })}
                  </div>
                )}
                <p className="text-xs text-emerald-200/80 max-w-md leading-relaxed">
                  {t("drag.hint")}
                </p>
              </>
            ) : (
              <>
                <div className="flex items-center justify-center w-14 h-14 rounded-2xl bg-amber-500/15 border border-amber-500/35 text-amber-400 shadow-lg">
                  <ShieldAlert className="w-7 h-7" />
                </div>
                <div className="text-base font-semibold text-amber-200">
                  {t("drag.unsupportedTitle")}
                </div>
                <p className="text-xs text-zinc-300 max-w-md leading-relaxed">
                  {dragOverlay.reason}
                </p>
              </>
            )}
          </div>
        )}
      </main>

      {/* Modals */}
      {previewFile && (listing || trashListing) && (
        <LazyBoundary
          initialComponent={LazyPreviewModal}
          loader={loadPreviewModal}
          variant="modal"
          loadingText={t("preview.loadingModule")}
          onClose={() => {
            setPreviewFile(null);
            setPreviewInfoOpen(false);
            setPreviewWebFs(false);
            previewDirtyRef.current = false;
          }}
        >
          {(ResolvedPreviewModal) => (
            <ResolvedPreviewModal
              file={previewFile}
              siblings={previewSiblings}
              nextPagePending={nextPagePending}
              isDesktop={isDesktop}
              readOnly={readOnly || trashMode}
              videoPlayMode={videoPlayMode}
              onVideoPlayModeChange={setVideoPlayMode}
              audioPlayMode={audioPlayMode}
              onAudioPlayModeChange={setAudioPlayMode}
              audioDesktopView={audioDesktopView}
              onAudioDesktopViewChange={setAudioDesktopView}
              showInfo={previewInfoOpen}
              onShowInfoChange={setPreviewInfoOpen}
              onWebFullscreenChange={setPreviewWebFs}
              exitWebFullscreenSignal={exitWebFsSignal}
              onDirtyChange={handlePreviewDirtyChange}
              onClose={() => {
                setPreviewFile(null);
                setPreviewInfoOpen(false);
                setPreviewWebFs(false);
                previewDirtyRef.current = false;
              }}
              onSelectFile={(f) => setPreviewFile(f)}
              onFileUpdated={(updated) => {
                setPreviewFile(updated);
                refreshListing();
              }}
              onNotify={(text, tone, action) => showToast(text, tone, action)}
            />
          )}
        </LazyBoundary>
      )}

      {detailsFile && (
        <FileDetailsModal file={detailsFile} onClose={() => setDetailsFile(null)} />
      )}

      {/* New Folder Dialog */}
      {showNewFolder && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateFolder}
            className="w-full max-w-sm rounded-2xl bg-zinc-900 border border-zinc-800 p-5 space-y-4 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-zinc-100">{t("modal.newFolderTitle")}</h3>
            <input
              type="text"
              autoFocus
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={t("modal.newFolderPlaceholder")}
              className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/60 outline-none px-3.5 py-2 text-sm text-zinc-100"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewFolder(false)}
                className="px-3.5 py-1.5 rounded-xl bg-zinc-800 text-xs text-zinc-300 cursor-pointer"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
              >
                {t("common.create")}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* New Text Dialog */}
      {showNewText && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateText}
            className="w-full max-w-lg rounded-2xl bg-zinc-900 border border-zinc-800 p-5 space-y-4 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-zinc-100">
              {t("modal.newTextTitle")}
            </h3>
            <input
              type="text"
              autoFocus
              value={newTextName}
              onChange={(e) => setNewTextName(e.target.value)}
              placeholder={t("modal.newTextFilePlaceholder")}
              className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/60 outline-none px-3.5 py-2 text-sm text-zinc-100"
            />
            <textarea
              rows={8}
              value={newTextContent}
              onChange={(e) => setNewTextContent(e.target.value)}
              placeholder={t("modal.newTextBodyPlaceholder")}
              className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/60 outline-none p-3.5 font-mono text-sm text-zinc-100 resize-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewText(false)}
                className="px-3.5 py-1.5 rounded-xl bg-zinc-800 text-xs text-zinc-300 cursor-pointer"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
              >
                {t("modal.encryptSave")}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Desktop Import Options Dialog */}
      {showImportReport && importReport && (
        <ImportReportDialog report={importReport} onClose={() => setShowImportReport(false)}
          onClear={() => { setShowImportReport(false); setImportReport(null); }} />
      )}

      {showImportOptions && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-zinc-900 border border-zinc-800 p-5 space-y-4 shadow-2xl">
            <div className="flex justify-between items-center gap-2 flex-wrap">
              <h3 className="text-sm font-semibold text-zinc-100">{t("modal.importTitle")}</h3>
              <button type="button" className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300 cursor-pointer"
                onClick={() => { setShowImportOptions(false); openSettings("imports"); }}>
                <Settings className="size-3.5" />{t("imports.tab")}
              </button>
            </div>
            <p className="text-xs text-zinc-400 leading-relaxed">
              {t("modal.importDescPre")}
              <span className="text-zinc-200 font-medium">{t("modal.importDescHighlight")}</span>
              {t("modal.importDescPost")}
            </p>
            <label className="flex items-start gap-2.5 rounded-xl bg-amber-500/10 border border-amber-500/25 p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={shredAfterImport}
                onChange={(e) => setShredAfterImport(e.target.checked)}
                className="mt-0.5 accent-amber-500"
              />
              <div className="text-xs text-amber-200 leading-relaxed">
                <div className="font-medium flex items-center gap-1">
                  <ShieldAlert className="w-3.5 h-3.5" />
                  {t("modal.shredCheckbox")}
                </div>
                <div className="text-[11px] text-amber-200/75 mt-0.5">
                  {t("modal.shredDesc")}
                </div>
              </div>
            </label>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowImportOptions(false)}
                className="px-3.5 py-1.5 rounded-xl bg-zinc-800 text-xs text-zinc-300 cursor-pointer"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                onClick={() => handleDesktopImportFolder(shredAfterImport)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-xs font-medium text-emerald-300 cursor-pointer"
              >
                <FolderUp className="w-3.5 h-3.5" />
                {t("modal.pickFolder")}
              </button>
              <button
                type="button"
                onClick={handleDesktopImport}
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
              >
                {t("modal.pickFiles")}
              </button>
            </div>
          </div>
        </div>
      )}

      {tagTargets && !readOnly && (
        <TagEditor targets={tagTargets} catalog={listing?.tag_catalog ?? []}
          onClose={() => setTagTargets(null)} onAccessChange={handleAuthExpired}
          onChanged={count => {
            if (sessionEpoch !== sessionEpochRef.current) return;
            setTagTargets(null);
            clearSelection();
            void finishFileChange(t("tags.saved", { count }));
          }} />
      )}

      {batchRename && !readOnly && (
        <LazyBoundary initialComponent={LazyBatchRename} loader={loadBatchRename}
          variant="modal" loadingText={t("tools.loading")} onClose={() => setBatchRename(null)}>
          {(BatchRenameDialog) => (
            <BatchRenameDialog entries={batchRename} allFolders={listing?.all_folders ?? []}
              onClose={() => setBatchRename(null)} onChanged={message => {
                setBatchRename(null);
                clearSelection();
                void finishFileChange(message);
              }} />
          )}
        </LazyBoundary>
      )}

      {/* Move File(s) Dialog */}
      {destination && listing && !readOnly && (
        <MoveFilesModal
          files={destination.type === "move" ? destination.files : []}
          folders={destination.type === "move" ? destination.folders : undefined}
          importing={destination.type !== "move"}
          current={destination.type === "move" ? undefined : destination.current}
          allFolders={listing.all_folders}
          submitting={movingBusy}
          onSelectTarget={handleMoveFiles}
          onClose={() => setDestination(null)}
        />
      )}

      {/* Mobile Quick Create / Upload Bottom Sheet (< 520px container, All Files only) */}
      {mobileCreateOpen && canImportInCurrentView && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t("modal.quickSheetAria")}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-end sm:items-center justify-center p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
          onClick={() => setMobileCreateOpen(false)}
        >
          <div
            className="animate-mobile-sheet w-full max-w-sm rounded-2xl bg-zinc-900 border border-zinc-800 p-3 space-y-1.5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-1.5 flex items-center justify-between border-b border-zinc-800/80 mb-1">
              <span className="text-xs font-semibold text-zinc-200">
                {t("modal.quickSheetTitle")}
              </span>
              <button
                type="button"
                aria-label={t("modal.quickSheetClose")}
                onClick={() => setMobileCreateOpen(false)}
                className="p-1 rounded-lg text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {isDesktop ? (
              <button
                type="button"
                onClick={() => {
                  setMobileCreateOpen(false);
                  setShowImportOptions(true);
                }}
                className="w-full flex items-center gap-3 px-3.5 py-3 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-sm font-medium text-emerald-200 transition cursor-pointer"
              >
                <Upload className="w-4 h-4 text-emerald-400 shrink-0" />
                {t("modal.quickImportDesktop")}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={uploadProgress !== null}
                  onClick={() => {
                    setMobileCreateOpen(false);
                    webFileInputRef.current?.click();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-3 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-sm font-medium text-emerald-200 disabled:opacity-50 transition cursor-pointer"
                >
                  <Upload className="w-4 h-4 text-emerald-400 shrink-0" />
                  {t("modal.quickUploadFiles")}
                </button>
                <button
                  type="button"
                  disabled={uploadProgress !== null}
                  onClick={() => {
                    setMobileCreateOpen(false);
                    webFolderInputRef.current?.click();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-3 rounded-xl bg-zinc-950/70 hover:bg-zinc-800 border border-zinc-800 text-sm text-zinc-200 disabled:opacity-50 transition cursor-pointer"
                >
                  <FolderUp className="w-4 h-4 text-emerald-400 shrink-0" />
                  {t("modal.quickUploadFolder")}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setMobileCreateOpen(false);
                setShowNewText(true);
              }}
              className="w-full flex items-center gap-3 px-3.5 py-3 rounded-xl bg-zinc-950/70 hover:bg-zinc-800 border border-zinc-800 text-sm text-zinc-200 transition cursor-pointer"
            >
              <FilePlus2 className="w-4 h-4 text-emerald-400 shrink-0" />
              {t("menu.newEncryptedText")}
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileCreateOpen(false);
                setShowNewFolder(true);
              }}
              className="w-full flex items-center gap-3 px-3.5 py-3 rounded-xl bg-zinc-950/70 hover:bg-zinc-800 border border-zinc-800 text-sm text-zinc-200 transition cursor-pointer"
            >
              <FolderPlus className="w-4 h-4 text-amber-400 shrink-0" />
              {t("menu.newEncryptedFolder")}
            </button>
            <button
              type="button"
              onClick={() => setMobileCreateOpen(false)}
              className="w-full py-2.5 rounded-xl bg-zinc-800/80 hover:bg-zinc-700 text-xs font-medium text-zinc-300 mt-1 cursor-pointer"
            >
              {t("common.cancel")}
            </button>
          </div>
        </div>
      )}

      {/* Custom Native-Style Context Menu */}
      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />

      {/* Toast */}
      {toast && (
        <div
          role="status"
          className={`fixed right-5 ${batchRename ? "z-[75]" : "z-[60]"} px-3.5 py-2.5 rounded-xl text-xs font-medium shadow-2xl border transition-all flex items-center gap-2.5 max-w-[min(92vw,34rem)] ${
            isSelecting ? "bottom-32" : totalItems > 0 ? "bottom-14" : "bottom-5"
          } ${
            toast.action ? "" : "pointer-events-none"
          } ${
            toast.tone === "err"
              ? "bg-rose-950/90 border-rose-500/40 text-rose-200"
              : "bg-zinc-900/95 border-emerald-500/40 text-emerald-200"
          }`}
        >
          <span className="truncate">{toast.text}</span>
          {toast.action && (
            <button
              type="button"
              onClick={() => {
                const act = toast.action;
                setToast(null);
                act?.onClick();
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 hover:text-white font-medium shrink-0 transition cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              {toast.action.label}
            </button>
          )}
          {toast.action && (
            <button
              type="button"
              aria-label={t("common.closeNotice")}
              onClick={() => setToast(null)}
              className="p-0.5 rounded text-zinc-400 hover:text-zinc-100 shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
