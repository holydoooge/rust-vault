import React, { useEffect } from "react";
import { vaultApi } from "../api";
import {
  applyLocaleToDocument,
  getCurrentLanguagePref,
  getCurrentLocale,
  normalizeLanguagePref,
  refreshSystemLocale,
  registerDesktopLanguageSync,
  setGlobalLanguage,
  type AppLocale,
  type LanguagePref,
} from "./core";

export * from "./core";

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  useEffect(() => {
    applyLocaleToDocument(getCurrentLocale());

    const syncDesktop = (pref: LanguagePref, resolved: AppLocale) => {
      if (!vaultApi.isDesktop()) return;
      if (typeof vaultApi.setAppLanguage !== "function") return;
      void vaultApi.setAppLanguage(pref, resolved).catch(() => {});
    };

    registerDesktopLanguageSync(syncDesktop);

    let cancelled = false;
    if (vaultApi.isDesktop() && typeof vaultApi.getAppLanguage === "function") {
      void vaultApi
        .getAppLanguage()
        .then((stored) => {
          if (cancelled || !stored) return;
          const pref = normalizeLanguagePref(stored);
          const resolved = setGlobalLanguage(pref, { syncDesktop: false });
          syncDesktop(pref, resolved);
        })
        .catch(() => {
          // Keep current localStorage/default preference if IPC unavailable
          syncDesktop(getCurrentLanguagePref(), getCurrentLocale());
        });
    }

    const onLanguageChange = () => {
      refreshSystemLocale();
    };
    window.addEventListener("languagechange", onLanguageChange);

    return () => {
      cancelled = true;
      registerDesktopLanguageSync(null);
      window.removeEventListener("languagechange", onLanguageChange);
    };
  }, []);

  return <>{children}</>;
};
