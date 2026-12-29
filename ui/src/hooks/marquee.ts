export interface MarqueeOptions {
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

// All hit testing uses scroll-content coordinates. Only the visible part of the
// rectangle is drawn, so the anchor stays on the same file while scrolling.
export function createMarquee(
  workspace: HTMLDivElement, scroller: HTMLElement, overlay: HTMLDivElement,
  down: PointerEvent, options: MarqueeOptions, schedule: () => void
) {
  const toggle = down.ctrlKey || down.metaKey;
  const { clientX, clientY } = down;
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
  let items: Item[] = [];
  let layoutDirty = true;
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

  function update(px: number, py: number, final = false) {
    const pane = workspace.getBoundingClientRect();
    const { top, bottom } = viewport();
    const dx = scroller.scrollLeft, dy = scroller.scrollTop;
    const x = clamp(px, pane.left, pane.left + workspace.clientWidth) + dx;
    const y = clamp(py, top, bottom) + dy;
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
  }

  function invalidate() {
    layoutDirty = true;
    schedule();
  }

  if (content) {
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(invalidate);
      observer.observe(content);
    }
    mutations = new MutationObserver(invalidate);
    mutations.observe(content, { childList: true });
  }

  function dispose() {
    observer?.disconnect();
    mutations?.disconnect();
    delete overlay.dataset.active;
    for (const item of items) {
      if (item.selected !== item.initial) delete item.node.dataset.marquee;
    }
  }

  function commit(px: number, py: number) {
    // Shift+click should extend from the selected item nearest the release
    // corner, even for a right-to-left or bottom-to-top drag.
    const keys: string[] = [];
    let anchor: string | null = null;
    let nearest = Infinity;
    const x = px + scroller.scrollLeft;
    const y = py + scroller.scrollTop;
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
    options.applyMarquee(keys, anchor);
  }

  return { update, commit, dispose };
}
