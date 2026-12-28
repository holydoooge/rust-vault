import type { LucideIcon } from "lucide-react";
import { RotateCcw, Trash2 } from "lucide-react";
import { useI18n } from "../i18n";

const batchColors = {
  normal: "bg-zinc-800/90 hover:bg-zinc-700/90 border border-zinc-700 text-zinc-100 [&>svg]:text-emerald-400",
  restore: "bg-emerald-600 hover:bg-emerald-500 text-white",
  danger: "bg-rose-600/90 hover:bg-rose-500 text-white",
  clear: "bg-zinc-800/70 hover:bg-zinc-700/80 border border-zinc-700/70 text-zinc-300 hover:text-zinc-100",
};

export function BatchAction({ icon: Icon, label, title = label, tone = "normal", disabled, onClick }: {
  icon: LucideIcon;
  label: string;
  title?: string;
  tone?: keyof typeof batchColors;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" title={title} aria-label={label} disabled={disabled} onClick={onClick}
      className={`inline-flex items-center justify-center gap-1.5 w-9 h-8 @min-[62rem]:w-auto @min-[62rem]:px-3 rounded-xl font-medium whitespace-nowrap transition cursor-pointer disabled:opacity-50 ${batchColors[tone]}`}>
      <Icon className="size-3.5 shrink-0" />
      <span className="hidden @min-[62rem]:inline">{label}</span>
    </button>
  );
}

export function TrashItemActions({ card = false, onRestore, onDelete }: {
  card?: boolean;
  onRestore: () => void;
  onDelete: () => void;
}) {
  const { locale, t } = useI18n();
  // Auto-fill can make individual cards narrower as the window gets wider.
  const label = !card ? "hidden @min-[900px]:inline"
    : locale === "en" ? "hidden @min-[15.5rem]/card:inline" : "hidden @min-[11rem]/card:inline";
  const action = `inline-flex items-center justify-center gap-1 rounded-lg border text-xs font-medium whitespace-nowrap transition cursor-pointer ${card ? "flex-auto min-w-0 px-2 py-1.5" : "shrink-0 px-2.5 py-1"}`;
  return (
    <div className={card ? "@container/card flex items-center gap-1.5 pt-2 border-t border-zinc-800/70"
      : "hidden @min-[720px]:inline-flex items-center justify-end gap-1.5"}
      onClick={e => e.stopPropagation()}>
      <button type="button" title={t("common.restore")} aria-label={t("common.restore")} onClick={onRestore}
        className={`${action} bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/30 text-emerald-300`}>
        <RotateCcw className="size-3.5 shrink-0" />
        <span className={label}>{t("common.restore")}</span>
      </button>
      <button type="button" title={t("common.deletePermanently")} aria-label={t("common.deletePermanently")} onClick={onDelete}
        className={`${action} bg-rose-500/10 hover:bg-rose-500/20 border-rose-500/25 text-rose-300`}>
        <Trash2 className="size-3.5 shrink-0" />
        <span className={label}>{t("common.deletePermanently")}</span>
      </button>
    </div>
  );
}
