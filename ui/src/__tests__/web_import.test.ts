import { describe, expect, it, vi } from "vitest";
import { prepareWebImport, type UploadPlan } from "../webImport";
import { extractDroppedEntries } from "../dragDrop";

describe("shared import exclusions", () => {
  it("plans by path alone, omits filtered contents and keeps allowed ancestors and empty directories", async () => {
    const files = [
      { file: new File(["private metadata"], ".DS_Store"), relativePath: "Album/.DS_Store" },
      { file: new File(["ignore"], "a.txt"), relativePath: "Album/Cache/a.txt" },
      { file: new File(["ignore"], "b.txt"), relativePath: "Album/Cache/b.txt" },
      { file: new File(["keep"], ".env"), relativePath: "Album/.env" },
    ];
    const plan = vi.fn(async (): Promise<UploadPlan> => ({
      show_skipped: true,
      excluded: [
        { index: 0, path: "Album/.DS_Store", reason: "system_file", is_folder: false },
        { index: 1, path: "Album/Cache", reason: "custom_pattern", is_folder: true },
        { index: 2, path: "Album/Cache", reason: "custom_pattern", is_folder: true },
        { index: 4, path: "Album/Cache", reason: "custom_pattern", is_folder: true },
      ],
    }));
    const result = await prepareWebImport([{ files, emptyDirs: ["Album/Cache/Empty", "Other"] }], plan);
    expect(plan).toHaveBeenCalledWith([
      ...files.map(({ relativePath }) => ({ path: relativePath, is_folder: false })),
      { path: "Album/Cache/Empty", is_folder: true },
      { path: "Other", is_folder: true },
    ]);
    expect(result.summary.skipped_items.map(row => row.path)).toEqual(["Album/.DS_Store", "Album/Cache"]);
    expect(result.form?.getAll("files").map(f => (f as File).name)).toEqual([".env"]);
    expect(result.form?.getAll("rel_path")).toEqual(["Album/.env"]);
    expect(result.form?.getAll("empty_dir")).toEqual(["Album", "Other"]);
  });

  it("uses independent offsets for each 512-item batch and sends nothing for an entirely excluded selection", async () => {
    const files = Array.from({ length: 515 }, (_, i) => ({
      file: new File(["test"], i + ".tmp"), relativePath: null,
    }));
    const sizes: number[] = [];
    const plan = await prepareWebImport([{ files, emptyDirs: [] }], async paths => {
      sizes.push(paths.length);
      return { show_skipped: false, excluded: paths.map((item, index) => ({ ...item, index, reason: "custom_pattern" })) };
    });
    expect(sizes).toEqual([512, 3]);
    expect(plan.form).toBeNull();
    expect(plan.summary.show_skipped).toBe(false);
    expect(plan.summary.skipped_items).toHaveLength(files.length);
  });

  it("checks duplicate roots under their original names before requesting separate destination trees", async () => {
    const groups = ["one", "two"].map(name => ({
      files: [{ file: new File([name], name), relativePath: "Build/" + name }],
      emptyDirs: ["Build/Empty"],
    }));
    const dropped = await prepareWebImport(groups, async paths => ({
      show_skipped: true,
      excluded: paths.flatMap(({path}, index) => path.startsWith("Build/") ? [{
        path: "Build", is_folder: true, index, reason: "custom_pattern" as const,
      }] : []),
    }));
    expect(dropped.form).toBeNull();
    expect(dropped.summary.skipped_items.map(s => s.path)).toEqual(["Build", "Build"]);
    const kept = await prepareWebImport(groups, async () => ({ show_skipped: true, excluded: [] }));
    expect(Array.from(kept.form!.keys())).toEqual([
      "rel_path", "files", "empty_dir", "next_group", "rel_path", "files", "empty_dir",
    ]);
    expect(kept.form!.getAll("rel_path")).toEqual(["Build/one", "Build/two"]);
  });

  it("keeps a readable reason when the browser cannot open a dropped file", async () => {
    const entry = { name: "gone.txt", isFile: true, isDirectory: false,
      file: (_ok: unknown, error: () => void) => error() };
    const drop = await extractDroppedEntries({
      items: [{ kind: "file", webkitGetAsEntry: () => entry }], files: [],
    } as unknown as DataTransfer);
    expect(drop.groups[0].files).toEqual([]);
    expect(drop.skippedItems).toEqual([{ path: "gone.txt", is_folder: false, reason: "unreadable" }]);
  });
});
