import { blockedMoveTargets, type MoveItems } from "../folderPaths";
import { tGlobal } from "../i18n/core";
import type { FolderEntry } from "../types";

export interface MoveOptions {
  folders: FolderEntry[];
  path: (id: string | null) => string;
  items: (sourceKey: string) => MoveItems;
  commit: (items: MoveItems, target: string | null) => Promise<void>;
}

// Keep the destination visible even when a deeply nested path would push it
// out of the drag badge. Retain complete path segments wherever possible.
function compactPath(path: string) {
  if (path.length <= 30) return path;
  const start = path.indexOf("/", path.length - 29);
  return "…" + path.slice(start > 0 ? start : path.lastIndexOf("/"));
}

// Keep vault IDs and filenames in this window. Native file drags remain
// exclusively for importing files from outside the application.
export function createMoveDrag(
  workspace: HTMLElement, source: HTMLElement, badge: HTMLElement, options: MoveOptions
) {
  const items = options.items(source.dataset.selectionKey!);
  const blocked = blockedMoveTargets(options.folders, items.folders);
  const folders = new Set(options.folders.filter(f => !f.deleted_at).map(f => f.id));
  const parents = new Set<string | null>();
  for (const file of items.files) {
    if (!file.folder_id || !blocked.has(file.folder_id)) parents.add(file.folder_id);
  }
  for (const folder of items.folders) {
    if (!folder.parent_id || !blocked.has(folder.parent_id)) parents.add(folder.parent_id);
  }

  const count = items.files.length + items.folders.length;
  badge.dataset.count = String(count);
  badge.dataset.active = "true";
  source.dataset.moveSource = "";
  let hovered: HTMLElement | null = null;
  let destination: string | null | undefined;
  let width = 0;
  let height = 0;

  function highlight(target: HTMLElement | null) {
    if (hovered) delete hovered.dataset.moveHover;
    hovered = target;
    destination = undefined;
    let label = tGlobal("drag.moveHint");
    if (target) {
      // The root uses an empty attribute. A missing target is never the root.
      const id = target.dataset.moveTarget || null;
      if (id && blocked.has(id)) {
        label = tGlobal("drag.moveNested");
      } else if (parents.size === 1 && parents.has(id)) {
        label = tGlobal("drag.moveSame");
      } else if (parents.size && (!id || folders.has(id))) {
        destination = id;
        label = tGlobal("drag.moveTo", { folder: id ? compactPath(options.path(id)) : tGlobal("common.rootFolder") });
      }
      target.dataset.moveHover = destination === undefined ? "blocked" : "allowed";
    }
    badge.dataset.state = workspace.dataset.moveCursor = target?.dataset.moveHover ?? "moving";
    badge.dataset.label = label;
    width = badge.offsetWidth;
    height = badge.offsetHeight;
  }

  function update(x: number, y: number) {
    // Pointer capture keeps delivering events to the source. Hit-test again
    // on release so even a fast drop between animation frames lands correctly.
    const target = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-move-target]") ?? null;
    if (hovered !== target || !width) highlight(target);
    const left = x + width + 22 <= window.innerWidth ? x + 14 : Math.max(6, x - width - 14);
    const top = y + height + 22 <= window.innerHeight ? y + 14 : Math.max(6, y - height - 14);
    badge.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  function dispose() {
    if (hovered) delete hovered.dataset.moveHover;
    delete workspace.dataset.moveCursor;
    delete source.dataset.moveSource;
    delete badge.dataset.active;
    delete badge.dataset.label;
    delete badge.dataset.count;
    delete badge.dataset.state;
  }

  function commit() {
    if (destination !== undefined) void options.commit(items, destination);
  }

  return { update, dispose, commit };
}
