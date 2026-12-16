import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { MoveFilesModal } from "../components/MoveFilesModal";
import { buildFolderMoveOptions } from "../folderPaths";
import type { FolderEntry } from "../types";
import { setGlobalLanguage } from "../i18n";

const folder = (id: string, name: string, parent_id: string | null = null): FolderEntry => ({
  id, name, parent_id,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  deleted_at: null,
});

function openDialog() {
  setGlobalLanguage("zh-CN", { persistStorage: false, syncDesktop: false });
  const user = userEvent.setup();
  const onClose = vi.fn();
  const onSelectTarget = vi.fn();
  render(
    <MoveFilesModal
      files={[]}
      allFolders={[folder("folder-1", "WorkDocs")]}
      onSelectTarget={onSelectTarget}
      onClose={onClose}
    />
  );
  return { user, onClose, onSelectTarget, search: screen.getByRole("searchbox") };
}

describe("Move dialog keyboard and destination identity", () => {
  it("honors Enter on Cancel after filtering", async () => {
    const { user, search, onClose, onSelectTarget } = openDialog();
    await user.type(search, "WorkDocs");
    const cancel = screen.getByRole("button", { name: "取消" });
    for (let n = 0; n < 5 && document.activeElement !== cancel; n++) await user.tab();
    expect(cancel).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onSelectTarget).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("selects the focused folder after Tab, regardless of the search highlight", async () => {
    const { user, onSelectTarget } = openDialog();
    await user.tab();
    await user.tab();
    expect(screen.getByRole("button", { name: "/WorkDocs" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onSelectTarget).toHaveBeenCalledExactlyOnceWith("folder-1");
  });

  it("cycles focus from the directory picker to its search box without reaching the background", async () => {
    const { user, search } = openDialog();
    expect(search).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "移动到这里" })).toHaveFocus();
    await user.tab();
    expect(search).toHaveFocus();
  });

  it("does not treat composition keys as commands", async () => {
    const { user, search, onClose, onSelectTarget } = openDialog();
    await user.type(search, "Work");
    fireEvent.compositionStart(search);
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    fireEvent.keyDown(search, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(search, { key: "Escape", isComposing: true });
    expect(onSelectTarget).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("resolves child-first paths with missing ancestors and distinguishes a cycle", () => {
    const paths = buildFolderMoveOptions([
      folder("leaf", "C", "middle"), folder("middle", "B", "first"),
      folder("first", "A", "missing"), folder("cycle", "D", "cycle"),
    ], "Unknown");
    expect(paths.find((item) => item.name === "C")).toMatchObject({
      fullPath: "/Unknown/A/B/C", parentPath: "/Unknown/A/B", missingParent: true,
    });
    expect(paths.find((item) => item.name === "D")?.fullPath).toBe("/Unknown/D");
  });

  it("disambiguates children of same-name parents even with colliding short IDs", () => {
    const options = buildFolderMoveOptions([
      folder("parent-a", "资料"), folder("parent-b", "资料"),
      folder("child-a", "照片", "parent-a"), folder("child-b", "照片", "parent-b"),
    ], "缺少父目录");
    const labels = options.filter(o => o.name === "照片").map(o => o.fullPath + o.shortId);
    expect(labels).toEqual(["/资料/照片#child-a", "/资料/照片#child-b"]);
  });
});
