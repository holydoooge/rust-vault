import { ChevronRight, ClipboardList, Clock, HardDrive, Lock, LogOut, Settings, Wifi, WifiOff } from "lucide-react";
import { useI18n } from "../i18n";
import type { ThemeMode } from "../theme";
import type { LanServerStatus } from "../types";
import { formatBytes, formatCountdown } from "../utils";
import { LanguageSelector } from "./LanguageSelector";
import { ThemeCapsule } from "./ThemeCapsule";

interface Props {
  desktop: boolean;
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  capacity?: number;
  remaining: number | null;
  lan: LanServerStatus | null;
  settingsActive: boolean;
  updateVersion?: string;
  onSettings: (tab: "general" | "lan") => void;
  onLock: () => void;
  onImportReport?: () => void;
}

export function SidebarFooter({
  desktop, theme, onThemeChange, capacity, remaining, lan, settingsActive,
  onSettings, onLock, onImportReport, updateVersion,
}: Props) {
  const { t } = useI18n();
  const running = lan?.running;
  const WebIcon = running ? Wifi : WifiOff;
  const LockIcon = desktop ? Lock : LogOut;
  const webStatus = running
    ? lan.active_sessions > 0 ? t("nav.onlineCount", { count: lan.active_sessions }) : `:${lan.port}`
    : t("nav.stopped");

  return (
    <div className="rv-sidebar-footer shrink-0 border-t border-zinc-800/80 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] space-y-2 text-xs">
      {onImportReport && (
        <button type="button" onClick={onImportReport} className="rv-sidebar-row w-full">
          <ClipboardList className="size-4 shrink-0 text-emerald-400" />
          <span className="truncate">{t("imports.lastReport")}</span>
          <ChevronRight className="size-3.5 ml-auto text-zinc-500" />
        </button>
      )}
      {!desktop && (
        <LanguageSelector variant="sidebar" testId="sidebar-language-selector" />
      )}
      <ThemeCapsule value={theme} onChange={onThemeChange} />
      {(capacity !== undefined || desktop) && (
        <div className="space-y-0.5">
          {capacity !== undefined && (
            <>
              <div className="rv-sidebar-row">
                <HardDrive className="size-4 shrink-0" />
                <span className="truncate">{t("nav.encryptedCapacity")}</span>
                <span className="rv-sidebar-value">{formatBytes(capacity)}</span>
              </div>
              <div className="rv-sidebar-row">
                <Clock className="size-4 shrink-0" />
                <span className="truncate">{t("nav.autoLock")}</span>
                <span className="rv-sidebar-value">
                  {remaining === null ? t("nav.off") : formatCountdown(remaining)}
                </span>
              </div>
            </>
          )}
          {desktop && (
            <button type="button" data-testid="sidebar-webui-status"
              className="rv-sidebar-row w-full" onClick={() => onSettings("lan")}
              aria-label={running ? `${t("nav.webuiRunning")} · ${webStatus}` : t("nav.webuiStopped")}
              title={running ? t("nav.webuiRunningTitle", { port: lan.port }) : t("nav.webuiStoppedTitle")}>
              <WebIcon className={`size-4 shrink-0 ${running ? "text-emerald-400" : ""}`} />
              <span className="inline-flex items-center gap-0.5">
                WebUI <ChevronRight className="size-3.5 text-zinc-500" />
              </span>
              <span className={`ml-auto inline-flex items-center gap-1.5 font-medium tabular-nums ${
                running ? "text-emerald-400" : "text-zinc-400"
              }`}>
                <span className={`size-1.5 rounded-full ${running ? "bg-emerald-500" : "bg-zinc-500"}`} />
                {webStatus}
              </span>
            </button>
          )}
        </div>
      )}
      <div className="flex gap-2">
        {desktop && (
          <button type="button" aria-current={settingsActive ? "page" : undefined}
            onClick={() => onSettings("general")} className="rv-sidebar-action">
            <Settings className="size-4 shrink-0" />
            {t("nav.settings")}
            {updateVersion && <span className="size-1.5 rounded-full bg-emerald-400 shrink-0"
              title={t("updates.available", { version: updateVersion })} />}
          </button>
        )}
        <button type="button" title={desktop ? t("nav.lockVaultNow") : undefined}
          onClick={onLock} className="rv-sidebar-action rv-sidebar-lock">
          <LockIcon className="size-4 shrink-0" />
          {desktop ? t("nav.lockNow") : t("nav.logout")}
        </button>
      </div>
    </div>
  );
}
