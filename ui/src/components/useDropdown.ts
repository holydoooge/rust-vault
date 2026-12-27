import { useId, useLayoutEffect, useRef, useState, type TransitionEvent } from "react";

interface Options {
  open: boolean;
  setOpen: (open: boolean) => void;
  align?: "left" | "right" | "stretch";
  preferredPlacement?: "down" | "up";
  minWidth?: number;
  maxHeight?: number;
  // The login icon scales when pressed. Measure its stationary wrapper.
  anchorWrapper?: boolean;
  alternateTrigger?: string;
}

/** Shared geometry and dismissal for listboxes and the multi-select tag picker. */
export function useDropdown({
  open, setOpen, align = "right", preferredPlacement = "down",
  minWidth = 174, maxHeight = 290, anchorWrapper, alternateTrigger,
}: Options) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [retain, setRetain] = useState(false);

  useLayoutEffect(() => {
    const menu = panel.current;
    const button = trigger.current;
    if (!menu || !button) return;
    menu.inert = !open;
    if (!open) return;
    setRetain(!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    const anchor = anchorWrapper ? button.parentElement ?? button : button;
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const margin = 8, gap = 6;
      const caption = parseFloat(document.documentElement.style.getPropertyValue("--rv-caption-height")) || 0;
      const width = Math.min(Math.max(rect.width, minWidth), window.innerWidth - margin * 2);
      const left = align === "right" ? rect.right - width : rect.left;
      const above = rect.top - caption - margin - gap;
      const below = window.innerHeight - rect.bottom - margin - gap;
      menu.style.width = `${width}px`;
      const needed = Math.min(maxHeight, menu.scrollHeight + 2);
      const up = preferredPlacement === "up"
        ? above >= needed || above >= below
        : below < needed && above > below;
      menu.dataset.placement = up ? "up" : "down";
      Object.assign(menu.style, {
        left: `${Math.max(margin, Math.min(window.innerWidth - width - margin, left))}px`,
        top: up ? "auto" : `${rect.bottom + gap}px`,
        bottom: up ? `${window.innerHeight - rect.top + gap}px` : "auto",
        maxHeight: `${Math.max(0, Math.min(maxHeight, up ? above : below))}px`,
      });
    };
    const outside = (event: Event) => {
      const node = event.target;
      if (!(node instanceof Node) || button.contains(node) || menu.contains(node)) return;
      if (alternateTrigger && node instanceof Element && node.closest(alternateTrigger)) return;
      setOpen(false);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      position();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      event.preventDefault();
      setOpen(false);
      button.focus({ preventScroll: true });
    };
    position();
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(position) : undefined;
    resize?.observe(anchor);
    const visibility = typeof IntersectionObserver === "function" ? new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) setOpen(false);
    }) : undefined;
    visibility?.observe(anchor);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("keydown", escape, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      resize?.disconnect();
      visibility?.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("keydown", escape, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [open, setOpen, align, preferredPlacement, minWidth, maxHeight, anchorWrapper, alternateTrigger]);

  return {
    trigger, panel, id,
    // Leave the shell mounted so interrupted transitions reverse in place.
    showContents: open || retain,
    panelProps: {
      ref: panel, id, "aria-hidden": !open,
      style: { pointerEvents: open ? undefined : "none" as const },
      onTransitionEnd: (event: TransitionEvent) => {
        // A very quick dismissal can cancel opacity before its first frame.
        if (!open && event.target === event.currentTarget && event.propertyName === "visibility") setRetain(false);
      },
    },
  };
}
