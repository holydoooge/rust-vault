import { useEffect, useState } from "react";
import { Check, ClipboardList, FileSliders, ListFilter, Loader2, RotateCcw, ShieldCheck } from "lucide-react";
import { vaultApi } from "../api";
import { useI18n, type TranslationKey } from "../i18n";
import type { ImportSettings } from "../types";
import { actionClass, secondaryClass } from "./organization/panel";

const defaults: ImportSettings = {
  skip_system_files: true, skip_macos_metadata: false, skip_dot_names: false,
  show_skipped: true, patterns: [],
};

type SwitchKey = Exclude<keyof ImportSettings, "patterns">;
const filters: [SwitchKey, TranslationKey, TranslationKey][] = [
  ["skip_system_files", "imports.system", "imports.systemHint"],
  ["skip_macos_metadata", "imports.macos", "imports.macosHint"],
  ["skip_dot_names", "imports.dots", "imports.dotsHint"],
];

export function ImportSettingsPanel({ active, onViewReport }: { active: boolean; onViewReport?: () => void }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<ImportSettings | null>(null);
  const [options, setOptions] = useState(defaults);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!active || saved) return;
    let cancelled = false;
    setError("");
    vaultApi.getImportSettings().then(current => {
      if (cancelled) return;
      setSaved(current);
      setOptions(current);
      setText(current.patterns.join("\n"));
    }).catch(err => { if (!cancelled) setError(String(err)); });
    return () => { cancelled = true; };
  }, [active, saved, attempt]);

  if (!active) return null;

  const patterns = text.split(/\r?\n/).map(p => p.trim()).filter(Boolean);
  const badPattern = patterns.length > 64 || patterns.some(p =>
    Array.from(p).length > 128 || /[\/\\\x00-\x1f\x7f-\x9f]/.test(p) || p === "." || p === "..");
  const dirty = !!saved && (
    filters.some(([key]) => options[key] !== saved[key]) || options.show_skipped !== saved.show_skipped ||
    patterns.join("\n") !== saved.patterns.join("\n")
  );

  const change = (next: ImportSettings) => {
    setSuccess(false);
    setError("");
    setOptions(next);
  };

  const save = async () => {
    if (!dirty || badPattern || busy) return;
    setBusy(true);
    setError("");
    try {
      const current = await vaultApi.setImportSettings({ ...options, patterns });
      setOptions(current);
      setSaved(current);
      setText(current.patterns.join("\n"));
      setSuccess(true);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (key: SwitchKey, title: TranslationKey, hint: TranslationKey) => (
    <label key={key} className="flex items-center gap-4 px-4 py-3.5 cursor-pointer hover:bg-zinc-800/25 transition">
      <span className="flex-1 min-w-0 space-y-1">
        <span className="block text-[13px] font-medium text-zinc-100">{t(title)}</span>
        <span className="block text-xs leading-relaxed text-zinc-400">{t(hint)}</span>
      </span>
      <input type="checkbox" role="switch" aria-label={t(title)} className="peer sr-only"
        checked={options[key]} onChange={() => change({ ...options, [key]: !options[key] })} />
      <span aria-hidden className="flex shrink-0 w-9 h-5 p-0.5 rounded-full bg-zinc-700 transition peer-checked:bg-emerald-500 peer-focus-visible:ring-2 peer-focus-visible:ring-emerald-400 peer-focus-visible:ring-offset-2 peer-checked:[&>span]:translate-x-4">
        <span className="size-4 rounded-full bg-white shadow-sm transition-transform" />
      </span>
    </label>
  );

  if (!saved) return error ? (
    <div className="flex items-center justify-between gap-3 text-xs text-rose-300" role="alert">
      {error}
      <button type="button" className={secondaryClass} onClick={() => setAttempt(n => n + 1)}>{t("common.retry")}</button>
    </div>
  ) : <Loader2 className="size-5 animate-spin text-emerald-400 mx-auto" />;

  return (
    <fieldset disabled={busy} className="space-y-4 min-w-0" data-testid="import-settings">
      <div className="flex flex-wrap gap-3 items-start justify-between">
        <div className="flex-1 min-w-[min(100%,16rem)] space-y-1.5">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <ListFilter className="size-4 text-emerald-400" />{t("imports.filters")}
          </h2>
          <p className="text-xs text-zinc-400 leading-relaxed">{t("imports.scope")}</p>
        </div>
        {onViewReport && <button type="button" className={secondaryClass} onClick={onViewReport}>
          <ClipboardList className="size-3.5" />{t("imports.lastReport")}
        </button>}
      </div>
      <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl overflow-hidden divide-y divide-zinc-800">
        {filters.map(row => toggle(...row))}
      </div>
      <div className="space-y-2">
        <label htmlFor="rv-import-patterns" className="flex items-center gap-2 text-[13px] text-zinc-200 font-medium">
          <FileSliders className="size-4 text-emerald-400" />{t("imports.patterns")}
          <span className="ml-auto text-[11px] tabular-nums text-zinc-500">{patterns.length} / 64</span>
        </label>
        <textarea id="rv-import-patterns" rows={3} spellCheck={false}
          aria-describedby="rv-import-help" aria-invalid={badPattern} aria-label={t("imports.patterns")}
          value={text} onChange={e => { change(options); setText(e.target.value); }}
          className="block w-full min-h-20 bg-zinc-950/60 border border-zinc-800 resize-y rounded-xl p-3 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/60 outline-none"
          placeholder={"*.tmp\nbackup-??.log\nnode_modules"} />
        <p id="rv-import-help" className="text-xs text-zinc-400 leading-relaxed">{t("imports.patternHint")}</p>
        {badPattern && <p role="alert" className="text-xs text-rose-300">{t("imports.badPattern")}</p>}
      </div>
      <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl overflow-hidden">
        {toggle("show_skipped", "imports.notify", "imports.notifyHint")}
      </div>
      <div className="flex items-start gap-2 text-xs text-zinc-400 leading-relaxed">
        <ShieldCheck className="shrink-0 size-4 text-emerald-400" />
        <span>{t("imports.protection")}</span>
      </div>
      <div className="flex flex-wrap justify-end gap-2 items-center border-t border-zinc-800 pt-3">
        <span role="status" className="text-xs mr-auto text-emerald-300">
          {error ? <span className="text-rose-300 select-text">{error}</span> : success ? t("imports.saved") : dirty ? t("imports.unsaved") : ""}
        </span>
        <button type="button" className={secondaryClass} onClick={() => { change(defaults); setText(""); }}>
          <RotateCcw className="size-3.5" />{t("imports.defaults")}
        </button>
        <button type="button" className={actionClass} onClick={save} disabled={!dirty || badPattern || busy}>
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}{t("imports.save")}
        </button>
      </div>
    </fieldset>
  );
}
