import { describe, expect, it } from "vitest";
import {
  buildSpaceTree, followSteps, packSpaceMap, visibleBlocks, hitSpaceMap, kindBreakdown, nestedSpaceMap, tileTrail, type UsageFile,
} from "../components/organization/spaceMap";
import type { SpaceUsage } from "../types";

const file = (id: string, size: number, folder_id: string | null = null): UsageFile =>
  ({ id, name: id, folder_id, kind: "text", size, disk_size: size + 10 });
const usage = (files: UsageFile[], folders: SpaceUsage["folders"] = []): SpaceUsage =>
  ({ files, folders, trash_size: 5000, trash_disk_size: 5010, trash_files: 1, missing_blobs: 0 });

describe("Vault space map", () => {
  it("rolls totals up once, survives missing parents and cycles, and excludes trash", () => {
    const data = usage([
      { ...file("photo", 500, "b"), kind: "image" },
      file("inner", 60, "a"), file("lost", 100, "orphan"),
      file("direct", 25), file("zero", 0, "deleted"),
    ], [
      { id: "a", parent_id: "b", name: "A" }, { id: "b", parent_id: "a", name: "B" },
      { id: "orphan", parent_id: "deleted", name: "Recovered" },
      { id: "empty", parent_id: null, name: "Empty" },
    ]);
    const root = buildSpaceTree(data, "size", "folders");
    expect([root.count, root.bytes]).toEqual([5, 685]);
    expect(root.children.map(n => n.bytes)).toEqual([560, 100, 25, 0]);
    const trail = followSteps(buildSpaceTree(data, "disk_size", "folders"), [{ key: "folder-a" }, { key: "folder-b" }]);
    expect(trail.map(n => n.bytes)).toEqual([580, 510]);
    const kinds = buildSpaceTree(data, "size", "kinds");
    expect(kinds.children.map(n => [n.kind, n.count, n.bytes])).toEqual([["image", 1, 500], ["text", 4, 185]]);
    expect(buildSpaceTree(data, "disk_size", "files").children.map(n => n.file?.id))
      .toEqual(["photo", "lost", "inner", "direct", "zero"]);
  });

  it("handles deep folder chains without recursive calls", () => {
    const folders = Array.from({ length: 12000 }, (_, i) => ({
      id: String(i), name: "dir", parent_id: i ? String(i - 1) : null,
    })).reverse();
    const data = usage([file("deep", 512, folders[0].id)], folders);
    const root = buildSpaceTree(data, "size", "folders");
    expect(root.bytes).toBe(512);
    expect(root.count).toBe(1);
    const cells = nestedSpaceMap(root, 540, 380);
    expect(cells.length).toBeLessThan(24);
    expect(cells.at(-1)?.header).toBe(0);
  });

  it("lays out visible grandchildren, reserves clickable headers and drills into their full ancestry", () => {
    const data = usage([file("vacation", 820, "b"), file("other", 82, "b"), file("note", 44, "a"), file("root", 141)], [
      { id: "a", parent_id: null, name: "A" }, { id: "b", parent_id: "a", name: "B" },
    ]);
    const root = buildSpaceTree(data, "size", "folders");
    const cells = nestedSpaceMap(root, 980, 460);
    expect(cells).toHaveLength(6);
    const inner = cells.find(c => c.node.name === "B")!;
    const child = cells.find(c => c.node.name === "vacation")!;
    expect(child.parent).toBe(inner);
    expect(hitSpaceMap(cells, inner.x + 10, inner.y + 10)).toBe(inner);
    expect(hitSpaceMap(cells, child.x + 1, child.y + 1)).toBe(child);
    expect(hitSpaceMap(cells, -1, 0)).toBeUndefined();
    expect(followSteps(root, tileTrail(inner)).map(n => n.name)).toEqual(["A", "B"]);
    for (const cell of cells) {
      if (cell.parent) {
        const p = cell.parent;
        expect(cell.y).toBeGreaterThanOrEqual(p.y + p.header);
        expect(cell.x).toBeGreaterThan(p.x);
        expect(cell.x + cell.w).toBeLessThan(p.x + p.w);
        expect(cell.y + cell.h).toBeLessThan(p.y + p.h);
      }
    }
  });

  it.each([[324, 205], [810, 410], [272, 500]])("fills %d × %d without overlap or area distortion", (w, h) => {
    const data = usage([42, 28, 16, 12, 9, 5, 3, 1, 0].map((n, i) => file("f" + i, n)));
    const root = buildSpaceTree(data, "size", "files");
    const blocks = visibleBlocks(root.children, root.bytes, w, h);
    const tiles = packSpaceMap(blocks, w, h);
    expect(tiles.reduce((sum, t) => sum + t.w * t.h, 0)).toBeCloseTo(w * h, 6);
    for (const [i, tile] of tiles.entries()) {
      expect(tile.w * tile.h / (w * h)).toBeCloseTo(tile.node.bytes / root.bytes, 8);
      expect(tile.w).toBeGreaterThan(0);
      expect(tile.h).toBeGreaterThan(0);
      expect(tile.x).toBeGreaterThanOrEqual(0);
      expect(tile.y).toBeGreaterThanOrEqual(0);
      expect(tile.x + tile.w).toBeLessThanOrEqual(w + 1e-6);
      expect(tile.y + tile.h).toBeLessThanOrEqual(h + 1e-6);
      for (const other of tiles.slice(i + 1)) {
        const x = Math.min(tile.x + tile.w, other.x + other.w) - Math.max(tile.x, other.x);
        const y = Math.min(tile.y + tile.h, other.y + other.h) - Math.max(tile.y, other.y);
        expect(Math.min(x, y)).toBeLessThan(1e-6);
      }
    }
  });

  it("turns thousands of equal small files into bounded, navigable groups including the last item", () => {
    const data = usage(Array.from({ length: 3001 }, (_, i) => file(String(i), 7)));
    const root = buildSpaceTree(data, "size", "files");
    const blocks = visibleBlocks(root.children, root.bytes, 370, 230);
    expect(blocks.length).toBe(3001);
    const compact = visibleBlocks(root.children, root.bytes, 168, 149);
    expect(compact.length).toBeLessThanOrEqual(10);
    expect(kindBreakdown(compact[0])).toEqual([["text", compact[0].bytes]]);
    const tiny = visibleBlocks(root.children, root.bytes, 48, 48);
    expect(tiny.length).toBeGreaterThan(1);
    expect(tiny.every(n => n.count < root.count)).toBe(true);
    expect(compact.flatMap(block => block.children).sort((a, b) => a.name.localeCompare(b.name))).toEqual(root.children);
    const last = compact.find(block => block.range?.[1] === 3001)!;
    expect(followSteps(root, [last])[0].children.at(-1)).toBe(root.children.at(-1));
    expect(last.count).toBeLessThan(500);
    expect(visibleBlocks(root.children, 0, 110, 120)).toEqual([]);
    expect(packSpaceMap(buildSpaceTree(usage([file("empty", 0)]), "size", "files").children, 300, 200)).toEqual([]);
  });
});
