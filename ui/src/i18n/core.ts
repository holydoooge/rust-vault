import { useCallback, useSyncExternalStore } from "react";
import { zhCN, type TranslationKey } from "./locales/zh-CN";
import { en } from "./locales/en";
import { ja } from "./locales/ja";

export type AppLocale = "zh-CN" | "en" | "ja";
export type LanguagePref = "system" | AppLocale;
export type { TranslationKey };

export const LANGUAGE_STORAGE_KEY = "rustvault.language";

export const DICTIONARIES: Record<AppLocale, Record<TranslationKey, string>> = {
  "zh-CN": zhCN,
  en,
  ja,
};

export interface LanguageOption {
  value: LanguagePref;
  nativeLabel: string;
  shortLabel: string;
}

export const LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  { value: "system", nativeLabel: "System", shortLabel: "Auto" },
  { value: "zh-CN", nativeLabel: "简体中文", shortLabel: "中文" },
  { value: "en", nativeLabel: "English", shortLabel: "EN" },
  { value: "ja", nativeLabel: "日本語", shortLabel: "日本語" },
] as const;

export function normalizeLanguagePref(raw: unknown): LanguagePref {
  if (typeof raw !== "string") return "zh-CN";
  const v = raw.trim();
  if (v === "system" || v === "zh-CN" || v === "en" || v === "ja") return v;
  const lower = v.toLowerCase();
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("ja")) return "ja";
  if (lower.startsWith("en")) return "en";
  return "zh-CN";
}

export function resolveLocale(pref: LanguagePref): AppLocale {
  if (pref !== "system") return pref;
  if (typeof navigator !== "undefined") {
    const lang = (navigator.languages?.[0] ?? navigator.language ?? "").toLowerCase();
    if (lang.startsWith("ja")) return "ja";
    if (lang.startsWith("zh")) return "zh-CN";
    if (lang.startsWith("en")) return "en";
    return "en";
  }
  return "zh-CN";
}

function readInitialPref(): LanguagePref {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
      if (saved) return normalizeLanguagePref(saved);
    }
  } catch {
    // ignore storage restrictions
  }
  return "zh-CN";
}

interface I18nSnapshot {
  pref: LanguagePref;
  locale: AppLocale;
}

const initialPref = readInitialPref();
let snapshot: I18nSnapshot = {
  pref: initialPref,
  locale: resolveLocale(initialPref),
};

const listeners = new Set<() => void>();
let desktopSyncHandler: ((pref: LanguagePref, resolved: AppLocale) => void) | null = null;

export function registerDesktopLanguageSync(
  handler: ((pref: LanguagePref, resolved: AppLocale) => void) | null
): void {
  desktopSyncHandler = handler;
}

function notifyListeners(): void {
  for (const fn of listeners) {
    fn();
  }
}

export function applyLocaleToDocument(locale: AppLocale): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale;
  const title = DICTIONARIES[locale]["app.pageTitle"];
  if (title) {
    document.title = title;
  }
}

export function getCurrentLanguagePref(): LanguagePref {
  return snapshot.pref;
}

export function getCurrentLocale(): AppLocale {
  return snapshot.locale;
}

export function interpolate(
  template: string,
  params?: Record<string, string | number | undefined | null>
): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    const val = params[key];
    return val === undefined || val === null ? match : String(val);
  });
}

export function translate(
  locale: AppLocale,
  key: TranslationKey,
  params?: Record<string, string | number | undefined | null>
): string {
  const dict = DICTIONARIES[locale] ?? zhCN;
  const template = dict[key] ?? zhCN[key] ?? key;
  return interpolate(template, params);
}

export function tGlobal(
  key: TranslationKey,
  params?: Record<string, string | number | undefined | null>
): string {
  return translate(snapshot.locale, key, params);
}

export function setGlobalLanguage(
  nextPrefInput: LanguagePref,
  options?: { persistStorage?: boolean; syncDesktop?: boolean }
): AppLocale {
  const nextPref = normalizeLanguagePref(nextPrefInput);
  const nextLocale = resolveLocale(nextPref);
  const changed = snapshot.pref !== nextPref || snapshot.locale !== nextLocale;

  if (options?.persistStorage !== false) {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.setItem(LANGUAGE_STORAGE_KEY, nextPref);
      }
    } catch {
      // ignore storage errors
    }
  }

  if (changed) {
    snapshot = { pref: nextPref, locale: nextLocale };
    applyLocaleToDocument(nextLocale);
    notifyListeners();
  } else {
    applyLocaleToDocument(nextLocale);
  }

  if (options?.syncDesktop !== false && desktopSyncHandler) {
    desktopSyncHandler(nextPref, nextLocale);
  }

  return nextLocale;
}

export function refreshSystemLocale(): void {
  if (snapshot.pref !== "system") return;
  const nextLocale = resolveLocale("system");
  if (nextLocale !== snapshot.locale) {
    snapshot = { pref: "system", locale: nextLocale };
    applyLocaleToDocument(nextLocale);
    notifyListeners();
    if (desktopSyncHandler) {
      desktopSyncHandler("system", nextLocale);
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): I18nSnapshot {
  return snapshot;
}

export function useI18n() {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number | undefined | null>) =>
      translate(state.locale, key, params),
    [state.locale]
  );

  const setLanguage = useCallback((pref: LanguagePref) => {
    return setGlobalLanguage(pref);
  }, []);

  return {
    pref: state.pref,
    locale: state.locale,
    t,
    setLanguage,
  };
}
