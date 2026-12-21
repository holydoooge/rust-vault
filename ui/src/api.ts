import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { tGlobal } from "./i18n/core";
import type {
  AppBehaviorSettings,
  LibraryPreferences,
  RenameChange,
  RenameIssue,
  DuplicateReport,
  DuplicateReview,
  SpaceUsage,
  DuplicateCleanup,
  DuplicateProgress,
  AudioPlaybackMeta,
  ClipboardImageInfo,
  ExportProgress,
  ExportSummary,
  FileDetailsResponse,
  FileEntry,
  FileKind,
  FilesImportSummary,
  FolderEntry,
  FolderImportSummary,
  GeneratedRecoveryKey,
  HealthCheckProgress,
  ImportProgress,
  LanAuthStatus,
  LanServerStatus,
  ListingFileItem,
  ListingResponse,
  PagedListingQuery,
  PagedListingResponse,
  PathsImportSummary,
  TextReadResponse,
  TrashListingResponse,
  VaultConfig,
  VaultHealthReport,
  VaultStatus,
  VideoQualitiesResponse,
} from "./types";

export function isTauriDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

// In-memory-only LAN session fallback (NEVER persisted to localStorage/sessionStorage).
// Used seamlessly whenever a browser, mobile PWA, or self-signed HTTPS context drops `Set-Cookie`.
let lanSessionToken: string | null = null;
let lanNeedsStreamTicket = false;
let lanAuthEpoch = 0;
const lanFileTicketCache = new Map<string, { ticket: string; expiresAt: number }>();

function resetLanSessionMemory(): void {
  lanAuthEpoch += 1;
  lanSessionToken = null;
  lanNeedsStreamTicket = false;
  lanFileTicketCache.clear();
}

function lanAuthHeaders(): Record<string, string> {
  return !isTauriDesktop() && lanSessionToken
    ? { Authorization: `Bearer ${lanSessionToken}` }
    : {};
}

async function getLanFileTicket(fileId: string): Promise<string> {
  const now = Date.now();
  const cached = lanFileTicketCache.get(fileId);
  if (cached && cached.expiresAt > now + 30_000) {
    return cached.ticket;
  }
  const epochBefore = lanAuthEpoch;
  const res = await fetchJson<{ ticket: string }>(
    `/api/files/${encodeURIComponent(fileId)}/ticket`,
    { method: "POST" }
  );
  if (epochBefore === lanAuthEpoch && res.ticket) {
    if (lanFileTicketCache.size > 512) {
      for (const [k, v] of lanFileTicketCache.entries()) {
        if (v.expiresAt <= now) lanFileTicketCache.delete(k);
      }
      if (lanFileTicketCache.size > 512) {
        const firstKey = lanFileTicketCache.keys().next().value;
        if (firstKey) lanFileTicketCache.delete(firstKey);
      }
    }
    lanFileTicketCache.set(fileId, {
      ticket: res.ticket,
      expiresAt: now + 10 * 60 * 1000,
    });
  }
  return res.ticket;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    credentials: "include",
    cache: "no-store",
    ...init,
    headers: {
      ...lanAuthHeaders(),
      ...(init?.body && !(init.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...(init?.headers ?? {}),
    },
  });

  if (!resp.ok) {
    let msg = tGlobal("api.requestFailed", { status: resp.status });
    try {
      const data = await resp.json();
      if (data?.error) msg = data.error;
    } catch {
      // ignore parse failure
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = resp.status;
    throw err;
  }
  return resp.json();
}

export const vaultApi = {
  isDesktop: isTauriDesktop,

  // ---------------- Desktop Vault Status & Auth ----------------
  async getLibraryPreferences(): Promise<LibraryPreferences> {
    return invoke("get_library_preferences");
  },

  async setLibraryPreferences(library: LibraryPreferences): Promise<void> {
    return invoke("set_library_preferences", { library });
  },

  async getAppTheme(): Promise<string> {
    return invoke<string>("get_app_theme");
  },

  async setAppTheme(theme: string): Promise<string> {
    return invoke<string>("set_app_theme", { theme });
  },

  async getAppLanguage(): Promise<string> {
    return invoke<string>("get_app_language");
  },

  async setAppLanguage(language: string, resolvedLocale: string): Promise<string> {
    return invoke<string>("set_app_language", {
      language,
      resolvedLocale,
    });
  },

  async getDesktopStatus(activity = false): Promise<VaultStatus> {
    return invoke<VaultStatus>("get_vault_status", { activity });
  },

  async getLanAuthStatus(activity = false): Promise<LanAuthStatus> {
    const epochBefore = lanAuthEpoch;
    const st = await fetchJson<LanAuthStatus>("/api/auth/status", {
      headers: activity ? { "X-RustVault-Activity": "1" } : {},
    });
    if (epochBefore === lanAuthEpoch) {
      if (st.unlocked && st.authenticated) {
        lanNeedsStreamTicket = st.cookie_authenticated === false;
      } else {
        lanSessionToken = null;
        lanNeedsStreamTicket = false;
        lanFileTicketCache.clear();
      }
    }
    return st;
  },

  clearLanSessionMemory(): void {
    resetLanSessionMemory();
  },

  getLanAuthEpoch(): number {
    return lanAuthEpoch;
  },

  getLanAuthorizationHeader(): string | null {
    return !isTauriDesktop() && lanSessionToken ? `Bearer ${lanSessionToken}` : null;
  },

  async switchVaultDir(dir: string): Promise<VaultStatus> {
    return invoke<VaultStatus>("switch_vault_dir", { dir });
  },

  async pickVaultDirectory(): Promise<string | null> {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: tGlobal("api.pickVaultDir"),
    });
    return typeof selected === "string" ? selected : null;
  },

  async pickLocalFilesToImport(): Promise<string[]> {
    const selected = await openDialog({
      directory: false,
      multiple: true,
      title: tGlobal("api.pickImportFiles"),
    });
    if (!selected) return [];
    return Array.isArray(selected) ? selected : [selected];
  },

  async pickLocalFolderToImport(): Promise<string | null> {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: tGlobal("api.pickImportFolder"),
    });
    return typeof selected === "string" ? selected : null;
  },

  async pickExportPath(defaultName: string): Promise<string | null> {
    const selected = await saveDialog({
      title: tGlobal("api.pickExportFile"),
      defaultPath: defaultName,
    });
    return selected ?? null;
  },

  async pickExportDirectory(title?: string): Promise<string | null> {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: title ?? tGlobal("api.pickExportDir"),
    });
    return typeof selected === "string" ? selected : null;
  },

  async initVault(password: string, passwordHint?: string): Promise<VaultStatus> {
    return invoke<VaultStatus>("init_vault", {
      password,
      passwordHint: passwordHint?.trim() || null,
    });
  },

  async unlockDesktop(password: string): Promise<VaultStatus> {
    return invoke<VaultStatus>("unlock_vault", { password });
  },

  async loginLan(password: string): Promise<void> {
    const res = await fetchJson<{ ok?: boolean; session_token?: string }>(
      "/api/auth/login",
      {
        method: "POST",
        body: JSON.stringify({ password }),
      }
    );
    lanAuthEpoch += 1;
    lanSessionToken = res.session_token ?? null;
    lanNeedsStreamTicket = false;
    lanFileTicketCache.clear();
  },

  async logoutLan(): Promise<void> {
    try {
      await fetchJson("/api/auth/logout", { method: "POST" });
    } finally {
      resetLanSessionMemory();
    }
  },

  async lockVault(): Promise<void> {
    if (isTauriDesktop()) {
      await invoke("lock_vault");
    } else {
      try {
        await fetchJson("/api/lock", { method: "POST" });
      } finally {
        resetLanSessionMemory();
      }
    }
  },

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    await invoke("change_password", {
      oldPassword,
      newPassword,
    });
  },

  async setPasswordHint(hint: string | null): Promise<VaultStatus> {
    return invoke<VaultStatus>("set_password_hint", {
      hint: hint?.trim() || null,
    });
  },

  async generateRecoveryKey(): Promise<GeneratedRecoveryKey> {
    return invoke<GeneratedRecoveryKey>("generate_recovery_key");
  },

  async revokeRecoveryKey(): Promise<VaultStatus> {
    return invoke<VaultStatus>("revoke_recovery_key");
  },

  async pickRecoveryKeyfileSavePath(defaultName: string): Promise<string | null> {
    const selected = await saveDialog({
      title: tGlobal("api.pickSaveRecovery"),
      defaultPath: defaultName,
      filters: [
        { name: tGlobal("api.filterRecovery"), extensions: ["rvkey"] },
        { name: tGlobal("api.filterText"), extensions: ["txt"] },
      ],
    });
    return selected ?? null;
  },

  async exportRecoveryKeyfile(destPath: string, content: string): Promise<void> {
    await invoke("export_recovery_keyfile", {
      destPath,
      keyfileJson: content,
    });
  },

  async pickAndReadRecoveryKeyfile(): Promise<string | null> {
    const selected = await openDialog({
      directory: false,
      multiple: false,
      title: tGlobal("api.pickOpenRecovery"),
      filters: [
        { name: tGlobal("api.filterRecovery"), extensions: ["rvkey", "json", "txt"] },
      ],
    });
    if (typeof selected !== "string") return null;
    return invoke<string>("read_recovery_keyfile", { sourcePath: selected });
  },

  async resetPasswordWithRecovery(
    recoveryInput: string,
    newPassword: string,
    newHint?: string
  ): Promise<VaultStatus> {
    return invoke<VaultStatus>("reset_password_with_recovery", {
      recoveryInput,
      newPassword,
      newHint: newHint?.trim() || null,
    });
  },

  async verifyAndSalvageVault(deep = false): Promise<VaultHealthReport> {
    return invoke<VaultHealthReport>("verify_and_salvage_vault", { deep });
  },

  async cancelHealthCheck(): Promise<boolean> {
    return invoke<boolean>("cancel_health_check");
  },

  async onHealthCheckProgress(cb: (p: HealthCheckProgress) => void): Promise<UnlistenFn> {
    return listen<HealthCheckProgress>("health-check-progress", (ev) => cb(ev.payload));
  },

  async clearRecoveryNotice(): Promise<void> {
    await invoke("clear_recovery_notice");
  },

  async updateConfig(config: VaultConfig): Promise<VaultConfig> {
    return invoke<VaultConfig>("update_vault_config", { config });
  },

  // ---------------- Listing & Folders ----------------
  async list(
    folderId: string | null,
    kind: FileKind | null,
    search: string
  ): Promise<ListingResponse> {
    if (isTauriDesktop()) {
      return invoke<ListingResponse>("list_contents", {
        folderId,
        kind,
        search: search.trim() || null,
      });
    }
    const params = new URLSearchParams();
    if (folderId) params.set("folder_id", folderId);
    if (kind) params.set("kind", kind);
    if (search.trim()) params.set("q", search.trim());
    const qs = params.toString();
    return fetchJson<ListingResponse>(`/api/list${qs ? `?${qs}` : ""}`);
  },

  async listPaged(query: PagedListingQuery): Promise<PagedListingResponse> {
    const normalizeItem = (item: ListingFileItem): FileEntry => ({
      id: item.id,
      folder_id: item.folder_id ?? null,
      blob_id: item.blob_id ?? "",
      thumb_blob_id: item.thumb_blob_id ?? null,
      name: item.name,
      mime_type: item.mime_type,
      kind: item.kind,
      size: item.size,
      created_at: item.created_at,
      updated_at: item.updated_at,
      tags: item.tags ?? [],
      deleted_at: item.deleted_at ?? null,
    });

    type RawPaged = Omit<PagedListingResponse, "files"> & { files: ListingFileItem[] };
    let raw: RawPaged;
    if (isTauriDesktop()) {
      raw = await invoke<RawPaged>("list_contents_paged", {
        query: {
          ...(query.page_start != null && { page_start: query.page_start }),
          ...(query.locate_file_id && { locate_file_id: query.locate_file_id }),
          ...(query.preview_kind && { preview_kind: query.preview_kind }),
          folder_id: query.folder_id ?? null,
          kind: query.kind ?? null,
          search: query.search?.trim() || null,
          sort_field: query.sort_field ?? "updated_at",
          sort_dir: query.sort_dir ?? "desc",
          limit: query.limit ?? 200,
          cursor: query.cursor ?? null,
          include_meta: query.include_meta ?? null,
        },
      });
    } else {
      const params = new URLSearchParams();
      if (query.page_start != null) params.set("page_start", String(query.page_start));
      if (query.locate_file_id) params.set("locate_file_id", query.locate_file_id);
      if (query.preview_kind) params.set("preview_kind", query.preview_kind);
      if (query.folder_id) params.set("folder_id", query.folder_id);
      if (query.kind) params.set("kind", query.kind);
      if (query.search?.trim()) params.set("q", query.search.trim());
      if (query.sort_field) params.set("sort_field", query.sort_field);
      if (query.sort_dir) params.set("sort_dir", query.sort_dir);
      if (typeof query.limit === "number") params.set("limit", String(query.limit));
      if (query.cursor) params.set("cursor", query.cursor);
      if (typeof query.include_meta === "boolean") {
        params.set("include_meta", String(query.include_meta));
      }
      const qs = params.toString();
      raw = await fetchJson<RawPaged>(`/api/list/paged${qs ? `?${qs}` : ""}`);
    }

    return {
      ...raw,
      files: (raw.files ?? []).map(normalizeItem),
    };
  },

  async createFolder(name: string, parentId: string | null): Promise<FolderEntry> {
    if (isTauriDesktop()) {
      return invoke<FolderEntry>("create_folder", { name, parentId });
    }
    return fetchJson<FolderEntry>("/api/folders", {
      method: "POST",
      body: JSON.stringify({ name, parent_id: parentId }),
    });
  },

  async renameFolder(folderId: string, newName: string): Promise<FolderEntry> {
    if (isTauriDesktop()) {
      return invoke<FolderEntry>("rename_folder", { folderId, newName });
    }
    return fetchJson<FolderEntry>(`/api/folders/${encodeURIComponent(folderId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name: newName }),
    });
  },

  async setFolderPinned(folderId: string, pinned: boolean): Promise<FolderEntry> {
    if (isTauriDesktop()) {
      return invoke<FolderEntry>("set_folder_pinned", { folderId, pinned });
    }
    return fetchJson<FolderEntry>(`/api/folders/${encodeURIComponent(folderId)}`, {
      method: "PATCH",
      body: JSON.stringify({ pinned }),
    });
  },

  async deleteFolder(folderId: string): Promise<void> {
    if (isTauriDesktop()) {
      await invoke("delete_folder", { folderId });
    } else {
      await fetchJson(`/api/folders/${encodeURIComponent(folderId)}`, {
        method: "DELETE",
      });
    }
  },

  // ---------------- Files ----------------
  async importLocalFiles(
    paths: string[],
    folderId: string | null,
    shredSource: boolean
  ): Promise<FileEntry[]> {
    return invoke<FileEntry[]>("import_local_files", {
      paths,
      folderId,
      shredSource,
    });
  },

  async importLocalFilesDetailed(
    paths: string[],
    folderId: string | null,
    shredSource: boolean
  ): Promise<FilesImportSummary> {
    return invoke<FilesImportSummary>("import_local_files_detailed", {
      paths,
      folderId,
      shredSource,
    });
  },

  async importLocalFolder(
    dirPath: string,
    parentFolderId: string | null,
    shredSource: boolean
  ): Promise<FolderImportSummary> {
    return invoke<FolderImportSummary>("import_local_folder", {
      dirPath,
      parentFolderId,
      shredSource,
    });
  },

  async importLocalPaths(
    paths: string[],
    folderId: string | null,
    shredSource: boolean
  ): Promise<PathsImportSummary> {
    return invoke<PathsImportSummary>("import_local_paths", {
      paths,
      folderId,
      shredSource,
    });
  },

  async onImportProgress(cb: (p: ImportProgress) => void): Promise<UnlistenFn> {
    return listen<ImportProgress>("import-progress", (ev) => cb(ev.payload));
  },

  async onExportProgress(cb: (p: ExportProgress) => void): Promise<UnlistenFn> {
    return listen<ExportProgress>("export-progress", (ev) => cb(ev.payload));
  },

  async onDesktopDragDrop(cb: (ev: DragDropEvent) => void): Promise<UnlistenFn> {
    return getCurrentWebview().onDragDropEvent((ev) => cb(ev.payload));
  },

  async onWindowPauseMedia(cb: (reason: string) => void): Promise<UnlistenFn> {
    return listen<string>("window-pause-media", (ev) => cb(ev.payload));
  },

  async onDesktopLocked(cb: () => void): Promise<UnlistenFn> {
    return listen("desktop-locked", cb);
  },

  uploadWebFiles(
    files: FileList | File[] | Array<{ file: File; relativePath?: string | null }>,
    folderId: string | null,
    onProgress?: (percent: number) => void,
    emptyDirs?: string[]
  ): Promise<FileEntry[]> {
    return new Promise((resolve, reject) => {
      const form = new FormData();
      Array.from(files as ArrayLike<File | { file: File; relativePath?: string | null }>).forEach(
        (item) => {
          if ("file" in item && item.file instanceof File) {
            if (item.relativePath && item.relativePath.includes("/")) {
              form.append("rel_path", item.relativePath);
            }
            form.append("files", item.file, item.file.name);
          } else {
            const f = item as File;
            const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
            if (rel && rel.includes("/")) {
              form.append("rel_path", rel);
            }
            form.append("files", f, f.name);
          }
        }
      );
      if (emptyDirs && emptyDirs.length > 0) {
        emptyDirs.forEach((dir) => {
          if (dir.trim()) form.append("empty_dir", dir.trim());
        });
      }
      const qs = folderId ? `?folder_id=${encodeURIComponent(folderId)}` : "";

      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/files/upload${qs}`, true);
      xhr.withCredentials = true;
      if (lanSessionToken) {
        xhr.setRequestHeader("Authorization", `Bearer ${lanSessionToken}`);
      }

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.round((ev.loaded / ev.total) * 100));
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText));
          } catch {
            resolve([]);
          }
        } else {
          let msg = tGlobal("api.uploadFailed", { status: xhr.status });
          try {
            const parsed = JSON.parse(xhr.responseText);
            if (parsed?.error) msg = parsed.error;
          } catch {
            // ignore
          }
          reject(new Error(msg));
        }
      };

      xhr.onerror = () => reject(new Error(tGlobal("api.uploadNetworkError")));
      xhr.send(form);
    });
  },

  async createTextFile(
    name: string,
    folderId: string | null,
    content: string
  ): Promise<FileEntry> {
    if (isTauriDesktop()) {
      return invoke<FileEntry>("create_text_file", { name, folderId, content });
    }
    return fetchJson<FileEntry>("/api/files/text", {
      method: "POST",
      body: JSON.stringify({ name, folder_id: folderId, content }),
    });
  },

  async readTextFile(fileId: string): Promise<string> {
    if (isTauriDesktop()) {
      return invoke<string>("read_text_file", { fileId });
    }
    const res = await fetchJson<{ content: string }>(
      `/api/files/${encodeURIComponent(fileId)}/text`
    );
    return res.content;
  },

  async readTextFileWithMeta(fileId: string): Promise<TextReadResponse> {
    if (isTauriDesktop()) {
      return invoke<TextReadResponse>("read_text_file_with_meta", { fileId });
    }
    const res = await fetchJson<Partial<TextReadResponse> & { content: string }>(
      `/api/files/${encodeURIComponent(fileId)}/text`
    );
    return {
      content: res.content,
      encoding: res.encoding ?? "UTF-8",
      lossy: Boolean(res.lossy),
      editable: res.editable ?? !res.lossy,
      blob_id: res.blob_id ?? "",
    };
  },

  async getFileDetails(fileId: string): Promise<FileDetailsResponse> {
    if (isTauriDesktop()) {
      return invoke<FileDetailsResponse>("get_file_details", { fileId });
    }
    return fetchJson<FileDetailsResponse>(
      `/api/files/${encodeURIComponent(fileId)}/details`
    );
  },

  async updateTextFile(
    fileId: string,
    content: string,
    expectedBlobId?: string | null
  ): Promise<FileEntry> {
    if (isTauriDesktop()) {
      return invoke<FileEntry>("update_text_file", {
        fileId,
        content,
        expectedBlobId: expectedBlobId ?? null,
      });
    }
    const body: { content: string; expected_blob_id?: string } = { content };
    if (expectedBlobId) {
      body.expected_blob_id = expectedBlobId;
    }
    return fetchJson<FileEntry>(`/api/files/${encodeURIComponent(fileId)}/text`, {
      method: "PUT",
      body: JSON.stringify(body),
    });
  },

  async renameFile(fileId: string, newName: string): Promise<FileEntry> {
    if (isTauriDesktop()) {
      return invoke<FileEntry>("rename_file", { fileId, newName });
    }
    return fetchJson<FileEntry>(`/api/files/${encodeURIComponent(fileId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name: newName }),
    });
  },

  async moveFile(fileId: string, targetFolderId: string | null): Promise<FileEntry> {
    if (isTauriDesktop()) {
      return invoke<FileEntry>("move_file", { fileId, targetFolderId });
    }
    return fetchJson<FileEntry>(`/api/files/${encodeURIComponent(fileId)}`, {
      method: "PATCH",
      body: JSON.stringify({ folder_id: targetFolderId }),
    });
  },

  async deleteFile(fileId: string, revision?: number): Promise<void> {
    if (isTauriDesktop()) {
      await invoke("delete_file", revision === undefined ? { fileId } : { fileId, revision });
    } else {
      const query = revision === undefined ? "" : `?revision=${revision}`;
      await fetchJson(`/api/files/${encodeURIComponent(fileId)}${query}`, {
        method: "DELETE",
      });
    }
  },

  // ---------------- Recycle Bin ----------------
  async listTrash(folderId: string | null = null): Promise<TrashListingResponse> {
    if (isTauriDesktop()) {
      return invoke<TrashListingResponse>("list_trash", { folderId });
    }
    const qs = folderId ? `?folder_id=${encodeURIComponent(folderId)}` : "";
    return fetchJson<TrashListingResponse>(`/api/trash${qs}`);
  },

  async restoreFile(fileId: string): Promise<FileEntry> {
    if (isTauriDesktop()) {
      return invoke<FileEntry>("restore_file", { fileId });
    }
    return fetchJson<FileEntry>(`/api/trash/files/${encodeURIComponent(fileId)}/restore`, {
      method: "POST",
    });
  },

  async restoreFolder(folderId: string): Promise<FolderEntry> {
    if (isTauriDesktop()) {
      return invoke<FolderEntry>("restore_folder", { folderId });
    }
    return fetchJson<FolderEntry>(`/api/trash/folders/${encodeURIComponent(folderId)}/restore`, {
      method: "POST",
    });
  },

  async purgeFile(fileId: string): Promise<void> {
    if (isTauriDesktop()) {
      await invoke("purge_file", { fileId });
    } else {
      await fetchJson(`/api/trash/files/${encodeURIComponent(fileId)}`, {
        method: "DELETE",
      });
    }
  },

  async purgeFolder(folderId: string): Promise<void> {
    if (isTauriDesktop()) {
      await invoke("purge_folder", { folderId });
    } else {
      await fetchJson(`/api/trash/folders/${encodeURIComponent(folderId)}`, {
        method: "DELETE",
      });
    }
  },

  async emptyTrash(): Promise<void> {
    if (isTauriDesktop()) {
      await invoke("empty_trash");
    } else {
      await fetchJson("/api/trash", { method: "DELETE" });
    }
  },

  async batchMoveFiles(fileIds: string[], targetFolderId: string | null, folderIds: string[] = []): Promise<number> {
    if (isTauriDesktop()) {
      return invoke<number>("batch_move_files", {
        fileIds, targetFolderId, ...(folderIds.length > 0 && { folderIds }),
      });
    }
    const res = await fetchJson<{ moved: number }>("/api/batch/move", {
      method: "POST",
      body: JSON.stringify({
        file_ids: fileIds, folder_id: targetFolderId, ...(folderIds.length > 0 && { folder_ids: folderIds }),
      }),
    });
    return res.moved;
  },

  async previewRename(changes: RenameChange[]): Promise<RenameIssue[]> {
    if (isTauriDesktop()) return invoke("preview_rename", { changes });
    return fetchJson("/api/batch/rename/preview", { method: "POST", body: JSON.stringify({ changes }) });
  },

  async previewNameRepairs(): Promise<RenameChange[]> {
    if (isTauriDesktop()) return invoke("preview_name_repairs");
    return fetchJson("/api/names/repairs");
  },

  async batchRename(changes: RenameChange[], repair = false): Promise<number> {
    if (isTauriDesktop()) return invoke("batch_rename", { changes, repair });
    return fetchJson("/api/batch/rename", { method: "POST", body: JSON.stringify({ changes, repair }) });
  },

  async spaceUsage(): Promise<SpaceUsage> {
    if (isTauriDesktop()) return invoke("space_usage");
    return fetchJson("/api/space");
  },

  async duplicateReview(revision: number, fileIds: string[]): Promise<DuplicateReview> {
    const request = { revision, file_ids: fileIds };
    if (isTauriDesktop()) return invoke("duplicate_review", { request });
    return fetchJson("/api/duplicates/review/state", { method: "POST", body: JSON.stringify(request) });
  },

  async scanSimilar(jobId: string): Promise<DuplicateReport> {
    if (isTauriDesktop()) return invoke("scan_similar", { jobId });
    return fetchJson(`/api/duplicates/${encodeURIComponent(jobId)}/similar`, { method: "POST" });
  },

  async scanDuplicates(jobId: string): Promise<DuplicateReport> {
    if (isTauriDesktop()) return invoke("scan_duplicates", { jobId });
    return fetchJson(`/api/duplicates/${encodeURIComponent(jobId)}`, { method: "POST" });
  },

  async duplicateProgress(jobId: string): Promise<DuplicateProgress | null> {
    if (isTauriDesktop()) return invoke("duplicate_progress", { jobId });
    return fetchJson(`/api/duplicates/${encodeURIComponent(jobId)}`);
  },

  async cancelDuplicateJob(jobId: string): Promise<boolean> {
    if (isTauriDesktop()) return invoke("cancel_duplicate_job", { jobId });
    return fetchJson(`/api/duplicates/${encodeURIComponent(jobId)}`, { method: "DELETE" });
  },

  async trashDuplicates(jobId: string, request: DuplicateCleanup): Promise<number> {
    if (isTauriDesktop()) return invoke("trash_duplicates", { jobId, request });
    return fetchJson(`/api/duplicates/${encodeURIComponent(jobId)}/trash`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },

  async batchDeleteItems(fileIds: string[], folderIds: string[]): Promise<number> {
    if (isTauriDesktop()) {
      return invoke<number>("batch_delete_items", { fileIds, folderIds });
    }
    const res = await fetchJson<{ count: number }>("/api/batch/delete", {
      method: "POST",
      body: JSON.stringify({ file_ids: fileIds, folder_ids: folderIds }),
    });
    return res.count;
  },

  async batchRestoreItems(fileIds: string[], folderIds: string[]): Promise<number> {
    if (isTauriDesktop()) {
      return invoke<number>("batch_restore_items", { fileIds, folderIds });
    }
    const res = await fetchJson<{ count: number }>("/api/trash/batch/restore", {
      method: "POST",
      body: JSON.stringify({ file_ids: fileIds, folder_ids: folderIds }),
    });
    return res.count;
  },

  async batchPurgeItems(fileIds: string[], folderIds: string[]): Promise<number> {
    if (isTauriDesktop()) {
      return invoke<number>("batch_purge_items", { fileIds, folderIds });
    }
    const res = await fetchJson<{ count: number }>("/api/trash/batch/purge", {
      method: "POST",
      body: JSON.stringify({ file_ids: fileIds, folder_ids: folderIds }),
    });
    return res.count;
  },

  async exportFile(fileId: string, destPath: string): Promise<number> {
    return invoke<number>("export_file", { fileId, destPath });
  },

  async exportFilesToDir(fileIds: string[], destDir: string): Promise<number> {
    return invoke<number>("export_files_to_dir", { fileIds, destDir });
  },

  async exportItemsToDir(
    fileIds: string[],
    folderIds: string[],
    destDir: string
  ): Promise<ExportSummary> {
    return invoke<ExportSummary>("export_items_to_dir", {
      fileIds,
      folderIds,
      destDir,
    });
  },

  async revealInExplorer(path: string, select = true): Promise<void> {
    await invoke("reveal_in_explorer", { path, select });
  },

  async copyImageToClipboard(fileId: string): Promise<ClipboardImageInfo> {
    return invoke<ClipboardImageInfo>("copy_image_to_clipboard", { fileId });
  },

  async getStreamUrl(fileId: string): Promise<string> {
    if (isTauriDesktop()) {
      return invoke<string>("get_local_stream_url", { fileId });
    }
    const base = `/api/files/${encodeURIComponent(fileId)}/stream`;
    if (lanNeedsStreamTicket) {
      const ticket = await getLanFileTicket(fileId);
      return `${base}?ticket=${encodeURIComponent(ticket)}`;
    }
    return base;
  },

  async getVideoQualities(fileId: string): Promise<VideoQualitiesResponse> {
    if (isTauriDesktop()) {
      return invoke<VideoQualitiesResponse>("get_video_qualities", { fileId });
    }
    return fetchJson<VideoQualitiesResponse>(
      `/api/files/${encodeURIComponent(fileId)}/qualities`
    );
  },

  async getHlsPlaylistUrl(fileId: string, profile: string): Promise<string> {
    if (isTauriDesktop()) {
      return invoke<string>("get_local_hls_url", { fileId, profile });
    }
    const base = `/api/files/${encodeURIComponent(fileId)}/hls/${encodeURIComponent(profile)}/index.m3u8`;
    if (lanNeedsStreamTicket) {
      const ticket = await getLanFileTicket(fileId);
      return `${base}?ticket=${encodeURIComponent(ticket)}`;
    }
    return base;
  },

  async releaseVideoTranscode(fileId: string): Promise<void> {
    try {
      if (isTauriDesktop()) {
        await invoke<number>("release_video_transcode", { fileId });
        return;
      }
      await fetch(`/api/files/${encodeURIComponent(fileId)}/hls/release`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        keepalive: true,
        headers: {
          ...lanAuthHeaders(),
        },
      });
    } catch {
      // Best-effort memory release on video close
    }
  },

  async getThumbUrl(fileId: string): Promise<string> {
    if (isTauriDesktop()) {
      return invoke<string>("get_local_thumb_url", { fileId });
    }
    const base = `/api/files/${encodeURIComponent(fileId)}/thumb`;
    if (lanNeedsStreamTicket) {
      const ticket = await getLanFileTicket(fileId);
      return `${base}?ticket=${encodeURIComponent(ticket)}`;
    }
    return base;
  },

  async getAudioMeta(fileId: string): Promise<AudioPlaybackMeta> {
    if (isTauriDesktop()) {
      return invoke<AudioPlaybackMeta>("get_audio_meta", { fileId });
    }
    return fetchJson<AudioPlaybackMeta>(
      `/api/files/${encodeURIComponent(fileId)}/audio-meta`
    );
  },

  async getAudioCoverUrl(fileId: string): Promise<string> {
    if (isTauriDesktop()) {
      return invoke<string>("get_local_cover_url", { fileId });
    }
    const base = `/api/files/${encodeURIComponent(fileId)}/cover`;
    if (lanNeedsStreamTicket) {
      const ticket = await getLanFileTicket(fileId);
      return `${base}?ticket=${encodeURIComponent(ticket)}`;
    }
    return base;
  },

  async saveThumbnail(fileId: string, jpegBytes: Uint8Array): Promise<FileEntry> {
    if (isTauriDesktop()) {
      return invoke<FileEntry>("save_file_thumbnail", {
        fileId,
        data: Array.from(jpegBytes),
      });
    }
    const resp = await fetch(`/api/files/${encodeURIComponent(fileId)}/thumb`, {
      method: "PUT",
      credentials: "include",
      cache: "no-store",
      headers: {
        ...lanAuthHeaders(),
        "Content-Type": "image/jpeg",
      },
      body: jpegBytes as unknown as BodyInit,
    });
    if (!resp.ok) {
      throw new Error(tGlobal("api.saveThumbnailFailed", { status: resp.status }));
    }
    return resp.json();
  },

  // ---------------- Desktop LAN Server Controls ----------------
  async getLanStatus(): Promise<LanServerStatus> {
    return invoke<LanServerStatus>("get_lan_status");
  },

  async startLanServer(port?: number): Promise<LanServerStatus> {
    return invoke<LanServerStatus>("start_lan_server", { port: port ?? null });
  },

  async stopLanServer(): Promise<LanServerStatus> {
    return invoke<LanServerStatus>("stop_lan_server");
  },

  async regenerateLanCert(): Promise<LanServerStatus> {
    return invoke<LanServerStatus>("regenerate_lan_cert");
  },

  async revokeLanSessions(): Promise<LanServerStatus> {
    return invoke<LanServerStatus>("revoke_lan_sessions");
  },

  async revokeLanSession(sessionId: string): Promise<LanServerStatus> {
    return invoke<LanServerStatus>("revoke_lan_session", { sessionId });
  },

  // ---------------- Desktop Startup & Tray Behavior ----------------
  async getAppBehaviorSettings(): Promise<AppBehaviorSettings> {
    return invoke<AppBehaviorSettings>("get_app_behavior_settings");
  },

  async updateAppBehaviorSettings(
    settings: AppBehaviorSettings
  ): Promise<AppBehaviorSettings> {
    return invoke<AppBehaviorSettings>("update_app_behavior_settings", { settings });
  },

  async quitApp(): Promise<void> {
    await invoke("quit_app");
  },
};
