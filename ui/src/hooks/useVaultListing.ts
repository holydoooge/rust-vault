import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import type {
  FileEntry,
  FileKind,
  FolderEntry,
  ListingResponse,
  ListSortField,
  PagedListingQuery,
  SearchFilters,
  TrashListingResponse,
  VaultStats,
} from "../types";
import { vaultApi } from "../api";
import { usePreviewSiblings } from "./usePreviewSiblings";
import {
  sortFiles,
  sortFolders,
  sortTrashFiles,
  sortTrashFolders,
  type SortDirection,
  type SortField,
} from "../sorting";

export const PAGE_SIZE = 200;

export const EMPTY_VAULT_STATS: VaultStats = {
  total_files: 0,
  total_folders: 0,
  total_plaintext_bytes: 0,
  text_count: 0,
  audio_count: 0,
  video_count: 0,
  image_count: 0,
  other_count: 0,
  trash_items_count: 0,
  trash_files_count: 0,
  trash_bytes: 0,
};

export interface PagedListingMeta {
  totalFiles: number;
  hasMore: boolean;
  nextCursor: string | null;
  previousCursor?: string | null;
  loadingMore: boolean;
  /** Sort applied to the displayed page, which can lag behind the toolbar. */
  serverSort: { field: ListSortField; dir: SortDirection } | null;
  revision: number | null;
}

export const INITIAL_PAGED_META: PagedListingMeta = {
  totalFiles: 0,
  hasMore: false,
  nextCursor: null,
  loadingMore: false,
  serverSort: null,
  revision: null,
};

export interface RefreshListingOptions {
  suppressErrorToast?: boolean;
  includeMetaInTrash?: boolean;
}

export interface UseVaultListingParams {
  workspaceVisible: boolean;
  continuous: boolean;
  pageSize: number;
  previewFile: FileEntry | null;
  isAuthenticated: boolean;
  isDesktop: boolean;
  currentFolderId: string | null;
  setCurrentFolderId: (id: string | null) => void;
  kindFilter: FileKind | null;
  deferredSearch: string;
  searchFilters?: SearchFilters;
  trashMode: boolean;
  trashFolderId: string | null;
  setTrashFolderId: (id: string | null) => void;
  viewMode: "grid" | "list";
  sortField: SortField;
  sortDir: SortDirection;
  replaceNextWebRouteRef: MutableRefObject<boolean>;
  pendingRestorePreviewIdRef: MutableRefObject<string | null>;
  pendingRestoreDetailsIdRef: MutableRefObject<string | null>;
  onRestorePreviewFile: (file: FileEntry) => void;
  onRestoreDetailsFile: (file: FileEntry) => void;
  onBumpWebRouteSyncTick: () => void;
  onAuthExpired: () => Promise<boolean>;
  showToast: (text: string, tone?: "ok" | "err") => void;
}

export function useVaultListing({
  workspaceVisible,
  continuous,
  pageSize,
  previewFile,
  isAuthenticated,
  isDesktop,
  currentFolderId,
  setCurrentFolderId,
  kindFilter,
  deferredSearch,
  searchFilters,
  trashMode,
  trashFolderId,
  setTrashFolderId,
  viewMode,
  sortField,
  sortDir,
  replaceNextWebRouteRef,
  pendingRestorePreviewIdRef,
  pendingRestoreDetailsIdRef,
  onRestorePreviewFile,
  onRestoreDetailsFile,
  onBumpWebRouteSyncTick,
  onAuthExpired,
  showToast,
}: UseVaultListingParams) {
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const [listing, setListing] = useState<ListingResponse | null>(null);
  const listingRef = useRef<ListingResponse | null>(null);
  listingRef.current = listing;

  const [trashListing, setTrashListing] = useState<TrashListingResponse | null>(null);
  const trashListingRef = useRef<TrashListingResponse | null>(null);
  trashListingRef.current = trashListing;

  const [listLoading, setListLoading] = useState(false);
  const [pagedMeta, setPagedMeta] = useState<PagedListingMeta>(INITIAL_PAGED_META);
  const pagedMetaRef = useRef<PagedListingMeta>(INITIAL_PAGED_META);
  pagedMetaRef.current = pagedMeta;

  const listingReqSeqRef = useRef(0);
  const readyPageSeqRef = useRef(-1);
  const loadMoreReqSeqRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const pendingTrashMetaRefreshRef = useRef(false);

  const effectiveSortField: SortField =
    !trashMode && (sortField === "deleted_at" || (kindFilter !== null && sortField === "kind"))
      ? "name"
      : sortField;
  const apiSortField: ListSortField =
    effectiveSortField === "deleted_at" ? "updated_at" : effectiveSortField;
  const hasPagedApi = typeof vaultApi.listPaged === "function";
  const requestedSort = useMemo(() => hasPagedApi && !trashMode
    ? { field: apiSortField, dir: sortDir } : null, [hasPagedApi, trashMode, apiSortField, sortDir]);

  // The first page, infinite scroll, and media navigation must share one query.
  const criteria = useMemo(() => ({
    folder_id: kindFilter || searchFilters?.scope === "all" ? null : currentFolderId,
    kind: kindFilter,
    search: deferredSearch.trim() || null,
    ...(searchFilters && { filters: searchFilters }),
  }), [currentFolderId, kindFilter, deferredSearch, searchFilters]);
  const searching = !!criteria.search || !!criteria.filters?.tags.length;
  const scopeFor = (folder: string | null, kind: FileKind | null, search: string,
    trash: boolean, trashId: string | null, sort: SortField, filters?: SearchFilters) =>
    JSON.stringify([folder, kind, search, filters, trash, trashId, sort, sortDir, continuous, pageSize, isAuthenticated]);
  const pageScope = scopeFor(currentFolderId, kindFilter, deferredSearch, trashMode, trashFolderId, effectiveSortField, searchFilters);
  // Each Locate click is a fresh request, even when it targets the same file.
  // Keep its identity stable when the resolved page number is applied.
  type Position = { scope: string; number: number; locate?: { id: string }; found?: boolean };
  const [position, setPosition] = useState<Position>({ scope: pageScope, number: 1 });
  const currentPosition = useRef(position);
  currentPosition.current = position;
  const locate = position.scope === pageScope ? position.locate : undefined;
  const page = position.scope === pageScope && !continuous ? position.number : 1;
  const pageStart = (page - 1) * pageSize;
  // A reveal resolves the page and returns its contents in one response. Keep the
  // request key stable when its page number arrives, so we don't fetch it again.
  const remoteStart = !continuous && !trashMode && hasPagedApi ? (locate ? 0 : pageStart) : undefined;
  const setPage = useCallback((number: number) => {
    setPosition({ scope: pageScope, number: Math.max(1, number) });
  }, [pageScope]);
  const revealInFolder = (file: Pick<FileEntry, "id" | "folder_id">) => {
    setPosition({
      scope: scopeFor(file.folder_id, null, "", false, null, sortField === "deleted_at" ? "name" : sortField),
      number: 1, locate: { id: file.id },
    });
  };
  useEffect(() => {
    setPosition((prev) => prev.scope === pageScope ? prev : { scope: pageScope, number: 1 });
  }, [pageScope]);
  const lastSuccess = useRef({ scope: "", number: 1 });
  // Trash and legacy listings are paged locally. Flipping their pages, or
  // sorting them, should not trigger a second network request.
  const remoteScope = remoteStart == null ? "" : pageScope;
  const remotePage = remoteStart == null || locate ? 1 : page;
  const remoteLimit = remoteStart == null ? PAGE_SIZE : pageSize;
  // During a slow LAN request the old rows stay mounted. Only signal a page
  // change when its result arrives. Searches, sorts and refreshes are in-place.
  const location = trashMode ? `trash:${trashFolderId}`
    : `${kindFilter ?? "folder"}:${currentFolderId}:${remotePage}`;
  const [loadedLocation, setLoadedLocation] = useState<string | null>(null);

  const resetListingState = useCallback(() => {
    listingReqSeqRef.current += 1;
    loadMoreReqSeqRef.current += 1;
    loadingMoreRef.current = false;
    pendingTrashMetaRefreshRef.current = false;
    setListLoading(false);
    setLoadedLocation(null);
    setListing(null);
    // The rollback position also contains the search text and selected labels.
    lastSuccess.current = { scope: "", number: 1 };
    setPosition(lastSuccess.current);
    setPagedMeta(INITIAL_PAGED_META);
    setTrashListing(null);
  }, []);

  const markPendingTrashMetaRefresh = useCallback(() => {
    pendingTrashMetaRefreshRef.current = true;
  }, []);

  const fetchListing = useCallback(
    async (options?: RefreshListingOptions): Promise<{ ok: boolean; error?: string }> => {
      if (!isAuthenticated) return { ok: true };
      const reqSeq = ++listingReqSeqRef.current;
      loadMoreReqSeqRef.current += 1;
      loadingMoreRef.current = false;
      setPagedMeta((prev) => (prev.loadingMore ? { ...prev, loadingMore: false } : prev));
      setListLoading(true);
      const usePaged = typeof vaultApi.listPaged === "function";
      const needTrashMeta =
        Boolean(options?.includeMetaInTrash) ||
        pendingTrashMetaRefreshRef.current ||
        listingRef.current === null;
      if (trashMode) {
        pendingTrashMetaRefreshRef.current = false;
      }

      const restorePendingWebOverlay = async (
        activeFiles: FileEntry[],
        canFallbackDetails: boolean
      ) => {
        if (isDesktop) return;
        const resolveFile = async (id: string): Promise<FileEntry | null> => {
          const direct = activeFiles.find((f) => f.id === id);
          if (direct) return direct;
          if (!canFallbackDetails || typeof vaultApi.getFileDetails !== "function") {
            return null;
          }
          try {
            const details = await vaultApi.getFileDetails(id);
            if (reqSeq !== listingReqSeqRef.current) return null;
            return details?.entry && !details.entry.deleted_at ? details.entry : null;
          } catch {
            return null;
          }
        };

        const pendingPreviewId = pendingRestorePreviewIdRef.current;
        if (pendingPreviewId) {
          pendingRestorePreviewIdRef.current = null;
          const matched = await resolveFile(pendingPreviewId);
          if (reqSeq !== listingReqSeqRef.current) return;
          if (matched) {
            onRestorePreviewFile(matched);
          } else {
            replaceNextWebRouteRef.current = true;
            onBumpWebRouteSyncTick();
          }
        }
        const pendingDetailsId = pendingRestoreDetailsIdRef.current;
        if (pendingDetailsId) {
          pendingRestoreDetailsIdRef.current = null;
          const matched = await resolveFile(pendingDetailsId);
          if (reqSeq !== listingReqSeqRef.current) return;
          if (matched) {
            onRestoreDetailsFile(matched);
          } else {
            replaceNextWebRouteRef.current = true;
            onBumpWebRouteSyncTick();
          }
        }
      };

      try {
        if (usePaged && trashMode) {
          const [metaRes, trash] = await Promise.all([
            needTrashMeta
              ? vaultApi.listPaged({ limit: 0, include_meta: true })
              : Promise.resolve(null),
            vaultApi.listTrash(trashFolderId).catch(async (err) => {
              if (reqSeq !== listingReqSeqRef.current) return null;
              if (trashFolderId) {
                replaceNextWebRouteRef.current = true;
                setTrashFolderId(null);
                return vaultApi.listTrash(null);
              }
              throw err;
            }),
          ]);
          if (reqSeq !== listingReqSeqRef.current) return { ok: true };
          if (metaRes) {
            setListing((prev) => ({
              folders: metaRes.folders ?? prev?.folders ?? [],
              files: prev?.files ?? [],
              all_folders: metaRes.all_folders ?? prev?.all_folders ?? [],
              tag_catalog: metaRes.tag_catalog,
              folder_summaries: metaRes.folder_summaries ?? prev?.folder_summaries,
              stats: metaRes.stats ?? prev?.stats ?? EMPTY_VAULT_STATS,
            }));
          }
          if (trash) {
            setTrashListing(trash);
            setLoadedLocation(location);
          }
          await restorePendingWebOverlay(trash?.files ?? [], false);
          return { ok: true };
        }

        const initialReveal = locate && currentPosition.current.found === undefined;
        if (usePaged && requestedSort) {
          const requestedPage = locate ? currentPosition.current.number : remotePage;
          const fetchPage = (folderIdArg: string | null) =>
            vaultApi.listPaged({
              ...criteria,
              folder_id: folderIdArg,
              sort_field: requestedSort.field,
              sort_dir: requestedSort.dir,
              limit: remoteLimit,
              ...(remoteStart != null && { page_start: (requestedPage - 1) * remoteLimit }),
              ...(initialReveal && { locate_file_id: locate.id }),
              cursor: null,
              include_meta: true,
            });
          const pageRes = await fetchPage(criteria.folder_id).catch(async (err) => {
            if (reqSeq !== listingReqSeqRef.current) throw err;
            const status = (err as Error & { status?: number })?.status;
            if (
              !isDesktop &&
              !kindFilter &&
              !searching &&
              currentFolderId &&
              status !== 401 &&
              status !== 423
            ) {
              replaceNextWebRouteRef.current = true;
              setCurrentFolderId(null);
              return fetchPage(null);
            }
            throw err;
          });
          if (reqSeq !== listingReqSeqRef.current) return { ok: true };
          const prevListing = listingRef.current;
          const nextListing: ListingResponse = {
            folders: pageRes.folders ?? prevListing?.folders ?? [],
            files: pageRes.files,
            all_folders: pageRes.all_folders ?? prevListing?.all_folders ?? [],
            tag_catalog: pageRes.tag_catalog,
            folder_summaries: pageRes.folder_summaries ?? prevListing?.folder_summaries,
            stats: pageRes.stats ?? prevListing?.stats ?? EMPTY_VAULT_STATS,
          };
          const index = pageRes.located_index;
          const number = initialReveal && index != null && remoteStart != null
            ? Math.floor(index / remoteLimit) + 1 : requestedPage;
          if (initialReveal) {
            setPosition((prev) => prev.locate === locate ? { ...prev, number, found: index != null } : prev);
          }
          lastSuccess.current = { scope: remoteScope, number };
          readyPageSeqRef.current = reqSeq;
          setListing(nextListing);
          setLoadedLocation(location);
          setPagedMeta({
            totalFiles: pageRes.total_files,
            hasMore: pageRes.has_more,
            nextCursor: pageRes.next_cursor ?? null,
            previousCursor: pageRes.previous_cursor ?? null,
            loadingMore: false,
            serverSort: requestedSort,
            revision: pageRes.revision,
          });
          if (
            !isDesktop &&
            !kindFilter &&
            !searching &&
            currentFolderId &&
            Array.isArray(nextListing.all_folders) &&
            !nextListing.all_folders.some((f) => f.id === currentFolderId) &&
            nextListing.files.length === 0 &&
            !pageRes.has_more &&
            nextListing.folders.length === 0
          ) {
            replaceNextWebRouteRef.current = true;
            setCurrentFolderId(null);
          }
          await restorePendingWebOverlay(nextListing.files, pageRes.has_more || !!pageRes.previous_cursor);
          return { ok: true };
        }

        const [data, trash] = await Promise.all([
          (criteria.filters
            ? vaultApi.list(criteria.folder_id, kindFilter, deferredSearch, criteria.filters)
            : vaultApi.list(criteria.folder_id, kindFilter, deferredSearch))
            .catch(async (err) => {
              if (reqSeq !== listingReqSeqRef.current) throw err;
              const status = (err as Error & { status?: number })?.status;
              if (
                !isDesktop &&
                !kindFilter &&
                !searching &&
                currentFolderId &&
                status !== 401 &&
                status !== 423
              ) {
                replaceNextWebRouteRef.current = true;
                setCurrentFolderId(null);
                return vaultApi.list(null, kindFilter, deferredSearch);
              }
              throw err;
            }),
          trashMode
            ? vaultApi.listTrash(trashFolderId).catch(async (err) => {
                if (reqSeq !== listingReqSeqRef.current) return null;
                if (trashFolderId) {
                  replaceNextWebRouteRef.current = true;
                  setTrashFolderId(null);
                  return vaultApi.listTrash(null);
                }
                throw err;
              })
            : Promise.resolve(null),
        ]);
        if (reqSeq !== listingReqSeqRef.current) return { ok: true };
        setListing(data);
        setLoadedLocation(location);
        if (initialReveal) {
          const rank = sortFiles(data.files, effectiveSortField, sortDir).findIndex((f) => f.id === locate.id);
          const number = rank < 0 ? 1 : Math.floor((rank + data.folders.length) / pageSize) + 1;
          setPosition((prev) => prev.locate === locate ? { ...prev, number, found: rank >= 0 } : prev);
          if (continuous && rank >= PAGE_SIZE) setVisibleLimit(rank + 1);
        }
        setPagedMeta(INITIAL_PAGED_META);
        if (trash) setTrashListing(trash);
        if (
          !isDesktop &&
          !trashMode &&
          !kindFilter &&
          !searching &&
          currentFolderId &&
          Array.isArray(data.all_folders) &&
          !data.all_folders.some((f) => f.id === currentFolderId) &&
          data.files.length === 0 &&
          data.folders.length === 0
        ) {
          replaceNextWebRouteRef.current = true;
          setCurrentFolderId(null);
        }
        await restorePendingWebOverlay(trashMode ? (trash?.files ?? []) : data.files, false);
        return { ok: true };
      } catch (err) {
        if (reqSeq !== listingReqSeqRef.current) return { ok: true };
        if (remoteStart != null && lastSuccess.current.scope === remoteScope && lastSuccess.current.number !== remotePage) {
          setPosition(lastSuccess.current);
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        const status = (err as Error & { status?: number })?.status;
        if (status === 401 || status === 423) {
          await onAuthExpired();
        } else if (!options?.suppressErrorToast) {
          showToast(errMsg, "err");
        }
        return { ok: false, error: errMsg };
      } finally {
        if (reqSeq === listingReqSeqRef.current) {
          setListLoading(false);
        }
      }
    },
    [
      isAuthenticated,
      isDesktop,
      currentFolderId,
      setCurrentFolderId,
      kindFilter,
      deferredSearch,
      criteria,
      searching,
      trashMode,
      trashFolderId,
      setTrashFolderId,
      requestedSort,
      locate,
      remoteStart,
      remoteScope,
      remotePage,
      location,
      remoteLimit,
      replaceNextWebRouteRef,
      pendingRestorePreviewIdRef,
      pendingRestoreDetailsIdRef,
      onRestorePreviewFile,
      onRestoreDetailsFile,
      onBumpWebRouteSyncTick,
      onAuthExpired,
      showToast,
    ]
  );

  // Long-running imports can finish after navigation. Always refresh the
  // current location, while exposing a new callback when the query changes.
  const latestFetch = useRef(fetchListing);
  latestFetch.current = fetchListing;
  const refreshListing = useCallback(
    (options?: RefreshListingOptions) => latestFetch.current(options),
    [fetchListing]
  );

  const loadNextPage = useCallback(async (before = false) => {
    if (!continuous || !isAuthenticated || trashMode) return;
    if (typeof vaultApi.listPaged !== "function") return;
    // A cursor belongs to the most recent successfully loaded first page.
    if (readyPageSeqRef.current !== listingReqSeqRef.current) return;
    const meta = pagedMetaRef.current;
    const cursor = before ? meta.previousCursor : meta.nextCursor;
    if (!meta.serverSort || !cursor || (!before && !meta.hasMore)) return;
    if (loadingMoreRef.current) return;

    const baseSeq = listingReqSeqRef.current;
    const moreSeq = ++loadMoreReqSeqRef.current;
    loadingMoreRef.current = true;
    setPagedMeta((prev) => ({ ...prev, loadingMore: true }));

    try {
      const res = await vaultApi.listPaged({
        ...criteria,
        sort_field: meta.serverSort.field,
        sort_dir: meta.serverSort.dir,
        limit: PAGE_SIZE,
        cursor,
        include_meta: false,
      });

      if (baseSeq !== listingReqSeqRef.current || moreSeq !== loadMoreReqSeqRef.current) {
        return;
      }

      if (res.revision_changed) {
        if (!res.folders || !res.all_folders || !res.stats) {
          await refreshListing();
          return;
        }
        const prevListing = listingRef.current;
        const replaced: ListingResponse = {
          folders: res.folders ?? prevListing?.folders ?? [],
          files: res.files,
          all_folders: res.all_folders ?? prevListing?.all_folders ?? [],
          tag_catalog: res.tag_catalog,
          folder_summaries: res.folder_summaries ?? prevListing?.folder_summaries,
          stats: res.stats ?? prevListing?.stats ?? EMPTY_VAULT_STATS,
        };
        setListing(replaced);
        setVisibleLimit(Math.max(PAGE_SIZE, res.files.length));
        setPagedMeta({
          totalFiles: res.total_files,
          hasMore: res.has_more,
          nextCursor: res.next_cursor ?? null,
          loadingMore: false,
          serverSort: meta.serverSort,
          revision: res.revision,
        });
        return;
      }

      const previousCount = listingRef.current?.files.length ?? 0;
      setListing((prev) => {
        if (!prev) {
          return {
            folders: res.folders ?? [],
            files: res.files,
            all_folders: res.all_folders ?? [],
            tag_catalog: res.tag_catalog,
            folder_summaries: res.folder_summaries,
            stats: res.stats ?? EMPTY_VAULT_STATS,
          };
        }
        const seen = new Set(prev.files.map((f) => f.id));
        const appended = res.files.filter((f) => !seen.has(f.id));
        if (!appended.length) return prev;
        const mergedFiles = before ? [...appended, ...prev.files] : [...prev.files, ...appended];
        return {
          ...prev,
          files: mergedFiles,
        };
      });
      setVisibleLimit((v) => Math.max(v, previousCount + res.files.length));
      setPagedMeta({
        totalFiles: res.total_files,
        hasMore: before ? meta.hasMore : res.has_more,
        previousCursor: before ? res.previous_cursor ?? null : meta.previousCursor,
        nextCursor: before ? meta.nextCursor : res.next_cursor ?? null,
        loadingMore: false,
        serverSort: meta.serverSort,
        revision: res.revision,
      });
    } catch (err) {
      if (baseSeq !== listingReqSeqRef.current || moreSeq !== loadMoreReqSeqRef.current) {
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const status = (err as Error & { status?: number })?.status;
      if (status === 401 || status === 423) {
        await onAuthExpired();
      } else {
        showToast(errMsg, "err");
      }
    } finally {
      if (moreSeq === loadMoreReqSeqRef.current) {
        loadingMoreRef.current = false;
        setPagedMeta((prev) => (prev.loadingMore ? { ...prev, loadingMore: false } : prev));
      }
    }
  }, [
    isAuthenticated,
    continuous,
    trashMode,
    refreshListing,
    criteria,
    onAuthExpired,
    showToast,
  ]);

  const breadcrumbs = useMemo(() => {
    if (!listing || !currentFolderId) return [];
    const byId = new Map(listing.all_folders.map((f) => [f.id, f]));
    const chain: FolderEntry[] = [];
    let cur: string | null = currentFolderId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const item = byId.get(cur);
      if (!item) break;
      chain.unshift(item);
      cur = item.parent_id;
    }
    return chain;
  }, [listing, currentFolderId]);

  // Apply the folder order and trigger the grid transition in the same render
  // as the sorted files. Local listings and trash need no server round trip.
  const displayedSort = !trashMode && pagedMeta.serverSort;
  const displayedField = displayedSort ? displayedSort.field : effectiveSortField;
  const displayedDir = displayedSort ? displayedSort.dir : sortDir;
  const sortedFolders = useMemo(
    () =>
      listing
        ? sortFolders(listing.folders, listing.folder_summaries, displayedField, displayedDir)
        : [],
    [listing, displayedField, displayedDir]
  );

  const sortedFiles = useMemo(() => {
    if (!listing) return [];
    if (pagedMeta.serverSort) return listing.files;
    return sortFiles(listing.files, effectiveSortField, sortDir);
  }, [listing, pagedMeta.serverSort, effectiveSortField, sortDir]);

  const sortedTrashFolders = useMemo(
    () => (trashListing ? sortTrashFolders(trashListing.folders, sortField, sortDir) : []),
    [trashListing, sortField, sortDir]
  );

  const sortedTrashFiles = useMemo(
    () => (trashListing ? sortTrashFiles(trashListing.files, sortField, sortDir) : []),
    [trashListing, sortField, sortDir]
  );

  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
  }, [pageScope]);

  // Files and folders share a page, with folders occupying the first slots.
  // The server already returns the right file slice for indexed pages.
  const totalDisplayedFiles = trashMode ? sortedTrashFiles.length : sortedFiles.length;
  const totalKnownFiles = !trashMode && pagedMeta.serverSort
    ? Math.max(pagedMeta.totalFiles, totalDisplayedFiles) : totalDisplayedFiles;
  const folderCount = trashMode ? sortedTrashFolders.length : sortedFolders.length;
  const totalItems = totalKnownFiles + folderCount;
  const pages = Math.max(1, Math.ceil(totalItems / pageSize));
  const localStart = Math.max(0, pageStart - folderCount);
  const localEnd = Math.max(0, pageStart + pageSize - folderCount);
  const visibleFolders = useMemo(
    () => continuous ? (pagedMeta.previousCursor ? [] : sortedFolders)
      : sortedFolders.slice(pageStart, pageStart + pageSize),
    [sortedFolders, continuous, pagedMeta.previousCursor, pageStart, pageSize]
  );
  const visibleTrashFolders = useMemo(
    () => continuous ? sortedTrashFolders : sortedTrashFolders.slice(pageStart, pageStart + pageSize),
    [sortedTrashFolders, continuous, pageStart, pageSize]
  );
  const visibleFiles = useMemo(
    () => continuous ? sortedFiles.slice(0, visibleLimit)
      : pagedMeta.serverSort ? sortedFiles : sortedFiles.slice(localStart, localEnd),
    [sortedFiles, continuous, visibleLimit, pagedMeta.serverSort, localStart, localEnd]
  );
  const visibleTrashFiles = useMemo(
    () => continuous ? sortedTrashFiles.slice(0, visibleLimit) : sortedTrashFiles.slice(localStart, localEnd),
    [sortedTrashFiles, continuous, visibleLimit, localStart, localEnd]
  );
  useEffect(() => {
    if (!listLoading && !continuous && page > pages) setPage(pages);
  }, [page, pages, setPage, continuous, listLoading]);
  const hasMoreLocalFiles = continuous && visibleLimit < totalDisplayedFiles;
  const pageReady = !trashMode && !listLoading && !!pagedMeta.serverSort &&
    readyPageSeqRef.current === listingReqSeqRef.current;
  const hasMoreRemoteFiles = pageReady && pagedMeta.hasMore;
  const previousCursor = pageReady ? pagedMeta.previousCursor ?? null : null;
  const previewKind = previewFile?.kind;
  const previewQuery = useMemo<PagedListingQuery | null>(() => {
    if (!previewKind || (!previousCursor && !hasMoreRemoteFiles)) return null;
    return {
      ...criteria,
      preview_kind: previewKind,
      sort_field: apiSortField,
      sort_dir: sortDir,
      cursor: pagedMeta.nextCursor,
      limit: PAGE_SIZE,
      include_meta: false,
    };
  }, [previewKind, previousCursor, hasMoreRemoteFiles, pagedMeta.nextCursor, criteria, apiSortField, sortDir]);
  const { siblings: previewSiblings, nextPagePending } = usePreviewSiblings(
    previewFile, trashMode ? sortedTrashFiles : sortedFiles, previewQuery, previousCursor, refreshListing, showToast
  );
  const hasMoreFiles = continuous && (hasMoreLocalFiles || hasMoreRemoteFiles);

  const handleLoadMore = useCallback(() => {
    if (hasMoreLocalFiles) {
      const nextLimit = visibleLimit + PAGE_SIZE;
      setVisibleLimit(nextLimit);
      if (nextLimit >= totalDisplayedFiles && hasMoreRemoteFiles) {
        void loadNextPage();
      }
      return;
    }
    if (hasMoreRemoteFiles) {
      void loadNextPage();
    }
  }, [hasMoreLocalFiles, hasMoreRemoteFiles, visibleLimit, totalDisplayedFiles, loadNextPage]);

  useEffect(() => {
    if (!workspaceVisible || !hasMoreFiles) return;
    const el = loadMoreRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          handleLoadMore();
        }
      },
      { rootMargin: "500px" }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [workspaceVisible, hasMoreFiles, handleLoadMore, viewMode, trashMode]);

  const handleThumbnailPersisted = useCallback((updated: FileEntry) => {
    setListing((prev) =>
      prev
        ? {
            ...prev,
            files: prev.files.map((f) => (f.id === updated.id ? updated : f)),
          }
        : prev
    );
  }, []);

  return {
    previewSiblings,
    nextPagePending,
    listing,
    listingRef,
    trashListing,
    trashListingRef,
    listLoading,
    pagedMeta,
    visibleLimit,
    loadMoreRef,
    effectiveSortField,
    displayedSortKey: `${displayedField}-${displayedDir}`,
    breadcrumbs,
    page,
    pages,
    setPage,
    pageScope,
    displayedPage: loadedLocation === location ? `${location}:${page}` : null,
    revealInFolder,
    revealedFileId: locate && position.found !== undefined ? (position.found ? locate.id : null) : undefined,
    totalItems,
    sortedFolders: visibleFolders,
    sortedFiles: visibleFiles,
    sortedTrashFolders: visibleTrashFolders,
    sortedTrashFiles: visibleTrashFiles,
    totalDisplayedFiles,
    visibleFiles,
    visibleTrashFiles,
    hasMoreFiles,
    totalKnownFiles,
    refreshListing,
    loadNextPage,
    handleLoadMore,
    resetListingState,
    markPendingTrashMetaRefresh,
    handleThumbnailPersisted,
  };
}
