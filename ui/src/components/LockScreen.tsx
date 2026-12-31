import React, { useState } from "react";
import {
  Shield,
  ShieldCheck,
  Eye,
  EyeOff,
  FolderOpen,
  AlertCircle,
  Wifi,
  RefreshCw,
  HelpCircle,
  LifeBuoy,
  FileKey2,
  ArrowLeft,
  Monitor,
  Timer,
  Sun,
  Moon,
} from "lucide-react";
import type { LanAuthStatus, LoginLimit, VaultStatus } from "../types";
import { vaultApi } from "../api";
import { useLoginCooldown } from "../hooks/useLoginCooldown";
import { useI18n } from "../i18n";
import { nextThemeMode, themeModeLabel, type ThemeMode } from "../theme";
import { LanguageSelector } from "./LanguageSelector";
import portableIcon from "../../../crates/rust-vault-portable/portable.svg";

interface LockScreenProps {
  isDesktop: boolean;
  desktopStatus: VaultStatus | null;
  lanStatus: LanAuthStatus | null;
  logoutPending?: boolean;
  themeMode: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  onUnlocked: () => Promise<boolean | void>;
  onStatusRefresh: () => Promise<boolean | void>;
}

export const LockScreen: React.FC<LockScreenProps> = ({
  isDesktop,
  desktopStatus,
  lanStatus,
  logoutPending = false,
  themeMode,
  onThemeChange,
  onUnlocked,
  onStatusRefresh,
}) => {
  const { t } = useI18n();
  const ThemeIcon = { system: Monitor, light: Sun, dark: Moon }[themeMode];
  const nextTheme = nextThemeMode[themeMode];
  const themeHint = t("theme.cycle", {
    current: themeModeLabel(themeMode),
    next: themeModeLabel(nextTheme),
  });
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordHint, setPasswordHint] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [showHint, setShowHint] = useState(false);

  // Recovery mode state (Desktop only)
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [recoveryInput, setRecoveryInput] = useState("");
  const [recoveryFileLoaded, setRecoveryFileLoaded] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wrongPassword, setWrongPassword] = useState(false);

  const isInitMode = isDesktop && desktopStatus?.state === "uninitialized";
  const isHeaderMissing = isDesktop && desktopStatus?.state === "headermissing";
  const showRecoveryForm = recoveryMode || isHeaderMissing;
  const { setLimit, attemptsLeft, countdown } = useLoginCooldown(isDesktop ? desktopStatus : lanStatus);
  const cooling = !isInitMode && countdown !== null;
  const feedback = cooling ? t("lock.cooldown") : error ?? (
    !isInitMode && attemptsLeft !== null
      ? t(wrongPassword ? "lock.wrongPassword" : "lock.attemptsLeft", { count: attemptsLeft })
      : null
  );
  const lanLockedNoRemote =
    !isDesktop && lanStatus && !(lanStatus.can_login ?? (lanStatus.unlocked || lanStatus.allow_lan_unlock));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || cooling || logoutPending || lanLockedNoRemote) return;
    setError(null);
    setWrongPassword(false);
    if (!password) {
      setError(t("lock.errPasswordRequired"));
      return;
    }

    if (isInitMode) {
      if (Array.from(password).length < 6) {
        setError(t("lock.errPasswordMinLen"));
        return;
      }
      if (password !== confirmPassword) {
        setError(t("lock.errPasswordMismatch"));
        return;
      }
    }

    setBusy(true);
    try {
      if (isDesktop) {
        if (isInitMode) {
          await vaultApi.initVault(password, passwordHint);
        } else {
          await vaultApi.unlockDesktop(password);
        }
      } else {
        await vaultApi.loginLan(password);
      }
      const ok = await onUnlocked();
      if (ok === false) {
        setError(isDesktop ? t("lock.errVerifyDesktop") : t("lock.errVerifyWeb"));
        return;
      }
      setPassword("");
      setConfirmPassword("");
      setPasswordHint("");
    } catch (err) {
      const failure = err as { login_limit?: LoginLimit; error?: string } | null;
      if (!isInitMode && failure?.login_limit) {
        setPassword("");
        setShowPwd(false);
        setWrongPassword(failure.login_limit.retry_after_ms === 0);
        setLimit(failure.login_limit);
      } else {
        setError(err instanceof Error ? err.message : failure?.error ?? String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRecoveryReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!recoveryInput.trim()) {
      setError(t("lock.errRecoveryRequired"));
      return;
    }
    if (Array.from(password).length < 6) {
      setError(t("lock.errNewPasswordMinLen"));
      return;
    }
    if (password !== confirmPassword) {
      setError(t("lock.errNewPasswordMismatch"));
      return;
    }

    setBusy(true);
    try {
      await vaultApi.resetPasswordWithRecovery(recoveryInput, password, passwordHint || undefined);
      setRecoveryInput("");
      setRecoveryFileLoaded(false);
      setPassword("");
      setConfirmPassword("");
      setPasswordHint("");
      setRecoveryMode(false);
      await onUnlocked();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLoadKeyfile = async () => {
    setError(null);
    try {
      const content = await vaultApi.pickAndReadRecoveryKeyfile();
      if (!content) return;
      setRecoveryInput(content);
      setRecoveryFileLoaded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSwitchDir = async () => {
    setError(null);
    setRecoveryMode(false);
    setShowHint(false);
    try {
      const dir = await vaultApi.pickVaultDirectory();
      if (!dir) return;
      await vaultApi.switchVaultDir(dir);
      await onStatusRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="rv-viewport rv-login relative grid grid-cols-1 grid-rows-[1fr_auto_minmax(1.5rem,1fr)] justify-items-center overflow-y-auto bg-zinc-950 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]">
      {/* Subtle radial glow */}
      <div className="rv-login-glow pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(16,185,129,0.12),_transparent_55%)]" />

      {/* Reserve space above the form on short screens without shifting it on taller ones. */}
      <div className="relative z-20 flex w-full self-start items-center justify-end gap-2.5 pt-[max(1rem,env(safe-area-inset-top))] pb-4">
        <button
          type="button"
          className="rv-lock-action"
          data-testid="lock-theme-selector"
          aria-label={themeHint}
          title={themeHint}
          onClick={() => onThemeChange(nextTheme)}
        >
          <ThemeIcon className="size-[18px]" aria-hidden="true" />
        </button>
        <LanguageSelector
          variant="icon"
          includeSystem
          preferredPlacement="down"
          align="right"
          testId="lock-language-selector"
        />
      </div>

      <div className="w-full max-w-md relative z-10">
        <div className="rounded-2xl border border-zinc-800/90 bg-zinc-900/80 backdrop-blur-xl shadow-2xl p-5 sm:p-8 [@media(max-height:480px)]:py-4">
          <div className="flex flex-col items-center text-center mb-6 [@media(max-height:480px)]:mb-3">
            {isDesktop && desktopStatus?.portable && !showRecoveryForm ? (
              <img src={portableIcon} alt="" className="size-14 mb-4 [@media(max-height:480px)]:hidden" />
            ) : (
              <div className="w-14 h-14 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 mb-4 shadow-lg shadow-emerald-950/50 [@media(max-height:480px)]:hidden">
                {showRecoveryForm ? <LifeBuoy className="w-7 h-7" /> : <Shield className="w-7 h-7" />}
              </div>
            )}
            <h1 className="text-2xl font-semibold tracking-tight text-zinc-100">
              {isHeaderMissing
                ? t("lock.titleSalvage")
                : recoveryMode
                  ? t("lock.titleRecover")
                  : "RustVault"}
            </h1>
            <p className="text-sm text-zinc-400 mt-1.5">
              {isHeaderMissing
                ? t("lock.subtitleSalvage")
                : recoveryMode
                  ? t("lock.subtitleRecover")
                  : isInitMode
                    ? t("lock.subtitleInit")
                    : isDesktop
                      ? t("lock.subtitleDesktop")
                      : t("lock.subtitleWeb")}
            </p>
            {!showRecoveryForm && (
              <div className="flex flex-wrap items-center justify-center gap-2 mt-3">
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                  <ShieldCheck className="w-3 h-3" />
                  XChaCha20-Poly1305
                </span>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-zinc-800 text-zinc-300 border border-zinc-700/70">
                  Argon2id
                </span>
                {isDesktop && desktopStatus?.portable && (
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                    {t("app.portable")}
                  </span>
                )}
                {!isDesktop && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-sky-500/10 text-sky-300 border border-sky-500/20">
                    <Wifi className="w-3 h-3" />
                    {t("lock.webAccessBadge")}
                  </span>
                )}
              </div>
            )}
          </div>

          {isDesktop && desktopStatus && (!recoveryMode || isHeaderMissing) && (
            <div className="mb-5 rounded-xl bg-zinc-950/70 border border-zinc-800 px-3.5 py-2.5 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[11px] text-zinc-500">{t("lock.currentVaultDir")}</div>
                <div
                  className="text-xs text-zinc-300 truncate font-mono mt-0.5"
                  title={desktopStatus.vault_dir}
                >
                  {desktopStatus.vault_dir}
                </div>
              </div>
              <button
                type="button"
                onClick={handleSwitchDir}
                disabled={busy}
                className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-200 transition cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                {t("lock.switchDir")}
              </button>
            </div>
          )}

          {isDesktop && desktopStatus?.portable && !showRecoveryForm && (desktopStatus.external_vault || isInitMode) && (
            <p className="-mt-3 mb-4 text-xs leading-relaxed text-zinc-400">
              {desktopStatus.external_vault ? t("app.portableExternal") : t("lock.portableOpen")}
            </p>
          )}

          {isDesktop && desktopStatus?.recovery_notice && !isHeaderMissing && (
            <div className="mb-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3.5 py-2.5 text-xs text-emerald-200 leading-relaxed">
              {desktopStatus.recovery_notice}
            </div>
          )}

          {showRecoveryForm ? (
            <form onSubmit={handleRecoveryReset} className="space-y-4">
              {isHeaderMissing && (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/35 p-3.5 text-xs text-amber-200 leading-relaxed space-y-1">
                  <div className="font-medium flex items-center gap-1.5">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    {t("lock.metaMissingTitle")}
                  </div>
                  <p className="text-amber-200/80">
                    {t("lock.metaMissingDescPrefix")}
                    <code className="text-amber-100">.rvkey</code>
                    {t("lock.metaMissingDescSuffix")}
                  </p>
                </div>
              )}

              {desktopStatus?.recovery_key_id && (
                <div className="text-[11px] text-zinc-400 bg-zinc-950/70 border border-zinc-800 rounded-xl px-3 py-2 flex items-center justify-between">
                  <span>{t("lock.activeRecoveryKeyId")}</span>
                  <code className="font-mono text-emerald-300 font-semibold">
                    {desktopStatus.recovery_key_id}
                  </code>
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-medium text-zinc-400">
                    {t("lock.recoveryKeyLabel")}
                  </label>
                  <button
                    type="button"
                    onClick={handleLoadKeyfile}
                    className="inline-flex items-center gap-1 text-[11px] text-emerald-400 hover:text-emerald-300 cursor-pointer"
                  >
                    <FileKey2 className="w-3.5 h-3.5" />
                    {t("lock.importRvkey")}
                  </button>
                </div>
                {recoveryFileLoaded ? (
                  <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3.5 py-2.5 text-xs text-emerald-300 flex items-center justify-between">
                    <span className="flex items-center gap-1.5">
                      <FileKey2 className="w-4 h-4" />
                      {t("lock.rvkeyLoaded")}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setRecoveryInput("");
                        setRecoveryFileLoaded(false);
                      }}
                      className="text-zinc-400 hover:text-zinc-200 underline cursor-pointer"
                    >
                      {t("common.clear")}
                    </button>
                  </div>
                ) : (
                  <textarea
                    rows={3}
                    value={recoveryInput}
                    onChange={(e) => setRecoveryInput(e.target.value)}
                    placeholder={t("lock.recoveryKeyPlaceholder")}
                    className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/70 outline-none p-3 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 resize-none"
                  />
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  {t("lock.newMasterPassword")}
                </label>
                <input
                  type={showPwd ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t("lock.newMasterPasswordPlaceholder")}
                  className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/70 outline-none px-4 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  {t("lock.confirmNewMasterPassword")}
                </label>
                <input
                  type={showPwd ? "text" : "password"}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder={t("lock.confirmNewMasterPasswordPlaceholder")}
                  className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/70 outline-none px-4 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  {t("lock.updateHintLabel")}
                </label>
                <input
                  type="text"
                  maxLength={120}
                  value={passwordHint}
                  onChange={(e) => setPasswordHint(e.target.value)}
                  placeholder={t("lock.updateHintPlaceholder")}
                  className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/70 outline-none px-4 py-2 text-xs text-zinc-100 placeholder:text-zinc-600"
                />
              </div>

              {error && (
                <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-3.5 py-2.5 text-xs text-rose-300 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span className="select-text">{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={busy}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-medium text-sm transition shadow-lg cursor-pointer"
              >
                {busy
                  ? t("lock.recoverBusy")
                  : isHeaderMissing
                    ? t("lock.recoverSubmitSalvage")
                    : t("lock.recoverSubmitReset")}
              </button>

              {!isHeaderMissing && (
                <button
                  type="button"
                  onClick={() => {
                    setRecoveryMode(false);
                    setError(null);
                    setPassword("");
                    setConfirmPassword("");
                  }}
                  className="w-full py-2 rounded-xl text-xs text-zinc-400 hover:text-zinc-200 flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  {t("lock.backToUnlock")}
                </button>
              )}
            </form>
          ) : logoutPending || lanLockedNoRemote ? (
            <div className="space-y-4">
              <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-4 text-sm text-amber-200 leading-relaxed">
                <div className="font-medium flex items-center gap-2 mb-1">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  {t(logoutPending ? "lock.logoutPendingTitle" : "lock.hostLockedTitle")}
                </div>
                <p className="text-xs text-amber-200/80">
                  {t(logoutPending ? "lock.logoutPendingDesc" : "lock.hostLockedDesc")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onStatusRefresh()}
                className="w-full py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-sm font-medium flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                {t("lock.refreshStatus")}
              </button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  {isInitMode ? t("lock.initPasswordLabel") : t("lock.masterPasswordLabel")}
                </label>
                <div className="relative">
                  <input
                    type={showPwd ? "text" : "password"}
                    value={password}
                    disabled={cooling}
                    aria-describedby={feedback ? "login-feedback" : undefined}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      setError(null);
                      setWrongPassword(false);
                    }}
                    placeholder={
                      isInitMode ? t("lock.initPasswordPlaceholder") : t("lock.masterPasswordPlaceholder")
                    }
                    autoFocus
                    autoComplete={isInitMode ? "new-password" : "current-password"}
                    className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/70 focus:ring-2 focus:ring-emerald-500/20 outline-none px-4 py-2.5 pr-10 text-base sm:text-sm text-zinc-100 placeholder:text-zinc-600 transition"
                  />
                  <button
                    type="button"
                    disabled={cooling}
                    onClick={() => setShowPwd((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300 cursor-pointer"
                  >
                    {showPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {isInitMode && (
                <>
                  <div>
                    <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                      {t("lock.confirmPasswordLabel")}
                    </label>
                    <input
                      type={showPwd ? "text" : "password"}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder={t("lock.confirmPasswordPlaceholder")}
                      autoComplete="new-password"
                      className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/70 focus:ring-2 focus:ring-emerald-500/20 outline-none px-4 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-600 transition"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                      {t("lock.hintLabel")}
                    </label>
                    <input
                      type="text"
                      maxLength={120}
                      value={passwordHint}
                      onChange={(e) => setPasswordHint(e.target.value)}
                      placeholder={t("lock.hintPlaceholder")}
                      className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/70 outline-none px-4 py-2 text-xs text-zinc-100 placeholder:text-zinc-600 transition"
                    />
                  </div>
                </>
              )}

              {feedback && (
                <div id="login-feedback" role="alert"
                  className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-center gap-2 ${
                    !cooling && (error || wrongPassword)
                      ? "bg-rose-500/10 border-rose-500/30 text-rose-300"
                      : "bg-amber-500/10 border-amber-500/30 text-amber-200"
                  }`}>
                  {cooling ? <Timer className="size-4 shrink-0" /> : <AlertCircle className="size-4 shrink-0" />}
                  <span className="select-text">{feedback}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={busy || cooling}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-zinc-800 disabled:text-zinc-300 disabled:shadow-none disabled:cursor-not-allowed tabular-nums text-white font-medium text-sm transition shadow-lg shadow-emerald-950/60 cursor-pointer"
              >
                {cooling ? t("lock.retryAfter", { time: countdown })
                  : busy ? t("lock.derivingKey")
                  : isInitMode ? t("lock.submitInit")
                  : t(isDesktop ? "lock.submitDesktop" : "lock.submitWeb")}
              </button>

              {/* Password Hint & Recovery Entry on Desktop Lock Screen */}
              {isDesktop && !isInitMode && (
                <div className="pt-2 space-y-2">
                  {desktopStatus?.password_hint && (
                    <div className="text-center">
                      {showHint ? (
                        <div className="rounded-xl bg-zinc-950/80 border border-zinc-800 px-3 py-2 text-xs text-amber-200/90">
                          <span className="text-zinc-500">{t("lock.hintPrefix")}</span>
                          {desktopStatus.password_hint}
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setShowHint(true)}
                          className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-200 cursor-pointer"
                        >
                          <HelpCircle className="w-3.5 h-3.5" />
                          {t("lock.showHint")}
                        </button>
                      )}
                    </div>
                  )}

                  {desktopStatus?.has_recovery_key && (
                    <div className="text-center">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setRecoveryMode(true);
                          setError(null);
                          setShowPwd(false);
                          setWrongPassword(false);
                          setPassword("");
                          setConfirmPassword("");
                          setPasswordHint("");
                        }}
                        className="inline-flex items-center gap-1.5 text-xs text-emerald-400/90 hover:text-emerald-300 transition cursor-pointer"
                      >
                        <LifeBuoy className="w-3.5 h-3.5" />
                        {t("lock.forgotPassword")}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </form>
          )}

          {isInitMode && (
            <p className="text-[11px] text-zinc-500 text-center mt-5 leading-relaxed">
              {t("lock.initRecoveryTip")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
