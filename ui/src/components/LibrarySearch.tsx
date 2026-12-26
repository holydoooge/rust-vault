import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Search, Tags, X } from "lucide-react";
import type { FileKind, SearchScope, TagCount } from "../types";
import { TAG_LIMIT, tagKey, type LibrarySearch } from "../hooks/useLibrarySearch";
import { useI18n } from "../i18n";
import { kindLabel } from "../utils";
import { OptionMenu } from "./OptionMenu";

export function SearchBox({ search, blocked }: { search: LibrarySearch; blocked: boolean }) {
  const { t } = useI18n();
  const wide = useRef<HTMLInputElement>(null);
  const compact = useRef<HTMLInputElement>(null);
  const { text, setText, active, setExpanded, setCompact, collapse } = search;

  useEffect(() => {
    if (blocked) return;
    const focus = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f" ||
          event.altKey || event.shiftKey || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      setExpanded(true);
      if (wide.current?.offsetWidth) {
        wide.current.focus();
        wide.current.select();
      } else {
        setCompact(true);
        compact.current?.select();
      }
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, [blocked, setCompact, setExpanded]);

  useEffect(() => {
    if (search.compact) {
      compact.current?.focus();
      compact.current?.select();
    }
  }, [search.compact]);

  useEffect(() => {
    if (!search.expanded) return;
    // Let the original target receive the click before an empty filter row collapses.
    const outside = (event: MouseEvent) => {
      // Reopening a compact keyword removes its button during this click.
      const inside = event.composedPath().some(node =>
        node instanceof Element && node.hasAttribute("data-library-search"));
      if (!inside) collapse();
    };
    document.addEventListener("click", outside);
    return () => document.removeEventListener("click", outside);
  }, [search.expanded, collapse]);

  const input = {
    type: "text", autoComplete: "off", spellCheck: false, value: text,
    placeholder: t("toolbar.searchPlaceholder"),
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setText(e.target.value),
    onFocus: () => setExpanded(true),
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing || (e.key !== "Escape" && e.key !== "Enter")) return;
      e.stopPropagation();
      if (e.key === "Escape" && !search.compact && active) search.reset();
      else collapse();
      e.currentTarget.blur();
    },
  };

  return (
    <div data-library-search="">
      <div className={`relative h-8 w-8 @min-[720px]:w-44 @min-[900px]:w-56 rounded-xl border overflow-hidden transition-colors focus-within:border-emerald-500/60 ${
        active ? "bg-emerald-500/10 border-emerald-500/40" : "bg-zinc-900 border-zinc-800"
      }`}>
        <Search className={`size-3.5 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none ${active ? "text-emerald-400" : "text-zinc-400"}`} />
        <input ref={wide} {...input} data-search-input="" aria-label={t("toolbar.searchButtonAria")}
          className="hidden @min-[720px]:block w-full h-full bg-transparent outline-none pl-7 pr-8 text-xs text-zinc-100 placeholder:text-zinc-500" />
        <button type="button" aria-label={text ? t("toolbar.clearSearch") : t("search.filters")}
          title={text ? t("toolbar.clearSearch") : t("search.filters")}
          data-show-tags={text ? undefined : ""}
          aria-expanded={text ? undefined : search.pickerOpen}
          onClick={() => {
            if (text) { setText(""); wide.current?.focus(); }
            else { setExpanded(true); search.setPickerOpen(!search.pickerOpen); }
          }}
          className="hidden @min-[720px]:grid place-items-center size-7 absolute right-0.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-emerald-400 cursor-pointer">
          {text ? <X className="size-3.5" /> : <Tags className="size-3.5" />}
        </button>
        <button type="button" data-compact-search-btn="" aria-label={t("toolbar.searchButtonAria")}
          title={text ? t("toolbar.searchCurrentTitle", { query: text }) : t("toolbar.searchButtonAria")}
          onClick={() => { setExpanded(true); setCompact(true); }}
          className="absolute inset-0 @min-[720px]:hidden cursor-pointer">
          {active && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-emerald-400" />}
        </button>
      </div>
      {search.compact && (
        <div data-compact-search-overlay="" className="absolute inset-y-0 right-3 z-30 flex items-center @min-[720px]:hidden"
          onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setCompact(false); }}>
          <div className="animate-search-unfurl relative flex items-center w-[calc(100cqw-24px)] @min-[480px]:w-72 max-w-[calc(100cqw-24px)] rounded-xl bg-zinc-900 border border-emerald-500/60 shadow-2xl">
            <Search className="size-3.5 text-emerald-400 absolute left-3 pointer-events-none" />
            <input ref={compact} {...input} aria-label={t("toolbar.searchInputAria")}
              className="w-full bg-transparent outline-none pl-8 pr-9 py-1.5 text-base sm:text-xs text-zinc-100 placeholder:text-zinc-500" />
            <button type="button" aria-label={text ? t("toolbar.clearSearch") : t("toolbar.collapseSearch")}
              onMouseDown={e => e.preventDefault()}
              onClick={() => {
                if (text) { setText(""); compact.current?.focus(); }
                else collapse();
              }}
              className="absolute right-1.5 p-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer">
              <X className="size-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function FilterChoice<T extends string>({ value, choices, label, onChange }: {
  value: T; choices: [T, string][]; label: string; onChange: (value: T) => void;
}) {
  return (
    <>
      <span className="@min-[720px]:hidden">
        <OptionMenu compact label={label} value={value} onChange={onChange}
          options={choices.map(([value, label]) => ({ value, label }))}
          className="h-8 px-2 bg-zinc-900 border border-zinc-800" />
      </span>
      <div role="group" aria-label={label} className="hidden @min-[720px]:flex items-center rounded-lg bg-zinc-900 border border-zinc-800 p-0.5">
        {choices.map(([choice, name]) => (
          <button key={choice} type="button" aria-pressed={value === choice} onClick={() => onChange(choice)}
            className="shrink-0 rounded-md px-2 py-1 text-zinc-400 hover:text-zinc-200 aria-pressed:bg-emerald-500/15 aria-pressed:text-emerald-300 cursor-pointer">
            {name}
          </button>
        ))}
      </div>
    </>
  );
}

export function SearchBar({ search, catalog, inFolder, kind }: {
  search: LibrarySearch; catalog: TagCount[]; inFolder: boolean; kind: FileKind | null;
}) {
  const { t } = useI18n();
  const { options, setOptions, selected, toggleTag, active } = search;
  const choices: [SearchScope, string][] = inFolder
    ? [["subtree", t("search.subtree")], ["current", t("search.current")], ["all", t("search.all")]]
    : [["all", t("search.all")], ["current", t("search.root")]];

  return (
    <div data-library-search="" data-search-filters="" className="flex flex-wrap items-center gap-1.5 px-3 @min-[700px]:px-5 pb-2 text-xs bg-zinc-900/25">
      <TagPicker catalog={catalog} search={search} />
      {kind ? (
        <span className="text-zinc-400 truncate">{t("search.inKind", { kind: kindLabel(kind) })}</span>
      ) : (
        <FilterChoice label={t("search.scope")} value={options.scope} choices={choices}
          onChange={scope => setOptions({ ...options, scope })} />
      )}
      {selected.size > 1 && (
        <FilterChoice label={t("search.match")} value={options.tag_match}
          choices={[["any", t("search.anyTag")], ["all", t("search.allTags")]]}
          onChange={tag_match => setOptions({ ...options, tag_match })} />
      )}
      {active && (
        <div className={`flex items-center gap-1 overflow-x-auto max-w-full min-w-0 grow basis-32 @min-[520px]:basis-24 ${
          !selected.size ? (search.compact ? "hidden" : "@min-[720px]:hidden") : ""
        }`}>
          {!!search.text.trim() && !search.compact && (
            <button type="button" onClick={() => { search.setExpanded(true); search.setCompact(true); }}
              aria-label={t("toolbar.searchCurrentTitle", { query: search.text })}
              className="inline-flex @min-[720px]:hidden items-center gap-1 max-w-40 shrink-0 px-2 py-1 rounded-lg border border-zinc-700 text-zinc-200 bg-zinc-900 cursor-pointer">
              <Search className="size-3 shrink-0 text-emerald-400" /><span className="truncate">{search.text}</span>
            </button>
          )}
          {options.tags.map(label => (
            <button key={label} type="button" title={label} aria-label={t("search.remove", { name: label })}
              onClick={() => toggleTag(label)}
              className="inline-flex max-w-44 shrink-0 items-center gap-1 rounded-lg px-2 py-1 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20 cursor-pointer">
              <span className="truncate">{label}</span><X className="size-3 shrink-0" />
            </button>
          ))}
        </div>
      )}
      <button type="button" aria-label={active ? t("search.reset") : t("toolbar.collapseSearch")}
        title={active ? t("search.reset") : t("toolbar.collapseSearch")} onClick={search.reset}
        className="inline-flex items-center gap-1 shrink-0 ml-auto p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer">
        {active && <span className="hidden @min-[680px]:inline">{t("common.clear")}</span>}
        <X className="size-3.5" />
      </button>
    </div>
  );
}

function TagPicker({ catalog, search }: { catalog: TagCount[]; search: LibrarySearch }) {
  const { t } = useI18n();
  const { selected, toggleTag, pickerOpen: open, setPickerOpen: setOpen } = search;
  const [query, setQuery] = useState("");
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [limit, setLimit] = useState(60);
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setLimit(60);
    const outside = (event: Event) => {
      if (event.target instanceof Element && !container.current?.contains(event.target) &&
          !event.target.closest("[data-show-tags]")) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open, setOpen]);
  const needle = tagKey(query);
  const matches = open && needle ? catalog.filter(item => tagKey(item.name).includes(needle)) : catalog;

  return (
    <div className="relative shrink-0" ref={container} onKeyDown={event => {
      if (open && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    }}>
      <button ref={trigger} type="button" aria-label={t("search.pick")} aria-expanded={open}
        className="flex items-center gap-1.5 px-2 h-8 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-300 hover:border-emerald-500/50 aria-expanded:border-emerald-500/50 cursor-pointer"
        onClick={() => setOpen(!open)}>
        <Tags className="size-3.5 text-emerald-400" />{t("tags.label")}<ChevronDown className="size-3.5" />
      </button>
      {open && (
        <div role="group" aria-label={t("search.pick")} className="absolute left-0 top-full mt-1 z-40 w-[min(18rem,calc(100cqw-24px))] max-h-[min(21rem,calc(100dvh-164px))] flex flex-col gap-1 p-1.5 rounded-xl bg-zinc-900 ring-1 ring-zinc-700 shadow-xl">
          {catalog.length > 0 && (
            <input aria-label={t("search.findTag")} placeholder={t("search.findTag")} value={query}
              autoComplete="off" spellCheck={false}
              onChange={event => { setQuery(event.target.value); setLimit(60); }}
              className="m-0.5 p-2 bg-zinc-950 rounded-lg focus:outline-emerald-500/50 text-zinc-100" />
          )}
          <div className="overflow-y-auto overscroll-contain">
            {matches.slice(0, limit).map(({ name, count }) => {
              const checked = selected.has(tagKey(name));
              return (
                <button key={name} type="button" aria-pressed={checked} aria-label={name} title={name}
                  disabled={!checked && selected.size >= TAG_LIMIT} onClick={() => toggleTag(name)}
                  className="flex items-center w-full px-2 py-2 gap-2 hover:bg-zinc-800 aria-pressed:text-emerald-300 aria-pressed:bg-emerald-500/10 text-zinc-200 cursor-pointer disabled:opacity-50 rounded-lg">
                  <Check className={`size-3.5 shrink-0 ${checked ? "" : "invisible"}`} />
                  <span className="truncate">{name}</span>
                  <span className="ml-auto text-zinc-500 tabular-nums" title={t("tags.total", { count })}>{count}</span>
                </button>
              );
            })}
            {matches.length > limit && (
              <button type="button" onClick={() => setLimit(limit + 60)} className="w-full p-2 text-emerald-400 cursor-pointer">{t("list.loadMore")}</button>
            )}
            {!matches.length && <p className="p-2 leading-5 text-zinc-400">{catalog.length ? t("tags.noMatch") : t("tags.empty")}</p>}
            {selected.size >= TAG_LIMIT && <p className="p-2 text-amber-400">{t("tags.limit")}</p>}
          </div>
        </div>
      )}
    </div>
  );
}

export function EntryMetadata({ path, tags, search, selecting }: {
  path?: string; tags?: string[]; search: LibrarySearch; selecting: boolean;
}) {
  const { t } = useI18n();
  const [showAll, setShowAll] = useState(false);
  if (!path && !tags?.length) return null;
  return (
    <div className="mt-1 min-w-0 text-[11px] font-normal">
      {path && <div className="truncate leading-4 text-zinc-400" title={path}>{path}</div>}
      {!!tags?.length && (
        <div className={`flex items-center gap-1 mt-1 ${showAll ? "flex-wrap" : ""}`} title={tags.join(" · ")}>
          {(showAll ? tags : tags.slice(0, 2)).map(label => {
            const chosen = search.selected.has(tagKey(label));
            return selecting ? (
              <span key={label} className="truncate px-1.5 py-0.5 rounded-md text-emerald-300 bg-emerald-500/10">{label}</span>
            ) : (
              <button key={label} type="button" aria-label={t("search.filterBy", { name: label })} aria-pressed={chosen}
                className="truncate max-w-[min(10rem,100%)] px-1.5 py-0.5 rounded-md text-emerald-300 bg-emerald-500/10 hover:bg-emerald-500/20 aria-pressed:ring-1 ring-emerald-500/50 cursor-pointer"
                disabled={!chosen && search.selected.size >= TAG_LIMIT}
                onClick={event => { event.stopPropagation(); search.toggleTag(label); }}>
                {label}
              </button>
            );
          })}
          {tags.length > 2 && (selecting
            ? !showAll && <span className="text-zinc-400">+{tags.length - 2}</span>
            : <button type="button" aria-expanded={showAll} aria-label={t("tags.toggle")}
                className="shrink-0 inline-flex items-center px-1 py-0.5 text-zinc-400 hover:text-emerald-300 cursor-pointer"
                onClick={event => { event.stopPropagation(); setShowAll(!showAll); }}>
                {showAll ? <ChevronDown className="size-3 rotate-180" /> : `+${tags.length - 2}`}
              </button>
          )}
        </div>
      )}
    </div>
  );
}
