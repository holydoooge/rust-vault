import { useCallback, useDeferredValue, useMemo, useState } from "react";
import type { SearchFilters } from "../types";

export const tagKey = (tag: string) => tag.trim().toLowerCase();
export const TAG_LIMIT = 64;

export function useLibrarySearch(inFolder: boolean) {
  const [text, setText] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [compact, setCompact] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [custom, setCustom] = useState<SearchFilters | null>(null);
  const defaults = useMemo<SearchFilters>(() => ({
    scope: inFolder ? "subtree" : "all", tags: [], tag_match: "any",
  }), [inFolder]);
  const options = custom ?? defaults;

  // A clear or navigation must take effect immediately, including a Locate request.
  const deferred = useDeferredValue(text.trim());
  const deferredSearch = text.trim() ? deferred : "";
  const active = !!text.trim() || !!options.tags.length;
  const filters = deferredSearch || options.tags.length ? options : undefined;
  const collapse = useCallback(() => {
    setExpanded(false);
    setCompact(false);
    setPickerOpen(false);
  }, []);
  const reset = useCallback(() => {
    collapse();
    setText("");
    setCustom(null);
  }, [collapse]);

  const selected = useMemo(() => new Set(options.tags.map(tagKey)), [options.tags]);
  const toggleTag = (name: string) => {
    const key = tagKey(name);
    if (!selected.has(key) && selected.size >= TAG_LIMIT) return;
    const tags = selected.has(key)
      ? options.tags.filter(label => tagKey(label) !== key)
      : [...options.tags, name];
    setCustom({ ...options, tags, tag_match: tags.length ? options.tag_match : "any" });
  };

  return {
    text, setText, expanded, setExpanded, compact, setCompact, pickerOpen, setPickerOpen, deferredSearch,
    options, setOptions: setCustom, active, filters, collapse, reset, selected, toggleTag,
  };
}

export type LibrarySearch = ReturnType<typeof useLibrarySearch>;
