import type { FileEntry, FolderEntry, RenameChange } from "./types";

// Keep dotfiles and extensionless names intact. Match vault-core names::split_name.
export function splitFilename(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}

export type RenameRule =
  | { mode: "affix"; prefix: string; suffix: string }
  | { mode: "replace"; find: string; replacement: string }
  | { mode: "number"; base: string; separator: string; start: string; digits: string };

export function initialRule(mode: RenameRule["mode"]): RenameRule {
  switch (mode) {
    case "affix": return { mode, prefix: "", suffix: "" };
    case "replace": return { mode, find: "", replacement: "" };
    case "number": return { mode, base: "", separator: "-", start: "1", digits: "3" };
  }
}

// Input arrays are in visible order, independent of the order of selection.
export function renameSelection(folders: FolderEntry[], files: FileEntry[]): RenameChange[] {
  return [
    ...folders.map((f) => ({
      kind: "folder" as const, id: f.id, parent_id: f.parent_id, old_name: f.name, new_name: f.name,
    })),
    ...files.map((f) => ({
      kind: "file" as const, id: f.id, parent_id: f.folder_id, old_name: f.name, new_name: f.name,
    })),
  ];
}

export function renamePreview(entries: RenameChange[], rule: RenameRule): RenameChange[] | null {
  if (rule.mode === "number" && (
    !/^\d{1,12}$/.test(rule.start) || !/^\d{1,2}$/.test(rule.digits)
    || Number(rule.digits) < 1 || Number(rule.digits) > 12
  )) return null;
  return entries.map((entry, i) => {
    const [stem, ext] = entry.kind === "file" ? splitFilename(entry.old_name) : [entry.old_name, ""];
    let name = stem;
    switch (rule.mode) {
      case "affix": name = rule.prefix + stem + rule.suffix; break;
      case "replace":
        // Treat both fields literally, including regex metacharacters and "$&".
        if (rule.find) name = stem.split(rule.find).join(rule.replacement);
        break;
      case "number":
        name = (rule.base ? rule.base + rule.separator : "")
          + String(Number(rule.start) + i).padStart(Number(rule.digits), "0");
        break;
    }
    return { ...entry, new_name: name + ext };
  });
}
