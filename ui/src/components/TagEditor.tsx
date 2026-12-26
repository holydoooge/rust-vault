import { useMemo, useRef, useState } from "react";
import { Check, Loader2, Minus, Plus, Tags, Undo2 } from "lucide-react";
import type { FileEntry, FolderEntry, TagCount, TagUpdate } from "../types";
import { TAG_LIMIT, tagKey } from "../hooks/useLibrarySearch";
import { vaultApi } from "../api";
import { useI18n } from "../i18n";
import { TabbedDialog } from "./TabbedDialog";
import { actionClass, footerClass, secondaryClass } from "./organization/panel";

export type TagTargets = { files: FileEntry[]; folders: FolderEntry[] };
type Change = { name: string; action: "add" | "remove" };

function countLabels({ files, folders }: TagTargets, catalog: TagCount[]) {
  const counts = new Map<string, TagCount>();
  for (const item of [...folders, ...files]) {
    const seen = new Set<string>();
    for (const name of item.tags ?? []) {
      const key = tagKey(name);
      if (seen.has(key)) continue;
      seen.add(key);
      const current = counts.get(key);
      if (current) current.count++;
      else counts.set(key, { name, count: 1 });
    }
  }
  for (const { name } of catalog) {
    const key = tagKey(name);
    if (!counts.has(key)) counts.set(key, { name, count: 0 });
  }
  return counts;
}

export function TagEditor({ targets, catalog, onClose, onChanged, onAccessChange }: {
  targets: TagTargets;
  catalog: TagCount[];
  onClose: () => void;
  onChanged: (changed: number) => void;
  onAccessChange: () => Promise<boolean>;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [changes, setChanges] = useState(new Map<string, Change>());
  const [limit, setLimit] = useState(60);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const total = targets.files.length + targets.folders.length;
  const counts = useMemo(() => countLabels(targets, catalog), [targets, catalog]);
  const rows = useMemo(() => {
    const result: TagCount[] = [];
    for (const [key, { name }] of changes) {
      if (!counts.has(key)) result.push({ name, count: 0 });
    }
    return result.concat([...counts.values()]);
  }, [counts, changes]);
  const needle = tagKey(query);
  const visible = needle ? rows.filter(row => tagKey(row.name).includes(needle)) : rows;
  const label = draft.trim();
  const invalid = Array.from(label).length > 64 || /[\x00-\x1f\x7f-\x9f]/.test(draft);
  const pending = (name: string, action?: Change["action"]) => {
    const key = tagKey(name);
    const next = new Map(changes);
    if (!action || (action === "add" && counts.get(key)?.count === total)) next.delete(key);
    else next.set(key, { name: counts.get(key)?.name ?? name, action });
    return next;
  };

  const addDraft = () => {
    if (!label || invalid || busy) return;
    setChanges(pending(label, "add"));
    setDraft("");
    setQuery("");
    setError("");
    input.current?.focus();
  };

  const save = async () => {
    if (invalid || busy) return;
    const edits = label ? pending(label, "add") : changes;
    if (!edits.size) { onClose(); return; }
    const change: TagUpdate = {
      file_ids: targets.files.map(item => item.id),
      folder_ids: targets.folders.map(item => item.id),
      add: [], remove: [],
    };
    for (const { name, action } of edits.values()) change[action].push(name);
    if (change.add.length > TAG_LIMIT) { setError(t("tags.limit")); return; }
    setBusy(true);
    try {
      onChanged(await vaultApi.updateTags(change));
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 401 || status === 403 || status === 423) await onAccessChange();
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <TabbedDialog icon={Tags} title={t("tags.edit")} busy={busy} onClose={onClose}>
      <div className="space-y-1">
        <p className="text-sm font-medium truncate">
          {total === 1 ? (targets.files[0] ?? targets.folders[0]).name : t("tags.selected", { count: total })}
        </p>
        {total > 1 && <p className="text-xs text-zinc-400">{t("tags.keep")}</p>}
        {targets.folders.length > 0 && <p className="text-xs text-zinc-400">{t("tags.folder")}</p>}
      </div>
      <div className="flex gap-2">
        <input ref={input} value={draft} onChange={event => { setDraft(event.target.value); setError(""); }}
          autoComplete="off" spellCheck={false} disabled={busy} aria-invalid={invalid}
          placeholder={t("tags.new")} aria-label={t("tags.new")}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); addDraft(); }
          }}
          className="min-w-0 flex-1 bg-zinc-950 border border-zinc-700 focus:border-emerald-500 rounded-xl outline-none px-3 py-2 text-base sm:text-sm" />
        <button type="button" className={secondaryClass} disabled={!label || invalid || busy} onClick={addDraft}>
          <Plus className="size-4" />{t("tags.add")}
        </button>
      </div>
      {invalid && <p role="alert" className="text-xs text-rose-400">{t("tags.invalid")}</p>}
      {(rows.length > 10 || query) && (
        <input value={query} autoComplete="off" spellCheck={false} placeholder={t("search.findTag")}
          aria-label={t("search.findTag")} disabled={busy} onChange={event => { setQuery(event.target.value); setLimit(60); }}
          className="bg-zinc-950 border border-zinc-800 focus:border-emerald-500 rounded-xl outline-none px-3 py-2 text-base sm:text-xs" />
      )}
      {rows.length > 0 && (
        <div className="min-h-16 max-h-[42dvh] overflow-y-auto overscroll-contain divide-y divide-zinc-800 border border-zinc-800 bg-zinc-950/50 rounded-xl text-xs">
          {visible.slice(0, limit).map(({ name, count }) => {
            const key = tagKey(name);
            const action = changes.get(key)?.action;
            const mixed = count > 0 && count < total;
            const checked = action ? action === "add" : count === total;
            const partial = !action && mixed;
            const toggle = () => {
              setChanges(pending(name, action ? undefined : checked ? "remove" : "add"));
              setError("");
            };
            return (
              <div key={key} className="flex flex-wrap items-center gap-x-1 pr-2 hover:bg-zinc-800/50">
                <button type="button" aria-label={name} role="checkbox" disabled={busy}
                  aria-checked={partial ? "mixed" : checked} onClick={toggle}
                  className={`flex min-w-0 items-center gap-2.5 text-left px-3 cursor-pointer ${
                    partial ? "basis-full pt-3 pb-1 min-[480px]:flex-1 min-[480px]:py-3" : "flex-1 py-3"
                  }`}>
                  <span className={`shrink-0 grid place-items-center size-4 rounded border ${
                    checked || partial ? "border-emerald-500 bg-emerald-500/15 text-emerald-400" : "border-zinc-600"
                  }`}>
                    {partial ? <Minus className="size-3" /> : checked && <Check className="size-3" />}
                  </span>
                  <span className="min-w-0 [overflow-wrap:anywhere] font-medium text-sm">{name}</span>
                  {partial && <span className="ml-auto shrink-0 text-zinc-400 tabular-nums">{count}/{total}</span>}
                  {action && <span className={`ml-auto shrink-0 ${checked ? "text-emerald-400" : "text-rose-400"}`}>
                    {checked ? t("tags.willAdd") : t("tags.willRemove")}
                  </span>}
                </button>
                {partial && (
                  <div className="flex shrink-0 items-center gap-1 ml-auto pb-2 min-[480px]:pb-0">
                    <button type="button" className="p-1.5 rounded-lg text-emerald-400 hover:bg-emerald-500/10 cursor-pointer"
                      onClick={toggle} disabled={busy}>{t("tags.addAll")}</button>
                    <button type="button" className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                      onClick={() => { setChanges(pending(name, "remove")); setError(""); }}
                      disabled={busy}>{t("tags.removeAll")}</button>
                  </div>
                )}
                {action && <button type="button" aria-label={t("tags.undo", { name })} onClick={toggle} disabled={busy}
                  className="p-2 text-zinc-400 hover:text-zinc-100 cursor-pointer"><Undo2 className="size-3.5" /></button>}
              </div>
            );
          })}
          {!visible.length && <p className="p-3 text-zinc-400">{t("tags.noMatch")}</p>}
          {visible.length > limit && <button type="button" onClick={() => setLimit(limit + 60)} className="w-full p-3 text-emerald-400 cursor-pointer">{t("list.loadMore")}</button>}
        </div>
      )}
      {error && <p role="alert" className="text-xs text-rose-400 break-words">{error}</p>}
      <div className={footerClass}>
        <button type="button" className={secondaryClass} onClick={onClose} disabled={busy}>{t("common.cancel")}</button>
        <button type="button" className={actionClass} onClick={() => void save()} disabled={busy || invalid || (!changes.size && !label)}>
          {busy ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}{t("tags.save")}
        </button>
      </div>
    </TabbedDialog>
  );
}
