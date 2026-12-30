import { useCallback, useEffect, useRef, useState } from "react";
import { vaultApi } from "../api";
import type { SoftwareUpdate } from "../types";
import type { TranslationKey } from "../i18n";

const messages: Record<string, TranslationKey> = {
  network: "updates.network",
  rate_limit: "updates.rateLimit",
  missing: "updates.missing",
  release: "updates.invalid",
  signature: "updates.invalid",
  integrity: "updates.invalid",
  busy: "updates.busy",
  install: "updates.failed",
  recovery: "updates.recovery",
};

type Status =
  | { phase: "idle" | "checking" | "current" | "cancelling"; offer?: undefined }
  | { phase: "available" | "ready" | "installing"; offer: SoftwareUpdate }
  | { phase: "downloading"; offer: SoftwareUpdate; received: number };

// Keep checks and downloads alive across navigation. A desktop lock invalidates
// both the pending confirmation and all callbacks from the previous session.
export function useSoftwareUpdate(unlocked: boolean, autoCheck: boolean) {
  const [status, setStatus] = useState<Status>({ phase: "idle" });
  const [error, setError] = useState<TranslationKey | null>(null);
  const epoch = useRef(0);
  const started = useRef(false);

  const run = useCallback(async (start: Status, action: (id: number) => Promise<Status>) => {
    const id = ++epoch.current;
    setStatus(start);
    setError(null);
    try {
      const result = await action(id);
      if (epoch.current === id) setStatus(result);
    } catch (err) {
      if (epoch.current !== id) return;
      const code = String(err);
      if (code !== "cancelled") setError(messages[code] ?? "updates.network");
      if (start.phase === "installing" && code === "busy") {
        setStatus({ phase: "ready", offer: start.offer });
      } else if (start.phase === "downloading" && (code === "network" || code === "rate_limit")) {
        setStatus({ phase: "available", offer: start.offer });
      } else {
        setStatus({ phase: "idle" });
      }
    }
  }, []);

  const check = useCallback((automatic = false) => run({ phase: "checking" }, async () => {
    const offer = await vaultApi.checkSoftwareUpdate(automatic);
    return offer ? { phase: "available", offer } : { phase: "current" };
  }), [run]);

  useEffect(() => {
    if (!unlocked) {
      ++epoch.current;
      setStatus({ phase: "idle" });
      setError(null);
    } else if (!started.current) {
      started.current = true;
      if (autoCheck) void check(true);
    }
  }, [unlocked, autoCheck, check]);

  const download = () => {
    if (!unlocked || status.phase !== "available") return;
    const { offer } = status;
    void run({ phase: "downloading", offer, received: 0 }, async (id) => {
      await vaultApi.downloadSoftwareUpdate(offer.version, (received) => {
        if (epoch.current === id) setStatus(current => current.phase === "downloading"
          ? { ...current, received: Math.min(received, offer.size) } : current);
      });
      return { phase: "ready", offer };
    });
  };

  const cancel = () => run({ phase: "cancelling" }, async () => {
    await vaultApi.cancelSoftwareUpdate();
    return { phase: "idle" };
  });

  const install = () => {
    if (!unlocked || status.phase !== "ready") return;
    const { offer } = status;
    void run({ phase: "installing", offer }, async () => {
      await vaultApi.installSoftwareUpdate(offer.version);
      return { phase: "installing", offer };
    });
  };

  const releases = () => vaultApi.openSoftwareReleases().catch(() => setError("updates.openFailed"));
  return { status, error, check, download, cancel, install, releases };
}

export type UpdateController = ReturnType<typeof useSoftwareUpdate>;
