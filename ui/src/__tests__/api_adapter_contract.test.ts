import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

import { vaultApi } from "../api";

describe("Desktop Tauri IPC vs WebUI HTTP Adapter Contract Parity (Stage 4)", () => {
  const originalFetch = globalThis.fetch;

  const setDesktopMode = (enabled: boolean) => {
    const win = window as unknown as Record<string, unknown>;
    if (enabled) {
      win.__TAURI_INTERNALS__ = {};
    } else {
      delete win.__TAURI_INTERNALS__;
    }
  };

  beforeEach(() => {
    invokeMock.mockReset();
    vaultApi.clearLanSessionMemory();
    setDesktopMode(false);
  });

  afterEach(() => {
    setDesktopMode(false);
    globalThis.fetch = originalFetch;
    vaultApi.clearLanSessionMemory();
    vi.restoreAllMocks();
  });

  const sampleFile = {
    id: "file-1",
    folder_id: null as string | null,
    blob_id: "blob-1",
    thumb_blob_id: null,
    name: "doc.txt",
    mime_type: "text/plain",
    kind: "text" as const,
    size: 42,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    tags: [],
    deleted_at: null,
  };

  it("produces identical counts, root targets, and partial/zero semantics for move & trash batch ops across Tauri and HTTP", async () => {
    // 1. Desktop (Tauri IPC)
    setDesktopMode(true);
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "move_file":
          return { ...sampleFile, folder_id: (args?.targetFolderId as string | null) ?? null };
        case "batch_move_files":
          return (args?.fileIds as string[]).length === 2 ? 1 : 0;
        case "batch_delete_items":
          return 2;
        case "batch_restore_items":
          return 1;
        case "batch_purge_items":
          return 0;
        case "list_trash":
          return {
            folders: [],
            files: args?.folderId ? [{ ...sampleFile, folder_id: args.folderId, deleted_at: "2026-02-01T00:00:00Z" }] : [],
            breadcrumbs: [],
            total_trashed_files: args?.folderId ? 1 : 0,
            total_trashed_bytes: args?.folderId ? 42 : 0,
          };
        default:
          throw new Error(`unexpected invoke: ${cmd}`);
      }
    });

    const desktopResults = {
      moveRoot: await vaultApi.moveFile("file-1", null),
      moveSub: await vaultApi.moveFile("file-1", "dir-a"),
      batchMovePartial: await vaultApi.batchMoveFiles(["file-1", "file-2"], "dir-a"),
      batchMoveZero: await vaultApi.batchMoveFiles(["file-1"], null),
      batchDelete: await vaultApi.batchDeleteItems(["file-1"], ["dir-a"]),
      batchRestore: await vaultApi.batchRestoreItems(["file-1"], []),
      batchPurgeZero: await vaultApi.batchPurgeItems(["file-active"], []),
      trashNested: await vaultApi.listTrash("dir-trash"),
    };

    expect(invokeMock).toHaveBeenCalledWith("move_file", {
      fileId: "file-1",
      targetFolderId: null,
    });
    expect(invokeMock).toHaveBeenCalledWith("batch_move_files", {
      fileIds: ["file-1", "file-2"],
      targetFolderId: "dir-a",
    });

    // 2. WebUI (HTTP JSON)
    setDesktopMode(false);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url === "/api/files/file-1" && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({ ...sampleFile, folder_id: body.folder_id ?? null }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/batch/move" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ ok: true, moved: body.file_ids.length === 2 ? 1 : 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/batch/delete" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, count: 2 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/trash/batch/restore" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, count: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/trash/batch/purge" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/trash?folder_id=dir-trash") {
        return new Response(
          JSON.stringify({
            folders: [],
            files: [{ ...sampleFile, folder_id: "dir-trash", deleted_at: "2026-02-01T00:00:00Z" }],
            breadcrumbs: [],
            total_trashed_files: 1,
            total_trashed_bytes: 42,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 404 });
    }) as unknown as typeof fetch;

    const webResults = {
      moveRoot: await vaultApi.moveFile("file-1", null),
      moveSub: await vaultApi.moveFile("file-1", "dir-a"),
      batchMovePartial: await vaultApi.batchMoveFiles(["file-1", "file-2"], "dir-a"),
      batchMoveZero: await vaultApi.batchMoveFiles(["file-1"], null),
      batchDelete: await vaultApi.batchDeleteItems(["file-1"], ["dir-a"]),
      batchRestore: await vaultApi.batchRestoreItems(["file-1"], []),
      batchPurgeZero: await vaultApi.batchPurgeItems(["file-active"], []),
      trashNested: await vaultApi.listTrash("dir-trash"),
    };

    expect(webResults).toEqual(desktopResults);
  });

  it("normalizes lightweight listPaged DTOs identically across Tauri IPC and HTTP", async () => {
    const rawPagedPayload = {
      revision: 9,
      files: [
        {
          id: "lite-1",
          name: "alpha.txt",
          mime_type: "text/plain",
          kind: "text",
          size: 12,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
        },
      ],
      total_files: 100,
      has_more: true,
      next_cursor: "cur-9",
    };

    setDesktopMode(true);
    invokeMock.mockResolvedValueOnce(rawPagedPayload);
    const desktopPage = await vaultApi.listPaged({
      folder_id: null,
      kind: "text",
      search: " alpha ",
      sort_field: "name",
      sort_dir: "asc",
      limit: 200,
      cursor: null,
      include_meta: true,
    });
    expect(invokeMock).toHaveBeenCalledWith("list_contents_paged", {
      query: {
        folder_id: null,
        kind: "text",
        search: "alpha",
        include_tags: true,
        sort_field: "name",
        sort_dir: "asc",
        limit: 200,
        cursor: null,
        include_meta: true,
      },
    });

    setDesktopMode(false);
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(rawPagedPayload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const webPage = await vaultApi.listPaged({
      folder_id: null,
      kind: "text",
      search: " alpha ",
      sort_field: "name",
      sort_dir: "asc",
      limit: 200,
      cursor: null,
      include_meta: true,
    });

    expect(webPage).toEqual(desktopPage);
    expect(desktopPage.files[0].blob_id).toBe("");
    expect(desktopPage.files[0].deleted_at).toBeNull();
    expect(desktopPage.files[0].tags).toEqual([]);
  });

  it("keeps preview pagination in the original folder through both adapters", async () => {
    const q = { folder_id: "sub", preview_kind: "audio" as const, cursor: "next", include_meta: false };
    const page = { files: [], revision: 2, has_more: false, total_files: 0 };
    setDesktopMode(true);
    invokeMock.mockResolvedValueOnce(page);
    await vaultApi.listPaged(q);
    expect(invokeMock).toHaveBeenCalledWith("list_contents_paged", {
      query: expect.objectContaining(q),
    });
    setDesktopMode(false);
    const fetchPage = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify(page), { headers: { "Content-Type": "application/json" } })
    );
    globalThis.fetch = fetchPage as unknown as typeof fetch;
    await vaultApi.listPaged(q);
    const [url, init] = fetchPage.mock.calls[0];
    expect(url).toBe("/api/list/paged");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toMatchObject(q);
  });

  it("keeps search scope and atomic label edits consistent across adapters", async () => {
    const filters = { scope: "subtree", tags: ["Travel", "Family"], tag_match: "any" } as const;
    const change = { file_ids: ["photo"], folder_ids: ["album"], add: ["Family"], remove: ["Draft"] };
    const params = { ...filters, tags: [...filters.tags] };
    const call = async () => {
      await vaultApi.list("album", null, " image ", params);
      await vaultApi.listPaged({ folder_id: "album", filters: params });
      await vaultApi.updateTags(change);
    };
    setDesktopMode(true);
    invokeMock.mockResolvedValueOnce({}).mockResolvedValueOnce({ files: [] }).mockResolvedValueOnce(2);
    await call();
    expect(invokeMock).toHaveBeenCalledWith("list_contents", {
      folderId: "album", kind: null, search: "image", filters,
    });
    expect(invokeMock).toHaveBeenCalledWith("list_contents_paged", {
      query: expect.objectContaining({ filters, include_tags: true }),
    });
    expect(invokeMock).toHaveBeenCalledWith("update_tags", { change });
    setDesktopMode(false);
    const calls: unknown[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([url, init?.method, JSON.parse(String(init?.body))]);
      return new Response("{}", { headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    await call();
    expect(calls).toEqual([
      ["/api/list", "POST", { folder_id: "album", kind: null, search: "image", filters }],
      ["/api/list/paged", "POST", expect.objectContaining({ folder_id: "album", filters, include_tags: true })],
      ["/api/batch/tags", "POST", change],
    ]);
  });

  it("sends mixed moves, rename plans, duplicate jobs and page offsets with the correct transport names", async () => {
    const plan = [{ kind: "folder" as const, id: "folder", parent_id: null, old_name: "A", new_name: "B" }];
    const cleanup = { revision: 9, manual_ids: ["manual"], groups: [{ keep_id: "first", file_ids: ["copy"] }] };
    const query = { page_start: 150, limit: 50, sort_field: "name" as const, sort_dir: "asc" as const };
    const call = async () => {
      await vaultApi.batchMoveFiles(["x"], null, ["folder"]);
      await vaultApi.previewNameRepairs();
      await vaultApi.previewRename(plan);
      await vaultApi.batchRename(plan, true);
      await vaultApi.spaceUsage();
      await vaultApi.scanSimilar("deep");
      await vaultApi.scanDuplicates("scan");
      await vaultApi.duplicateProgress("scan");
      await vaultApi.cancelDuplicateJob("scan");
      await vaultApi.trashDuplicates("verify", cleanup);
      await vaultApi.duplicateReview(9, ["copy"]);
      await vaultApi.deleteFile("copy", 9);
      await vaultApi.deleteFile("normal");
      await vaultApi.listPaged(query);
    };
    setDesktopMode(true);
    invokeMock.mockResolvedValue({ files: [] });
    await call();
    expect(invokeMock.mock.calls).toEqual([
      ["batch_move_files", { fileIds: ["x"], targetFolderId: null, folderIds: ["folder"] }],
      ["preview_name_repairs"],
      ["preview_rename", { changes: plan }],
      ["batch_rename", { changes: plan, repair: true }],
      ["space_usage"],
      ["scan_similar", { jobId: "deep" }],
      ["scan_duplicates", { jobId: "scan" }],
      ["duplicate_progress", { jobId: "scan" }],
      ["cancel_duplicate_job", { jobId: "scan" }],
      ["trash_duplicates", { jobId: "verify", request: cleanup }],
      ["duplicate_review", { request: { revision: 9, file_ids: ["copy"] } }],
      ["delete_file", { fileId: "copy", revision: 9 }],
      ["delete_file", { fileId: "normal" }],
      ["list_contents_paged", { query: expect.objectContaining(query) }],
    ]);
    setDesktopMode(false);
    const requests: unknown[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      requests.push([init?.method ?? "GET", url, init?.body ? JSON.parse(String(init.body)) : null]);
      return new Response(JSON.stringify({ moved: 1, files: [] }), { headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    await call();
    expect(requests).toEqual([
      ["POST", "/api/batch/move", { file_ids: ["x"], folder_id: null, folder_ids: ["folder"] }],
      ["GET", "/api/names/repairs", null],
      ["POST", "/api/batch/rename/preview", { changes: plan }],
      ["POST", "/api/batch/rename", { changes: plan, repair: true }],
      ["GET", "/api/space", null],
      ["POST", "/api/duplicates/deep/similar", null],
      ["POST", "/api/duplicates/scan", null],
      ["GET", "/api/duplicates/scan", null],
      ["DELETE", "/api/duplicates/scan", null],
      ["POST", "/api/duplicates/verify/trash", cleanup],
      ["POST", "/api/duplicates/review/state", { revision: 9, file_ids: ["copy"] }],
      ["DELETE", "/api/files/copy?revision=9", null],
      ["DELETE", "/api/files/normal", null],
      ["POST", "/api/list/paged", expect.objectContaining(query)],
    ]);
  });

  it("propagates backend errors consistently on both Tauri IPC and HTTP adapters", async () => {
    setDesktopMode(true);
    invokeMock.mockRejectedValueOnce(new Error("目标目录不存在"));
    await expect(vaultApi.batchMoveFiles(["file-1"], "bad-dir")).rejects.toThrow("目标目录不存在");

    setDesktopMode(false);
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "目标目录不存在" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        })
    ) as unknown as typeof fetch;
    await expect(vaultApi.batchMoveFiles(["file-1"], "bad-dir")).rejects.toThrow("目标目录不存在");
  });
});
