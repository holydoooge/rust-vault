import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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

function applyResolvedTheme(resolved: ResolvedTheme, animate: boolean) {
  const root = document.documentElement;
  const changing = !!root.dataset.theme && root.dataset.theme !== resolved;
  // Even an instant restore can happen after controls have mounted. Keep
  // their hover transitions out of that style change as well.
  if (changing) root.dataset.themeMotion = animate ? "smooth" : "instant";
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
  root.classList.toggle("dark", resolved === "dark");
  root.classList.toggle("light", resolved === "light");

  if (!changing) return;
  // Use the actual palette transition as the clock. Reversing it can shorten
  // the duration, and reduced motion produces no transition at all.
  const background = root.getAnimations?.().find(
    animation => "transitionProperty" in animation && animation.transitionProperty === "--color-zinc-950"
  );
  if (!background) {
    root.removeAttribute("data-theme-motion");
    return;
  }
  let superseded = false;
  let frame: number | undefined;
  const finish = () => {
    if (superseded) return;
    // Keep local color transitions off until the final palette has painted.
    // Otherwise controls can start one last hover transition at the endpoint.
    frame = requestAnimationFrame(() => root.removeAttribute("data-theme-motion"));
  };
  void background.finished.then(finish, finish);
  return () => {
    superseded = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    root.removeAttribute("data-theme-motion");
  };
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

  const choiceVersion = useRef(0);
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
        if (choiceVersion.current !== 0) return;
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

  useLayoutEffect(() => {
    // The initial system palette already matches CSS. Restore saved preferences
    // before paint, then ease manual switches and subsequent OS changes.
    return applyResolvedTheme(resolvedTheme, choiceVersion.current !== 0 || themeModeRef.current === "system");
  }, [resolvedTheme]);

  const setThemeMode = useCallback(
    async (next: ThemeMode) => {
      const version = ++choiceVersion.current;
      if (next === "system") {
        // Windows can change while the app is pinned to a specific mode.
        // Keep that palette until the window reports its actual system theme.
        const previous = themeModeRef.current;
        if (!isDesktop) setSystemTheme(getSystemTheme());
        else if (previous !== "system") setSystemTheme(previous);
      }
      themeModeRef.current = next;
      setThemeModeState(next);
      if (isDesktop) {
        try {
          await vaultApi.setAppTheme(next);
          if (next === "system" && version === choiceVersion.current) {
            const current = await getCurrentWindow().theme();
            if (version === choiceVersion.current) {
              setSystemTheme(current === "dark" || current === "light" ? current : getSystemTheme());
            }
          }
        } catch {
          if (next === "system" && version === choiceVersion.current) setSystemTheme(getSystemTheme());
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

  return {
    themeMode,
    resolvedTheme,
    setThemeMode,
  };
}

export const nextThemeMode: Readonly<Record<ThemeMode, ThemeMode>> = {
  system: "light",
  light: "dark",
  dark: "system",
};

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
