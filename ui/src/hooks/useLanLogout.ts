import { useCallback, useRef, useState } from "react";
import { vaultApi } from "../api";

// A failed logout can leave an HttpOnly cookie on the browser. Persist just
// the intent in this tab so even a reload must finish logout before polling.
const PENDING_KEY = "rv_logout_pending";

function hasPendingLogout(): boolean {
  try {
    return sessionStorage.getItem(PENDING_KEY) === "1";
  } catch {
    return false;
  }
}

export function useLanLogout(isDesktop: boolean) {
  const [pending, setPending] = useState(() => !isDesktop && hasPendingLogout());
  const requested = useRef(pending);
  const inFlight = useRef<Promise<boolean> | null>(null);

  const begin = useCallback(() => {
    requested.current = true;
    setPending(true);
    try {
      sessionStorage.setItem(PENDING_KEY, "1");
    } catch {
      // Storage can be disabled. Still protect this page in memory.
    }
  }, []);

  const finish = useCallback(() => {
    if (!requested.current) return null;
    // Polling, a visibility change and a manual retry can coincide.
    inFlight.current ??= vaultApi.logoutLan().then(() => {
      requested.current = false;
      setPending(false);
      try {
        sessionStorage.removeItem(PENDING_KEY);
      } catch {
        // Storage can be disabled.
      }
      return true;
    }, () => false).finally(() => { inFlight.current = null; });
    return inFlight.current;
  }, []);

  return { pending, begin, finish };
}
