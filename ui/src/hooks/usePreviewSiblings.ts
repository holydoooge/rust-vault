import { useEffect, useMemo, useRef, useState } from "react";
import type { FileEntry, PagedListingQuery } from "../types";
import { vaultApi } from "../api";
import { imageLookahead } from "../imagePreload";

interface Continuation {
  query: PagedListingQuery;
  files: FileEntry[];
  cursor: string | null;
}

function useContinuation(
  query: PagedListingQuery | null,
  initial: string | null,
  before: boolean,
  loaded: FileEntry[],
  refresh: () => Promise<unknown>,
  showToast: (text: string, tone: "err") => void
) {
  // Persisting thumbnails replaces the grid's array while a neighbour page
  // is in flight. The cursor identifies the request. Consult the latest grid
  // only when merging the response, so those updates cannot restart the fetch.
  const grid = useRef(loaded);
  grid.current = loaded;
  const [page, setPage] = useState<Continuation | null>(null);
  const active = query && page?.query === query ? page : null;
  const [needed, setNeeded] = useState(false);
  const cursor = active ? active.cursor : initial;
  // A page filled by folders has no file cursor. A restored preview still
  // needs the first file-only page, independent of the numbered grid.
  const fromStart = !before && !active && !loaded.length;
  const pending = !!(needed && query && (cursor || fromStart));

  useEffect(() => {
    if (!query) setPage(null);
  }, [query]);

  useEffect(() => {
    if (!pending || !query) return;
    let cancelled = false;
    void vaultApi.listPaged({ ...query, cursor }).then(async result => {
      if (cancelled) return;
      if (result.revision_changed) {
        await refresh();
        return;
      }
      const existing = active?.files ?? [];
      const seen = new Set([...grid.current, ...existing].map((item) => item.id));
      const added = result.files.filter((item) => item.kind === query.preview_kind && !seen.has(item.id));
      const next = before ? result.previous_cursor : result.next_cursor;
      setPage({
        query,
        files: before ? added.concat(existing) : existing.concat(added),
        cursor: added.length && next && next !== cursor ? next : null,
      });
      setNeeded(false);
    }).catch(err => {
      if (!cancelled) {
        setNeeded(false);
        showToast(err instanceof Error ? err.message : String(err), "err");
      }
    });
    return () => { cancelled = true; };
  }, [active, before, cursor, pending, query, refresh, showToast]);

  return [active?.files, setNeeded, pending] as const;
}

// A preview can start on any numbered page. Each direction has its own cursor,
// and fetching neighbours must never replace the grid or change its selection.
export function usePreviewSiblings(
  file: FileEntry | null,
  loaded: FileEntry[],
  query: PagedListingQuery | null,
  previousCursor: string | null,
  refresh: () => Promise<unknown>,
  showToast: (text: string, tone: "err") => void
) {
  const [head, needHead] = useContinuation(query, previousCursor, true, loaded, refresh, showToast);
  const [tail, needTail, nextPagePending] = useContinuation(query, query?.cursor ?? null, false, loaded, refresh, showToast);
  const siblings = useMemo(() => {
    if (!file) return [];
    const matching = loaded.filter(item => item.kind === file.kind);
    return [...(head ?? []), ...matching, ...(tail ?? [])];
  }, [file, loaded, head, tail]);

  useEffect(() => {
    const index = file ? siblings.findIndex(item => item.id === file.id) : -1;
    const lookahead = file?.kind === "image" ? imageLookahead : 2;
    needHead(!!query && !!previousCursor && index < lookahead);
    // A Web deep link may point beyond the loaded page.
    needTail(!!query && (index < 0 || index >= siblings.length - lookahead));
  }, [file, query, siblings, previousCursor, needHead, needTail]);

  return { siblings, nextPagePending };
}
