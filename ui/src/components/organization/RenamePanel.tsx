import { useEffect, useMemo, useState } from "react";
import { ArrowRight, File, Folder, Loader2, RefreshCw } from "lucide-react";
import { vaultApi } from "../../api";
import { useI18n } from "../../i18n";
import { initialRule, renamePreview, type RenameRule } from "../../rename";
import type { RenameChange, RenameIssue } from "../../types";
import { useAppDialog } from "../AppDialog";
import { actionClass, footerClass, listClass, secondaryClass, type PanelProps } from "./panel";

function RuleFields({ rule, update }: { rule: RenameRule; update: (rule: RenameRule) => void }) {
  const { t } = useI18n();
  const field = (key: "prefix" | "suffix" | "find" | "replacement" | "base" | "separator" | "start" | "digits",
    value: string, numeric = false) => (
    <label className="space-y-1 min-w-0 text-xs text-zinc-400">
      <span>{t(`rename.${key}`)}</span>
      <input type="text" value={value} inputMode={numeric ? "numeric" : "text"} maxLength={numeric ? 12 : 255}
        autoComplete="off" spellCheck={false}
        onChange={(e) => update({ ...rule, [key]: e.target.value })}
        className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-zinc-100 outline-none focus:border-emerald-500" />
    </label>
  );
  return (
    <>
      <div className="flex items-center flex-wrap gap-1">
        {(["affix", "replace", "number"] as const).map((mode) => (
          <button type="button" key={mode} aria-pressed={rule.mode === mode}
            onClick={() => { if (rule.mode !== mode) update(initialRule(mode)); }}
            className={`px-2.5 py-2 text-xs rounded-lg cursor-pointer ${rule.mode === mode
              ? "bg-emerald-500/15 text-emerald-300" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}>
            {t(`rename.${mode}`)}
          </button>
        ))}
      </div>
      <div className={`grid gap-2 grid-cols-2 ${rule.mode === "number" ? "sm:grid-cols-[2fr_1fr_1fr_1fr]" : ""}`}>
        {rule.mode === "affix" && <>{field("prefix", rule.prefix)}{field("suffix", rule.suffix)}</>}
        {rule.mode === "replace" && <>{field("find", rule.find)}{field("replacement", rule.replacement)}</>}
        {rule.mode === "number" && (
          <>{field("base", rule.base)}{field("separator", rule.separator)}
            {field("start", rule.start, true)}{field("digits", rule.digits, true)}</>
        )}
      </div>
    </>
  );
}

interface Validation {
  plan: RenameChange[];
  issues: Map<number, RenameIssue["problem"]>;
}

export function RenamePanel({ entries, busy, setBusy, readOnly, folderPath, onChanged }: PanelProps & {
  entries?: RenameChange[];
}) {
  const { t } = useI18n();
  const { confirm } = useAppDialog();
  const repair = entries === undefined;
  const [rule, setRule] = useState(() => initialRule("affix"));
  const [repairs, setRepairs] = useState<RenameChange[]>();
  const [validated, setValidated] = useState<Validation>();
  const [failed, setFailed] = useState<"preview" | "apply" | null>(null);
  const [retry, setRetry] = useState(0);
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [limit, setLimit] = useState(100);
  const plan = useMemo(() => entries ? renamePreview(entries, rule) : repairs, [entries, rule, repairs]);
  const changed = plan?.filter((row) => row.old_name !== row.new_name).length ?? 0;

  useEffect(() => {
    if (!repair) return;
    let active = true;
    setRepairs(undefined);
    setFailed(null);
    vaultApi.previewNameRepairs().then(
      (data) => { if (active) setRepairs(data); },
      () => { if (active) setFailed("preview"); }
    );
    return () => { active = false; };
  }, [repair, retry]);

  useEffect(() => {
    setLimit(100);
    setOnlyIssues(false);
    if (repair) return;
    setFailed(null);
    setValidated(undefined);
    if (!plan || !changed) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const issues = await vaultApi.previewRename(plan);
        if (active) setValidated({ plan, issues: new Map(issues.map(({ row, problem }) => [row, problem])) });
      } catch {
        if (active) setFailed("preview");
      }
    }, 180);
    return () => { active = false; window.clearTimeout(timer); };
  }, [repair, plan, changed, retry]);

  // Tie validation to the exact array shown. Old results cannot unblock a new preview.
  const issues = validated && validated.plan === plan ? validated.issues : undefined;
  const pending = !failed && (repair ? !plan : changed > 0 && !issues);
  const canApply = plan && !failed && changed > 0 && !busy && !readOnly && (repair || issues?.size === 0);
  const apply = async () => {
    if (!plan || !canApply) return;
    if (!await confirm({
      title: t(repair ? "repair.title" : "rename.batch"),
      message: t(repair ? "repair.confirm" : "rename.confirm", { count: changed }),
      confirmText: t(repair ? "repair.confirmButton" : "rename.confirmButton"),
    })) return;
    setBusy(true);
    try {
      const count = await vaultApi.batchRename(plan, repair);
      if (repair) setRepairs([]);
      onChanged(t(repair ? "repair.done" : "rename.done", { count }));
    } catch {
      setFailed("apply");
    } finally {
      setBusy(false);
    }
  };
  const rows = plan?.map((change, row) => ({ change, problem: issues?.get(row) }))
    .filter(({ problem }) => !onlyIssues || !issues?.size || problem) ?? [];
  return (
    <>
      {!repair && (
        <fieldset className="space-y-2 shrink-0" disabled={busy}>
          <RuleFields rule={rule} update={setRule} />
        </fieldset>
      )}
      <p className="text-xs text-zinc-400 shrink-0">{t(repair ? "repair.help" : "rename.help")}</p>
      {plan === null && <p role="alert" className="text-xs text-amber-300">{t("rename.badNumber")}</p>}
      {failed && (
        <div role="alert" className="flex items-center justify-between gap-2 text-xs text-amber-300">
          {t(failed === "preview" ? "rename.previewFailed" : "rename.applyFailed")}
          <button className={secondaryClass} onClick={() => setRetry(retry + 1)}><RefreshCw className="size-3.5" />{t("common.retry")}</button>
        </div>
      )}
      {repair && !plan && pending && <Loader2 className="mx-auto size-5 text-emerald-400 animate-spin" />}
      {repair && plan?.length === 0 && <p className="text-center py-8 text-sm text-emerald-300">{t("repair.none")}</p>}
      {plan && plan.length > 0 && (
        <>
          <div className="flex items-center gap-2 justify-between shrink-0 text-xs text-zinc-300">
            <span>{t("rename.preview", { count: changed, total: plan.length })}</span>
            {pending && <Loader2 aria-label={t("rename.checking")} className="size-4 animate-spin text-emerald-400" />}
            {!!issues?.size && (
              <button type="button" className="text-amber-300 underline underline-offset-2 cursor-pointer"
                aria-pressed={onlyIssues} onClick={() => setOnlyIssues(!onlyIssues)}>
                {onlyIssues ? t("rename.all") : t("rename.issues", { count: issues.size })}
              </button>
            )}
          </div>
          <div className={listClass} style={{ flexBasis: "min(38dvh, 360px)" }}>
            {rows.slice(0, limit).map(({ change: c, problem }) => {
              const Icon = c.kind === "folder" ? Folder : File;
              const path = folderPath(c.parent_id);
              return (
                <div key={c.kind + c.id} className="px-3 py-2 space-y-1 text-xs">
                  <div className="flex gap-2 items-center text-zinc-400">
                    <Icon className={`shrink-0 size-3.5 ${c.kind === "folder" ? "text-amber-400" : ""}`} />
                    <span className="truncate" title={path}>{path}</span>
                    {repair && <span className="text-[11px] text-zinc-500">#{c.id.slice(0, 8)}</span>}
                  </div>
                  <div className="grid grid-cols-[1fr_auto_1fr] gap-2 items-center break-all whitespace-pre-wrap">
                    <bdi className="text-zinc-300">{c.old_name}</bdi>
                    <ArrowRight className="size-3.5 text-zinc-500" />
                    <bdi className={problem ? "text-rose-300" : c.new_name === c.old_name ? "text-zinc-500" : "text-emerald-300"}>
                      {c.new_name || "—"}
                    </bdi>
                  </div>
                  {problem && <p className="text-rose-300">{t(`rename.${problem}`)}</p>}
                </div>
              );
            })}
            {rows.length > limit && <button className={`w-full ${secondaryClass}`}
              onClick={() => setLimit(limit + 100)}>{t("tools.more", { count: rows.length - limit })}</button>}
          </div>
          <div className={footerClass}>
            <span>{readOnly ? t("tools.readOnly") : t("rename.noOverwrite")}</span>
            {!readOnly && (
              <button type="button" className={actionClass} disabled={!canApply} onClick={apply}>
                {busy && <Loader2 className="size-3.5 animate-spin" />}
                {t(repair ? "repair.apply" : "rename.apply")}
              </button>
            )}
          </div>
        </>
      )}
    </>
  );
}
