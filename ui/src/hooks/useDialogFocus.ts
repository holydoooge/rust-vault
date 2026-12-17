import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

// Keep keyboard navigation in the active dialog, including nested confirmations.
export function useDialogFocus(active = true, paused = false, initial?: RefObject<HTMLElement>) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!active) return;
    const previous = document.activeElement;
    (initial?.current ?? ref.current)?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [active, initial]);

  useEffect(() => {
    if (!active || paused) return;
    const trap = (event: KeyboardEvent) => {
      const modal = ref.current;
      if (!modal || event.key !== "Tab" || event.defaultPrevented || event.isComposing) return;
      const controls = Array.from(modal.querySelectorAll<HTMLElement>(
        'button:enabled:not([tabindex="-1"]),input:enabled:not([tabindex="-1"]),[tabindex="0"]:not(:disabled),video[controls],audio[controls]'
      )).filter(el => !el.closest("[hidden]"));
      const first = controls[0];
      const last = controls[controls.length - 1];
      const focus = document.activeElement;
      if (!first || focus === (event.shiftKey ? first : last) || focus === modal || !modal.contains(focus)) {
        event.preventDefault();
        ((event.shiftKey ? last : first) ?? modal).focus();
      }
    };
    window.addEventListener("keydown", trap);
    return () => window.removeEventListener("keydown", trap);
  }, [active, paused]);

  return ref;
}
