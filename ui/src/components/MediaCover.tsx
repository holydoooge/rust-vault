import React, { useEffect, useRef, useState } from "react";
import {
  Film,
  Music,
  Image as ImageIcon,
  FileText,
  File as FileIcon,
  Play,
} from "lucide-react";
import type { FileEntry } from "../types";
import { vaultApi } from "../api";
import { detectTextFormat } from "../textFormats";
import { useI18n } from "../i18n";

// ---------------- Shared Single IntersectionObserver (avoids thousands of observers) ----------------
const observerCallbacks = new WeakMap<Element, () => void>();
let sharedObserver: IntersectionObserver | null = null;

function getSharedObserver(): IntersectionObserver {
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const cb = observerCallbacks.get(entry.target);
            if (cb) {
              observerCallbacks.delete(entry.target);
              sharedObserver?.unobserve(entry.target);
              cb();
            }
          }
        }
      },
      { rootMargin: "200px" }
    );
  }
  return sharedObserver;
}

export function observeElementOnce(el: Element, onVisible: () => void): () => void {
  const obs = getSharedObserver();
  observerCallbacks.set(el, onVisible);
  obs.observe(el);
  return () => {
    observerCallbacks.delete(el);
    obs.unobserve(el);
  };
}

// ---------------- Bounded Concurrency Queues ----------------
type QueueJob = () => Promise<void>;

function createQueue(maxConcurrent: number, lifo = false) {
  const pending: QueueJob[] = [];
  let active = 0;
  const drain = () => {
    while (active < maxConcurrent && pending.length > 0) {
      // LIFO ensures videos the user most recently scrolled to decode FIRST!
      const job = lifo ? pending.pop()! : pending.shift()!;
      active += 1;
      job().finally(() => {
        active -= 1;
        drain();
      });
    }
  };
  return (job: QueueJob) => {
    pending.push(job);
    drain();
  };
}

// Max 2 hardware video frame decoders at once (LIFO: visible cards decode first!)
const enqueueVideoCover = createQueue(2, true);
// Max 8 concurrent thumbnail URL/ticket fetches when scrolling fast through hundreds of images
export const enqueueThumbFetch = createQueue(8, false);

// ---------------- Bounded LRU Cover Cache (max 600 entries) ----------------
const MAX_COVER_CACHE = 600;
const sessionCoverMemoryCache = new Map<string, string>();
const failedVideoCoverIds = new Set<string>();

export function getCachedCover(id: string): string | null {
  const val = sessionCoverMemoryCache.get(id);
  if (!val) return null;
  // Refresh LRU recency
  sessionCoverMemoryCache.delete(id);
  sessionCoverMemoryCache.set(id, val);
  return val;
}

export function setCachedCover(id: string, url: string) {
  if (sessionCoverMemoryCache.has(id)) {
    sessionCoverMemoryCache.delete(id);
  }
  sessionCoverMemoryCache.set(id, url);
  while (sessionCoverMemoryCache.size > MAX_COVER_CACHE) {
    const oldestKey = sessionCoverMemoryCache.keys().next().value;
    if (!oldestKey) break;
    const oldestVal = sessionCoverMemoryCache.get(oldestKey);
    sessionCoverMemoryCache.delete(oldestKey);
    if (oldestVal && oldestVal.startsWith("blob:")) {
      URL.revokeObjectURL(oldestVal);
    }
  }
}

export function clearSessionCoverCache() {
  for (const url of sessionCoverMemoryCache.values()) {
    if (url.startsWith("blob:")) {
      URL.revokeObjectURL(url);
    }
  }
  sessionCoverMemoryCache.clear();
  failedVideoCoverIds.clear();
}

function isCanvasMostlyBlack(ctx: CanvasRenderingContext2D, w: number, h: number): boolean {
  try {
    const data = ctx.getImageData(0, 0, w, h).data;
    // Sample every 16th pixel for speed
    let sum = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 64) {
      sum += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      count++;
    }
    return count > 0 && sum / count < 8;
  } catch {
    return false;
  }
}

async function captureVideoFrameJpeg(
  streamUrl: string,
  signal?: AbortSignal
): Promise<Blob | null> {
  if (signal?.aborted) return null;
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    // CRITICAL: Only set crossOrigin="anonymous" for cross-origin desktop loopback URLs (`http://127.0.0.1:...`).
    // On same-origin LAN WebUI (`/api/files/.../stream`), setting crossOrigin="anonymous" strips HttpOnly cookies!
    if (/^https?:\/\//i.test(streamUrl)) {
      video.crossOrigin = "anonymous";
    }

    let settled = false;
    let triedSecondSeek = false;
    let hasAttemptedInitialSeek = false;

    const onAbort = () => cleanup(null);
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = (result: Blob | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      video.onloadedmetadata = null;
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {
        // ignore cleanup errors
      }
      resolve(result);
    };

    const timer = window.setTimeout(() => {
      // Last-chance capture if a frame is already decoded before timeout
      if (video.readyState >= 2 && video.videoWidth > 0) {
        drawFrame(true);
      } else {
        cleanup(null);
      }
    }, 15_000);

    const drawFrame = (forceAccept: boolean) => {
      if (settled || signal?.aborted) return;
      try {
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (!vw || !vh || video.readyState < 2) {
          if (forceAccept) cleanup(null);
          return;
        }
        const maxW = 480;
        const maxH = 320;
        const scale = Math.min(1, maxW / vw, maxH / vh);
        const w = Math.max(1, Math.round(vw * scale));
        const h = Math.max(1, Math.round(vh * scale));

        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          canvas.width = 0;
          canvas.height = 0;
          cleanup(null);
          return;
        }
        ctx.drawImage(video, 0, 0, w, h);

        // Avoid pure-black fade-in intro frames by seeking once deeper into the video
        const dur = Number.isFinite(video.duration) ? video.duration : 0;
        if (!forceAccept && !triedSecondSeek && dur > 2.5 && isCanvasMostlyBlack(ctx, w, h)) {
          triedSecondSeek = true;
          canvas.width = 0;
          canvas.height = 0;
          try {
            video.currentTime = Math.min(dur * 0.45, 15);
            return;
          } catch {
            // Fall through and export current frame
          }
        }

        canvas.toBlob(
          (blob) => {
            // Explicitly release Skia/GPU backing buffer right away
            canvas.width = 0;
            canvas.height = 0;
            cleanup(blob);
          },
          "image/jpeg",
          0.82
        );
      } catch {
        cleanup(null);
      }
    };

    video.onerror = () => cleanup(null);

    video.onseeked = () => {
      window.requestAnimationFrame(() => drawFrame(false));
    };

    video.onloadeddata = () => {
      if (hasAttemptedInitialSeek || signal?.aborted) return;
      hasAttemptedInitialSeek = true;
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      const targetTime = dur > 1.5 ? Math.min(1.5, dur * 0.12) : dur > 0.25 ? 0.15 : 0;
      if (targetTime > 0.05) {
        try {
          video.currentTime = targetTime;
        } catch {
          window.requestAnimationFrame(() => drawFrame(true));
        }
      } else {
        window.requestAnimationFrame(() => drawFrame(true));
      }
    };

    video.src = streamUrl;
    video.load();
  });
}

interface MediaCoverProps {
  file: Pick<FileEntry, "id" | "name" | "kind" | "mime_type" | "thumb_blob_id">;
  readOnly: boolean;
  compact?: boolean;
  thumbnails?: boolean;
  onThumbnailPersisted?: (updated: FileEntry) => void;
}

const MediaCoverInner: React.FC<MediaCoverProps> = ({
  file,
  readOnly,
  compact = false,
  thumbnails = true,
  onThumbnailPersisted,
}) => {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [coverUrl, setCoverUrl] = useState<string | null>(() => thumbnails ? getCachedCover(file.id) : null);
  const [imgFailed, setImgFailed] = useState(false);

  const isSvg = file.kind === "image" && file.name.toLowerCase().endsWith(".svg");
  const textFmt = file.kind === "text" ? detectTextFormat(file) : null;

  useEffect(() => {
    setImgFailed(false);
    setCoverUrl(thumbnails ? getCachedCover(file.id) : null);
    if (!thumbnails) setVisible(false);
  }, [file.id, file.thumb_blob_id, thumbnails]);

  // Observe visibility using single shared IntersectionObserver
  useEffect(() => {
    if (!thumbnails) return;
    const canFetchAudioThumb = file.kind === "audio" && Boolean(file.thumb_blob_id);
    if (file.kind !== "image" && file.kind !== "video" && !canFetchAudioThumb) return;
    if (visible || coverUrl) return;
    const el = containerRef.current;
    if (!el) return;
    return observeElementOnce(el, () => setVisible(true));
  }, [file.id, file.kind, file.thumb_blob_id, visible, coverUrl, thumbnails]);

  // Load encrypted thumbnail or extract video frame cover
  useEffect(() => {
    if (!thumbnails || !visible) return;
    if (coverUrl) return;

    let cancelled = false;

    if (file.kind === "audio" && file.thumb_blob_id) {
      enqueueThumbFetch(async () => {
        if (cancelled) return;
        const cached = getCachedCover(file.id);
        if (cached) {
          if (!cancelled) setCoverUrl(cached);
          return;
        }
        try {
          const url = await vaultApi.getThumbUrl(file.id);
          if (cancelled) return;
          setCachedCover(file.id, url);
          setCoverUrl(url);
        } catch {
          if (!cancelled) setImgFailed(true);
        }
      });
      return () => {
        cancelled = true;
      };
    }

    if (file.kind === "image") {
      enqueueThumbFetch(async () => {
        if (cancelled) return;
        const cached = getCachedCover(file.id);
        if (cached) {
          if (!cancelled) setCoverUrl(cached);
          return;
        }
        try {
          const url = isSvg
            ? await vaultApi.getStreamUrl(file.id)
            : await vaultApi.getThumbUrl(file.id);
          if (cancelled) return;
          setCachedCover(file.id, url);
          setCoverUrl(url);
        } catch {
          if (!cancelled) setImgFailed(true);
        }
      });
      return () => {
        cancelled = true;
      };
    }

    if (file.kind === "video") {
      if (file.thumb_blob_id) {
        enqueueThumbFetch(async () => {
          if (cancelled) return;
          const cached = getCachedCover(file.id);
          if (cached) {
            if (!cancelled) setCoverUrl(cached);
            return;
          }
          try {
            const url = await vaultApi.getThumbUrl(file.id);
            if (cancelled) return;
            setCachedCover(file.id, url);
            setCoverUrl(url);
          } catch {
            if (!cancelled) setImgFailed(true);
          }
        });
        return () => {
          cancelled = true;
        };
      }

      if (failedVideoCoverIds.has(file.id)) return;

      const ac = new AbortController();
      enqueueVideoCover(async () => {
        if (cancelled || ac.signal.aborted) return;
        const cached = getCachedCover(file.id);
        if (cached) {
          setCoverUrl(cached);
          return;
        }
        try {
          const streamUrl = await vaultApi.getStreamUrl(file.id);
          if (cancelled || ac.signal.aborted) return;
          const jpegBlob = await captureVideoFrameJpeg(streamUrl, ac.signal);
          if (!jpegBlob || ac.signal.aborted) {
            if (!ac.signal.aborted) failedVideoCoverIds.add(file.id);
            return;
          }

          const objUrl = URL.createObjectURL(jpegBlob);
          setCachedCover(file.id, objUrl);
          if (!cancelled) {
            setCoverUrl(objUrl);
          }

          // Persist encrypted cover back into vault so future Desktop & LAN loads are instant
          if (!readOnly) {
            try {
              const bytes = new Uint8Array(await jpegBlob.arrayBuffer());
              const updated = await vaultApi.saveThumbnail(file.id, bytes);
              onThumbnailPersisted?.(updated);
            } catch {
              // Non-fatal: still keep in-memory cover for this session
            }
          }
        } catch {
          if (!ac.signal.aborted) failedVideoCoverIds.add(file.id);
        }
      });

      return () => {
        cancelled = true;
        ac.abort();
      };
    }
  }, [
    visible,
    thumbnails,
    coverUrl,
    file.id,
    file.kind,
    file.thumb_blob_id,
    isSvg,
    readOnly,
    onThumbnailPersisted,
  ]);

  const handleImgError = async () => {
    if (file.kind === "image" && !isSvg && coverUrl && coverUrl.includes("/thumb")) {
      try {
        const directUrl = await vaultApi.getStreamUrl(file.id);
        setCachedCover(file.id, directUrl);
        setCoverUrl(directUrl);
        return;
      } catch {
        // fall through
      }
    }
    setImgFailed(true);
  };

  if (compact) {
    if (
      (file.kind === "image" || file.kind === "video" || file.kind === "audio") &&
      thumbnails && coverUrl &&
      !imgFailed
    ) {
      return (
        <div
          ref={containerRef}
          data-media-cover=""
          data-compact=""
          className="relative w-10 h-7 rounded-md overflow-hidden bg-zinc-950 border border-zinc-800 shrink-0"
        >
          <img
            src={coverUrl}
            alt={file.name}
            loading="lazy"
            decoding="async"
            onError={handleImgError}
            draggable={false}
            className="w-full h-full object-cover"
          />
          {file.kind === "video" && (
            <div className="absolute inset-0 bg-black/25 flex items-center justify-center">
              <Play className="w-2.5 h-2.5 text-white fill-white" />
            </div>
          )}
          {file.kind === "audio" && (
            <div className="absolute inset-0 bg-black/25 flex items-center justify-center">
              <Music className="w-2.5 h-2.5 text-emerald-300" />
            </div>
          )}
        </div>
      );
    }

    return (
      <div
        ref={containerRef}
        data-media-cover=""
        className="w-10 h-7 rounded-md bg-zinc-950 border border-zinc-800 flex items-center justify-center shrink-0"
      >
        {file.kind === "video" && <Film className="w-4 h-4 text-violet-400" />}
        {file.kind === "audio" && <Music className="w-4 h-4 text-amber-400" />}
        {file.kind === "image" && <ImageIcon className="w-4 h-4 text-sky-400" />}
        {file.kind === "text" && (
          <span className="text-[9px] font-bold font-mono text-emerald-400">
            {textFmt?.shortBadge ?? "TXT"}
          </span>
        )}
        {file.kind === "pdf" && <FileText className="w-4 h-4 text-rose-400" />}
        {file.kind === "other" && <FileIcon className="w-4 h-4 text-zinc-400" />}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-media-cover=""
      className="relative w-full aspect-[16/10] rounded-xl overflow-hidden bg-zinc-950 border border-zinc-800/80"
    >
      {(file.kind === "image" || file.kind === "video" || file.kind === "audio") &&
      thumbnails && coverUrl &&
      !imgFailed ? (
        <>
          <img
            src={coverUrl}
            alt={file.name}
            loading="lazy"
            decoding="async"
            onError={handleImgError}
            draggable={false}
            className="absolute inset-0 w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
          />
          {file.kind === "video" && (
            <div className="absolute inset-0 bg-gradient-to-t from-black/45 via-transparent to-transparent flex items-center justify-center">
              <div className="w-10 h-10 rounded-full bg-black/55 backdrop-blur-sm border border-white/20 flex items-center justify-center text-white shadow-lg group-hover:scale-110 transition-transform">
                <Play className="w-4 h-4 fill-white ml-0.5" />
              </div>
            </div>
          )}
          {file.kind === "audio" && (
            <div className="absolute bottom-1.5 right-1.5 w-6 h-6 rounded-full bg-black/60 backdrop-blur-sm border border-white/15 flex items-center justify-center text-emerald-300 shadow">
              <Music className="w-3 h-3" />
            </div>
          )}
        </>
      ) : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 select-none">
          {file.kind === "video" && (
            <>
              <div className="w-11 h-11 rounded-xl bg-violet-500/10 border border-violet-500/20 flex items-center justify-center text-violet-400">
                <Film className="w-5 h-5" />
              </div>
              <span className="text-[10px] text-zinc-600">{t("kind.video")}</span>
            </>
          )}
          {file.kind === "audio" && (
            <>
              <div className="w-11 h-11 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
                <Music className="w-5 h-5" />
              </div>
              <span className="text-[10px] text-zinc-600">{t("kind.audio")}</span>
            </>
          )}
          {file.kind === "image" && (
            <>
              <div className="w-11 h-11 rounded-xl bg-sky-500/10 border border-sky-500/20 flex items-center justify-center text-sky-400">
                <ImageIcon className="w-5 h-5" />
              </div>
              <span className="text-[10px] text-zinc-600">{t("kind.image")}</span>
            </>
          )}
          {file.kind === "text" && (
            <>
              <div className="w-11 h-11 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400 font-mono text-xs font-bold">
                {textFmt?.shortBadge ?? <FileText className="w-5 h-5" />}
              </div>
              <span className="text-[10px] font-medium text-emerald-400/80">
                {textFmt?.label ?? t("kind.text")}
              </span>
            </>
          )}
          {file.kind === "pdf" && (
            <>
              <div className="w-11 h-11 rounded-xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center text-rose-400">
                <FileText className="w-5 h-5" />
              </div>
              <span className="text-[10px] text-zinc-600">PDF</span>
            </>
          )}
          {file.kind === "other" && (
            <>
              <div className="w-11 h-11 rounded-xl bg-zinc-800/80 border border-zinc-700/60 flex items-center justify-center text-zinc-400">
                <FileIcon className="w-5 h-5" />
              </div>
              <span className="text-[10px] text-zinc-600">{t("common.file")}</span>
            </>
          )}
        </div>
      )}
    </div>
  );
};

export const MediaCover = React.memo(
  MediaCoverInner,
  (prev, next) =>
    prev.file.id === next.file.id &&
    prev.file.thumb_blob_id === next.file.thumb_blob_id &&
    prev.file.name === next.file.name &&
    prev.file.kind === next.file.kind &&
    prev.readOnly === next.readOnly &&
    prev.thumbnails === next.thumbnails &&
    prev.compact === next.compact
);
