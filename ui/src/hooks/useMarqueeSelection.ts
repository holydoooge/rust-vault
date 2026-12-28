import { useLayoutEffect, useRef, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";

export function libraryScroller(workspace: HTMLDivElement | null) {
  return workspace?.querySelector<HTMLElement>("[data-list-scroller]") ?? workspace;
}

interface Options {
  enabled: boolean;
  isSelecting: boolean;
  scope: string;
  selectedFileIds: ReadonlySet<string>;
  selectedFolderIds: ReadonlySet<string>;
  clearSelection: () => void;
  applyMarquee: (keys: string[], anchor: string | null) => void;
}

interface Item {
  node: HTMLElement;
  key: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
  initial: boolean;
  selected: boolean;
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
const DRAG_THRESHOLD = 5;

function scrollSpeed(y: number, top: number, bottom: number) {
  const edge = Math.min(48, (bottom - top) / 4);
  if (edge <= 0) return 0;
  const fraction = clamp((y - bottom + edge) / edge, 0, 1) - clamp((top + edge - y) / edge, 0, 1);
  return 950 * fraction * Math.abs(fraction);
}

// All hit testing uses scroll-content coordinates. Only the visible part of the
// rectangle is drawn, so the anchor stays on the same file while scrolling.
function startDrag(
  workspace: HTMLDivElement, scroller: HTMLElement, overlay: HTMLDivElement,
  down: PointerEvent, options: Options, dispose: (dragged: boolean) => void
) {
  const { pointerId, clientX, clientY } = down;
  const toggle = down.ctrlKey || down.metaKey;
  const fromRow = down.target instanceof Element && down.target.closest("[data-selection-key]");
  const content = scroller.querySelector<HTMLElement>("[data-animated-grid], tbody");
  const header = scroller.querySelector("thead");
  function viewport() {
    const view = scroller.getBoundingClientRect();
    return {
      top: header?.getBoundingClientRect().bottom ?? view.top,
      bottom: view.top + scroller.clientTop + scroller.clientHeight,
    };
  }
  const bounds = viewport();
  const start = {
    x: clientX + scroller.scrollLeft,
    y: clamp(clientY, bounds.top, bounds.bottom) + scroller.scrollTop,
  };
  const listeners = new AbortController();
  const { signal } = listeners;
  let pointer = { x: clientX, y: clientY };
  let items: Item[] = [];
  let dragging = false;
  let layoutDirty = true;
  let frame = 0;
  let lastTime = 0;
  let observer: ResizeObserver | undefined;
  let mutations: MutationObserver | undefined;

  function measure() {
    const { scrollLeft, scrollTop } = scroller;
    items = Array.from(scroller.querySelectorAll<HTMLElement>("[data-selection-key]"), node => {
      const key = node.dataset.selectionKey!;
      const initial = key.startsWith("file:")
        ? options.selectedFileIds.has(key.slice(5)) : options.selectedFolderIds.has(key.slice(7));
      const rect = node.getBoundingClientRect();
      return {
        node, key, initial, selected: node.dataset.marquee ? node.dataset.marquee === "add" : initial,
        left: rect.left + scrollLeft, right: rect.right + scrollLeft,
        top: rect.top + scrollTop, bottom: rect.bottom + scrollTop,
      };
    });
    layoutDirty = false;
  }

  function draw(time: number, final = false) {
    const pane = workspace.getBoundingClientRect();
    const { top, bottom } = viewport();
    const speed = scrollSpeed(pointer.y, top, bottom);
    const previous = scroller.scrollTop;
    if (!final && speed) {
      const dt = lastTime ? Math.min(time - lastTime, 40) : 16;
      scroller.scrollTop += speed * dt / 1000;
    }
    lastTime = time;
    const dx = scroller.scrollLeft, dy = scroller.scrollTop;
    const x = clamp(pointer.x, pane.left, pane.left + workspace.clientWidth) + dx;
    const y = clamp(pointer.y, top, bottom) + dy;
    const left = Math.min(start.x, x), right = Math.max(start.x, x);
    const low = Math.min(start.y, y), high = Math.max(start.y, y);
    const visibleTop = clamp(low - dy, top, bottom);
    if (layoutDirty) measure();

    // Preview only changed items. Updating React selection on every mousemove
    // would re-render the entire library and move the toolbar under the pointer.
    let count = 0;
    for (const item of items) {
      const hit = right > item.left && left < item.right && high > item.top && low < item.bottom;
      const selected = toggle && item.initial ? !hit : hit;
      if (selected) count++;
      if (item.selected === selected) continue;
      item.selected = selected;
      if (selected === item.initial) delete item.node.dataset.marquee;
      else item.node.dataset.marquee = selected ? "add" : "remove";
    }

    if (final) return;
    const width = right - left;
    const height = clamp(high - dy, top, bottom) - visibleTop;
    overlay.style.transform = `translate3d(${left - dx}px, ${visibleTop}px, 0)`;
    overlay.style.width = `${Math.max(1, width)}px`;
    overlay.style.height = `${Math.max(1, height)}px`;
    if (count > 1 && width >= 84 && height >= 44) overlay.dataset.count = String(count);
    else delete overlay.dataset.count;
    overlay.dataset.active = "true";
    if (previous !== scroller.scrollTop) schedule();
  }

  function schedule() {
    if (!dragging || frame) return;
    frame = requestAnimationFrame(time => {
      frame = 0;
      draw(time);
    });
  }

  function invalidate() {
    layoutDirty = true;
    schedule();
  }

  function cancel() {
    dispose(dragging);
    listeners.abort();
    cancelAnimationFrame(frame);
    observer?.disconnect();
    mutations?.disconnect();
    delete overlay.dataset.active;
    for (const item of items) {
      if (item.selected !== item.initial) delete item.node.dataset.marquee;
    }
    if (workspace.hasPointerCapture(pointerId)) workspace.releasePointerCapture(pointerId);
  }

  function move(event: PointerEvent) {
    if (event.pointerId !== pointerId) return;
    if (!(event.buttons & 1)) return cancel();
    pointer = { x: event.clientX, y: event.clientY };
    if (!dragging) {
      if (Math.hypot(pointer.x - clientX, pointer.y - clientY) < DRAG_THRESHOLD) return;
      dragging = true;
      workspace.setPointerCapture(pointerId);
      if (content) {
        if (typeof ResizeObserver !== "undefined") {
          observer = new ResizeObserver(invalidate);
          observer.observe(content);
        }
        mutations = new MutationObserver(invalidate);
        mutations.observe(content, { childList: true });
      }
    }
    schedule();
  }

  function finish(event: PointerEvent) {
    if (event.pointerId !== pointerId) return;
    if (!dragging) {
      cancel();
      if (!fromRow && !toggle && options.isSelecting) options.clearSelection();
      return;
    }
    pointer = { x: event.clientX, y: event.clientY };
    draw(performance.now(), true);
    // Shift+click should extend from the selected item nearest the release
    // corner, even for a right-to-left or bottom-to-top drag.
    const keys: string[] = [];
    let anchor: string | null = null;
    let nearest = Infinity;
    const x = pointer.x + scroller.scrollLeft;
    const y = pointer.y + scroller.scrollTop;
    for (const item of items) {
      if (!item.selected) continue;
      keys.push(item.key);
      if (toggle && item.initial) continue;
      const distance = (x - clamp(x, item.left, item.right)) ** 2 + (y - clamp(y, item.top, item.bottom)) ** 2;
      if (distance < nearest) {
        nearest = distance;
        anchor = item.key;
      }
    }
    cancel();
    options.applyMarquee(keys, anchor);
  }

  // Capture only after crossing the drag threshold. A click in the blank part
  // of a name cell must still reach the original row, including Shift+click.
  window.addEventListener("pointermove", move, { signal });
  window.addEventListener("pointerup", finish, { signal });
  const interrupt = (event: PointerEvent) => { if (event.pointerId === pointerId) cancel(); };
  window.addEventListener("pointercancel", interrupt, { signal });
  workspace.addEventListener("lostpointercapture", interrupt, { signal });
  scroller.addEventListener("scroll", schedule, { signal });
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener("resize", cancel, { signal });
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a")) {
      cancel(); // Leave Esc and Ctrl+A to the normal selection shortcuts.
    }
  }, { signal, capture: true });
  return cancel;
}

export function useMarqueeSelection(options: Options) {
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
    if (target.closest("[data-selection-key]") && !target.matches("[data-name-cell], [data-name-cell] > div")) return;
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
    cancelRef.current = startDrag(workspace, scroller, marqueeRef.current, e.nativeEvent, options, moved => {
      dragged.current = moved;
      cancelRef.current = null;
    });
  }

  function onClickCapture(e: MouseEvent<HTMLDivElement>) {
    // A cancelled drag can release capture back over the starting row.
    if (dragged.current && e.detail > 0) {
      e.preventDefault();
      e.stopPropagation();
      dragged.current = false;
    }
  }

  return { marqueeRef, onPointerDown, onClickCapture };
}
