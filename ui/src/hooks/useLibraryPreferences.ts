import { useCallback, useEffect, useRef, useState } from "react";
import { vaultApi } from "../api";
import { tGlobal } from "../i18n";
import type { LibraryPreferences } from "../types";

export const LIBRARY_SETTINGS_KEY = "rustvault.library";
export const DEFAULT_LIBRARY: LibraryPreferences = {
  fileThumbnails: true,
  folderThumbnails: true,
  blurThumbnails: false,
  thumbnailBlur: 50,
  thumbnailTransparency: 0,
  continuous: false,
  pageSize: 100,
};

function percent(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100 ? value : fallback;
}

function normalize(value?: Partial<LibraryPreferences> | null): LibraryPreferences {
  return {
    fileThumbnails: value?.fileThumbnails !== false,
    folderThumbnails: value?.folderThumbnails !== false,
    blurThumbnails: value?.blurThumbnails === true,
    thumbnailBlur: percent(value?.thumbnailBlur, DEFAULT_LIBRARY.thumbnailBlur),
    thumbnailTransparency: percent(value?.thumbnailTransparency, DEFAULT_LIBRARY.thumbnailTransparency),
    continuous: value?.continuous === true,
    pageSize: value?.pageSize === 50 || value?.pageSize === 200 ? value.pageSize : 100,
  };
}

function readBrowserPrefs() {
  try {
    return normalize(JSON.parse(localStorage.getItem(LIBRARY_SETTINGS_KEY) ?? "null"));
  } catch {
    return DEFAULT_LIBRARY;
  }
}

// Desktop runs in a private WebView. Store these display options in
// app preferences. LAN browsers have independent, device-local preferences.
export function useLibraryPreferences(desktop: boolean, showToast: (msg: string, tone: "err") => void) {
  const [library, setLibrary] = useState(() => desktop ? DEFAULT_LIBRARY : readBrowserPrefs());
  const [ready, setReady] = useState(!desktop);
  const current = useRef(library);
  const writes = useRef(Promise.resolve());
  useEffect(() => {
    let cancelled = false;
    if (desktop && vaultApi.getLibraryPreferences) {
      void vaultApi.getLibraryPreferences().then((prefs) => {
        if (cancelled) return;
        current.current = normalize(prefs);
        setLibrary(current.current);
      }).catch(() => {
        if (!cancelled) showToast(tGlobal("display.readFailed"), "err");
      }).finally(() => { if (!cancelled) setReady(true); });
    } else setReady(true);
    return () => { cancelled = true; };
  }, [desktop, showToast]);

  const updateLibrary = useCallback((patch: Partial<LibraryPreferences>) => {
    const next = normalize({ ...current.current, ...patch });
    current.current = next;
    setLibrary(next);
    writes.current = writes.current.then(async () => {
      if (desktop) await vaultApi.setLibraryPreferences(next);
      else localStorage.setItem(LIBRARY_SETTINGS_KEY, JSON.stringify(next));
    }).catch(() => showToast(tGlobal("display.saveFailed"), "err"));
  }, [desktop, showToast]);

  return { library, updateLibrary, libraryReady: ready };
}
