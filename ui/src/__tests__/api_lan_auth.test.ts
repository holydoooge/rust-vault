import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { vaultApi } from "../api";

describe("LAN WebUI In-Memory Bearer & File Ticket Fallback", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vaultApi.clearLanSessionMemory();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vaultApi.clearLanSessionMemory();
    vi.restoreAllMocks();
  });

  it.each([401, 429])("preserves structured login cooldown feedback on HTTP %i", async status => {
    const login_limit = { attempts_left: 0, retry_after_ms: 9342 };
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({ error: "login failed", login_limit }, { status }));
    await expect(vaultApi.loginLan("sample")).rejects.toMatchObject({ status, login_limit });
    expect(vaultApi.getLanAuthorizationHeader()).toBeNull();
  });

  it("keeps credentials and selections out of download URLs and discards tickets after logout", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ ticket: "temporary", name: "旅行.zip" }));
    globalThis.fetch = fetchMock;
    fetchMock.mockResolvedValueOnce(Response.json({ session_token: "session-secret" }));
    await vaultApi.loginLan("sample");
    const link = await vaultApi.prepareDownload(["id-1"], ["folder-1"]);
    expect(link).toEqual({ url: "/api/downloads/temporary", name: "旅行.zip" });
    const [path, request] = fetchMock.mock.calls[1];
    expect(path).toBe("/api/downloads");
    expect(new Headers(request?.headers).get("Authorization")).toBe("Bearer session-secret");
    expect(JSON.parse(String(request?.body))).toEqual({ file_ids: ["id-1"], folder_ids: ["folder-1"] });
    const stale = vaultApi.prepareDownload(["id-2"], []);
    vaultApi.clearLanSessionMemory();
    expect(await stale).toBeUndefined();
  });

  it("ignores an older status response that arrives after a newer successful poll", async () => {
    let resolveOld!: (response: Response) => void;
    const delayed = new Promise<Response>(resolve => { resolveOld = resolve; });
    globalThis.fetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ session_token: "current" }))
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(Response.json({ authenticated: true, unlocked: true, cookie_authenticated: true }));
    await vaultApi.loginLan("sample");
    const old = vaultApi.getLanAuthStatus();
    await vaultApi.getLanAuthStatus(true);
    resolveOld(Response.json({ unlocked: false, authenticated: false }));
    await old;
    expect(vaultApi.getLanAuthorizationHeader()).toBe("Bearer current");
  });

  it("does not return a late media ticket after a logout", async () => {
    globalThis.fetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ session_token: "active" }))
      .mockResolvedValueOnce(Response.json({ authenticated: true, unlocked: true, cookie_authenticated: false }))
      .mockResolvedValueOnce(Response.json({ ticket: "obsolete" }));
    await vaultApi.loginLan("sample");
    await vaultApi.getLanAuthStatus();
    const stream = vaultApi.getStreamUrl("file");
    vaultApi.clearLanSessionMemory();
    await expect(stream).rejects.toThrow();
  });

  it.each(["logout", "read-only", "expired"])("aborts an ongoing upload on %s", async reason => {
    let request!: XMLHttpRequest;
    const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (this: XMLHttpRequest) {
      request = this;
    });
    const abort = vi.spyOn(XMLHttpRequest.prototype, "abort").mockImplementation(function (this: XMLHttpRequest) {
      this.dispatchEvent(new ProgressEvent("abort"));
      this.dispatchEvent(new ProgressEvent("loadend"));
    });
    globalThis.fetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ session_token: "active" }))
      .mockResolvedValueOnce(Response.json({ excluded: [], show_skipped: false }))
      .mockResolvedValueOnce(Response.json({ authenticated: reason !== "expired", unlocked: reason !== "expired", read_only: reason === "read-only" }));
    await vaultApi.loginLan("sample");
    const progress = vi.fn();
    const upload = vaultApi.uploadWebFiles([{
      files: [{ file: new File(["example"], "demo.txt"), relativePath: null }], emptyDirs: [],
    }], null, progress).catch(error => error);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    if (reason === "logout") await vaultApi.logoutLan();
    else await vaultApi.getLanAuthStatus();
    expect(abort).toHaveBeenCalledOnce();
    expect(await upload).toBeInstanceOf(Error);
    request.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded: 5, total: 10 }));
    expect(progress).not.toHaveBeenCalled();
  });

  it("attaches in-memory Bearer token and uses ?ticket fallback when cookies are blocked, with zero web storage persistence", async () => {
    const seenHeaders: Array<{ url: string; auth: string | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const hdrs = new Headers(init?.headers);
      seenHeaders.push({ url, auth: hdrs.get("authorization") });

      if (url === "/api/auth/login") {
        return new Response(
          JSON.stringify({ ok: true, session_token: "mock-session" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/auth/status") {
        const authed = hdrs.get("authorization") === "Bearer mock-session";
        return new Response(
          JSON.stringify({
            unlocked: true,
            authenticated: authed,
            cookie_authenticated: false,
            allow_lan_unlock: false,
            read_only: false,
            idle_remaining_secs: authed ? 900 : null,
            state: "unlocked",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/files/file-42/ticket") {
        expect(hdrs.get("authorization")).toBe("Bearer mock-session");
        return new Response(
          JSON.stringify({ ticket: "tk_file_42" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/auth/logout") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
    });

    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await vaultApi.loginLan("secret");
    // Must NEVER write session token to localStorage or sessionStorage!
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    const status = await vaultApi.getLanAuthStatus();
    expect(status.authenticated).toBe(true);
    expect(status.cookie_authenticated).toBe(false);

    // Since cookie_authenticated === false, media URLs automatically append ?ticket=...
    const streamUrl = await vaultApi.getStreamUrl("file-42");
    const thumbUrl = await vaultApi.getThumbUrl("file-42");
    expect(streamUrl).toBe("/api/files/file-42/stream?ticket=tk_file_42");
    expect(thumbUrl).toBe("/api/files/file-42/thumb?ticket=tk_file_42");

    // Ticket was cached in RAM so only 1 POST /ticket was issued for both stream & thumb
    const ticketCalls = seenHeaders.filter((h) => h.url === "/api/files/file-42/ticket");
    expect(ticketCalls).toHaveLength(1);

    // Logout clears in-memory token so subsequent status calls send NO Authorization header
    await vaultApi.logoutLan();
    const afterLogout = await vaultApi.getLanAuthStatus();
    expect(afterLogout.authenticated).toBe(false);
    expect(seenHeaders[seenHeaders.length - 1].auth).toBeNull();
  });

  it("keeps clean cookie URLs without ?ticket when cookie_authenticated is true", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/login") {
        return new Response(
          JSON.stringify({ ok: true, session_token: "tok_cookie_ok" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/auth/status") {
        return new Response(
          JSON.stringify({
            unlocked: true,
            authenticated: true,
            cookie_authenticated: true,
            allow_lan_unlock: false,
            read_only: false,
            idle_remaining_secs: 900,
            state: "unlocked",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch;

    await vaultApi.loginLan("secret");
    await vaultApi.getLanAuthStatus();

    expect(await vaultApi.getStreamUrl("file-9")).toBe("/api/files/file-9/stream");
    expect(await vaultApi.getThumbUrl("file-9")).toBe("/api/files/file-9/thumb");
  });

  it("maps HTTP moveFile and batchMoveFiles payloads and partial moved counts accurately", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, method: init?.method ?? "GET", body });

      if (url === "/api/batch/move") {
        return new Response(JSON.stringify({ ok: true, moved: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/files/file-1") {
        return new Response(
          JSON.stringify({
            id: "file-1",
            folder_id: null,
            blob_id: "b1",
            thumb_blob_id: null,
            name: "a.txt",
            mime_type: "text/plain",
            kind: "text",
            size: 10,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
            tags: [],
            deleted_at: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
    }) as unknown as typeof fetch;

    const moved = await vaultApi.batchMoveFiles(["file-1", "file-2"], "dir-target");
    expect(moved).toBe(1);
    expect(calls[0]).toEqual({
      url: "/api/batch/move",
      method: "POST",
      body: { file_ids: ["file-1", "file-2"], folder_id: "dir-target" },
    });

    const movedRoot = await vaultApi.moveFile("file-1", null);
    expect(movedRoot.folder_id).toBeNull();
    expect(calls[1]).toEqual({
      url: "/api/files/file-1",
      method: "PATCH",
      body: { folder_id: null },
    });
  });

  it("listPaged keeps filters out of the URL and normalizes lightweight DTOs", async () => {
    const requests: unknown[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push([url, init?.method, JSON.parse(String(init?.body))]);
      if (url.startsWith("/api/list/paged")) {
        return new Response(
          JSON.stringify({
            revision: 42,
            files: [
              {
                id: "f-lite-1",
                name: "clip2.mp4",
                mime_type: "video/mp4",
                kind: "video",
                size: 4096,
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-02T00:00:00Z",
              },
            ],
            total_files: 500,
            has_more: true,
            next_cursor: "cur-next-1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
    }) as unknown as typeof fetch;

    const res = await vaultApi.listPaged({
      folder_id: "dir-1",
      kind: "video",
      search: "  clip  ",
      sort_field: "name",
      sort_dir: "asc",
      limit: 200,
      cursor: "cur-1",
      include_meta: false,
    });

    expect(requests).toEqual([["/api/list/paged", "POST", {
      folder_id: "dir-1", kind: "video", search: "clip", sort_field: "name", sort_dir: "asc",
      limit: 200, cursor: "cur-1", include_meta: false, include_tags: true,
    }]]);

    expect(res.revision).toBe(42);
    expect(res.total_files).toBe(500);
    expect(res.has_more).toBe(true);
    expect(res.next_cursor).toBe("cur-next-1");
    expect(res.files).toEqual([
      {
        id: "f-lite-1",
        folder_id: null,
        blob_id: "",
        thumb_blob_id: null,
        name: "clip2.mp4",
        mime_type: "video/mp4",
        kind: "video",
        size: 4096,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
        tags: [],
        deleted_at: null,
      },
    ]);
  });
});
