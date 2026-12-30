import { useEffect } from "react";

// Piggyback real interaction on the existing poll. A background tab, a stalled
// player or an unattended desktop must not refresh any client's idle timer.
export function useSessionPolling(authenticated: boolean, refresh: (activity?: boolean) => Promise<boolean>) {
  useEffect(() => {
    let active = false;
    const record = (event: Event) => {
      if (!event.isTrusted || document.hidden) return;
      if (event.type === "timeupdate") {
        const media = event.target;
        if (!(media instanceof HTMLMediaElement) || media.paused || media.ended || media.seeking) return;
      }
      active = true;
    };
    const events = ["pointerdown", "keydown", "input", "wheel", "touchmove", "timeupdate"];
    if (authenticated) {
      for (const type of events) document.addEventListener(type, record, { capture: true, passive: true });
    }
    const poll = () => {
      void refresh(active && !document.hidden);
      active = false;
    };
    const onVisibility = () => {
      active = false;
      if (!document.hidden) poll();
    };
    const timer = window.setInterval(poll, 10_000);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onVisibility);
      for (const type of events) document.removeEventListener(type, record, true);
    };
  }, [authenticated, refresh]);
}
