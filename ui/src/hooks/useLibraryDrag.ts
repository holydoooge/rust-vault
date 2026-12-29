import { useLayoutEffect, useRef, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createMarquee, type MarqueeOptions } from "./marquee";
import { createMoveDrag, type MoveOptions } from "./moveDrag";

export function libraryScroller(workspace: HTMLDivElement | null) {
  return workspace?.querySelector<HTMLElement>("[data-list-scroller]") ?? workspace;
}

interface Options extends MarqueeOptions {
  enabled: boolean;
  isSelecting: boolean;
  scope: string;
  move?: MoveOptions;
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
const DRAG_THRESHOLD = 5;

function scrollSpeed(y: number, top: number, bottom: number) {
  const edge = Math.min(48, (bottom - top) / 4);
  if (edge <= 0) return 0;
  const fraction = clamp((y - bottom + edge) / edge, 0, 1) - clamp((top + edge - y) / edge, 0, 1);
  return 950 * fraction * Math.abs(fraction);
}

interface Gesture {
  update: (x: number, y: number, final?: boolean) => void;
  commit: (x: number, y: number) => void;
  dispose: () => void;
}

// Marquee and move are mutually exclusive. Decide at mouse-down, but keep
// normal row clicks until the pointer has actually crossed the threshold.
function trackDrag(
  workspace: HTMLDivElement, scroller: HTMLElement, down: PointerEvent,
  moving: boolean, begin: (schedule: () => void) => Gesture,
  onBlankClick: () => void, onEnd: (moved: boolean) => void
) {
  const { pointerId, clientX, clientY } = down;
  const listeners = new AbortController();
  const { signal } = listeners;
  let gesture: Gesture | undefined;
  let x = clientX, y = clientY;
  let frame = 0, lastTime = 0;

  function schedule() {
    if (!gesture || frame) return;
    frame = requestAnimationFrame(time => {
      frame = 0;
      if (!gesture) return;
      const hit = moving ? document.elementFromPoint(x, y) : null;
      const pane = !moving || (hit && scroller.contains(hit))
        ? scroller : hit?.closest<HTMLElement>(".rv-sidebar-nav");
      if (pane) {
        const rect = pane.getBoundingClientRect();
        const top = pane.querySelector("thead")?.getBoundingClientRect().bottom ?? rect.top;
        const speed = scrollSpeed(y, top, rect.top + pane.clientTop + pane.clientHeight);
        if (speed) {
          const previous = pane.scrollTop;
          const dt = lastTime ? Math.min(time - lastTime, 40) : 16;
          pane.scrollTop += speed * dt / 1000;
          if (previous !== pane.scrollTop) schedule();
        }
      }
      lastTime = time;
      gesture.update(x, y);
    });
  }

  function cancel() {
    listeners.abort();
    cancelAnimationFrame(frame);
    gesture?.dispose();
    onEnd(!!gesture);
    if (gesture && workspace.hasPointerCapture(pointerId)) workspace.releasePointerCapture(pointerId);
  }

  function move(event: PointerEvent) {
    if (event.pointerId !== pointerId) return;
    if (!(event.buttons & 1)) return cancel();
    x = event.clientX;
    y = event.clientY;
    if (!gesture) {
      if (Math.hypot(x - clientX, y - clientY) < DRAG_THRESHOLD) return;
      workspace.setPointerCapture(pointerId);
      gesture = begin(schedule);
    }
    schedule();
  }

  function finish(event: PointerEvent) {
    if (event.pointerId !== pointerId) return;
    if (!gesture) {
      cancel();
      onBlankClick();
      return;
    }
    try {
      gesture.update(event.clientX, event.clientY, true);
      gesture.commit(event.clientX, event.clientY);
    } finally {
      cancel();
    }
  }

  window.addEventListener("pointermove", move, { signal });
  window.addEventListener("pointerup", finish, { signal });
  const interrupt = (event: PointerEvent) => { if (event.pointerId === pointerId) cancel(); };
  window.addEventListener("pointercancel", interrupt, { signal });
  workspace.addEventListener("lostpointercapture", interrupt, { signal });
  document.addEventListener("scroll", schedule, { signal, capture: true });
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener("resize", cancel, { signal });
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a")) {
      if (gesture && moving && event.key === "Escape") {
        // Escape cancels the move and keeps the original selection.
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      cancel();
    }
  }, { signal, capture: true });
  return cancel;
}

export function useLibraryDrag(options: Options) {
  const badgeRef = useRef<HTMLDivElement>(null);
  const marqueeRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const dragged = useRef(false);

  useLayoutEffect(() => () => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, [options.scope, options.enabled]);

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    dragged.current = false;
    if (!options.enabled || !e.isPrimary || e.pointerType !== "mouse" || e.button !== 0 ||
        !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    const target = e.target;
    if (!(target instanceof Element) ||
        target.closest("thead, button, a, input, textarea, select, [contenteditable], [data-marquee-ignore]")) return;
    const row = target.closest<HTMLElement>("[data-selection-key]");
    const nameGap = target.matches("[data-name-cell], [data-name-cell] > div");
    const key = row?.dataset.selectionKey;
    const selected = key?.startsWith("file:") ? options.selectedFileIds.has(key.slice(5))
      : key?.startsWith("folder:") && options.selectedFolderIds.has(key.slice(7));
    const modified = e.ctrlKey || e.metaKey || e.shiftKey;
    // The space after a name starts a marquee, except on already selected rows.
    const moving = !!row && (!nameGap || (!!selected && !!options.move && !modified));
    if (moving && (!options.move || !badgeRef.current || modified)) return;
    const workspace = e.currentTarget;
    const scroller = libraryScroller(workspace);
    if (!scroller || !marqueeRef.current) return;
    // Leave native scrollbars and their tracks alone.
    if (target === scroller) {
      const rect = scroller.getBoundingClientRect();
      if (e.clientX >= rect.left + scroller.clientLeft + scroller.clientWidth ||
          e.clientY >= rect.top + scroller.clientTop + scroller.clientHeight) return;
    }
    cancelRef.current?.();
    const down = e.nativeEvent;
    cancelRef.current = trackDrag(workspace, scroller, down, moving,
      schedule => moving
        ? createMoveDrag(workspace, row, badgeRef.current!, options.move!)
        : createMarquee(workspace, scroller, marqueeRef.current!, down, options, schedule),
      () => {
        if (!row && !down.ctrlKey && !down.metaKey && options.isSelecting) options.clearSelection();
      },
      moved => {
        dragged.current = moved;
        cancelRef.current = null;
      }
    );
  }

  function onClickCapture(e: MouseEvent<HTMLDivElement>) {
    // A cancelled drag can release capture back over the starting row.
    if (dragged.current && e.detail > 0) {
      e.preventDefault();
      e.stopPropagation();
      dragged.current = false;
    }
  }

  return { marqueeRef, badgeRef, onPointerDown, onClickCapture };
}
