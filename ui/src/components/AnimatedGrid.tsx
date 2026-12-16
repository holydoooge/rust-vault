import React, { useEffect, useLayoutEffect, useRef } from "react";

interface AnimatedGridProps {
  /** Changes when navigating to a different folder/view so we reset snapshots instead of flying across unrelated views. */
  scopeKey: string;
  /** Changes when sort order changes so cards glide smoothly to their newly sorted slots. */
  layoutTrigger?: string;
  className?: string;
  children: React.ReactNode;
}

interface RelativeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const MAX_ANIMATED_CARDS = 72;
const DURATION_MS = 240;
const EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function measureGridColumns(grid: HTMLElement): number {
  const tpl = window.getComputedStyle(grid).gridTemplateColumns;
  if (!tpl || tpl === "none") return 0;
  return tpl.trim().split(/\s+/).length;
}

function captureVisibleRects(grid: HTMLElement): Map<string, RelativeRect> {
  const map = new Map<string, RelativeRect>();
  const gridRect = grid.getBoundingClientRect();
  const vh = window.innerHeight || 900;
  const children = grid.children;

  for (let i = 0; i < children.length; i++) {
    const el = children[i] as HTMLElement;
    const key = el.dataset.flipKey;
    if (!key) continue;
    const r = el.getBoundingClientRect();
    // Only track cards near or inside the viewport so 1,000+ file folders stay 60fps
    if (r.bottom < -280 || r.top > vh + 280) continue;
    map.set(key, {
      left: r.left - gridRect.left,
      top: r.top - gridRect.top,
      width: r.width,
      height: r.height,
    });
    if (map.size >= MAX_ANIMATED_CARDS * 2) break;
  }
  return map;
}

/**
 * Fluid CSS Grid with zero-dependency GPU FLIP animations whenever:
 *  - Window / container resizing changes the grid column count (cards glide smoothly into their new slots)
 *  - Sorting changes card order (cards smoothly swap into sorted positions)
 * Continuous resizing within the same column count runs 1:1 with zero rubber-band lag.
 */
export const AnimatedGrid: React.FC<AnimatedGridProps> = ({
  scopeKey,
  layoutTrigger = "",
  className = "",
  children,
}) => {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const prevScopeRef = useRef<string>(scopeKey);
  const prevTriggerRef = useRef<string>(layoutTrigger);
  const prevColsRef = useRef<number>(0);
  const prevRectsRef = useRef<Map<string, RelativeRect>>(new Map());
  const activeAnimsRef = useRef<WeakMap<HTMLElement, Animation>>(new WeakMap());

  const runFlipFromSnapshots = (
    grid: HTMLElement,
    oldRects: Map<string, RelativeRect>,
    allowUniformScale: boolean
  ): Map<string, RelativeRect> => {
    const nextTargets = new Map<string, RelativeRect>();
    const canAnimate = !prefersReducedMotion() && oldRects.size > 0;
    const gridRect = grid.getBoundingClientRect();
    const vh = window.innerHeight || 900;
    const children = grid.children;
    let animatedCount = 0;

    for (let i = 0; i < children.length; i++) {
      const el = children[i] as HTMLElement;
      const key = el.dataset.flipKey;
      if (!key) continue;

      // Capture live mid-flight visual rect BEFORE canceling any running animation
      const existing = activeAnimsRef.current.get(el);
      let visualOld = oldRects.get(key);
      if (existing && existing.playState === "running") {
        const mid = el.getBoundingClientRect();
        visualOld = {
          left: mid.left - gridRect.left,
          top: mid.top - gridRect.top,
          width: mid.width,
          height: mid.height,
        };
        existing.cancel();
        activeAnimsRef.current.delete(el);
      }

      // Now read the true settled target layout rect (no active transform!)
      const next = el.getBoundingClientRect();
      if (next.bottom < -280 || next.top > vh + 280) continue;

      const nextRel: RelativeRect = {
        left: next.left - gridRect.left,
        top: next.top - gridRect.top,
        width: next.width,
        height: next.height,
      };
      if (nextTargets.size < MAX_ANIMATED_CARDS * 2) {
        nextTargets.set(key, nextRel);
      }

      if (
        !canAnimate ||
        !visualOld ||
        animatedCount >= MAX_ANIMATED_CARDS ||
        typeof el.animate !== "function"
      ) {
        continue;
      }

      const dx = visualOld.left - nextRel.left;
      const dy = visualOld.top - nextRel.top;
      const sx =
        allowUniformScale && nextRel.width > 1 && visualOld.width > 1
          ? visualOld.width / nextRel.width
          : 1;
      const scaleChanged = Math.abs(sx - 1) > 0.03;

      if (Math.abs(dx) < 1.5 && Math.abs(dy) < 1.5 && !scaleChanged) continue;

      const fromTransform = scaleChanged
        ? `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(4)})`
        : `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;

      const anim = el.animate(
        [
          { transform: fromTransform, transformOrigin: "top left" },
          { transform: "translate3d(0, 0, 0) scale(1)", transformOrigin: "top left" },
        ],
        {
          duration: DURATION_MS,
          easing: EASING,
          fill: "none",
        }
      );
      activeAnimsRef.current.set(el, anim);
      anim.onfinish = () => {
        if (activeAnimsRef.current.get(el) === anim) {
          activeAnimsRef.current.delete(el);
        }
      };
      animatedCount += 1;
    }

    return nextTargets;
  };

  // Capture / FLIP on scope or sort changes
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;

    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      prevTriggerRef.current = layoutTrigger;
      prevColsRef.current = measureGridColumns(grid);
      prevRectsRef.current = captureVisibleRects(grid);
      return;
    }

    if (prevTriggerRef.current !== layoutTrigger) {
      prevTriggerRef.current = layoutTrigger;
      prevColsRef.current = measureGridColumns(grid);
      prevRectsRef.current = runFlipFromSnapshots(grid, prevRectsRef.current, false);
      return;
    }

    prevColsRef.current = measureGridColumns(grid);
    prevRectsRef.current = captureVisibleRects(grid);
  }, [scopeKey, layoutTrigger, children]);

  // Smooth FLIP glide whenever container resize changes column count
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid || typeof ResizeObserver === "undefined") return;

    prevColsRef.current = measureGridColumns(grid);
    prevRectsRef.current = captureVisibleRects(grid);

    const ro = new ResizeObserver(() => {
      const nextCols = measureGridColumns(grid);
      if (nextCols > 0 && prevColsRef.current > 0 && nextCols !== prevColsRef.current) {
        const snapshotBeforeColChange = prevRectsRef.current;
        prevColsRef.current = nextCols;
        prevRectsRef.current = runFlipFromSnapshots(grid, snapshotBeforeColChange, true);
        return;
      }

      // Same column count: only refresh baseline when no animation is overriding rects
      prevColsRef.current = nextCols;
      const gridRect = grid.getBoundingClientRect();
      const vh = window.innerHeight || 900;
      const fresh = new Map<string, RelativeRect>();
      for (let i = 0; i < grid.children.length; i++) {
        const el = grid.children[i] as HTMLElement;
        const key = el.dataset.flipKey;
        if (!key) continue;
        const running = activeAnimsRef.current.get(el);
        if (running && running.playState === "running") {
          const prev = prevRectsRef.current.get(key);
          if (prev) fresh.set(key, prev);
          continue;
        }
        const r = el.getBoundingClientRect();
        if (r.bottom < -280 || r.top > vh + 280) continue;
        fresh.set(key, {
          left: r.left - gridRect.left,
          top: r.top - gridRect.top,
          width: r.width,
          height: r.height,
        });
        if (fresh.size >= MAX_ANIMATED_CARDS * 2) break;
      }
      prevRectsRef.current = fresh;
    });

    ro.observe(grid);
    return () => ro.disconnect();
  }, [scopeKey]);

  return (
    <div ref={gridRef} data-animated-grid="" className={className}>
      {children}
    </div>
  );
};
