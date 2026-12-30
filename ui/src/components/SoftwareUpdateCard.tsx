import { AlertCircle, ArrowUpCircle, CheckCircle2, Download, ExternalLink, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import type { UpdateController } from "../hooks/useSoftwareUpdate";
import { useI18n } from "../i18n";
import { formatBytes } from "../utils";
import { useAppDialog } from "./AppDialog";

interface Props {
  update: UpdateController;
  portable: boolean;
  blocked: boolean;
  autoCheck: boolean;
  saving: boolean;
  onAutoCheck: (enabled: boolean) => void;
}

export function SoftwareUpdateCard({ update, portable, blocked, autoCheck, saving, onAutoCheck }: Props) {
  const { t } = useI18n();
  const { confirm } = useAppDialog();
  const { status, error } = update;
  const { phase, offer } = status;
  const ready = phase === "ready";
  const downloading = phase === "downloading";
  const spinning = phase === "checking" || phase === "installing" || phase === "cancelling";
  const percent = downloading ? Math.floor(100 * status.received / status.offer.size) : 0;
  const installLabel = t(portable ? "updates.restart" : "updates.install");
  const confirmInstall = async () => {
    if (!ready || blocked) return;
    if (await confirm({
      title: t("updates.confirm", { version: offer.version }),
      message: t(portable ? "updates.confirmPortable" : "updates.confirmSetup"),
      confirmText: installLabel,
    })) update.install();
  };

  const StatusIcon = ready ? ShieldCheck : phase === "current" ? CheckCircle2 : ArrowUpCircle;
  const ActionIcon = spinning ? Loader2 : ready ? ArrowUpCircle : offer ? Download : RefreshCw;
  const label = phase === "checking" ? t("updates.checking")
    : phase === "cancelling" ? t("updates.cancelling")
    : phase === "installing" ? t("updates.installing")
    : ready ? installLabel : offer ? t("updates.download") : t("updates.check");

  return (
    <section aria-label={t("updates.title")} data-testid="software-update"
      className="rounded-xl bg-zinc-950/60 border border-zinc-800 overflow-hidden text-xs">
      <div className="px-4 py-3.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center flex-wrap gap-2 text-zinc-200 font-medium">
            <StatusIcon className="size-4 text-emerald-400" />
            {t("updates.title")}
            <span className="text-[11px] font-normal text-zinc-400">{t(portable ? "app.portable" : "updates.setup")}</span>
          </div>
          <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 leading-relaxed text-[11px]">
            {offer ? (
              <>
                <span className="font-medium text-emerald-400">
                  {t(ready ? "updates.verified" : "updates.available", { version: offer.version })}
                </span>
                <span className="text-zinc-400 tabular-nums">{formatBytes(offer.size)}</span>
              </>
            ) : phase === "current" ? (
              <span className="text-emerald-400">{t("updates.current")}</span>
            ) : null}
            <button type="button" onClick={() => void update.releases()}
              className="inline-flex items-center gap-1 text-zinc-400 hover:text-emerald-400 transition-colors cursor-pointer">
              {t("updates.releases")} <ExternalLink className="size-3" />
            </button>
          </div>
        </div>
        <div className="ml-auto flex items-center justify-end gap-2 flex-wrap">
          {(downloading || ready) && (
            <button type="button" onClick={() => void update.cancel()}
              className="px-3 py-2 rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 cursor-pointer transition-colors">
              {t("common.cancel")}
            </button>
          )}
          {!downloading && (
            <button type="button" disabled={spinning || (ready && blocked)}
              onClick={() => ready ? void confirmInstall() : offer ? update.download() : void update.check()}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-default text-white font-medium transition-colors cursor-pointer">
              <ActionIcon className={spinning ? "size-3.5 motion-safe:animate-spin" : "size-3.5"} />
              {label}
            </button>
          )}
        </div>
      </div>
      {downloading && (
        <div className="px-4 pb-3 space-y-1.5">
          <div className="flex flex-wrap gap-x-3 justify-between text-[11px] text-zinc-400 tabular-nums">
            <span>{t(percent === 100 ? "updates.verifying" : "updates.downloading")}</span>
            <span>{formatBytes(status.received)} / {formatBytes(status.offer.size)} · {percent}%</span>
          </div>
          <div role="progressbar" aria-label={t("updates.downloading")} aria-valuenow={percent}
            className="h-1.5 rounded-full bg-zinc-800 overflow-hidden">
            <div className="h-full bg-emerald-500 motion-safe:transition-[width] duration-150" style={{ width: percent + "%" }} />
          </div>
        </div>
      )}
      {(error || (ready && blocked)) && (
        <div role="alert" className="flex items-start gap-2 text-amber-400 px-4 pb-3 text-[11px] leading-relaxed">
          <AlertCircle className="shrink-0 size-3.5 mt-0.5" />
          {t(error ?? "updates.busy")}
        </div>
      )}
      <label className="flex items-center justify-between gap-4 px-4 py-3 border-t border-zinc-800/80 cursor-pointer hover:bg-zinc-900/40">
        <span>
          <span className="block text-zinc-200">{t("updates.auto")}</span>
          <span className="block text-[11px] text-zinc-400 mt-0.5 leading-relaxed">{t("updates.autoHint")}</span>
        </span>
        <input type="checkbox" aria-label={t("updates.auto")} checked={autoCheck} disabled={saving}
          onChange={e => onAutoCheck(e.target.checked)}
          className="size-4 accent-emerald-500 shrink-0 cursor-pointer disabled:cursor-not-allowed" />
      </label>
    </section>
  );
}
