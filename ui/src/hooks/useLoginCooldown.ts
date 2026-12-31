import { useLayoutEffect, useState } from "react";
import type { LoginLimit } from "../types";

// The backend enforces the limit. Between status polls, use an absolute deadline
// so a suspended WebView or background tab never has to replay missed ticks.
export function useLoginCooldown(status: { login_limit?: LoginLimit } | null) {
  const [limit, setLimit] = useState(status?.login_limit);
  const [seconds, setSeconds] = useState(0);

  useLayoutEffect(() => setLimit(status?.login_limit), [status]);
  useLayoutEffect(() => {
    const deadline = Date.now() + (limit?.retry_after_ms ?? 0);
    let timer: number | undefined;
    const tick = () => {
      window.clearTimeout(timer);
      const ms = Math.max(0, deadline - Date.now());
      setSeconds(Math.ceil(ms / 1000));
      if (ms > 0) timer = window.setTimeout(tick, ms % 1000 || 1000);
    };
    tick();
    if (timer === undefined) return;
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [limit]);

  return {
    setLimit,
    attemptsLeft: limit ? Math.max(1, limit.attempts_left) : null,
    countdown: seconds > 0
      ? [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":")
      : null,
  };
}
