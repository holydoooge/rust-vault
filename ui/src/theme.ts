import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { vaultApi } from "./api";
import { tGlobal } from "./i18n/core";

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const LAN_THEME_STORAGE_KEY = "rv_theme_mode";

function getSystemTheme(): ResolvedTheme {
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "dark";
}

function applyResolvedTheme(resolved: ResolvedTheme) {
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
  root.classList.toggle("dark", resolved === "dark");
  root.classList.toggle("light", resolved === "light");
}

export function useAppTheme(isDesktop: boolean) {
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => {
    if (!isDesktop) {
      try {
        const saved = window.localStorage.getItem(LAN_THEME_STORAGE_KEY);
        if (saved === "light" || saved === "dark" || saved === "system") {
          return saved;
        }
      } catch {
        // ignore storage errors
      }
    }
    return "system";
  });

  const hasChosenTheme = useRef(false);
  const themeModeRef = useRef<ThemeMode>(themeMode);
  themeModeRef.current = themeMode;

  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => getSystemTheme());

  // Load persisted desktop theme preference
  useEffect(() => {
    if (!isDesktop) return;
    vaultApi
      .getAppTheme()
      .then((saved) => {
        // A choice made on the login screen takes precedence over a late read.
        if (hasChosenTheme.current) return;
        if (saved === "light" || saved === "dark" || saved === "system") {
          setThemeModeState(saved);
        }
      })
      .catch(() => {});
  }, [isDesktop]);

  // Listen to OS/browser prefers-color-scheme changes
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (ev: MediaQueryListEvent) => {
      if (themeModeRef.current === "system") {
        setSystemTheme(ev.matches ? "dark" : "light");
      }
    };
    setSystemTheme(mq.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Also listen to native Windows Tauri window theme changes (instant sync with Windows Settings)
  useEffect(() => {
    if (!isDesktop) return;
    let unlisten: (() => void) | null = null;
    try {
      const win = getCurrentWindow();
      win
        .onThemeChanged(({ payload }) => {
          if (themeModeRef.current === "system" && (payload === "dark" || payload === "light")) {
            setSystemTheme(payload);
          }
        })
        .then((fn) => {
          unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // ignore if outside tauri
    }
    return () => {
      unlisten?.();
    };
  }, [isDesktop]);

  const resolvedTheme: ResolvedTheme = themeMode === "system" ? systemTheme : themeMode;

  useEffect(() => {
    applyResolvedTheme(resolvedTheme);
  }, [resolvedTheme]);

  const setThemeMode = useCallback(
    async (next: ThemeMode) => {
      hasChosenTheme.current = true;
      themeModeRef.current = next;
      if (next === "system" && !isDesktop) setSystemTheme(getSystemTheme());
      setThemeModeState(next);
      if (isDesktop) {
        try {
          await vaultApi.setAppTheme(next);
          if (next === "system") {
            const win = getCurrentWindow();
            const currentWinTheme = await win.theme().catch(() => null);
            if (currentWinTheme === "dark" || currentWinTheme === "light") {
              setSystemTheme(currentWinTheme);
            } else {
              setSystemTheme(getSystemTheme());
            }
          }
        } catch {
          // ignore
        }
      } else {
        try {
          window.localStorage.setItem(LAN_THEME_STORAGE_KEY, next);
        } catch {
          // ignore
        }
      }
    },
    [isDesktop]
  );

  const cycleThemeMode = useCallback(() => {
    const order: ThemeMode[] = ["system", "light", "dark"];
    const next = order[(order.indexOf(themeMode) + 1) % order.length];
    void setThemeMode(next);
  }, [themeMode, setThemeMode]);

  return {
    themeMode,
    resolvedTheme,
    setThemeMode,
    cycleThemeMode,
  };
}

export function themeModeLabel(mode: ThemeMode): string {
  switch (mode) {
    case "light":
      return tGlobal("theme.light");
    case "dark":
      return tGlobal("theme.dark");
    default:
      return tGlobal("theme.system");
  }
}
