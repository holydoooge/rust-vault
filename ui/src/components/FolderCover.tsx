import React, { useEffect, useMemo, useRef, useState } from "react";
import { Folder, FolderOpen, Play } from "lucide-react";
import type { FolderPreviewItem, FolderSummary } from "../types";
import { vaultApi } from "../api";
import {
  enqueueThumbFetch,
  getCachedCover,
  observeElementOnce,
  setCachedCover,
} from "./MediaCover";

interface FolderCoverProps {
  summary?: FolderSummary | null;
  trashed?: boolean;
  thumbnails?: boolean;
}

interface LoadedTile {
  id: string;
  name: string;
  kind: FolderPreviewItem["kind"];
  url: string;
}

const FolderCoverInner: React.FC<FolderCoverProps> = ({ summary, trashed = false, thumbnails = true }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileCount = summary?.file_count ?? 0;
  const subfolderCount = summary?.subfolder_count ?? 0;
  const previewFiles = thumbnails ? summary?.preview_files ?? [] : [];
  const isEmpty = fileCount === 0 && subfolderCount === 0;

  const previewKey = useMemo(
    () => previewFiles.map((p) => `${p.id}:${p.thumb_blob_id ?? ""}`).join("|"),
    [previewFiles]
  );

  const [visible, setVisible] = useState(false);
  const [tiles, setTiles] = useState<LoadedTile[]>(() => {
    const initial: LoadedTile[] = [];
    for (const item of previewFiles) {
      const cached = getCachedCover(item.id);
      if (cached) {
        initial.push({ id: item.id, name: item.name, kind: item.kind, url: cached });
      }
    }
    return initial;
  });
  const [failedIds, setFailedIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setFailedIds(new Set());
    const initial: LoadedTile[] = [];
    for (const item of previewFiles) {
      const cached = getCachedCover(item.id);
      if (cached) {
        initial.push({ id: item.id, name: item.name, kind: item.kind, url: cached });
      }
    }
    setTiles(initial);
  }, [previewKey]);

  useEffect(() => {
    if (previewFiles.length === 0 || visible) return;
    const el = containerRef.current;
    if (!el) return;
    return observeElementOnce(el, () => setVisible(true));
  }, [previewKey, previewFiles.length, visible]);

  useEffect(() => {
    if (!visible || previewFiles.length === 0) return;
    let cancelled = false;

    for (const item of previewFiles) {
      if (getCachedCover(item.id)) continue;
      enqueueThumbFetch(async () => {
        if (cancelled) return;
        const cached = getCachedCover(item.id);
        if (cached) {
          if (!cancelled) {
            setTiles((prev) =>
              prev.some((t) => t.id === item.id)
                ? prev
                : [...prev, { id: item.id, name: item.name, kind: item.kind, url: cached }]
            );
          }
          return;
        }
        try {
          const isSvg = item.kind === "image" && item.name.toLowerCase().endsWith(".svg");
          const url = isSvg
            ? await vaultApi.getStreamUrl(item.id)
            : await vaultApi.getThumbUrl(item.id);
          if (!cancelled) {
            setCachedCover(item.id, url);
            setTiles((prev) =>
              prev.some((t) => t.id === item.id)
                ? prev
                : [...prev, { id: item.id, name: item.name, kind: item.kind, url }]
            );
          }
        } catch {
          // Ignore individual cover failure; fall back to remaining covers or filled-folder visual
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [visible, previewKey]);

  const activeTiles = useMemo(() => {
    const ordered: LoadedTile[] = [];
    const byId = new Map(tiles.map((t) => [t.id, t]));
    for (const item of previewFiles) {
      if (failedIds.has(item.id)) continue;
      const hit = byId.get(item.id);
      if (hit) ordered.push(hit);
      if (ordered.length >= 4) break;
    }
    return ordered;
  }, [previewFiles, tiles, failedIds]);

  // State 1: Empty folder -> quiet dashed frame with muted outline icon (count pill rendered once on card footer)
  if (isEmpty) {
    return (
      <div
        ref={containerRef}
        data-folder-cover=""
        data-folder-state="empty"
        className="relative w-full aspect-[16/10] rounded-xl overflow-hidden bg-zinc-950/60 border border-dashed border-zinc-800/90"
      >
        <div className="absolute inset-0 flex items-center justify-center select-none">
          <div className="w-11 h-11 rounded-xl bg-zinc-900/90 border border-zinc-800 flex items-center justify-center text-zinc-500">
            <Folder className="w-5 h-5" />
          </div>
        </div>
      </div>
    );
  }

  // State 2: Non-empty folder with media thumbnail collage (1 / 2 / 3 / 4 tiles)
  if (activeTiles.length > 0) {
    const gridClass =
      activeTiles.length === 1
        ? "grid-cols-1 grid-rows-1"
        : activeTiles.length === 2
          ? "grid-cols-2 grid-rows-1"
          : "grid-cols-2 grid-rows-2";

    return (
      <div
        ref={containerRef}
        data-folder-cover=""
        data-folder-state="collage"
        className="relative w-full aspect-[16/10] rounded-xl overflow-hidden bg-zinc-950 border border-amber-500/35"
      >
        <div className={`absolute inset-0 grid ${gridClass} gap-0.5 bg-zinc-900/90`}>
          {activeTiles.map((tile, idx) => (
            <div
              key={tile.id}
              className={`relative overflow-hidden min-w-0 min-h-0 bg-zinc-950 ${
                activeTiles.length === 3 && idx === 0 ? "row-span-2" : ""
              }`}
            >
              <img
                src={tile.url}
                alt={tile.name}
                loading="lazy"
                decoding="async"
                draggable={false}
                onError={() =>
                  setFailedIds((prev) => {
                    const next = new Set(prev);
                    next.add(tile.id);
                    return next;
                  })
                }
                className="absolute inset-0 w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
              />
              {tile.kind === "video" && (
                <div className="absolute bottom-1 right-1 w-4 h-4 rounded-full bg-black/65 flex items-center justify-center text-white">
                  <Play className="w-2.5 h-2.5 fill-white ml-0.5" />
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Compact bottom-left folder icon badge (count pill lives once on outer card footer) */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-black/55 via-black/20 to-transparent" />
        <div className="pointer-events-none absolute left-1.5 bottom-1.5 w-6 h-6 rounded-lg bg-zinc-950/85 backdrop-blur-sm border border-amber-400/35 text-amber-300 flex items-center justify-center shadow">
          <Folder className="w-3.5 h-3.5 fill-amber-400/30 shrink-0" />
        </div>
      </div>
    );
  }

  // State 3: Non-empty folder without cached media covers (text / audio / PDF / subfolders / trash)
  return (
    <div
      ref={containerRef}
      data-folder-cover=""
      data-folder-state="filled"
      className={`relative w-full aspect-[16/10] rounded-xl overflow-hidden border ${
        trashed
          ? "bg-gradient-to-br from-amber-500/10 via-zinc-950 to-zinc-950 border-amber-500/25"
          : "bg-gradient-to-br from-amber-500/14 via-amber-500/5 to-zinc-950 border-amber-500/35"
      }`}
    >
      <div className="absolute inset-0 flex items-center justify-center select-none">
        {/* Layered folder + peeking file-sheet silhouette */}
        <div className="relative">
          <div className="absolute -top-1.5 left-1.5 right-1.5 h-3 rounded-t-md bg-amber-300/20 border border-amber-400/30" />
          <div className="relative w-12 h-11 rounded-xl bg-amber-500/20 border border-amber-400/40 flex items-center justify-center text-amber-400 shadow-sm group-hover:scale-105 transition-transform">
            <FolderOpen className="w-5 h-5 fill-amber-400/25" />
          </div>
        </div>
      </div>
    </div>
  );
};

export const FolderCover = React.memo(FolderCoverInner);
