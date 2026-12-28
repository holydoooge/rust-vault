import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, Folder, FolderOpen, FolderTree, HardDrive, Import, Search, X } from "lucide-react";
import type { FileEntry, FolderEntry } from "../types";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useI18n } from "../i18n";
import { buildFolderMoveOptions, filterFolderMoveOptions, type FolderMoveOption } from "../folderPaths";

interface Props {
  files: FileEntry[];
  folders?: FolderEntry[];
  importing?: boolean;
  current?: { id: string | null; path: string };
  allFolders: FolderEntry[];
  submitting?: boolean;
  onSelectTarget: (target: string | null) => void | Promise<void>;
  onClose: () => void;
}

type Row = { id: string | null; depth: number; option?: FolderMoveOption };
const EMPTY: FolderEntry[] = [];

function directoryTree(folders: FolderEntry[], excluded: FolderEntry[], missing: string) {
  const options = buildFolderMoveOptions(folders.filter((f) => !f.deleted_at), missing);
  const children = new Map<string | null, FolderMoveOption[]>();
  const blocked = new Set(excluded.map((f) => f.id));
  for (const option of options) {
    const parent = option.missingParent ? null : option.folder.parent_id;
    const list = children.get(parent) ?? [];
    list.push(option);
    children.set(parent, list);
  }
  // Exclude the entire selection, even in filtered search results.
  for (const id of blocked) {
    for (const child of children.get(id) ?? []) blocked.add(child.folder.id);
  }
  return {
    options: options.filter((o) => !blocked.has(o.folder.id)),
    children: new Map([...children].map(([id, list]) => [id, list.filter((o) => !blocked.has(o.folder.id))])),
  };
}

export function MoveFilesModal(props: Props) {
  const { t } = useI18n();
  const { current, onSelectTarget, onClose } = props;
  const [choosing, setChoosing] = useState(false);
  const ask = !!current && props.importing && !choosing;
  const title = useId();
  const modal = useDialogFocus(!!ask);
  if (!ask || !current) return <DirectoryChooser {...props} />;

  return (
    <div className="rv-dialog-overlay fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-3"
      onClick={(e) => { if (e.currentTarget === e.target) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={title} ref={modal} tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
        className="w-full max-w-sm rounded-2xl bg-zinc-900 border border-zinc-800 p-4 sm:p-5 shadow-2xl outline-none text-zinc-100">
        <h3 id={title} className="text-sm font-semibold mb-4">{t("modal.importDestination")}</h3>
        <button type="button" onClick={() => void onSelectTarget(current.id)}
          className="w-full flex items-center gap-3 p-3 rounded-xl cursor-pointer text-sm text-left border bg-emerald-500/10 border-emerald-500/30 hover:bg-emerald-500/20 text-emerald-300">
          <Import className="size-5 shrink-0" />
          <span className="min-w-0">
            <span className="block font-medium">{t("drag.useCurrent")}</span>
            <bdi className="block mt-1 break-all text-xs max-h-20 overflow-auto text-zinc-300">{current.path}</bdi>
          </span>
        </button>
        <button type="button" onClick={() => setChoosing(true)}
          className="mt-2 w-full flex items-center gap-3 p-3 text-sm rounded-xl bg-zinc-800 hover:bg-zinc-700 cursor-pointer">
          <FolderTree className="size-5 shrink-0 text-amber-400" />
          <span className="flex-1 text-left">{t("drag.chooseOther")}</span>
          <ChevronRight className="size-4 text-zinc-400" />
        </button>
        <div className="flex justify-end mt-3">
          <button type="button" onClick={onClose} className="px-3 py-2 text-xs text-zinc-400 hover:text-white cursor-pointer">
            {t("common.cancel")}
          </button>
        </div>
      </div>
    </div>
  );
}

function DirectoryChooser({
  files, folders = EMPTY, importing = false, allFolders, submitting = false, onSelectTarget, onClose,
}: Props) {
  const { t } = useI18n();
  const titleId = useId();
  const search = useRef<HTMLInputElement>(null);
  const modal = useDialogFocus(true, false, search);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(() => new Set<string | null>([null]));
  const [selected, setSelected] = useState<string | null>(null);
  const buttons = useRef(new Map<string | null, HTMLButtonElement>());
  const root = t("common.rootFolder");
  const missing = t("modal.moveMissingParent");
  const { options, children } = useMemo(
    () => directoryTree(allFolders, folders, missing),
    [allFolders, folders, missing]
  );
  const filtering = !!query.trim();
  const rows = useMemo(() => {
    const result: Row[] = [];
    const q = query.trim().toLowerCase();
    if (q) {
      if (q === "/" || root.toLowerCase().includes(q) || "root".includes(q)) {
        result.push({ id: null, depth: 0 });
      }
      for (const option of filterFolderMoveOptions(options, q)) {
        result.push({ id: option.folder.id, option, depth: 0 });
      }
      return result;
    }
    const stack: Row[] = [{ id: null, depth: 0 }];
    while (stack.length) {
      const row = stack.pop()!;
      result.push(row);
      if (!expanded.has(row.id)) continue;
      const kids = children.get(row.id) ?? [];
      for (let j = kids.length - 1; j >= 0; j--) {
        const option = kids[j];
        stack.push({ id: option.folder.id, option, depth: row.depth + 1 });
      }
    }
    return result;
  }, [query, root, options, children, expanded]);
  const index = Math.max(0, rows.findIndex((r) => r.id === selected));
  const current = rows[index];
  const path = current?.option?.fullPath ?? "/";
  const count = files.length + folders.length;
  const title = importing
    ? t("modal.importDestination")
    : count === 1
      ? t("modal.moveSingleTitle", { name: files[0]?.name ?? folders[0].name })
      : t("modal.moveBatchTitle", { count });

  useEffect(() => {
    if (current) buttons.current.get(current.id)?.scrollIntoView?.({ block: "nearest" });
  }, [current]);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && !submitting) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [onClose, submitting]);

  const expand = (id: string | null, open: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const onKey = (e: React.KeyboardEvent, row?: Row) => {
    if (submitting || !current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    const active = row ?? current;
    const idx = row ? rows.indexOf(row) : index;
    let next: Row | undefined;
    if (e.key === "Enter") {
      e.preventDefault();
      void onSelectTarget(active.id);
      return;
    }
    if (e.key === "ArrowDown") next = rows[(idx + 1) % rows.length];
    else if (e.key === "ArrowUp") next = rows[(idx + rows.length - 1) % rows.length];
    else if (e.key === "Home" && (row || !filtering)) next = rows[0];
    else if (e.key === "End" && (row || !filtering)) next = rows[rows.length - 1];
    else if (e.key === "ArrowRight" && !filtering) {
      if (expanded.has(active.id) && children.get(active.id)?.length) next = rows[idx + 1];
      else expand(active.id, true);
    } else if (e.key === "ArrowLeft" && !filtering) {
      if (expanded.has(active.id)) expand(active.id, false);
      else next = rows.find((r) => r.id === active.option?.folder.parent_id);
    } else return;
    e.preventDefault();
    if (next) {
      setSelected(next.id);
      if (row) buttons.current.get(next.id)?.focus();
    }
  };
  return (
    <div className="rv-dialog-overlay fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-3"
      onClick={() => !submitting && onClose()}>
      <div role="dialog" tabIndex={-1} ref={modal} aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg max-h-[94dvh] flex flex-col gap-3 rounded-2xl bg-zinc-900 border border-zinc-800 p-4 sm:p-5 shadow-2xl">
        <h3 id={titleId} className="shrink-0 text-sm font-semibold text-zinc-100 truncate" title={title}>{title}</h3>
        <div className="relative shrink-0">
          <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input type="search" ref={search} value={query} disabled={submitting}
            onKeyDown={(e) => onKey(e)}
            onChange={(e) => { setQuery(e.target.value); setSelected(null); }}
            aria-label={t("modal.moveSearchAria")} placeholder={t("modal.moveSearchPlaceholder")}
            className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/60 outline-none pl-9 pr-9 py-2 text-sm" />
          {query && <button type="button" aria-label={t("common.clear")} disabled={submitting}
            onClick={() => { setQuery(""); setSelected(null); }}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-1 cursor-pointer text-zinc-400">
            <X className="w-4 h-4" />
          </button>}
        </div>
        <div role="tree" aria-label={t("modal.tree")} className="h-[min(42dvh,360px)] min-h-12 overflow-auto space-y-0.5">
          {!current && <div className="p-6 text-center text-xs text-zinc-400">{t("modal.moveNoMatch")}</div>}
          {rows.map((row) => {
            const { option, id, depth } = row;
            const label = option?.name ?? root;
            const full = option ? [option.fullPath, option.shortId].filter(Boolean).join(" ") : `${root} (/)`;
            const branch = !filtering && !!children.get(id)?.length;
            const open = branch && expanded.has(id);
            const Icon = id === null ? HardDrive : open ? FolderOpen : Folder;
            const active = current.id === id;
            return (
              <div key={id ?? "__root__"} role="treeitem" aria-level={depth + 1} aria-label={full}
                aria-selected={active} aria-expanded={branch ? open : undefined}
                style={{ paddingLeft: Math.min(depth, 9) * 15 }}
                className={`flex items-center gap-0.5 rounded-xl border ${active
                  ? "bg-emerald-500/10 border-emerald-500/35 text-emerald-300"
                  : "border-transparent text-zinc-200 hover:bg-zinc-800"}`}>
                {branch ? (
                  <button type="button" disabled={submitting} tabIndex={-1}
                    aria-label={t(open ? "modal.collapseFolder" : "modal.expandFolder", { name: label })}
                    onClick={() => { setSelected(id); expand(id, !open); }}
                    className="p-2.5 cursor-pointer text-zinc-400">
                    <ChevronRight className={`w-4 h-4 transition-transform ${open ? "rotate-90" : ""}`} />
                  </button>
                ) : !filtering && <span className="w-9 shrink-0" />}
                <button type="button" title={full} aria-label={full} disabled={submitting}
                  ref={(el) => { if (el) buttons.current.set(id, el); else buttons.current.delete(id); }}
                  onKeyDown={(e) => onKey(e, row)}
                  onClick={() => { setSelected(id); if (branch) expand(id, true); }}
                  className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-left text-sm cursor-pointer rounded-lg focus-visible:outline-emerald-500">
                  <Icon className="w-4 h-4 shrink-0 text-amber-400" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{label} {option?.shortId}</span>
                    {(filtering || option?.missingParent) && option && (
                      <span className="block text-xs text-zinc-400 truncate">{option.parentPath}</span>
                    )}
                  </span>
                  {active && <Check className="w-4 h-4 shrink-0" />}
                </button>
              </div>
            );
          })}
        </div>
        <div className="text-xs text-zinc-400 truncate border-t border-zinc-800 pt-3 shrink-0" title={path}>
          {current ? path : "—"}
        </div>
        <div className="flex items-center justify-end gap-2 shrink-0">
          <span className="hidden sm:block flex-1 text-[11px] text-zinc-500">{t("modal.moveKeyboardHint")}</span>
          <button type="button" disabled={submitting} onClick={onClose}
            className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs cursor-pointer">{t("common.cancel")}</button>
          <button type="button" disabled={submitting || !current} onClick={() => current && void onSelectTarget(current.id)}
            className="px-3.5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs cursor-pointer disabled:opacity-50">
            {t(importing ? "modal.importHere" : "modal.moveHere")}
          </button>
        </div>
      </div>
    </div>
  );
}
