import { useLayoutEffect, useRef, type RefObject } from "react";

const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

function canAnimate(element: HTMLElement) {
  return typeof element.animate === "function" &&
    !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** Animate the live scroll surface. Never clone files, remount a panel or wait
 * for an exit animation before accepting input. A null key means no result yet. */
export function usePaneMotion(ref: RefObject<HTMLElement>, key: string | null) {
  useLayoutEffect(() => {
    const pane = ref.current;
    if (key === null || !pane || !canAnimate(pane)) return;
    const animation = pane.animate([
      { opacity: 0.48, transform: "translateY(7px)" },
      { opacity: 1, transform: "translateY(0)" },
    ], { duration: 220, easing: EASE });
    return () => animation.cancel();
  }, [ref, key]);
}

/** Keep inactive marks in the layout (visibility: hidden). Measuring the old
 * mark before cancelling its animation lets rapid clicks pick up mid-flight. */
export function useSlidingIndicator(axis: "horizontal" | "vertical") {
  const selected = useRef<HTMLSpanElement>(null);
  const previous = useRef<HTMLSpanElement | null>(null);
  const motion = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const next = selected.current;
    const old = previous.current;
    if (old === next) return;
    previous.current = next;
    const from = old?.isConnected && next && canAnimate(next) ? old.getBoundingClientRect() : null;
    motion.current?.cancel();
    motion.current = null;
    if (!next || !from?.width) return;
    const to = next.getBoundingClientRect();
    if (!to.width) return;

    // Wrapped tab bars should not draw a line through a second row of text.
    const wrap = axis === "horizontal" && Math.abs(from.top - to.top) > 1;
    const dx = from.left - to.left + (from.width - to.width) / 2;
    const dy = from.top - to.top;
    motion.current = next.animate([
      wrap ? { opacity: 0, transform: "scaleX(0.5)" }
        : { transform: `translate(${dx}px, ${dy}px) scaleX(${from.width / to.width})` },
      { opacity: 1, transform: "none" },
    ], { duration: 240, easing: EASE });
  });
  return selected;
}
