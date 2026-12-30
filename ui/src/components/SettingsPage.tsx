import { ImportSettingsPanel } from "./ImportSettingsPanel";
import { SoftwareUpdateCard } from "./SoftwareUpdateCard";
import type { UpdateController } from "../hooks/useSoftwareUpdate";
import { TabbedPage } from "./TabbedPage";
import type { Tab } from "./TabStrip";
import { BrowsingPreferences, type PreferenceProps } from "./BrowsingPreferences";
import React, { useCallback, useEffect, useState } from "react";
import {
  Clock,
  KeyRound,
  FolderOpen,
  FolderInput,
  Check,
  AlertCircle,
  AlertTriangle,
  LifeBuoy,
  Copy,
  Download,
  FileText,
  Trash2,
  Shield,
  ShieldCheck,
  Info,
  Cpu,
  Lock,
  Activity,
  Monitor,
  Smartphone,
  Tablet,
  Globe,
  Sun,
  Moon,
  Power,
  Wifi,
  WifiOff,
  RefreshCw,
  LogOut,
  Minimize2,
  Settings,
  Loader2,
  Square,
  ChevronDown,
} from "lucide-react";
import type {
  AppBehaviorChange,
  AppBehaviorSettings,
  GeneratedRecoveryKey,
  HealthCheckProgress,
  LanEndpointInfo,
  LanServerStatus,
  LanSessionInfo,
  VaultConfig,
  VaultHealthReport,
  VaultStatus,
} from "../types";
import { vaultApi } from "../api";
import { formatBytes, formatDate } from "../utils";
import type { ThemeMode } from "../theme";
import { useAppDialog } from "./AppDialog";
import { LANGUAGE_OPTIONS, tGlobal, useI18n, type LanguagePref, type TranslationKey } from "../i18n";
import { LanguageSelector } from "./LanguageSelector";
import portableIcon from "../../../crates/rust-vault-portable/portable.svg";

const startupIssues: Record<NonNullable<AppBehaviorSettings["startup_issue"]>, TranslationKey> = {
  legacy: "settings.startupLegacy",
  other_copy: "settings.startupOtherCopy",
  conflict: "settings.startupConflict",
  unavailable: "settings.startupUnavailable",
};

const LAN_LABEL_MAP: Record<string, TranslationKey> = {
  "本机回环": "settings.lanLabelLoopback",
  "局域网": "settings.lanLabelLan",
  "Wi-Fi": "settings.lanLabelWifi",
  "有线网络": "settings.lanLabelEthernet",
  "VPN / 代理": "settings.lanLabelVpn",
  "VMware 虚拟网卡": "settings.lanLabelVmware",
  "Hyper-V / WSL": "settings.lanLabelHyperv",
  VirtualBox: "settings.lanLabelVirtualBox",
  "Docker 虚拟网卡": "settings.lanLabelDocker",
  "容器虚拟网卡": "settings.lanLabelContainer",
  "虚拟网卡": "settings.lanLabelVirtual",
  "虚拟网桥": "settings.lanLabelBridge",
  "虚拟隧道": "settings.lanLabelTunnel",
  "蓝牙网络": "settings.lanLabelBluetooth",
};

function localizeLanAdapterLabel(label: string): string {
  const key = LAN_LABEL_MAP[label];
  return key ? tGlobal(key) : label;
}

export type SettingsTab = "general" | "imports" | "lan" | "security" | "about";

const FALLBACK_APP_VERSION =
  typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.1.11";
const APP_BUILD_DATE =
  typeof __BUILD_DATE__ !== "undefined" ? __BUILD_DATE__ : "2026-12-30";

export interface HealthCheckTaskState {
  running: boolean;
  deep: boolean;
  cancelling: boolean;
  progress: HealthCheckProgress | null;
  startedAt: number | null;
  report: VaultHealthReport | null;
  msg: string | null;
  error: string | null;
}

export function formatEtaDuration(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return "--";
  const rounded = Math.ceil(secs);
  if (rounded < 60) return tGlobal("time.seconds", { n: rounded });
  const mins = Math.floor(rounded / 60);
  const remSecs = rounded % 60;
  if (mins < 60) {
    return remSecs > 0
      ? tGlobal("time.minutesSeconds", { m: mins, s: remSecs })
      : tGlobal("time.minutes", { n: mins });
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0
    ? tGlobal("time.hoursMinutes", { h: hrs, m: remMins })
    : tGlobal("time.hours", { h: hrs });
}

export function computeHealthCheckMetrics(
  progress: HealthCheckProgress | null,
  startedAt: number | null,
  fallbackDeep: boolean,
  nowMs = Date.now()
): {
  percent: number;
  phaseLabel: string;
  speedText: string | null;
  etaText: string | null;
} {
  const deep = progress?.deep ?? fallbackDeep;
  const phase = progress?.phase ?? "verifying";
  const phaseLabel =
    phase === "salvaging"
      ? tGlobal("settings.healthPhaseOrphans")
      : phase === "backups"
        ? tGlobal("settings.healthPhaseBackups")
        : phase === "cancelled"
          ? tGlobal("settings.healthPhaseCancelled")
          : phase === "done"
            ? tGlobal("settings.healthPhaseDone")
            : deep
              ? tGlobal("settings.healthPhaseDeep")
              : tGlobal("settings.healthPhaseQuick");

  if (!progress) {
    return { percent: 0, phaseLabel, speedText: null, etaText: null };
  }
  if (phase === "salvaging" || phase === "backups" || phase === "done") {
    return { percent: 100, phaseLabel, speedText: null, etaText: null };
  }

  let percent = 0;
  if (deep && progress.total_bytes > 0) {
    percent = Math.min(100, Math.max(0, (progress.processed_bytes / progress.total_bytes) * 100));
  } else if (progress.total_files > 0) {
    percent = Math.min(100, Math.max(0, (progress.completed_files / progress.total_files) * 100));
  }

  let speedText: string | null = null;
  let etaText: string | null = null;
  const elapsedSecs = startedAt ? (nowMs - startedAt) / 1000 : 0;

  if (phase === "verifying" && elapsedSecs >= 0.4) {
    if (deep && progress.processed_bytes > 0) {
      const bps = progress.processed_bytes / elapsedSecs;
      speedText = `${formatBytes(bps)}/s`;
      const remBytes = Math.max(0, progress.total_bytes - progress.processed_bytes);
      if (bps > 0 && remBytes > 0) {
        etaText = formatEtaDuration(remBytes / bps);
      }
    } else if (!deep && progress.completed_files >= 5) {
      const fps = progress.completed_files / elapsedSecs;
      speedText = tGlobal("settings.healthFilesPerSec", { n: Math.round(fps) });
      const remFiles = Math.max(0, progress.total_files - progress.completed_files);
      if (fps > 0 && remFiles > 0) {
        etaText = formatEtaDuration(remFiles / fps);
      }
    }
  }

  return { percent, phaseLabel, speedText, etaText };
}

export function summarizeHealthReport(report: VaultHealthReport): {
  msg: string | null;
  error: string | null;
  healthy: boolean;
} {
  const backupWarnings = report.backup_warnings ?? [];
  const indexBackupUpToDate =
    report.index_backup_up_to_date !== undefined
      ? report.index_backup_up_to_date
      : report.index_backup_count > 0;
  const backupsHealthy =
    report.meta_backup_ok &&
    indexBackupUpToDate &&
    report.index_backup_count > 0 &&
    backupWarnings.length === 0;
  const filesHealthy = report.missing_or_corrupt_files.length === 0;
  const modeLabel = report.deep_verified
    ? tGlobal("settings.healthModeDeep")
    : tGlobal("settings.healthModeQuick");

  if (report.salvaged_files > 0) {
    const thumbNote =
      (report.suspected_thumbnail_salvages ?? 0) > 0
        ? tGlobal("settings.healthSummaryThumbNote", {
            count: report.suspected_thumbnail_salvages,
          })
        : "";
    return {
      msg: tGlobal("settings.healthSummarySalvaged", {
        mode: modeLabel,
        count: report.salvaged_files,
        thumbNote,
      }),
      error: !backupsHealthy ? tGlobal("settings.healthSummaryBackupWarn") : null,
      healthy: filesHealthy && backupsHealthy,
    };
  }
  if (filesHealthy && backupsHealthy) {
    return {
      msg: tGlobal("settings.healthSummaryAllOk", { mode: modeLabel }),
      error: null,
      healthy: true,
    };
  }
  if (filesHealthy && !backupsHealthy) {
    return {
      msg: null,
      error: tGlobal("settings.healthSummaryBackupErr", {
        mode: modeLabel,
        head: report.meta_backup_ok
          ? tGlobal("settings.healthStatusOk")
          : tGlobal("settings.healthStatusMissing"),
        count: report.index_backup_count,
        stale: indexBackupUpToDate ? "" : tGlobal("settings.healthSummaryBackupStale"),
      }),
      healthy: false,
    };
  }
  return {
    msg: null,
    error: tGlobal("settings.healthSummaryCorrupt", {
      mode: modeLabel,
      count: report.missing_or_corrupt_files.length,
    }),
    healthy: false,
  };
}

interface SettingsPageProps {
  notices?: React.ReactNode;
  preferences?: PreferenceProps;
  update?: UpdateController;
  updateBlocked?: boolean;
  status: VaultStatus;
  themeMode: ThemeMode;
  tab: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  importing?: boolean;
  onViewImportReport?: () => void;
  healthCheckState?: HealthCheckTaskState;
  onStartHealthCheck?: (deep: boolean) => Promise<void>;
  onCancelHealthCheck?: () => Promise<void>;
  onThemeChange: (mode: ThemeMode) => void;
  onStatusUpdated: (st: VaultStatus) => void;
  onConfigUpdated?: (cfg: VaultConfig) => void;
  onLanStatusChanged?: (st: LanServerStatus) => void;
  onVaultRepaired?: () => Promise<void>;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  status,
  update,
  updateBlocked = false,
  themeMode,
  preferences,
  tab: activeTab,
  notices,
  onSelect,
  importing = false,
  onViewImportReport,
  healthCheckState,
  onStartHealthCheck,
  onCancelHealthCheck,
  onThemeChange,
  onStatusUpdated,
  onConfigUpdated,
  onLanStatusChanged,
  onVaultRepaired,
}) => {
  const { t, setLanguage } = useI18n();
  const { confirm } = useAppDialog();

  // App behavior settings (shared cleanly across General & LAN tabs without UI duplication)
  const [behaviorBusy, setBehaviorBusy] = useState(true);
  const [behavior, setBehavior] = useState<AppBehaviorSettings>({
    auto_start: false,
    auto_start_lan: false,
    close_to_tray: false,
  });

  // LAN WebUI state
  const [lanStatus, setLanStatus] = useState<LanServerStatus | null>(null);
  const [lanPort, setLanPort] = useState(String(status.config.lan_port));
  const [lanReadOnly, setLanReadOnly] = useState(status.config.lan_read_only);
  const [allowLanUnlock, setAllowLanUnlock] = useState(status.config.allow_lan_unlock);
  const [lanBusy, setLanBusy] = useState(false);
  const [kickingSessionId, setKickingSessionId] = useState<string | null>(null);
  const [copiedLanKey, setCopiedLanKey] = useState<string | null>(null);
  const [showOtherLanEndpoints, setShowOtherLanEndpoints] = useState(false);

  // About tab runtime metadata
  const [appVersion, setAppVersion] = useState<string>(FALLBACK_APP_VERSION);
  const [tauriVersion, setTauriVersion] = useState<string | null>(null);
  const [copiedAbout, setCopiedAbout] = useState(false);

  useEffect(() => {
    if (!vaultApi.isDesktop()) return;
    let cancelled = false;
    void import("@tauri-apps/api/app")
      .then(async ({ getVersion, getTauriVersion }) => {
        const [v, tv] = await Promise.all([
          getVersion().catch(() => FALLBACK_APP_VERSION),
          getTauriVersion().catch(() => null),
        ]);
        if (!cancelled) {
          if (v) setAppVersion(v);
          if (tv) setTauriVersion(tv);
        }
      })
      .catch(() => {
        // Fallback cleanly in test/browser environments
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Security & recovery state
  const [idleMins, setIdleMins] = useState(status.config.idle_lock_minutes);
  const [hintInput, setHintInput] = useState(status.password_hint ?? "");
  const [oldPwd, setOldPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [confirmPwd, setConfirmPwd] = useState("");
  const [generatedKey, setGeneratedKey] = useState<GeneratedRecoveryKey | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [localHealthReport, setLocalHealthReport] = useState<VaultHealthReport | null>(null);
  const [localHealthRunning, setLocalHealthRunning] = useState(false);
  const [localHealthDeep, setLocalHealthDeep] = useState(false);
  const [localHealthCancelling, setLocalHealthCancelling] = useState(false);
  const [localHealthProgress, setLocalHealthProgress] = useState<HealthCheckProgress | null>(null);
  const [localHealthStartedAt, setLocalHealthStartedAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const isLiftedHealthCheck = Boolean(healthCheckState && onStartHealthCheck);
  const healthRunning = isLiftedHealthCheck ? healthCheckState!.running : localHealthRunning;
  const healthDeep = isLiftedHealthCheck ? healthCheckState!.deep : localHealthDeep;
  const healthCancelling = isLiftedHealthCheck
    ? healthCheckState!.cancelling
    : localHealthCancelling;
  const healthProgress = isLiftedHealthCheck ? healthCheckState!.progress : localHealthProgress;
  const healthStartedAt = isLiftedHealthCheck ? healthCheckState!.startedAt : localHealthStartedAt;
  const healthReport = isLiftedHealthCheck ? healthCheckState!.report : localHealthReport;

  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const displayMsg = msg ?? (activeTab === "security" ? healthCheckState?.msg ?? null : null);
  const displayError = error ?? (activeTab === "security" ? healthCheckState?.error ?? null : null);

  const loadLanStatus = useCallback(async () => {
    try {
      const st = await vaultApi.getLanStatus();
      setLanStatus(st);
      onLanStatusChanged?.(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [onLanStatusChanged]);

  useEffect(() => {
    void loadLanStatus();
  }, [loadLanStatus]);

  useEffect(() => {
    let active = true;
    vaultApi.getAppBehaviorSettings()
      .then((res) => {
        if (active) setBehavior(res);
      })
      .catch(() => {
        if (active) setBehavior((prev) => ({ ...prev, startup_issue: "unavailable" }));
      })
      .finally(() => {
        if (active) setBehaviorBusy(false);
      });
    return () => { active = false; };
  }, []);

  // Periodically refresh online LAN session activity while the LAN tab is visible
  useEffect(() => {
    if (activeTab !== "lan") return;
    const timer = window.setInterval(() => {
      void loadLanStatus();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [activeTab, loadLanStatus]);

  useEffect(() => {
    setLanPort(String(status.config.lan_port));
    setLanReadOnly(status.config.lan_read_only);
    setAllowLanUnlock(status.config.allow_lan_unlock);
    setIdleMins(status.config.idle_lock_minutes);
  }, [
    status.config.lan_port,
    status.config.lan_read_only,
    status.config.allow_lan_unlock,
    status.config.idle_lock_minutes,
  ]);

  // Sidebar shortcuts and background reports can also change the selected tab.
  React.useLayoutEffect(() => {
    setError(null);
    setMsg(null);
  }, [activeTab]);

  // ---------------- General & Behavior Handlers ----------------
  const handleUpdateBehavior = async (
    change: AppBehaviorChange,
    successMsg: string
  ) => {
    setBehaviorBusy(true);
    setError(null);
    setMsg(null);
    try {
      const saved = await vaultApi.updateAppBehaviorSettings(change);
      setBehavior(saved);
      setMsg(successMsg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // Re-read the shortcut if it changed outside this window.
      if ("auto_start" in change) {
        const fresh = await vaultApi.getAppBehaviorSettings().catch(() => null);
        if (fresh) setBehavior(fresh);
      }
    } finally {
      setBehaviorBusy(false);
    }
  };

  const handleAutoStart = async (enabled: boolean) => {
    const replace = enabled && behavior.startup_issue === "other_copy";
    if (replace && !(await confirm({
      title: t("settings.startupReplaceTitle"),
      message: t("settings.startupReplaceBody"),
      confirmText: t("settings.startupReplace"),
    }))) return;
    await handleUpdateBehavior(
      { auto_start: replace ? "replace" : enabled ? "enable" : "disable" },
      enabled ? t("settings.autoStartOn") : t("settings.autoStartOff")
    );
  };

  const handleSwitchVault = async () => {
    if (importing) {
      setError(t("settings.errSwitchImport"));
      return;
    }
    if (healthRunning) {
      setError(t("settings.errSwitchHealth"));
      return;
    }
    const dir = await vaultApi.pickVaultDirectory();
    if (!dir) return;
    try {
      const st = await vaultApi.switchVaultDir(dir);
      onStatusUpdated(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // ---------------- LAN WebUI Handlers ----------------
  const copyLanText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLanKey(key);
      setTimeout(() => setCopiedLanKey(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const persistLanOptions = async (nextPort: number, nextRO: boolean, nextUnlock: boolean) => {
    const updated = await vaultApi.updateConfig({
      ...status.config,
      lan_port: nextPort,
      lan_read_only: nextRO,
      allow_lan_unlock: nextUnlock,
    });
    onConfigUpdated?.(updated);
    return updated;
  };

  const handleToggleLanServer = async () => {
    setLanBusy(true);
    setError(null);
    setMsg(null);
    try {
      if (lanStatus?.running) {
        const st = await vaultApi.stopLanServer();
        setLanStatus(st);
        onLanStatusChanged?.(st);
        setMsg(t("settings.lanStoppedMsg"));
      } else {
        const parsedPort = parseInt(lanPort, 10);
        if (isNaN(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
          throw new Error(t("settings.lanPortRangeErr"));
        }
        await persistLanOptions(parsedPort, lanReadOnly, allowLanUnlock);
        const st = await vaultApi.startLanServer(parsedPort);
        setLanStatus(st);
        onLanStatusChanged?.(st);
        setMsg(t("settings.lanStartedMsg", { port: st.port }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLanBusy(false);
    }
  };

  const handleLanPolicyToggle = async (nextRO: boolean, nextUnlock: boolean) => {
    setLanReadOnly(nextRO);
    setAllowLanUnlock(nextUnlock);
    setError(null);
    setMsg(null);
    try {
      const parsedPort = parseInt(lanPort, 10) || status.config.lan_port;
      await persistLanOptions(parsedPort, nextRO, nextUnlock);
      await loadLanStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRegenLanCert = async () => {
    const ok = await confirm({
      title: t("settings.regenCertTitle"),
      message: t("settings.regenCertMsg"),
      confirmText: t("settings.regenCertConfirm"),
      danger: true,
    });
    if (!ok) return;
    setLanBusy(true);
    setError(null);
    setMsg(null);
    try {
      const st = await vaultApi.regenerateLanCert();
      setLanStatus(st);
      onLanStatusChanged?.(st);
      setMsg(t("settings.regenCertDone"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLanBusy(false);
    }
  };

  const handleRevokeLanSessions = async () => {
    setLanBusy(true);
    setError(null);
    setMsg(null);
    try {
      const st = await vaultApi.revokeLanSessions();
      setLanStatus(st);
      onLanStatusChanged?.(st);
      setMsg(t("settings.kickedAllMsg"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLanBusy(false);
    }
  };

  const handleRevokeSingleLanSession = async (sess: LanSessionInfo) => {
    setKickingSessionId(sess.session_id);
    setError(null);
    setMsg(null);
    try {
      const st = await vaultApi.revokeLanSession(sess.session_id);
      setLanStatus(st);
      onLanStatusChanged?.(st);
      setMsg(t("settings.kickedOneMsg", { device: sess.device_label, ip: sess.client_ip }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setKickingSessionId(null);
    }
  };

  const formatLastSeenAgo = (secs: number): string => {
    if (secs < 10) return t("time.justActive");
    if (secs < 60) return t("time.secondsAgo", { n: secs });
    const mins = Math.floor(secs / 60);
    if (mins < 60) return t("time.minutesAgo", { n: mins });
    const hrs = Math.floor(mins / 60);
    return t("time.hoursAgo", { n: hrs });
  };

  // ---------------- Security & Recovery Handlers ----------------
  const handleSaveIdle = async (mins: number) => {
    setIdleMins(mins);
    setError(null);
    setMsg(null);
    try {
      const nextCfg: VaultConfig = { ...status.config, idle_lock_minutes: mins };
      await vaultApi.updateConfig(nextCfg);
      const refreshed = await vaultApi.getDesktopStatus();
      onStatusUpdated(refreshed);
      setMsg(t("settings.autoLockUpdated"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveHint = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setMsg(null);
    setBusy(true);
    try {
      const updated = await vaultApi.setPasswordHint(hintInput);
      onStatusUpdated(updated);
      setMsg(hintInput.trim() ? t("settings.hintSaved") : t("settings.hintCleared"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateRecovery = async () => {
    if (status.has_recovery_key) {
      const ok = await confirm({
        title: t("settings.regenRecoveryTitle"),
        message: t("settings.regenRecoveryMsg"),
        confirmText: t("settings.regenRecoveryConfirm"),
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      const gen = await vaultApi.generateRecoveryKey();
      setGeneratedKey(gen);
      const refreshed = await vaultApi.getDesktopStatus();
      onStatusUpdated(refreshed);
      setMsg(t("settings.recoveryGeneratedMsg"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeRecovery = async () => {
    const ok = await confirm({
      title: t("settings.revokeRecoveryTitle"),
      message: t("settings.revokeRecoveryMsg"),
      confirmText: t("settings.revokeRecoveryConfirm"),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      const updated = await vaultApi.revokeRecoveryKey();
      setGeneratedKey(null);
      onStatusUpdated(updated);
      setMsg(t("settings.recoveryRevokedMsg"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyRecovery = async () => {
    if (!generatedKey) return;
    try {
      await navigator.clipboard.writeText(generatedKey.recovery_key);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleExportRvkey = async () => {
    if (!generatedKey) return;
    try {
      const dest = await vaultApi.pickRecoveryKeyfileSavePath(
        `RustVault-${generatedKey.key_id}.rvkey`
      );
      if (!dest) return;
      await vaultApi.exportRecoveryKeyfile(dest, generatedKey.keyfile_json);
      setMsg(t("settings.rvkeyExportedMsg", { dest }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportPrintableTxt = async () => {
    if (!generatedKey) return;
    try {
      const dest = await vaultApi.pickRecoveryKeyfileSavePath(
        t("settings.recoveryCardFileName", { id: generatedKey.key_id })
      );
      if (!dest) return;
      const cardText = [
        "========================================================",
        t("settings.recoveryCardTitle"),
        "========================================================",
        t("settings.recoveryCardKeyId", { id: generatedKey.key_id }),
        t("settings.recoveryCardVaultId", { id: generatedKey.vault_id }),
        t("settings.recoveryCardCreated", { date: formatDate(generatedKey.created_at) }),
        "",
        t("settings.recoveryCardKeyHeader"),
        generatedKey.recovery_key,
        "",
        t("settings.recoveryCardUsageTitle"),
        t("settings.recoveryCardUsage1"),
        t("settings.recoveryCardUsage2"),
        t("settings.recoveryCardUsage3"),
        "========================================================",
        "",
      ].join("\r\n");
      await vaultApi.exportRecoveryKeyfile(dest, cardText);
      setMsg(t("settings.recoveryCardSavedMsg", { dest }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleChangePwd = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setMsg(null);
    if (Array.from(newPwd).length < 6) {
      setError(t("settings.errNewPwdLen"));
      return;
    }
    if (newPwd !== confirmPwd) {
      setError(t("settings.errNewPwdMismatch"));
      return;
    }
    setBusy(true);
    try {
      await vaultApi.changePassword(oldPwd, newPwd);
      setOldPwd("");
      setNewPwd("");
      setConfirmPwd("");
      setMsg(t("settings.pwdUpdated"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRunHealthCheck = async (deep = false) => {
    if (importing) {
      setError(t("settings.healthBlockedImportErr"));
      return;
    }
    if (healthRunning) return;
    setError(null);
    setMsg(null);
    if (isLiftedHealthCheck) {
      await onStartHealthCheck!(deep);
      return;
    }
    setLocalHealthRunning(true);
    setLocalHealthDeep(deep);
    setLocalHealthCancelling(false);
    setLocalHealthProgress(null);
    setLocalHealthStartedAt(Date.now());
    let unlisten: (() => void) | null = null;
    try {
      if (typeof vaultApi.onHealthCheckProgress === "function") {
        unlisten = await vaultApi.onHealthCheckProgress((p) => setLocalHealthProgress(p));
      }
      const report = await vaultApi.verifyAndSalvageVault(deep);
      setLocalHealthReport(report);
      const summary = summarizeHealthReport(report);
      if (summary.msg) setMsg(summary.msg);
      if (summary.error) setError(summary.error);
      if (report.salvaged_files > 0) {
        await onVaultRepaired?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      unlisten?.();
      setLocalHealthRunning(false);
      setLocalHealthCancelling(false);
      setLocalHealthProgress(null);
    }
  };

  const handleCancelHealthCheck = async () => {
    if (!healthRunning || healthCancelling) return;
    if (isLiftedHealthCheck && onCancelHealthCheck) {
      await onCancelHealthCheck();
      return;
    }
    setLocalHealthCancelling(true);
    try {
      await vaultApi.cancelHealthCheck?.();
    } catch {
      // ignore cancel race
    }
  };

  const tabs: Tab<SettingsTab>[] = [
    { id: "general", label: t("settings.tabGeneral"), icon: Settings },
    { id: "imports", label: t("imports.tab"), icon: FolderInput },
    { id: "lan", label: t("settings.tabLan"), icon: Wifi, badge: Boolean(lanStatus?.running), badgeTitle: t("settings.lanOnlineTitle") },
    { id: "security", label: t("settings.tabSecurity"), icon: ShieldCheck, badge: healthRunning },
    { id: "about", label: t("settings.tabAbout"), icon: Info, badge: !!update?.status.offer,
      badgeTitle: update?.status.offer && t("updates.available", { version: update.status.offer.version }) },
  ];

  const handleSelectLanguage = (nextPref: LanguagePref) => {
    setError(null);
    setLanguage(nextPref);
    const optName =
      nextPref === "system"
        ? tGlobal("lang.system")
        : LANGUAGE_OPTIONS.find((o) => o.value === nextPref)?.nativeLabel ?? nextPref;
    setMsg(tGlobal("lang.updated", { name: optName }));
  };

  return (
    <TabbedPage tabs={tabs} label={t("settings.tabsAria")} active={activeTab}
      onSelect={onSelect} busy={busy || lanBusy} notices={notices}>
        <div className="w-full max-w-4xl mx-auto space-y-6 [overflow-wrap:anywhere]">
          {status.backup_warning && (
            <div className="rounded-xl bg-amber-500/15 border border-amber-500/35 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
              <span>{t("settings.backupAlert", { warning: status.backup_warning })}</span>
            </div>
          )}
          {displayMsg && (
            <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3.5 py-2.5 text-xs text-emerald-300 flex items-start gap-2">
              <Check className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{displayMsg}</span>
            </div>
          )}
          {displayError && (
            <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-3.5 py-2.5 text-xs text-rose-300 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="select-text">{displayError}</span>
            </div>
          )}

          <ImportSettingsPanel active={activeTab === "imports"} onViewReport={onViewImportReport} />
          {/* ==================== TAB 1: GENERAL (Startup/Tray · Appearance · Language · Storage) ==================== */}
          {activeTab === "general" && (
            <>
              {/* 1. Startup & Window Close Behavior */}
              <div className="space-y-3">
                <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5">
                  <Power className="w-4 h-4 text-emerald-400" />
                  {t("settings.startupSection")}
                </div>

                {status.portable && (
                  <div className="flex items-center gap-3 rounded-xl bg-zinc-950/60 border border-zinc-800 p-3.5">
                    <img src={portableIcon} alt="" className="size-8 shrink-0" />
                    <div>
                      <div className="text-xs text-zinc-200 font-medium">{t("app.portable")}</div>
                      <p className="text-[11px] text-zinc-400 mt-0.5 leading-relaxed">{t("settings.portableDesc")}</p>
                    </div>
                  </div>
                )}
                <label className="flex items-start justify-between gap-4 rounded-xl bg-zinc-950/60 border border-zinc-800 p-3.5 cursor-pointer">
                  <div>
                    <div className="text-xs text-zinc-200 font-medium">
                      {t("settings.autoStartTitle")}
                    </div>
                    <div id="startup-description" className="text-[11px] text-zinc-400 mt-0.5 leading-relaxed">
                      {behavior.startup_issue ? (
                        <span className="text-amber-400">{t(startupIssues[behavior.startup_issue])}</span>
                      ) : t("settings.autoStartDesc")}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={behaviorBusy || (!!behavior.startup_issue && behavior.startup_issue !== "other_copy")}
                    aria-label={t("settings.autoStartTitle")}
                    aria-describedby="startup-description"
                    checked={behavior.auto_start}
                    onChange={(e) => void handleAutoStart(e.target.checked)}
                    className="mt-1 w-4 h-4 accent-emerald-500 shrink-0 cursor-pointer disabled:cursor-not-allowed"
                  />
                </label>

                <div className="space-y-2">
                  <div className="text-xs text-zinc-400">{t("settings.closeBehaviorLabel")}</div>
                  <div
                    role="radiogroup"
                    aria-label={t("settings.closeBehaviorAria")}
                    className="grid grid-cols-2 gap-2"
                  >
                    <button
                      type="button"
                      role="radio"
                      disabled={behaviorBusy}
                      aria-checked={!behavior.close_to_tray}
                      onClick={() =>
                        handleUpdateBehavior(
                          { close_to_tray: false },
                          t("settings.closeExitMsg")
                        )
                      }
                      className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                        !behavior.close_to_tray
                          ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-200"
                          : "bg-zinc-950/70 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      <div className="text-xs font-medium flex items-center gap-1.5">
                        <LogOut className="w-3.5 h-3.5 shrink-0" />
                        {t("settings.closeExitTitle")}
                      </div>
                      <div className="text-[11px] text-zinc-500 mt-1 leading-snug">
                        {t("settings.closeExitDesc")}
                      </div>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      disabled={behaviorBusy}
                      aria-checked={behavior.close_to_tray}
                      onClick={() =>
                        handleUpdateBehavior(
                          { close_to_tray: true },
                          t("settings.closeTrayMsg")
                        )
                      }
                      className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                        behavior.close_to_tray
                          ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-200"
                          : "bg-zinc-950/70 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      <div className="text-xs font-medium flex items-center gap-1.5">
                        <Minimize2 className="w-3.5 h-3.5 shrink-0" />
                        {t("settings.closeTrayTitle")}
                      </div>
                      <div className="text-[11px] text-zinc-500 mt-1 leading-snug">
                        {t("settings.closeTrayDesc")}
                      </div>
                    </button>
                  </div>
                </div>
              </div>

              {/* 2. Appearance / Theme */}
              <div className="pt-4 border-t border-zinc-800">
                <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5 mb-2.5">
                  <Monitor className="w-4 h-4 text-emerald-400" />
                  {t("theme.ariaLabel")}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { val: "system" as ThemeMode, label: t("theme.system"), icon: Monitor },
                      { val: "light" as ThemeMode, label: t("theme.light"), icon: Sun },
                      { val: "dark" as ThemeMode, label: t("theme.dark"), icon: Moon },
                    ] as const
                  ).map((opt) => {
                    const Icon = opt.icon;
                    const active = themeMode === opt.val;
                    return (
                      <button
                        key={opt.val}
                        type="button"
                        onClick={() => onThemeChange(opt.val)}
                        className={`py-2 px-3 rounded-xl text-xs font-medium border flex items-center justify-center gap-1.5 transition cursor-pointer ${
                          active
                            ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                            : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 3. Display Language (scalable dropdown driven by LANGUAGE_OPTIONS) */}
              <div className="pt-4 border-t border-zinc-800">
                <div className="flex flex-col @min-[560px]:flex-row @min-[560px]:items-center @min-[560px]:justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5">
                      <Globe className="w-4 h-4 text-emerald-400 shrink-0" />
                      {t("lang.sectionTitle")}
                    </div>
                    <p className="text-[11px] text-zinc-500 mt-1 leading-relaxed">
                      {t("lang.description")}
                    </p>
                  </div>
                  <LanguageSelector
                    variant="field"
                    includeSystem
                    onChange={handleSelectLanguage}
                    testId="settings-language-selector"
                    className="shrink-0"
                  />
                </div>
              </div>

              {preferences && (
                <div className="pt-4 border-t border-zinc-800">
                  <BrowsingPreferences {...preferences} />
                </div>
              )}

              {/* 4. Vault Storage Path */}
              <div className="pt-4 border-t border-zinc-800 space-y-2">
                <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5">
                  <FolderOpen className="w-4 h-4 text-emerald-400" />
                  {t("settings.vaultDirSection")}
                </div>
                <div className="flex items-center justify-between gap-2 rounded-xl bg-zinc-950 border border-zinc-800 px-3.5 py-2.5">
                  <code className="text-xs text-zinc-400 font-mono truncate" title={status.vault_dir}>{status.vault_dir}</code>
                  <button
                    type="button"
                    disabled={importing || healthRunning || busy}
                    onClick={handleSwitchVault}
                    title={
                      importing
                        ? t("settings.switchDirBlockedImport")
                        : healthRunning
                          ? t("settings.switchDirBlockedHealth")
                          : t("settings.switchDirTitle")
                    }
                    className="shrink-0 px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-45 disabled:cursor-not-allowed text-xs text-zinc-200 cursor-pointer"
                  >
                    {t("settings.switchDirBtn")}
                  </button>
                </div>
                {status.portable && status.external_vault && (
                  <p className="text-xs leading-relaxed text-zinc-400">{t("app.portableExternal")}</p>
                )}
                {(importing || healthRunning) && (
                  <p className="text-[11px] text-amber-300/90 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {importing
                      ? t("settings.switchDirHintImport")
                      : t("settings.switchDirHintHealth")}
                  </p>
                )}
              </div>
            </>
          )}

          {/* ==================== TAB 2: LAN WEBUI (Service · Policy · TLS Cert) ==================== */}
          {activeTab === "lan" && (
            <div className="space-y-5">
              {/* 1. Service Status, Port, URLs & Active Sessions */}
              <div className="space-y-3">
                <div className="rounded-xl bg-zinc-950/70 border border-zinc-800 p-4 flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                        lanStatus?.running
                          ? "bg-emerald-500/15 text-emerald-400 border border-emerald-500/30"
                          : "bg-zinc-800 text-zinc-400 border border-zinc-700"
                      }`}
                    >
                      {lanStatus?.running ? (
                        <Wifi className="w-4 h-4" />
                      ) : (
                        <WifiOff className="w-4 h-4" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-zinc-100 flex items-center gap-2">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            lanStatus?.running
                              ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]"
                              : "bg-zinc-600"
                          }`}
                        />
                        <span className="truncate">
                          {lanStatus?.running
                            ? t("settings.lanRunning", { port: lanStatus.port })
                            : t("settings.lanStopped")}
                        </span>
                      </div>
                      <div className="text-xs text-zinc-500 mt-0.5">
                        {t("settings.lanSessionsSummary", {
                          count: lanStatus?.active_sessions ?? 0,
                        })}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {!lanStatus?.running && (
                      <input
                        type="number"
                        aria-label={t("settings.lanPortAria")}
                        min={1024}
                        max={65535}
                        value={lanPort}
                        onChange={(e) => setLanPort(e.target.value)}
                        className="w-20 rounded-lg bg-zinc-900 border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-100 font-mono outline-none focus:border-emerald-500"
                        placeholder="8443"
                      />
                    )}
                    <button
                      type="button"
                      disabled={lanBusy}
                      onClick={handleToggleLanServer}
                      className={`px-3.5 py-2 rounded-xl text-xs font-medium transition cursor-pointer disabled:opacity-50 whitespace-nowrap ${
                        lanStatus?.running
                          ? "bg-rose-600/90 hover:bg-rose-500 text-white"
                          : "bg-emerald-600 hover:bg-emerald-500 text-white"
                      }`}
                    >
                      {lanBusy
                        ? t("settings.lanBusy")
                        : lanStatus?.running
                          ? t("settings.lanStop")
                          : t("settings.lanStart")}
                    </button>
                  </div>
                </div>

                {lanStatus?.running && (lanStatus.urls.length > 0 || (lanStatus.endpoints?.length ?? 0) > 0) && (() => {
                  const allEndpoints: LanEndpointInfo[] =
                    lanStatus.endpoints && lanStatus.endpoints.length > 0
                      ? lanStatus.endpoints
                      : lanStatus.urls.map((url, idx) => {
                          const isLoopback = url.includes("127.0.0.1") || url.includes("localhost");
                          return {
                            url,
                            ip: url.replace(/^https?:\/\//, "").replace(/:\d+$/, ""),
                            interface_name: isLoopback ? "Loopback" : "",
                            kind: isLoopback ? "loopback" : "lan",
                            label: isLoopback ? "本机回环" : "局域网",
                            recommended: !isLoopback && idx === 0,
                          };
                        });
                  const realLanEndpoints = allEndpoints.filter((ep) => ep.kind === "lan");
                  const primaryEndpoints =
                    realLanEndpoints.length > 0 ? realLanEndpoints : allEndpoints;
                  const secondaryEndpoints =
                    realLanEndpoints.length > 0
                      ? allEndpoints.filter((ep) => ep.kind !== "lan")
                      : [];

                  const formatAdapterMeta = (ep: LanEndpointInfo) => {
                    const localizedLabel = localizeLanAdapterLabel(ep.label);
                    const iface = ep.interface_name.trim();
                    if (!iface || iface.toLowerCase() === localizedLabel.toLowerCase()) {
                      return localizedLabel;
                    }
                    return `${localizedLabel} · ${iface}`;
                  };

                  const renderEndpointRow = (ep: LanEndpointInfo, secondary = false) => (
                    <div
                      key={ep.url}
                      data-testid={secondary ? "lan-secondary-endpoint" : "lan-primary-endpoint"}
                      className={`rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-2.5 ${
                        ep.recommended
                          ? "bg-emerald-500/[0.06] border-emerald-500/30"
                          : secondary
                            ? "bg-zinc-950/60 border-zinc-800/80"
                            : "bg-zinc-950 border-zinc-800"
                      }`}
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center flex-wrap gap-1.5">
                          <code
                            className={`text-xs font-mono break-all ${
                              secondary ? "text-zinc-300" : "text-emerald-300 font-medium"
                            }`}
                          >
                            {ep.url}
                          </code>
                          {ep.recommended && (
                            <span className="px-1.5 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-medium text-emerald-300 leading-none">
                              {t("settings.lanRecommended")}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate">
                          {formatAdapterMeta(ep)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyLanText(ep.url, ep.url)}
                        className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 transition cursor-pointer"
                      >
                        {copiedLanKey === ep.url ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                            {t("common.copied")}
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            {t("common.copy")}
                          </>
                        )}
                      </button>
                    </div>
                  );

                  return (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-xs font-medium text-zinc-400">
                          {t("settings.lanAddresses")}
                        </div>
                        {realLanEndpoints.length > 0 && (
                          <span className="text-[11px] text-zinc-500">
                            {t("settings.lanAddressesHint")}
                          </span>
                        )}
                      </div>
                      <div className="space-y-1.5">
                        {primaryEndpoints.map((ep) => renderEndpointRow(ep, false))}
                      </div>

                      {secondaryEndpoints.length > 0 && (
                        <div className="pt-0.5">
                          <button
                            type="button"
                            data-testid="lan-other-endpoints-toggle"
                            aria-expanded={showOtherLanEndpoints}
                            onClick={() => setShowOtherLanEndpoints((v) => !v)}
                            className="w-full px-3 py-2 rounded-xl bg-zinc-950/50 hover:bg-zinc-900/80 border border-zinc-800/80 flex items-center justify-between gap-2 text-[11px] text-zinc-400 hover:text-zinc-200 transition cursor-pointer"
                          >
                            <span>
                              {t("settings.lanSecondaryToggle", {
                                count: secondaryEndpoints.length,
                              })}
                            </span>
                            <ChevronDown
                              className={`w-3.5 h-3.5 transition-transform duration-200 ${
                                showOtherLanEndpoints ? "rotate-180" : ""
                              }`}
                            />
                          </button>
                          {showOtherLanEndpoints && (
                            <div
                              data-testid="lan-secondary-endpoints-list"
                              className="mt-1.5 space-y-1.5"
                            >
                              {secondaryEndpoints.map((ep) => renderEndpointRow(ep, true))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Online LAN Sessions Detailed List & Single/Batch Kick */}
                {(lanStatus?.running || (lanStatus?.active_sessions ?? 0) > 0) && (() => {
                  const sessions = lanStatus?.sessions ?? [];
                  const totalOnline = Math.max(lanStatus?.active_sessions ?? 0, sessions.length);
                  return (
                    <div
                      data-testid="lan-sessions-panel"
                      className="rounded-xl bg-zinc-950/70 border border-zinc-800 p-3.5 space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-xs font-medium text-zinc-200 flex items-center gap-2">
                          <span>{t("settings.sessionsTitle")}</span>
                          <span className="px-1.5 py-0.5 rounded-md bg-zinc-900 border border-zinc-800 font-mono text-[11px] text-emerald-300">
                            {totalOnline}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            aria-label={t("settings.sessionsRefreshAria")}
                            disabled={lanBusy}
                            onClick={() => void loadLanStatus()}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-[11px] text-zinc-300 transition cursor-pointer disabled:opacity-50"
                            title={t("settings.sessionsRefreshTitle")}
                          >
                            <RefreshCw className="w-3 h-3" />
                            {t("common.refresh")}
                          </button>
                          {totalOnline > 0 && (
                            <button
                              type="button"
                              disabled={lanBusy}
                              onClick={handleRevokeLanSessions}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-[11px] text-rose-300 font-medium transition cursor-pointer disabled:opacity-50"
                            >
                              <LogOut className="w-3 h-3" />
                              {t("settings.kickAll", { count: totalOnline })}
                            </button>
                          )}
                        </div>
                      </div>

                      {sessions.length === 0 ? (
                        <div className="text-[11px] text-zinc-500 py-2 text-center rounded-lg bg-zinc-900/50 border border-dashed border-zinc-800/80">
                          {totalOnline > 0
                            ? t("settings.sessionsClickRefresh", { count: totalOnline })
                            : t("settings.sessionsEmpty")}
                        </div>
                      ) : (
                        <div className="space-y-2 max-h-52 overflow-y-auto pr-0.5">
                          {sessions.map((sess) => {
                            const DeviceIcon =
                              sess.device_kind === "mobile"
                                ? Smartphone
                                : sess.device_kind === "tablet"
                                  ? Tablet
                                  : sess.device_kind === "desktop"
                                    ? Monitor
                                    : Globe;
                            const kicking = kickingSessionId === sess.session_id;
                            return (
                              <div
                                key={sess.session_id}
                                data-testid={`lan-session-row-${sess.session_id}`}
                                className="rounded-lg bg-zinc-900/85 border border-zinc-800/90 px-3 py-2.5 flex items-start justify-between gap-3"
                              >
                                <div className="flex items-start gap-2.5 min-w-0">
                                  <div className="w-7 h-7 rounded-lg bg-emerald-500/10 border border-emerald-500/25 text-emerald-400 flex items-center justify-center shrink-0 mt-0.5">
                                    <DeviceIcon className="w-3.5 h-3.5" />
                                  </div>
                                  <div className="min-w-0 space-y-1">
                                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                      <span className="font-medium text-zinc-100 truncate">
                                        {sess.device_label}
                                      </span>
                                      <code className="px-1.5 py-0.5 rounded bg-zinc-950 border border-zinc-800 text-[10px] font-mono text-emerald-300">
                                        {sess.client_ip}
                                      </code>
                                      <span className="px-1.5 py-0.5 rounded bg-zinc-800/90 text-[10px] text-zinc-300">
                                        {sess.auth_mode}
                                      </span>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-zinc-400">
                                      <span className="font-mono text-zinc-500">{sess.session_id}</span>
                                      <span>
                                        {t("settings.sessionLoginAt", {
                                          date: formatDate(sess.created_at),
                                        })}
                                      </span>
                                      <span className="text-emerald-400/90">
                                        {formatLastSeenAgo(sess.last_seen_secs_ago)}
                                      </span>
                                      <span>
                                        {t("settings.sessionReqCount", {
                                          count: sess.request_count,
                                        })}
                                      </span>
                                    </div>
                                    {sess.user_agent && (
                                      <div
                                        className="text-[10px] text-zinc-500 font-mono truncate max-w-[330px]"
                                        title={sess.user_agent}
                                      >
                                        UA: {sess.user_agent}
                                      </div>
                                    )}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  disabled={kicking || lanBusy}
                                  aria-label={t("settings.kickAria", { id: sess.session_id })}
                                  onClick={() => void handleRevokeSingleLanSession(sess)}
                                  className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-rose-500/20 border border-zinc-700/80 hover:border-rose-500/40 text-[11px] font-medium text-zinc-300 hover:text-rose-300 transition cursor-pointer disabled:opacity-50"
                                  title={t("settings.kickTitle", {
                                    device: sess.device_label,
                                    ip: sess.client_ip,
                                  })}
                                >
                                  <LogOut className="w-3 h-3" />
                                  {kicking ? t("settings.kicking") : t("settings.kick")}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>

              {/* 2. Startup & Access Policies (Single Source of Truth for auto_start_lan) */}
              <div className="space-y-2.5 pt-4 border-t border-zinc-800">
                <div className="text-xs font-medium text-zinc-200">
                  {t("settings.lanPolicyTitle")}
                </div>

                <label className="flex items-start justify-between gap-4 rounded-xl bg-zinc-950/60 border border-zinc-800 p-3.5 cursor-pointer">
                  <div>
                    <div className="text-xs text-zinc-200 font-medium">
                      {t("settings.lanAutoStartTitle")}
                    </div>
                    <div className="text-[11px] text-zinc-500 mt-0.5 leading-relaxed">
                      {t("settings.lanAutoStartDesc", { port: status.config.lan_port })}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={behaviorBusy}
                    aria-label={t("settings.lanAutoStartTitle")}
                    checked={behavior.auto_start_lan}
                    onChange={(e) =>
                      handleUpdateBehavior(
                        { auto_start_lan: e.target.checked },
                        e.target.checked
                          ? t("settings.lanAutoStartOn")
                          : t("settings.lanAutoStartOff")
                      )
                    }
                    className="mt-1 w-4 h-4 accent-emerald-500 shrink-0 cursor-pointer"
                  />
                </label>

                <label className="flex items-start justify-between gap-4 rounded-xl bg-zinc-950/60 border border-zinc-800 p-3.5 cursor-pointer">
                  <div>
                    <div className="text-xs text-zinc-200 font-medium">
                      {t("settings.lanReadOnlyTitle")}
                    </div>
                    <div className="text-[11px] text-zinc-500 mt-0.5 leading-relaxed">
                      {t("settings.lanReadOnlyDesc")}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={lanReadOnly}
                    onChange={(e) => handleLanPolicyToggle(e.target.checked, allowLanUnlock)}
                    className="mt-1 w-4 h-4 accent-emerald-500 shrink-0 cursor-pointer"
                  />
                </label>

                <label className="flex items-start justify-between gap-4 rounded-xl bg-zinc-950/60 border border-zinc-800 p-3.5 cursor-pointer">
                  <div>
                    <div className="text-xs text-zinc-200 font-medium">
                      {t("settings.lanRemoteUnlockTitle")}
                    </div>
                    <div className="text-[11px] text-zinc-500 mt-0.5 leading-relaxed">
                      {t("settings.lanRemoteUnlockDesc")}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={allowLanUnlock}
                    onChange={(e) => handleLanPolicyToggle(lanReadOnly, e.target.checked)}
                    className="mt-1 w-4 h-4 accent-emerald-500 shrink-0 cursor-pointer"
                  />
                </label>
              </div>

              {/* 3. TLS Certificate Fingerprint */}
              {lanStatus?.cert_fingerprint_sha256 && (
                <div className="pt-4 border-t border-zinc-800">
                  <div className="rounded-xl bg-zinc-950/70 border border-zinc-800 p-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-medium text-zinc-300 flex items-center gap-1.5">
                        <ShieldCheck className="w-4 h-4 text-emerald-400" />
                        {t("settings.tlsFingerprint")}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => copyLanText("fp", lanStatus.cert_fingerprint_sha256!)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-300 cursor-pointer"
                        >
                          {copiedLanKey === "fp" ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          {copiedLanKey === "fp" ? t("common.copied") : t("common.copy")}
                        </button>
                        <button
                          type="button"
                          disabled={lanBusy}
                          onClick={handleRegenLanCert}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-300 cursor-pointer"
                          title={t("settings.regenCertTooltip")}
                        >
                          <RefreshCw className="w-3 h-3" />
                          {t("settings.regenCertConfirm")}
                        </button>
                      </div>
                    </div>
                    <div className="font-mono text-[11px] text-zinc-400 break-all bg-zinc-900 rounded-lg p-2.5 border border-zinc-800/80 select-text">
                      {lanStatus.cert_fingerprint_sha256}
                    </div>
                    <p className="text-[11px] text-zinc-500 flex items-start gap-1.5 leading-relaxed">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                      <span>{t("settings.tlsHint")}</span>
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ==================== TAB 3: SECURITY & RECOVERY ==================== */}
          {activeTab === "security" && (
            <>
              {/* 1. Idle Auto-lock */}
              <div>
                <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5 mb-2.5">
                  <Clock className="w-4 h-4 text-emerald-400" />
                  {t("settings.autoLockSection")}
                </div>
                <div className="grid grid-cols-5 gap-2">
                  {[
                    { label: t("time.minutes", { n: 5 }), val: 5 },
                    { label: t("time.minutes", { n: 15 }), val: 15 },
                    { label: t("time.minutes", { n: 30 }), val: 30 },
                    { label: t("time.minutes", { n: 60 }), val: 60 },
                    { label: t("common.disabled"), val: 0 },
                  ].map((opt) => (
                    <button
                      key={opt.val}
                      type="button"
                      onClick={() => handleSaveIdle(opt.val)}
                      className={`py-2 rounded-xl text-xs font-medium border transition cursor-pointer ${
                        idleMins === opt.val
                          ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                          : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 2. Master Password & Hint (grouped cleanly together) */}
              <div className="pt-4 border-t border-zinc-800 space-y-4">
                <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5">
                  <KeyRound className="w-4 h-4 text-emerald-400" />
                  {t("settings.passwordSection")}
                </div>

                <form
                  onSubmit={handleSaveHint}
                  className="rounded-xl bg-zinc-950/60 border border-zinc-800 p-3.5 space-y-2"
                >
                  <div className="text-[11px] text-zinc-400">{t("settings.hintLabel")}</div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      maxLength={120}
                      value={hintInput}
                      onChange={(e) => setHintInput(e.target.value)}
                      placeholder={t("settings.hintPlaceholder")}
                      className="flex-1 rounded-xl bg-zinc-900 border border-zinc-800 focus:border-emerald-500/60 outline-none px-3 py-2 text-xs text-zinc-100"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-xs font-medium text-zinc-100 cursor-pointer shrink-0"
                    >
                      {t("settings.saveHint")}
                    </button>
                  </div>
                </form>

                <form
                  onSubmit={handleChangePwd}
                  className="rounded-xl bg-zinc-950/60 border border-zinc-800 p-3.5 space-y-2.5"
                >
                  <div className="text-[11px] text-zinc-400">{t("settings.changePwdDesc")}</div>
                  <input
                    type="password"
                    value={oldPwd}
                    onChange={(e) => setOldPwd(e.target.value)}
                    placeholder={t("settings.currentPwdPlaceholder")}
                    className="w-full rounded-xl bg-zinc-900 border border-zinc-800 focus:border-emerald-500/60 outline-none px-3 py-2 text-xs text-zinc-100"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="password"
                      value={newPwd}
                      onChange={(e) => setNewPwd(e.target.value)}
                      placeholder={t("settings.newPwdPlaceholder")}
                      className="w-full rounded-xl bg-zinc-900 border border-zinc-800 focus:border-emerald-500/60 outline-none px-3 py-2 text-xs text-zinc-100"
                    />
                    <input
                      type="password"
                      value={confirmPwd}
                      onChange={(e) => setConfirmPwd(e.target.value)}
                      placeholder={t("settings.confirmNewPwdPlaceholder")}
                      className="w-full rounded-xl bg-zinc-900 border border-zinc-800 focus:border-emerald-500/60 outline-none px-3 py-2 text-xs text-zinc-100"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-xs font-medium text-zinc-100 cursor-pointer"
                  >
                    {busy ? t("settings.changePwdBusy") : t("settings.changePwdBtn")}
                  </button>
                </form>
              </div>

              {/* 3. Offline Recovery Key */}
              <div className="space-y-3 pt-4 border-t border-zinc-800">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5">
                    <LifeBuoy className="w-4 h-4 text-emerald-400" />
                    {t("settings.recoverySection")}
                  </div>
                  {status.has_recovery_key ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                      <ShieldCheck className="w-3 h-3" />
                      {t("settings.recoveryEnabledBadge", { id: status.recovery_key_id })}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-amber-500/15 text-amber-300 border border-amber-500/30">
                      {t("settings.recoveryNotConfigured")}
                    </span>
                  )}
                </div>

                <div className="rounded-xl bg-zinc-950/70 border border-zinc-800 p-4 space-y-3">
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    {t("settings.recoveryDesc1")}
                    <code className="text-emerald-300">.rvkey</code>
                    {t("settings.recoveryDesc2")}
                    <code className="text-zinc-300">vault.meta.json</code>
                    {t("settings.recoveryDesc3")}
                    <code className="text-emerald-300">.rvkey</code>
                    {t("settings.recoveryDesc4")}
                  </p>

                  {status.has_recovery_key && status.recovery_created_at && !generatedKey && (
                    <div className="text-[11px] text-zinc-500">
                      {t("settings.recoveryCurrentKey")}
                      <code className="text-zinc-300 font-mono">{status.recovery_key_id}</code>
                      {t("settings.recoveryCreatedAt", {
                        date: formatDate(status.recovery_created_at),
                      })}
                    </div>
                  )}

                  {generatedKey && (
                    <div className="rounded-xl bg-emerald-950/35 border border-emerald-500/35 p-4 space-y-3">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-emerald-300 font-medium">
                          {t("settings.recoveryOnceWarning")}
                        </span>
                        <code className="font-mono text-[11px] text-emerald-200/80">
                          {generatedKey.key_id}
                        </code>
                      </div>
                      <div className="rounded-lg bg-zinc-950 border border-emerald-500/25 p-3 font-mono text-xs text-emerald-200 tracking-wider break-all select-text leading-relaxed">
                        {generatedKey.recovery_key}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={handleCopyRecovery}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-100 cursor-pointer"
                        >
                          {copiedKey ? (
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                          {copiedKey ? t("common.copied") : t("settings.copyRecoveryKey")}
                        </button>
                        <button
                          type="button"
                          onClick={handleExportRvkey}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          {t("settings.exportRvkey")}
                        </button>
                        <button
                          type="button"
                          onClick={handleExportPrintableTxt}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 cursor-pointer"
                        >
                          <FileText className="w-3.5 h-3.5" />
                          {t("settings.exportRecoveryCard")}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleGenerateRecovery}
                      className="px-3.5 py-2 rounded-xl bg-emerald-600/90 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white transition cursor-pointer"
                    >
                      {status.has_recovery_key
                        ? t("settings.regenRecoveryBtn")
                        : t("settings.genRecoveryBtn")}
                    </button>
                    {status.has_recovery_key && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={handleRevokeRecovery}
                        className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-zinc-800 hover:bg-rose-500/20 text-xs text-zinc-400 hover:text-rose-300 transition cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        {t("settings.revokeBtn")}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* 4. Integrity Check & Orphan Salvage */}
              <div className="pt-4 border-t border-zinc-800 space-y-3">
                <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5">
                  <Activity className="w-4 h-4 text-emerald-400" />
                  {t("settings.healthSection")}
                </div>
                <div className="rounded-xl bg-zinc-950/70 border border-zinc-800 p-4 space-y-3">
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    {t("settings.healthDesc1")}
                    <code className="text-zinc-300">.meta_backups/</code>
                    {t("settings.healthDesc2")}
                    <code className="text-zinc-300">.vblob</code>
                    {t("settings.healthDesc3")}
                  </p>

                  {importing && (
                    <div className="rounded-lg bg-amber-500/15 border border-amber-500/30 px-3 py-2 text-[11px] text-amber-200 flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
                      {t("settings.healthBlockedImport")}
                    </div>
                  )}

                  {healthRunning && (() => {
                    const metrics = computeHealthCheckMetrics(
                      healthProgress,
                      healthStartedAt,
                      healthDeep
                    );
                    const pctText = `${metrics.percent.toFixed(1)}%`;
                    return (
                      <div
                        data-testid="settings-health-progress"
                        className="rounded-xl bg-zinc-900/95 border border-emerald-500/35 p-3.5 space-y-2.5"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="flex items-center gap-2 font-medium text-emerald-300 min-w-0">
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                            <span className="truncate">
                              {healthCancelling
                                ? t("settings.healthCancellingSafe")
                                : metrics.phaseLabel}
                            </span>
                          </span>
                          <span className="font-mono text-emerald-200 font-semibold shrink-0">
                            {pctText}
                          </span>
                        </div>

                        <div className="w-full h-2 rounded-full bg-zinc-950 border border-zinc-800 overflow-hidden">
                          <div
                            className="h-full bg-emerald-500 transition-[width] duration-150 ease-out"
                            style={{ width: `${Math.min(100, Math.max(2, metrics.percent))}%` }}
                          />
                        </div>

                        <div className="grid grid-cols-2 @min-[560px]:grid-cols-3 gap-2 text-[11px]">
                          <div className="rounded-lg bg-zinc-950/75 border border-zinc-800/80 px-2.5 py-1.5">
                            <div className="text-zinc-500">{t("settings.healthFileProgress")}</div>
                            <div className="font-mono text-zinc-200 mt-0.5">
                              {healthProgress
                                ? `${healthProgress.completed_files} / ${healthProgress.total_files}`
                                : t("settings.healthPreparing")}
                            </div>
                          </div>
                          <div className="rounded-lg bg-zinc-950/75 border border-zinc-800/80 px-2.5 py-1.5">
                            <div className="text-zinc-500">{t("settings.healthDataVolume")}</div>
                            <div className="font-mono text-zinc-200 mt-0.5 truncate">
                              {healthProgress && healthProgress.total_bytes > 0
                                ? `${formatBytes(healthProgress.processed_bytes)} / ${formatBytes(healthProgress.total_bytes)}`
                                : t("settings.healthCalculating")}
                            </div>
                          </div>
                          <div className="col-span-2 @min-[560px]:col-span-1 rounded-lg bg-zinc-950/75 border border-zinc-800/80 px-2.5 py-1.5">
                            <div className="text-zinc-500">{t("settings.healthRateEta")}</div>
                            <div className="font-mono text-emerald-300 mt-0.5 truncate">
                              {metrics.speedText
                                ? `${metrics.speedText}${
                                    metrics.etaText
                                      ? t("banner.etaLeft", { eta: metrics.etaText })
                                      : ""
                                  }`
                                : t("settings.healthEstimating")}
                            </div>
                          </div>
                        </div>

                        {healthProgress?.current_name && (
                          <div className="text-[11px] text-zinc-400 flex items-center justify-between gap-2">
                            <span className="truncate font-mono" title={healthProgress.current_name}>
                              {t("settings.healthCurrent", { name: healthProgress.current_name })}
                            </span>
                            {healthProgress.corrupt_count > 0 && (
                              <span className="shrink-0 text-rose-300 font-medium">
                                {t("settings.healthCorruptFound", {
                                  count: healthProgress.corrupt_count,
                                })}
                              </span>
                            )}
                          </div>
                        )}

                        <div className="flex items-center justify-between gap-2 pt-1 border-t border-zinc-800/80">
                          <span className="text-[11px] text-zinc-500 leading-snug">
                            {t("settings.healthBgHint")}
                          </span>
                          <button
                            type="button"
                            disabled={healthCancelling}
                            onClick={() => void handleCancelHealthCheck()}
                            className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-[11px] font-medium text-rose-300 transition cursor-pointer disabled:opacity-50"
                          >
                            <Square className="w-3 h-3 fill-current" />
                            {healthCancelling ? t("banner.cancelling") : t("settings.healthCancelBtn")}
                          </button>
                        </div>
                      </div>
                    );
                  })()}

                  {!healthRunning && healthReport && (() => {
                    const indexUpToDate =
                      healthReport.index_backup_up_to_date !== undefined
                        ? healthReport.index_backup_up_to_date
                        : healthReport.index_backup_count > 0;
                    const backupOk =
                      healthReport.meta_backup_ok &&
                      indexUpToDate &&
                      healthReport.index_backup_count > 0 &&
                      (healthReport.backup_warnings?.length ?? 0) === 0;
                    return (
                      <div className="rounded-lg bg-zinc-900 border border-zinc-800 p-3 text-xs space-y-1.5">
                        <div className="flex justify-between text-zinc-400">
                          <span>{t("settings.healthModeLabel")}</span>
                          <span className="font-mono text-zinc-200">
                            {healthReport.deep_verified
                              ? t("settings.healthModeDeep")
                              : t("settings.healthModeQuick")}
                          </span>
                        </div>
                        <div className="flex justify-between text-zinc-300">
                          <span>{t("settings.healthBlobHealth")}</span>
                          <span
                            className={`font-mono ${
                              healthReport.missing_or_corrupt_files.length === 0
                                ? "text-emerald-300"
                                : "text-rose-300"
                            }`}
                          >
                            {t("settings.healthHealthyRatio", {
                              ok: healthReport.healthy_files,
                              total: healthReport.total_indexed_files,
                            })}
                          </span>
                        </div>
                        <div className="flex justify-between text-zinc-400">
                          <span>{t("settings.healthMetaBackup")}</span>
                          <span className={`font-mono ${backupOk ? "text-emerald-300" : "text-amber-300"}`}>
                            {t("settings.healthMetaBackupVal", {
                              head: healthReport.meta_backup_ok
                                ? t("settings.healthStatusOk")
                                : t("settings.healthStatusMissing"),
                              count: healthReport.index_backup_count,
                              stale: !indexUpToDate ? t("settings.healthStale") : "",
                            })}
                          </span>
                        </div>
                        {healthReport.salvaged_files > 0 && (
                          <div className="text-emerald-300">
                            {t("settings.healthSalvagedRow", { count: healthReport.salvaged_files })}
                            {(healthReport.suspected_thumbnail_salvages ?? 0) > 0 && (
                              <span className="text-amber-300">
                                {t("settings.healthSalvagedThumbs", {
                                  count: healthReport.suspected_thumbnail_salvages,
                                })}
                              </span>
                            )}
                          </div>
                        )}
                        {(healthReport.pending_purge_remaining ?? 0) > 0 && (
                          <div className="text-amber-300">
                            {t("settings.healthPendingPurge", {
                              count: healthReport.pending_purge_remaining,
                            })}
                          </div>
                        )}
                        {healthReport.backup_warnings && healthReport.backup_warnings.length > 0 && (
                          <div className="text-amber-300 pt-1">
                            {t("settings.healthBackupWarnLabel")}
                            <div className="font-mono text-[11px] text-amber-300/90 mt-1 break-all select-text">
                              {healthReport.backup_warnings.join("；")}
                            </div>
                          </div>
                        )}
                        {healthReport.missing_or_corrupt_files.length > 0 && (
                          <div className="text-rose-300 pt-1">
                            {t("settings.healthCorruptList", {
                              count: healthReport.missing_or_corrupt_files.length,
                            })}
                            <div className="font-mono text-[11px] text-rose-300/80 mt-1 break-all select-text">
                              {healthReport.missing_or_corrupt_files.join(t("common.listSeparator"))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busy || healthRunning || importing}
                      onClick={() => handleRunHealthCheck(false)}
                      className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-medium text-zinc-100 transition cursor-pointer"
                    >
                      {healthRunning && !healthDeep
                        ? t("settings.healthRunQuickBusy")
                        : t("settings.healthRunQuick")}
                    </button>
                    <button
                      type="button"
                      disabled={busy || healthRunning || importing}
                      onClick={() => handleRunHealthCheck(true)}
                      className="px-3.5 py-2 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/35 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-medium text-emerald-200 transition cursor-pointer"
                    >
                      {healthRunning && healthDeep
                        ? t("settings.healthRunDeepBusy")
                        : t("settings.healthRunDeep")}
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* ===================== TAB 4: ABOUT ===================== */}
          {activeTab === "about" && (() => {
            const isDesktopEnv = vaultApi.isDesktop();
            const runtimeLabel = isDesktopEnv
              ? tauriVersion
                ? t("about.runtimeTauriVer", { ver: tauriVersion })
                : t("about.runtimeTauriDefault")
              : t("about.runtimeWeb");

            const vaultSummaryText = status.stats
              ? t("about.vaultStats", {
                  files: status.stats.total_files,
                  folders: status.stats.total_folders,
                  size: formatBytes(status.stats.total_plaintext_bytes),
                })
              : t("about.vaultStatsNone");

            const handleCopyAboutInfo = async () => {
              const summary = [
                `RustVault v${appVersion}`,
                t("about.copyRuntime", { value: runtimeLabel }),
                t("about.copyBuildDate", { value: APP_BUILD_DATE }),
                t("about.copyCipher"),
                t("about.copyMedia"),
                t("about.copyVault", { value: vaultSummaryText }),
              ].join("\n");
              try {
                await navigator.clipboard.writeText(summary);
                setCopiedAbout(true);
                window.setTimeout(() => setCopiedAbout(false), 1800);
              } catch {
                // ignore clipboard failure
              }
            };

            const infoRows: Array<{ label: string; value: string; mono?: boolean }> = [
              { label: t("about.rowVersion"), value: `v${appVersion}`, mono: true },
              { label: t("about.rowRuntime"), value: runtimeLabel },
              { label: t("about.rowBuildDate"), value: APP_BUILD_DATE, mono: true },
              { label: t("about.rowLicense"), value: "MIT License", mono: true },
              {
                label: t("about.rowVault"),
                value: vaultSummaryText,
                mono: true,
              },
            ];

            const techRows: Array<{ label: string; value: string }> = [
              { label: t("about.rowKdf"), value: t("about.rowKdfVal") },
              { label: t("about.rowCipher"), value: t("about.rowCipherVal") },
              { label: t("about.rowLan"), value: t("about.rowLanVal") },
              { label: t("about.rowMedia"), value: t("about.rowMediaVal") },
              { label: t("about.rowPrivacy"), value: t("about.rowPrivacyVal") },
            ];

            return (
              <div data-testid="settings-about-panel" className="space-y-4">
                {/* Brand Hero Card */}
                <div className="rounded-2xl bg-zinc-950/70 border border-zinc-800 p-4 flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div className="w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center justify-center shrink-0">
                      <Shield className="w-6 h-6" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center flex-wrap gap-2">
                        <span className="text-base font-semibold tracking-tight text-zinc-100">
                          RustVault
                        </span>
                        <span
                          data-testid="about-version-badge"
                          className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 font-mono text-[11px] font-medium text-emerald-300"
                        >
                          v{appVersion}
                        </span>
                        <span className="px-2 py-0.5 rounded-md bg-zinc-900 border border-zinc-800 font-mono text-[10px] text-zinc-400">
                          MIT
                        </span>
                      </div>
                      <p className="text-xs text-zinc-400 mt-1 leading-relaxed">
                        {t("about.subtitle")}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="about-copy-info-btn"
                    onClick={() => void handleCopyAboutInfo()}
                    className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs text-zinc-200 transition cursor-pointer"
                  >
                    {copiedAbout ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                        {t("common.copied")}
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        {t("about.copyInfo")}
                      </>
                    )}
                  </button>
                </div>

                {isDesktopEnv && update && (
                  <SoftwareUpdateCard
                    update={update}
                    portable={status.portable === true}
                    blocked={updateBlocked || importing || healthRunning}
                    autoCheck={behavior.check_updates === true}
                    saving={behaviorBusy}
                    onAutoCheck={on => void handleUpdateBehavior({ check_updates: on }, t(on ? "updates.enabled" : "updates.disabled"))}
                  />
                )}

                {/* Software & Runtime Info */}
                <div className="rounded-xl bg-zinc-950/60 border border-zinc-800 overflow-hidden">
                  <div className="px-4 py-2.5 border-b border-zinc-800/90 bg-zinc-900/40 flex items-center gap-2 text-xs font-medium text-zinc-200">
                    <Cpu className="w-3.5 h-3.5 text-emerald-400" />
                    <span>{t("about.envSection")}</span>
                  </div>
                  <div className="divide-y divide-zinc-800/70">
                    {infoRows.map((row) => (
                      <div
                        key={row.label}
                        className="px-4 py-2.5 flex items-center justify-between gap-4 text-xs"
                      >
                        <span className="text-zinc-400 shrink-0">{row.label}</span>
                        <span
                          className={`text-zinc-200 text-right break-all select-text ${
                            row.mono ? "font-mono text-[11px]" : ""
                          }`}
                        >
                          {row.value}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Cryptography & Media Architecture */}
                <div className="rounded-xl bg-zinc-950/60 border border-zinc-800 overflow-hidden">
                  <div className="px-4 py-2.5 border-b border-zinc-800/90 bg-zinc-900/40 flex items-center gap-2 text-xs font-medium text-zinc-200">
                    <Lock className="w-3.5 h-3.5 text-emerald-400" />
                    <span>{t("about.cryptoSection")}</span>
                  </div>
                  <div className="divide-y divide-zinc-800/70">
                    {techRows.map((row) => (
                      <div
                        key={row.label}
                        className="px-4 py-2.5 flex items-start justify-between gap-4 text-xs"
                      >
                        <span className="text-zinc-400 shrink-0">{row.label}</span>
                        <span className="text-zinc-300 text-right leading-relaxed">{row.value}</span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Local-First Privacy Guarantee */}
                <p className="text-[11px] text-zinc-500 text-center leading-relaxed px-2">
                  {t("about.footer")}
                </p>
              </div>
            );
          })()}
        </div>
    </TabbedPage>
  );
};
