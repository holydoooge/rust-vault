import { useEffect, useMemo, useState } from "react";
import type { FileEntry, PagedListingQuery } from "../types";
import { vaultApi } from "../api";

interface PreviewTail {
  query: PagedListingQuery;
  files: FileEntry[];
  next: string | null;
}

// Keep the preview continuation independent of the grid and its selection.
export function usePreviewSiblings(
  file: FileEntry | null,
  loaded: FileEntry[],
  query: PagedListingQuery | null,
  refresh: () => Promise<unknown>,
  showToast: (text: string, tone: "err") => void
) {
  const [tail, setTail] = useState<PreviewTail | null>(null);
  const active = query && tail?.query === query ? tail : null;
  const siblings = useMemo(() => {
    if (!file) return [];
    const matching = loaded.filter(item => item.kind === file.kind);
    return active ? matching.concat(active.files) : matching;
  }, [file, loaded, active]);

  useEffect(() => {
    if (!query) setTail(null);
  }, [query]);

  useEffect(() => {
    if (!file || !query) return;
    const cursor = active ? active.next : query.cursor;
    if (!cursor) return;
    const index = siblings.findIndex(item => item.id === file.id);
    // Start before reaching the boundary. Deep links can also open a later page.
    if (index >= 0 && index < siblings.length - 2) return;
    let cancelled = false;
    void vaultApi.listPaged({ ...query, cursor }).then(async page => {
      if (cancelled) return;
      if (page.revision_changed) {
        await refresh();
        return;
      }
      const seen = new Set(siblings.map(item => item.id));
      const added = page.files.filter(item => item.kind === file.kind && !seen.has(item.id));
      setTail({
        query,
        files: (active?.files ?? []).concat(added),
        next: page.has_more && page.next_cursor !== cursor ? page.next_cursor ?? null : null,
      });
    }).catch(err => {
      if (!cancelled) showToast(err instanceof Error ? err.message : String(err), "err");
    });
    return () => { cancelled = true; };
  }, [active, file, query, refresh, showToast, siblings]);

  return siblings;
}
