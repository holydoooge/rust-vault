import type { FileKind, SpaceUsage } from "../../types";

export type SpaceMode = "folders" | "kinds" | "files";
export type SpaceMetric = "disk_size" | "size";
export type UsageFile = SpaceUsage["files"][number];
export interface SpaceNode {
  key: string;
  name: string;
  bytes: number;
  count: number;
  file?: UsageFile;
  kind?: FileKind;
  range?: [number, number];
  children: SpaceNode[];
}

export function descending(a: SpaceNode, b: SpaceNode) {
  return b.bytes - a.bytes || b.count - a.count || a.name.localeCompare(b.name) || a.key.localeCompare(b.key);
}

function group(key: string, name: string, children: SpaceNode[]): SpaceNode {
  return {
    key, name, children,
    bytes: children.reduce((sum, item) => sum + item.bytes, 0),
    count: children.reduce((sum, item) => sum + item.count, 0),
  };
}

// Build the hierarchy once, then roll totals up from leaves. Do not recurse
// through user-created folder chains or count missing parents twice.
export function buildSpaceTree(data: SpaceUsage, metric: SpaceMetric, mode: SpaceMode): SpaceNode {
  const root = group("root", "", []);
  const folders = new Map<string, SpaceNode>();
  const kinds = new Map<FileKind, SpaceNode>();
  if (mode === "folders") {
    for (const f of data.folders) folders.set(f.id, group("folder-" + f.id, f.name, []));
    const parents = new Map(data.folders.map(f => [f.id, f.parent_id]));
    const linked = new Set<string>();
    for (const f of data.folders) {
      let id: string | null = f.id;
      const pending = new Set<string>();
      while (id !== null && folders.has(id) && !linked.has(id)) {
        if (pending.has(id)) { parents.set(id, null); break; }
        pending.add(id);
        id = parents.get(id) ?? null;
      }
      for (const item of pending) {
        const parent = folders.get(parents.get(item) ?? "") ?? root;
        parent.children.push(folders.get(item)!);
        linked.add(item);
      }
    }
  }
  for (const f of data.files) {
    let parent = root;
    if (mode === "kinds") {
      const existing = kinds.get(f.kind);
      if (existing) parent = existing;
      else {
        parent = { ...group("kind-" + f.kind, f.kind, []), kind: f.kind };
        kinds.set(f.kind, parent);
        root.children.push(parent);
      }
    } else if (mode === "folders") {
      parent = folders.get(f.folder_id ?? "") ?? root;
    }
    parent.children.push({
      key: "file-" + f.id, name: f.name, bytes: f[metric], count: 1, file: f, children: [],
    });
  }
  const order = [root];
  for (const entry of order) {
    for (const child of entry.children) if (!child.file) order.push(child);
  }
  for (const entry of order.reverse()) {
    entry.children = entry.children.filter(n => n.count > 0).sort(descending);
    for (const child of entry.children) {
      entry.bytes += child.bytes;
      entry.count += child.count;
    }
  }
  return root;
}

function section(items: SpaceNode[], start: number, end: number, remainder = false): SpaceNode {
  const key = remainder ? "rest" : `range-${start}`;
  return { ...group(key, `${start + 1}–${end}`, items.slice(start, end)), range: [start, end] };
}

// Store only keys and range bounds for navigation. A size toggle can reuse
// the selected folder without holding on to an obsolete tree or sort order.
export type SpaceStep = Pick<SpaceNode, "key" | "range">;
export function followSteps(root: SpaceNode, steps: SpaceStep[]) {
  const trail: SpaceNode[] = [];
  let parent = root;
  for (const step of steps) {
    const child = step.range ? section(parent.children, ...step.range, step.key === "rest")
      : parent.children.find(n => n.key === step.key);
    if (!child) break;
    trail.push(child);
    parent = child;
  }
  return trail;
}

export function visibleBlocks(items: SpaceNode[], total: number, width: number, height: number) {
  if (total <= 0 || !width || !height) return [];
  const visible: SpaceNode[] = [];
  const area = width * height;
  const max = Math.min(16, Math.max(5, Math.floor(area / 9200)));
  for (const item of items) {
    if (item.bytes <= 0 || visible.length >= max || item.bytes * area / total < 4700) break;
    visible.push(item);
  }
  // A folder of thousands of similarly sized files would otherwise be
  // almost entirely "more", with a new "more" button at every level.
  if (!visible.length && items.length > max) {
    for (let i = 0; i < max; i++) {
      const start = Math.floor(i * items.length / max);
      const end = Math.floor((i + 1) * items.length / max);
      const block = end - start === 1 ? items[start] : section(items, start, end);
      if (block.bytes > 0) visible.push(block);
    }
    return visible;
  }
  if (!visible.length) return items.filter(n => n.bytes > 0);
  const remaining = items.length - visible.length;
  if (remaining === 1 && items.at(-1)!.bytes > 0) visible.push(items.at(-1)!);
  else if (remaining > 1) {
    const others = section(items, visible.length, items.length, true);
    if (others.bytes > 0) visible.push(others);
  }
  return visible.sort(descending);
}

export interface Tile { node: SpaceNode; x: number; y: number; w: number; h: number }

// Squarified treemap. Grow each strip along the shorter edge until adding
// the next area worsens its most elongated rectangle.
export function packSpaceMap(blocks: SpaceNode[], width: number, height: number): Tile[] {
  const items = blocks.filter(n => n.bytes > 0);
  const total = items.reduce((n, v) => n + v.bytes, 0);
  if (!total || width <= 0 || height <= 0) return [];
  const scale = width * height / total;
  const areas = items.map(item => item.bytes * scale);
  const tiles: Tile[] = [];
  let x = 0, y = 0, w = width, h = height;
  for (let i = 0; i < items.length;) {
    const vertical = w >= h;
    const edge = vertical ? h : w;
    let sum = areas[i], end = i + 1;
    const worst = (area: number, smallest: number) =>
      Math.max(edge ** 2 * areas[i] / area ** 2, area ** 2 / (edge ** 2 * smallest));
    while (end < areas.length && worst(sum + areas[end], areas[end]) <= worst(sum, areas[end - 1])) {
      sum += areas[end++];
    }
    const thickness = end === items.length ? (vertical ? w : h) : sum / edge;
    let used = 0;
    for (; i < end; i++) {
      const length = i === end - 1 ? edge - used : areas[i] / thickness;
      tiles.push(vertical
        ? { node: items[i], x, y: y + used, w: thickness, h: length }
        : { node: items[i], x: x + used, y, w: length, h: thickness });
      used += length;
    }
    if (vertical) { x += thickness; w -= thickness; }
    else { y += thickness; h -= thickness; }
  }
  return tiles;
}
