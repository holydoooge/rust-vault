import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearSessionCoverCache } from "../components/MediaCover";
import { DialogProvider } from "../components/AppDialog";
import { FileToolsModal, type FileToolsRequest } from "../components/organization/FileToolsModal";
import { DEFAULT_LIBRARY } from "../hooks/useLibraryPreferences";
import { setGlobalLanguage } from "../i18n";
import { renamePreview, splitFilename } from "../rename";
import type { DuplicateReport, FolderEntry, RenameChange, RenameIssue } from "../types";

const api = vi.hoisted(() => ({
  previewNameRepairs: vi.fn(),
  previewRename: vi.fn(),
  batchRename: vi.fn(),
  getThumbUrl: vi.fn(),
  scanDuplicates: vi.fn(),
  duplicateProgress: vi.fn(),
  trashDuplicates: vi.fn(),
  cancelDuplicateJob: vi.fn(),
}));
vi.mock("../api", () => ({ vaultApi: api }));

const timestamp = "2026-01-01T00:00:00Z";
const folder: FolderEntry = {
  id: "parent", parent_id: null, name: "Photos", created_at: timestamp, updated_at: timestamp, deleted_at: null,
};
const file: RenameChange = {
  kind: "file", id: "copy", parent_id: folder.id, old_name: "Pic.1.png", new_name: "Pic.1.png",
};
const dir: RenameChange = {
  kind: "folder", id: "dir", parent_id: null, old_name: "A.B", new_name: "A.B",
};
const photo = { kind: "image" as const, mime_type: "image/png", thumb_blob_id: "thumb" };
const report: DuplicateReport = {
  revision: 42, total_files: 10, checked_files: 5, unreadable_files: 1,
  groups: [{ size: 1024, files: [
    { ...photo, id: "original", name: "Photo.png", folder_id: folder.id, created_at: timestamp },
    { ...photo, id: "second", name: "Other.jpeg", folder_id: null, created_at: timestamp },
    { ...photo, id: "third", name: "New.png", folder_id: folder.id, created_at: timestamp },
  ] }],
};

function setup(request: FileToolsRequest = { type: "tools" }, readOnly = false, fileThumbnails = true) {
  const user = userEvent.setup();
  const onChanged = vi.fn();
  const onClose = vi.fn();
  const { unmount } = render(
    <DialogProvider>
      <FileToolsModal request={request} library={{ ...DEFAULT_LIBRARY, fileThumbnails }} updateLibrary={vi.fn()}
        readOnly={readOnly} allFolders={[folder]} onClose={onClose} onChanged={onChanged} />
    </DialogProvider>
  );
  const tools = within(screen.getByRole("dialog"));
  return { tools, user, onChanged, onClose, unmount };
}

beforeEach(() => {
  vi.resetAllMocks();
  clearSessionCoverCache();
  setGlobalLanguage("zh-CN", { persistStorage: false, syncDesktop: false });
  api.previewNameRepairs.mockResolvedValue([]);
  api.previewRename.mockResolvedValue([]);
  api.batchRename.mockResolvedValue(1);
  api.getThumbUrl.mockImplementation((id: string) => Promise.resolve(`/thumb/${id}`));
  api.scanDuplicates.mockResolvedValue(report);
  api.duplicateProgress.mockResolvedValue(null);
  api.cancelDuplicateJob.mockResolvedValue(true);
  api.trashDuplicates.mockResolvedValue(2);
});

describe("Filename rules", () => {
  it("splits the last extension, respects dotfiles, preserves folders, and treats replacement text literally", () => {
    expect(splitFilename("archive.tar.gz")).toEqual(["archive.tar", ".gz"]);
    expect(splitFilename(".env")).toEqual([".env", ""]);
    expect(splitFilename("README")).toEqual(["README", ""]);
    expect(splitFilename("a.")).toEqual(["a.", ""]);
    const apply = (rule: Parameters<typeof renamePreview>[1]) =>
      renamePreview([file, dir], rule)?.map((c) => c.new_name);
    expect(apply({ mode: "affix", prefix: "新-", suffix: "-完" })).toEqual(["新-Pic.1-完.png", "新-A.B-完"]);
    expect(apply({ mode: "replace", find: ".", replacement: "$&" })).toEqual(["Pic$&1.png", "A$&B"]);
    expect(apply({ mode: "replace", find: "", replacement: "x" })).toEqual(["Pic.1.png", "A.B"]);
    const series = { mode: "number", base: "Set", start: "9", digits: "2", separator: " " } as const;
    expect(apply(series)).toEqual(["Set 09.png", "Set 10"]);
    expect(apply({ ...series, digits: "0" })).toBeUndefined();
    expect(apply({ ...series, start: "-1" })).toBeUndefined();
  });

  it("prevents an earlier validation response from unblocking a preview with a real conflict", async () => {
    let resolve!: (issues: RenameIssue[]) => void;
    api.previewRename.mockImplementationOnce(() => new Promise<RenameIssue[]>(done => { resolve = done; }));
    api.previewRename.mockResolvedValueOnce([{ row: 0, problem: "conflict" }]);
    const { tools, user } = setup({ type: "rename", entries: [file, dir] });
    const apply = tools.getByRole("button", { name: "应用改名" });
    expect(apply).toBeDisabled();
    fireEvent.change(tools.getByLabelText("后缀"), { target: { value: "X" } });
    await waitFor(() => expect(api.previewRename).toHaveBeenCalledTimes(1));
    fireEvent.change(tools.getByLabelText("后缀"), { target: { value: "Y" } });
    expect(apply).toBeDisabled();
    await tools.findByText(/此目录中有重名/);
    await act(async () => resolve([]));
    expect(apply).toBeDisabled();
    await user.click(tools.getByRole("button", { name: "仅看问题项 (1)" }));
    expect(tools.queryByText("A.BY")).toBeNull();
    expect(tools.getByText("Pic.1Y.png")).toBeInTheDocument();
    expect(api.batchRename).not.toHaveBeenCalled();
  });

  it("repairs only the displayed plan and requires an explicit confirmation, including after cancellation", async () => {
    const plan = [{ ...file, new_name: "Pic.1 (2).png" }];
    api.previewNameRepairs.mockResolvedValue(plan);
    const { tools, user, onChanged, onClose } = setup();
    await user.click(tools.getByRole("button", { name: "重名修复" }));
    expect(await tools.findByText("Pic.1 (2).png")).toBeInTheDocument();
    expect(tools.getByText("/Photos")).toBeInTheDocument();
    expect(api.batchRename).not.toHaveBeenCalled();
    await user.click(tools.getByRole("button", { name: "一键修复" }));
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
    expect(api.batchRename).not.toHaveBeenCalled();
    await user.click(tools.getByRole("button", { name: "一键修复" }));
    await user.click(screen.getByRole("button", { name: "确认修复" }));
    await waitFor(() => expect(api.batchRename).toHaveBeenCalledWith(plan, true));
    expect(onChanged).toHaveBeenCalledWith("已修复 1 个重名项");
  });

  it("requires a new preview after the repair plan becomes stale", async () => {
    api.previewNameRepairs.mockResolvedValueOnce([{ ...file, new_name: "Pic.1 (1).png" }]);
    api.batchRename.mockRejectedValueOnce(new Error("重名列表已变化，请重新预览"));
    const { tools, user, onChanged } = setup();
    await user.click(tools.getByRole("button", { name: "重名修复" }));
    await user.click(await tools.findByRole("button", { name: "一键修复" }));
    await user.click(screen.getByRole("button", { name: "确认修复" }));
    expect(await tools.findByRole("alert")).toHaveTextContent("未能应用改名");
    expect(tools.getByRole("button", { name: "一键修复" })).toBeDisabled();
    await user.click(tools.getByRole("button", { name: "重试" }));
    expect(await tools.findByText("未发现同目录下的重名项")).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe("Duplicate cleanup", () => {
  it.each([true, false])("loads duplicate thumbnails only on demand with thumbnails=%s", async (enabled) => {
    const { user, tools } = setup({ type: "tools" }, false, enabled);
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    const row = (await tools.findByLabelText("/Photos/Photo.png")).closest("label")!;
    expect(api.getThumbUrl).not.toHaveBeenCalled();
    act(() => { row.querySelector("[data-media-cover]")!.dispatchEvent(new Event("test-visible")); });
    if (enabled) {
      expect(await within(row).findByAltText("Photo.png")).toHaveAttribute("src", "/thumb/original");
      expect(api.getThumbUrl).toHaveBeenCalledTimes(1);
    } else {
      expect(api.getThumbUrl).not.toHaveBeenCalled();
      expect(row.querySelector("img")).toBeNull();
    }
  });

  it("reports recoverable space and paths, reserves a keeper and asks before sending the checked subset", async () => {
    const { user, tools, onChanged } = setup();
    expect(api.scanDuplicates).not.toHaveBeenCalled();
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    expect(await tools.findByText("发现 1 组，最多可节省 2.0 KB")).toBeInTheDocument();
    expect(tools.getByRole("alert")).toHaveTextContent("跳过 1 个无法读取的文件");
    const keep = tools.getByLabelText("/Photos/Photo.png");
    const pick = tools.getByLabelText("/Other.jpeg");
    const extra = tools.getByLabelText("/Photos/New.png");
    const trash = tools.getByRole("button", { name: "移入回收站" });
    expect(trash).toBeDisabled();
    expect(keep).not.toBeChecked();
    await user.click(pick);
    await user.click(extra);
    expect(keep).toBeDisabled();
    await user.click(extra);
    expect(keep).toBeEnabled();
    await user.click(extra);
    await user.click(trash);
    const confirm = within(screen.getByRole("dialog", { name: "移入回收站" }));
    expect(confirm.getByRole("button", { name: "取消" })).toHaveFocus();
    await user.click(confirm.getByRole("button", { name: "取消" }));
    expect(api.trashDuplicates).not.toHaveBeenCalled();
    await user.click(trash);
    await user.click(within(screen.getByRole("dialog", { name: "移入回收站" })).getByRole("button", { name: "移入回收站" }));
    await waitFor(() => expect(api.trashDuplicates).toHaveBeenCalledWith(expect.any(String), {
      revision: 42, groups: [{ keep_id: "original", file_ids: ["second", "third"] }],
    }));
    expect(onChanged).toHaveBeenCalledWith("已将 2 份重复文件移入回收站");
  });

  it("stops a running scan on cancellation and on session teardown", async () => {
    let reject!: (error: Error) => void;
    api.scanDuplicates.mockImplementation(() => new Promise<DuplicateReport>((_, cancel) => { reject = cancel; }));
    const { user, tools, unmount } = setup();
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    await user.click(tools.getByRole("button", { name: "取消" }));
    expect(api.cancelDuplicateJob).toHaveBeenCalledWith(api.scanDuplicates.mock.calls[0][0]);
    await act(async () => reject(new Error("cancelled")));
    expect(await tools.findByRole("alert")).toHaveTextContent("已取消检查");
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    unmount();
    expect(api.cancelDuplicateJob).toHaveBeenLastCalledWith(api.scanDuplicates.mock.calls[1][0]);
    await act(async () => reject(new Error("locked")));
    expect(api.trashDuplicates).not.toHaveBeenCalled();
  });

  it("allows read-only inspection without mutation controls", async () => {
    const { user, tools } = setup({ type: "tools" }, true);
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    await tools.findByText("/Photos/Photo.png");
    expect(tools.queryByRole("checkbox")).toBeNull();
    expect(tools.queryByRole("button", { name: "移入回收站" })).toBeNull();
    api.previewNameRepairs.mockResolvedValue([{ ...file, new_name: "other.png" }]);
    await user.click(tools.getByRole("button", { name: "重名修复" }));
    await tools.findByText("other.png");
    expect(tools.queryByRole("button", { name: "一键修复" })).toBeNull();
  });
});
