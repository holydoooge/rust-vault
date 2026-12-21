import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearSessionCoverCache } from "../components/MediaCover";
import { DialogProvider } from "../components/AppDialog";
import { FileToolsPage } from "../components/organization/FileToolsPage";
import { BatchRenameDialog } from "../components/organization/BatchRenameDialog";
import type { FileToolTab } from "../webRoute";
import { DEFAULT_LIBRARY } from "../hooks/useLibraryPreferences";
import { setGlobalLanguage } from "../i18n";
import { reconcileReport, reviewedFileIds, type DuplicateSession } from "../components/organization/duplicateReview";
import { textExcerpts } from "../components/organization/textComparison";
import { renamePreview, splitFilename } from "../rename";
import type { DuplicateReport, FolderEntry, RenameChange, RenameIssue } from "../types";

const api = vi.hoisted(() => ({
  previewNameRepairs: vi.fn(),
  previewRename: vi.fn(),
  batchRename: vi.fn(),
  getThumbUrl: vi.fn(),
  scanDuplicates: vi.fn(),
  scanSimilar: vi.fn(),
  deleteFile: vi.fn(),
  duplicateReview: vi.fn(),
  spaceUsage: vi.fn(),
  readTextFileWithMeta: vi.fn(),
  getStreamUrl: vi.fn(),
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
const photo = { content_version: "object", kind: "image" as const, mime_type: "image/png", thumb_blob_id: "thumb" };
const report: DuplicateReport = {
  revision: 42, total_files: 10, checked_files: 5, unreadable_files: 1,
  groups: [{ size: 1024, files: [
    { ...photo, id: "original", name: "Photo.png", folder_id: folder.id, created_at: timestamp },
    { ...photo, id: "second", name: "Other.jpeg", folder_id: null, created_at: timestamp },
    { ...photo, id: "third", name: "New.png", folder_id: folder.id, created_at: timestamp },
  ] }],
};

function setup(entries?: RenameChange[], readOnly = false, fileThumbnails = true, duplicateSession?: DuplicateSession) {
  const user = userEvent.setup();
  const onChanged = vi.fn();
  const onLocate = vi.fn();
  function Page() {
    const [tab, setTab] = useState<FileToolTab>("space");
    const [busy, setBusy] = useState(false);
    return (
      <main>
        <FileToolsPage tab={tab} onSelect={setTab} busy={busy} setBusy={setBusy} duplicateSession={duplicateSession}
          library={{ ...DEFAULT_LIBRARY, fileThumbnails }} updateLibrary={vi.fn()}
          readOnly={readOnly} allFolders={[folder]} onChanged={onChanged} onLocate={onLocate} />
      </main>
    );
  }
  const { unmount } = render(
    <DialogProvider>
      {entries ? <BatchRenameDialog entries={entries} allFolders={[folder]} onClose={vi.fn()} onChanged={onChanged} /> : <Page />}
    </DialogProvider>
  );
  const tools = within(screen.getByRole(entries ? "dialog" : "main"));
  return { tools, user, onChanged, onLocate, unmount };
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
  api.deleteFile.mockResolvedValue(undefined);
  api.duplicateReview.mockImplementation(async revision => ({ revision, files: null }));
  api.spaceUsage.mockResolvedValue({
    files: [
      { id: "a", name: "art.png", folder_id: folder.id, kind: "image", size: 1024, disk_size: 2048 },
      { id: "b", name: "notes.txt", folder_id: null, kind: "text", size: 512, disk_size: 1024 },
    ],
    folders: [folder], trash_files: 2, trash_size: 8192, trash_disk_size: 9216, missing_blobs: 0,
  });
  api.readTextFileWithMeta.mockImplementation(async id => ({ content: "body-" + id, encoding: "UTF-8", lossy: false }));
  api.getStreamUrl.mockImplementation(async id => "/stream/" + id);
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
    const { tools, user } = setup([file, dir]);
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
    const { tools, user, onChanged } = setup();
    await user.click(tools.getByRole("tab", { name: "重名修复" }));
    expect(await tools.findByText("Pic.1 (2).png")).toBeInTheDocument();
    expect(tools.getByText("/Photos")).toBeInTheDocument();
    expect(api.batchRename).not.toHaveBeenCalled();
    await user.click(tools.getByRole("button", { name: "一键修复" }));
    await user.keyboard("{Escape}");
    expect(tools.getByRole("tabpanel")).toBeInTheDocument();
    expect(api.batchRename).not.toHaveBeenCalled();
    await user.click(tools.getByRole("button", { name: "一键修复" }));
    await user.click(screen.getByRole("button", { name: "确认修复" }));
    await waitFor(() => expect(api.batchRename).toHaveBeenCalledWith(plan, true));
    expect(onChanged).toHaveBeenCalledWith("已修复 1 个重名项");
    expect(await tools.findByText("未发现同目录下的重名项")).toBeInTheDocument();
    expect(tools.queryByText("Pic.1 (2).png")).toBeNull();
  });

  it("requires a new preview after the repair plan becomes stale", async () => {
    api.previewNameRepairs.mockResolvedValueOnce([{ ...file, new_name: "Pic.1 (1).png" }]);
    api.batchRename.mockRejectedValueOnce(new Error("重名列表已变化，请重新预览"));
    const { tools, user, onChanged } = setup();
    await user.click(tools.getByRole("tab", { name: "重名修复" }));
    await user.click(await tools.findByRole("button", { name: "一键修复" }));
    await user.click(screen.getByRole("button", { name: "确认修复" }));
    expect(await tools.findByRole("alert")).toHaveTextContent("未能应用改名");
    expect(tools.getByRole("button", { name: "一键修复" })).toBeDisabled();
    await user.click(tools.getByRole("button", { name: "重试" }));
    expect(await tools.findByText("未发现同目录下的重名项")).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });
});

function openDuplicates(readOnly = false, fileThumbnails = true, session?: DuplicateSession) {
  const view = setup(undefined, readOnly, fileThumbnails, session);
  fireEvent.click(view.tools.getByRole("tab", { name: "重复文件" }));
  return view;
}

describe("Duplicate cleanup", () => {
  it.each([true, false])("loads duplicate thumbnails only on demand with thumbnails=%s", async (enabled) => {
    const { user, tools } = openDuplicates(false, enabled);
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

  it("keeps the same panel and keyboard navigation across file tools, resetting only the scroll area", async () => {
    const { user, tools } = setup();
    const panel = tools.getByRole("tabpanel");
    const tab = tools.getByRole("tab", { name: "空间分析", selected: true });
    tab.focus();
    panel.scrollTop = 200;
    await user.keyboard("{ArrowRight}");
    expect(tools.getByRole("tab", { name: "重复文件", selected: true })).toHaveFocus();
    expect(tools.getByRole("tabpanel")).toBe(panel);
    expect(panel.scrollTop).toBe(0);
    await user.keyboard("{End}");
    expect(tools.getByRole("tab", { name: "浏览设置" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(tab).toHaveFocus();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("filters exact groups by each represented type, keeps mixed copies together and clears hidden checks", async () => {
    const [a,b,c] = report.groups[0].files;
    api.scanDuplicates.mockResolvedValueOnce({ ...report, groups: [
      { size: 100, files: [a, { ...b, kind: "other" }] },
      { size: 201, files: [{ ...c, kind: "pdf" }, { ...c, id: "d", name: "doc.pdf", kind: "pdf" }] },
    ] });
    const { user, tools } = openDuplicates();
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    const filters = within(await tools.findByRole("group", { name: "按文件类型筛选" }));
    await user.click(filters.getByRole("button", { name: /其他/ }));
    expect(tools.getAllByRole("checkbox")).toHaveLength(2);
    expect(tools.getByText(/按组筛选/)).toBeInTheDocument();
    await user.click(tools.getByLabelText("/Other.jpeg"));
    expect(tools.getByLabelText("/Photos/Photo.png")).toBeDisabled();
    await user.click(filters.getByRole("button", { name: /PDF/ }));
    expect(tools.getByRole("button", { name: "移入回收站" })).toBeDisabled();
    expect(tools.queryByLabelText("/Other.jpeg")).toBeNull();
    await user.click(filters.getByRole("button", { name: /全部/ }));
    expect(tools.getAllByRole("checkbox")).toHaveLength(4);
    expect(tools.getByLabelText("/Other.jpeg")).not.toBeChecked();
    expect(api.scanDuplicates).toHaveBeenCalledTimes(1);
  });

  it("reports recoverable space and paths, reserves a keeper and asks before sending the checked subset", async () => {
    const { user, tools, onChanged } = openDuplicates();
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

  it("verifies just the clicked exact file, clears other selections and keeps the results open", async () => {
    const { user, tools, onChanged } = openDuplicates();
    api.trashDuplicates.mockResolvedValueOnce(1);
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    await user.click(await tools.findByLabelText("/Other.jpeg"));
    await user.click(tools.getByRole("button", { name: "移入回收站 New.png" }));
    const confirm = within(screen.getByRole("dialog", { name: "移入回收站" }));
    expect(confirm.getByText(/再次核对/)).toHaveTextContent("/Photos/New.png");
    await user.click(confirm.getByRole("button", { name: "移入回收站" }));
    await tools.findByText("发现 1 组，最多可节省 1.0 KB");
    expect(api.trashDuplicates).toHaveBeenCalledWith(expect.any(String), {
      revision: 42, groups: [{ keep_id: "original", file_ids: ["third"] }],
    });
    expect(tools.getByLabelText("/Other.jpeg")).not.toBeChecked();
    expect(tools.queryByLabelText("/Photos/New.png")).toBeNull();
    expect(api.deleteFile).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(tools.getByRole("tabpanel")).toBeInTheDocument();
  });

  it("stops a running scan on cancellation and on session teardown", async () => {
    let reject!: (error: Error) => void;
    api.scanDuplicates.mockImplementation(() => new Promise<DuplicateReport>((_, cancel) => { reject = cancel; }));
    const { user, tools, unmount } = openDuplicates();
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
    const { user, tools } = openDuplicates(true);
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    await tools.findByText("/Photos/Photo.png");
    expect(tools.queryByRole("checkbox")).toBeNull();
    expect(tools.queryByRole("button", { name: "移入回收站" })).toBeNull();
    api.previewNameRepairs.mockResolvedValue([{ ...file, new_name: "other.png" }]);
    await user.click(tools.getByRole("tab", { name: "重名修复" }));
    await tools.findByText("other.png");
    expect(tools.queryByRole("button", { name: "一键修复" })).toBeNull();
  });
});

describe("File comparison", () => {
  const versions = Array.from({ length: 8 }, (_, i) => [{
    ...report.groups[0].files[0], kind: "text" as const, mime_type: "text/plain", thumb_blob_id: null,
    name: `note-${i}.txt`, id: String(i),
  }]);
  const equal: DuplicateReport = {
    revision: 45, total_files: 8, checked_files: 8, unreadable_files: 0, groups: [],
    same_size_groups: [{ size: 512, versions, unreadable: [] }],
  };

  it("shows the first text change even beyond a preview window and preserves supplementary characters", () => {
    const base = "中文\r\n".repeat(12000);
    const text = (content: string) => ({ encoding: "UTF-8", lossy: false, content });
    const [a, b] = textExcerpts(text(base + "😀"), text(base + "😃"));
    expect(a).toMatchObject({ line: 12001, mark: "😀", prefix: true });
    expect(b).toMatchObject({ line: 12001, mark: "😃", prefix: true });
    expect(textExcerpts(text("plain"), text("plain"))[0]?.same).toBe(true);
    expect(textExcerpts(text("line"), text("line\n"))[0]).toMatchObject({ line: 1, mark: "" });
    expect(textExcerpts(text("line"), null)[0]?.line).toBeUndefined();
  });

  it("lists all eight equal-size files, compares selected versions on demand and returns focus", async () => {
    api.scanDuplicates.mockResolvedValueOnce(equal);
    const { tools, user, onLocate } = openDuplicates();
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    await tools.findByText("8 个文件 · 8 个内容版本");
    const options = tools.getAllByRole("button", { name: /选择对比文件/ });
    expect(options).toHaveLength(8);
    expect(options[0]).toHaveAttribute("aria-pressed", "true");
    expect(api.readTextFileWithMeta).not.toHaveBeenCalled();
    await user.click(options[0]);
    const open = tools.getByRole("button", { name: "并排对比" });
    expect(open).toBeDisabled();
    await user.click(options[7]);
    await user.click(open);
    expect((await tools.findAllByText("首处差异在第 1 行"))).toHaveLength(2);
    const previews = tools.getAllByRole("article");
    expect(previews[0].querySelector("pre")).toHaveTextContent("body-1");
    expect(previews[1].querySelector("mark")).toHaveTextContent("7");
    expect(api.readTextFileWithMeta).toHaveBeenCalledTimes(2);
    expect(tools.queryByRole("button", { name: "移入回收站" })).toBeNull();
    expect(tools.getByRole("button", { name: "返回结果" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(tools.getByRole("tabpanel")).toBeInTheDocument();
    expect(open).toHaveFocus();
    expect(options[7]).toHaveAttribute("aria-pressed", "true");
    await user.click(tools.getByRole("button", { name: "定位文件 note-7.txt" }));
    expect(onLocate).toHaveBeenCalledWith(expect.objectContaining({ id: "7", folder_id: folder.id }));
    expect(api.trashDuplicates).not.toHaveBeenCalled();
  });

  it("separates comparison circles from cleanup boxes and submits one mixed verified and manual batch", async () => {
    const [a,b,c,d] = versions.flat();
    api.scanDuplicates.mockResolvedValueOnce({ ...equal,
      groups: [{ size: 512, files: [a,b] }],
      same_size_groups: [{ size: 512, versions: [[a,b],[c],[d]], unreadable: [] }],
    });
    const { user, tools, onChanged } = openDuplicates();
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    await user.click(await tools.findByRole("button", { name: /同大小对比/ }));
    expect(tools.getByRole("button", { name: /文本/ })).toBeInTheDocument();
    await user.click(tools.getByRole("checkbox", { name: "/Photos/note-1.txt" }));
    expect(tools.getByRole("checkbox", { name: "/Photos/note-0.txt" })).toBeDisabled();
    expect(tools.getAllByRole("button", { name: /选择对比文件/ })[1]).toHaveAttribute("aria-pressed", "false");
    await user.click(tools.getByRole("button", { name: "并排对比" }));
    await user.click(tools.getByRole("checkbox", { name: "/Photos/note-2.txt" }));
    await user.click(tools.getByRole("button", { name: "返回结果" }));
    expect(tools.getByText("已选 2 份 · 1.0 KB")).toBeInTheDocument();
    await user.click(tools.getByRole("button", { name: "移入回收站" }));
    const confirm = within(screen.getByRole("dialog", { name: "移入回收站" }));
    expect(confirm.getByText(/其中 1 份/)).toHaveTextContent(
      "请先人工核对 /Photos/note-2.txt 将与保留的副本逐字节复核 /Photos/note-1.txt"
    );
    await user.click(confirm.getByRole("button", { name: "取消" }));
    expect(api.trashDuplicates).not.toHaveBeenCalled();
    expect(tools.getByRole("checkbox", { name: "/Photos/note-2.txt" })).toBeChecked();
    await user.click(tools.getByRole("button", { name: "移入回收站" }));
    await user.click(within(screen.getByRole("dialog", { name: "移入回收站" })).getByRole("button", { name: "移入回收站" }));
    expect(api.trashDuplicates).toHaveBeenCalledTimes(1);
    expect(api.trashDuplicates).toHaveBeenCalledWith(expect.any(String), {
      revision: 45, groups: [{ keep_id: a.id, file_ids: [b.id] }], manual_ids: [c.id],
    });
    expect(api.deleteFile).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledWith("已将 2 份文件移入回收站");
    await tools.findByText("2 个文件 · 2 个内容版本");
    expect(tools.queryByText("/Photos/note-1.txt")).toBeNull();
    expect(tools.queryByText("/Photos/note-2.txt")).toBeNull();
    expect(api.scanDuplicates).toHaveBeenCalledTimes(1);
  });

  it("counts overlapping deep matches only once and protects the last member of each family", async () => {
    const [a,b,c,d] = versions.flat().map(f => ({ ...f, size: 512 }));
    api.scanSimilar.mockResolvedValueOnce({ ...equal, similar: {
      analyzed: 4, limited: false, skipped: [{ file: d, reason: "empty" }],
      pairs: [{ left: a, right: b, score: 98 }, { left: b, right: c, score: 95 }],
    } });
    const { user, tools } = openDuplicates();
    await user.click(tools.getByRole("button", { name: "深度扫描" }));
    await tools.findByText("相似度 98 分");
    const repeated = tools.getAllByRole("checkbox", { name: "/Photos/note-1.txt" });
    await user.click(repeated[0]);
    expect(repeated[1]).toBeChecked();
    expect(tools.getByText("已选 1 份 · 512 B")).toBeInTheDocument();
    await user.click(tools.getByRole("button", { name: "清空勾选" }));
    expect(repeated[0]).not.toBeChecked();
    await user.click(tools.getByRole("checkbox", { name: "/Photos/note-0.txt" }));
    await user.click(repeated[1]);
    expect(tools.getByRole("checkbox", { name: "/Photos/note-2.txt" })).toBeDisabled();
    await user.click(tools.getByRole("button", { name: /已跳过/ }));
    expect(tools.getByRole("button", { name: "移入回收站" })).toBeDisabled();
    await user.click(tools.getByRole("button", { name: /匹配结果/ }));
    await user.click(tools.getAllByRole("checkbox", { name: "/Photos/note-1.txt" })[1]);
    await user.click(tools.getByRole("checkbox", { name: "/Photos/note-2.txt" }));
    await user.click(tools.getByRole("button", { name: "移入回收站" }));
    await user.click(within(screen.getByRole("dialog", { name: "移入回收站" })).getByRole("button", { name: "移入回收站" }));
    expect(api.trashDuplicates).toHaveBeenCalledTimes(1);
    expect(api.trashDuplicates).toHaveBeenCalledWith(expect.any(String), {
      revision: 45, groups: [], manual_ids: [b.id,c.id],
    });
    expect(api.scanSimilar).toHaveBeenCalledTimes(1);
    expect(tools.getByText("没有足够的有效内容")).toBeInTheDocument();
  });

  it("classifies skipped files independently and never counts them as verified", async () => {
    const [a,b] = versions.flat().map(f => ({ ...f, size: 512 }));
    const thumbnail = { ...report.groups[0].files[0], size: 123 };
    api.scanSimilar.mockResolvedValueOnce({ ...equal, same_size_groups: [], similar: {
      analyzed: 0, limited: false, pairs: [], skipped: [
        { file: a, reason: "empty" }, { file: b, reason: "too_large" }, { file: thumbnail, reason: "decode" },
      ],
    } });
    const { user, tools } = openDuplicates();
    await user.click(tools.getByRole("button", { name: "深度扫描" }));
    await user.click(await tools.findByRole("button", { name: /文本/ }));
    expect(tools.queryByText("/Photos/Photo.png")).toBeNull();
    for (const item of tools.getAllByRole("checkbox")) await user.click(item);
    await user.click(tools.getByRole("button", { name: "移入回收站" }));
    const confirm = within(screen.getByRole("dialog", { name: "移入回收站" }));
    expect(confirm.getByText(/其中 2 份/)).toBeInTheDocument();
    await user.click(confirm.getByRole("button", { name: "移入回收站" }));
    expect(api.trashDuplicates).toHaveBeenCalledWith(expect.any(String), {
      revision: 45, groups: [], manual_ids: [a.id, b.id],
    });
    await tools.findByText("/Photos/Photo.png");
    expect(tools.getAllByRole("checkbox")).toHaveLength(1);
    expect(api.scanSimilar).toHaveBeenCalledTimes(1);
  });

  it("replaces a selection from the same variant and keeps unreadable files out of comparisons", async () => {
    const [[a], [b], [c], [missing]] = versions;
    api.scanDuplicates.mockResolvedValueOnce({ ...equal, unreadable_files: 1,
      same_size_groups: [{ size: 512, versions: [[a, b], [c]], unreadable: [missing] }] });
    const { tools, user } = openDuplicates();
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    await tools.findByText("未能核实");
    const options = tools.getAllByRole("button", { name: /选择对比文件/ });
    expect(options).toHaveLength(3);
    await user.click(options[1]);
    expect(options[0]).toHaveAttribute("aria-pressed", "false");
    await user.click(tools.getByRole("button", { name: "并排对比" }));
    expect((await tools.findAllByText("首处差异在第 1 行"))).toHaveLength(2);
    expect(tools.getAllByRole("article").map(el => el.querySelector("mark")?.textContent)).toEqual(["1", "2"]);
  });

  it("filters deep scan results without scanning again or making similarity a cleanup target", async () => {
    const [a, b] = report.groups[0].files;
    const deep: DuplicateReport = { ...equal, similar: {
      analyzed: 14, skipped: [{ file: { ...versions[6][0], size: 0 }, reason: "empty" }], limited: true, pairs: [
        { left: { ...a, size: 10 }, right: { ...b, size: 13 }, score: 96 },
        { left: { ...versions[0][0], size: 512 }, right: { ...versions[3][0], size: 522 }, score: 90 },
      ],
    } };
    api.scanSimilar.mockResolvedValueOnce(deep);
    const { user, tools } = openDuplicates(true, false);
    await user.click(tools.getByRole("button", { name: "深度扫描" }));
    expect(await tools.findByRole("alert")).toHaveTextContent("1,000");
    expect(tools.getAllByRole("button", { name: "并排对比" })).toHaveLength(2);
    expect(api.getStreamUrl).not.toHaveBeenCalled();
    const filters = within(tools.getByRole("group", { name: "按类型筛选疑似重复" }));
    const status = within(tools.getByRole("group", { name: "扫描状态" }));
    await user.click(status.getByRole("button", { name: /已跳过/ }));
    expect(tools.getByText("没有足够的有效内容")).toBeInTheDocument();
    expect(tools.queryByRole("button", { name: "并排对比" })).toBeNull();
    expect(filters.getByRole("button", { name: /文本/ })).toBeInTheDocument();
    await user.click(status.getByRole("button", { name: /匹配结果/ }));
    await user.click(filters.getByRole("button", { name: /图片/ }));
    expect(tools.queryByText("文本片段")).toBeNull();
    await user.click(tools.getByRole("button", { name: "并排对比" }));
    expect(await tools.findByRole("img", { name: a.name })).toHaveAttribute("src", "/stream/original");
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    await user.click(tools.getByRole("button", { name: "返回结果" }));
    await user.click(tools.getByRole("tab", { name: "空间分析" }));
    await tools.findByText("3.0 KB");
    await user.click(tools.getByRole("tab", { name: "重复文件" }));
    expect(tools.getByText("相似度 96 分")).toBeInTheDocument();
    expect(api.scanSimilar).toHaveBeenCalledTimes(1);
    expect(api.scanDuplicates).not.toHaveBeenCalled();
    expect(tools.queryByRole("checkbox")).toBeNull();
    expect(tools.queryByRole("button", { name: "移入回收站" })).toBeNull();
  });

  it("requires confirmation on either side, keeps Escape local and removes only one file from same-size results", async () => {
    const { user, tools } = openDuplicates();
    api.scanDuplicates.mockResolvedValueOnce(equal);
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    await user.click(await tools.findByRole("button", { name: "并排对比" }));
    await user.click(tools.getByRole("button", { name: "移入回收站 note-0.txt" }));
    await user.keyboard("{Escape}");
    expect(api.deleteFile).not.toHaveBeenCalled();
    expect(tools.getAllByRole("article")).toHaveLength(2);
    await user.click(tools.getByRole("button", { name: "移入回收站 note-1.txt" }));
    const confirm = within(screen.getByRole("dialog", { name: "移入回收站" }));
    expect(confirm.getByText(/没有确认过/)).toHaveTextContent("/Photos/note-1.txt");
    await user.click(confirm.getByRole("button", { name: "移入回收站" }));
    await tools.findByText("7 个文件 · 7 个内容版本");
    expect(api.deleteFile).toHaveBeenCalledWith("1", 45);
    expect(api.trashDuplicates).not.toHaveBeenCalled();
    expect(tools.queryByText("/Photos/note-1.txt")).toBeNull();
    await user.click(tools.getByRole("button", { name: "并排对比" }));
    expect(tools.getAllByRole("article").map(el => el.querySelector("bdi")?.textContent)).toEqual(["note-0.txt", "note-2.txt"]);
    expect(tools.getByRole("tabpanel")).toBeInTheDocument();
  });

  it("restores deep matches, filters and position after locating, without rescanning or keeping stale files", async () => {
    const session: DuplicateSession = {};
    const [a, b] = report.groups[0].files;
    const images = { left: { ...a, size: 10 }, right: { ...b, size: 13 }, score: 96 };
    const texts = { left: { ...versions[0][0], size: 512 }, right: { ...versions[3][0], size: 512 }, score: 92 };
    const deep: DuplicateReport = { ...equal, similar: {
      analyzed: 10, skipped: [], limited: false, pairs: [images, texts],
    } };
    api.scanSimilar.mockResolvedValueOnce(deep);
    const first = openDuplicates(false, false, session);
    await first.user.click(first.tools.getByRole("button", { name: "深度扫描" }));
    await first.user.click(await first.tools.findByRole("button", { name: /图片/ }));
    fireEvent.scroll(document.querySelector(".rv-review-list")!, { target: { scrollTop: 222 } });
    await first.user.click(first.tools.getByRole("button", { name: "定位文件 Photo.png" }));
    first.unmount();
    const current = versions.flat().map(f => ({ ...f, size: 512 }));
    api.duplicateReview.mockResolvedValueOnce({ revision: 46, files: [
      { ...images.left, name: "Moved.png", folder_id: null }, images.right, ...current,
    ] });
    const { user, tools, unmount } = openDuplicates(false, false, session);
    await tools.findByText("/Moved.png");
    expect(tools.getByRole("button", { name: /图片/ })).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelector(".rv-review-list")!.scrollTop).toBe(222);
    api.duplicateReview.mockResolvedValueOnce({ revision: 47, files: current });
    await user.click(tools.getByRole("button", { name: "移入回收站 Moved.png" }));
    await user.click(within(screen.getByRole("dialog", { name: "移入回收站" })).getByRole("button", { name: "移入回收站" }));
    await tools.findByText("相似度 92 分");
    expect(api.deleteFile).toHaveBeenCalledWith("original", 46);
    expect(api.duplicateReview).toHaveBeenCalledTimes(2);
    expect(api.scanSimilar).toHaveBeenCalledTimes(1);
    expect(session.report?.revision).toBe(47);
    unmount();
    // A fresh unlock gets its own empty session.
    const next = openDuplicates(false, false, {});
    expect(next.tools.queryByText(/相似度/)).toBeNull();
    expect(next.tools.getByRole("button", { name: "开始扫描" })).toBeInTheDocument();
  });

  it("preserves filtered deep matches when a new quick scan finds a newer index", async () => {
    const [a, b] = report.groups[0].files.map(f => ({ ...f, size: 1024 }));
    const session: DuplicateSession = {
      report: { ...equal, similar: { analyzed: 2, limited: false, skipped: [], pairs: [{ left: a, right: b, score: 89 }] } },
      tab: "similar",
    };
    const { user, tools } = openDuplicates(false, false, session);
    await tools.findByText(/已保留上次扫描结果/);
    api.duplicateReview.mockResolvedValueOnce({ revision: 46, files: [{ ...a, name: "current.png" }, b] });
    api.scanDuplicates.mockResolvedValueOnce({ ...equal, revision: 46 });
    await user.click(tools.getByRole("button", { name: "重新扫描" }));
    await user.click(await tools.findByRole("button", { name: /疑似重复/ }));
    await tools.findByText("/Photos/current.png");
    expect(api.scanSimilar).not.toHaveBeenCalled();
    expect(session.report?.revision).toBe(46);
  });

  it("retains a verified twin as the deep representative and drops same-length edits and emptied groups", () => {
    const [a, b, c] = report.groups[0].files.map(f => ({ ...f, size: 1024 }));
    const d = { ...a, id: "different", size: 1024 };
    const before: DuplicateReport = { ...report, same_size_groups: [{ size: 1024, versions: [[a,b,c], [d]], unreadable: [] }],
      similar: { analyzed: 2, limited: false, skipped: [], pairs: [{ left: a, right: d, score: 95 }] } };
    expect(reviewedFileIds(before)).toHaveLength(4);
    const after = reconcileReport(before, { revision: 43, files: [b,d] });
    expect(after.groups).toHaveLength(0);
    expect(after.similar?.pairs[0].left.id).toBe(b.id);
    expect(after.same_size_groups?.[0].versions[0]).toEqual([b]);
    const edited = reconcileReport(after, { revision: 44, files: [b, { ...d, content_version: "edited" }] });
    expect(edited.same_size_groups).toEqual([]);
    expect(edited.similar?.pairs).toEqual([]);
  });

  it("invalidates a comparison and its old selection after a concurrent file change", async () => {
    const { user, tools } = openDuplicates(false, false, { report: equal, tab: "sizes" });
    await tools.findByText(/已保留上次扫描结果/);
    await user.click(tools.getByRole("button", { name: "并排对比" }));
    api.deleteFile.mockRejectedValueOnce(new Error("conflict"));
    await user.click(tools.getByRole("button", { name: "移入回收站 note-0.txt" }));
    await user.click(within(screen.getByRole("dialog", { name: "移入回收站" })).getByRole("button", { name: "移入回收站" }));
    await tools.findByRole("alert");
    expect(tools.getByRole("button", { name: "移入回收站 note-0.txt" })).toBeDisabled();
    api.duplicateReview.mockResolvedValueOnce({ revision: 46, files: versions.slice(1).flat().map(f => ({ ...f, size: 512 })) });
    await user.click(tools.getByRole("button", { name: "刷新" }));
    await tools.findByText("7 个文件 · 7 个内容版本");
    await user.click(tools.getByRole("button", { name: "并排对比" }));
    expect(tools.getAllByRole("article").map(el => el.querySelector("bdi")?.textContent)).toEqual(["note-1.txt", "note-2.txt"]);
    expect(api.deleteFile).toHaveBeenCalledTimes(1);
  });

  it("blocks manual deletion when refresh fails and in read-only sessions", async () => {
    api.duplicateReview.mockRejectedValueOnce(Error("offline"));
    const { user, tools, unmount } = openDuplicates(false, false, { report: equal, tab: "sizes" });
    await tools.findByRole("alert");
    expect(tools.getByRole("button", { name: "移入回收站 note-1.txt" })).toBeDisabled();
    await user.click(tools.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(tools.getByRole("button", { name: "移入回收站 note-1.txt" })).toBeEnabled());
    unmount();
    const readOnly = openDuplicates(true, false, { report: equal, tab: "sizes" });
    await readOnly.tools.findByText(/已保留上次扫描结果/);
    expect(readOnly.tools.queryByRole("button", { name: /移入回收站/ })).toBeNull();
    expect(api.deleteFile).not.toHaveBeenCalled();
  });

  it("cancels a deep scan while retaining a completed report", async () => {
    api.scanDuplicates.mockResolvedValueOnce(equal);
    let finish!: (v: DuplicateReport) => void;
    api.scanSimilar.mockImplementationOnce(() => new Promise<DuplicateReport>(resolve => { finish = resolve; }));
    const { user, tools } = openDuplicates();
    await user.click(tools.getByRole("button", { name: "开始扫描" }));
    await tools.findByText("8 个文件 · 8 个内容版本");
    await user.click(tools.getByRole("button", { name: "深度扫描" }));
    expect(tools.getByRole("tab", { name: "空间分析" })).toBeDisabled();
    await user.click(tools.getByRole("button", { name: "取消" }));
    expect(api.cancelDuplicateJob).toHaveBeenCalledWith(api.scanSimilar.mock.calls[0][0]);
    await act(async () => finish(report));
    expect(await tools.findByRole("alert")).toHaveTextContent("已取消检查");
    expect(tools.getByText("8 个文件 · 8 个内容版本")).toBeInTheDocument();
  });
});

describe("Storage inspector", () => {
  it("drills down and changes size metric and grouping on one snapshot, even in read-only mode", async () => {
    const { user, tools, onLocate } = setup(undefined, true);
    expect(tools.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["空间分析", "重复文件", "重名修复", "浏览设置"]);
    await tools.findByText("3.0 KB");
    expect(tools.getByText("9.0 KB")).toBeInTheDocument();
    await user.click(tools.getByRole("button", { name: /Photos/ }));
    expect(tools.getByText("art.png")).toBeInTheDocument();
    await user.click(tools.getByRole("button", { name: "原始大小" }));
    expect(tools.getByText("1.5 KB")).toBeInTheDocument();
    expect(tools.getByText("art.png")).toBeInTheDocument();
    await user.click(tools.getByRole("button", { name: "返回上一级" }));
    await user.click(tools.getByRole("button", { name: "按类型" }));
    await user.click(tools.getByRole("button", { name: /图片/ }));
    expect(tools.getByText("art.png")).toBeInTheDocument();
    await user.click(tools.getByRole("button", { name: "大文件" }));
    await user.click(tools.getByRole("button", { name: /notes.txt/ }));
    expect(onLocate).toHaveBeenCalledWith(expect.objectContaining({ id: "b", folder_id: null }));
    expect(api.spaceUsage).toHaveBeenCalledTimes(1);
    expect(api.scanDuplicates).not.toHaveBeenCalled();
    await user.click(tools.getByRole("button", { name: "刷新" }));
    expect(api.spaceUsage).toHaveBeenCalledTimes(2);
  });

  it("can retry failed snapshots and distinguishes an empty vault", async () => {
    api.spaceUsage.mockRejectedValueOnce(Error("stale")).mockResolvedValueOnce({
      files: [], folders: [], trash_files: 2, trash_size: 3, trash_disk_size: 4, missing_blobs: 1,
    });
    const { user, tools } = setup();
    await user.click(await tools.findByRole("button", { name: "重试" }));
    expect(await tools.findByText("保险箱中还没有文件")).toBeInTheDocument();
    expect(tools.getByRole("alert")).toHaveTextContent("缩略图无法读取大小");
  });
});
