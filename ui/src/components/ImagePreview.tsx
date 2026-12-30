import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { vaultApi } from "../api";
import { useI18n } from "../i18n";
import { frameKey, imageBytes, type ImageCost, type Neighbours } from "../imagePreload";
import { imageFadeMs, useImageFrames, type Frame } from "../hooks/useImageFrames";
import type { FileEntry } from "../types";

interface ImagePreviewProps {
  file: FileEntry;
  neighbours: Neighbours;
  zoom: number;
  rotation: number;
  onStep: (step: -1 | 1) => void;
  onDoubleClick: () => void;
}

interface ImageView {
  zoom: number;
  rotation: number;
  pan: { x: number; y: number };
  dragging: boolean;
}

const origin = { x: 0, y: 0 };
const defaultView = { zoom: 1, rotation: 0, pan: origin, dragging: false };

const ImageFrame = memo(function ImageFrame({ file, phase, limit, animateView, view, onResolved }: Frame & {
  view: ImageView;
  onResolved: (file: FileEntry, background: boolean, cost: ImageCost | null) => void;
}) {
  const { t } = useI18n();
  const imageRef = useRef<HTMLImageElement>(null);
  const [status, setStatus] = useState<"loading" | "error" | (ImageCost & { ratio: number })>("loading");
  const [attempt, setAttempt] = useState(0);
  const selected = phase === "pending" || phase === "shown";
  useLayoutEffect(() => {
    imageRef.current?.setAttribute("fetchpriority", phase === "preload" ? "low" : "high");
  }, [phase]);

  // Keep the outgoing photo at its last zoom and position while the next one loads.
  const lastView = useRef(view);
  useLayoutEffect(() => {
    if (selected) lastView.current = view;
  }, [selected, view]);

  useEffect(() => {
    const image = imageRef.current!;
    let active = true;
    const fail = () => {
      if (active) setStatus("error");
    };
    image.onload = () => {
      if (active) setStatus({
        bytes: imageBytes(file.size, image.naturalWidth, image.naturalHeight),
        ratio: image.naturalHeight ? image.naturalWidth / image.naturalHeight : 0,
        decoded: false,
      });
    };
    image.onerror = fail;
    void vaultApi.getStreamUrl(file.id).then((url) => {
      if (active) image.src = url;
    }, fail);
    return () => {
      active = false;
      image.onload = image.onerror = null;
      image.removeAttribute("src");
    };
  }, [file.id, file.size, attempt]);

  // A larger-than-expected original can borrow spare space from its neighbours.
  // Keep the same no-store stream while the planner revises the reservation.
  const needsSpace = limit !== undefined && typeof status === "object" && status.bytes > limit;
  useLayoutEffect(() => {
    if (typeof status !== "object" || status.decoded || needsSpace) return;
    const image = imageRef.current!;
    let active = true;
    void (async () => {
      try {
        await image.decode?.();
        if (active) setStatus({ ...status, decoded: true });
      } catch {
        if (active) setStatus("error");
      }
    })();
    return () => { active = false; };
  }, [status, needsSpace]);

  // Charge the measured size throughout a background decode. Only a completed
  // decode can replace the foreground photo.
  const loading = status === "loading" || (typeof status === "object" && !status.decoded);
  useLayoutEffect(() => {
    if (status === "loading" || (phase !== "pending" && phase !== "preload")) return;
    if (phase === "pending" && loading) return;
    onResolved(file, phase === "preload", status === "error" ? null : status);
  }, [file, phase, status, loading, onResolved]);

  const { zoom, rotation, pan, dragging } = selected ? view : phase === "preload" ? defaultView : lastView.current;
  // Chromium can leave a thin strip of a scaled, rounded image at each old
  // edge. Keep the pannable image composited across drags, but not preloads.
  const translation = zoom > 1
    ? `translate3d(${pan.x}px, ${pan.y}px, 0)`
    : "translate(0px, 0px)";
  const swapAxes = rotation % 180 !== 0;
  // Size the element to the actual photo. Rounding a letterboxed object-contain
  // box would only round the empty space around a portrait or panoramic image.
  const ratio = typeof status === "object" ? status.ratio : 0;
  return (
    <>
      <div
        data-image-phase={phase}
        aria-hidden={!selected}
        className="rv-image-frame absolute inset-0 flex items-center justify-center pointer-events-none"
        style={{ animationDuration: `${imageFadeMs}ms`, visibility: phase === "pending" || phase === "preload" ? "hidden" : "visible" }}
      >
        <img
          ref={imageRef}
          alt={selected ? file.name : ""}
          draggable={false}
          decoding="async"
          style={{
            width: swapAxes ? "100cqh" : "100%",
            height: swapAxes ? "100cqw" : "100%",
            maxWidth: ratio ? `calc(${swapAxes ? "100cqw" : "100cqh"} * ${ratio})` : undefined,
            maxHeight: ratio ? `calc(${swapAxes ? "100cqh" : "100cqw"} / ${ratio})` : undefined,
            transform: `${translation} scale(${zoom}) rotate(${rotation}deg)`,
          }}
          className={`max-w-none shrink-0 rounded-xl object-contain select-none ${
            dragging || !animateView ? "" : "motion-safe:transition-transform motion-safe:duration-[120ms] ease-out"
          }`}
        />
      </div>
      {selected && loading && (
        <div role="status" className="rv-image-loading pointer-events-none flex items-center gap-2 rounded-full bg-zinc-950/75 px-3 py-2 text-xs text-zinc-100">
          <Loader2 className="w-4 h-4 motion-safe:animate-spin text-emerald-400" />
          {t("preview.decrypting")}
        </div>
      )}
      {selected && status === "error" && (
        <div role="alert" className="flex flex-col items-center gap-3 text-sm text-zinc-500 dark:text-zinc-400">
          <AlertCircle className="w-7 h-7 text-amber-500" />
          {t("preview.loadFailed")}
          <button
            type="button"
            className="px-3 py-1.5 rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/20"
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              setStatus("loading");
              setAttempt((n) => n + 1);
            }}
          >
            {t("common.retry")}
          </button>
        </div>
      )}
    </>
  );
});

type Point = { clientX: number; clientY: number };
type Gesture = Point & { pan: ImageView["pan"]; mode: "press" | "swipe" | "pan"; started: number };

export function ImagePreview({ file, zoom, rotation, onStep, onDoubleClick, neighbours }: ImagePreviewProps) {
  const { t } = useI18n();
  const hasPrev = neighbours.before.length > 0;
  const hasNext = neighbours.after.length > 0;
  const { frames, resolveFrame } = useImageFrames(file, neighbours);
  const [controls, setControls] = useState(true);
  const [pan, setPan] = useState(origin);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef<Gesture | null>(null);
  const moved = useRef(false);
  const clickTimer = useRef<ReturnType<typeof setTimeout>>();
  const lastTap = useRef<Point>();
  const key = frameKey(file);

  function cancelToggle() {
    clearTimeout(clickTimer.current);
    lastTap.current = undefined;
  }

  function queueToggle(tap?: Point) {
    const previousTap = lastTap.current;
    cancelToggle();
    if (tap && previousTap && Math.hypot(tap.clientX - previousTap.clientX, tap.clientY - previousTap.clientY) < 32) {
      onDoubleClick();
      return;
    }
    lastTap.current = tap;
    // Wait for a possible second click or tap so zoom leaves the controls alone.
    clickTimer.current = setTimeout(() => {
      lastTap.current = undefined;
      setControls((visible) => !visible);
    }, 240);
  }

  useLayoutEffect(() => {
    setPan(origin);
    setDragging(false);
    gesture.current = null;
    return cancelToggle;
  }, [key]);

  useLayoutEffect(() => {
    if (zoom <= 1) setPan(origin);
  }, [zoom]);

  function start(point: Point, touch: boolean) {
    moved.current = false;
    gesture.current = {
      clientX: point.clientX,
      clientY: point.clientY,
      started: performance.now(),
      pan,
      mode: zoom > 1 ? "pan" : touch ? "swipe" : "press",
    };
    if (zoom > 1) setDragging(true);
  }

  function move(point: Point) {
    const g = gesture.current;
    if (!g) return;
    const dx = point.clientX - g.clientX;
    const dy = point.clientY - g.clientY;
    if (Math.hypot(dx, dy) > 5) moved.current = true;
    if (g.mode === "pan" && moved.current) setPan({ x: g.pan.x + dx, y: g.pan.y + dy });
  }

  function end() {
    gesture.current = null;
    setDragging(false);
  }

  function endTouch(event: React.TouchEvent<HTMLDivElement>) {
    const g = gesture.current;
    end();
    if (!g || event.changedTouches.length !== 1) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - g.clientX;
    const dy = touch.clientY - g.clientY;
    if (g.mode === "swipe" && Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      if (event.cancelable) event.preventDefault();
      cancelToggle();
      moved.current = true;
      if (dx < 0 ? hasNext : hasPrev) onStep(dx < 0 ? 1 : -1);
      return;
    }
    // A browser may suppress the synthetic click right after a fast swipe.
    // Handle taps once here, leaving native button clicks and pinch gestures alone.
    if (moved.current || Math.hypot(dx, dy) > 5 || performance.now() - g.started > 500) return;
    if (!event.cancelable || (event.target instanceof Element && event.target.closest("button"))) return;
    event.preventDefault();
    queueToggle({ clientX: touch.clientX, clientY: touch.clientY });
  }

  return (
    <div
      className={`rv-image-preview relative w-full h-full flex flex-col items-center overflow-hidden select-none touch-pinch-zoom ${
        zoom > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-default"
      }`}
      onMouseDown={(event) => { if (event.button === 0) start(event, false); }}
      onMouseMove={move}
      onMouseUp={end}
      onMouseLeave={end}
      onTouchStart={(event) => event.touches.length === 1 ? start(event.touches[0], true) : end()}
      onTouchMove={(event) => { if (event.touches.length === 1) move(event.touches[0]); }}
      onTouchEnd={endTouch}
      onTouchCancel={end}
      onClick={(event) => {
        if (!moved.current && event.detail < 2) queueToggle();
        else cancelToggle();
      }}
      onDoubleClick={() => {
        cancelToggle();
        if (!moved.current) onDoubleClick();
      }}
    >
      <div className="relative w-full flex-1 min-h-0 flex items-center justify-center [container-type:size]">
        {frames.map((frame) => (
          <ImageFrame
            key={frameKey(frame.file)}
            {...frame}
            view={frame.phase === "preload" ? defaultView : { zoom, rotation, pan, dragging }}
            onResolved={resolveFrame}
          />
        ))}
        {controls && (hasPrev || hasNext) && ([-1, 1] as const).map((step) => {
          const prev = step === -1;
          const Icon = prev ? ChevronLeft : ChevronRight;
          return (
            <button
              key={step}
              type="button"
              disabled={prev ? !hasPrev : !hasNext}
              title={t(prev ? "preview.imagePrevZone" : "preview.imageNextZone")}
              onMouseDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                cancelToggle();
                onStep(step);
              }}
              className={`rv-image-step group absolute top-0 bottom-0 w-[16%] sm:w-[18%] min-w-[48px] sm:min-w-[96px] max-w-[220px] z-20 flex items-center bg-transparent cursor-pointer disabled:pointer-events-none ${
                prev ? "left-0 justify-start pl-2 sm:pl-5" : "right-0 justify-end pr-2 sm:pr-5"
              }`}
            >
              <span className="w-10 h-10 sm:w-14 sm:h-14 rounded-full bg-zinc-900/65 group-hover:bg-zinc-800/95 group-disabled:opacity-15 backdrop-blur-md border border-zinc-700/60 group-hover:border-emerald-500/40 text-zinc-200 group-hover:text-zinc-100 flex items-center justify-center group-hover:scale-105 transition-all duration-150">
                <Icon className="w-5 h-5 sm:w-7 sm:h-7" />
              </span>
            </button>
          );
        })}
      </div>
      {/* Keep the hint's layout space even when it wraps, so toggling never resizes the photo. */}
      <div
        className="rv-image-hint relative z-30 shrink-0 mt-2 max-w-full px-3 sm:px-3.5 py-1.5 rounded-full bg-zinc-950/75 backdrop-blur-md border border-zinc-800/90 text-[11px] text-zinc-300 flex items-center gap-2 text-center pointer-events-none"
        style={{ visibility: controls ? "visible" : "hidden" }}
      >
        <span className="font-mono text-emerald-300">{Math.round(zoom * 100)}%</span>
        <span className="text-zinc-500">·</span>
        <span className="rv-image-hint-touch">{t("preview.imageHintMobile")}</span>
        <span className="rv-image-hint-short">{t("preview.imageHintCompact")}</span>
        <span className="rv-image-hint-long">{t("preview.imageHintDesktop")}</span>
      </div>
    </div>
  );
}
