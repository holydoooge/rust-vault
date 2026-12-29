import React, { useLayoutEffect, useRef } from "react";
import type { SortDirection, SortField } from "../sorting";

interface AnimatedGridProps {
  /** Unrelated folders/views must never fly into each other. */
  scopeKey: string;
  /** Sort order of the cards currently on screen, not a pending request. */
  sort: { field: SortField; dir: SortDirection };
  className?: string;
  children: React.ReactNode;
}

interface Slot {
  element: HTMLElement;
  left: number;
  top: number;
  width: number;
  height: number;
  column: number;
}

interface Layout {
  scope: string;
  field: SortField;
  dir: SortDirection;
  columns: number;
  slots: Map<string, Slot>;
}

interface Move {
  animation: Animation;
  dx: number;
  dy: number;
  scale: number;
}

const MAX_ANIMATED_CARDS = 72;
const DURATION_MS = 240;
const EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

function measure(grid: HTMLElement, scope: string, field: SortField, dir: SortDirection): Layout {
  const template = getComputedStyle(grid).gridTemplateColumns;
  const columns = template && template !== "none" ? template.trim().split(/\s+/).length : 0;
  const slots = new Map<string, Slot>();
  const gridTop = grid.getBoundingClientRect().top;
  const bottom = window.innerHeight + 280;

  // The positioned grid is the offset parent. Unlike getBoundingClientRect(),
  // offsets always describe the destination, even on frame zero of a move.
  for (const child of grid.children) {
    const element = child as HTMLElement;
    const key = element.dataset.flipKey;
    if (!key) continue;
    const top = element.offsetTop;
    if (gridTop + top > bottom) break; // Both grids flow in row order.
    const height = element.offsetHeight;
    if (gridTop + top + height < -280) continue;
    const column = columns > 1 ? slots.size % columns : 0;
    slots.set(key, { element, left: element.offsetLeft, top, width: element.offsetWidth, height, column });
    if (slots.size >= MAX_ANIMATED_CARDS * 2) break;
  }
  return { scope, field, dir, columns, slots };
}

function stopMoves(moves: Map<string, Move>, previous?: Layout) {
  for (const [key, { animation, dx, dy, scale }] of moves) {
    const slot = previous?.slots.get(key);
    if (slot) {
      // On a rapid reversal the DOM is already in its NEW order. Reconstruct
      // the visible start from the last destination and the eased remainder.
      const remaining = 1 - (animation.effect?.getComputedTiming().progress ?? 1);
      slot.left += dx * remaining;
      slot.top += dy * remaining;
      slot.width *= 1 + (scale - 1) * remaining;
    }
    animation.cancel();
  }
  moves.clear();
}

function animateLayout(previous: Layout, next: Layout, moves: Map<string, Move>) {
  const sorted = previous.field !== next.field || previous.dir !== next.dir;
  const resized = previous.columns > 0 && next.columns > 0 && previous.columns !== next.columns;
  if (!sorted && !resized) return;

  stopMoves(moves, previous);
  if (!previous.slots.size) return;
  for (const [key, { element, left, top, width, height, column }] of next.slots) {
    const old = previous.slots.get(key);
    if (!old && !sorted) continue;

    // Large sorts can replace the entire viewport. Keep real moves for shared
    // cards and bring new ones in from part of a row away, in sort direction.
    const dx = old ? old.left - left : 0;
    const dy = old ? old.top - top
      : (next.dir === "asc" ? 1 : -1) * Math.min(132, Math.max(48, Math.round(height * 0.6)));
    const scale = old && width > 1 && old.width > 1 ? old.width / width : 1;
    if (Math.abs(dx) < 1.5 && Math.abs(dy) < 1.5 && Math.abs(scale - 1) <= 0.03) continue;

    // Keep the sweep short even on a very wide grid. Backwards fill applies
    // the initial transform immediately so delayed cards never flash in place.
    const order = next.dir === "asc" ? column : next.columns - 1 - column;
    const delay = old || next.columns < 2 ? 0 : order * Math.min(16, 48 / (next.columns - 1));
    const animation = element.animate([
      {
        transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`,
        transformOrigin: "top left",
        ...(!old && { opacity: 0.48 }),
      },
      { transform: "translate3d(0, 0, 0) scale(1)", transformOrigin: "top left" },
    ], { duration: DURATION_MS, easing: EASING, delay, fill: "backwards" });
    moves.set(key, { animation, dx, dy, scale });
    animation.onfinish = () => {
      if (moves.get(key)?.animation === animation) moves.delete(key);
    };
    if (moves.size >= MAX_ANIMATED_CARDS) break;
  }
}

export const AnimatedGrid: React.FC<AnimatedGridProps> = ({
  scopeKey, sort: { field, dir }, className = "", children,
}) => {
  const gridRef = useRef<HTMLDivElement>(null);
  const layout = useRef<Layout | null>(null);
  const moves = useRef(new Map<string, Move>());

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const active = moves.current;
    const update = () => {
      if (typeof grid.animate !== "function" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        stopMoves(active);
        layout.current = null;
        return;
      }
      const next = measure(grid, scopeKey, field, dir);
      const previous = layout.current;
      layout.current = next;
      if (previous?.scope === scopeKey) animateLayout(previous, next, active);
      else stopMoves(active);
    };

    update();
    // A refresh can replace cards without changing the grid dimensions.
    // Ignore nested changes such as loading a thumbnail or ticking the timer.
    const cards = new MutationObserver(update);
    cards.observe(grid, { childList: true });
    const size = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    size?.observe(grid);
    return () => {
      cards.disconnect();
      size?.disconnect();
    };
  }, [scopeKey, field, dir]);

  useLayoutEffect(() => () => stopMoves(moves.current), []);

  return (
    <div ref={gridRef} data-animated-grid="" className={`relative ${className}`}>
      {children}
    </div>
  );
};
