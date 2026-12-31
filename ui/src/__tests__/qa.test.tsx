import fs from "node:fs";
import path from "node:path";
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, renderHook, screen, within, fireEvent, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";

import portableIcon from "../../../crates/rust-vault-portable/portable.svg";
import type {
  AppBehaviorChange,
  FileEntry,
  FolderEntry,
  LanServerStatus,
  ListingResponse,
  PagedListingQuery,
  PagedListingResponse,
  TrashListingResponse,
  VaultStatus,
} from "../types";

// Mock vaultApi before importing components
const mockVaultApi = vi.hoisted(() => ({
  isDesktop: vi.fn(() => true),
  getLibraryPreferences: vi.fn(),
  setLibraryPreferences: vi.fn(),
  previewRename: vi.fn(),
  previewNameRepairs: vi.fn(),
  batchRename: vi.fn(),
  spaceUsage: vi.fn().mockResolvedValue({
    files: [], folders: [], trash_files: 0, trash_size: 0, trash_disk_size: 0, missing_blobs: 0,
  }),
  scanDuplicates: vi.fn(),
  duplicateReview: vi.fn(),
  duplicateProgress: vi.fn(),
  cancelDuplicateJob: vi.fn(),
  trashDuplicates: vi.fn(),
  getDesktopStatus: vi.fn(),
  getLanAuthStatus: vi.fn(),
  clearLanSessionMemory: vi.fn(),
  getLanAuthEpoch: vi.fn(() => 0),
  getLanAuthorizationHeader: vi.fn(() => null),
  getLanStatus: vi.fn(),
  initVault: vi.fn(),
  unlockDesktop: vi.fn(),
  loginLan: vi.fn(),
  logoutLan: vi.fn(),
  lockVault: vi.fn(),
  switchVaultDir: vi.fn(),
  changePassword: vi.fn(),
  setPasswordHint: vi.fn(),
  generateRecoveryKey: vi.fn(),
  revokeRecoveryKey: vi.fn(),
  resetPasswordWithRecovery: vi.fn(),
  clearRecoveryNotice: vi.fn(),
  verifyAndSalvageVault: vi.fn(),
  cancelHealthCheck: vi.fn(async () => true),
  onHealthCheckProgress: vi.fn(async (_cb: (p: any) => void) => () => {}),
  updateConfig: vi.fn(),
  getImportSettings: vi.fn(),
  setImportSettings: vi.fn(),
  list: vi.fn(),
  updateTags: vi.fn(),
  createFolder: vi.fn(),
  renameFolder: vi.fn(),
  setFolderPinned: vi.fn(),
  deleteFolder: vi.fn(),
  createTextFile: vi.fn(),
  readTextFile: vi.fn(),
  readTextFileWithMeta: vi.fn(),
  getFileDetails: vi.fn(),
  updateTextFile: vi.fn(),
  renameFile: vi.fn(),
  moveFile: vi.fn(),
  deleteFile: vi.fn(),
  listTrash: vi.fn(),
  restoreFile: vi.fn(),
  restoreFolder: vi.fn(),
  purgeFile: vi.fn(),
  purgeFolder: vi.fn(),
  emptyTrash: vi.fn(),
  batchMoveFiles: vi.fn(),
  batchDeleteItems: vi.fn(),
  batchRestoreItems: vi.fn(),
  batchPurgeItems: vi.fn(),
  getStreamUrl: vi.fn(),
  getVideoQualities: vi.fn(),
  getHlsPlaylistUrl: vi.fn(),
  releaseVideoTranscode: vi.fn(async () => {}),
  getThumbUrl: vi.fn(),
  getAudioMeta: vi.fn(),
  getAudioCoverUrl: vi.fn(),
  saveThumbnail: vi.fn(),
  pickVaultDirectory: vi.fn(),
  pickLocalFilesToImport: vi.fn(),
  pickLocalFolderToImport: vi.fn(),
  pickExportPath: vi.fn(),
  pickExportDirectory: vi.fn(),
  pickRecoveryKeyfileSavePath: vi.fn(),
  exportRecoveryKeyfile: vi.fn(),
  pickAndReadRecoveryKeyfile: vi.fn(),
  importLocalFiles: vi.fn(),
  importLocalFilesDetailed: vi.fn(),
  importLocalFolder: vi.fn(),
  importLocalPaths: vi.fn(),
  onImportProgress: vi.fn(async (_cb: (p: any) => void) => () => {}),
  onDesktopDragDrop: vi.fn(async (_cb: (ev: any) => void) => () => {}),
  onWindowPauseMedia: vi.fn(async (_cb: (reason: string) => void) => () => {}),
  onDesktopLocked: vi.fn(async (_cb: () => void) => () => {}),
  exportFile: vi.fn(),
  prepareDownload: vi.fn(),
  exportFilesToDir: vi.fn(),
  exportItemsToDir: vi.fn(),
  revealInExplorer: vi.fn(),
  copyImageToClipboard: vi.fn(),
  uploadWebFiles: vi.fn(),
  startLanServer: vi.fn(),
  stopLanServer: vi.fn(),
  regenerateLanCert: vi.fn(),
  revokeLanSessions: vi.fn(),
  revokeLanSession: vi.fn(),
  getAppTheme: vi.fn(async () => "system"),
  setAppTheme: vi.fn(async () => {}),
  onSystemThemeChanged: vi.fn(async () => () => {}),
  getAppLanguage: vi.fn(async () => "zh-CN"),
  setAppLanguage: vi.fn(async (language: string) => language),
  getAppBehaviorSettings: vi.fn(),
  updateAppBehaviorSettings: vi.fn(),
  checkSoftwareUpdate: vi.fn(),
  downloadSoftwareUpdate: vi.fn(),
  cancelSoftwareUpdate: vi.fn(),
  installSoftwareUpdate: vi.fn(),
  openSoftwareReleases: vi.fn(),
  quitApp: vi.fn(),
}));

vi.mock("../api", () => ({
  vaultApi: mockVaultApi,
}));

import App from "../App";
import { useAppTheme } from "../theme";
import { DEFAULT_LIBRARY as standardPrefs, LIBRARY_SETTINGS_KEY, useLibraryPreferences } from "../hooks/useLibraryPreferences";
import {
  ROOT_WEB_ROUTE,
  buildSeedHistoryChain,
  isSamePreviewSiblingSwitch,
  parseWebRouteHash,
  serializeWebRouteHash,
} from "../webRoute";
import {
  MusicPlayer,
  normalizeLrcTimestamps,
  groupLiricleLines,
  computeLeadInWindows,
  evaluateLeadInDots,
} from "../components/MusicPlayer";
import { DialogProvider } from "../components/AppDialog";
import { PreviewModal } from "../components/PreviewModal";
import { FileDetailsDrawer } from "../components/FileDetailsPanel";
import { SettingsPage, type SettingsTab } from "../components/SettingsPage";
import { TextRichViewer } from "../components/TextRichViewer";
import { clearSessionCoverCache, setCachedCover } from "../components/MediaCover";
import { detectTextFormat } from "../textFormats";
import { extractDroppedEntries } from "../dragDrop";
import {
  naturalCompare,
  sortFiles,
  sortFolders,
  sortTrashFiles,
  sortTrashFolders,
} from "../sorting";
import {
  buildFolderMoveOptions,
  dedupeFilesById,
  filterFolderMoveOptions,
} from "../folderPaths";
import { LockScreen } from "../components/LockScreen";
import { LazyBoundary } from "../components/LazyBoundary";
import { buildArtplayerI18n } from "../components/ArtVideoPlayer";
import {
  DICTIONARIES,
  I18nProvider,
  setGlobalLanguage,
} from "../i18n";

function makeUnlockedStatus(overrides: Partial<VaultStatus> = {}): VaultStatus {
  return {
    state: "unlocked",
    vault_dir: "C:\\Vault\\Test",
    config: {
      idle_lock_minutes: 15,
      lan_port: 8443,
      lan_read_only: false,
      allow_lan_unlock: false,
    },
    stats: {
      total_files: 2,
      total_folders: 1,
      total_plaintext_bytes: 2048,
      text_count: 1,
      video_count: 0,
      audio_count: 0,
      image_count: 1,
      other_count: 0,
      trash_items_count: 2,
      trash_files_count: 2,
      trash_bytes: 4096,
    },
    idle_remaining_secs: 900,
    active_lan_sessions: 0,
    password_hint: "test hint",
    has_recovery_key: true,
    recovery_key_id: "RK-1234",
    recovery_created_at: "2026-01-01T00:00:00Z",
    recovery_notice: null,
    ...overrides,
  };
}

const sampleFolder: FolderEntry = {
  id: "folder-1",
  parent_id: null,
  name: "WorkDocs",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  deleted_at: null,
};

const sampleActiveFile: FileEntry = {
  id: "file-1",
  folder_id: null,
  blob_id: "blob-1",
  thumb_blob_id: null,
  name: "notes.md",
  mime_type: "text/markdown",
  kind: "text",
  size: 512,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  tags: [],
  deleted_at: null,
};

const sampleTrashedFile: FileEntry = {
  id: "trash-file-1",
  folder_id: null,
  blob_id: "blob-t1",
  thumb_blob_id: null,
  name: "secret_diary.md",
  mime_type: "text/markdown",
  kind: "text",
  size: 1024,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  tags: [],
  deleted_at: "2026-01-05T10:00:00Z",
};

const sampleTrashedFolder: FolderEntry = {
  id: "trash-folder-1",
  parent_id: null,
  name: "OldPhotos",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  deleted_at: "2026-01-05T10:00:00Z",
};

function makeListing(): ListingResponse {
  return {
    folders: [sampleFolder],
    files: [sampleActiveFile],
    all_folders: [sampleFolder],
    stats: makeUnlockedStatus().stats!,
  };
}

function makeTrashListing(): TrashListingResponse {
  return {
    folders: [
      {
        folder: sampleTrashedFolder,
        nested_files: 3,
        nested_bytes: 3072,
      },
    ],
    files: [sampleTrashedFile],
    total_trashed_files: 4,
    total_trashed_bytes: 4096,
  };
}

const defaultLanStatus: LanServerStatus = {
  running: true,
  port: 8443,
  urls: ["https://192.168.1.8:8443"],
  cert_fingerprint_sha256: "AA:BB:CC:DD",
  read_only: false,
  allow_lan_unlock: false,
  active_sessions: 1,
};

function renderWithDialog(ui: React.ReactElement) {
  return render(<DialogProvider>{ui}</DialogProvider>);
}

function TestSettings({ initialTab = "general", ...props }:
  Omit<React.ComponentProps<typeof SettingsPage>, "tab" | "onSelect"> & { initialTab?: SettingsTab }) {
  const [tab, setTab] = React.useState(initialTab);
  return <SettingsPage {...props} tab={tab} onSelect={setTab} />;
}

function useContinuousPages() {
  mockVaultApi.getLibraryPreferences.mockResolvedValue({ ...standardPrefs, continuous: true });
}

async function enterSelection(user: ReturnType<typeof userEvent.setup>, label = "多选") {
  await user.click(await screen.findByRole("button", { name: label }));
}

beforeEach(() => {
  // WebUI writes the current category to the hash. A later selection test
  // must not inherit it when running a subset of the suite.
  window.history.replaceState(null, "", "/");
  vi.clearAllMocks();
  mockVaultApi.isDesktop.mockReturnValue(true);
  mockVaultApi.getImportSettings.mockResolvedValue({
    skip_system_files: true, skip_macos_metadata: false, skip_dot_names: false, patterns: [], show_skipped: true,
  });
  mockVaultApi.setImportSettings.mockImplementation(async settings => settings);
  mockVaultApi.getLibraryPreferences.mockResolvedValue(standardPrefs);
  mockVaultApi.setLibraryPreferences.mockResolvedValue(undefined);
  mockVaultApi.previewRename.mockResolvedValue([]);
  mockVaultApi.previewNameRepairs.mockResolvedValue([]);
  mockVaultApi.batchRename.mockResolvedValue(1);
  mockVaultApi.updateTags.mockResolvedValue(1);
  mockVaultApi.duplicateProgress.mockResolvedValue(null);
  mockVaultApi.cancelDuplicateJob.mockResolvedValue(true);
  mockVaultApi.trashDuplicates.mockResolvedValue(1);
  mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus());
  mockVaultApi.getLanStatus.mockResolvedValue(defaultLanStatus);
  mockVaultApi.list.mockResolvedValue(makeListing());
  mockVaultApi.listTrash.mockResolvedValue(makeTrashListing());
  mockVaultApi.purgeFile.mockResolvedValue(undefined);
  mockVaultApi.purgeFolder.mockResolvedValue(3);
  mockVaultApi.emptyTrash.mockResolvedValue(4);
  mockVaultApi.batchMoveFiles.mockResolvedValue(2);
  mockVaultApi.batchDeleteItems.mockResolvedValue(2);
  mockVaultApi.batchRestoreItems.mockResolvedValue(2);
  mockVaultApi.batchPurgeItems.mockResolvedValue(2);
  mockVaultApi.pickExportDirectory.mockResolvedValue("C:\\Exported");
  mockVaultApi.exportFilesToDir.mockResolvedValue(2);
  mockVaultApi.exportItemsToDir.mockResolvedValue({
    files_exported: 2,
    folders_created: 0,
    total_bytes: 3072,
    target_path: "C:\\Exported",
  });
  mockVaultApi.revealInExplorer.mockResolvedValue(undefined);
  mockVaultApi.copyImageToClipboard.mockResolvedValue({ width: 1280, height: 720 });
  mockVaultApi.deleteFolder.mockResolvedValue(0);
  mockVaultApi.renameFile.mockResolvedValue({ ...sampleActiveFile, name: "renamed.md" });
  mockVaultApi.renameFolder.mockResolvedValue({ ...sampleFolder, name: "RenamedDir" });
  mockVaultApi.lockVault.mockResolvedValue(undefined);
  mockVaultApi.unlockDesktop.mockResolvedValue(makeUnlockedStatus());
  mockVaultApi.generateRecoveryKey.mockResolvedValue({
    recovery_key: "RVK1-AAAA-BBBB-CCCC-DDDD",
    key_id: "RK-9999",
    vault_id: "V-1",
    created_at: "2026-01-05T00:00:00Z",
    keyfile_json: "{}",
  });
  mockVaultApi.revokeRecoveryKey.mockResolvedValue(
    makeUnlockedStatus({ has_recovery_key: false, recovery_key_id: null })
  );
  mockVaultApi.regenerateLanCert.mockResolvedValue(defaultLanStatus);
  mockVaultApi.getAppTheme.mockResolvedValue("system");
  mockVaultApi.getAppLanguage.mockResolvedValue("zh-CN");
  mockVaultApi.setAppLanguage.mockImplementation(async (language: string) => language);
  setGlobalLanguage("zh-CN", { persistStorage: false, syncDesktop: false });
  mockVaultApi.checkSoftwareUpdate.mockResolvedValue(null);
  mockVaultApi.downloadSoftwareUpdate.mockResolvedValue(undefined);
  mockVaultApi.cancelSoftwareUpdate.mockResolvedValue(undefined);
  mockVaultApi.installSoftwareUpdate.mockResolvedValue(undefined);
  mockVaultApi.openSoftwareReleases.mockResolvedValue(undefined);
  const behavior = { auto_start: false, auto_start_lan: false, close_to_tray: false, check_updates: false };
  mockVaultApi.getAppBehaviorSettings.mockImplementation(async () => ({ ...behavior }));
  mockVaultApi.updateAppBehaviorSettings.mockImplementation(async (change: AppBehaviorChange) => {
    if ("auto_start" in change) behavior.auto_start = change.auto_start !== "disable";
    else Object.assign(behavior, change);
    return { ...behavior };
  });
  mockVaultApi.quitApp.mockResolvedValue(undefined);
  mockVaultApi.getFileDetails.mockResolvedValue({
    entry: sampleActiveFile,
    folder_path: "/WorkDocs",
    storage: {
      blob_id: "blob-1234567890abcdef",
      encrypted_disk_size: 1024,
      chunk_size: 262144,
      chunk_count: 1,
      cipher: "XChaCha20-Poly1305 AEAD",
      has_thumbnail: true,
      sha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    },
    image: {
      format: "PNG",
      width: 3840,
      height: 2160,
      aspect_ratio: "16:9",
      megapixels: 8.29,
      color_type: "RGBA (含透明通道)",
      bit_depth_per_channel: 8,
      bits_per_pixel: 32,
      has_alpha: true,
      chroma_subsampling: null,
      compression: "Deflate 无损",
      frame_count: null,
      dpi_x: 300,
      dpi_y: 300,
      camera_make: "Sony",
      camera_model: "ILCE-7M4",
      taken_at: "2026:05:01 12:00:00",
      orientation: "正常 (0°)",
      software: null,
    },
    media: {
      container: "MP4 / ISOBMFF (isom)",
      duration_secs: 125,
      overall_bitrate_bps: 8_420_000,
      video_tracks: [
        {
          codec: "H.264 / AVC",
          profile: "High@L4.1",
          width: 1920,
          height: 1080,
          aspect_ratio: "16:9",
          fps: 60,
          bit_depth: 10,
          bitrate_bps: 8_200_000,
        },
      ],
      audio_tracks: [
        {
          codec: "AAC-LC",
          sample_rate_hz: 48000,
          channels: 2,
          channel_layout: "立体声 (2.0)",
          bit_depth: null,
          bitrate_bps: 192000,
          language: "eng",
        },
      ],
      subtitle_tracks: [],
      title: null,
      artist: null,
      album: null,
      year: null,
      encoder: null,
    },
    text: null,
    pdf: null,
  });
  mockVaultApi.setAppTheme.mockResolvedValue(undefined);
  mockVaultApi.onSystemThemeChanged.mockResolvedValue(() => {});
  mockVaultApi.onImportProgress.mockResolvedValue(() => {});

  // Simulate tauri-plugin-dialog 2.9's infamous async window.confirm polyfill (returns a truthy Promise!)
  // If any production code accidentally calls window.confirm/prompt/alert, fail the test immediately!
  vi.stubGlobal(
    "confirm",
    vi.fn(() => {
      throw new Error("FORBIDDEN: native window.confirm() was called!");
    })
  );
  vi.stubGlobal(
    "prompt",
    vi.fn(() => {
      throw new Error("FORBIDDEN: native window.prompt() was called!");
    })
  );
  vi.stubGlobal(
    "alert",
    vi.fn(() => {
      throw new Error("FORBIDDEN: native window.alert() was called!");
    })
  );
});

// =========================================================================
// 1. STATIC SECURITY / REGRESSION GUARD
// =========================================================================
describe("1. Static Guard: Zero native window.confirm / prompt / alert in UI source", () => {
  function collectTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__") continue;
        out.push(...collectTsFiles(full));
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  }

  it("contains zero calls to window.confirm, window.prompt, window.alert, or bare alert()", () => {
    const srcRoot = path.resolve(__dirname, "..");
    const files = collectTsFiles(srcRoot);
    expect(files.length).toBeGreaterThan(5);

    const violations: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      if (/\bwindow\.(confirm|prompt|alert)\s*\(/.test(text)) {
        violations.push(`${path.relative(srcRoot, file)}: uses window.confirm/prompt/alert`);
      }
      if (/(?<![.\w])alert\s*\(/.test(text)) {
        violations.push(`${path.relative(srcRoot, file)}: uses bare alert()`);
      }
    }
    expect(violations).toEqual([]);
  });
});

// =========================================================================
// 2. RECYCLE BIN PERMANENT-DELETE & DESTRUCTIVE CONFIRM SAFETY (USER BUG REPRO)
// =========================================================================
describe("2. Recycle Bin & Destructive Action Confirmation Safety", () => {
  it("NEVER calls purgeFile before confirmation; respects Cancel & Escape; purges only after explicit Confirm", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);

    // Enter Recycle Bin
    const trashNav = await screen.findByRole("button", { name: /回收站/ });
    await user.click(trashNav);
    await screen.findByText("secret_diary.md");

    // Locate the trashed file card's "彻底删除" button
    const fileCard = screen.getByText("secret_diary.md").closest(".group") as HTMLElement;
    const purgeBtn = within(fileCard).getByRole("button", { name: /彻底删除/ });

    // Step 1: Click permanent delete -> dialog MUST open AND purgeFile MUST NOT be called yet!
    await user.click(purgeBtn);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("彻底粉碎删除文件")).toBeInTheDocument();
    expect(within(dialog).getByText(/secret_diary\.md/)).toBeInTheDocument();
    expect(mockVaultApi.purgeFile).not.toHaveBeenCalled();

    // Safe default focus MUST be on Cancel button (not danger confirm!)
    const cancelBtn = within(dialog).getByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancelBtn);

    // Step 2: Click Cancel -> dialog closes AND purgeFile STILL has 0 calls!
    await user.click(cancelBtn);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockVaultApi.purgeFile).not.toHaveBeenCalled();

    // Step 3: Click permanent delete again, then press Escape -> STILL 0 calls!
    await user.click(purgeBtn);
    await screen.findByRole("dialog");
    expect(mockVaultApi.purgeFile).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockVaultApi.purgeFile).not.toHaveBeenCalled();

    // Step 4: Click permanent delete again, then explicitly click confirm -> called ONCE!
    await user.click(purgeBtn);
    const dialog3 = await screen.findByRole("dialog");
    expect(mockVaultApi.purgeFile).not.toHaveBeenCalled();
    await user.click(within(dialog3).getByRole("button", { name: "彻底删除" }));
    await waitFor(() => {
      expect(mockVaultApi.purgeFile).toHaveBeenCalledTimes(1);
      expect(mockVaultApi.purgeFile).toHaveBeenCalledWith("trash-file-1");
    });
  });

  it("NEVER calls purgeFolder before confirmation; purges only after explicit Confirm", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);

    await user.click(await screen.findByRole("button", { name: /回收站/ }));
    await screen.findByText("OldPhotos");

    const folderCard = screen.getByText("OldPhotos").closest(".rounded-2xl") as HTMLElement;
    const purgeFolderBtn = within(folderCard).getByRole("button", { name: /彻底删除/ });

    // Open confirm -> 0 calls
    await user.click(purgeFolderBtn);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/OldPhotos/)).toBeInTheDocument();
    expect(mockVaultApi.purgeFolder).not.toHaveBeenCalled();

    // Cancel -> still 0 calls
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockVaultApi.purgeFolder).not.toHaveBeenCalled();

    // Confirm -> called once
    await user.click(purgeFolderBtn);
    const dialog2 = await screen.findByRole("dialog");
    await user.click(within(dialog2).getByRole("button", { name: "彻底删除" }));
    await waitFor(() => {
      expect(mockVaultApi.purgeFolder).toHaveBeenCalledTimes(1);
      expect(mockVaultApi.purgeFolder).toHaveBeenCalledWith("trash-folder-1");
    });
  });

  it("NEVER calls emptyTrash before confirmation; empties only after clicking 永久清空", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);

    await user.click(await screen.findByRole("button", { name: /回收站/ }));
    const emptyBtn = await screen.findByRole("button", { name: /清空回收站/ });

    // Open confirm -> 0 calls
    await user.click(emptyBtn);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/永久销毁全部 4 个加密文件/)).toBeInTheDocument();
    expect(mockVaultApi.emptyTrash).not.toHaveBeenCalled();

    // Cancel -> still 0 calls
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockVaultApi.emptyTrash).not.toHaveBeenCalled();

    // Confirm -> called once
    await user.click(emptyBtn);
    const dialog2 = await screen.findByRole("dialog");
    await user.click(within(dialog2).getByRole("button", { name: "永久清空" }));
    await waitFor(() => expect(mockVaultApi.emptyTrash).toHaveBeenCalledTimes(1));
  });

  it("guards folder soft-delete and rename prompt modals safely", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);

    const folderTitle = await screen.findByTitle("WorkDocs");
    const folderCard = folderTitle.closest(".group") as HTMLElement;

    // Soft-delete folder confirm safety
    const delBtn = within(folderCard).getByTitle("移入回收站");
    await user.click(delBtn);
    const delDialog = await screen.findByRole("dialog");
    expect(mockVaultApi.deleteFolder).not.toHaveBeenCalled();
    await user.click(within(delDialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockVaultApi.deleteFolder).not.toHaveBeenCalled();

    // Also verify confirming soft-delete calls deleteFolder once
    await user.click(delBtn);
    const delDialog2 = await screen.findByRole("dialog");
    await user.click(within(delDialog2).getByRole("button", { name: "移入回收站" }));
    await waitFor(() => expect(mockVaultApi.deleteFolder).toHaveBeenCalledWith("folder-1"));

    // Rename file prompt modal safety (Cancel vs Trim+Submit)
    const fileCard = screen.getByTitle("notes.md").closest(".group") as HTMLElement;
    const renameBtn = within(fileCard).getByTitle("重命名");
    await user.click(renameBtn);
    const promptDlg = await screen.findByRole("dialog");
    const input = within(promptDlg).getByRole("textbox");
    expect(input).toHaveValue("notes.md");
    await waitFor(() => expect(input).toHaveFocus());
    expect((input as HTMLInputElement).selectionStart).toBe(0);
    expect((input as HTMLInputElement).selectionEnd).toBe("notes".length);

    await user.click(within(promptDlg).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockVaultApi.renameFile).not.toHaveBeenCalled();

    await user.click(renameBtn);
    const promptDlg2 = await screen.findByRole("dialog");
    const input2 = within(promptDlg2).getByRole("textbox");
    await user.clear(input2);
    await user.type(input2, "  trimmed_notes.md  ");
    await user.click(within(promptDlg2).getByRole("button", { name: "重命名" }));
    await waitFor(() => {
      expect(mockVaultApi.renameFile).toHaveBeenCalledWith("file-1", "trimmed_notes.md");
    });
  });

  it("right-click context menu '彻底删除（不可恢复）' in Recycle Bin also waits for explicit confirmation", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);

    await user.click(await screen.findByRole("button", { name: /回收站/ }));
    const trashedTitle = await screen.findByTitle("secret_diary.md");
    const card = trashedTitle.closest(".group") as HTMLElement;

    // Right-click trashed file card -> custom context menu appears
    fireEvent.contextMenu(card);
    const ctxPurge = await screen.findByRole("button", { name: /彻底删除（不可恢复）/ });
    await user.click(ctxPurge);

    // Confirm modal opens AND purgeFile MUST NOT be called yet!
    const dlg = await screen.findByRole("dialog");
    expect(mockVaultApi.purgeFile).not.toHaveBeenCalled();

    // Cancel -> STILL 0 calls
    await user.click(within(dlg).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockVaultApi.purgeFile).not.toHaveBeenCalled();
  });

  it("SettingsPage destructive buttons (recovery key & LAN TLS cert regen) never execute before explicit confirmation", async () => {
    const user = userEvent.setup();
    renderWithDialog(
      <TestSettings
        status={makeUnlockedStatus()}
        themeMode="system"
        onThemeChange={vi.fn()}
        onStatusUpdated={vi.fn()}
        onConfigUpdated={vi.fn()}
        onLanStatusChanged={vi.fn()}
      />
    );

    // Switch to "安全与恢复" tab -> recovery key rotation & revocation confirm safety
    await user.click(screen.getByRole("tab", { name: /安全与恢复/ }));

    // Rotate recovery key: cancel -> 0 calls
    await user.click(screen.getByRole("button", { name: /重新生成恢复密钥/ }));
    const dlg1 = await screen.findByRole("dialog", { name: "重新生成应急恢复密钥" });
    expect(mockVaultApi.generateRecoveryKey).not.toHaveBeenCalled();
    await user.click(within(dlg1).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重新生成应急恢复密钥" })).not.toBeInTheDocument());
    expect(mockVaultApi.generateRecoveryKey).not.toHaveBeenCalled();

    // Revoke recovery key: cancel -> 0 calls, confirm -> 1 call
    await user.click(screen.getByRole("button", { name: /停用/ }));
    const dlg2 = await screen.findByRole("dialog", { name: "停用应急恢复密钥" });
    expect(mockVaultApi.revokeRecoveryKey).not.toHaveBeenCalled();
    await user.click(within(dlg2).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "停用应急恢复密钥" })).not.toBeInTheDocument());
    expect(mockVaultApi.revokeRecoveryKey).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /停用/ }));
    const dlg3 = await screen.findByRole("dialog", { name: "停用应急恢复密钥" });
    await user.click(within(dlg3).getByRole("button", { name: "确认停用" }));
    await waitFor(() => expect(mockVaultApi.revokeRecoveryKey).toHaveBeenCalledTimes(1));

    // Switch to "内网 WebUI" tab -> cert regeneration confirm safety
    await user.click(screen.getByRole("tab", { name: /内网 WebUI/ }));
    const regenBtn = await screen.findByRole("button", { name: /重签证书/ });
    await user.click(regenBtn);
    const lanDlg = await screen.findByRole("dialog", { name: "重新签发自签名 HTTPS 证书" });
    expect(mockVaultApi.regenerateLanCert).not.toHaveBeenCalled();
    await user.click(within(lanDlg).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重新签发自签名 HTTPS 证书" })).not.toBeInTheDocument());
    expect(mockVaultApi.regenerateLanCert).not.toHaveBeenCalled();

    await user.click(regenBtn);
    const lanDlg2 = await screen.findByRole("dialog", { name: "重新签发自签名 HTTPS 证书" });
    await user.click(within(lanDlg2).getByRole("button", { name: "重签证书" }));
    await waitFor(() => expect(mockVaultApi.regenerateLanCert).toHaveBeenCalledTimes(1));
  });
});

// =========================================================================
// 3. PREVIEW MODAL: DIRTY TEXT GUARD, NON-DESTRUCTIVE JSON ERROR & IMAGE CONTROLS
// =========================================================================
describe("3. PreviewModal: Unsaved Text Guard, JSON Format Safety & Image Controls", () => {
  it("preserves unsaved editor on JSON syntax error, and capture-phase Escape closes only confirm dialog", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const jsonFile: FileEntry = {
      ...sampleActiveFile,
      id: "json-1",
      name: "config.json",
      mime_type: "application/json",
    };
    mockVaultApi.readTextFile.mockResolvedValue('{"hello": "world"}');

    renderWithDialog(
      <PreviewModal
        file={jsonFile}
        siblings={[jsonFile]}
        isDesktop={true}
        readOnly={false}
        onClose={onClose}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    // Wait for content to load & switch to edit mode
    await screen.findByText(/hello/);
    await user.click(screen.getByRole("button", { name: /编辑/ }));
    const textarea = screen.getByPlaceholderText("编辑内容...");

    // Type invalid JSON so isDirty = true
    fireEvent.change(textarea, { target: { value: "{ invalid json" } });

    // Click 美化 -> inline error banner appears WITHOUT unmounting the editor!
    await user.click(screen.getByRole("button", { name: /美化/ }));
    expect(screen.getByText(/JSON 语法有误/)).toBeInTheDocument();
    expect(screen.getByPlaceholderText("编辑内容...")).toHaveValue("{ invalid json");

    // Press Escape -> opens confirm dialog; onClose MUST NOT fire yet!
    fireEvent.keyDown(window, { key: "Escape" });
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText("放弃未保存的更改？")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Press Escape AGAIN -> closes ONLY the confirm dialog; PreviewModal stays open!
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("编辑内容...")).toHaveValue("{ invalid json");

    // Click close button & explicitly confirm discard -> onClose fires ONCE!
    await user.click(screen.getByLabelText("关闭预览"));
    const dlg2 = await screen.findByRole("dialog");
    await user.click(within(dlg2).getByRole("button", { name: "放弃并关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("fits the image to both available axes after rotation, reset and zoom", async () => {
    const file: FileEntry = {
      ...sampleActiveFile,
      id: "wide-photo",
      name: "wide.jpg",
      kind: "image",
      mime_type: "image/jpeg",
    };
    mockVaultApi.getStreamUrl.mockResolvedValueOnce("/wide.jpg");
    renderWithDialog(
      <PreviewModal
        file={file}
        siblings={[file]}
        isDesktop
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    const photo = await screen.findByAltText(file.name);
    Object.defineProperties(photo, { naturalWidth: { value: 1600 }, naturalHeight: { value: 800 } });
    await act(async () => { fireEvent.load(photo); });
    expect(photo).toHaveClass("object-contain", "rounded-xl");
    // Clip at the photo's own edges, including after a quarter turn.
    expect(photo.style.maxWidth).toContain("cqh");
    expect(photo.style.maxHeight).toContain("cqw");
    expect(photo.style.width).toBe("100%");
    expect(photo.style.height).toBe("100%");
    const rotate = screen.getByTitle("旋转 90°");
    fireEvent.click(rotate);
    expect(photo.style.maxWidth).toContain("cqw");
    expect(photo.style.maxHeight).toContain("cqh");
    expect(photo.style.width).toBe("100cqh");
    expect(photo.style.height).toBe("100cqw");
    fireEvent.keyDown(window, { key: "w" });
    expect(photo.style.transform).toContain("scale(1.25) rotate(90deg)");
    fireEvent.click(rotate);
    expect(photo.style.width).toBe("100%");
    expect(photo.style.height).toBe("100%");
    fireEvent.click(rotate);
    expect(photo.style.height).toBe("100cqw");
    for (const angle of [360, 450, 540, 630, 720, 810]) {
      fireEvent.click(rotate);
      expect(photo.style.transform).toContain(`rotate(${angle}deg)`);
      expect(photo.style.height).toBe(angle % 180 === 0 ? "100%" : "100cqw");
    }
    fireEvent.keyDown(window, { key: "0" });
    expect(photo.style.height).toBe("100%");
    expect(photo.style.transform).toContain("scale(1) rotate(720deg)");
  });

  it("supports Ctrl+Wheel, ↑↓/WS zoom, ←→/AD & wide side-edge click paging without double-click zoom conflict", async () => {
    const user = userEvent.setup();
    const img1: FileEntry = { ...sampleActiveFile, id: "img-1", name: "1.png", kind: "image", mime_type: "image/png" };
    const img2: FileEntry = { ...sampleActiveFile, id: "img-2", name: "2.png", kind: "image", mime_type: "image/png" };
    const img3: FileEntry = { ...sampleActiveFile, id: "img-3", name: "3.png", kind: "image", mime_type: "image/png" };
    mockVaultApi.getStreamUrl.mockResolvedValue("http://127.0.0.1:12345/local/files/img-2/stream?ticket=t");

    const onSelectFile = vi.fn();
    renderWithDialog(
      <PreviewModal
        file={img2}
        siblings={[img1, img2, img3]}
        isDesktop={true}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={onSelectFile}
        onFileUpdated={vi.fn()}
      />
    );

    await screen.findByAltText("2.png");
    expect(screen.getAllByText("100%").length).toBeGreaterThan(0);

    // W & ArrowUp zoom in
    fireEvent.keyDown(window, { key: "w" });
    expect(screen.getAllByText("125%").length).toBeGreaterThan(0);
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(screen.getAllByText("150%").length).toBeGreaterThan(0);

    // S & ArrowDown zoom out
    fireEvent.keyDown(window, { key: "s" });
    expect(screen.getAllByText("125%").length).toBeGreaterThan(0);
    fireEvent.keyDown(window, { key: "0" });
    expect(screen.getAllByText("100%").length).toBeGreaterThan(0);

    // Ctrl+Wheel zooms in
    fireEvent.wheel(window, { ctrlKey: true, deltaY: -100 });
    expect(screen.getAllByText("120%").length).toBeGreaterThan(0);
    fireEvent.keyDown(window, { key: "0" });

    // A / D / ArrowLeft / ArrowRight paging
    fireEvent.keyDown(window, { key: "a" });
    expect(onSelectFile).toHaveBeenLastCalledWith(img1);
    fireEvent.keyDown(window, { key: "d" });
    expect(onSelectFile).toHaveBeenLastCalledWith(img3);
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(onSelectFile).toHaveBeenLastCalledWith(img1);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onSelectFile).toHaveBeenLastCalledWith(img3);

    // Wide side-edge click zones flip pages AND double-clicking edge does NOT trigger image 200% zoom!
    const rightZone = screen.getByTitle(/点击右侧区域翻到下一张/);
    await user.click(rightZone);
    expect(onSelectFile).toHaveBeenLastCalledWith(img3);
    fireEvent.doubleClick(rightZone);
    expect(screen.getAllByText("100%").length).toBeGreaterThan(0);

    // Plain wheel (without Ctrl) flips pages cleanly (down -> next, up -> prev) with anti-burst throttle
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(10_000);
    onSelectFile.mockClear();
    fireEvent.wheel(window, { deltaY: 120 });
    expect(onSelectFile).toHaveBeenCalledTimes(1);
    expect(onSelectFile).toHaveBeenLastCalledWith(img3);
    // Burst event 40ms later is throttled
    nowSpy.mockReturnValue(10_040);
    fireEvent.wheel(window, { deltaY: 120 });
    expect(onSelectFile).toHaveBeenCalledTimes(1);
    // Wheel up after cooldown flips to previous image
    nowSpy.mockReturnValue(10_250);
    fireEvent.wheel(window, { deltaY: -120 });
    expect(onSelectFile).toHaveBeenCalledTimes(2);
    expect(onSelectFile).toHaveBeenLastCalledWith(img1);
    // Zoom stayed untouched at 100% during plain wheel paging
    expect(screen.getAllByText("100%").length).toBeGreaterThan(0);
    nowSpy.mockRestore();
  });
});

// =========================================================================
// 4. ALL 8 RICH TEXT VIEWER FORMATS
// =========================================================================
describe("4. TextRichViewer: All 8 Structured Text Format Renderers", () => {
  const makeEntry = (name: string, mime = "text/plain"): FileEntry => ({
    ...sampleActiveFile,
    name,
    mime_type: mime,
  });

  it("renders Markdown GFM headings & tables", () => {
    const fmt = detectTextFormat(makeEntry("doc.md", "text/markdown"));
    render(<TextRichViewer format={fmt} content={"# Vault Heading\n\n| ColA | ColB |\n|---|---|\n| 1 | 2 |"} />);
    expect(screen.getByRole("heading", { name: "Vault Heading" })).toBeInTheDocument();
    expect(screen.getByText("ColA")).toBeInTheDocument();
  });

  it("renders JSON interactive tree & falls back safely on malformed JSON", () => {
    const fmt = detectTextFormat(makeEntry("data.json", "application/json"));
    const { rerender } = render(<TextRichViewer format={fmt} content={'{"alpha": 42, "nested": {"ok": true}}'} />);
    expect(screen.getByText("42")).toBeInTheDocument();

    rerender(<TextRichViewer format={fmt} content="{broken json" />);
    expect(screen.getByText(/已回退为语法高亮源码展示/)).toBeInTheDocument();
  });

  it("renders CSV table with RFC4180 quoted commas and filters rows", async () => {
    const user = userEvent.setup();
    const fmt = detectTextFormat(makeEntry("sheet.csv", "text/csv"));
    render(
      <TextRichViewer
        format={fmt}
        content={'Name,City\n"Alice, A.",Beijing\nBob,Shanghai'}
      />
    );
    expect(screen.getByText("Alice, A.")).toBeInTheDocument();
    expect(screen.getByText("Shanghai")).toBeInTheDocument();

    const filterInput = screen.getByPlaceholderText(/筛选/);
    await user.type(filterInput, "Shanghai");
    expect(screen.queryByText("Alice, A.")).not.toBeInTheDocument();
    expect(screen.getByText("Shanghai")).toBeInTheDocument();
  });

  it("sandboxes HTML preview strictly with sandbox=''", () => {
    const fmt = detectTextFormat(makeEntry("page.html", "text/html"));
    const { container } = render(<TextRichViewer format={fmt} content="<h1>Hi</h1><script>alert(1)</script>" />);
    const iframe = container.querySelector("iframe");
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute("sandbox")).toBe("");
  });

  it("renders Log viewer with level filtering", async () => {
    const user = userEvent.setup();
    const fmt = detectTextFormat(makeEntry("app.log"));
    render(
      <TextRichViewer
        format={fmt}
        content={"2026-01-01 INFO boot ok\n2026-01-01 ERROR disk failure"}
      />
    );
    expect(screen.getByText(/boot ok/)).toBeInTheDocument();
    expect(screen.getByText(/disk failure/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^ERROR/ }));
    expect(screen.queryByText(/boot ok/)).not.toBeInTheDocument();
    expect(screen.getByText(/disk failure/)).toBeInTheDocument();
  });

  it("masks sensitive keys in .env/.ini and reveals on click", async () => {
    const user = userEvent.setup();
    const fmt = detectTextFormat(makeEntry(".env"));
    render(<TextRichViewer format={fmt} content={"APP_NAME=RustVault\nDB_PASSWORD=SuperSecret123"} />);
    expect(screen.getByText("RustVault")).toBeInTheDocument();
    expect(screen.queryByText("SuperSecret123")).not.toBeInTheDocument();

    const revealBtn = screen.getByRole("button", { name: /显示|查看/ });
    await user.click(revealBtn);
    expect(screen.getByText("SuperSecret123")).toBeInTheDocument();
  });

  it("renders syntax-highlighted Code viewer and Plain text reader", () => {
    const codeFmt = detectTextFormat(makeEntry("main.rs"));
    const { rerender } = render(<TextRichViewer format={codeFmt} content={"fn main() { println!(\"ok\"); }"} />);
    expect(screen.getByText(/println/)).toBeInTheDocument();

    const plainFmt = detectTextFormat(makeEntry("readme.txt"));
    rerender(<TextRichViewer format={plainFmt} content={"Plain readable paragraph"} />);
    expect(screen.getByText("Plain readable paragraph")).toBeInTheDocument();
  });
});

describe("Windows title bar", () => {
  const commands: string[] = [];
  const snapUpdates: unknown[] = [];
  let maximized = false;
  beforeEach(() => {
    commands.length = 0;
    snapUpdates.length = 0;
    maximized = false;
    vi.stubGlobal("__RV_CAPTION_HEIGHT__", 32);
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", {});
    mockWindows("main");
    mockIPC((cmd, args) => {
      commands.push(cmd);
      if (cmd === "sync_snap_button") snapUpdates.push(args);
      if (cmd === "plugin:window|is_maximized") return maximized;
      if (cmd === "plugin:window|toggle_maximize") {
        maximized = !maximized;
        window.dispatchEvent(new Event("resize"));
      }
    }, { shouldMockEvents: true });
  });
  afterEach(() => {
    cleanup();
    clearMocks();
    vi.unstubAllGlobals();
  });

  it("keeps a separate draggable caption on login and delegates controls to the native window", async () => {
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus({ state: "locked", stats: null }));
    const { container, unmount } = renderWithDialog(<App />);
    const caption = container.querySelector<HTMLElement>('[data-tauri-drag-region="deep"]')!;
    const height = () => document.documentElement.style.getPropertyValue("--rv-caption-height");
    expect(height()).toBe("32px");
    const theme = await screen.findByTestId("lock-theme-selector");
    expect(caption).toBe(container.firstElementChild);
    expect(caption).not.toContainElement(theme);
    expect(caption.nextElementSibling).toContainElement(theme);
    expect(within(caption).getAllByRole("button")).toHaveLength(3);
    fireEvent.click(screen.getByLabelText("最小化窗口"));
    fireEvent.click(screen.getByLabelText("最大化窗口"));
    await screen.findByLabelText("还原窗口");
    // OS shortcuts and a title-bar double-click also resize the window.
    maximized = false;
    fireEvent.resize(window);
    await screen.findByLabelText("最大化窗口");
    fireEvent.click(screen.getByLabelText("关闭窗口"));
    expect(commands.filter(cmd => cmd.startsWith("plugin:window|") && !cmd.endsWith("is_maximized")))
      .toEqual(["plugin:window|minimize", "plugin:window|toggle_maximize", "plugin:window|close"]);
    unmount();
    expect(height()).toBe("");
  });

  it("aligns snap hit testing with display scaling and releases it for fullscreen and unmount", async () => {
    vi.stubGlobal("devicePixelRatio", 1.25);
    const { unmount } = renderWithDialog(<App />);
    const button = await screen.findByLabelText("最大化窗口");
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(868, 0, 46, 32));
    fireEvent.resize(window);
    const scaled = { bounds: { left: 1085, right: 1143, bottom: 40 } };
    expect(snapUpdates.at(-1)).toEqual(scaled);
    const original = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    try {
      Object.defineProperty(document, "fullscreenElement", { configurable: true, value: document.body });
      fireEvent(document, new Event("fullscreenchange"));
      expect(snapUpdates.at(-1)).toEqual({ bounds: null });
    } finally {
      if (original) Object.defineProperty(document, "fullscreenElement", original);
      else Reflect.deleteProperty(document, "fullscreenElement");
    }
    fireEvent(document, new Event("fullscreenchange"));
    expect(snapUpdates.at(-1)).toEqual(scaled);
    unmount();
    expect(snapUpdates.at(-1)).toEqual({ bounds: null });
  });

  it("keeps existing controls on decorated hosts and the LAN WebUI", async () => {
    window.__RV_CAPTION_HEIGHT__ = undefined;
    const decorated = renderWithDialog(<App />);
    await screen.findByText("notes.md");
    expect(screen.queryByLabelText("关闭窗口")).toBeNull();
    decorated.unmount();
    window.__RV_CAPTION_HEIGHT__ = 32;
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValueOnce({ authenticated: false, unlocked: false });
    renderWithDialog(<App />);
    await screen.findByTestId("lock-theme-selector");
    expect(screen.queryByLabelText("关闭窗口")).toBeNull();
    expect(mockVaultApi.checkSoftwareUpdate).not.toHaveBeenCalled();
    expect(screen.queryByTestId("software-update")).toBeNull();
    expect(snapUpdates).toEqual([]);
  });

  it("protects unsaved text on exit while allowing close-to-tray without discarding edits", async () => {
    const user = userEvent.setup();
    mockVaultApi.readTextFileWithMeta.mockResolvedValueOnce({ content: "Draft", editable: true });
    renderWithDialog(<App />);
    await user.click(await screen.findByTitle("notes.md"));
    await user.click(await screen.findByRole("button", { name: "编辑" }));
    const editor = await screen.findByDisplayValue("Draft");
    fireEvent.change(editor, { target: { value: "Draft 2" } });
    const close = screen.getByLabelText("关闭窗口");
    expect(screen.getByLabelText("关闭预览")).not.toBe(close);
    await user.click(close);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/退出程序会丢失/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(commands).not.toContain("plugin:window|close");
    expect(editor).toHaveValue("Draft 2");
    mockVaultApi.getAppBehaviorSettings.mockResolvedValueOnce({ close_to_tray: true });
    await user.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(commands.filter(cmd => cmd === "plugin:window|close")).toHaveLength(1);
    await user.click(close);
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "关闭窗口" }));
    expect(commands.filter(cmd => cmd === "plugin:window|close")).toHaveLength(2);
  });
});

// =========================================================================
// 5. LOCK STATE PRIVACY SCRUBBING
// =========================================================================
describe("5. Lock Privacy Scrubbing", () => {
  it("keeps a locked desktop private even with an active WebUI session", async () => {
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus({
      state: "locked", stats: null, idle_remaining_secs: null, active_lan_sessions: 2,
    }));
    renderWithDialog(<App />);
    await screen.findByPlaceholderText("输入保险箱主密码...");
    expect(screen.queryByText("notes.md")).not.toBeInTheDocument();
    expect(mockVaultApi.list).not.toHaveBeenCalled();
    expect(mockVaultApi.getLanStatus).not.toHaveBeenCalled();
    expect(mockVaultApi.getLanAuthStatus).not.toHaveBeenCalled();
  });

  it("scrubs the desktop immediately on a tray lock and ignores a late status response", async () => {
    let onLock!: () => void;
    mockVaultApi.onDesktopLocked.mockImplementationOnce(async cb => { onLock = cb; return () => {}; });
    renderWithDialog(<App />);
    await screen.findByText("notes.md");
    let finish!: (value: VaultStatus) => void;
    mockVaultApi.getDesktopStatus.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(finish).toBeDefined());
    act(() => onLock());
    await screen.findByPlaceholderText("输入保险箱主密码...");
    await act(async () => finish(makeUnlockedStatus()));
    expect(screen.queryByText("notes.md")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("输入保险箱主密码...")).toBeInTheDocument();
    expect(mockVaultApi.logoutLan).not.toHaveBeenCalled();
  });

  it("hides LAN content immediately and retries an offline logout before restoring a browser session", async () => {
    const user = userEvent.setup();
    const authenticated = { can_login: true, unlocked: true, authenticated: true,
      allow_lan_unlock: false, read_only: false, idle_remaining_secs: null, state: "unlocked" };
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue(authenticated);
    mockVaultApi.logoutLan.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    const page = renderWithDialog(<App />);
    await screen.findByText("notes.md");
    await user.click(screen.getByRole("button", { name: "退出登录" }));
    expect(screen.queryByText("notes.md")).not.toBeInTheDocument();
    const calls = mockVaultApi.getLanAuthStatus.mock.calls.length;
    await screen.findByText("正在等待确认退出");
    page.unmount();
    renderWithDialog(<App />);
    await screen.findByText("正在等待确认退出");
    expect(mockVaultApi.getLanAuthStatus).toHaveBeenCalledTimes(calls);
    expect(screen.queryByText("notes.md")).not.toBeInTheDocument();
    mockVaultApi.logoutLan.mockImplementationOnce(async () => {
      mockVaultApi.getLanAuthStatus.mockResolvedValue({ ...authenticated, authenticated: false });
    });
    await user.click(screen.getByRole("button", { name: "刷新状态" }));
    await screen.findByPlaceholderText("输入保险箱主密码...");
    expect(mockVaultApi.logoutLan).toHaveBeenCalledTimes(3);
    expect(screen.queryByText("notes.md")).not.toBeInTheDocument();
  });

  it("distinguishes permission to sign in from an authenticated browser", async () => {
    const user = userEvent.setup();
    mockVaultApi.isDesktop.mockReturnValue(false);
    const anonymous = { can_login: true, unlocked: false, authenticated: false,
      allow_lan_unlock: false, read_only: true, idle_remaining_secs: null, state: "locked" };
    mockVaultApi.getLanAuthStatus.mockResolvedValue(anonymous);
    mockVaultApi.loginLan.mockImplementationOnce(async () => {
      mockVaultApi.getLanAuthStatus.mockResolvedValue({
        ...anonymous, can_login: false, unlocked: true, authenticated: true, state: "unlocked",
      });
    });
    mockVaultApi.logoutLan.mockImplementationOnce(async () => {
      mockVaultApi.getLanAuthStatus.mockResolvedValue({ ...anonymous, can_login: false });
    });
    renderWithDialog(<App />);
    const input = await screen.findByPlaceholderText("输入保险箱主密码...");
    expect(mockVaultApi.list).not.toHaveBeenCalled();
    await user.type(input, "sample-password");
    await user.click(screen.getByRole("button", { name: "登录内网预览" }));
    await screen.findByText("notes.md");
    expect(screen.queryByRole("button", { name: "立即锁定" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "退出登录" }));
    await screen.findByText("桌面客户端已锁定");
    expect(screen.queryByText("notes.md")).not.toBeInTheDocument();
    expect(mockVaultApi.lockVault).not.toHaveBeenCalled();
    expect(mockVaultApi.unlockDesktop).not.toHaveBeenCalled();
    expect(mockVaultApi.logoutLan).toHaveBeenCalledOnce();
  });

  it("scrubs unsaved 'New Text' draft and open modals immediately upon locking", async () => {
    const user = userEvent.setup();
    let unlocked = true;
    mockVaultApi.getDesktopStatus.mockImplementation(async () =>
      unlocked
        ? makeUnlockedStatus()
        : makeUnlockedStatus({ state: "locked", stats: null, idle_remaining_secs: null })
    );
    mockVaultApi.lockVault.mockImplementation(async () => {
      unlocked = false;
    });
    mockVaultApi.unlockDesktop.mockImplementation(async () => {
      unlocked = true;
      return makeUnlockedStatus();
    });

    renderWithDialog(<App />);
    await screen.findByText("notes.md");

    // Open New Text dialog & type sensitive draft
    await user.click(screen.getByRole("button", { name: /新建文本/ }));
    const nameInput = screen.getByPlaceholderText(/秘密日记/);
    const bodyInput = screen.getByPlaceholderText("在这里输入内容...");
    await user.type(nameInput, "top_secret.md");
    await user.type(bodyInput, "SENSITIVE DRAFT SHOULD BE SCRUBBED");

    // Close modal (draft remains in state until locked) & click Lock
    await user.click(screen.getByRole("button", { name: "取消" }));
    await user.click(screen.getByRole("button", { name: /立即锁定/ }));

    // LockScreen must now appear
    const pwdInput = await screen.findByPlaceholderText("输入保险箱主密码...");
    expect(screen.queryByText("notes.md")).not.toBeInTheDocument();

    // Unlock again & open New Text modal -> draft MUST be completely empty!
    await user.type(pwdInput, "StrongPass#2026");
    await user.click(screen.getByRole("button", { name: /解锁保险箱/ }));
    await screen.findByText("notes.md");

    await user.click(screen.getByRole("button", { name: /新建文本/ }));
    expect(screen.getByPlaceholderText(/秘密日记/)).toHaveValue("");
    expect(screen.getByPlaceholderText("在这里输入内容...")).toHaveValue("");
  });
});

// =========================================================================
// 6. MULTI-SELECT BATCH OPERATIONS & RECYCLE BIN LIST VIEW
// =========================================================================
describe("6. Multi-Select Batch Operations & Recycle Bin List View", () => {
  const secondActiveFile: FileEntry = {
    ...sampleActiveFile,
    id: "file-2",
    name: "report.md",
    size: 2048,
    updated_at: "2026-01-03T00:00:00Z",
  };

  describe("mouse marquee", () => {
    const originalMatchMedia = window.matchMedia;
    const hitTest = vi.fn<(x: number, y: number) => Element | null>();
    const originalHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    beforeEach(() => {
      hitTest.mockReset().mockReturnValue(null);
      Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hitTest });
      window.matchMedia = query => {
        const media = originalMatchMedia.call(window, query);
        if (query.includes("pointer: fine")) Object.defineProperty(media, "matches", { value: true });
        return media;
      };
    });

    afterEach(() => {
      window.matchMedia = originalMatchMedia;
      if (originalHitTest) Object.defineProperty(document, "elementFromPoint", originalHitTest);
      else Reflect.deleteProperty(document, "elementFromPoint");
    });

    async function renderGrid() {
      const target = { ...sampleFolder, id: "dest", name: "Archive", pinned: true };
      const child = { ...target, id: "child", name: "Nested", parent_id: sampleFolder.id };
      mockVaultApi.list.mockResolvedValue({
        ...makeListing(), files: [sampleActiveFile, secondActiveFile], all_folders: [sampleFolder, target, child],
      });
      const { container } = renderWithDialog(<App />);
      await screen.findByTitle("notes.md");
      const pane = container.querySelector<HTMLElement>("[data-file-workspace]")!;
      const items = Array.from(pane.querySelectorAll<HTMLElement>("[data-selection-key]"));
      expect(items).toHaveLength(3);
      Object.defineProperties(pane, {
        clientWidth: { value: 500 }, clientHeight: { value: 400 },
        setPointerCapture: { value: vi.fn() }, hasPointerCapture: { value: () => false },
      });
      pane.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
      items.forEach((item, i) => {
        item.getBoundingClientRect = () => new DOMRect(20 + i * 140, 90, 120, 90);
      });
      const pointer = (x: number, extras: PointerEventInit = {}) => ({
        pointerType: "mouse", pointerId: 1, isPrimary: true, button: 0, buttons: 1,
        clientX: x, clientY: 120, ...extras,
      });
      const selected = () => items.map(item =>
        !!item.querySelector('[role="checkbox"][aria-checked="true"]')
      );
      return { pane, items, pointer, selected };
    }

    it("mixes folders and files, reverses Ctrl hits against the starting selection and clears on a blank click", async () => {
      const { pane, items, pointer, selected } = await renderGrid();
      fireEvent.pointerDown(pane, pointer(5, { clientY: 65 }));
      fireEvent.pointerMove(pane, pointer(195));
      await waitFor(() => expect(pane.querySelectorAll('[data-marquee="add"]')).toHaveLength(2));
      expect(document.querySelector(".rv-marquee")).toHaveAttribute("data-count", "2");
      fireEvent.pointerUp(pane, pointer(195));
      expect(selected()).toEqual([true, true, false]);
      expect(document.querySelector(".rv-marquee")).not.toHaveAttribute("data-active");
      fireEvent.pointerDown(pane, pointer(445, { ctrlKey: true }));
      fireEvent.pointerMove(pane, pointer(105));
      await waitFor(() => expect(pane.querySelectorAll('[data-marquee="remove"]')).toHaveLength(2));
      fireEvent.pointerMove(pane, pointer(200));
      fireEvent.pointerUp(pane, pointer(200));
      expect(selected()).toEqual([true, false, true]);
      expect(pane.querySelector("[data-marquee]")).toBeNull();
      fireEvent.click(items[0], { shiftKey: true });
      expect(selected()).toEqual([true, true, true]);
      fireEvent.pointerDown(pane, pointer(6));
      fireEvent.pointerUp(pane, pointer(6));
      expect(pane.querySelector('[role="checkbox"]')).toBeNull();
      expect(screen.queryByLabelText("关闭预览")).toBeNull();
    });

    it("moves a mixed selection to the sidebar, rejecting cycles, no-ops and cancelled drops", async () => {
      const { pane, items, pointer, selected } = await renderGrid();
      const badge = document.querySelector(".rv-move-drag")!;
      const pinned = document.querySelector('[data-move-target="dest"]')!;
      const nested = document.querySelector('[data-move-target="child"]')!;
      const root = document.querySelector('[data-move-target=""]')!;
      mockVaultApi.batchMoveFiles.mockResolvedValue(2);
      fireEvent.pointerDown(pane, pointer(5));
      fireEvent.pointerMove(pane, pointer(195));
      fireEvent.pointerUp(pane, pointer(195));
      expect(selected()).toEqual([true, true, false]);
      for (const target of [items[0], nested, root, pinned]) {
        hitTest.mockReturnValue(target);
        fireEvent.pointerDown(items[1], pointer(175));
        fireEvent.pointerMove(pane, pointer(31));
        await waitFor(() => expect(target).toHaveAttribute("data-move-hover", target === pinned ? "allowed" : "blocked"));
        expect(badge).toHaveAttribute("data-count", "2");
        if (target === pinned) fireEvent.keyDown(window, { key: "Escape" });
        fireEvent.pointerUp(pane, pointer(31));
        expect(target).not.toHaveAttribute("data-move-hover");
        expect(badge).not.toHaveAttribute("data-active");
        expect(selected()).toEqual([true, true, false]);
      }
      expect(mockVaultApi.batchMoveFiles).not.toHaveBeenCalled();
      expect(mockVaultApi.moveFile).not.toHaveBeenCalled();
      fireEvent.pointerDown(items[0], pointer(31));
      fireEvent.pointerMove(pane, pointer(8));
      fireEvent.pointerUp(pane, pointer(8));
      expect(mockVaultApi.batchMoveFiles).toHaveBeenCalledExactlyOnceWith([sampleActiveFile.id], "dest", [sampleFolder.id]);
      await waitFor(() => expect(selected()).toEqual([false, false, false]));
      expect(screen.queryByLabelText("关闭预览")).toBeNull();
    });

    it("uses the release location for single-file moves and preserves selection on failure", async () => {
      const { pane, items, pointer, selected } = await renderGrid();
      fireEvent.click(items[1], { ctrlKey: true });
      mockVaultApi.moveFile.mockRejectedValueOnce(new Error("Move failed, retry"));
      hitTest.mockImplementation(x => x < 150 ? items[0] : null);
      fireEvent.pointerDown(items[2], pointer(350));
      fireEvent.pointerMove(pane, pointer(260));
      fireEvent.pointerUp(pane, pointer(240));
      expect(mockVaultApi.moveFile).not.toHaveBeenCalled();
      fireEvent.pointerDown(items[2], pointer(350));
      fireEvent.pointerMove(pane, pointer(260));
      fireEvent.pointerUp(pane, pointer(65));
      expect(mockVaultApi.moveFile).toHaveBeenCalledExactlyOnceWith(secondActiveFile.id, sampleFolder.id);
      await screen.findByText("Move failed, retry");
      expect(selected()).toEqual([false, true, false]);
      expect(mockVaultApi.batchMoveFiles).not.toHaveBeenCalled();
    });

    it("ignores touch, pen, right clicks and modified card drags, and discards interrupted drags", async () => {
      const { pane, items, pointer, selected } = await renderGrid();
      for (const extras of [{ pointerType: "touch" }, { pointerType: "pen" }, { button: 2 }]) {
        for (const source of [pane, items[0]]) {
          fireEvent.pointerDown(source, pointer(5, extras));
          fireEvent.pointerMove(pane, pointer(220, extras));
          fireEvent.pointerUp(pane, pointer(220, extras));
        }
      }
      fireEvent.pointerDown(items[0], pointer(31, { ctrlKey: true }));
      fireEvent.pointerMove(pane, pointer(220));
      fireEvent.pointerUp(pane, pointer(220));
      expect(pane.setPointerCapture).not.toHaveBeenCalled();
      for (const interrupt of ["pointercancel", "blur", "Escape"]) {
        fireEvent.pointerDown(pane, pointer(5));
        fireEvent.pointerMove(pane, pointer(340));
        await waitFor(() => expect(pane.querySelectorAll("[data-marquee]")).toHaveLength(3));
        if (interrupt === "Escape") fireEvent.keyDown(window, { key: "Escape" });
        else if (interrupt === "blur") fireEvent.blur(window);
        else fireEvent.pointerCancel(pane, pointer(340));
        fireEvent.pointerUp(pane, pointer(340));
        expect(pane.querySelector("[data-marquee]")).toBeNull();
        expect(document.querySelector(".rv-marquee")).not.toHaveAttribute("data-active");
        expect(selected()).toEqual([false, false, false]);
      }
    });
  });

  it("supports checkbox/Ctrl+Click/Ctrl+A multi-select, batch move, batch export, and guarded batch delete", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      folders: [sampleFolder],
      files: [sampleActiveFile, secondActiveFile],
      all_folders: [sampleFolder],
      stats: makeUnlockedStatus().stats!,
    });

    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    // Select both files via checkboxes
    expect(screen.queryByRole("checkbox", { name: "选择 notes.md" })).toBeNull();
    await enterSelection(user);
    await user.click(screen.getByRole("checkbox", { name: "选择 notes.md" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 report.md" }));

    const toolbar = await screen.findByRole("toolbar", { name: "批量操作栏" });
    expect(within(toolbar).getByText(/已选 2 个文件/)).toBeInTheDocument();

    // 1. Batch Export (Desktop) -> calls unified exportItemsToDir & shows Open Folder toast button
    await user.click(within(toolbar).getByRole("button", { name: /批量导出/ }));
    await waitFor(() => {
      expect(mockVaultApi.pickExportDirectory).toHaveBeenCalledTimes(1);
      expect(mockVaultApi.exportItemsToDir).toHaveBeenCalledWith(
        expect.arrayContaining(["file-1", "file-2"]),
        [],
        "C:\\Exported", expect.any(Function)
      );
    });
    const openDirBtn = await screen.findByRole("button", { name: "打开目录" });
    await user.click(openDirBtn);
    await waitFor(() => {
      expect(mockVaultApi.revealInExplorer).toHaveBeenCalledWith("C:\\Exported", false);
    });

    // 2. Batch Move to folder
    await user.click(within(toolbar).getByRole("button", { name: /移动到目录/ }));
    expect(await screen.findByText(/批量移动已选 2 项到/)).toBeInTheDocument();
    const moveDlg = screen.getByText(/批量移动已选 2 项到/).closest(".rounded-2xl") as HTMLElement;
    await user.click(within(moveDlg).getByRole("button", { name: /WorkDocs/ }));
    await user.click(within(moveDlg).getByRole("button", { name: "移动到这里" }));
    await waitFor(() => {
      expect(mockVaultApi.batchMoveFiles).toHaveBeenCalledWith(
        expect.arrayContaining(["file-1", "file-2"]),
        "folder-1"
      );
    });

    // 3. Ctrl+A selects ALL items (1 folder + 2 files), Escape clears selection
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    const toolbarAll = await screen.findByRole("toolbar", { name: "批量操作栏" });
    expect(within(toolbarAll).getByText(/已选 1 个目录、2 个文件/)).toBeInTheDocument();

    // Batch soft-delete MUST wait for confirmation!
    await user.click(within(toolbarAll).getByRole("button", { name: /批量移入回收站/ }));
    const delDlg = await screen.findByRole("dialog");
    expect(mockVaultApi.batchDeleteItems).not.toHaveBeenCalled();
    await user.click(within(delDlg).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockVaultApi.batchDeleteItems).not.toHaveBeenCalled();

    await user.click(within(toolbarAll).getByRole("button", { name: /批量移入回收站/ }));
    const delDlg2 = await screen.findByRole("dialog");
    await user.click(within(delDlg2).getByRole("button", { name: "移入回收站" }));
    await waitFor(() => {
      expect(mockVaultApi.batchDeleteItems).toHaveBeenCalledWith(
        expect.arrayContaining(["file-1", "file-2"]),
        ["folder-1"]
      );
    });
  });

  it("switches Recycle Bin to List View and guards multi-select Batch Purge & Batch Restore", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);

    await user.click(await screen.findByRole("button", { name: /回收站/ }));
    await screen.findByTitle("secret_diary.md");

    // Switch Recycle Bin to List View
    const viewToggle = screen.getByRole("button", { name: "切换列表视图" });
    await user.click(viewToggle);
    expect(viewToggle).toHaveAccessibleName("切换网格视图");

    // Table headers and rows must render in Recycle Bin List View!
    const table = await screen.findByRole("table");
    expect(within(table).getByText("删除时间")).toBeInTheDocument();
    expect(within(table).getByText("OldPhotos")).toBeInTheDocument();
    expect(within(table).getByText("secret_diary.md")).toBeInTheDocument();

    // Select All in Recycle Bin table header
    expect(within(table).queryByRole("checkbox")).toBeNull();
    await enterSelection(user);
    await user.click(within(table).getByRole("checkbox", { name: "全选回收站" }));
    const toolbar = await screen.findByRole("toolbar", { name: "批量操作栏" });
    expect(within(toolbar).getByText(/已选 1 个目录、1 个文件/)).toBeInTheDocument();

    // Batch Purge MUST NOT run before confirm; default focus on Cancel; Cancel keeps 0 calls!
    await user.click(within(toolbar).getByRole("button", { name: /批量彻底删除/ }));
    const dlg = await screen.findByRole("dialog");
    expect(mockVaultApi.batchPurgeItems).not.toHaveBeenCalled();
    const cancelBtn = within(dlg).getByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancelBtn);
    await user.click(cancelBtn);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockVaultApi.batchPurgeItems).not.toHaveBeenCalled();

    // Confirm Batch Purge -> calls batchPurgeItems once with both IDs!
    await user.click(within(toolbar).getByRole("button", { name: /批量彻底删除/ }));
    const dlg2 = await screen.findByRole("dialog");
    await user.click(within(dlg2).getByRole("button", { name: "彻底删除" }));
    await waitFor(() => {
      expect(mockVaultApi.batchPurgeItems).toHaveBeenCalledTimes(1);
      expect(mockVaultApi.batchPurgeItems).toHaveBeenCalledWith(
        ["trash-file-1"],
        ["trash-folder-1"]
      );
    });

    // Re-select and verify Batch Restore
    await enterSelection(user);
    await user.click(within(table).getByRole("checkbox", { name: "全选回收站" }));
    const toolbar2 = await screen.findByRole("toolbar", { name: "批量操作栏" });
    await user.click(within(toolbar2).getByRole("button", { name: /批量还原/ }));
    await waitFor(() => {
      expect(mockVaultApi.batchRestoreItems).toHaveBeenCalledTimes(1);
      expect(mockVaultApi.batchRestoreItems).toHaveBeenCalledWith(
        ["trash-file-1"],
        ["trash-folder-1"]
      );
    });
  });

  it("lets users click '多选' mode and directly click anywhere on cards/rows to select without tiny checkbox aiming", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      folders: [sampleFolder],
      files: [sampleActiveFile, secondActiveFile],
      all_folders: [sampleFolder],
      stats: makeUnlockedStatus().stats!,
    });

    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    // The pager stays accessible when the batch bar wraps on small screens.
    await user.click(screen.getByRole("button", { name: /^多选$/ }));
    const tb = await screen.findByRole("toolbar", { name: "批量操作栏" });
    expect(tb.parentElement?.className).toContain("shrink-0");
    expect(screen.getByRole("navigation", { name: "翻页" })).toBeInTheDocument();
    expect(within(tb).getByText(/多选模式/)).toBeInTheDocument();
    expect(within(tb).getByText(/点击任意卡片或整行即可勾选/)).toBeInTheDocument();

    // Plain-click anywhere on file cards (NOT checkbox, NO Ctrl) -> selects both without opening PreviewModal!
    await user.click(screen.getByTitle("notes.md"));
    await user.click(screen.getByTitle("report.md"));
    expect(within(tb).getByText(/已选 2 个文件/)).toBeInTheDocument();
    // Guide text hides once items are selected so floating capsule stays compact
    expect(within(tb).queryByText(/点击任意卡片或整行即可勾选/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("关闭预览")).not.toBeInTheDocument();

    // Pressing Escape exits selection mode cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("toolbar", { name: "批量操作栏" })).not.toBeInTheDocument()
    );
  });
});

// =========================================================================
// 7. FILE DETAILS INSPECTOR (CONTEXT MENU MODAL + PREVIEW DRAWER)
// =========================================================================
describe("7. File Details Inspector (Right-Click Modal & PreviewModal Drawer)", () => {
  it("keeps FileDetailsDrawer moving through stalled frames and reverses without resetting", () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
      frames.set(++id, callback);
      return id;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(key => { frames.delete(key); });
    const paint = (delay = 16) => act(() => {
      vi.advanceTimersByTime(delay);
      const queued = [...frames.values()];
      frames.clear();
      for (const callback of queued) callback(performance.now());
    });
    const drawer = (open: boolean) => <FileDetailsDrawer file={sampleActiveFile} open={open} onClose={vi.fn()} />;
    mockVaultApi.getFileDetails.mockReturnValueOnce(new Promise(() => {}));
    try {
      const { rerender } = render(drawer(false));
      rerender(drawer(true));
      const panel = screen.getByTestId("file-details-drawer");
      const progress = () => Number(panel.style.getPropertyValue("--rv-details-progress"));
      for (let i = 0; i < 5; i++) paint();
      const before = progress();
      paint(350); // A missed paint longer than the entire nominal animation.
      expect(progress()).toBeGreaterThan(before);
      expect(progress() - before).toBeLessThan(0.13);
      const midway = progress();
      rerender(drawer(false));
      paint(350);
      expect(panel).toBeInTheDocument();
      expect(progress()).toBeLessThan(midway);
      expect(progress()).toBeGreaterThan(0);
      rerender(drawer(true));
      for (let i = 0; i < 16; i++) paint();
      expect(progress()).toBe(1);
      expect(mockVaultApi.getFileDetails).toHaveBeenCalledTimes(1);
      rerender(drawer(false));
      for (let i = 0; i < 16; i++) paint();
      expect(panel).not.toBeInTheDocument();
      expect(frames.size).toBe(0);
    } finally {
      request.mockRestore();
      cancel.mockRestore();
      vi.useRealTimers();
    }
  });

  it("opens FileDetailsModal via right-click '查看详情 / 属性' showing video codec, image resolution/bit-depth & encryption", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);

    const card = (await screen.findByTitle("notes.md")).closest(".group") as HTMLElement;
    fireEvent.contextMenu(card);

    const detailsMenuBtn = await screen.findByRole("button", { name: /查看详情/ });
    await user.click(detailsMenuBtn);

    const modal = await screen.findByRole("dialog", { name: "文件详细信息" });
    expect(await within(modal).findByText("3840 × 2160 px")).toBeInTheDocument();
    expect(within(modal).getByText("32-bit (8 bit/通道)")).toBeInTheDocument();
    expect(within(modal).getByText("ILCE-7M4")).toBeInTheDocument();
    expect(within(modal).getAllByText("H.264 / AVC").length).toBeGreaterThan(0);
    expect(within(modal).getByText("High@L4.1")).toBeInTheDocument();
    expect(within(modal).getByText("AAC-LC")).toBeInTheDocument();
    expect(within(modal).getByText("XChaCha20-Poly1305 AEAD")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "文件详细信息" })).not.toBeInTheDocument()
    );
  });

  it("toggles FileDetailsDrawer inside PreviewModal via '详情' button and 'I' shortcut", async () => {
    const user = userEvent.setup();
    const imgFile: FileEntry = {
      ...sampleActiveFile,
      id: "img-info-1",
      name: "photo.png",
      kind: "image",
      mime_type: "image/png",
    };
    mockVaultApi.getStreamUrl.mockResolvedValue("http://127.0.0.1:12345/local/files/img-info-1/stream?ticket=t");

    renderWithDialog(
      <PreviewModal
        file={imgFile}
        siblings={[imgFile]}
        isDesktop={true}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    await screen.findByAltText("photo.png");
    expect(screen.queryByLabelText("文件详细信息侧栏")).not.toBeInTheDocument();

    // Click 详情 button -> drawer opens
    await user.click(screen.getByRole("button", { name: /详情/ }));
    const drawer = await screen.findByLabelText("文件详细信息侧栏");
    expect(await within(drawer).findByText("3840 × 2160 px")).toBeInTheDocument();
    expect(within(drawer).getByText("32-bit (8 bit/通道)")).toBeInTheDocument();

    // Press 'i' shortcut -> drawer toggles closed
    fireEvent.keyDown(window, { key: "i" });
    await waitFor(() =>
      expect(screen.queryByLabelText("文件详细信息侧栏")).not.toBeInTheDocument()
    );
  });
});

// =========================================================================
// 8. RECYCLE BIN TRASHED-FOLDER DRILL-DOWN & NESTED FILE DELETION
// =========================================================================
describe("8. Recycle Bin Trashed-Folder Drill-Down & Nested File Deletion", () => {
  const innerKeep: FileEntry = {
    id: "inner-keep-1",
    folder_id: sampleTrashedFolder.id,
    blob_id: "blob-ik1",
    thumb_blob_id: null,
    name: "inner_keep.txt",
    mime_type: "text/plain",
    kind: "text",
    size: 512,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    tags: [],
    deleted_at: "2026-01-05T10:00:00Z",
  };
  const innerDelete: FileEntry = {
    id: "inner-del-1",
    folder_id: sampleTrashedFolder.id,
    blob_id: "blob-id1",
    thumb_blob_id: null,
    name: "inner_delete.txt",
    mime_type: "text/plain",
    kind: "text",
    size: 256,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    tags: [],
    deleted_at: "2026-01-05T10:00:00Z",
  };

  it("clicks into a trashed folder, renders breadcrumbs, and permanently deletes ONLY one nested file safely", async () => {
    const user = userEvent.setup();
    let nestedFiles: FileEntry[] = [innerKeep, innerDelete];

    mockVaultApi.listTrash.mockImplementation(async (folderId?: string | null) => {
      if (folderId === sampleTrashedFolder.id) {
        return {
          breadcrumbs: [sampleTrashedFolder],
          folders: [],
          files: nestedFiles,
          total_trashed_files: nestedFiles.length + 1,
          total_trashed_bytes: 2048,
        };
      }
      return {
        ...makeTrashListing(),
        breadcrumbs: [],
      };
    });
    mockVaultApi.purgeFile.mockImplementation(async (id: string) => {
      nestedFiles = nestedFiles.filter((f) => f.id !== id);
    });

    renderWithDialog(<App />);
    await screen.findByText("notes.md");

    // Enter Recycle Bin
    await user.click(screen.getByRole("button", { name: /^回收站/ }));
    const trashedFolderTitle = await screen.findByTitle("OldPhotos");

    // Click trashed folder card -> drills into OldPhotos
    await user.click(trashedFolderTitle);

    await waitFor(() =>
      expect(mockVaultApi.listTrash).toHaveBeenCalledWith(sampleTrashedFolder.id)
    );
    expect(await screen.findByTitle("inner_keep.txt")).toBeInTheDocument();
    expect(screen.getByTitle("inner_delete.txt")).toBeInTheDocument();
    // Breadcrumb shows OldPhotos and header shows 返回上级 instead of 清空回收站
    expect(screen.getByRole("button", { name: "OldPhotos" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "返回上级" })).toBeInTheDocument();

    // Click '彻底删除' on ONLY inner_delete.txt -> opens confirm modal WITHOUT purging yet!
    const delCard = screen.getByTitle("inner_delete.txt").closest(".group") as HTMLElement;
    await user.click(within(delCard).getByRole("button", { name: /彻底删除/ }));

    const dialog = await screen.findByRole("dialog");
    expect(mockVaultApi.purgeFile).not.toHaveBeenCalled();
    expect(mockVaultApi.purgeFolder).not.toHaveBeenCalled();

    // Confirm purge -> purges ONLY inner-del-1, keeping inner_keep.txt & OldPhotos!
    await user.click(within(dialog).getByRole("button", { name: "彻底删除" }));
    await waitFor(() => expect(mockVaultApi.purgeFile).toHaveBeenCalledWith("inner-del-1"));
    expect(mockVaultApi.purgeFolder).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByTitle("inner_delete.txt")).not.toBeInTheDocument()
    );
    expect(screen.getByTitle("inner_keep.txt")).toBeInTheDocument();

    // Clicking '加密回收站' breadcrumb returns to trash root
    await user.click(screen.getByRole("button", { name: "加密回收站" }));
    await waitFor(() => expect(mockVaultApi.listTrash).toHaveBeenLastCalledWith(null));
  });

  it("handles empty trashed folder purge confirmation safely (cancel stays, confirm returns to parent)", async () => {
    const user = userEvent.setup();
    mockVaultApi.listTrash.mockImplementation(async (folderId?: string | null) => {
      if (folderId === sampleTrashedFolder.id) {
        return {
          breadcrumbs: [sampleTrashedFolder],
          folders: [],
          files: [],
          total_trashed_files: 1,
          total_trashed_bytes: 1024,
        };
      }
      return {
        ...makeTrashListing(),
        breadcrumbs: [],
      };
    });

    renderWithDialog(<App />);
    await screen.findByText("notes.md");

    await user.click(screen.getByRole("button", { name: /^回收站/ }));
    await user.click(await screen.findByTitle("OldPhotos"));

    const purgeEmptyBtn = await screen.findByRole("button", { name: "彻底删除此空目录" });
    await user.click(purgeEmptyBtn);
    const dlg1 = await screen.findByRole("dialog");
    await user.click(within(dlg1).getByRole("button", { name: "取消" }));

    // Canceled -> must NOT purge and must STAY on the empty folder screen
    expect(mockVaultApi.purgeFolder).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "彻底删除此空目录" })).toBeInTheDocument();

    // Click again and confirm -> purges folder and returns to trash root
    await user.click(screen.getByRole("button", { name: "彻底删除此空目录" }));
    const dlg2 = await screen.findByRole("dialog");
    await user.click(within(dlg2).getByRole("button", { name: "彻底删除" }));

    await waitFor(() =>
      expect(mockVaultApi.purgeFolder).toHaveBeenCalledWith(sampleTrashedFolder.id)
    );
    await waitFor(() => expect(mockVaultApi.listTrash).toHaveBeenLastCalledWith(null));
  });
});

// =========================================================================
// 9. SIDEBAR BOTTOM-LEFT 3-WAY SLIDING THEME CAPSULE
// =========================================================================
describe("9. Sidebar Bottom-Left 3-Way Sliding Theme Capsule", () => {
  it("keeps control colors synchronized through the last palette frame and a quick reversal", async () => {
    const root = document.documentElement;
    const { result } = renderHook(() => useAppTheme(true));
    let finish!: () => void;
    const getAnimations = () => [{
      transitionProperty: "--color-zinc-950",
      finished: new Promise<void>(resolve => { finish = resolve; }),
    }];
    Object.defineProperty(root, "getAnimations", { configurable: true, value: getAnimations });
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      await act(() => result.current.setThemeMode("dark"));
      expect(root.dataset.themeMotion).toBe("smooth");
      await act(async () => finish());
      expect(root.dataset.themeMotion).toBe("smooth");

      // Switch again before the previous frame can restore hover transitions.
      await act(() => result.current.setThemeMode("light"));
      vi.advanceTimersToNextFrame();
      expect(root.dataset.themeMotion).toBe("smooth");
      await act(async () => finish());
      vi.advanceTimersToNextFrame();
      expect(root).not.toHaveAttribute("data-theme-motion");
    } finally {
      vi.useRealTimers();
      Reflect.deleteProperty(root, "getAnimations");
    }
  });

  it("places the 3-stop sliding capsule at sidebar bottom-left and slides thumb across light/system/dark", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    const sidebar = document.querySelector("aside") as HTMLElement;
    expect(sidebar).toBeTruthy();

    // Theme capsule lives inside left sidebar footer, not top-left single cycle button
    const capsule = within(sidebar).getByRole("radiogroup", { name: "外观主题" });
    const slider = capsule.querySelector("[data-theme-slider]") as HTMLElement;
    expect(slider).toBeTruthy();

    const lightBtn = within(capsule).getByRole("radio", { name: "浅色模式" });
    const systemBtn = within(capsule).getByRole("radio", { name: "跟随系统" });
    const darkBtn = within(capsule).getByRole("radio", { name: "深色模式" });

    // Default: system (index 1 -> translateX(100%))
    expect(systemBtn).toHaveAttribute("aria-checked", "true");
    expect(slider.style.transform).toBe("translateX(100%)");

    // Click Light -> index 0 -> translateX(0%)
    await user.click(lightBtn);
    expect(lightBtn).toHaveAttribute("aria-checked", "true");
    expect(slider.style.transform).toBe("translateX(0%)");
    expect(mockVaultApi.setAppTheme).toHaveBeenCalledWith("light");
    expect(document.documentElement.dataset.theme).toBe("light");

    // Click Dark -> index 2 -> translateX(200%)
    await user.click(darkBtn);
    expect(darkBtn).toHaveAttribute("aria-checked", "true");
    expect(slider.style.transform).toBe("translateX(200%)");
    expect(mockVaultApi.setAppTheme).toHaveBeenCalledWith("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Click System -> index 1 -> translateX(100%)
    await user.click(systemBtn);
    expect(systemBtn).toHaveAttribute("aria-checked", "true");
    expect(slider.style.transform).toBe("translateX(100%)");
    expect(mockVaultApi.setAppTheme).toHaveBeenCalledWith("system");
  });
});

// =========================================================================
// 10. RESPONSIVE NARROW HEADER & COLLAPSIBLE SEARCH MAGNIFYING GLASS
// =========================================================================
describe("10. Responsive Narrow Header & Collapsible Search Magnifying Glass", () => {
  it("expands compact search overlay on magnifying glass click, filters live, and collapses cleanly on Escape/Clear", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    // Magnifying glass trigger exists for narrow containers
    const searchBtn = document.querySelector("[data-compact-search-btn]") as HTMLButtonElement;
    expect(searchBtn).toBeTruthy();
    expect(document.querySelector("[data-compact-search-overlay]")).toBeNull();

    // Clicking magnifying glass expands overlay search input
    await user.click(searchBtn);
    const overlay = document.querySelector("[data-compact-search-overlay]") as HTMLElement;
    expect(overlay).toBeTruthy();

    const compactInput = within(overlay).getByRole("textbox", { name: "搜索名称或标签输入框" });
    await user.type(compactInput, "notes");
    await waitFor(() =>
      expect(mockVaultApi.list).toHaveBeenCalledWith(null, null, "notes", { scope: "all", tags: [], tag_match: "any" })
    );

    // Pressing Escape collapses overlay while preserving active search query
    fireEvent.keyDown(compactInput, { key: "Escape" });
    await waitFor(() =>
      expect(document.querySelector("[data-compact-search-overlay]")).toBeNull()
    );
    expect(searchBtn.title).toContain("notes");

    // Reopen and click clear -> clears search text; click again -> collapses
    await user.click(searchBtn);
    const overlay2 = document.querySelector("[data-compact-search-overlay]") as HTMLElement;
    await user.click(within(overlay2).getByRole("button", { name: "清空搜索" }));
    await waitFor(() =>
      expect(mockVaultApi.list).toHaveBeenCalledWith(null, null, "")
    );
    await user.click(within(overlay2).getByRole("button", { name: "收起搜索" }));
    await waitFor(() =>
      expect(document.querySelector("[data-compact-search-overlay]")).toBeNull()
    );
  });

  it("animates only the arriving category, not old rows, late results or a search refresh", async () => {
    const user = userEvent.setup();
    let finishText!: (value: ListingResponse) => void;
    const pending = new Promise<ListingResponse>(resolve => { finishText = resolve; });
    mockVaultApi.list.mockImplementation((_folder, kind) => kind === "text" ? pending : Promise.resolve(makeListing()));
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    const pane = document.querySelector("[data-animated-grid]")!.parentElement!;
    const cancel = vi.fn();
    const animate = vi.fn(() => ({ cancel }));
    Object.defineProperty(pane, "animate", { value: animate });

    await user.click(screen.getByRole("button", { name: /^文本与笔记/ }));
    expect(mockVaultApi.list).toHaveBeenCalledWith(null, "text", "");
    expect(animate).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /^图片/ }));
    await waitFor(() => expect(animate).toHaveBeenCalledOnce());
    await act(async () => finishText(makeListing()));
    fireEvent.change(screen.getByPlaceholderText("搜索名称或标签"), { target: { value: "notes" } });
    await waitFor(() => expect(mockVaultApi.list).toHaveBeenCalledWith(
      null, "image", "notes", expect.objectContaining({ scope: "all" })
    ));
    expect(animate).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "切换列表视图" }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(animate).toHaveBeenCalledTimes(2);
  });

  it("switches both ways with one view button and keeps keyboard focus in the library and trash", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    for (const trash of [false, true]) {
      if (trash) {
        await user.click(screen.getByRole("button", { name: /^回收站/ }));
        await screen.findByTitle("OldPhotos");
      }
      const toggle = screen.getByRole("button", { name: /^(切换)?(网格|列表)视图$/ });
      expect(toggle).toHaveAccessibleName("切换列表视图");
      expect(toggle).toHaveAttribute("data-view-toggle", "grid");
      expect(toggle).toHaveAttribute("title", "切换为详细列表视图");
      await user.click(toggle);
      expect(await screen.findByRole("table")).toBeInTheDocument();
      expect(toggle).toHaveFocus();
      expect(toggle).toHaveAccessibleName("切换网格视图");
      expect(toggle).toHaveAttribute("data-view-toggle", "list");
      expect(toggle).toHaveAttribute("title", "切换为封面网格视图");

      await user.keyboard("{Enter}");
      expect(screen.queryByRole("table")).toBeNull();
      expect(document.querySelector("[data-animated-grid]")).toBeInTheDocument();
      expect(toggle).toHaveFocus();
      expect(toggle).toHaveAccessibleName("切换列表视图");
    }
  });

  it("renders fluid auto-fill AnimatedGrid with stable data-flip-key attributes in Main and Trash views", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    const mainGrid = document.querySelector("[data-animated-grid]") as HTMLElement;
    expect(mainGrid).toBeTruthy();
    expect(mainGrid.className).toContain("auto-fill");
    expect(mainGrid.querySelector('[data-flip-key="folder-folder-1"]')).toBeTruthy();
    expect(mainGrid.querySelector('[data-flip-key="file-file-1"]')).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /^回收站/ }));
    await screen.findByTitle("OldPhotos");

    const trashGrid = document.querySelector("[data-animated-grid]") as HTMLElement;
    expect(trashGrid).toBeTruthy();
    expect(trashGrid.className).toContain("auto-fill");
    expect(trashGrid.querySelector('[data-flip-key="tdir-trash-folder-1"]')).toBeTruthy();
    expect(trashGrid.querySelector('[data-flip-key="tfile-trash-file-1"]')).toBeTruthy();
  });
});

// =========================================================================
// 11. LOCKSCREEN APPEARANCE & STARTUP / LAN AUTO-START / TRAY CLOSE BEHAVIOR
// =========================================================================
describe("Login cooldown", () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([true, false])("uses backend feedback, blocks resubmission and resumes without replaying the password (desktop=%s)", async (desktop) => {
    vi.useFakeTimers();
    const login = desktop ? mockVaultApi.unlockDesktop : mockVaultApi.loginLan;
    const unlocked = vi.fn(async () => true);
    login.mockRejectedValueOnce({ login_limit: { attempts_left: 4, retry_after_ms: 0 } })
      .mockRejectedValueOnce({ login_limit: { attempts_left: 0, retry_after_ms: 9500 } })
      .mockResolvedValueOnce(undefined);
    renderWithDialog(<LockScreen isDesktop={desktop}
      desktopStatus={desktop ? makeUnlockedStatus({ state: "locked" }) : null}
      lanStatus={desktop ? null : { state: "locked", can_login: true, unlocked: false,
        authenticated: false, read_only: false, allow_lan_unlock: true, idle_remaining_secs: null }}
      themeMode="system" onThemeChange={vi.fn()} onUnlocked={unlocked} onStatusRefresh={vi.fn()} />);
    const input = screen.getByPlaceholderText("输入保险箱主密码...");
    const form = input.closest("form")!;
    const submit = async (value: string) => {
      fireEvent.change(input, { target: { value } });
      await act(async () => { fireEvent.submit(form); });
    };
    await submit("");
    expect(login).not.toHaveBeenCalled();
    await submit("first");
    expect(screen.getByRole("alert")).toHaveTextContent("主密码错误，还可尝试 4 次");
    expect(input).toHaveValue("");
    await submit("last");
    expect(screen.getByRole("button", { name: "00:10 后可重试" })).toBeDisabled();
    expect(input).toBeDisabled();
    fireEvent.submit(form);
    expect(login).toHaveBeenCalledTimes(2);
    act(() => { vi.advanceTimersByTime(9499); });
    expect(screen.getByRole("button", { name: "00:01 后可重试" })).toBeDisabled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(input).toBeEnabled();
    expect(login).toHaveBeenCalledTimes(2);
    expect(unlocked).not.toHaveBeenCalled();
    await submit("retry");
    expect(unlocked).toHaveBeenCalledOnce();
  });

  it("restores the server timer on refresh, keeps recovery usable and corrects elapsed background time", () => {
    vi.useFakeTimers();
    renderWithDialog(<LockScreen isDesktop desktopStatus={makeUnlockedStatus({
      state: "locked", login_limit: { attempts_left: 0, retry_after_ms: 300_000 },
    })} lanStatus={null} themeMode="system" onThemeChange={vi.fn()}
      onUnlocked={vi.fn()} onStatusRefresh={vi.fn()} />);
    expect(screen.getByRole("button", { name: "05:00 后可重试" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /忘记主密码/ }));
    expect(screen.getByRole("button", { name: "返回密码解锁" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "返回密码解锁" }));
    expect(screen.getByRole("button", { name: "05:00 后可重试" })).toBeDisabled();
    act(() => {
      vi.setSystemTime(Date.now() + 301_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByRole("button", { name: "解锁保险箱" })).toBeEnabled();
    expect(mockVaultApi.unlockDesktop).not.toHaveBeenCalled();
  });
});

describe("11. LockScreen appearance & Startup / LAN Auto-Start / Tray Close Settings", () => {
  it("switches the desktop theme before unlock and keeps the selection and password across a late preference read", async () => {
    const user = userEvent.setup();
    let loadSaved!: (mode: string) => void;
    mockVaultApi.getAppTheme.mockImplementationOnce(() => new Promise<string>(resolve => { loadSaved = resolve; }));
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus({ state: "locked" }));
    renderWithDialog(<App />);
    const input = await screen.findByPlaceholderText("输入保险箱主密码...");
    await user.type(input, "test password");
    const theme = screen.getByRole("button", { name: "当前为跟随系统，切换到浅色模式" });
    expect(screen.queryByRole("radiogroup", { name: "外观主题" })).not.toBeInTheDocument();
    expect(theme).toHaveTextContent(/^$/);
    expect(theme.querySelectorAll("svg")).toHaveLength(1);
    await user.click(theme);
    await act(async () => loadSaved("dark"));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(theme).toHaveAccessibleName("当前为浅色模式，切换到深色模式");
    expect(mockVaultApi.setAppTheme).toHaveBeenCalledWith("light");
    await user.keyboard("{Enter}");
    expect(theme).toHaveFocus();
    expect(theme).toHaveAccessibleName("当前为深色模式，切换到跟随系统");
    expect(mockVaultApi.setAppTheme).toHaveBeenLastCalledWith("dark");
    expect(input).toHaveValue("test password");
    expect(mockVaultApi.unlockDesktop).not.toHaveBeenCalled();

    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus());
    await user.click(screen.getByRole("button", { name: "解锁保险箱" }));
    await screen.findByTitle("notes.md");
    const sidebar = within(document.querySelector("aside")!);
    expect(sidebar.getByRole("radio", { name: "深色模式" })).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("keeps the current palette while Windows resolves system mode and ignores a superseded change", async () => {
    const user = userEvent.setup();
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus({ state: "locked" }));
    mockVaultApi.getAppTheme.mockResolvedValueOnce("dark");
    let finish!: () => void;
    mockVaultApi.setAppTheme.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    renderWithDialog(<App />);
    const theme = await screen.findByRole("button", { name: "当前为深色模式，切换到跟随系统" });
    const root = document.documentElement;
    expect(root).not.toHaveAttribute("data-theme-motion");
    await user.click(theme);
    expect(theme).toHaveAccessibleName("当前为跟随系统，切换到浅色模式");
    expect(root.dataset.theme).toBe("dark");
    await user.click(theme);
    // Without a CSS animation (jsdom or reduced motion), clear the temporary style immediately.
    expect(root).not.toHaveAttribute("data-theme-motion");
    expect(root.dataset.theme).toBe("light");
    await act(async () => finish());
    expect(root.dataset.theme).toBe("light");
    expect(mockVaultApi.setAppTheme).toHaveBeenLastCalledWith("light");
  });

  it("keeps the WebUI login theme in this browser and restores it before authentication", async () => {
    const user = userEvent.setup();
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue({
      unlocked: false, authenticated: false, can_login: true,
      allow_lan_unlock: true, read_only: true, idle_remaining_secs: null, state: "locked",
    });
    const saved = localStorage.getItem("rv_theme_mode");
    try {
      localStorage.setItem("rv_theme_mode", "dark");
      const first = renderWithDialog(<App />);
      const theme = await screen.findByRole("button", { name: "当前为深色模式，切换到跟随系统" });
      await user.click(theme);
      expect(localStorage.getItem("rv_theme_mode")).toBe("system");
      await user.click(theme);
      expect(localStorage.getItem("rv_theme_mode")).toBe("light");
      first.unmount();

      renderWithDialog(<App />);
      const restored = await screen.findByRole("button", { name: "当前为浅色模式，切换到深色模式" });
      await user.click(restored);
      expect(localStorage.getItem("rv_theme_mode")).toBe("dark");
      await user.click(restored);
      expect(localStorage.getItem("rv_theme_mode")).toBe("system");
      expect(mockVaultApi.setAppTheme).not.toHaveBeenCalled();
      expect(mockVaultApi.loginLan).not.toHaveBeenCalled();
    } finally {
      if (saved === null) localStorage.removeItem("rv_theme_mode");
      else localStorage.setItem("rv_theme_mode", saved);
    }
  });

  it("identifies portable storage at first run and offers opening an existing vault", async () => {
    const user = userEvent.setup();
    const fresh = makeUnlockedStatus({ state: "uninitialized", portable: true });
    mockVaultApi.getDesktopStatus.mockResolvedValue(fresh);
    renderWithDialog(<App />);
    expect(await screen.findByText("便携版")).toBeInTheDocument();
    expect(screen.getByText(/已有保险箱？/)).toBeInTheDocument();
    expect(document.querySelector('img[alt=""]')).toHaveAttribute("src", portableIcon);
    expect(screen.queryByText("P")).not.toBeInTheDocument();

    mockVaultApi.pickVaultDirectory.mockResolvedValueOnce("D:/Archive");
    const external = makeUnlockedStatus({
      state: "locked", portable: true, external_vault: true, vault_dir: "D:/Archive",
    });
    mockVaultApi.switchVaultDir.mockResolvedValueOnce(external);
    mockVaultApi.getDesktopStatus.mockResolvedValue(external);
    await user.click(screen.getByRole("button", { name: "切换" }));
    expect(await screen.findByText(/此保险箱在便携目录之外/)).toBeInTheDocument();
    expect(screen.queryByText(/已有保险箱？/)).not.toBeInTheDocument();
    expect(mockVaultApi.switchVaultDir).toHaveBeenCalledWith("D:/Archive");
    expect(mockVaultApi.initVault).not.toHaveBeenCalled();
  });

  function renderBehaviorSettings(portable = true) {
    return renderWithDialog(
      <TestSettings
        status={makeUnlockedStatus({ portable, external_vault: portable })}
        themeMode="system"
        onThemeChange={vi.fn()}
        onStatusUpdated={vi.fn()}
        onConfigUpdated={vi.fn()}
        onLanStatusChanged={vi.fn()}
      />
    );
  }

  it("uses the C1 icon and toggles portable startup independently of tray settings", async () => {
    const user = userEvent.setup();
    renderBehaviorSettings();
    expect(await screen.findByText("便携版")).toBeInTheDocument();
    expect(screen.getByText(/此保险箱在便携目录之外/)).toBeInTheDocument();
    expect(document.querySelector('img[alt=""]')).toHaveAttribute("src", portableIcon);
    expect(screen.queryByText("P")).not.toBeInTheDocument();
    const cb = screen.getByRole("checkbox", { name: "开机自动启动 RustVault" });
    await waitFor(() => expect(cb).toBeEnabled());
    expect(cb).not.toBeChecked();
    expect(cb).toHaveAccessibleDescription(/启动文件夹/);
    await user.click(cb);
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenLastCalledWith({ auto_start: "enable" });
    expect(cb).toBeChecked();
    await user.click(screen.getByRole("radio", { name: /最小化到系统托盘/ }));
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenLastCalledWith({ close_to_tray: true });
    expect(cb).toBeChecked();
    await user.click(cb);
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenLastCalledWith({ auto_start: "disable" });
    expect(cb).not.toBeChecked();
  });

  it("only replaces a moved portable startup shortcut after confirmation", async () => {
    const user = userEvent.setup();
    mockVaultApi.getAppBehaviorSettings.mockResolvedValueOnce({
      auto_start: false, startup_issue: "other_copy", auto_start_lan: false, close_to_tray: false,
    });
    renderBehaviorSettings();
    const cb = screen.getByRole("checkbox", { name: "开机自动启动 RustVault" });
    await screen.findByText(/指向另一处/);
    await user.click(cb);
    expect(await screen.findByText("更换自启动程序？")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(mockVaultApi.updateAppBehaviorSettings).not.toHaveBeenCalled();
    await user.click(cb);
    await user.click(await screen.findByRole("button", { name: "改用当前副本" }));
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenCalledWith({ auto_start: "replace" });
    expect(cb).toBeChecked();
  });

  it.each([
    ["legacy", /旧版注册表启动项/],
    ["conflict", /已有同名文件/],
    ["unavailable", /无法读取 Windows 启动文件夹/],
  ] as const)("protects a blocked startup setting (%s) without blocking tray changes", async (issue, message) => {
    mockVaultApi.getAppBehaviorSettings.mockResolvedValueOnce({
      auto_start: false, startup_issue: issue, auto_start_lan: false, close_to_tray: false,
    });
    renderBehaviorSettings(false);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "开机自动启动 RustVault" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /最小化到系统托盘/ })).toBeEnabled();
    expect(mockVaultApi.updateAppBehaviorSettings).not.toHaveBeenCalled();
  });

  it("keeps the previous startup state after a failed shortcut change", async () => {
    const user = userEvent.setup();
    mockVaultApi.updateAppBehaviorSettings.mockRejectedValueOnce(new Error("保存快捷方式失败"));
    renderBehaviorSettings();
    const cb = screen.getByRole("checkbox", { name: "开机自动启动 RustVault" });
    await waitFor(() => expect(cb).toBeEnabled());
    await user.click(cb);
    expect(await screen.findByText(/保存快捷方式失败/)).toBeInTheDocument();
    expect(cb).not.toBeChecked();
  });

  it("keeps auto_start_lan exclusively in LAN WebUI tab while persisting auto_start, close_to_tray, and auto_start_lan", async () => {
    const user = userEvent.setup();
    renderWithDialog(
      <TestSettings
        status={makeUnlockedStatus()}
        themeMode="system"
        onThemeChange={vi.fn()}
        onStatusUpdated={vi.fn()}
        onConfigUpdated={vi.fn()}
        onLanStatusChanged={vi.fn()}
      />
    );

    const autoStartCb = await screen.findByRole("checkbox", { name: "开机自动启动 RustVault" });
    // auto_start_lan must NOT be duplicated on the General tab
    expect(
      screen.queryByRole("checkbox", { name: "随软件启动自动开启内网 WebUI 服务" })
    ).not.toBeInTheDocument();
    const closeRadios = screen.getByRole("radiogroup", { name: "窗口关闭行为" });
    const fullExitRadio = within(closeRadios).getByRole("radio", { name: /完全退出程序/ });
    const trayRadio = within(closeRadios).getByRole("radio", { name: /最小化到系统托盘/ });

    expect(autoStartCb).not.toBeChecked();
    expect(fullExitRadio).toHaveAttribute("aria-checked", "true");
    expect(trayRadio).toHaveAttribute("aria-checked", "false");

    await user.click(autoStartCb);
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenLastCalledWith({ auto_start: "enable" });

    await user.click(trayRadio);
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenLastCalledWith({ close_to_tray: true });
    expect(trayRadio).toHaveAttribute("aria-checked", "true");
    expect(autoStartCb).toBeChecked();

    await user.click(fullExitRadio);
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenLastCalledWith({ close_to_tray: false });

    // Switch to LAN WebUI tab: auto_start_lan lives exclusively here
    await user.click(screen.getByRole("tab", { name: /内网 WebUI/ }));
    const lanAutoCb = await screen.findByRole("checkbox", {
      name: "随软件启动自动开启内网 WebUI 服务",
    });
    expect(lanAutoCb).not.toBeChecked();
    await user.click(lanAutoCb);
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenLastCalledWith({ auto_start_lan: true });
    expect(lanAutoCb).toBeChecked();

    await user.click(lanAutoCb);
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenLastCalledWith({ auto_start_lan: false });
    expect(lanAutoCb).not.toBeChecked();

    await user.keyboard("{Escape}");
    expect(screen.getByRole("tab", { name: /内网 WebUI/, selected: true })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens LAN settings from the WebUI status row and keeps general settings separate", async () => {
    const user = userEvent.setup();
    mockVaultApi.isDesktop.mockReturnValue(true);
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus());
    mockVaultApi.getLanStatus.mockResolvedValue({
      running: true,
      port: 8443,
      urls: ["https://192.168.1.8:8443"],
      cert_fingerprint_sha256: "AA:BB:CC",
      read_only: false,
      allow_lan_unlock: false,
      active_sessions: 1,
      sessions: [],
    });
    mockVaultApi.list.mockResolvedValue(makeListing());

    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    const sidebar = document.querySelector("aside")!;
    expect(within(sidebar).queryByRole("button", { name: "安全设置" })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole("button", { name: "内网 WebUI" })).not.toBeInTheDocument();

    const unifiedBtn = within(sidebar).getByRole("button", { name: /^设置$/ });
    expect(unifiedBtn.textContent).not.toContain("内网在线");

    const webuiCard = within(sidebar).getByTestId("sidebar-webui-status");
    expect(webuiCard).toHaveAccessibleName("WebUI 服务运行中 · 1 在线");
    expect(webuiCard.textContent).toContain("1 在线");

    await user.click(webuiCard);
    const lanTab = await screen.findByRole("tab", { name: /内网 WebUI/ });
    expect(lanTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /^常规$/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^安全与恢复$/ })).toBeInTheDocument();
    expect(unifiedBtn).toHaveAttribute("aria-current", "page");
    await user.click(unifiedBtn);
    expect(screen.getByRole("tab", { name: "常规", selected: true })).toBeInTheDocument();
    await user.click(webuiCard);
    expect(lanTab).toHaveAttribute("aria-selected", "true");
  });
});

// =========================================================================
// 12. MOBILE WEBUI OPTIMIZATION (DRAWER, QUICK SHEET, TOUCH MENU & SWIPE)
// =========================================================================
describe("12. Mobile WebUI Optimization (Drawer, Quick Sheet, Touch Menu & Swipe)", () => {
  it("opens mobile slide-over drawer, navigates to Recycle Bin and auto-closes, and opens mobile '+' sheet & card touch menu", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    // 1. Open mobile hamburger drawer -> click 回收站 -> drawer auto-closes
    const menuBtn = document.querySelector("[data-mobile-menu-btn]") as HTMLButtonElement;
    expect(menuBtn).toBeTruthy();
    await user.click(menuBtn);
    const drawer = await screen.findByRole("dialog", { name: "导航菜单" });
    await user.click(within(drawer).getByRole("button", { name: /^回收站/ }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "导航菜单" })).not.toBeInTheDocument()
    );
    expect(await screen.findByTitle("OldPhotos")).toBeInTheDocument();

    // Return to 全部文件 via mobile drawer
    await user.click(document.querySelector("[data-mobile-menu-btn]") as HTMLButtonElement);
    const drawer2 = await screen.findByRole("dialog", { name: "导航菜单" });
    await user.click(within(drawer2).getByRole("button", { name: /全部文件/ }));
    await screen.findByTitle("notes.md");

    // 2. Mobile '+' quick action sheet -> opens Create Folder dialog
    const createBtn = document.querySelector("[data-mobile-create-btn]") as HTMLButtonElement;
    expect(createBtn).toBeTruthy();
    await user.click(createBtn);
    const sheet = await screen.findByRole("dialog", { name: "快捷新建与上传" });
    await user.click(within(sheet).getByRole("button", { name: /新建加密目录/ }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "快捷新建与上传" })).not.toBeInTheDocument()
    );
    expect(await screen.findByPlaceholderText("输入目录名称...")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消" }));

    // 3. Card touch '⋯' button opens context menu without hover/right-click
    await user.click(screen.getByRole("button", { name: "更多操作 notes.md" }));
    expect(await screen.findByRole("button", { name: /查看详情/ })).toBeInTheDocument();
  });

  it("flips sibling images on horizontal touch swipe in PreviewModal", async () => {
    const onSelectFile = vi.fn();
    const img1: FileEntry = {
      ...sampleActiveFile,
      id: "m-img-1",
      name: "pic1.png",
      kind: "image",
      mime_type: "image/png",
    };
    const img2: FileEntry = {
      ...sampleActiveFile,
      id: "m-img-2",
      name: "pic2.png",
      kind: "image",
      mime_type: "image/png",
    };
    mockVaultApi.getStreamUrl.mockResolvedValue("/api/files/m-img-1/stream");

    renderWithDialog(
      <PreviewModal
        file={img1}
        siblings={[img1, img2]}
        isDesktop={false}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={onSelectFile}
        onFileUpdated={vi.fn()}
      />
    );

    const imgEl = await screen.findByAltText("pic1.png");
    const stage = imgEl.parentElement as HTMLElement;

    // Swipe left (dx = -90) -> next image (img2)
    fireEvent.touchStart(stage, { touches: [{ clientX: 280, clientY: 300 }] });
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 190, clientY: 305 }] });

    await waitFor(() => expect(onSelectFile).toHaveBeenCalledWith(img2));
  });

  it("offers in-player episode controls alongside the desktop header and skips non-videos", async () => {
    const first: FileEntry = { ...sampleActiveFile, id: "a", name: "a.mp4", kind: "video", mime_type: "video/mp4" };
    const last = { ...first, id: "b", name: "b.mp4" };
    const siblings = [first, sampleActiveFile, last];
    const onSelectFile = vi.fn();
    mockVaultApi.getStreamUrl.mockImplementation(async (id: string) => `/api/files/${id}/stream`);
    const preview = (file: FileEntry, entries = siblings) => (
      <DialogProvider>
        <PreviewModal file={file} siblings={entries} isDesktop readOnly={false}
          onClose={vi.fn()} onSelectFile={onSelectFile} onFileUpdated={vi.fn()} />
      </DialogProvider>
    );
    const { rerender } = render(preview(first));
    const next = await screen.findByRole("button", { name: "下一集" });
    const player = next.closest(".art-video-player")!;
    expect(player).toBeInTheDocument();
    expect(screen.getByTitle("下一个")).toBeEnabled();
    const previous = screen.getByRole("button", { name: "上一集" });
    expect(previous).toBeDisabled();
    fireEvent.click(next);
    expect(onSelectFile).toHaveBeenCalledExactlyOnceWith(last);

    rerender(preview(last));
    await waitFor(() => expect(player.querySelector("video")?.src).toContain("/api/files/b/stream"));
    expect(next).toBeDisabled();
    expect(previous).toBeEnabled();
    fireEvent.click(player.querySelector(".art-control-fullscreenWeb")!);
    expect(player).toHaveClass("art-fullscreen-web");
    expect(screen.queryByTitle("上一个")).toBeNull();
    fireEvent.click(previous);
    expect(onSelectFile).toHaveBeenLastCalledWith(first);
    expect(onSelectFile).toHaveBeenCalledTimes(2);

    rerender(preview(first, [first, sampleActiveFile]));
    await waitFor(() => expect(player.querySelector("video")?.src).toContain("/api/files/a/stream"));
    expect(player).toHaveClass("art-fullscreen-web");
    expect(player.querySelector(".rv-episode-controls")).toBeNull();
  });

  it("plays sequentially once per end, keeps fullscreen, skips other kinds and stops at the last video", async () => {
    const first: FileEntry = { ...sampleActiveFile, id: "a", name: "first.mp4", kind: "video", mime_type: "video/mp4" };
    const last = { ...first, id: "b", name: "last.mp4" };
    const onSelectFile = vi.fn();
    mockVaultApi.getStreamUrl.mockImplementation(async (id: string) => `/api/files/${id}/stream`);
    const preview = (file: FileEntry) => (
      <DialogProvider>
        <PreviewModal file={file} siblings={[first, sampleActiveFile, last]} isDesktop readOnly={false}
          onClose={vi.fn()} onSelectFile={onSelectFile} onFileUpdated={vi.fn()} />
      </DialogProvider>
    );
    const { rerender } = render(preview(first));
    const player = (await screen.findByRole("button", { name: "下一集" })).closest(".art-video-player")!;
    const video = player.querySelector("video")!;
    const mode = player.querySelector(".art-control-rvLoop")!;
    fireEvent.ended(video);
    expect(onSelectFile).not.toHaveBeenCalled();
    fireEvent.click(mode);
    expect(video.loop).toBe(true);
    fireEvent.ended(video);
    expect(onSelectFile).not.toHaveBeenCalled();
    fireEvent.click(mode);
    fireEvent.click(player.querySelector(".art-control-fullscreenWeb")!);
    fireEvent.ended(video);
    fireEvent.ended(video);
    expect(onSelectFile).toHaveBeenCalledExactlyOnceWith(last);
    rerender(preview(last));
    await waitFor(() => expect(video.src).toContain("/api/files/b/stream"));
    expect(mode).toHaveAttribute("data-play-mode", "sequential");
    expect(player).toHaveClass("art-fullscreen-web");
    fireEvent.play(video);
    fireEvent.ended(video);
    expect(onSelectFile).toHaveBeenCalledTimes(1);
    expect(video.loop).toBe(false);
    fireEvent.keyDown(mode, { key: "Enter" });
    expect(mode).toHaveAttribute("data-play-mode", "stop");
  });

  it("uses a late video neighbour only while still waiting at the end of this episode", async () => {
    const first: FileEntry = { ...sampleActiveFile, id: "late-a", name: "a.mp4", kind: "video", mime_type: "video/mp4" };
    const last = { ...first, id: "late-b", name: "b.mp4" };
    const onSelectFile = vi.fn();
    mockVaultApi.getStreamUrl.mockResolvedValue("/api/files/late-a/stream");
    const preview = (entries: FileEntry[], loading = false) => (
      <DialogProvider>
        <PreviewModal file={first} siblings={entries} nextPagePending={loading} videoPlayMode="sequential" isDesktop={false} readOnly
          onClose={vi.fn()} onSelectFile={onSelectFile} onFileUpdated={vi.fn()} />
      </DialogProvider>
    );
    const { rerender } = render(preview([first]));
    const mode = await screen.findByRole("button", { name: /顺序播放.*播完暂停/ });
    const video = mode.closest(".art-video-player")!.querySelector("video")!;
    // A later library update must not restart a playlist that already ended.
    fireEvent.ended(video);
    rerender(preview([first, last]));
    expect(onSelectFile).not.toHaveBeenCalled();
    rerender(preview([first], true));
    fireEvent.play(video);
    fireEvent.ended(video);
    fireEvent.seeking(video);
    rerender(preview([first, last]));
    expect(onSelectFile).not.toHaveBeenCalled();
    rerender(preview([first], true));
    fireEvent.ended(video);
    rerender(preview([first, last]));
    rerender(preview([first, last]));
    expect(onSelectFile).toHaveBeenCalledExactlyOnceWith(last);
  });

  it("auto-rotates landscape videos in mobile Web Fullscreen without a manual rotate control", async () => {
    const onClose = vi.fn();
    const vid: FileEntry = {
      ...sampleActiveFile,
      id: "m-vid-1",
      name: "movie.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };
    mockVaultApi.getStreamUrl.mockResolvedValue("/api/files/m-vid-1/stream");

    // Simulate portrait phone viewport (390x844)
    const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android Mobile");
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });

    try {
      renderWithDialog(
        <PreviewModal
          file={vid}
          siblings={[vid]}
          isDesktop={false}
          readOnly={false}
          onClose={onClose}
          onSelectFile={vi.fn()}
          onFileUpdated={vi.fn()}
        />
      );

      await waitFor(() => expect(document.querySelector(".art-video-player video")).toBeTruthy());
      const playerEl = document.querySelector(".art-video-player") as HTMLElement;
      const videoBefore = playerEl.querySelector("video") as HTMLVideoElement;

      // Both native fullscreen ("全屏", never "真·手机全屏"), Web Fullscreen, and single-video loop controls MUST be inside Artplayer;
      // redundant top-bar fullscreen buttons MUST be removed
      const nativeFsCtrl = playerEl.querySelector(".art-control-fullscreen") as HTMLElement;
      const webFsCtrl = playerEl.querySelector(".art-control-fullscreenWeb") as HTMLElement;
      const loopCtrl = playerEl.querySelector(".art-control-rvLoop") as HTMLElement;
      expect(nativeFsCtrl).toBeTruthy();
      expect(nativeFsCtrl.getAttribute("aria-label")).toBe("全屏");
      expect(nativeFsCtrl.getAttribute("aria-label")).not.toContain("手机");
      expect(webFsCtrl).toBeTruthy();
      expect(loopCtrl).toBeTruthy();
      expect(screen.queryByRole("button", { name: "全屏播放" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "网页满屏" })).not.toBeInTheDocument();

      // The three modes share one control. Only repeat-one enables native looping.
      expect(videoBefore.loop).toBe(false);
      expect(loopCtrl).toHaveAttribute("data-play-mode", "stop");
      expect(loopCtrl).toHaveAccessibleName(/播完暂停.*单集循环/);
      fireEvent.click(loopCtrl);
      expect(videoBefore.loop).toBe(true);
      expect(loopCtrl).toHaveAttribute("data-play-mode", "repeat-one");
      fireEvent.click(loopCtrl);
      expect(videoBefore.loop).toBe(false);
      expect(loopCtrl).toHaveAttribute("data-play-mode", "sequential");
      expect(loopCtrl).toHaveAccessibleName(/顺序播放.*播完暂停/);
      fireEvent.click(loopCtrl);
      expect(loopCtrl).toHaveAttribute("data-play-mode", "stop");
      expect(videoBefore.loop).toBe(false);

      // Clicking native fullscreen works synchronously even before `loadedmetadata` with `{ navigationUI: "hide" }`,
      // and falls back to <video>.webkitEnterFullscreen() if container requestFullscreen rejects
      const playerReqFs = vi.fn().mockRejectedValueOnce(new Error("blocked")).mockResolvedValueOnce(undefined);
      const videoWebkitFs = vi.fn();
      (playerEl as unknown as { requestFullscreen: typeof playerReqFs }).requestFullscreen = playerReqFs;
      (videoBefore as unknown as { webkitEnterFullscreen: typeof videoWebkitFs }).webkitEnterFullscreen = videoWebkitFs;

      fireEvent.click(nativeFsCtrl);
      await waitFor(() => expect(playerReqFs).toHaveBeenCalledWith({ navigationUI: "hide" }));
      await waitFor(() => expect(videoWebkitFs).toHaveBeenCalledTimes(1));

      // Second click succeeds via container requestFullscreen directly
      fireEvent.click(nativeFsCtrl);
      await waitFor(() => expect(playerReqFs).toHaveBeenCalledTimes(2));

      // Enter Artplayer Web Fullscreen via player's own control -> hides modal header, adds .art-fullscreen-web, keeps same <video>
      fireEvent.click(webFsCtrl);
      expect(screen.queryByLabelText("关闭预览")).not.toBeInTheDocument();
      expect(playerEl.classList.contains("art-fullscreen-web")).toBe(true);
      expect(playerEl.querySelector("video")).toBe(videoBefore);

      // A horizontal video may finish loading after the user enters web fullscreen.
      expect(playerEl.querySelector(".art-control-rvRotate")).toBeNull();
      expect(loopCtrl.nextElementSibling).toHaveClass("art-control-setting");
      expect(playerEl).not.toHaveClass("art-auto-orientation");
      Object.defineProperties(videoBefore, {
        videoWidth: { configurable: true, value: 1920 },
        videoHeight: { configurable: true, value: 1080 },
      });
      fireEvent.loadedMetadata(videoBefore);
      expect(playerEl).toHaveClass("art-auto-orientation");
      expect(playerEl.style.transform).toContain("rotate(90deg)");
      expect(loopCtrl.nextElementSibling).toHaveClass("art-control-setting");

      // Simulate unlocked phone physically rotating to landscape (844x390) -> MUST auto-clear CSS 90deg rotation!
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 844 });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 390 });
      fireEvent(window, new Event("resize"));
      expect(playerEl.classList.contains("art-auto-orientation")).toBe(false);
      expect(playerEl.style.transform).toBe("");
      expect(playerEl).toHaveClass("art-fullscreen-web");

      // Returning to portrait restores automatic rotation without remounting the player.
      window.innerWidth = 390;
      window.innerHeight = 844;
      fireEvent(window, new Event("resize"));
      expect(playerEl).toHaveClass("art-auto-orientation");
      expect(playerEl.querySelector("video")).toBe(videoBefore);

      // First Escape exits Web Fullscreen without closing PreviewModal
      fireEvent.keyDown(window, { key: "Escape" });
      await screen.findByLabelText("关闭预览");
      expect(playerEl.classList.contains("art-fullscreen-web")).toBe(false);
      expect(playerEl).not.toHaveClass("art-auto-orientation");
      expect(onClose).not.toHaveBeenCalled();

      // Second Escape closes PreviewModal
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      ua.mockRestore();
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: origW });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: origH });
    }
  });

  it("shows explicit diagnostic error on LockScreen if LAN login succeeds yet status remains unauthenticated", async () => {
    const user = userEvent.setup();
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue({
      unlocked: true,
      authenticated: false,
      cookie_authenticated: false,
      allow_lan_unlock: false,
      read_only: false,
      idle_remaining_secs: null,
      state: "unlocked",
    });
    mockVaultApi.loginLan.mockResolvedValue(undefined);

    renderWithDialog(<App />);

    const pwdInput = await screen.findByPlaceholderText("输入保险箱主密码...");
    await user.type(pwdInput, "TestPass123!");
    await user.click(screen.getByRole("button", { name: "登录内网预览" }));

    expect(await screen.findByText(DICTIONARIES["zh-CN"]["lock.errVerifyWeb"])).toBeInTheDocument();
    expect(mockVaultApi.loginLan).toHaveBeenCalledTimes(1);
  });

  it("waits for display dimensions even when the quality probe reports landscape storage first", async () => {
    const file: FileEntry = {
      ...sampleActiveFile,
      id: "rotated",
      name: "rotated.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };
    mockVaultApi.getStreamUrl.mockResolvedValueOnce("/rotated.mp4");
    mockVaultApi.getVideoQualities.mockResolvedValueOnce({
      width: 1920,
      height: 1080,
      options: [{ id: "original", label: "原画", is_original: true, width: 1920, height: 1080 }],
    });
    renderWithDialog(
      <PreviewModal
        file={file}
        siblings={[file]}
        isDesktop
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    await waitFor(() => expect(document.querySelector(".art-video-player video")).toBeTruthy());
    const frame = screen.getByTestId("video-adaptive-frame");
    expect(frame).toHaveAttribute("data-video-orientation", "pending");
    expect(frame.style.aspectRatio).toBe("");
    expect(screen.queryByText(/1920×1080/)).toBeNull();

    const video = frame.querySelector("video")!;
    Object.defineProperties(video, {
      videoWidth: { configurable: true, value: 1080 },
      videoHeight: { configurable: true, value: 1920 },
    });
    fireEvent.loadedMetadata(video);
    expect(frame).toHaveAttribute("data-video-orientation", "portrait");
    expect(parseFloat(frame.style.aspectRatio)).toBeCloseTo(9 / 16);
    expect(frame.style.width).not.toContain("520px");
    expect(frame.className).not.toContain("transition");
  });

  it("leaves the pending state for audio-only metadata and accepts late video resize events", async () => {
    const file: FileEntry = {
      ...sampleActiveFile,
      id: "late",
      name: "late.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };
    mockVaultApi.getStreamUrl.mockResolvedValueOnce("/late.mp4");
    mockVaultApi.getVideoQualities.mockRejectedValueOnce(new Error("unavailable"));
    renderWithDialog(
      <PreviewModal
        file={file}
        siblings={[file]}
        isDesktop={false}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    await waitFor(() => expect(document.querySelector(".art-video-player video")).toBeTruthy());
    const frame = screen.getByTestId("video-adaptive-frame");
    const video = frame.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    expect(frame).not.toHaveAttribute("data-video-orientation", "pending");
    Object.defineProperties(video, {
      videoWidth: { configurable: true, value: 480 },
      videoHeight: { configurable: true, value: 1920 },
    });
    fireEvent(video, new Event("resize"));
    expect(frame).toHaveAttribute("data-video-orientation", "portrait");
    expect(parseFloat(frame.style.aspectRatio)).toBe(0.25);
    expect(frame.querySelector("video")).toBe(video);
  });

  it("automatically adapts video container aspect ratio for portrait (9:16) and landscape (16:9) videos", async () => {
    const portraitVid: FileEntry = {
      ...sampleActiveFile,
      id: "vid-portrait",
      name: "vertical_vlog.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };
    const landscapeVid: FileEntry = {
      ...sampleActiveFile,
      id: "vid-landscape",
      name: "cinema.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };
    mockVaultApi.getStreamUrl.mockImplementation(async (id: string) => `/api/files/${id}/stream`);

    const { rerender } = renderWithDialog(
      <PreviewModal
        file={portraitVid}
        siblings={[portraitVid, landscapeVid]}
        isDesktop={false}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    await waitFor(() => expect(document.querySelector(".art-video-player video")).toBeTruthy());
    const frame = screen.getByTestId("video-adaptive-frame");
    expect(frame.getAttribute("data-video-orientation")).toBe("pending");

    // Simulate 1080x1920 portrait video loadedmetadata -> container switches to 9:16 portrait ratio!
    const video1 = document.querySelector(".art-video-player video") as HTMLVideoElement;
    Object.defineProperty(video1, "videoWidth", { configurable: true, value: 1080 });
    Object.defineProperty(video1, "videoHeight", { configurable: true, value: 1920 });
    fireEvent(video1, new Event("loadedmetadata"));

    await waitFor(() => expect(frame.getAttribute("data-video-orientation")).toBe("portrait"));
    expect(parseFloat(frame.style.aspectRatio)).toBeCloseTo(9 / 16, 3);
    expect(screen.getByText(/1080×1920/)).toBeInTheDocument();

    // Enable global single-video loop on video 1 -> MUST persist when switching to video 2!
    const loopCtrl1 = document.querySelector(".art-control-rvLoop") as HTMLElement;
    fireEvent.click(loopCtrl1);
    expect(video1.loop).toBe(true);
    expect(loopCtrl1).toHaveAttribute("data-play-mode", "repeat-one");

    // Switch to 1920x1080 landscape video -> resets & adapts to 16:9, AND keeps loop ON!
    rerender(
      <DialogProvider>
        <PreviewModal
          file={landscapeVid}
          siblings={[portraitVid, landscapeVid]}
          isDesktop={false}
          readOnly={false}
          onClose={vi.fn()}
          onSelectFile={vi.fn()}
          onFileUpdated={vi.fn()}
        />
      </DialogProvider>
    );

    await waitFor(() => {
      const v = document.querySelector(".art-video-player video") as HTMLVideoElement | null;
      expect(v?.getAttribute("src")).toContain("vid-landscape");
    });
    const video2 = document.querySelector(".art-video-player video") as HTMLVideoElement;
    const loopCtrl2 = document.querySelector(".art-control-rvLoop") as HTMLElement;
    expect(video2.loop).toBe(true);
    expect(loopCtrl2).toHaveAttribute("data-play-mode", "repeat-one");
    Object.defineProperty(video2, "videoWidth", { configurable: true, value: 1920 });
    Object.defineProperty(video2, "videoHeight", { configurable: true, value: 1080 });
    fireEvent(video2, new Event("loadedmetadata"));

    await waitFor(() =>
      expect(screen.getByTestId("video-adaptive-frame").getAttribute("data-video-orientation")).toBe(
        "landscape"
      )
    );
    expect(parseFloat(screen.getByTestId("video-adaptive-frame").style.aspectRatio)).toBeCloseTo(
      16 / 9,
      3
    );
    const stage = screen.getByTestId("preview-stage");
    expect(screen.getByTestId("video-adaptive-frame").parentElement).toBe(stage);
    expect(stage).not.toContainElement(screen.getByText(/1920×1080/));
  });

  it("renders resolution options (original & strictly lower) inside Artplayer settings and switches to HLS transcode URL", async () => {
    const vid4k: FileEntry = {
      ...sampleActiveFile,
      id: "vid-4k",
      name: "movie_4k.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };
    mockVaultApi.getStreamUrl.mockResolvedValue("/api/files/vid-4k/stream");
    mockVaultApi.getVideoQualities.mockResolvedValue({
      width: 1920,
      height: 1080,
      duration_secs: 120,
      encoder: "h264_nvenc",
      options: [
        { id: "original", label: "原画 (1080P)", width: 1920, height: 1080, bitrate_kbps: null, is_original: true },
        { id: "720p", label: "720P", width: 1280, height: 720, bitrate_kbps: 2328, is_original: false },
        { id: "480p", label: "480P", width: 854, height: 480, bitrate_kbps: 1096, is_original: false },
        { id: "360p", label: "360P", width: 640, height: 360, bitrate_kbps: 614, is_original: false },
      ],
    });
    mockVaultApi.getHlsPlaylistUrl.mockResolvedValue("/api/files/vid-4k/hls/720p/index.m3u8");

    renderWithDialog(
      <PreviewModal
        file={vid4k}
        siblings={[vid4k]}
        isDesktop={false}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    await waitFor(() => expect(document.querySelector(".art-video-player")).toBeTruthy());

    // Open Artplayer Settings gear panel and navigate into 画质
    const settingBtn = document.querySelector(".art-control-setting") as HTMLElement;
    fireEvent.click(settingBtn);

    const qualityMenuItem = await waitFor(() => {
      const items = [...document.querySelectorAll(".art-setting-item")];
      const match = items.find((el) => el.textContent?.includes("画质"));
      expect(match).toBeTruthy();
      return match as HTMLElement;
    });
    fireEvent.click(qualityMenuItem);

    // Should list 原画 (1080P) + 720P + 480P + 360P, and NEVER 4K / 2160P
    const q720Item = await waitFor(() => {
      const items = [...document.querySelectorAll(".art-setting-item")];
      const match = items.find((el) => el.textContent?.includes("720P"));
      expect(match).toBeTruthy();
      return match as HTMLElement;
    });
    expect(document.querySelector(".art-settings")?.textContent).not.toContain("2160P");

    fireEvent.click(q720Item);
    await waitFor(() =>
      expect(mockVaultApi.getHlsPlaylistUrl).toHaveBeenCalledWith("vid-4k", "720p")
    );
    expect(await screen.findByText(/720P 实时转码 \(h264_nvenc\)/)).toBeInTheDocument();
  });
});

const defaultLanOff: LanServerStatus = {
  running: false,
  port: 8443,
  urls: [],
  cert_fingerprint_sha256: null,
  read_only: false,
  allow_lan_unlock: false,
  active_sessions: 0,
};

// ============================================================================
// 13. Per-Area Context Menus, Header Actions & Empty States
// ============================================================================
describe("13. Per-Area Context Menus, Header Actions & Empty States", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVaultApi.isDesktop.mockReturnValue(true);
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus());
    mockVaultApi.getLanStatus.mockResolvedValue(defaultLanOff);
    mockVaultApi.onImportProgress.mockResolvedValue(() => {});
    mockVaultApi.onDesktopDragDrop.mockResolvedValue(() => {});
    mockVaultApi.getAppTheme.mockResolvedValue("system");
    mockVaultApi.getThumbUrl.mockRejectedValue(new Error("no thumb"));
    mockVaultApi.getStreamUrl.mockResolvedValue("/api/files/stream");
  });

  it("restricts import & new-folder actions to All Files, keeps only New Text in Text category, and supports Locate Folder in category views", async () => {
    const user = userEvent.setup();
    const videosFolder: FolderEntry = {
      id: "dir-movies",
      parent_id: null,
      name: "电影合集",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      deleted_at: null,
    };
    const movieFile: FileEntry = {
      ...sampleActiveFile,
      id: "file-vid-1",
      folder_id: "dir-movies",
      name: "clip.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };

    mockVaultApi.list.mockImplementation(async (folderId, kind) => {
      if (kind === "video") {
        return {
          ...makeListing(),
          folders: [],
          files: [movieFile],
          all_folders: [videosFolder],
        };
      }
      if (kind === "text") {
        return {
          ...makeListing(),
          folders: [],
          files: [],
          all_folders: [videosFolder],
        };
      }
      if (folderId === "dir-movies") {
        return {
          ...makeListing(),
          folders: [],
          files: [movieFile],
          all_folders: [videosFolder],
        };
      }
      return {
        ...makeListing(),
        folders: [videosFolder],
        files: [sampleActiveFile],
        all_folders: [videosFolder],
      };
    });

    renderWithDialog(<App />);
    await screen.findByTitle("电影合集");

    // 1. In "全部文件": Header has 新建目录, 新建文本, 加密导入; blank-area context menu has import & folder items
    expect(screen.getByRole("button", { name: "新建目录" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "新建文本" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "加密导入" })).toBeInTheDocument();

    const mainEl = document.querySelector("main")!;
    const workspaceEl = mainEl.querySelector(".overflow-y-auto") as HTMLElement;
    fireEvent.contextMenu(workspaceEl);
    expect(await screen.findByRole("button", { name: /加密导入本地文件/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /加密导入整个文件夹/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /新建加密目录/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /新建加密文本/ })).toBeInTheDocument();

    // 2. Switch to "视频" category -> NO import/create buttons in header or blank-area context menu
    await user.click(screen.getByRole("button", { name: /视频/ }));
    await screen.findByText("clip.mp4");

    expect(screen.queryByRole("button", { name: "新建目录" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建文本" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加密导入" })).not.toBeInTheDocument();
    expect(document.querySelector("[data-mobile-create-btn]")).toBeNull();

    fireEvent.contextMenu(workspaceEl);
    expect(await screen.findByRole("button", { name: /前往「全部文件」/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /加密导入本地文件/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /加密导入整个文件夹/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /新建加密目录/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /新建加密文本/ })).not.toBeInTheDocument();

    // Right-clicking a file in "视频" offers "定位到所在目录（电影合集）" and jumps into that folder
    const videoCard = screen.getByTitle("clip.mp4").closest(".group") as HTMLElement;
    fireEvent.contextMenu(videoCard);
    const locateBtn = await screen.findByRole("button", { name: /定位到所在目录（电影合集）/ });
    await user.click(locateBtn);
    await waitFor(() =>
      expect(mockVaultApi.list).toHaveBeenLastCalledWith("dir-movies", null, "")
    );
    expect(screen.getByRole("button", { name: "加密导入" })).toBeInTheDocument();

    // 3. Switch to "文本与笔记" category -> ONLY New Text is allowed (NO import files/folder, NO New Folder)
    await user.click(screen.getByRole("button", { name: /文本与笔记/ }));
    await screen.findByText("暂无文本文件");

    expect(screen.getByRole("button", { name: "新建文本" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建目录" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加密导入" })).not.toBeInTheDocument();

    fireEvent.contextMenu(workspaceEl);
    expect(await screen.findByRole("button", { name: /新建加密文本 \/ Markdown/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /前往「全部文件」/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /加密导入本地文件/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /加密导入整个文件夹/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /新建加密目录/ })).not.toBeInTheDocument();
  });

  it("shows Recycle Bin specific actions (empty trash & check item) and never import actions in Trash", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue(makeListing());
    mockVaultApi.listTrash.mockResolvedValue({
      ...makeTrashListing(),
      folders: [],
      files: [sampleTrashedFile],
      total_trashed_files: 1,
      total_trashed_bytes: sampleTrashedFile.size,
    });

    renderWithDialog(<App />);
    await screen.findByText("notes.md");

    const sidebar = document.querySelector("aside")!;
    await user.click(within(sidebar).getByRole("button", { name: /回收站/ }));
    await screen.findByText("secret_diary.md");

    const workspaceEl = document.querySelector("main .overflow-y-auto") as HTMLElement;
    fireEvent.contextMenu(workspaceEl);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "清空回收站" }).length).toBe(2)
    );
    expect(screen.queryByRole("button", { name: /加密导入/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /新建加密/ })).not.toBeInTheDocument();

    // Trashed file context menu includes checkbox toggle as well as restore/purge
    const trashCard = screen.getByTitle("secret_diary.md").closest(".group") as HTMLElement;
    fireEvent.contextMenu(trashCard);
    expect(await screen.findByRole("button", { name: "勾选此文件" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "还原文件" })).toBeInTheDocument();
  });
});

// ============================================================================
// 14. Drag-and-Drop Import (Desktop Native & WebUI Recursive Folders)
// ============================================================================
describe("14. Drag-and-Drop Import (Desktop Native & WebUI Recursive Folders)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus());
    mockVaultApi.getLanStatus.mockResolvedValue(defaultLanOff);
    mockVaultApi.onImportProgress.mockResolvedValue(() => {});
    mockVaultApi.onDesktopDragDrop.mockResolvedValue(() => {});
    mockVaultApi.getAppTheme.mockResolvedValue("system");
    mockVaultApi.getThumbUrl.mockRejectedValue(new Error("no thumb"));
    mockVaultApi.list.mockResolvedValue(makeListing());
    mockVaultApi.listTrash.mockResolvedValue(makeTrashListing());
  });

  it("imports mixed dropped files & folders into current subfolder on Desktop and chooses a target in categories while blocking trash drops", async () => {
    const user = userEvent.setup();
    let dragCb: ((ev: { type: string; paths?: string[] }) => void) | null = null;
    mockVaultApi.isDesktop.mockReturnValue(true);
    mockVaultApi.onDesktopDragDrop.mockImplementation(async (cb) => {
      dragCb = cb as typeof dragCb;
      return () => {
        dragCb = null;
      };
    });
    mockVaultApi.importLocalPaths.mockResolvedValue({
      files_imported: 3,
      folders_created: 2,
      total_bytes: 1024,
      skipped: 0,
    });

    const subFolder: FolderEntry = {
      id: "dir-work",
      parent_id: null,
      name: "工作文档",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      deleted_at: null,
    };
    mockVaultApi.list.mockResolvedValue({
      ...makeListing(),
      folders: [subFolder],
      files: [sampleActiveFile],
      all_folders: [subFolder],
    });

    renderWithDialog(<App />);
    await screen.findByTitle("工作文档");
    await waitFor(() => expect(dragCb).toBeTruthy());

    // Enter subfolder "工作文档" inside All Files
    await user.click(screen.getByTitle("工作文档"));
    await waitFor(() => expect(mockVaultApi.list).toHaveBeenCalledWith("dir-work", null, ""));

    // Native drag enter shows emerald allowed overlay naming target folder "工作文档"
    act(() => {
      dragCb!({ type: "enter", paths: ["C:\\temp\\a.txt", "C:\\temp\\MyFolder"] });
    });
    const allowedOverlay = await waitFor(() => {
      const el = document.querySelector("[data-drop-overlay]") as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(allowedOverlay.getAttribute("data-drop-allowed")).toBe("true");
    expect(allowedOverlay.textContent).toContain("工作文档");
    expect(allowedOverlay.textContent).toContain("2 个文件 / 文件夹");

    // No import before choosing the snapshotted current folder or a tree destination.
    act(() => {
      dragCb!({ type: "drop", paths: ["C:\\temp\\a.txt", "C:\\temp\\MyFolder"] });
    });
    expect(mockVaultApi.importLocalPaths).not.toHaveBeenCalled();
    const current = await screen.findByRole("button", { name: /导入当前目录/ });
    expect(current).toHaveTextContent("工作文档");
    await user.click(current);
    await waitFor(() =>
      expect(mockVaultApi.importLocalPaths).toHaveBeenCalledWith(
        ["C:\\temp\\a.txt", "C:\\temp\\MyFolder"],
        "dir-work",
        false
      )
    );
    expect(await screen.findByText(/已拖入加密导入 3 个文件、2 个目录/)).toBeInTheDocument();
    expect(document.querySelector("[data-drop-overlay]")).toBeNull();

    // A category has no current directory. Delay the import until the target is confirmed.
    mockVaultApi.importLocalPaths.mockClear();
    const sidebar = document.querySelector("aside")!;
    await user.click(within(sidebar).getByRole("button", { name: /视频/ }));
    await waitFor(() => expect(mockVaultApi.list).toHaveBeenCalledWith(null, "video", ""));

    act(() => {
      dragCb!({ type: "enter", paths: ["C:\\temp\\clip.mp4"] });
    });
    const categoryOverlay = await waitFor(() => {
      const el = document.querySelector("[data-drop-overlay]") as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(categoryOverlay.getAttribute("data-drop-allowed")).toBe("true");
    expect(categoryOverlay.textContent).toContain("松开后选择导入目录");

    act(() => {
      dragCb!({ type: "drop", paths: ["C:\\temp\\clip.mp4"] });
    });
    expect(mockVaultApi.importLocalPaths).not.toHaveBeenCalled();

    const picker = within(await screen.findByRole("dialog", { name: "选择导入目录" }));
    await user.click(picker.getByRole("button", { name: "/工作文档" }));
    expect(mockVaultApi.importLocalPaths).not.toHaveBeenCalled();
    await user.click(picker.getByRole("button", { name: "导入到这里" }));
    await waitFor(() => expect(mockVaultApi.importLocalPaths).toHaveBeenCalledWith(
      ["C:\\temp\\clip.mp4"], "dir-work", false
    ));
    mockVaultApi.importLocalPaths.mockClear();

    // Switch to Recycle Bin -> drop MUST NOT call importLocalPaths
    await user.click(within(sidebar).getByRole("button", { name: /回收站/ }));
    await waitFor(() => expect(mockVaultApi.listTrash).toHaveBeenCalled());
    act(() => {
      dragCb!({ type: "drop", paths: ["C:\\temp\\a.txt"] });
    });
    expect(mockVaultApi.importLocalPaths).not.toHaveBeenCalled();
  });

  it("recursively extracts folders, paginated entries and empty directories without bypassing the shared import filter", async () => {
    const makeFileEntry = (name: string) => ({
      isFile: true as const,
      isDirectory: false as const,
      name,
      file: (cb: (f: File) => void) => cb(new File(["data"], name, { type: "text/plain" })),
    });
    const makeDirEntry = (name: string, batches: unknown[][]) => ({
      isFile: false as const,
      isDirectory: true as const,
      name,
      createReader: () => {
        let idx = 0;
        return {
          readEntries: (cb: (entries: unknown[]) => void) => {
            cb(idx < batches.length ? batches[idx++] : []);
          },
        };
      },
    });

    const repeated = await extractDroppedEntries({
      items: [
        makeDirEntry("Album", [[makeFileEntry("a.jpg")]]),
        makeDirEntry("Album", [[makeFileEntry("b.jpg"), makeDirEntry("Empty", [])]]),
        makeDirEntry("album (1)", []),
        makeDirEntry("ALBUM", []),
      ].map((entry) => ({ kind: "file", webkitGetAsEntry: () => entry })),
      files: [],
    } as unknown as DataTransfer);
    expect(repeated.folderCount).toBe(4);
    expect(repeated.groups.map(g => g.files.map(f => f.relativePath))).toEqual([
      ["Album/a.jpg"], ["Album/b.jpg"], [],
    ]);
    expect(repeated.groups.map(g => g.emptyDirs)).toEqual([["album (1)"], ["Album/Empty"], ["ALBUM"]]);

    const emptySub = makeDirEntry("EmptySub", []);
    const nestedDir = makeDirEntry("Sub", [[makeFileEntry("deep.md")]]);
    // Simulate Chrome's 100-item pagination across two batches + OS junk file Thumbs.db
    const rootDir = makeDirEntry("Album", [
      [makeFileEntry("p1.jpg"), makeFileEntry("Thumbs.db")],
      [makeFileEntry("p2.jpg"), nestedDir, emptySub],
    ]);
    const loose = makeFileEntry("readme.txt");

    const dt = {
      items: [
        { kind: "file", webkitGetAsEntry: () => loose },
        { kind: "file", webkitGetAsEntry: () => rootDir },
      ],
      files: [],
    } as unknown as DataTransfer;

    const extracted = await extractDroppedEntries(dt);
    expect(extracted.folderCount).toBe(1);
    expect(extracted.groups[0].emptyDirs).toEqual(["Album/EmptySub"]);
    expect(extracted.groups[0].files.map((x) => x.relativePath ?? x.file.name)).toEqual([
      "readme.txt",
      "Album/p1.jpg",
      "Album/Thumbs.db",
      "Album/p2.jpg",
      "Album/Sub/deep.md",
    ]);
  });

  it("uploads dropped files/folders in LAN WebUI All Files and prompts for a destination in category views", async () => {
    const user = userEvent.setup();
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue({
      unlocked: true,
      authenticated: true,
      allow_lan_unlock: false,
      read_only: false,
      idle_remaining_secs: 900,
      state: "unlocked",
    });
    mockVaultApi.uploadWebFiles.mockResolvedValue({ files_imported: 1, folders_created: 0, skipped_items: [], show_skipped: true });

    renderWithDialog(<App />);
    await screen.findByText("notes.md");

    const droppedFile = new File(["hello"], "drop_note.txt", { type: "text/plain" });
    const dt = {
      types: ["Files"],
      dropEffect: "none",
      items: [],
      files: [droppedFile],
    };

    fireEvent.dragEnter(window, { dataTransfer: dt });
    await waitFor(() =>
      expect(document.querySelector("[data-drop-overlay]")?.getAttribute("data-drop-allowed")).toBe(
        "true"
      )
    );

    fireEvent.drop(window, { dataTransfer: dt });
    await user.click(await screen.findByRole("button", { name: "选择其他目录" }));
    expect(await screen.findByRole("tree")).toBeInTheDocument();
    expect(mockVaultApi.uploadWebFiles).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    expect(mockVaultApi.uploadWebFiles).not.toHaveBeenCalled();
    fireEvent.drop(window, { dataTransfer: dt });
    await user.click(await screen.findByRole("button", { name: /导入当前目录/ }));
    await waitFor(() =>
      expect(mockVaultApi.uploadWebFiles).toHaveBeenCalledWith(
        [{ files: [{ file: droppedFile, relativePath: null }], emptyDirs: [] }],
        null,
        expect.any(Function)
      )
    );
    expect(await screen.findByText(/已拖入流式加密上传 1 个文件/)).toBeInTheDocument();

    // In category views, cancellation must discard the pending files.
    mockVaultApi.uploadWebFiles.mockClear();
    await user.click(screen.getByRole("button", { name: /图片/ }));
    await waitFor(() => expect(mockVaultApi.list).toHaveBeenCalledWith(null, "image", ""));

    fireEvent.drop(window, { dataTransfer: dt });
    expect(mockVaultApi.uploadWebFiles).not.toHaveBeenCalled();
    const picker = await screen.findByRole("dialog", { name: "选择导入目录" });
    await user.click(within(picker).getByRole("button", { name: "取消" }));
    expect(mockVaultApi.uploadWebFiles).not.toHaveBeenCalled();
    fireEvent.drop(window, { dataTransfer: dt });
    const next = within(await screen.findByRole("dialog", { name: "选择导入目录" }));
    expect(next.getByRole("treeitem", { name: "根目录 (/)" })).toHaveAttribute("aria-selected", "true");
    await user.click(next.getByRole("button", { name: "导入到这里" }));
    await waitFor(() => expect(mockVaultApi.uploadWebFiles).toHaveBeenCalledWith(
      [{ files: [{ file: droppedFile, relativePath: null }], emptyDirs: [] }], null, expect.any(Function)
    ));
  });
});

// ============================================================================
// 15. Auto-Pause Video on Window Minimize / Close (Desktop & WebUI)
// ============================================================================
describe("15. Auto-Pause Video on Window Minimize / Close (Desktop & WebUI)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVaultApi.onWindowPauseMedia.mockResolvedValue(() => {});
    mockVaultApi.releaseVideoTranscode.mockResolvedValue(undefined);
    mockVaultApi.getVideoQualities.mockResolvedValue({
      width: 1280,
      height: 720,
      duration_secs: 60,
      encoder: "libx264",
      options: [],
    });
  });

  it("pauses playing video on WebUI visibilitychange (minimize/background) and pagehide/beforeunload (close)", async () => {
    mockVaultApi.isDesktop.mockReturnValue(false);
    const vid: FileEntry = {
      ...sampleActiveFile,
      id: "vid-pause-web",
      name: "demo.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };
    mockVaultApi.getStreamUrl.mockResolvedValue("/api/files/vid-pause-web/stream");

    renderWithDialog(
      <PreviewModal
        file={vid}
        siblings={[vid]}
        isDesktop={false}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    const videoEl = await waitFor(() => {
      const el = document.querySelector(".art-video-player video") as HTMLVideoElement | null;
      expect(el).toBeTruthy();
      return el!;
    });

    let isPaused = false;
    Object.defineProperty(videoEl, "paused", {
      configurable: true,
      get: () => isPaused,
    });
    const pauseSpy = vi.spyOn(videoEl, "pause").mockImplementation(() => {
      isPaused = true;
    });

    // 1. Minimize / switch tab -> document.hidden becomes true -> video pauses immediately
    const origHidden = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
    try {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(pauseSpy).toHaveBeenCalled();
      expect(isPaused).toBe(true);

      // 2. Return visible, resume playing, then close tab (pagehide) -> pauses AND releases backend transcode
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      isPaused = false;
      pauseSpy.mockClear();
      mockVaultApi.releaseVideoTranscode.mockClear();

      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });
      expect(pauseSpy).toHaveBeenCalled();
      expect(isPaused).toBe(true);
      expect(mockVaultApi.releaseVideoTranscode).toHaveBeenCalledWith("vid-pause-web");
    } finally {
      if (origHidden) {
        Object.defineProperty(document, "hidden", origHidden);
      } else {
        delete (document as unknown as Record<string, unknown>).hidden;
      }
    }
  });

  it("leaves desktop window fullscreen on the first Escape without closing the focused preview", async () => {
    const file: FileEntry = { ...sampleActiveFile, name: "clip.mp4", kind: "video", mime_type: "video/mp4" };
    const onClose = vi.fn();
    mockVaultApi.getStreamUrl.mockResolvedValueOnce("blob:demo");
    renderWithDialog(
      <PreviewModal file={file} siblings={[file]} isDesktop readOnly={false}
        onClose={onClose} onSelectFile={vi.fn()} onFileUpdated={vi.fn()} />
    );
    const toggle = await waitFor(() => {
      const control = document.querySelector(".art-control-fullscreenWeb");
      expect(control).toBeTruthy();
      return control!;
    });
    fireEvent.click(toggle);
    expect(screen.queryByLabelText("关闭预览")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    expect(screen.getByLabelText("关闭预览")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("pauses playing video immediately on Desktop Tauri minimize and close-to-tray events", async () => {
    mockVaultApi.isDesktop.mockReturnValue(true);
    let desktopPauseCb: ((reason: string) => void) | null = null;
    mockVaultApi.onWindowPauseMedia.mockImplementation(async (cb) => {
      desktopPauseCb = cb;
      return () => {
        desktopPauseCb = null;
      };
    });

    const vid: FileEntry = {
      ...sampleActiveFile,
      id: "vid-pause-desk",
      name: "clip.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };
    mockVaultApi.getStreamUrl.mockResolvedValue("http://127.0.0.1:50000/local/files/vid-pause-desk/stream");

    renderWithDialog(
      <PreviewModal
        file={vid}
        siblings={[vid]}
        isDesktop={true}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    const videoEl = await waitFor(() => {
      const el = document.querySelector(".art-video-player video") as HTMLVideoElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => expect(desktopPauseCb).toBeTruthy());

    let isPaused = false;
    Object.defineProperty(videoEl, "paused", {
      configurable: true,
      get: () => isPaused,
    });
    const pauseSpy = vi.spyOn(videoEl, "pause").mockImplementation(() => {
      isPaused = true;
    });

    // Desktop minimize event
    act(() => {
      desktopPauseCb!("minimize");
    });
    expect(pauseSpy).toHaveBeenCalled();
    expect(isPaused).toBe(true);

    // Desktop close / close-to-tray event
    isPaused = false;
    pauseSpy.mockClear();
    act(() => {
      desktopPauseCb!("close");
    });
    expect(pauseSpy).toHaveBeenCalled();
    expect(isPaused).toBe(true);
  });
});

// ============================================================================
// 16. Uniform Grid Card Aspect Ratios & Empty / Filled / Collage Folders
// ============================================================================
describe("16. Uniform Grid Card Aspect Ratios & Empty / Filled / Collage Folders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionCoverCache();
    mockVaultApi.isDesktop.mockReturnValue(true);
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus());
    mockVaultApi.getLanStatus.mockResolvedValue(defaultLanOff);
    mockVaultApi.onImportProgress.mockResolvedValue(() => {});
    mockVaultApi.onDesktopDragDrop.mockResolvedValue(() => {});
    mockVaultApi.onWindowPauseMedia.mockResolvedValue(() => {});
    mockVaultApi.getAppTheme.mockResolvedValue("system");
    mockVaultApi.getThumbUrl.mockImplementation(async (id: string) => `http://127.0.0.1:50000/thumb/${id}`);
  });

  it("gives all folder and file cards identical aspect-[16/10] frames and visually distinguishes empty, filled, and media-collage folders", async () => {
    // Seed cover cache so jsdom (which has no layout viewport for IntersectionObserver) renders real <img> tiles
    setCachedCover("p-1", "http://127.0.0.1:50000/thumb/p-1");
    setCachedCover("p-2", "http://127.0.0.1:50000/thumb/p-2");
    setCachedCover("img-standalone", "http://127.0.0.1:50000/thumb/img-standalone");
    const emptyDir: FolderEntry = {
      id: "dir-empty",
      parent_id: null,
      name: "空目录测试",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      deleted_at: null,
    };
    const docsDir: FolderEntry = {
      id: "dir-docs",
      parent_id: null,
      name: "加密笔记库",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
      deleted_at: null,
    };
    const photosDir: FolderEntry = {
      id: "dir-photos",
      parent_id: null,
      name: "旅行相册",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-03T00:00:00Z",
      deleted_at: null,
    };
    const imgFile: FileEntry = {
      ...sampleActiveFile,
      id: "img-standalone",
      name: "portrait.jpg",
      kind: "image",
      mime_type: "image/jpeg",
    };

    mockVaultApi.list.mockResolvedValue({
      ...makeListing(),
      folders: [emptyDir, docsDir, photosDir],
      files: [imgFile],
      all_folders: [emptyDir, docsDir, photosDir],
      folder_summaries: {
        "dir-empty": { file_count: 0, subfolder_count: 0, total_bytes: 0, preview_files: [] },
        "dir-docs": { file_count: 4, subfolder_count: 1, total_bytes: 4096, preview_files: [] },
        "dir-photos": {
          file_count: 2,
          subfolder_count: 0,
          total_bytes: 8192,
          preview_files: [
            { id: "p-1", name: "a.jpg", kind: "image", thumb_blob_id: "tb-1" },
            { id: "p-2", name: "b.jpg", kind: "image", thumb_blob_id: "tb-2" },
          ],
        },
      },
    });

    renderWithDialog(<App />);
    await screen.findByTitle("空目录测试");
    await screen.findByTitle("加密笔记库");
    await screen.findByTitle("旅行相册");
    await screen.findByTitle("portrait.jpg");

    // 1. Every folder cover and file cover shares identical aspect-[16/10] framing
    const folderCovers = Array.from(document.querySelectorAll("[data-folder-cover]"));
    const mediaCovers = Array.from(document.querySelectorAll("[data-media-cover]"));
    expect(folderCovers).toHaveLength(3);
    expect(mediaCovers).toHaveLength(1);
    for (const el of [...folderCovers, ...mediaCovers]) {
      expect(el.className).toContain("aspect-[16/10]");
    }

    // 2. Empty folder shows quiet empty state
    const emptyCard = screen.getByTitle("空目录测试").closest("[data-flip-key]") as HTMLElement;
    expect(emptyCard.querySelector("[data-folder-cover]")?.getAttribute("data-folder-state")).toBe(
      "empty"
    );

    // 3. Non-empty non-media folder shows warm filled-folder state + item count & size
    const docsCard = screen.getByTitle("加密笔记库").closest("[data-flip-key]") as HTMLElement;
    expect(docsCard.querySelector("[data-folder-cover]")?.getAttribute("data-folder-state")).toBe(
      "filled"
    );
    expect(docsCard.textContent).toContain("4 文件 · 1 目录");
    expect(docsCard.textContent).toContain("4.0 KB");

    // 4. Media-containing folder loads encrypted thumbnails and renders collage state
    const photosCard = screen.getByTitle("旅行相册").closest("[data-flip-key]") as HTMLElement;
    await waitFor(() =>
      expect(
        photosCard.querySelector("[data-folder-cover]")?.getAttribute("data-folder-state")
      ).toBe("collage")
    );
    expect(photosCard.querySelectorAll("img")).toHaveLength(2);

    // 5. File MediaCover img uses absolute inset-0 so portrait photos never stretch row height
    await waitFor(() => {
      const img = document.querySelector("[data-media-cover] img");
      expect(img).toBeTruthy();
      expect(img!.className).toContain("absolute");
      expect(img!.className).toContain("inset-0");
    });
  });

  it("shows ONLY pinned folders in sidebar 目录列表 and supports pin/unpin via context menu & quick button", async () => {
    const user = userEvent.setup();
    const pinnedDir: FolderEntry = {
      id: "dir-pinned",
      parent_id: null,
      name: "常用影音",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
      deleted_at: null,
      pinned: true,
    };
    const normalDir: FolderEntry = {
      id: "dir-normal",
      parent_id: null,
      name: "普通归档",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      deleted_at: null,
      pinned: false,
    };

    mockVaultApi.list.mockResolvedValue({
      ...makeListing(),
      folders: [pinnedDir, normalDir],
      files: [],
      all_folders: [pinnedDir, normalDir],
    });
    mockVaultApi.setFolderPinned.mockImplementation(async (id: string, pinned: boolean) => ({
      ...(id === "dir-pinned" ? pinnedDir : normalDir),
      pinned,
    }));

    renderWithDialog(<App />);
    await screen.findByTitle("常用影音");
    await screen.findByTitle("普通归档");

    // Sidebar 目录列表 must show ONLY 常用影音 (pinned), and NEVER 普通归档 (unpinned)
    const sidebar = document.querySelector("aside")!;
    const pinnedSec = sidebar.querySelector("[data-pinned-folders-section]") as HTMLElement;
    expect(pinnedSec).toBeTruthy();
    expect(within(pinnedSec).getByText("常用影音")).toBeInTheDocument();
    expect(within(pinnedSec).queryByText("普通归档")).not.toBeInTheDocument();

    // Right-clicking unpinned folder card offers "固定到目录列表" in context menu
    const normalCard = screen.getByTitle("普通归档").closest("[data-flip-key]") as HTMLElement;
    fireEvent.contextMenu(normalCard);
    const pinMenuItem = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: "固定到目录列表" });
      const ctxBtn = btns.find((b) => b.textContent?.includes("固定到目录列表"));
      expect(ctxBtn).toBeTruthy();
      return ctxBtn!;
    });
    await user.click(pinMenuItem);
    await waitFor(() =>
      expect(mockVaultApi.setFolderPinned).toHaveBeenCalledWith("dir-normal", true)
    );

    // Quick unpin button inside sidebar unpins 常用影音
    await user.click(within(pinnedSec).getByRole("button", { name: "取消固定 常用影音" }));
    await waitFor(() =>
      expect(mockVaultApi.setFolderPinned).toHaveBeenCalledWith("dir-pinned", false)
    );
  });
});

// =========================================================================
// 18. FOLDER EXPORT, MIXED BATCH EXPORT, OPEN-FOLDER TOAST & IN-MEMORY COPY IMAGE
// =========================================================================
describe("18. Folder Export, Mixed Batch Export, Open-Folder Toast & In-Memory Image Copy", () => {
  const photoFile: FileEntry = {
    ...sampleActiveFile,
    id: "img-1",
    name: "sunset.png",
    mime_type: "image/png",
    kind: "image",
    size: 4096,
  };
  const svgFile: FileEntry = {
    ...sampleActiveFile,
    id: "svg-1",
    name: "logo.svg",
    mime_type: "image/svg+xml",
    kind: "image",
    size: 512,
  };

  it("downloads originals, folders and mixed selections to the WebUI device without desktop dialogs", async () => {
    const user = userEvent.setup();
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue({ authenticated: true, unlocked: true, read_only: false });
    mockVaultApi.readTextFileWithMeta.mockResolvedValue({ content: "Draft", editable: true });
    mockVaultApi.prepareDownload
      .mockResolvedValueOnce({ url: "/api/downloads/one", name: "notes.md" })
      .mockResolvedValueOnce({ url: "/api/downloads/two", name: "WorkDocs.zip" })
      .mockResolvedValueOnce({ url: "/api/downloads/three", name: "RustVault_2026-12-30_02-31-54.zip" });
    const downloads: string[][] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push([this.pathname, this.download]);
    });
    try {
      renderWithDialog(<App />);
      await user.click(await screen.findByTitle("notes.md"));
      await user.click(await screen.findByTitle("下载原文件到本设备"));
      await user.click(screen.getByLabelText("关闭预览"));
      fireEvent.contextMenu(screen.getByTitle("WorkDocs"));
      await user.click(await screen.findByText("下载文件夹（ZIP）"));
      await enterSelection(user);
      await user.click(screen.getByRole("checkbox", { name: "选择 WorkDocs" }));
      await user.click(screen.getByRole("checkbox", { name: "选择 notes.md" }));
      await user.click(screen.getByRole("button", { name: "下载所选" }));
      expect(mockVaultApi.prepareDownload.mock.calls).toEqual([
        [["file-1"], []], [[], ["folder-1"]], [["file-1"], ["folder-1"]],
      ]);
      expect(downloads).toEqual([
        ["/api/downloads/one", "notes.md"], ["/api/downloads/two", "WorkDocs.zip"],
        ["/api/downloads/three", "RustVault_2026-12-30_02-31-54.zip"],
      ]);
      expect(document.querySelector("a[download]")).toBeNull();
      expect(mockVaultApi.pickExportPath).not.toHaveBeenCalled();
      expect(mockVaultApi.pickExportDirectory).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
    }
  });

  it("keeps downloads out of read-only WebUI menus and previews", async () => {
    const user = userEvent.setup();
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue({ authenticated: true, unlocked: true, read_only: true });
    mockVaultApi.readTextFileWithMeta.mockResolvedValueOnce({ content: "Notes", editable: true });
    renderWithDialog(<App />);
    const note = await screen.findByTitle("notes.md");
    fireEvent.contextMenu(note);
    expect(screen.queryByRole("button", { name: /^下载/ })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    await user.click(note);
    await screen.findByLabelText("关闭预览");
    expect(screen.queryByTitle("下载原文件到本设备")).toBeNull();
    expect(mockVaultApi.prepareDownload).not.toHaveBeenCalled();
  });

  it("tracks a single export across preview close, blocks duplicate saves and ignores stale progress", async () => {
    const user = userEvent.setup();
    mockVaultApi.readTextFileWithMeta.mockResolvedValueOnce({ content: "Draft", editable: true });
    mockVaultApi.pickExportPath.mockResolvedValue("D:\\Out\\notes.md");
    let finish!: () => void;
    mockVaultApi.exportFile.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    renderWithDialog(<App />);
    await user.click(await screen.findByTitle("notes.md"));
    const button = await screen.findByTitle("将明文文件导出到外部文件夹");
    await user.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    const report = mockVaultApi.exportFile.mock.calls[0][2];
    const update = { current_name: "notes.md", completed_files: 0, total_files: 1, processed_bytes: 128, total_bytes: 512 };
    expect(await screen.findByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    act(() => report(update));
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    expect(screen.getByText("128 B / 512 B")).toBeInTheDocument();
    await user.click(screen.getByLabelText("关闭预览"));
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    expect(screen.getByTitle("解密导出")).toBeDisabled();
    await act(async () => finish());
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByTitle("解密导出")).toBeEnabled();

    let fail!: (err: Error) => void;
    mockVaultApi.exportFile.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await user.click(screen.getByTitle("解密导出"));
    await screen.findByRole("progressbar");
    act(() => report({ ...update, completed_files: 1, processed_bytes: 512 }));
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    await act(async () => fail(new Error("Export write failed")));
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByText("Export write failed")).toBeInTheDocument();
  });

  it("uses byte progress for mixed sizes and file counts for a zero-byte batch", async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    mockVaultApi.exportItemsToDir.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ files_exported: 2, folders_created: 1, target_path: "D:\\Out" });
    }));
    renderWithDialog(<App />);
    await user.click(await screen.findByTitle("解密导出文件夹"));
    await screen.findByRole("progressbar");
    const report = mockVaultApi.exportItemsToDir.mock.calls[0][3];
    const update = { current_name: "clip.mp4", completed_files: 1, total_files: 2, processed_bytes: 90, total_bytes: 100 };
    act(() => report(update));
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "90");
    expect(screen.getByText("clip.mp4")).toBeInTheDocument();
    act(() => report({ ...update, processed_bytes: 0, total_bytes: 0 }));
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
    await act(async () => finish());
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("exports a single folder via right-click menu and opens the exported folder from toast", async () => {
    const user = userEvent.setup();
    mockVaultApi.pickExportDirectory.mockResolvedValue("D:\\Out");
    mockVaultApi.exportItemsToDir.mockResolvedValue({
      files_exported: 4,
      folders_created: 2,
      total_bytes: 12345,
      target_path: "D:\\Out\\WorkDocs",
    });

    renderWithDialog(<App />);
    await screen.findByTitle("WorkDocs");

    const folderCard = screen.getByTitle("WorkDocs").closest("[data-flip-key]") as HTMLElement;
    fireEvent.contextMenu(folderCard);
    const exportMenuItem = await screen.findByRole("button", { name: "解密导出文件夹..." });
    await user.click(exportMenuItem);

    await waitFor(() => {
      expect(mockVaultApi.exportItemsToDir).toHaveBeenCalledWith([], ["folder-1"], "D:\\Out", expect.any(Function));
    });

    const toastEl = await screen.findByRole("status");
    expect(toastEl.textContent).toContain("已解密导出文件夹「WorkDocs」");
    await user.click(within(toastEl).getByRole("button", { name: "打开目录" }));
    await waitFor(() => {
      expect(mockVaultApi.revealInExplorer).toHaveBeenCalledWith("D:\\Out\\WorkDocs", true);
    });
  });

  it("supports folder-only and mixed folder+file batch export in the floating action bar", async () => {
    const user = userEvent.setup();
    mockVaultApi.pickExportDirectory.mockResolvedValue("D:\\BatchOut");
    mockVaultApi.exportItemsToDir.mockResolvedValue({
      files_exported: 5,
      folders_created: 2,
      total_bytes: 99999,
      target_path: "D:\\BatchOut",
    });

    renderWithDialog(<App />);
    await screen.findByTitle("WorkDocs");

    // Selecting ONLY a folder still enables 批量导出
    await enterSelection(user);
    await user.click(screen.getByRole("checkbox", { name: "选择 WorkDocs" }));
    const toolbar = await screen.findByRole("toolbar", { name: "批量操作栏" });
    expect(within(toolbar).getByRole("button", { name: /批量导出/ })).toBeInTheDocument();

    // Add a file for mixed folder + file export
    await user.click(screen.getByRole("checkbox", { name: "选择 notes.md" }));
    await user.click(within(toolbar).getByRole("button", { name: /批量导出/ }));

    await waitFor(() => {
      expect(mockVaultApi.exportItemsToDir).toHaveBeenCalledWith(
        ["file-1"],
        ["folder-1"],
        "D:\\BatchOut", expect.any(Function)
      );
    });

    const toastEl = await screen.findByRole("status");
    await user.click(within(toastEl).getByRole("button", { name: "打开目录" }));
    await waitFor(() => {
      expect(mockVaultApi.revealInExplorer).toHaveBeenCalledWith("D:\\BatchOut", false);
    });
  });

  it("copies raster images in-memory via context menu, PreviewModal button, and Ctrl+C while excluding SVG & text", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      ...makeListing(),
      files: [photoFile, svgFile, sampleActiveFile],
    });
    mockVaultApi.getStreamUrl.mockResolvedValue("http://127.0.0.1:50000/stream/img-1");
    mockVaultApi.copyImageToClipboard.mockResolvedValue({ width: 1920, height: 1080 });

    renderWithDialog(<App />);
    await screen.findByTitle("sunset.png");

    // 1. Non-raster SVG & text do NOT offer "复制图片到剪贴板"
    const svgCard = screen.getByTitle("logo.svg").closest("[data-flip-key]") as HTMLElement;
    fireEvent.contextMenu(svgCard);
    expect(await screen.findByRole("button", { name: "解密导出到外部..." })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "复制图片到剪贴板" })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });

    // 2. Raster PNG right-click context menu copies image in memory
    const photoCard = screen.getByTitle("sunset.png").closest("[data-flip-key]") as HTMLElement;
    fireEvent.contextMenu(photoCard);
    await user.click(await screen.findByRole("button", { name: "复制图片到剪贴板" }));
    await waitFor(() => {
      expect(mockVaultApi.copyImageToClipboard).toHaveBeenCalledWith("img-1");
    });
    expect((await screen.findByRole("status")).textContent).toContain("1920×1080");
    expect((await screen.findByRole("status")).textContent).toContain("锁定时将自动清空");

    // 3. Open PreviewModal -> toolbar button + Ctrl+C both invoke copyImageToClipboard
    await user.click(photoCard);
    const copyBtn = await screen.findByRole("button", { name: "复制图片" });
    await user.click(copyBtn);
    await waitFor(() => {
      expect(mockVaultApi.copyImageToClipboard).toHaveBeenCalledTimes(2);
    });

    fireEvent.keyDown(window, { key: "c", ctrlKey: true });
    await waitFor(() => {
      expect(mockVaultApi.copyImageToClipboard).toHaveBeenCalledTimes(3);
    });
  });

  it("isolates PreviewModal video stage and blocks touch-through when FileDetailsDrawer is open on mobile", async () => {
    const user = userEvent.setup();
    const videoFile: FileEntry = {
      ...sampleActiveFile,
      id: "vid-mobile-1",
      name: "clip.mp4",
      mime_type: "video/mp4",
      kind: "video",
      size: 20480,
    };
    mockVaultApi.getStreamUrl.mockResolvedValue("http://127.0.0.1:50000/stream/vid-mobile-1");
    mockVaultApi.getFileDetails.mockResolvedValue({
      entry: videoFile,
      folder_path: "/",
      storage: {
        blob_id: "blob-vid",
        encrypted_disk_size: 21000,
        chunk_size: 262144,
        chunk_count: 1,
        cipher: "XChaCha20-Poly1305",
        has_thumbnail: false,
        sha256: "abcdef0123456789abcdef0123456789",
      },
      image: null,
      media: null,
      text: null,
      pdf: null,
    });

    const parentTouchSpy = vi.fn();
    renderWithDialog(
      <div onTouchStart={parentTouchSpy} onTouchMove={parentTouchSpy}>
        <PreviewModal
          file={videoFile}
          siblings={[videoFile]}
          isDesktop={false}
          readOnly={false}
          onClose={vi.fn()}
          onSelectFile={vi.fn()}
          onFileUpdated={vi.fn()}
        />
      </div>
    );

    const stage = await screen.findByTestId("preview-stage");
    expect(stage.className).toContain("isolate");
    expect(stage.className).toContain("z-0");
    expect(stage.className).not.toContain("pointer-events-none");

    // Open File Details drawer -> stage becomes pointer-inert on mobile (< md) and drawer sits at z-[150]
    await user.click(screen.getByRole("button", { name: "详情" }));
    const drawer = await screen.findByLabelText("文件详细信息侧栏");
    expect(drawer.className).toContain("z-[150]");
    expect(drawer.className).toContain("isolate");
    expect(stage.className).toContain("pointer-events-none");
    expect(stage.className).toContain("md:pointer-events-auto");

    // Touch events inside the drawer must NOT bubble out to parent containers
    fireEvent.touchStart(drawer, { touches: [{ clientX: 120, clientY: 200 }] });
    fireEvent.touchMove(drawer, { touches: [{ clientX: 240, clientY: 200 }] });
    expect(parentTouchSpy).not.toHaveBeenCalled();

    // Closing details drawer restores normal touch interaction on the video stage
    await user.click(screen.getByRole("button", { name: "收起详情面板" }));
    await waitFor(() => expect(screen.queryByLabelText("文件详细信息侧栏")).not.toBeInTheDocument());
    expect(stage.className).not.toContain("pointer-events-none");
  });
});

// ============================================================================
// 19. Codex Audit Regressions (JSON Precision/Validation, Race, Backup, Locks)
// ============================================================================
describe("19. Codex Audit Regressions (RV-001, RV-003, RV-010, RV-011, RV-012, RV-019, RV-020, RV-022)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVaultApi.isDesktop.mockReturnValue(true);
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus());
    mockVaultApi.getLanStatus.mockResolvedValue(defaultLanOff);
    mockVaultApi.getAppBehaviorSettings.mockResolvedValue({
      auto_start: false,
      auto_start_lan: false,
      close_to_tray: false,
    });
    mockVaultApi.onImportProgress.mockResolvedValue(() => {});
    mockVaultApi.onDesktopDragDrop.mockResolvedValue(() => {});
    mockVaultApi.onWindowPauseMedia.mockResolvedValue(() => {});
    mockVaultApi.getAppTheme.mockResolvedValue("system");
  });

  it("RV-012 & RV-019: preserves 64-bit integer 9007199254740993 on JSON prettify and blocks invalid JSON on Save and Ctrl+S", async () => {
    const user = userEvent.setup();
    const jsonFile: FileEntry = {
      ...sampleActiveFile,
      id: "json-big-1",
      blob_id: "blob-json-v1",
      name: "config.json",
      mime_type: "application/json",
      kind: "text",
    };
    const rawJson = `{"snowflake":9007199254740993,"nested":{"precise":12345678901234567890}}`;
    mockVaultApi.readTextFileWithMeta.mockResolvedValue({
      content: rawJson,
      encoding: "UTF-8",
      has_bom: false,
      lossy: false,
      editable: true,
      blob_id: "blob-json-v1",
    });
    mockVaultApi.updateTextFile.mockResolvedValue({
      ...jsonFile,
      blob_id: "blob-json-v2",
    });

    const onFileUpdated = vi.fn();
    renderWithDialog(
      <PreviewModal
        file={jsonFile}
        siblings={[jsonFile]}
        isDesktop={true}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={onFileUpdated}
      />
    );

    // Tree viewer must render the exact unrounded 64-bit integer
    expect(await screen.findByText("9007199254740993")).toBeInTheDocument();

    // Switch to Edit mode and click 美化 -> lossless formatter MUST preserve 9007199254740993!
    await user.click(screen.getByRole("button", { name: "编辑" }));
    const editor = screen.getByPlaceholderText("编辑内容...") as HTMLTextAreaElement;
    await user.click(screen.getByRole("button", { name: "美化" }));
    expect(editor.value).toContain("9007199254740993");
    expect(editor.value).toContain("12345678901234567890");
    expect(editor.value).not.toContain("9007199254740992");

    // Introduce invalid JSON syntax -> clicking Save button AND pressing Ctrl+S MUST both be blocked!
    fireEvent.change(editor, { target: { value: `{"broken": 1,}` } });
    await user.click(screen.getByRole("button", { name: "加密保存" }));
    expect(mockVaultApi.updateTextFile).not.toHaveBeenCalled();
    expect(await screen.findByText(/JSON 语法有误，已阻止保存/)).toBeInTheDocument();
    expect(editor.value).toBe(`{"broken": 1,}`);

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await waitFor(() => {
      expect(mockVaultApi.updateTextFile).not.toHaveBeenCalled();
    });

    // Fix JSON syntax -> Save succeeds and forwards expectedBlobId (RV-021)
    fireEvent.change(editor, { target: { value: `{\n  "snowflake": 9007199254740993\n}` } });
    await user.click(screen.getByRole("button", { name: "加密保存" }));
    await waitFor(() => {
      expect(mockVaultApi.updateTextFile).toHaveBeenCalledWith(
        "json-big-1",
        `{\n  "snowflake": 9007199254740993\n}`,
        "blob-json-v1"
      );
    });
  });

  it("RV-011: locks lossy non-UTF-8 text files into read-only mode to prevent destructive overwrite", async () => {
    const user = userEvent.setup();
    const gbkFile: FileEntry = {
      ...sampleActiveFile,
      id: "gbk-1",
      blob_id: "blob-gbk-1",
      name: "legacy.txt",
      mime_type: "text/plain",
      kind: "text",
    };
    mockVaultApi.readTextFileWithMeta.mockResolvedValue({
      content: "lossy \uFFFD preview",
      encoding: "未知 / 非 UTF-8（只读）",
      has_bom: false,
      lossy: true,
      editable: false,
      blob_id: "blob-gbk-1",
    });

    renderWithDialog(
      <PreviewModal
        file={gbkFile}
        siblings={[gbkFile]}
        isDesktop={true}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    expect(await screen.findByText(/已自动锁定为只读查看以防止覆盖损坏原始文件/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加密保存" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "源码" }));
    const ta = screen.getByPlaceholderText("编辑内容...") as HTMLTextAreaElement;
    expect(ta.readOnly).toBe(true);
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    expect(mockVaultApi.updateTextFile).not.toHaveBeenCalled();
  });

  it("RV-001, RV-003 & RV-010: disables directory switch & health checks while importing, and never claims all-healthy when backups fail", async () => {
    const user = userEvent.setup();

    // 1) While importing=true, both directory switch and health check buttons must be disabled!
    const { rerender } = renderWithDialog(
      <TestSettings
        status={makeUnlockedStatus({ backup_warning: "备份磁盘只读" })}
        themeMode="system"
        initialTab="general"
        importing={true}
        onThemeChange={vi.fn()}
        onStatusUpdated={vi.fn()}
      />
    );
    expect(await screen.findByText(/元数据备份告警：备份磁盘只读/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "切换目录" })).toBeDisabled();

    await user.click(screen.getByRole("tab", { name: /安全与恢复/ }));
    expect(screen.getByRole("button", { name: /运行完整性体检/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /完整逐块校验/ })).toBeDisabled();

    // 2) When importing=false and meta_backup_ok=false / index_backup_up_to_date=false, NEVER claim "均完整健康"!
    mockVaultApi.verifyAndSalvageVault.mockResolvedValue({
      total_indexed_files: 3,
      healthy_files: 3,
      missing_or_corrupt_files: [],
      salvaged_files: 0,
      meta_backup_ok: false,
      index_backup_count: 0,
      index_backup_up_to_date: false,
      backup_warnings: ["index.enc 备份写入失败"],
      deep_verified: false,
      suspected_thumbnail_salvages: 0,
      salvaged_candidates: [],
      pending_purge_cleaned: 0,
      pending_purge_remaining: 0,
    });

    rerender(
      <DialogProvider>
        <TestSettings
          status={makeUnlockedStatus()}
          themeMode="system"
          initialTab="security"
          importing={false}
          onThemeChange={vi.fn()}
          onStatusUpdated={vi.fn()}
        />
      </DialogProvider>
    );

    const fastBtn = screen.getByRole("button", { name: /运行完整性体检/ });
    expect(fastBtn).not.toBeDisabled();
    await user.click(fastBtn);

    expect(await screen.findByText(/本地元数据加密备份存在异常/)).toBeInTheDocument();
    expect(screen.queryByText(/均完整健康/)).not.toBeInTheDocument();

    // Deep AEAD button calls verifyAndSalvageVault(true)
    await user.click(screen.getByRole("button", { name: /完整逐块校验/ }));
    expect(mockVaultApi.verifyAndSalvageVault).toHaveBeenCalledWith(true);
  });

  it("RV-020: drops stale out-of-order refreshListing responses so slow earlier search never overwrites newer results", async () => {
    let resolveSlow!: (v: ListingResponse) => void;
    let resolveFast!: (v: ListingResponse) => void;

    const initialList = makeListing();
    const slowOldList: ListingResponse = {
      ...makeListing(),
      folders: [],
      files: [{ ...sampleActiveFile, id: "stale-file", name: "stale-old-result.txt" }],
    };
    const fastNewList: ListingResponse = {
      ...makeListing(),
      folders: [],
      files: [{ ...sampleActiveFile, id: "fresh-file", name: "fresh-new-result.txt" }],
    };

    mockVaultApi.list.mockImplementation((_folderId: string | null, _kind: string | null, q: string) => {
      if (q === "a") {
        return new Promise<ListingResponse>((res) => {
          resolveSlow = res;
        });
      }
      if (q === "ab") {
        return new Promise<ListingResponse>((res) => {
          resolveFast = res;
        });
      }
      return Promise.resolve(initialList);
    });

    renderWithDialog(<App />);
    await screen.findByTitle(sampleActiveFile.name);

    const searchInput = screen.getByPlaceholderText("搜索名称或标签");
    fireEvent.change(searchInput, { target: { value: "a" } });
    await waitFor(() => expect(resolveSlow).toBeTypeOf("function"));

    fireEvent.change(searchInput, { target: { value: "ab" } });
    await waitFor(() => expect(resolveFast).toBeTypeOf("function"));

    // Newer search ("ab") resolves FIRST
    await act(async () => {
      resolveFast(fastNewList);
    });
    expect(await screen.findByTitle("fresh-new-result.txt")).toBeInTheDocument();

    // Older slower search ("a") resolves AFTER -> MUST be discarded!
    await act(async () => {
      resolveSlow(slowOldList);
    });
    await waitFor(() => {
      expect(screen.getByTitle("fresh-new-result.txt")).toBeInTheDocument();
      expect(screen.queryByTitle("stale-old-result.txt")).not.toBeInTheDocument();
    });
  });

  it("RV-022: detects TypeScript, dotfiles (.env, .env.local, .gitignore) and Dockerfile formats cleanly", () => {
    expect(detectTextFormat({ name: "app.ts", mime_type: "text/plain" }).label).toBe("TypeScript");
    expect(detectTextFormat({ name: ".env", mime_type: "text/plain" }).viewKind).toBe("kv");
    expect(detectTextFormat({ name: ".env.local", mime_type: "text/plain" }).viewKind).toBe("kv");
    expect(detectTextFormat({ name: ".gitignore", mime_type: "text/plain" }).viewKind).toBe("kv");
    expect(detectTextFormat({ name: "Dockerfile", mime_type: "text/plain" }).label).toBe("Dockerfile");
  });
});

// ============================================================================
// 20. UX Polish: Folder Pill Deduplication, Player Settings Order/Mobile Touch,
//     Detailed LAN Sessions & Standalone Sidebar WebUI Service Status
// ============================================================================
describe("20. UX Polish (Folder Card Pills, Player Mobile/Order, Detailed LAN Sessions, Sidebar WebUI Status)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionCoverCache();
    mockVaultApi.isDesktop.mockReturnValue(true);
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus());
    mockVaultApi.getLanStatus.mockResolvedValue(defaultLanOff);
    mockVaultApi.getAppBehaviorSettings.mockResolvedValue({
      auto_start: false,
      auto_start_lan: false,
      close_to_tray: false,
    });
    mockVaultApi.onImportProgress.mockResolvedValue(() => {});
    mockVaultApi.onDesktopDragDrop.mockResolvedValue(() => {});
    mockVaultApi.onWindowPauseMedia.mockResolvedValue(() => {});
    mockVaultApi.getAppTheme.mockResolvedValue("system");
  });

  it("renders folder file/dir counts ONLY once on the outer bordered pill (zero duplicate text inside FolderCover)", async () => {
    setCachedCover("col-1", "http://127.0.0.1:50000/thumb/col-1");
    const folders: FolderEntry[] = [
      {
        id: "f-empty",
        parent_id: null,
        name: "空目录A",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        deleted_at: null,
      },
      {
        id: "f-filled",
        parent_id: null,
        name: "文档目录B",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
        deleted_at: null,
      },
      {
        id: "f-collage",
        parent_id: null,
        name: "相册目录C",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-03T00:00:00Z",
        deleted_at: null,
      },
    ];
    mockVaultApi.list.mockResolvedValue({
      ...makeListing(),
      folders,
      files: [],
      all_folders: folders,
      folder_summaries: {
        "f-empty": { file_count: 0, subfolder_count: 0, total_bytes: 0, preview_files: [] },
        "f-filled": { file_count: 3, subfolder_count: 2, total_bytes: 2048, preview_files: [] },
        "f-collage": {
          file_count: 5,
          subfolder_count: 0,
          total_bytes: 8192,
          preview_files: [{ id: "col-1", name: "p.jpg", kind: "image", thumb_blob_id: "tb-1" }],
        },
      },
    });

    renderWithDialog(<App />);
    const emptyCard = (await screen.findByTitle("空目录A")).closest("[data-flip-key]") as HTMLElement;
    const filledCard = screen.getByTitle("文档目录B").closest("[data-flip-key]") as HTMLElement;
    const collageCard = screen.getByTitle("相册目录C").closest("[data-flip-key]") as HTMLElement;

    // Inner FolderCover contains NO duplicate text counts
    expect(emptyCard.querySelector("[data-folder-cover]")?.textContent?.trim()).toBe("");
    expect(filledCard.querySelector("[data-folder-cover]")?.textContent?.trim()).toBe("");
    expect(collageCard.querySelector("[data-folder-cover]")?.textContent?.trim()).toBe("");

    // Outer bordered pills show exact count once with border + rounded-full styling
    const emptyPill = emptyCard.querySelector("[data-folder-meta-pill]")!;
    const filledPill = filledCard.querySelector("[data-folder-meta-pill]")!;
    const collagePill = collageCard.querySelector("[data-folder-meta-pill]")!;
    expect(emptyPill.textContent).toBe("空文件夹");
    expect(emptyPill.className).toContain("border");
    expect(emptyPill.className).toContain("rounded-full");
    expect(filledPill.textContent).toBe("3 文件 · 2 目录");
    expect(filledPill.className).toContain("border-amber-500/30");
    expect(collagePill.textContent).toBe("5 个文件");
    expect(collagePill.className).toContain("border-amber-500/30");
  });

  it("orders player Settings menu with 画质 first and 画面比例 / 画面翻转 last, suppresses mobile long-press context menu, and touch-scrolls rotated Web Fullscreen settings", async () => {
    const vid: FileEntry = {
      ...sampleActiveFile,
      id: "vid-ux-1",
      name: "movie.mp4",
      kind: "video",
      mime_type: "video/mp4",
    };
    mockVaultApi.getStreamUrl.mockResolvedValue("http://127.0.0.1:50000/stream/vid-ux-1");
    mockVaultApi.getVideoQualities.mockResolvedValue({
      width: 1920,
      height: 1080,
      duration_secs: 120,
      encoder: "libx264",
      options: [
        { id: "original", label: "原画 1080P", width: 1920, height: 1080, bitrate_kbps: 5000, is_original: true },
        { id: "720p", label: "720P", width: 1280, height: 720, bitrate_kbps: 2200, is_original: false },
      ],
    });

    renderWithDialog(
      <PreviewModal
        file={vid}
        siblings={[vid]}
        isDesktop={false}
        readOnly={false}
        onClose={vi.fn()}
        onSelectFile={vi.fn()}
        onFileUpdated={vi.fn()}
      />
    );

    // 1. Wait for qualities to mount into Artplayer settings and verify exact menu order:
    //    画质 (first) ... 画面比例 & 画面翻转 (last two!)
    await waitFor(() => {
      const items = Array.from(
        document.querySelectorAll(".art-settings .art-setting-panel.art-current .art-setting-item")
      ).map((el) => el.getAttribute("data-name"));
      expect(items[0]).toBe("rvQualitySetting");
      expect(items[items.length - 2]).toBe("aspect-ratio");
      expect(items[items.length - 1]).toBe("flip");
    });

    const playerEl = document.querySelector(".art-video-player") as HTMLElement;
    const settingEl = document.querySelector(".art-settings") as HTMLElement;

    // 2. Desktop mouse right-click opens custom stats/loop menu cleanly
    fireEvent.contextMenu(playerEl, { clientX: 120, clientY: 120 });
    expect(await screen.findByTestId("video-context-menu")).toBeInTheDocument();
    fireEvent.mouseDown(document);
    await waitFor(() => expect(screen.queryByTestId("video-context-menu")).not.toBeInTheDocument());

    // 3. Touch long-press (touchstart -> contextmenu) MUST NOT open stats/loop menu!
    fireEvent.touchStart(playerEl, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.contextMenu(playerEl, { clientX: 100, clientY: 100 });
    expect(screen.queryByTestId("video-context-menu")).not.toBeInTheDocument();

    // 4. Rotated Web Fullscreen touch drag on `.art-settings` scrolls scrollTop cleanly!
    Object.defineProperty(settingEl, "scrollHeight", { configurable: true, value: 320 });
    Object.defineProperty(settingEl, "clientHeight", { configurable: true, value: 180 });
    settingEl.scrollTop = 0;

    // Simulate entering Web Fullscreen in portrait with landscape video (rotated 90deg)
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
    const webFsBtn = document.querySelector(".art-control-fullscreenWeb") as HTMLElement | null;
    if (webFsBtn) fireEvent.click(webFsBtn);

    fireEvent.touchStart(settingEl, { touches: [{ clientX: 150, clientY: 200 }] });
    fireEvent.touchMove(settingEl, { touches: [{ clientX: 150, clientY: 140 }] });
    fireEvent.touchEnd(settingEl, { changedTouches: [{ clientX: 150, clientY: 140 }] });
    expect(settingEl.scrollTop).toBeGreaterThan(0);

    Object.defineProperty(window, "innerWidth", { configurable: true, value: origW });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: origH });
  });

  it("displays detailed LAN session info in SettingsPage and supports kicking a single session", async () => {
    const user = userEvent.setup();
    const sessPhone = {
      session_id: "S-AAA11111",
      client_ip: "192.168.1.21",
      user_agent: "Mozilla/5.0 (Linux; Android 14) Chrome/126 Mobile",
      device_label: "Android 手机 · Chrome",
      device_kind: "mobile",
      auth_mode: "HTTPS Cookie",
      created_at: "2026-12-16T00:30:00Z",
      last_seen_at: "2026-12-16T00:31:00Z",
      last_seen_secs_ago: 4,
      request_count: 19,
    };
    const sessPc = {
      session_id: "S-BBB22222",
      client_ip: "192.168.1.35",
      user_agent: "Mozilla/5.0 (Windows NT 10.0) Edg/126",
      device_label: "Windows · Edge",
      device_kind: "desktop",
      auth_mode: "Bearer 令牌",
      created_at: "2026-12-16T00:20:00Z",
      last_seen_at: "2026-12-16T00:29:00Z",
      last_seen_secs_ago: 95,
      request_count: 7,
    };
    mockVaultApi.getLanStatus.mockResolvedValue({
      running: true,
      port: 8443,
      urls: ["https://192.168.1.15:8443"],
      cert_fingerprint_sha256: "FF:EE:DD",
      read_only: false,
      allow_lan_unlock: false,
      active_sessions: 2,
      sessions: [sessPhone, sessPc],
    });
    mockVaultApi.revokeLanSession.mockResolvedValue({
      running: true,
      port: 8443,
      urls: ["https://192.168.1.15:8443"],
      cert_fingerprint_sha256: "FF:EE:DD",
      read_only: false,
      allow_lan_unlock: false,
      active_sessions: 1,
      sessions: [sessPc],
    });

    renderWithDialog(
      <TestSettings
        status={makeUnlockedStatus()}
        themeMode="system"
        initialTab="lan"
        onThemeChange={vi.fn()}
        onStatusUpdated={vi.fn()}
      />
    );

    expect(await screen.findByText("Android 手机 · Chrome")).toBeInTheDocument();
    expect(screen.getByText("192.168.1.21")).toBeInTheDocument();
    expect(screen.getByText("19 次请求")).toBeInTheDocument();
    expect(screen.getByText("Windows · Edge")).toBeInTheDocument();
    expect(screen.getByText("192.168.1.35")).toBeInTheDocument();

    // Kick ONLY the phone session
    await user.click(screen.getByRole("button", { name: "踢出会话 S-AAA11111" }));
    await waitFor(() => {
      expect(mockVaultApi.revokeLanSession).toHaveBeenCalledWith("S-AAA11111");
      expect(screen.queryByTestId("lan-session-row-S-AAA11111")).not.toBeInTheDocument();
      expect(screen.getByTestId("lan-session-row-S-BBB22222")).toBeInTheDocument();
    });
  });

  it("prioritizes real Wi-Fi LAN endpoint with adapter badge and folds virtual/VPN/loopback endpoints by default", async () => {
    const user = userEvent.setup();
    mockVaultApi.getLanStatus.mockResolvedValue({
      running: true,
      port: 8443,
      urls: [
        "https://192.168.1.15:8443",
        "https://172.19.0.1:8443",
        "https://172.17.160.1:8443",
        "https://192.168.153.1:8443",
        "https://127.0.0.1:8443",
      ],
      endpoints: [
        {
          url: "https://192.168.1.15:8443",
          ip: "192.168.1.15",
          interface_name: "WLAN",
          kind: "lan",
          label: "Wi-Fi",
          recommended: true,
        },
        {
          url: "https://172.19.0.1:8443",
          ip: "172.19.0.1",
          interface_name: "ZibVPN-Tun",
          kind: "vpn",
          label: "VPN / 代理",
          recommended: false,
        },
        {
          url: "https://172.17.160.1:8443",
          ip: "172.17.160.1",
          interface_name: "vEthernet (Default Switch)",
          kind: "virtual",
          label: "Hyper-V / WSL",
          recommended: false,
        },
        {
          url: "https://192.168.153.1:8443",
          ip: "192.168.153.1",
          interface_name: "VMware Network Adapter VMnet1",
          kind: "virtual",
          label: "VMware 虚拟网卡",
          recommended: false,
        },
        {
          url: "https://127.0.0.1:8443",
          ip: "127.0.0.1",
          interface_name: "Loopback",
          kind: "loopback",
          label: "本机回环",
          recommended: false,
        },
      ],
      cert_fingerprint_sha256: "AA:BB:CC",
      read_only: false,
      allow_lan_unlock: false,
      active_sessions: 0,
      sessions: [],
    });
    mockVaultApi.list.mockResolvedValue(makeListing());
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    const sidebar = document.querySelector("aside")!;
    await user.click(within(sidebar).getByTestId("sidebar-webui-status"));

    // Primary physical Wi-Fi LAN endpoint is immediately visible with 推荐 & Wi-Fi · WLAN
    const primary = await screen.findByTestId("lan-primary-endpoint");
    expect(primary).toHaveTextContent("https://192.168.1.15:8443");
    expect(primary).toHaveTextContent("推荐");
    expect(primary).toHaveTextContent("Wi-Fi · WLAN");

    // Virtual / VPN / Loopback endpoints are folded by default
    expect(screen.queryByTestId("lan-secondary-endpoints-list")).not.toBeInTheDocument();
    expect(screen.queryByText("https://172.19.0.1:8443")).not.toBeInTheDocument();

    const toggle = screen.getByTestId("lan-other-endpoints-toggle");
    expect(toggle).toHaveTextContent("其他虚拟网卡 / 本机地址 (4)");

    // Expand secondary endpoints -> all 4 appear with clear labels
    await user.click(toggle);
    const secondaryList = await screen.findByTestId("lan-secondary-endpoints-list");
    expect(secondaryList).toHaveTextContent("https://172.19.0.1:8443");
    expect(secondaryList).toHaveTextContent("VPN / 代理 · ZibVPN-Tun");
    expect(secondaryList).toHaveTextContent("Hyper-V / WSL · vEthernet (Default Switch)");
    expect(secondaryList).toHaveTextContent("VMware 虚拟网卡 · VMware Network Adapter VMnet1");
    expect(secondaryList).toHaveTextContent("本机回环 · Loopback");

    // Switch to "关于" tab -> renders software version, runtime, crypto & media engine info cleanly
    await user.click(screen.getByRole("tab", { name: /关于/ }));
    const aboutPanel = await screen.findByTestId("settings-about-panel");
    expect(within(aboutPanel).getByTestId("about-version-badge")).toHaveTextContent(/^v\d+\.\d+\.\d+/);
    expect(aboutPanel).toHaveTextContent("RustVault");
    expect(aboutPanel).toHaveTextContent("XChaCha20-Poly1305");
    expect(aboutPanel).toHaveTextContent("Liricle");
    expect(aboutPanel).toHaveTextContent("MIT License");
  });

  const openUpdates = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole("button", {name: "设置"}));
    await user.click(await screen.findByRole("tab", {name: /关于/}));
    return within(await screen.findByTestId("software-update"));
  };

  it("keeps software updates manual by default and persists the opt-in independently", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    const card = await openUpdates(user);
    const auto = card.getByRole("checkbox", { name: "启动时检查更新" });
    expect(auto).not.toBeChecked();
    expect(mockVaultApi.checkSoftwareUpdate).not.toHaveBeenCalled();
    await user.click(auto);
    expect(mockVaultApi.updateAppBehaviorSettings).toHaveBeenCalledWith({ check_updates: true });
    await user.click(card.getByRole("button", { name: "检查更新" }));
    expect(mockVaultApi.checkSoftwareUpdate).toHaveBeenCalledWith(false);
    expect(await card.findByText("已是最新版本")).toBeVisible();
    await user.click(card.getByRole("button", { name: /GitHub/ }));
    expect(mockVaultApi.openSoftwareReleases).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("tab", { name: "常规" }));
    await user.click(screen.getByRole("tab", { name: "关于" }));
    expect(screen.getByRole("checkbox", { name: "启动时检查更新" })).toBeChecked();
    expect(mockVaultApi.checkSoftwareUpdate).toHaveBeenCalledTimes(1);
    expect(mockVaultApi.downloadSoftwareUpdate).not.toHaveBeenCalled();
  });

  it.each([true, false])("checks software updates once and requires confirmation after verification (portable=%s)", async portable => {
    const user = userEvent.setup();
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus({ portable, check_updates: true }));
    mockVaultApi.checkSoftwareUpdate.mockResolvedValueOnce({ version: "1.2.3", size: 1024 });
    let finish!: () => void;
    mockVaultApi.downloadSoftwareUpdate.mockImplementationOnce((_v: string, progress: (n: number) => void) => {
      progress(512);
      return new Promise<void>(done => { finish = done; });
    });
    renderWithDialog(<App />);
    const card = await openUpdates(user);
    expect(mockVaultApi.checkSoftwareUpdate).toHaveBeenCalledWith(true);
    expect(mockVaultApi.downloadSoftwareUpdate).not.toHaveBeenCalled();
    await user.click(card.getByRole("button", { name: "下载更新" }));
    expect(card.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
    await user.click(screen.getByRole("tab", { name: "常规" }));
    await act(async () => finish());
    await user.click(screen.getByRole("tab", { name: /关于/ }));
    expect(mockVaultApi.checkSoftwareUpdate).toHaveBeenCalledTimes(1);
    const name = portable ? "更新并重启" : "退出并安装";
    const action = await screen.findByRole("button", { name });
    await user.click(action);
    const dialog = within(await screen.findByRole("dialog", { name: /1\.2\.3/ }));
    expect(dialog.getByText(portable ? /Data/ : /安装程序/)).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "取消" }));
    expect(mockVaultApi.installSoftwareUpdate).not.toHaveBeenCalled();
    await user.click(action);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name }));
    expect(mockVaultApi.installSoftwareUpdate).toHaveBeenCalledWith("1.2.3");
  });

  it("stops software updates on invalid signatures and ignores late progress after cancellation", async () => {
    const user = userEvent.setup();
    mockVaultApi.checkSoftwareUpdate.mockResolvedValue({ version: "1.2.3", size: 500 });
    let finish!: () => void;
    let progress!: (n: number) => void;
    mockVaultApi.downloadSoftwareUpdate.mockImplementationOnce((_v: string, report: typeof progress) => {
      progress = report;
      return new Promise<void>(done => { finish = done; });
    }).mockRejectedValueOnce("signature");
    renderWithDialog(<App />);
    const card = await openUpdates(user);
    await user.click(card.getByRole("button", { name: "检查更新" }));
    await user.click(card.getByRole("button", { name: "下载更新" }));
    await user.click(card.getByRole("button", { name: "取消" }));
    expect(mockVaultApi.cancelSoftwareUpdate).toHaveBeenCalledOnce();
    await act(async () => { progress(500); finish(); });
    expect(card.queryByRole("progressbar")).toBeNull();
    await user.click(card.getByRole("button", { name: "检查更新" }));
    await user.click(card.getByRole("button", { name: "下载更新" }));
    expect(await card.findByRole("alert")).toHaveTextContent(/签名/);
    expect(mockVaultApi.installSoftwareUpdate).not.toHaveBeenCalled();
    expect(card.queryByText("退出并安装")).toBeNull();
  });

  it("shows a single stopped WebUI status alongside capacity and lock controls", async () => {
    mockVaultApi.getLanStatus.mockResolvedValue(defaultLanOff);
    mockVaultApi.list.mockResolvedValue(makeListing());
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    const sidebar = document.querySelector("aside")!;
    const webuiCard = within(sidebar).getByTestId("sidebar-webui-status");
    expect(webuiCard).toHaveAccessibleName("WebUI 服务未启动");
    expect(webuiCard).toHaveTextContent(/^WebUI\s*已停止$/);
    expect(within(sidebar).getByText("已加密容量")).toBeVisible();
    expect(within(sidebar).getByText("自动锁定")).toBeVisible();
    expect(within(sidebar).getByRole("button", { name: "立即锁定" })).toBeEnabled();
    const settingsBtn = within(sidebar).getByRole("button", { name: /^设置$/ });
    expect(settingsBtn.textContent).toBe("设置");
  });

  it("keeps deep AEAD health checks running outside Settings and opens the report from a different tab", async () => {
    const user = userEvent.setup();
    let emitProgress: ((p: {
      deep: boolean;
      phase: string;
      current_name: string;
      completed_files: number;
      total_files: number;
      processed_bytes: number;
      total_bytes: number;
      corrupt_count: number;
    }) => void) | null = null;
    let resolveHealth!: (r: {
      total_indexed_files: number;
      healthy_files: number;
      missing_or_corrupt_files: string[];
      salvaged_files: number;
      meta_backup_ok: boolean;
      index_backup_count: number;
      index_backup_up_to_date: boolean;
      backup_warnings: string[];
      deep_verified: boolean;
    }) => void;

    mockVaultApi.onHealthCheckProgress.mockImplementation(async (cb) => {
      emitProgress = cb;
      return () => {
        emitProgress = null;
      };
    });
    mockVaultApi.verifyAndSalvageVault.mockImplementation(
      () =>
        new Promise((res) => {
          resolveHealth = res;
        })
    );
    mockVaultApi.list.mockResolvedValue(makeListing());

    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    // Open Settings -> 安全与恢复 -> start 完整逐块校验 (AEAD)
    const sidebar = document.querySelector("aside")!;
    await user.click(within(sidebar).getByRole("button", { name: /^设置$/ }));
    await user.click(await screen.findByRole("tab", { name: /安全与恢复/ }));
    await user.click(screen.getByRole("button", { name: "完整逐块校验 (AEAD)" }));

    expect(await screen.findByTestId("settings-health-progress")).toBeInTheDocument();
    await waitFor(() => expect(emitProgress).toBeTypeOf("function"));

    // The security page already displays progress. Avoid a second banner.
    act(() => {
      emitProgress!({
        deep: true,
        phase: "verifying",
        current_name: "4k_movie.mp4",
        completed_files: 800,
        total_files: 2000,
        processed_bytes: 15 * 1024 * 1024 * 1024,
        total_bytes: 30 * 1024 * 1024 * 1024,
        corrupt_count: 0,
      });
    });
    expect(screen.getByTestId("settings-health-progress").textContent).toContain("50.0%");
    expect(screen.getByTestId("settings-health-progress").textContent).toContain("800 / 2000");
    expect(screen.getByTestId("settings-health-progress").textContent).toContain("4k_movie.mp4");

    expect(screen.queryByTestId("bg-health-check-banner")).toBeNull();
    await user.click(within(sidebar).getByRole("button", { name: /^全部文件/ }));
    await waitFor(() =>
      expect(screen.queryByTestId("settings-health-progress")).not.toBeInTheDocument()
    );
    const bgBanner = screen.getByTestId("bg-health-check-banner");
    expect(bgBanner.textContent).toContain("50.0%");
    expect(bgBanner.textContent).toContain("800/2000");

    // The file list shows live progress while the task runs in the background.
    act(() => {
      emitProgress!({
        deep: true,
        phase: "verifying",
        current_name: "final_clip.mkv",
        completed_files: 1600,
        total_files: 2000,
        processed_bytes: 24 * 1024 * 1024 * 1024,
        total_bytes: 30 * 1024 * 1024 * 1024,
        corrupt_count: 0,
      });
    });
    expect(screen.getByTestId("bg-health-check-banner").textContent).toContain("80.0%");

    await user.click(within(bgBanner).getByRole("button", { name: "查看详情" }));
    expect(screen.getByRole("tab", { name: "安全与恢复", selected: true })).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "关于" }));
    // If the job finishes on another tab, the toast should link directly to its report.
    await act(async () => {
      resolveHealth({
        total_indexed_files: 2000,
        healthy_files: 2000,
        missing_or_corrupt_files: [],
        salvaged_files: 0,
        meta_backup_ok: true,
        index_backup_count: 3,
        index_backup_up_to_date: true,
        backup_warnings: [],
        deep_verified: true,
      });
    });

    await waitFor(() =>
      expect(screen.queryByTestId("bg-health-check-banner")).not.toBeInTheDocument()
    );
    const viewReportBtn = await screen.findByRole("button", { name: "查看报告" });
    await user.click(viewReportBtn);
    expect(screen.getByRole("tab", { name: "安全与恢复", selected: true })).toBeInTheDocument();
    expect(await screen.findByText("2000 / 2000 正常")).toBeInTheDocument();
  });
});

// =========================================================================
// 21. WebUI Privacy-Safe Opaque Hash Routing, Refresh Restore & Mobile Back
// =========================================================================
describe("WebUI privacy-safe opaque hash routing, refresh restoration & mobile Back", () => {
  const secretFolder: FolderEntry = {
    id: "fld_opaque_99",
    parent_id: null,
    name: "极密家庭录像库",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    deleted_at: null,
  };

  const secretVideo1: FileEntry = {
    id: "vid_opaque_01",
    folder_id: "fld_opaque_99",
    blob_id: "blob_v1",
    thumb_blob_id: null,
    name: "私密旅行视频01.mp4",
    mime_type: "video/mp4",
    kind: "video",
    size: 8 * 1024 * 1024,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-03T00:00:00Z",
    tags: [],
    deleted_at: null,
  };

  const secretVideo2: FileEntry = {
    id: "vid_opaque_02",
    folder_id: "fld_opaque_99",
    blob_id: "blob_v2",
    thumb_blob_id: null,
    name: "私密旅行视频02.mp4",
    mime_type: "video/mp4",
    kind: "video",
    size: 12 * 1024 * 1024,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    tags: [],
    deleted_at: null,
  };

  const secretNote: FileEntry = {
    id: "txt_opaque_01",
    folder_id: null,
    blob_id: "blob_txt1",
    thumb_blob_id: null,
    name: "核心口令备忘.txt",
    mime_type: "text/plain",
    kind: "text",
    size: 128,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-03T00:00:00Z",
    tags: [],
    deleted_at: null,
  };

  const setupWebUiMocks = () => {
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue({
      unlocked: true,
      authenticated: true,
      allow_lan_unlock: true,
      read_only: false,
      idle_remaining_secs: 600,
      state: "unlocked",
    });
    mockVaultApi.logoutLan.mockResolvedValue(undefined);
    mockVaultApi.getStreamUrl.mockImplementation(async (id: string) => `https://lan.local/api/files/${id}/stream`);
    mockVaultApi.getVideoQualities.mockResolvedValue({
      width: 1920,
      height: 1080,
      duration_secs: 120,
      options: [{ id: "original", label: "原画 (1080p)", width: 1920, height: 1080 }],
    });
    mockVaultApi.readTextFileWithMeta.mockResolvedValue({
      content: "原始内容",
      encoding: "UTF-8",
      editable: true,
      lossy: false,
    });
    mockVaultApi.list.mockImplementation(async (folderId?: string | null) => {
      if (folderId === "fld_opaque_99") {
        return {
          folders: [],
          files: [secretVideo1, secretVideo2],
          all_folders: [secretFolder],
          stats: makeUnlockedStatus().stats!,
        };
      }
      return {
        folders: [secretFolder],
        files: [secretNote],
        all_folders: [secretFolder],
        stats: makeUnlockedStatus().stats!,
      };
    });
  };

  beforeEach(() => {
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("serializes and parses opaque routes strictly without leaking plaintext or invalid IDs", () => {
    const deep = {
      ...ROOT_WEB_ROUTE,
      folderId: "fld_opaque_99",
      previewFileId: "vid_opaque_01",
    };
    const hash = serializeWebRouteHash(deep);
    expect(hash).toBe("#/f/fld_opaque_99?p=vid_opaque_01");
    expect(parseWebRouteHash(hash)).toEqual(deep);

    // Reject plaintext Chinese names, spaces, path traversal, and invalid kinds
    expect(parseWebRouteHash("#/f/极密文件夹?p=../etc/passwd")).toEqual(ROOT_WEB_ROUTE);
    expect(parseWebRouteHash("#/k/invalid_kind?i=bad id")).toEqual(ROOT_WEB_ROUTE);
    expect(
      serializeWebRouteHash({
        ...ROOT_WEB_ROUTE,
        folderId: "我的机密目录",
        previewFileId: "机密.mp4",
      })
    ).toBe("");

    // Seed chain gives Root -> Folder -> Preview so Back never exits to New Tab on direct refresh
    const chain = buildSeedHistoryChain(deep);
    expect(chain).toHaveLength(3);
    expect(chain[0]).toEqual(ROOT_WEB_ROUTE);
    expect(chain[1].folderId).toBe("fld_opaque_99");
    expect(chain[1].previewFileId).toBeNull();
    expect(chain[2].previewFileId).toBe("vid_opaque_01");

    // Sibling preview switch helper
    expect(
      isSamePreviewSiblingSwitch(deep, { ...deep, previewFileId: "vid_opaque_02" })
    ).toBe(true);
    expect(
      isSamePreviewSiblingSwitch(deep, { ...deep, overlay: "preview-info" })
    ).toBe(false);
  });

  it("puts File tools in browser history and replaces the active tool without leaking file identifiers", async () => {
    const user = userEvent.setup();
    setupWebUiMocks();
    const route = { ...ROOT_WEB_ROUTE, tool: "duplicates" as const };
    expect(serializeWebRouteHash({ ...route, previewFileId: "secret", folderId: "private" })).toBe("#/tools/duplicates");
    expect(parseWebRouteHash("#/tools/duplicates?p=secret")).toEqual(route);
    expect(parseWebRouteHash("#/tools/not-valid")).toEqual(ROOT_WEB_ROUTE);
    expect(buildSeedHistoryChain(route)).toEqual([ROOT_WEB_ROUTE, route]);
    renderWithDialog(<App />);
    await user.click(await screen.findByText("极密家庭录像库"));
    await screen.findByTitle("私密旅行视频01.mp4");
    expect(screen.queryByRole("button", { name: "设置" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "文件工具" }));
    const tools = within(await screen.findByRole("main", { name: "文件工具" }));
    await user.click(await tools.findByRole("tab", { name: "重复文件" }));
    await waitFor(() => expect(location.hash).toBe("#/tools/duplicates"));
    await act(async () => window.history.back());
    await screen.findByTitle("私密旅行视频01.mp4");
    expect(location.hash).toBe("#/f/fld_opaque_99");
    await act(async () => window.history.forward());
    await screen.findByRole("tab", { name: "重复文件", selected: true });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("syncs opaque hash on navigation and unwinds Details -> Preview -> Folder -> Root via browser Back", async () => {
    const user = userEvent.setup();
    setupWebUiMocks();
    renderWithDialog(<App />);

    await screen.findByText("极密家庭录像库");
    expect(window.location.hash).toBe("");

    // 1. Enter folder -> hash contains ONLY opaque folder ID, never plaintext name
    await user.click(screen.getByText("极密家庭录像库"));
    await screen.findByTitle("私密旅行视频01.mp4");
    await waitFor(() => {
      expect(window.location.hash).toBe("#/f/fld_opaque_99");
    });
    expect(decodeURIComponent(window.location.href)).not.toContain("极密");

    // 2. Open video preview -> hash appends ?p=<opaque_id>
    await user.click(screen.getByTitle("私密旅行视频01.mp4"));
    await screen.findByRole("button", { name: "详情" });
    await waitFor(() => {
      expect(window.location.hash).toBe("#/f/fld_opaque_99?p=vid_opaque_01");
    });
    expect(decodeURIComponent(window.location.href)).not.toContain("私密旅行");

    // 3. Switch to next sibling video -> replaces history entry (not stacking duplicates)
    await user.click(screen.getByTitle("下一个"));
    await waitFor(() => {
      expect(window.location.hash).toBe("#/f/fld_opaque_99?p=vid_opaque_02");
    });

    // 4. Open Preview Details drawer -> pushes overlay entry
    await user.click(screen.getByRole("button", { name: "详情" }));
    await screen.findByLabelText("文件详细信息侧栏");

    // 5. Back #1 -> closes Details drawer while keeping PreviewModal open
    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(screen.queryByLabelText("文件详细信息侧栏")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "详情" })).toBeInTheDocument();

    // 6. Back #2 -> closes PreviewModal in ONE step (even after sibling switch) back to folder
    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "详情" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/f/fld_opaque_99");
    });
    expect(screen.getByTitle("私密旅行视频01.mp4")).toBeInTheDocument();

    // 7. Back #3 -> leaves folder back to Root All Files
    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(window.location.hash).toBe("");
      expect(screen.getByText("极密家庭录像库")).toBeInTheDocument();
    });
  });

  it("restores folder and open video preview on WebUI page refresh with seeded Back chain", async () => {
    setupWebUiMocks();
    // Simulate refreshing the browser directly while watching vid_opaque_01 inside fld_opaque_99
    window.history.replaceState(null, "", "/#/f/fld_opaque_99?p=vid_opaque_01");

    renderWithDialog(<App />);

    // PreviewModal automatically re-opens on the exact video without wasting a root list call
    await screen.findByRole("button", { name: "详情" });
    expect(mockVaultApi.list).toHaveBeenCalledWith("fld_opaque_99", null, "");
    expect(window.location.hash).toBe("#/f/fld_opaque_99?p=vid_opaque_01");

    // Seeded Back #1 closes preview and stays in folder
    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "详情" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/f/fld_opaque_99");
    });

    // Seeded Back #2 navigates up from folder to Root instead of leaving WebUI
    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(window.location.hash).toBe("");
      expect(screen.getByText("极密家庭录像库")).toBeInTheDocument();
    });
  });

  it("guards unsaved text edits on Back navigation and scrubs URL hash on logout", async () => {
    const user = userEvent.setup();
    setupWebUiMocks();
    renderWithDialog(<App />);

    // Open text file and edit it so draft is dirty
    await screen.findByTitle("核心口令备忘.txt");
    await user.click(screen.getByTitle("核心口令备忘.txt"));
    const editModeBtn = await screen.findByRole("button", { name: "编辑" });
    await user.click(editModeBtn);
    const textarea = await screen.findByDisplayValue("原始内容");
    await user.type(textarea, "新增未保存内容");

    await waitFor(() => {
      expect(window.location.hash).toBe("#/?p=txt_opaque_01");
    });

    // Back triggers confirm guard instead of silently discarding edits
    act(() => {
      window.history.back();
    });
    expect(await screen.findByText("放弃未保存的文本修改？")).toBeInTheDocument();

    // Cancel keeps editor open with unsaved text intact
    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(screen.queryByText("放弃未保存的文本修改？")).not.toBeInTheDocument();
    });
    expect(screen.getByDisplayValue("原始内容新增未保存内容")).toBeInTheDocument();

    // Back again and confirm discard closes preview cleanly
    act(() => {
      window.history.back();
    });
    expect(await screen.findByText("放弃未保存的文本修改？")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "放弃并返回" }));
    await waitFor(() => {
      expect(screen.queryByDisplayValue("原始内容新增未保存内容")).not.toBeInTheDocument();
      expect(window.location.hash).toBe("");
    });

    // Enter folder then logout -> hash must be scrubbed immediately
    await user.click(screen.getByText("极密家庭录像库"));
    await waitFor(() => {
      expect(window.location.hash).toBe("#/f/fld_opaque_99");
    });

    mockVaultApi.getLanAuthStatus.mockResolvedValue({
      unlocked: true,
      authenticated: false,
      allow_lan_unlock: true,
      read_only: false,
      idle_remaining_secs: 600,
      state: "unlocked",
    });
    const logoutBtn = screen.getByRole("button", { name: /退出登录/ });
    await user.click(logoutBtn);
    await waitFor(() => {
      expect(window.location.hash).toBe("");
    });
  });

  it("includes mobile pull-to-refresh overscroll guards in index.css", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../index.css"), "utf8");
    expect(css).toContain("overscroll-behavior-y: none");
    expect(css).toContain("overscroll-behavior: contain");
  });
});

// =========================================================================
// 22. Music Player (Liricle Lyrics Sync, Album Cover, Global Loop & Mobile UI)
// =========================================================================
describe("22. Music Player: Liricle lyrics sync, album cover, global play mode & mobile view", () => {
  const track1: FileEntry = {
    id: "aud-1",
    folder_id: null,
    blob_id: "blob-aud-1",
    thumb_blob_id: "thumb-aud-1",
    name: "周杰伦 - 晴天.flac",
    mime_type: "audio/flac",
    kind: "audio",
    size: 32 * 1024 * 1024,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-03T00:00:00Z",
    tags: [],
    deleted_at: null,
  };

  const track2: FileEntry = {
    id: "aud-2",
    folder_id: null,
    blob_id: "blob-aud-2",
    thumb_blob_id: null,
    name: "夜曲.mp3",
    mime_type: "audio/mpeg",
    kind: "audio",
    size: 8 * 1024 * 1024,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    tags: [],
    deleted_at: null,
  };

  it("normalizes varied LRC timestamps and groups bilingual same-timestamp cues", () => {
    const normalized = normalizeLrcTimestamps("[0:5.3] Hello\n[00:12:34] World\n[1:02] End");
    expect(normalized).toContain("[00:05.30] Hello");
    expect(normalized).toContain("[00:12.34] World");
    expect(normalized).toContain("[01:02.00] End");

    const grouped = groupLiricleLines([
      { time: 1.5, text: "Hello world" },
      { time: 1.5, text: "你好世界" },
      { time: 5.0, text: "Next line" },
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0].text).toBe("Hello world");
    expect(grouped[0].translations).toEqual(["你好世界"]);
    expect(grouped[0].rawLineIndices).toEqual([0, 1]);
  });

  it("renders cover, quality badge, bilingual liricle sync, click-to-seek, global single-loop persistence, mobile tabs & playlist sheet", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      folders: [],
      files: [track1, track2],
      all_folders: [],
      stats: makeUnlockedStatus().stats!,
    });
    mockVaultApi.getStreamUrl.mockImplementation(
      async (id: string) => `http://127.0.0.1:9999/local/files/${id}/stream?ticket=t`
    );
    mockVaultApi.getAudioCoverUrl.mockImplementation(
      async (id: string) => `http://127.0.0.1:9999/local/files/${id}/cover?ticket=t`
    );
    mockVaultApi.getThumbUrl.mockImplementation(
      async (id: string) => `http://127.0.0.1:9999/local/files/${id}/thumb?ticket=t`
    );
    mockVaultApi.getAudioMeta.mockImplementation(async (id: string) => {
      if (id === "aud-1") {
        return {
          title: "晴天",
          artist: "周杰伦",
          album: "叶惠美",
          duration_secs: 269,
          sample_rate_hz: 96000,
          bit_depth: 24,
          bitrate_bps: 3100000,
          codec: "FLAC",
          has_cover: true,
          cover_source: "embedded",
          lyrics:
            "[00:01.00] 故事的小黄花\n[00:01.00] Little yellow flower\n[00:10.50] 从出生那年就飘着\n[00:20.00] 童年的荡秋千",
          lyrics_source: "lrc_file",
          lyrics_file_name: "周杰伦 - 晴天.lrc",
        };
      }
      return {
        title: "夜曲",
        artist: "周杰伦",
        album: "十一月的萧邦",
        duration_secs: 226,
        sample_rate_hz: 44100,
        bit_depth: null,
        bitrate_bps: 320000,
        codec: "MP3",
        has_cover: false,
        cover_source: null,
        lyrics: null,
        lyrics_source: null,
        lyrics_file_name: null,
      };
    });

    // Stub navigator.mediaSession to verify metadata set & cleanup on close
    const mockMediaSession = {
      metadata: null as unknown,
      playbackState: "none",
      setActionHandler: vi.fn(),
      setPositionState: vi.fn(),
    };
    const origMediaSession = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
    Object.defineProperty(navigator, "mediaSession", {
      configurable: true,
      value: mockMediaSession,
    });

    try {
      renderWithDialog(<App />);
      await screen.findByTitle("周杰伦 - 晴天.flac");

      // Open track 1 in MusicPlayer
      await user.click(screen.getByTitle("周杰伦 - 晴天.flac"));
      const player = await screen.findByTestId("music-player");

      // Verify cover, metadata, quality badge & bilingual synced lyrics loaded
      expect(await within(player).findByTestId("music-quality-badge")).toHaveTextContent(
        "FLAC · 24-bit / 96 kHz"
      );
      expect(within(player).getByTestId("music-track-title")).toHaveTextContent("晴天");
      const desktopLyrics = await within(player).findByTestId("desktop-lyrics-panel");
      expect(within(desktopLyrics).getByText("故事的小黄花")).toBeInTheDocument();
      expect(within(desktopLyrics).getByText("Little yellow flower")).toBeInTheDocument();
      expect(within(desktopLyrics).getByText("从出生那年就飘着")).toBeInTheDocument();

      // Verify audio cover image URL applied
      await waitFor(() => {
        const imgs = player.querySelectorAll<HTMLImageElement>('img[alt="晴天"]');
        expect(imgs.length).toBeGreaterThan(0);
        expect(imgs[0].src).toContain("/cover");
      });

      // Simulate audio time advancing to 11.0s -> cue #1 ("从出生那年就飘着") becomes active
      const audioEl = player.querySelector("audio") as HTMLAudioElement;
      expect(audioEl).toBeTruthy();
      Object.defineProperty(audioEl, "duration", { configurable: true, value: 269 });
      audioEl.currentTime = 11.0;
      fireEvent.timeUpdate(audioEl);

      await waitFor(() => {
        const cue1 = desktopLyrics.querySelector('[data-lyric-cue="1"]');
        expect(cue1?.getAttribute("data-active")).toBe("true");
      });

      // Clicking cue #2 ("童年的荡秋千") seeks audio element to 20.0s!
      await user.click(within(desktopLyrics).getByText("童年的荡秋千"));
      expect(audioEl.currentTime).toBeCloseTo(20.0, 1);

      // Mobile / Narrow view toggle: icon-only switcher (zero text!), rounded-full mini-lyric pill, SAME persistent cover DOM node + sliding pill thumb + full lyrics!
      const mobileCoverBefore = within(player).getByTestId("mobile-cover-frame");
      const mobileThumb = within(player).getByTestId("mobile-view-pill-thumb");
      expect(mobileThumb.style.transform).toContain("translate3d(0%");
      const mobileTabs = within(player).getByRole("tablist", { name: "音乐视图切换" });
      const mobileTabCover = within(mobileTabs).getByRole("tab", { name: "封面" });
      const mobileTabLyrics = within(mobileTabs).getByRole("tab", { name: "歌词" });
      expect(mobileTabCover.textContent?.trim()).toBe("");
      expect(mobileTabLyrics.textContent?.trim()).toBe("");
      expect(mobileTabCover.querySelector("svg")).not.toBeNull();
      expect(mobileTabLyrics.querySelector("svg")).not.toBeNull();
      expect(within(player).getByTestId("mobile-mini-lyrics").className).toContain("rounded-full");
      await user.click(mobileTabLyrics);
      expect(await within(player).findByTestId("mobile-lyrics-panel")).toBeInTheDocument();
      expect(within(player).getByTestId("mobile-cover-frame")).toBe(mobileCoverBefore);
      expect(mobileThumb.style.transform).toContain("translate3d(100%");

      // Switch global play mode: list-loop -> single-loop -> shuffle -> uniform 4-char label & fixed width (zero layout shift!)
      const modeBtn = within(player).getByTestId("music-play-mode-btn");
      expect(modeBtn).toHaveAttribute("aria-label", "播放模式：列表循环");
      expect(modeBtn.textContent).toContain("列表循环");
      expect(audioEl.loop).toBe(false);

      await user.click(modeBtn);
      expect(modeBtn).toHaveAttribute("aria-label", "播放模式：单曲循环");
      expect(modeBtn.textContent).toContain("单曲循环");
      expect(audioEl.loop).toBe(true);

      // External playbackRate change (e.g. browser speed extension) syncs button label accurately & cycleSpeed steps cleanly
      const speedBtn = within(player).getByTestId("music-speed-btn");
      expect(speedBtn.textContent).toBe("1x");
      audioEl.playbackRate = 0.75;
      fireEvent.rateChange(audioEl);
      expect(speedBtn.textContent).toBe("0.75x");
      await user.click(speedBtn);
      expect(speedBtn.textContent).toBe("1x");
      expect(audioEl.playbackRate).toBe(1);

      // Open File Details drawer first, then click Playlist -> Details drawer auto-closes so it never overlaps Playlist!
      await user.click(screen.getByRole("button", { name: "详情" }));
      await screen.findByLabelText("文件详细信息侧栏");

      // Open Playlist drawer & jump to track 2 ("夜曲") -> Details auto-closes & global single-loop MUST persist!
      await user.click(within(player).getByTestId("music-playlist-btn"));
      const playlistDlg = await screen.findByRole("dialog", { name: "播放列表" });
      await waitFor(() => {
        expect(screen.queryByLabelText("文件详细信息侧栏")).not.toBeInTheDocument();
      });

      // Opening Details while Playlist is open also auto-closes Playlist!
      await user.click(screen.getByRole("button", { name: "详情" }));
      await screen.findByLabelText("文件详细信息侧栏");
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "播放列表" })).not.toBeInTheDocument();
      });

      // Re-open Playlist and switch to track 2 ("夜曲") -> MusicPlayer stays continuously mounted (zero unmount flash!)
      const playerInstanceBeforeTrackSwitch = screen.getByTestId("music-player");
      await user.click(within(player).getByTestId("music-playlist-btn"));
      const playlistDlg2 = await screen.findByRole("dialog", { name: "播放列表" });
      await user.click(within(playlistDlg2).getByText("夜曲"));

      await waitFor(() => {
        expect(screen.getByTestId("music-track-title")).toHaveTextContent("夜曲");
      });
      expect(screen.getByTestId("music-player")).toBe(playerInstanceBeforeTrackSwitch);
      expect(screen.getByTestId("music-play-mode-btn")).toHaveAttribute(
        "aria-label",
        "播放模式：单曲循环"
      );

      // Switch to shuffle (verify 4-char '随机播放' label!) then list-loop & fire ended -> auto-advances to track 1!
      await user.click(screen.getByTestId("music-play-mode-btn")); // -> shuffle
      expect(screen.getByTestId("music-play-mode-btn").textContent).toContain("随机播放");
      await user.click(screen.getByTestId("music-play-mode-btn")); // -> list-loop
      const audioEl2 = screen.getByTestId("music-player").querySelector("audio") as HTMLAudioElement;
      fireEvent.ended(audioEl2);
      await waitFor(() => {
        expect(screen.getByTestId("music-track-title")).toHaveTextContent("晴天");
      });

      // Closing PreviewModal scrubs Media Session metadata
      await user.click(screen.getByRole("button", { name: "关闭预览" }));
      await waitFor(() => {
        expect(screen.queryByTestId("music-player")).not.toBeInTheDocument();
      });
      expect(mockMediaSession.metadata).toBeNull();
      expect(mockMediaSession.playbackState).toBe("none");
    } finally {
      if (origMediaSession) {
        Object.defineProperty(navigator, "mediaSession", origMediaSession);
      } else {
        delete (navigator as unknown as { mediaSession?: unknown }).mediaSession;
      }
    }
  });

  it("computes two-phase 3-dot lead-in countdowns accurately, skips immediate-singing intros, and handles credit headers & blank-line interludes", () => {
    // 1. Song that starts singing right away (< 4s) -> NO intro countdown
    const immediateCues = groupLiricleLines([
      { time: 1.2, text: "一开口就唱" },
      { time: 5.0, text: "第二句紧跟着" },
    ]);
    expect(computeLeadInWindows(immediateCues)).toEqual([]);

    // 2. Song with 16s intro + long 15s instrumental interlude
    const introCues = groupLiricleLines([
      { time: 16.0, text: "故事的小黄花" },
      { time: 31.0, text: "刮风这天我试过握着你手" },
    ]);
    const windows = computeLeadInWindows(introCues);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({ beforeCueIdx: 0, startTime: 0, endTime: 16.0, kind: "intro" });
    expect(windows[1].beforeCueIdx).toBe(1);
    expect(windows[1].kind).toBe("interlude");
    expect(windows[1].startTime).toBeGreaterThanOrEqual(19.0);
    expect(windows[1].endTime).toBe(31.0);

    // Waiting phase (> 3.6s away) -> soft breathing dots
    const waiting = evaluateLeadInDots(windows, 5.0, 1);
    expect(waiting?.phase).toBe("waiting");

    // Countdown phase (<= 3.6s away) -> progressive 3 beats
    const beat1 = evaluateLeadInDots(windows, 13.0, 1); // 3.0s left -> elapsed 0.6s
    expect(beat1?.phase).toBe("countdown");
    expect(beat1!.dots[0]).toBeGreaterThan(0.5);
    expect(beat1!.dots[1]).toBe(0);
    expect(beat1!.dots[2]).toBe(0);

    const beat2 = evaluateLeadInDots(windows, 14.3, 1); // 1.7s left -> elapsed 1.9s
    expect(beat2!.dots[0]).toBe(1);
    expect(beat2!.dots[1]).toBeGreaterThan(0.5);
    expect(beat2!.dots[2]).toBe(0);

    const beat3 = evaluateLeadInDots(windows, 15.5, 1); // 0.5s left -> elapsed 3.1s
    expect(beat3!.dots[0]).toBe(1);
    expect(beat3!.dots[1]).toBe(1);
    expect(beat3!.dots[2]).toBe(1);
    expect(beat3!.exitOpacity).toBe(1);

    // Smooth exit fade in final 0.3s, then gone at onset
    const fading = evaluateLeadInDots(windows, 15.85, 1);
    expect(fading!.exitOpacity).toBeLessThan(0.7);
    expect(evaluateLeadInDots(windows, 16.0, 1)).toBeNull();

    // Playback speed 2.0x scales remaining wall time accurately (6s audio = 3s wall <= 3.6s)
    const fast = evaluateLeadInDots(windows, 10.0, 2.0);
    expect(fast?.phase).toBe("countdown");

    // 3. NetEase/QQ credit header lines at 0s -> still creates interlude before first sung verse!
    const creditCues = groupLiricleLines([
      { time: 0.0, text: "作词 : 方文山" },
      { time: 1.0, text: "作曲 : 周杰伦" },
      { time: 20.0, text: "故事的小黄花" },
    ]);
    const creditWindows = computeLeadInWindows(creditCues);
    expect(creditWindows).toHaveLength(1);
    expect(creditWindows[0]).toMatchObject({ beforeCueIdx: 2, endTime: 20.0, kind: "interlude" });

    // 4. Explicit blank timestamp line `[00:08.50]` yields exact interlude startTime
    const explicitCues = groupLiricleLines([
      { time: 5.0, text: "第一句" },
      { time: 8.5, text: "" },
      { time: 15.0, text: "第二句" },
    ]);
    expect(explicitCues).toHaveLength(2);
    expect(explicitCues[0].explicitEndTime).toBe(8.5);
    const expWindows = computeLeadInWindows(explicitCues);
    expect(expWindows.some((w) => w.beforeCueIdx === 1 && w.startTime === 8.5 && w.endTime === 15.0)).toBe(true);
  });

  it("hands the countdown straight to the next lyric between audio timeupdate events", async () => {
    mockVaultApi.getAudioMeta.mockResolvedValueOnce({
      lyrics: [
        "[00:00.00]Header - Artist",
        "[00:18.34]First line",
        "[00:21.00]",
        "[00:30.00]Second line",
        "[00:34.00]",
        "[00:35.00]Last line",
        "[00:38.00]",
      ].join("\n"),
    });
    renderWithDialog(
      <MusicPlayer file={track1} siblings={[track1]} streamUrl="/sample.m4a"
        playMode="list-loop" playbackRate={1} desktopView="split"
        onSelectFile={vi.fn()} onPlayModeChange={vi.fn()} onPlaybackRateChange={vi.fn()} />
    );
    const panel = await screen.findByTestId("desktop-lyrics-panel");
    const mini = screen.getByTestId("mobile-mini-lyrics");
    const audio = screen.getByTestId("music-player").querySelector("audio")!;
    const highlighted = () => panel.querySelector('[data-lyric-cue][data-active="true"]');
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      fireEvent.play(audio);
      for (const [onset, index, text] of [[18.34, 1, "First line"], [30, 2, "Second line"]] as const) {
        audio.currentTime = onset - 0.16;
        fireEvent.timeUpdate(audio);
        expect(mini).toHaveTextContent(text);
        // The audio clock advances several frames before the next timeupdate.
        audio.currentTime = onset - 0.01;
        act(() => { vi.advanceTimersToNextFrame(); });
        expect(screen.getByTestId("desktop-lyric-leadin")).toBeInTheDocument();
        expect(highlighted()).toBeNull();
        expect(mini).toHaveTextContent(text);
        audio.currentTime = onset;
        act(() => { vi.advanceTimersToNextFrame(); });
        expect(screen.queryByTestId("desktop-lyric-leadin")).not.toBeInTheDocument();
        expect(highlighted()).toHaveAttribute("data-lyric-cue", String(index));
        expect(mini).toHaveTextContent(text);
      }
      audio.currentTime = 34.5;
      fireEvent.seeked(audio);
      expect(highlighted()).toBeNull();
      expect(mini).toHaveTextContent("Last line");
      audio.currentTime = 39;
      fireEvent.timeUpdate(audio);
      expect(mini).not.toHaveTextContent("Header");
      audio.currentTime = 18.33;
      fireEvent.seeked(audio);
      expect(screen.getByTestId("mobile-mini-leadin")).toBeInTheDocument();
      expect(mini).toHaveTextContent("First line");
      fireEvent.pause(audio);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps offset lyrics, words and scrubbing in sync when the player remounts", async () => {
    mockVaultApi.getAudioMeta.mockResolvedValue({
      duration_secs: 25,
      lyrics: "[offset:-500]\n[00:04.00]<00:04.00>Alpha <00:04.50>Beta\n[00:04.00]Translation\n[00:16.00]Next",
    });
    const view = renderWithDialog(
      <React.StrictMode>
        <MusicPlayer file={track1} siblings={[track1]} streamUrl="/sample.m4a"
          playMode="list-loop" playbackRate={1} desktopView="split"
          onSelectFile={vi.fn()} onPlayModeChange={vi.fn()} onPlaybackRateChange={vi.fn()} />
      </React.StrictMode>
    );
    const panel = await screen.findByTestId("desktop-lyrics-panel");
    const audio = screen.getByTestId("music-player").querySelector("audio")!;
    expect(audio).toHaveAttribute("src", "/sample.m4a");
    const line = panel.querySelector<HTMLElement>('[data-lyric-cue="0"]')!;
    fireEvent.click(line);
    expect(audio.currentTime).toBe(4.5);
    expect(line).toHaveAttribute("data-active", "true");
    expect(line).toHaveTextContent("Translation");
    expect(within(line).getByText("Alpha")).toHaveClass("text-emerald-300");
    expect(within(line).getByText("Beta")).toHaveClass("text-emerald-300/50");
    audio.currentTime = 5;
    fireEvent.timeUpdate(audio);
    expect(within(line).getByText("Beta")).toHaveClass("text-emerald-300");

    const slider = screen.getByTestId("music-player").querySelector('input[type="range"]')!;
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: "16.5" } });
    fireEvent.timeUpdate(audio);
    expect(screen.getByTestId("mobile-mini-lyrics")).toHaveTextContent("Next");
    fireEvent.pointerCancel(slider);
    expect(line).toHaveAttribute("data-active", "true");
    view.unmount();
    expect(audio.paused).toBe(true);
    expect(audio).not.toHaveAttribute("src");
  });

  it("renders 3-dot intro countdown in desktop lyrics and mobile mini-bar, transitions cleanly to lyric highlight, and resets on backwards seek", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      folders: [],
      files: [track1],
      all_folders: [],
      stats: makeUnlockedStatus().stats!,
    });
    mockVaultApi.getStreamUrl.mockResolvedValue("http://127.0.0.1:9999/local/files/aud-1/stream?ticket=t");
    mockVaultApi.getAudioCoverUrl.mockResolvedValue("http://127.0.0.1:9999/local/files/aud-1/cover?ticket=t");
    mockVaultApi.getAudioMeta.mockResolvedValue({
      title: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      duration_secs: 269,
      sample_rate_hz: 44100,
      bit_depth: 16,
      bitrate_bps: 320000,
      codec: "MP3",
      has_cover: false,
      cover_source: null,
      lyrics: "[00:15.00] 故事的小黄花\n[00:20.00] 从出生那年就飘着",
      lyrics_source: "embedded",
      lyrics_file_name: null,
    });

    renderWithDialog(<App />);
    await screen.findByTitle("周杰伦 - 晴天.flac");
    await user.click(screen.getByTitle("周杰伦 - 晴天.flac"));

    const player = await screen.findByTestId("music-player");
    const audioEl = player.querySelector("audio") as HTMLAudioElement;
    Object.defineProperty(audioEl, "duration", { configurable: true, value: 269 });

    // At t = 2.0s (13s before first line) -> waiting phase 3 dots appear in both desktop lyrics & mobile mini-bar
    audioEl.currentTime = 2.0;
    fireEvent.timeUpdate(audioEl);
    const desktopLead = await screen.findByTestId("desktop-lyric-leadin");
    expect(desktopLead).toHaveAttribute("data-leadin-phase", "waiting");
    const mobileMiniLead = screen.getByTestId("mobile-mini-leadin");
    expect(mobileMiniLead).toHaveAttribute("data-leadin-phase", "waiting");
    expect(screen.getByTestId("mobile-mini-lyrics")).toHaveTextContent("故事的小黄花");

    // At t = 14.5s (0.5s before first line) -> countdown phase with all 3 dots filled!
    audioEl.currentTime = 14.5;
    fireEvent.timeUpdate(audioEl);
    await waitFor(() => {
      const lead = screen.getByTestId("desktop-lyric-leadin");
      expect(lead).toHaveAttribute("data-leadin-phase", "countdown");
      const filledDots = lead.querySelectorAll('[data-filled="true"]');
      expect(filledDots.length).toBe(3);
    });

    // At t = 15.2s -> lead-in disappears and lyric cue #0 highlights cleanly
    audioEl.currentTime = 15.2;
    fireEvent.timeUpdate(audioEl);
    await waitFor(() => {
      expect(screen.queryByTestId("desktop-lyric-leadin")).not.toBeInTheDocument();
      const cue0 = screen.getByTestId("desktop-lyrics-panel").querySelector('[data-lyric-cue="0"]');
      expect(cue0?.getAttribute("data-active")).toBe("true");
    });

    // Seeking backwards from 15.2s -> 13.0s resets lyric cue #0 and re-shows countdown!
    audioEl.currentTime = 13.0;
    fireEvent.seeked(audioEl);
    await waitFor(() => {
      const lead = screen.getByTestId("desktop-lyric-leadin");
      expect(lead).toHaveAttribute("data-leadin-phase", "countdown");
      const cue0 = screen.getByTestId("desktop-lyrics-panel").querySelector('[data-lyric-cue="0"]');
      expect(cue0?.getAttribute("data-active")).toBe("false");
    });
  });

  it("auto-centers cover on desktop when track has no lyrics, and supports switching 仅封面 / 封面+歌词 / 仅歌词", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      folders: [],
      files: [track1, track2],
      all_folders: [],
      stats: makeUnlockedStatus().stats!,
    });
    mockVaultApi.getStreamUrl.mockImplementation(
      async (id: string) => `http://127.0.0.1:9999/local/files/${id}/stream?ticket=t`
    );
    mockVaultApi.getAudioCoverUrl.mockImplementation(
      async (id: string) => `http://127.0.0.1:9999/local/files/${id}/cover?ticket=t`
    );
    mockVaultApi.getAudioMeta.mockImplementation(async (id: string) => {
      if (id === "aud-1") {
        return {
          title: "晴天",
          artist: "周杰伦",
          album: "叶惠美",
          duration_secs: 269,
          sample_rate_hz: 44100,
          bit_depth: 16,
          bitrate_bps: 320000,
          codec: "MP3",
          has_cover: true,
          cover_source: "embedded",
          lyrics: "[00:01.00] 故事的小黄花\n[00:05.00] 从出生那年就飘着",
          lyrics_source: "embedded",
          lyrics_file_name: null,
        };
      }
      return {
        title: "夜曲",
        artist: "周杰伦",
        album: "十一月的萧邦",
        duration_secs: 226,
        sample_rate_hz: 44100,
        bit_depth: null,
        bitrate_bps: 320000,
        codec: "MP3",
        has_cover: false,
        cover_source: null,
        lyrics: null,
        lyrics_source: null,
        lyrics_file_name: null,
      };
    });

    renderWithDialog(<App />);
    await screen.findByTitle("周杰伦 - 晴天.flac");

    // 1. Track WITH lyrics opens in default "split" (封面 + 歌词) mode
    await user.click(screen.getByTitle("周杰伦 - 晴天.flac"));
    const stage = await screen.findByTestId("desktop-music-stage");
    await waitFor(() => {
      expect(stage).toHaveAttribute("data-desktop-view", "split");
    });
    expect(screen.getByTestId("desktop-lyrics-panel")).toBeInTheDocument();

    // Non-square 16:9 cover adapts frame aspectRatio to natural ratio (complete image, zero black bars)
    const desktopCoverFrame = screen.getByTestId("desktop-cover-frame");
    const desktopCoverImg = await waitFor(() => {
      const img = desktopCoverFrame.querySelector("img");
      expect(img).toBeTruthy();
      return img as HTMLImageElement;
    });
    Object.defineProperty(desktopCoverImg, "naturalWidth", { configurable: true, value: 1280 });
    Object.defineProperty(desktopCoverImg, "naturalHeight", { configurable: true, value: 720 });
    fireEvent.load(desktopCoverImg);
    await waitFor(() => {
      expect(screen.getByTestId("desktop-cover-frame").style.aspectRatio).toBe("1280 / 720");
    });

    // 2. Switch to 仅封面 -> hides lyrics panel, preserves EXACT same cover DOM node for FLIP continuity & slides thumb to 0%
    const desktopTabs = screen.getByRole("tablist", { name: "桌面音乐视图模式" });
    const thumb = screen.getByTestId("desktop-view-pill-thumb");
    expect(thumb.style.transform).toContain("translate3d(100%");

    await user.click(within(desktopTabs).getByRole("tab", { name: "仅封面" }));
    expect(stage).toHaveAttribute("data-desktop-view", "cover");
    expect(thumb.style.transform).toContain("translate3d(0%");
    expect(screen.getByTestId("desktop-cover-frame")).toBe(desktopCoverFrame);
    expect(screen.queryByTestId("desktop-lyrics-panel")).not.toBeInTheDocument();
    expect(screen.getByTestId("desktop-cover-mini-lyric")).toBeInTheDocument();

    // 3. Switch to 仅歌词 -> centered theater lyrics mode, SAME persistent cover DOM node morphs into header mini cover!
    await user.click(within(desktopTabs).getByRole("tab", { name: /仅歌词/ }));
    expect(stage).toHaveAttribute("data-desktop-view", "lyrics");
    expect(thumb.style.transform).toContain("translate3d(200%");
    expect(screen.getByTestId("desktop-cover-frame")).toBe(desktopCoverFrame);
    expect(screen.getByTestId("desktop-lyrics-panel")).toBeInTheDocument();

    // 4. Switch to track WITHOUT lyrics ("夜曲") -> automatically collapses to centered "cover" mode!
    await user.click(screen.getByTestId("music-playlist-btn"));
    const dlg = await screen.findByRole("dialog", { name: "播放列表" });
    await user.click(within(dlg).getByText("夜曲"));

    await waitFor(() => {
      expect(screen.getByTestId("music-track-title")).toHaveTextContent("夜曲");
      expect(screen.getByTestId("desktop-music-stage")).toHaveAttribute("data-desktop-view", "cover");
    });
    expect(screen.queryByTestId("desktop-lyrics-empty")).not.toBeInTheDocument();

    // 5. User can still explicitly click 封面 + 歌词 on a lyric-less track to see empty state
    const tabs2 = screen.getByRole("tablist", { name: "桌面音乐视图模式" });
    await user.click(within(tabs2).getByRole("tab", { name: "封面 + 歌词" }));
    expect(screen.getByTestId("desktop-music-stage")).toHaveAttribute("data-desktop-view", "split");
    expect(screen.getByTestId("desktop-lyrics-empty")).toBeInTheDocument();

    // 6. Switching back to track WITH lyrics ("晴天") restores preferred "split" view cleanly!
    await user.click(screen.getByTestId("music-playlist-btn"));
    const dlg2 = await screen.findByRole("dialog", { name: "播放列表" });
    await user.click(within(dlg2).getByText("周杰伦 - 晴天"));
    await waitFor(() => {
      expect(screen.getByTestId("music-track-title")).toHaveTextContent("晴天");
      expect(screen.getByTestId("desktop-music-stage")).toHaveAttribute("data-desktop-view", "split");
      expect(screen.getByTestId("desktop-lyrics-panel")).toBeInTheDocument();
    });
  });
});

// =========================================================================
// 23. INTERNATIONALIZATION (zh-CN / en / ja) & DESKTOP WINDOW FULLSCREEN
// =========================================================================
describe("23. Internationalization (zh-CN / en / ja) & Desktop Window Fullscreen", () => {
  afterEach(() => {
    act(() => {
      setGlobalLanguage("zh-CN", { persistStorage: false, syncDesktop: false });
    });
  });

  it("enforces 100% key parity, non-empty values, and identical placeholder sets across zh-CN, en, and ja", () => {
    const zhKeys = Object.keys(DICTIONARIES["zh-CN"]).sort();
    const enKeys = Object.keys(DICTIONARIES.en).sort();
    const jaKeys = Object.keys(DICTIONARIES.ja).sort();

    expect(enKeys).toEqual(zhKeys);
    expect(jaKeys).toEqual(zhKeys);
    expect(zhKeys.length).toBeGreaterThan(350);

    const extractPlaceholders = (s: string) =>
      Array.from(new Set(Array.from(s.matchAll(/\{(\w+)\}/g), (m) => m[1]))).sort();

    for (const key of zhKeys as Array<keyof (typeof DICTIONARIES)["zh-CN"]>) {
      const zhVal = DICTIONARIES["zh-CN"][key];
      const enVal = DICTIONARIES.en[key];
      const jaVal = DICTIONARIES.ja[key];
      expect(zhVal.trim().length, `zh-CN:${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(jaVal.trim().length, `ja:${key}`).toBeGreaterThan(0);

      const expectedParams = extractPlaceholders(zhVal);
      expect(extractPlaceholders(enVal), `en params mismatch for ${key}`).toEqual(expectedParams);
      expect(extractPlaceholders(jaVal), `ja params mismatch for ${key}`).toEqual(expectedParams);
    }
  });

  it("uses '窗口全屏' / 'Window Fullscreen' / 'ウィンドウ全画面' on Desktop and '网页全屏' / 'Web Fullscreen' / 'ウェブ全画面' on WebUI", () => {
    const desktopI18n = buildArtplayerI18n(true);
    expect(desktopI18n["zh-cn"]["Web Fullscreen"]).toBe("窗口全屏");
    expect(desktopI18n["zh-cn"]["Exit Web Fullscreen"]).toBe("退出窗口全屏");
    expect(desktopI18n.en["Web Fullscreen"]).toBe("Window Fullscreen");
    expect(desktopI18n.en["Exit Web Fullscreen"]).toBe("Exit Window Fullscreen");
    expect(desktopI18n.ja["Web Fullscreen"]).toBe("ウィンドウ全画面");
    expect(desktopI18n.ja["Exit Web Fullscreen"]).toBe("ウィンドウ全画面を終了");

    const webI18n = buildArtplayerI18n(false);
    expect(webI18n["zh-cn"]["Web Fullscreen"]).toBe("网页全屏");
    expect(webI18n["zh-cn"]["Exit Web Fullscreen"]).toBe("退出网页全屏");
    expect(webI18n.en["Web Fullscreen"]).toBe("Web Fullscreen");
    expect(webI18n.en["Exit Web Fullscreen"]).toBe("Exit Web Fullscreen");
    expect(webI18n.ja["Web Fullscreen"]).toBe("ウェブ全画面");
    expect(webI18n.ja["Exit Web Fullscreen"]).toBe("ウェブ全画面を終了");

    // Artplayer v5 ships no built-in `ja` locale — verify core built-in keys are translated
    expect(desktopI18n.ja.Play).toBe("再生");
    expect(desktopI18n.ja.Pause).toBe("一時停止");
    expect(desktopI18n.ja["Play Speed"]).toBe("再生速度");
    expect(desktopI18n.ja["Aspect Ratio"]).toBe("アスペクト比");
    expect(desktopI18n.ja["Video Flip"]).toBe("映像反転");
    expect(desktopI18n.ja.Fullscreen).toBe("全画面");
  });

  it("live-switches between zh-CN, English, and Japanese via Settings dropdown, closes only dropdown on Escape, and syncs desktop IPC", async () => {
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <DialogProvider>
          <App />
        </DialogProvider>
      </I18nProvider>
    );

    await screen.findByTitle("WorkDocs");

    // Open Settings -> General tab
    await user.click(screen.getByRole("button", { name: /^设置/ }));
    const trigger = await screen.findByTestId("settings-language-selector");
    expect(trigger).toHaveAttribute("aria-haspopup", "listbox");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    // Escape closes the dropdown without navigating away from Settings.
    await user.click(trigger);
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
    expect(screen.getByTestId("settings-language-selector")).toBeInTheDocument();

    // Open dropdown -> Switch to English
    await user.click(screen.getByTestId("settings-language-selector"));
    await user.click(await screen.findByTestId("lang-opt-en"));
    await waitFor(() => {
      expect(document.documentElement.lang).toBe("en");
      expect(document.title).toBe("RustVault");
      expect(screen.getByRole("button", { name: /^All Files/ })).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "About" })).toBeInTheDocument();
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    });
    expect(mockVaultApi.setAppLanguage).toHaveBeenCalledWith("en", "en");

    // Open dropdown -> Switch to Japanese
    await user.click(screen.getByTestId("settings-language-selector"));
    await user.click(await screen.findByTestId("lang-opt-ja"));
    await waitFor(() => {
      expect(document.documentElement.lang).toBe("ja");
      expect(document.title).toBe("RustVault");
      expect(screen.getByRole("button", { name: /^すべてのファイル/ })).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "情報" })).toBeInTheDocument();
    });
    expect(mockVaultApi.setAppLanguage).toHaveBeenCalledWith("ja", "ja");

    // Verify About tab renders Japanese content cleanly
    await user.click(screen.getByRole("tab", { name: "情報" }));
    expect(await screen.findByText("暗号セキュリティ・メディアエンジン")).toBeInTheDocument();

    // Switch back to Simplified Chinese via dropdown
    await user.click(screen.getByRole("tab", { name: "一般" }));
    await user.click(screen.getByTestId("settings-language-selector"));
    await user.click(await screen.findByTestId("lang-opt-zh-CN"));
    await waitFor(() => {
      expect(document.documentElement.lang).toBe("zh-CN");
      expect(screen.getByRole("button", { name: /^全部文件/ })).toBeInTheDocument();
    });
  });

  it("supports scalable dropdown language switching on LockScreen across 简体中文 / English / 日本語", async () => {
    const user = userEvent.setup();
    const lockedStatus: VaultStatus = {
      ...makeUnlockedStatus(),
      state: "locked",
      stats: null,
      idle_remaining_secs: null,
    };

    render(
      <I18nProvider>
        <DialogProvider>
          <LockScreen
            isDesktop={true}
            desktopStatus={lockedStatus}
            lanStatus={null}
            themeMode="system"
            onThemeChange={vi.fn()}
            onUnlocked={vi.fn(async () => {})}
            onStatusRefresh={vi.fn(async () => {})}
          />
        </DialogProvider>
      </I18nProvider>
    );

    expect(screen.getByRole("button", { name: "解锁保险箱" })).toBeInTheDocument();

    const trigger = screen.getByTestId("lock-language-selector");
    expect(trigger).toHaveAttribute("aria-haspopup", "listbox");
    expect(trigger).toHaveTextContent(/^$/);
    expect(trigger.querySelectorAll("svg")).toHaveLength(1);
    expect(trigger).toHaveAccessibleName(/切换界面语言.*简体中文/);
    const theme = screen.getByTestId("lock-theme-selector");
    const password = screen.getByPlaceholderText("输入保险箱主密码...");
    await user.type(password, "example");

    await user.click(trigger);
    const menu = screen.getByRole("listbox");
    const english = within(menu).getByRole("option", { name: "English" });
    expect(trigger).toHaveAttribute("aria-controls", menu.id);
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    // Retain the exiting surface for the fade, without leaving a live click target.
    expect(menu).toHaveAttribute("aria-hidden", "true");
    expect(menu).toHaveStyle({ pointerEvents: "none" });
    expect(english).toBeDisabled();
    await user.click(trigger);
    expect(screen.getByRole("listbox")).toBe(menu);
    expect(english).toBeEnabled();
    await user.tab();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "切换" })).toHaveFocus();

    await user.click(trigger);
    await user.click(english);
    expect(menu).toHaveAttribute("aria-hidden", "true");
    expect(await screen.findByRole("button", { name: "Unlock Vault" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Enter vault master password...")).toBeInTheDocument();
    expect(trigger).toHaveAccessibleName(/Switch display language.*English/);
    expect(trigger).toHaveFocus();
    expect(theme).toHaveAccessibleName(/Follow System.*Light Mode/);

    await user.click(screen.getByTestId("lock-language-selector"));
    await user.click(await screen.findByTestId("lang-opt-ja"));
    expect(await screen.findByRole("button", { name: "ロック解除" })).toBeInTheDocument();
    expect(trigger).toHaveAccessibleName(/表示言語を切り替え.*日本語/);
    expect(theme).toHaveAccessibleName(/システムに従う.*ライト/);
    expect(password).toHaveValue("example");
  });
});

// =========================================================================
// 24. STAGE 1 REGRESSIONS: F1 ACCURATE MOVE FEEDBACK & F2 DISAMBIGUATED MOVE TARGETS
// =========================================================================
describe("24. Stage 1 Regressions: F1 Accurate Move Feedback & F2 Disambiguated Move Targets", () => {
  afterEach(() => {
    act(() => {
      setGlobalLanguage("zh-CN", { persistStorage: false, syncDesktop: false });
    });
  });

  const extraFile: FileEntry = {
    ...sampleActiveFile,
    id: "file-2",
    blob_id: "blob-2",
    name: "report.md",
    size: 768,
  };

  it("F1: reports partial batch move (1/2) and zero batch move (0/2) accurately without false full-success toast (Desktop + WebUI + zh-CN/en/ja)", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      folders: [sampleFolder],
      files: [sampleActiveFile, extraFile],
      all_folders: [sampleFolder],
      stats: makeUnlockedStatus().stats!,
    });

    // 1) Partial success on Desktop (2 selected -> API returns 1)
    mockVaultApi.batchMoveFiles.mockResolvedValueOnce(1);

    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    await enterSelection(user);
    await user.click(screen.getByRole("checkbox", { name: "选择 notes.md" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 report.md" }));
    const toolbar = await screen.findByRole("toolbar", { name: "批量操作栏" });
    await user.click(within(toolbar).getByRole("button", { name: /移动到目录/ }));
    const moveDlg = (await screen.findByText(/批量移动已选 2 项到/)).closest(
      ".rounded-2xl"
    ) as HTMLElement;
    await user.click(within(moveDlg).getByRole("button", { name: /WorkDocs/ }));
    await user.click(within(moveDlg).getByRole("button", { name: "移动到这里" }));

    await waitFor(() => {
      expect(mockVaultApi.batchMoveFiles).toHaveBeenCalledWith(
        expect.arrayContaining(["file-1", "file-2"]),
        "folder-1"
      );
    });
    await waitFor(() => {
      expect(screen.queryByText(/批量移动已选 2 项到/)).not.toBeInTheDocument();
    });
    expect(await screen.findByText("已移动 1 项，另 1 项未移动")).toBeInTheDocument();
    expect(screen.queryByText("已移动 2 项")).not.toBeInTheDocument();

    // 2) Zero moved (2 selected -> API returns 0) in English & Japanese
    act(() => {
      setGlobalLanguage("en", { persistStorage: false, syncDesktop: false });
    });
    mockVaultApi.batchMoveFiles.mockResolvedValueOnce(0);
    await enterSelection(user, "Select");
    await user.click(screen.getByRole("checkbox", { name: "Select notes.md" }));
    await user.click(screen.getByRole("checkbox", { name: "Select report.md" }));
    const toolbarEn = await screen.findByRole("toolbar", { name: "Batch actions toolbar" });
    await user.click(within(toolbarEn).getByRole("button", { name: /Move to Folder/ }));
    const moveDlgEn = (await screen.findByText(/Move 2 items to/)).closest(
      ".rounded-2xl"
    ) as HTMLElement;
    await user.click(within(moveDlgEn).getByRole("button", { name: "Root (/)" }));
    await user.click(within(moveDlgEn).getByRole("button", { name: "Move here" }));
    await waitFor(() => {
      expect(mockVaultApi.batchMoveFiles).toHaveBeenLastCalledWith(
        expect.arrayContaining(["file-1", "file-2"]),
        null
      );
    });
    expect(await screen.findByText("No items needed moving. List refreshed.")).toBeInTheDocument();
    expect(screen.queryByText("Moved 2 items")).not.toBeInTheDocument();

    // 3) Partial success in Japanese via WebUI adapter (isDesktop = false)
    act(() => {
      setGlobalLanguage("ja", { persistStorage: false, syncDesktop: false });
    });
    mockVaultApi.batchMoveFiles.mockResolvedValueOnce(1);
    await enterSelection(user, "複数選択");
    await user.click(screen.getByRole("checkbox", { name: "notes.md を選択" }));
    await user.click(screen.getByRole("checkbox", { name: "report.md を選択" }));
    const toolbarJa = await screen.findByRole("toolbar", { name: "一括操作バー" });
    await user.click(within(toolbarJa).getByRole("button", { name: /フォルダへ移動/ }));
    const moveDlgJa = (await screen.findByText(/選択した 2 件の移動先/)).closest(
      ".rounded-2xl"
    ) as HTMLElement;
    await user.click(within(moveDlgJa).getByRole("button", { name: /WorkDocs/ }));
    await user.click(within(moveDlgJa).getByRole("button", { name: "ここに移動" }));
    expect(
      await screen.findByText("1 件を移動しました（残り 1 件は移動されませんでした）")
    ).toBeInTheDocument();
  });

  it("F1: separates move API error from post-move refresh error, and works on WebUI adapter", async () => {
    const user = userEvent.setup();
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue({
      unlocked: true,
      authenticated: true,
      read_only: false,
      allow_lan_unlock: false,
      idle_remaining_secs: 900,
      state: "unlocked",
    });
    mockVaultApi.list.mockResolvedValue({
      folders: [sampleFolder],
      files: [sampleActiveFile, extraFile],
      all_folders: [sampleFolder],
      stats: makeUnlockedStatus().stats!,
    });

    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    // 1) Move request rejects -> shows move error toast and keeps dialog open for retry
    mockVaultApi.batchMoveFiles.mockRejectedValueOnce(new Error("目标目录不存在"));
    await enterSelection(user);
    await user.click(screen.getByRole("checkbox", { name: "选择 notes.md" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 report.md" }));
    const toolbar = await screen.findByRole("toolbar", { name: "批量操作栏" });
    await user.click(within(toolbar).getByRole("button", { name: /移动到目录/ }));
    const moveDlg = (await screen.findByText(/批量移动已选 2 项到/)).closest(
      ".rounded-2xl"
    ) as HTMLElement;
    await user.click(within(moveDlg).getByRole("button", { name: /WorkDocs/ }));
    await user.click(within(moveDlg).getByRole("button", { name: "移动到这里" }));

    expect(await screen.findByText("目标目录不存在")).toBeInTheDocument();
    expect(screen.getByText(/批量移动已选 2 项到/)).toBeInTheDocument();
    expect(screen.queryByText("已移动 2 项")).not.toBeInTheDocument();

    // 2) Move succeeds (2/2), BUT subsequent refreshListing() fails -> distinct notice, not overwritten by generic success
    mockVaultApi.batchMoveFiles.mockResolvedValueOnce(2);
    mockVaultApi.list.mockRejectedValueOnce(new Error("网络波动"));
    await user.click(within(moveDlg).getByRole("button", { name: /WorkDocs/ }));
    await user.click(within(moveDlg).getByRole("button", { name: "移动到这里" }));

    await waitFor(() => {
      expect(screen.queryByText(/批量移动已选 2 项到/)).not.toBeInTheDocument();
    });
    const statusToast = await screen.findByRole("status");
    expect(statusToast.textContent).toContain("已移动 2 项");
    expect(statusToast.textContent).toContain("刷新列表失败");
    expect(statusToast.textContent).toContain("网络波动");
  });

  it("F1 contract: batchDelete / batchRestore / batchPurge returning 0 does not claim items were changed", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      folders: [sampleFolder],
      files: [sampleActiveFile, extraFile],
      all_folders: [sampleFolder],
      stats: makeUnlockedStatus().stats!,
    });
    mockVaultApi.batchDeleteItems.mockResolvedValueOnce(0);

    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    await enterSelection(user);
    await user.click(screen.getByRole("checkbox", { name: "选择 notes.md" }));
    const toolbar = await screen.findByRole("toolbar", { name: "批量操作栏" });
    await user.click(within(toolbar).getByRole("button", { name: /批量移入回收站/ }));
    const delDlg = await screen.findByRole("dialog");
    await user.click(within(delDlg).getByRole("button", { name: "移入回收站" }));

    expect(await screen.findByText("没有项目发生变更，已刷新列表")).toBeInTheDocument();
    expect(screen.queryByText(/已将 .* 移入回收站/)).not.toBeInTheDocument();
  });

  it("F2: disambiguates same-name folders across different & identical parents, handles missing parent & search + keyboard selection", async () => {
    const user = userEvent.setup();
    const fHome: FolderEntry = {
      ...sampleFolder,
      id: "f-home",
      parent_id: null,
      name: "家庭",
    };
    const fWork: FolderEntry = {
      ...sampleFolder,
      id: "f-work",
      parent_id: null,
      name: "工作",
    };
    const fHomePhoto: FolderEntry = {
      ...sampleFolder,
      id: "aaaa1111-home-photo",
      parent_id: "f-home",
      name: "照片",
    };
    const fWorkPhoto1: FolderEntry = {
      ...sampleFolder,
      id: "bbbb2222-work-photo",
      parent_id: "f-work",
      name: "照片",
    };
    const fWorkPhoto2: FolderEntry = {
      ...sampleFolder,
      id: "cccc3333-work-photo",
      parent_id: "f-work",
      name: "照片",
    };
    const fOrphan: FolderEntry = {
      ...sampleFolder,
      id: "dddd4444-orphan",
      parent_id: "missing-parent-id",
      name: "孤儿目录",
    };

    mockVaultApi.list.mockResolvedValue({
      folders: [fHome, fWork],
      files: [sampleActiveFile],
      all_folders: [fHome, fWork, fHomePhoto, fWorkPhoto1, fWorkPhoto2, fOrphan],
      stats: makeUnlockedStatus().stats!,
    });
    mockVaultApi.moveFile.mockImplementation(async (fileId: string, targetFolderId: string | null) => ({
      ...sampleActiveFile,
      id: fileId,
      folder_id: targetFolderId,
      updated_at: "2026-01-03T00:00:00Z",
    }));

    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    // Open single-file Move dialog via context menu
    const fileCard = screen.getByTitle("notes.md").closest("[data-flip-key]") as HTMLElement;
    fireEvent.contextMenu(fileCard);
    await user.click(await screen.findByRole("button", { name: "移动到目录..." }));

    const dlg = await screen.findByRole("dialog", { name: /移动“notes\.md”到/ });

    // 1. Both 家庭/照片 and 工作/照片 expose distinct full paths in accessible names
    expect(within(dlg).queryByRole("button", { name: /照片/ })).toBeNull();
    await user.click(within(dlg).getByRole("button", { name: "展开 家庭" }));
    await user.click(within(dlg).getByRole("button", { name: "展开 工作" }));
    const homePhotoBtn = within(dlg).getByRole("button", { name: /\/家庭\/照片/ });
    const workPhoto1Btn = within(dlg).getByRole("button", {
      name: /\/工作\/照片.*#bbbb22/,
    });
    const workPhoto2Btn = within(dlg).getByRole("button", {
      name: /\/工作\/照片.*#cccc33/,
    });
    // Missing parent renders safely without crashing
    expect(within(dlg).getByRole("button", { name: /孤儿目录/ })).toBeInTheDocument();
    expect(homePhotoBtn).toBeInTheDocument();
    expect(workPhoto1Btn).toBeInTheDocument();
    expect(workPhoto2Btn).toBeInTheDocument();

    // 2. Search by parent path narrows list cleanly
    const searchBox = within(dlg).getByRole("searchbox");
    await user.type(searchBox, "家庭");
    expect(within(dlg).getByRole("button", { name: /\/家庭\/照片/ })).toBeInTheDocument();
    expect(within(dlg).queryByRole("button", { name: /\/工作\/照片/ })).not.toBeInTheDocument();

    // 3. Keyboard selection (ArrowDown to 家庭/照片 -> Enter) submits exact ID `aaaa1111-home-photo`
    fireEvent.keyDown(searchBox, { key: "ArrowDown" });
    fireEvent.keyDown(searchBox, { key: "Enter" });
    await waitFor(() => {
      expect(mockVaultApi.moveFile).toHaveBeenCalledWith("file-1", "aaaa1111-home-photo");
    });

    // 4. Open again and explicitly click the second same-parent duplicate 工作/照片 (#cccc33)
    fireEvent.contextMenu(screen.getByTitle("notes.md").closest("[data-flip-key]") as HTMLElement);
    await user.click(await screen.findByRole("button", { name: "移动到目录..." }));
    const dlg2 = await screen.findByRole("dialog", { name: /移动“notes\.md”到/ });
    await user.click(within(dlg2).getByRole("button", { name: "展开 工作" }));
    await user.click(within(dlg2).getByRole("button", { name: /\/工作\/照片.*#cccc33/ }));
    await user.click(within(dlg2).getByRole("button", { name: "移动到这里" }));
    await waitFor(() => {
      expect(mockVaultApi.moveFile).toHaveBeenLastCalledWith("file-1", "cccc3333-work-photo");
    });
  });

  it("F1/F2 pure helpers: deduplicates IDs, guards cyclic/missing parents, and handles long paths cleanly", () => {
    const deduped = dedupeFilesById([sampleActiveFile, extraFile, sampleActiveFile]);
    expect(deduped.map((f) => f.id)).toEqual(["file-1", "file-2"]);

    const cycA: FolderEntry = { ...sampleFolder, id: "cyc-a", parent_id: "cyc-b", name: "环A" };
    const cycB: FolderEntry = { ...sampleFolder, id: "cyc-b", parent_id: "cyc-a", name: "环B" };
    const longParent: FolderEntry = {
      ...sampleFolder,
      id: "long-1",
      parent_id: null,
      name: "超级长的父目录名称SegmentOne",
    };
    const longChild: FolderEntry = {
      ...sampleFolder,
      id: "long-2",
      parent_id: "long-1",
      name: "子目录SegmentTwo",
    };

    const opts = buildFolderMoveOptions([cycA, cycB, longParent, longChild], "未知上级");
    expect(opts).toHaveLength(4);
    const childOpt = opts.find((o) => o.folder.id === "long-2")!;
    expect(childOpt.fullPath).toBe("/超级长的父目录名称SegmentOne/子目录SegmentTwo");
    expect(childOpt.parentPath).toBe("/超级长的父目录名称SegmentOne");
    expect(childOpt.shortId).toBeNull();
    expect(childOpt.missingParent).toBe(false);

    const cycOpt = opts.find((o) => o.folder.id === "cyc-a")!;
    expect(cycOpt.missingParent).toBe(true);

    const filtered = filterFolderMoveOptions(opts, "SegmentOne SegmentTwo");
    expect(filtered.map((o) => o.folder.id)).toEqual(["long-2"]);
  });

  it("F3 UI single-file no-op move: moving a file to its current folder with unchanged updated_at reports zero move", async () => {
    const user = userEvent.setup();
    const inRootFile: FileEntry = {
      ...sampleActiveFile,
      id: "file-root-noop",
      folder_id: null,
      updated_at: "2026-01-02T00:00:00Z",
    };
    mockVaultApi.list.mockResolvedValue({
      folders: [sampleFolder],
      files: [inRootFile],
      all_folders: [sampleFolder],
      stats: makeUnlockedStatus().stats!,
    });
    // Backend F3 returns unchanged entry without altering updated_at
    mockVaultApi.moveFile.mockResolvedValueOnce({ ...inRootFile });

    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");

    fireEvent.contextMenu(screen.getByTitle("notes.md").closest("[data-flip-key]") as HTMLElement);
    await user.click(await screen.findByRole("button", { name: "移动到目录..." }));
    const dlg = await screen.findByRole("dialog", { name: /移动“notes\.md”到/ });
    await user.click(within(dlg).getByRole("button", { name: "根目录 (/)" }));
    await user.click(within(dlg).getByRole("button", { name: "移动到这里" }));

    expect(await screen.findByText("没有项目需要移动，已刷新列表")).toBeInTheDocument();
    expect(screen.queryByText("文件已移动")).not.toBeInTheDocument();
  });
});

// =========================================================================
// 25. STAGE 2: EDGE PASSWORD CSS GUARD, PERF-1 LAZY RETRY BOUNDARY & Q1 MEDIA HARNESS
// =========================================================================
describe("25. Stage 2: Edge Password CSS Guard, PERF-1 Lazy Retry Boundary & Q1 Media Harness", () => {
  afterEach(() => {
    act(() => {
      setGlobalLanguage("zh-CN", { persistStorage: false, syncDesktop: false });
    });
  });

  it("CSS guard: suppresses Edge / WebView2 built-in ::-ms-reveal and ::-ms-clear password icons", () => {
    const cssPath = path.resolve(__dirname, "../index.css");
    const css = fs.readFileSync(cssPath, "utf-8");
    expect(css).toContain('input[type="password"]::-ms-reveal');
    expect(css).toContain('input[type="password"]::-ms-clear');
  });

  it("PERF-1: LazyBoundary shows loading fallback with Esc/Close, catches chunk error, and recovers cleanly on Retry", async () => {
    const user = userEvent.setup();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1) Loading fallback supports Close button & Escape key
      const onCloseLoading = vi.fn();
      const neverLoader = () =>
        new Promise<{ default: React.ComponentType<Record<string, never>> }>(() => {});
      const PendingLazy = React.lazy(neverLoader);
      const { unmount } = renderWithDialog(
        <LazyBoundary
          initialComponent={PendingLazy}
          loader={neverLoader}
          variant="modal"
          loadingText="正在按需加载预览模块..."
          onClose={onCloseLoading}
        >
          {(Comp) => <Comp />}
        </LazyBoundary>
      );
      expect(screen.getByTestId("lazy-load-spinner")).toHaveTextContent("正在按需加载预览模块...");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onCloseLoading).toHaveBeenCalledTimes(1);
      unmount();

      // 2) Failed dynamic import -> renders error boundary with Retry & Close -> Retry re-invokes loader & recovers!
      let attempts = 0;
      const RecoveredComp: React.FC<{ label: string }> = ({ label }) => (
        <div data-testid="lazy-recovered-view">{label}</div>
      );
      const flakyLoader = vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("Failed to fetch dynamically imported module");
        }
        return { default: RecoveredComp };
      });
      const FlakyLazy = React.lazy(flakyLoader);
      const onCloseErr = vi.fn();

      renderWithDialog(
        <LazyBoundary
          initialComponent={FlakyLazy}
          loader={flakyLoader}
          variant="modal"
          loadingText="正在按需加载预览模块..."
          onClose={onCloseErr}
        >
          {(Comp) => <Comp label="Preview Ready!" />}
        </LazyBoundary>
      );

      const errCard = await screen.findByTestId("lazy-load-error");
      expect(errCard).toHaveTextContent("组件加载失败");
      expect(errCard).toHaveTextContent("Failed to fetch dynamically imported module");
      expect(flakyLoader).toHaveBeenCalledTimes(1);

      await user.click(within(errCard).getByRole("button", { name: "重试" }));
      expect(await screen.findByTestId("lazy-recovered-view")).toHaveTextContent("Preview Ready!");
      expect(flakyLoader).toHaveBeenCalledTimes(2);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("Q1: handles explicit media play success, play failure (NotAllowedError), track switch, and close pause cleanly", async () => {
    const user = userEvent.setup();
    const songA: FileEntry = {
      ...sampleActiveFile,
      id: "q1-aud-1",
      blob_id: "q1-blob-1",
      name: "TrackA.mp3",
      mime_type: "audio/mpeg",
      kind: "audio",
      size: 2048,
    };
    const songB: FileEntry = {
      ...sampleActiveFile,
      id: "q1-aud-2",
      blob_id: "q1-blob-2",
      name: "TrackB.mp3",
      mime_type: "audio/mpeg",
      kind: "audio",
      size: 2048,
    };

    mockVaultApi.getStreamUrl.mockImplementation(
      async (id: string) => `http://127.0.0.1:9999/local/files/${id}/stream?ticket=t`
    );
    mockVaultApi.getAudioCoverUrl.mockImplementation(
      async (id: string) => `http://127.0.0.1:9999/local/files/${id}/cover?ticket=t`
    );
    mockVaultApi.getAudioMeta.mockImplementation(async (id: string) => ({
      title: id === "q1-aud-1" ? "Track A" : "Track B",
      artist: "QA Artist",
      album: "QA Album",
      duration_secs: 180,
      sample_rate_hz: 44100,
      bit_depth: 16,
      bitrate_bps: 320000,
      codec: "MP3",
      has_cover: false,
      cover_source: null,
      lyrics: null,
      lyrics_source: null,
      lyrics_file_name: null,
    }));

    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play");
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause");

    try {
      const Host: React.FC = () => {
        const [active, setActive] = React.useState<FileEntry | null>(songA);
        if (!active) return <div data-testid="preview-closed-marker">closed</div>;
        return (
          <PreviewModal
            file={active}
            siblings={[songA, songB]}
            isDesktop={true}
            readOnly={false}
            onClose={() => setActive(null)}
            onSelectFile={(f) => setActive(f)}
            onFileUpdated={vi.fn()}
          />
        );
      };

      renderWithDialog(<Host />);
      expect(await screen.findByTestId("music-track-title")).toHaveTextContent("Track A");

      const audioEl = document.querySelector("audio") as HTMLAudioElement;
      expect(audioEl).toBeTruthy();

      // 1) Explicit play failure (autoplay / policy blocked) -> handled gracefully without crashing, stays paused
      playSpy.mockRejectedValueOnce(new DOMException("Autoplay blocked", "NotAllowedError"));
      await user.click(screen.getByRole("button", { name: "播放" }));
      await waitFor(() => expect(playSpy).toHaveBeenCalled());
      expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument();

      // 2) Explicit play success -> transitions to playing state & Pause button appears
      await user.click(screen.getByRole("button", { name: "播放" }));
      expect(await screen.findByRole("button", { name: "暂停" })).toBeInTheDocument();
      expect(audioEl.paused).toBe(false);

      // 3) Switch to Track B -> updates title & keeps playback active
      await user.click(screen.getByRole("button", { name: "下一首" }));
      await waitFor(() => {
        expect(screen.getByTestId("music-track-title")).toHaveTextContent("Track B");
      });

      // 4) Closing PreviewModal unmounts audio and pauses playback cleanly
      pauseSpy.mockClear();
      await user.click(screen.getByRole("button", { name: "关闭预览" }));
      expect(await screen.findByTestId("preview-closed-marker")).toBeInTheDocument();
      expect(document.querySelector("audio")).toBeNull();
      expect(pauseSpy).toHaveBeenCalled();
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });
});

// =========================================================================
// 26. STAGE 3: PERF-2 PAGED LISTING, SORTING MODULE & TRASH FETCH OPTIMIZATION
// =========================================================================
describe("26. Stage 3: PERF-2 Paged Listing, Sorting Module & Trash Fetch Optimization", () => {
  afterEach(() => {
    delete (mockVaultApi as Record<string, unknown>).listPaged;
    act(() => {
      setGlobalLanguage("zh-CN", { persistStorage: false, syncDesktop: false });
    });
  });

  const makePageFile = (id: string, name: string, updatedAt = "2026-02-01T10:00:00Z"): FileEntry => ({
    ...sampleActiveFile,
    id,
    blob_id: "",
    name,
    size: 1024,
    created_at: "2026-02-01T09:00:00Z",
    updated_at: updatedAt,
  });

  it("sorting.ts: sorts naturally and breaks ties deterministically by id across normal and trash views", () => {
    expect(naturalCompare("file2.txt", "file10.txt")).toBeLessThan(0);
    expect(["中", "阿", "file1", "file01"].sort(naturalCompare))
      .toEqual(["file1", "file01", "中", "阿"]);
    expect(naturalCompare("alpha", "ALPHA")).toBeGreaterThan(0);
    expect(naturalCompare("第9007199254740992章", "第9007199254740993章")).toBeLessThan(0);
    expect(naturalCompare("🌸", "阿")).toBeGreaterThan(0);

    const sameTsA = makePageFile("id-b", "same.txt", "2026-02-01T10:00:00Z");
    const sameTsB = makePageFile("id-a", "same.txt", "2026-02-01T10:00:00Z");
    const num10 = makePageFile("id-10", "item10.txt", "2026-02-01T10:00:00Z");
    const num2 = makePageFile("id-2", "item2.txt", "2026-02-01T10:00:00Z");

    const byName = sortFiles([num10, sameTsA, num2, sameTsB], "name", "asc");
    expect(byName.map((f) => f.id)).toEqual(["id-2", "id-10", "id-a", "id-b"]);

    const f1: FolderEntry = { ...sampleFolder, id: "z-id", name: "Folder" };
    const f2: FolderEntry = { ...sampleFolder, id: "a-id", name: "Folder" };
    expect(sortFolders([f1, f2], undefined, "name", "asc").map((f) => f.id)).toEqual([
      "a-id",
      "z-id",
    ]);

    const t1 = { folder: { ...f1, deleted_at: "2026-02-02T00:00:00Z" }, nested_files: 1, nested_bytes: 10 };
    const t2 = { folder: { ...f2, deleted_at: "2026-02-02T00:00:00Z" }, nested_files: 1, nested_bytes: 10 };
    expect(sortTrashFolders([t1, t2], "deleted_at", "desc").map((i) => i.folder.id)).toEqual([
      "a-id",
      "z-id",
    ]);

    const tf1 = { ...sameTsA, deleted_at: "2026-02-02T00:00:00Z" };
    const tf2 = { ...sameTsB, deleted_at: "2026-02-02T00:00:00Z" };
    expect(sortTrashFiles([tf1, tf2], "deleted_at", "desc").map((f) => f.id)).toEqual([
      "id-a",
      "id-b",
    ]);
  });

  it("animates files and folders together on every sort response, including a mid-flight reversal", async () => {
    const files = [makePageFile("a", "a.txt"), makePageFile("b", "b.txt")];
    const folders = ["a", "b"].map(id => ({ ...sampleFolder, id, name: id }));
    const page = { ...makeListing(), folders, all_folders: folders, files, total_files: 2, revision: 1, has_more: false };
    let finish!: () => void;
    const requests = vi.fn((q: PagedListingQuery) =>
      new Promise<PagedListingResponse>(resolve => {
        finish = () => resolve({ ...page, files: q.sort_dir === "desc" ? [...files].reverse() : files });
      })
    ).mockResolvedValueOnce(page);
    (mockVaultApi as Record<string, unknown>).listPaged = requests;

    // jsdom has no layout engine. Give each card a 100px slot and control
    // animation progress independently of React's intermediate renders.
    const left = vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.flipKey ? Array.from(this.parentElement!.children).indexOf(this) * 100 : 0;
    });
    const starts = new Map<string, string>();
    let progress = 1;
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, "animate");
    Object.defineProperty(HTMLDivElement.prototype, "animate", {
      configurable: true,
      value(this: HTMLDivElement, frames: Keyframe[]) {
        if (this.dataset.flipKey) starts.set(this.dataset.flipKey, String(frames[0].transform));
        return { cancel: vi.fn(), effect: { getComputedTiming: () => ({ progress }) } };
      },
    });
    try {
      renderWithDialog(<App />);
      await screen.findByTitle("a.txt");
      const order = () => Array.from(document.querySelectorAll<HTMLElement>("[data-flip-key]"), e => e.dataset.flipKey);
      for (const [index, dx] of [-100, 100, -100, 50].entries()) {
        starts.clear();
        progress = index === 3 ? 0.5 : 1;
        const previous = order();
        fireEvent.click(screen.getByTitle(/点击切换[升降]序/));
        expect(requests).toHaveBeenCalledTimes(index + 2);
        expect(order()).toEqual(previous);
        expect(starts.size).toBe(0);
        await act(async () => finish());
        expect(starts.size).toBe(4);
        expect(starts.get("folder-a")).toContain(`translate3d(${dx}px,`);
        expect(starts.get("file-a")).toContain(`translate3d(${dx}px,`);
      }
    } finally {
      left.mockRestore();
      if (descriptor) Object.defineProperty(HTMLDivElement.prototype, "animate", descriptor);
      else Reflect.deleteProperty(HTMLDivElement.prototype, "animate");
    }
  });

  it("PERF-2: paginates via keyset cursor, supports cross-page Shift/Ctrl+A selection, and recovers on revision_changed", async () => {
    useContinuousPages();
    const user = userEvent.setup();
    const f1 = makePageFile("p1-1", "alpha.txt", "2026-02-04T10:00:00Z");
    const f2 = makePageFile("p1-2", "beta.txt", "2026-02-03T10:00:00Z");
    const f3 = makePageFile("p2-1", "gamma.txt", "2026-02-02T10:00:00Z");
    const f4 = makePageFile("p2-2", "delta.txt", "2026-02-01T10:00:00Z");
    const freshFile = makePageFile("p-fresh", "fresh-after-rev.txt", "2026-02-05T10:00:00Z");

    const listPagedMock = vi.fn(async (query: PagedListingQuery): Promise<PagedListingResponse> => {
      if (!query.cursor) {
        return {
          revision: 10,
          files: [f1, f2],
          total_files: 4,
          has_more: true,
          next_cursor: "cursor-page-2",
          folders: [],
          all_folders: [],
          stats: { ...makeUnlockedStatus().stats!, total_files: 4 },
        };
      }
      if (query.cursor === "cursor-page-2") {
        return {
          revision: 10,
          files: [f2, f3, f4], // includes duplicate f2 to verify deduplication
          total_files: 4,
          has_more: false,
          next_cursor: null,
        };
      }
      return {
        revision: 11,
        revision_changed: true,
        files: [freshFile],
        total_files: 1,
        has_more: false,
        next_cursor: null,
        folders: [],
        all_folders: [],
        stats: { ...makeUnlockedStatus().stats!, total_files: 1 },
      };
    });
    (mockVaultApi as Record<string, unknown>).listPaged = listPagedMock;

    const { unmount } = renderWithDialog(<App />);
    expect(await screen.findByTitle("alpha.txt")).toBeInTheDocument();
    expect(screen.getByTitle("beta.txt")).toBeInTheDocument();
    expect(screen.queryByTitle("gamma.txt")).not.toBeInTheDocument();
    expect(screen.getByText(/已加载 2 \/ 4 个文件/)).toBeInTheDocument();
    expect(mockVaultApi.list).not.toHaveBeenCalled();

    // Load page 2 via Load More button
    await user.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByTitle("gamma.txt")).toBeInTheDocument();
    expect(screen.getByTitle("delta.txt")).toBeInTheDocument();
    expect(screen.getAllByTitle("beta.txt")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "加载更多" })).not.toBeInTheDocument();

    expect(listPagedMock).toHaveBeenCalledTimes(2);
    expect(listPagedMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        cursor: "cursor-page-2",
        include_meta: false,
        limit: 200,
      })
    );

    // Cross-page Shift range selection (page 1 first item -> page 2 last item selects all 4)
    await enterSelection(user);
    await user.click(screen.getByRole("checkbox", { name: "选择 alpha.txt" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 delta.txt" }), { shiftKey: true });
    const toolbar = await screen.findByRole("toolbar", { name: "批量操作栏" });
    expect(toolbar).toHaveTextContent("4 个文件");

    // Escape clears selection; Ctrl+A selects all 4 loaded items
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("toolbar", { name: "批量操作栏" })).not.toBeInTheDocument();
    });
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    expect(await screen.findByRole("toolbar", { name: "批量操作栏" })).toHaveTextContent("4 个文件");
    unmount();

    // Verify revision_changed replaces stale page 1 cleanly
    listPagedMock.mockClear();
    listPagedMock.mockImplementationOnce(async () => ({
      revision: 10,
      files: [f1, f2],
      total_files: 4,
      has_more: true,
      next_cursor: "cursor-stale-rev",
      folders: [],
      all_folders: [],
      stats: { ...makeUnlockedStatus().stats!, total_files: 4 },
    }));
    renderWithDialog(<App />);
    expect(await screen.findByTitle("alpha.txt")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByTitle("fresh-after-rev.txt")).toBeInTheDocument();
    expect(screen.queryByTitle("alpha.txt")).not.toBeInTheDocument();
  });

  it("RV-020: drops stale in-flight loadNextPage response when search changes before page 2 resolves", async () => {
    useContinuousPages();
    const user = userEvent.setup();
    const f1 = makePageFile("rv-p1", "initial-doc.txt");
    const fStale = makePageFile("rv-stale", "stale-page2.txt");
    const fSearch = makePageFile("rv-search", "matched-query.txt");

    let resolveStalePage2!: (res: PagedListingResponse) => void;
    const stalePage2Promise = new Promise<PagedListingResponse>((resolve) => {
      resolveStalePage2 = resolve;
    });

    const listPagedMock = vi.fn((query: PagedListingQuery): Promise<PagedListingResponse> => {
      if (query.cursor === "c-slow") {
        return stalePage2Promise;
      }
      if (query.search === "matched") {
        return Promise.resolve({
          revision: 20,
          files: [fSearch],
          total_files: 1,
          has_more: false,
          next_cursor: null,
          folders: [],
          all_folders: [],
          stats: { ...makeUnlockedStatus().stats!, total_files: 2 },
        });
      }
      return Promise.resolve({
        revision: 20,
        files: [f1],
        total_files: 2,
        has_more: true,
        next_cursor: "c-slow",
        folders: [],
        all_folders: [],
        stats: { ...makeUnlockedStatus().stats!, total_files: 2 },
      });
    });
    (mockVaultApi as Record<string, unknown>).listPaged = listPagedMock;

    renderWithDialog(<App />);
    expect(await screen.findByTitle("initial-doc.txt")).toBeInTheDocument();

    // Trigger page 2 load (stays in-flight)
    await user.click(screen.getByRole("button", { name: "加载更多" }));
    await waitFor(() => {
      expect(listPagedMock).toHaveBeenCalledWith(expect.objectContaining({ cursor: "c-slow" }));
    });

    // Type search query before page 2 returns
    const searchInput = screen.getByPlaceholderText("搜索名称或标签");
    await user.type(searchInput, "matched");
    expect(await screen.findByTitle("matched-query.txt")).toBeInTheDocument();

    // Now resolve the stale page 2 response -> must be dropped!
    await act(async () => {
      resolveStalePage2({
        revision: 20,
        files: [fStale],
        total_files: 2,
        has_more: false,
        next_cursor: null,
      });
      await Promise.resolve();
    });

    expect(screen.getByTitle("matched-query.txt")).toBeInTheDocument();
    expect(screen.queryByTitle("stale-page2.txt")).not.toBeInTheDocument();
  });

  it("PERF-2 trashMode: skips fetching normal files when browsing Trash and uses limit=0 meta refresh after restore", async () => {
    const user = userEvent.setup();
    const trashedSubfolder: FolderEntry = {
      id: "tf-sub-1",
      parent_id: null,
      name: "OldTrashDir",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      deleted_at: "2026-02-01T00:00:00Z",
    };
    const trashedFile: FileEntry = {
      ...makePageFile("tf-file-1", "deleted-note.txt"),
      folder_id: "tf-sub-1",
      deleted_at: "2026-02-01T00:00:00Z",
    };

    const listPagedMock = vi.fn(async (query: PagedListingQuery): Promise<PagedListingResponse> => ({
      revision: 30,
      files: query.limit === 0 ? [] : [makePageFile("norm-1", "normal.txt")],
      total_files: 1,
      has_more: false,
      next_cursor: null,
      folders: [],
      all_folders: [],
      stats: { ...makeUnlockedStatus().stats!, total_files: 1, trash_items_count: 1, trash_files_count: 1 },
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = listPagedMock;

    mockVaultApi.listTrash.mockImplementation(async (folderId: string | null) => {
      if (folderId === "tf-sub-1") {
        return {
          folders: [],
          files: [trashedFile],
          breadcrumbs: [trashedSubfolder],
          total_trashed_files: 1,
          total_trashed_bytes: 1024,
        };
      }
      return {
        folders: [{ folder: trashedSubfolder, nested_files: 1, nested_bytes: 1024 }],
        files: [],
        breadcrumbs: [],
        total_trashed_files: 1,
        total_trashed_bytes: 1024,
      };
    });
    mockVaultApi.restoreFile.mockResolvedValueOnce(undefined);

    renderWithDialog(<App />);
    expect(await screen.findByTitle("normal.txt")).toBeInTheDocument();
    expect(listPagedMock).toHaveBeenCalledTimes(1);

    // Switch to Trash -> must NOT re-fetch normal files
    await user.click(screen.getByRole("button", { name: /^回收站/ }));
    expect(await screen.findByText("OldTrashDir")).toBeInTheDocument();
    expect(listPagedMock).toHaveBeenCalledTimes(1);

    // Enter trashed subfolder -> still must NOT re-fetch normal files
    await user.click(screen.getByText("OldTrashDir"));
    expect(await screen.findByText("deleted-note.txt")).toBeInTheDocument();
    expect(listPagedMock).toHaveBeenCalledTimes(1);

    // Restore file in Trash -> refreshes sidebar stats with metadata-only limit=0 query!
    await user.click(screen.getByRole("button", { name: "还原" }));
    await waitFor(() => {
      expect(mockVaultApi.restoreFile).toHaveBeenCalledWith("tf-file-1");
    });
    await waitFor(() => {
      expect(listPagedMock).toHaveBeenCalledTimes(2);
    });
    expect(listPagedMock).toHaveBeenLastCalledWith({ limit: 0, include_meta: true });
  });
});

describe("Paging across changes to the underlying list", () => {
  const one = { ...sampleActiveFile, id: "one", name: "one.md" };
  const two = { ...sampleActiveFile, id: "two", name: "two.md" };
  const firstPage = {
    revision: 10, files: [one], total_files: 2, has_more: true, next_cursor: "old-cursor",
    folders: [], all_folders: [], stats: makeUnlockedStatus().stats!,
  };

  function install(fn: (q: PagedListingQuery) => Promise<PagedListingResponse>) {
    useContinuousPages();
    (mockVaultApi as Record<string, unknown>).listPaged = fn;
  }

  afterEach(() => {
    delete (mockVaultApi as Record<string, unknown>).listPaged;
  });

  it("removes a stale selection when the replacement page has the same length", async () => {
    const user = userEvent.setup();
    install(async q => q.cursor ? {
      ...firstPage, revision: 11, revision_changed: true, files: [two],
      total_files: 1, has_more: false, next_cursor: null,
    } : firstPage);
    renderWithDialog(<App />);
    fireEvent.click(await screen.findByTitle("one.md"), { ctrlKey: true });
    expect(screen.getByRole("checkbox", { name: "选择 one.md" })).toHaveAttribute("aria-checked", "true");
    await user.click(screen.getByRole("button", { name: "加载更多" }));
    await screen.findByTitle("two.md");
    expect(screen.queryByTitle("one.md")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "选择 two.md" })).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "批量操作栏" })).toBeNull();
  });

  it("refetches missing metadata after a folder rename invalidates a cursor", async () => {
    const user = userEvent.setup();
    const renamed = { ...sampleFolder, name: "RenamedWorkDocs" };
    let changed = false;
    install(async q => {
      if (!changed) return { ...firstPage, folders: [sampleFolder], all_folders: [sampleFolder] };
      if (q.cursor && q.include_meta === false) {
        return {
          revision: 11, revision_changed: true, files: [one],
          total_files: 2, has_more: true, next_cursor: "next",
        };
      }
      return { ...firstPage, revision: 11, folders: [renamed], all_folders: [renamed] };
    });
    renderWithDialog(<App />);
    await screen.findByTitle("one.md");
    expect(screen.getAllByText("WorkDocs").length).toBeGreaterThan(0);
    changed = true;
    await user.click(screen.getByRole("button", { name: "加载更多" }));
    expect((await screen.findAllByText("RenamedWorkDocs")).length).toBeGreaterThan(0);
    expect(screen.queryByText("WorkDocs")).toBeNull();
  });

  it("cannot send an old cursor while the first page of a new query is pending", async () => {
    let finish!: (r: PagedListingResponse) => void;
    const pending = new Promise<PagedListingResponse>(resolve => { finish = resolve; });
    const requests: PagedListingQuery[] = [];
    install(async q => {
      requests.push(q);
      return q.search ? pending : firstPage;
    });
    renderWithDialog(<App />);
    await screen.findByTitle("one.md");
    fireEvent.change(screen.getByPlaceholderText("搜索名称或标签"), { target: { value: "two" } });
    await waitFor(() => expect(requests.some(q => q.search === "two")).toBe(true));
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
    await act(async () => {
      finish({ ...firstPage, files: [two], has_more: false, next_cursor: null, total_files: 1 });
      await pending;
    });
    expect(screen.getByTitle("two.md")).toBeInTheDocument();
    expect(requests.some(q => q.search && q.cursor)).toBe(false);
  });
});

describe("Batch feedback reports the actual mutation count", () => {
  it.each(["delete", "restore", "purge"])("reports a skipped file for partial %s", async op => {
    const user = userEvent.setup();
    const files = [sampleActiveFile, { ...sampleActiveFile, id: "file-2", name: "two.md" }];
    mockVaultApi.list.mockResolvedValue({ ...makeListing(), files, folders: [] });
    mockVaultApi.listTrash.mockResolvedValue({
      ...makeTrashListing(), folders: [],
      files: files.map(f => ({ ...f, deleted_at: "2026-02-04T00:00:00Z" })),
    });
    const api = op === "delete" ? mockVaultApi.batchDeleteItems
      : op === "restore" ? mockVaultApi.batchRestoreItems : mockVaultApi.batchPurgeItems;
    api.mockResolvedValueOnce(1);
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    if (op !== "delete") {
      await user.click(screen.getByRole("button", { name: /^回收站/ }));
      await waitFor(() => expect(mockVaultApi.listTrash).toHaveBeenCalled());
      await screen.findByTitle("notes.md");
    }
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    const bar = await screen.findByRole("toolbar", { name: "批量操作栏" });
    expect(bar).toHaveTextContent("已选 2 个文件");
    const name = op === "delete" ? /批量移入回收站/ : op === "restore" ? /批量还原/ : /批量彻底删除/;
    await user.click(within(bar).getByRole("button", { name }));
    if (op !== "restore") {
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", {
        name: op === "delete" ? "移入回收站" : "彻底删除",
      }));
    }
    expect(api).toHaveBeenCalledWith(expect.arrayContaining(["file-1", "file-2"]), []);
    expect(await screen.findByText(/1 个文件.*另有 1 个文件未变更/)).toBeInTheDocument();
  });
});

describe("Paginated preview navigation", () => {
  afterEach(() => {
    delete (mockVaultApi as Record<string, unknown>).listPaged;
  });

  it("restores neighbours on a Web preview link when the first page contains only folders", async () => {
    const user = userEvent.setup();
    const images: FileEntry[] = [1, 2, 3].map((n) => ({
      ...sampleActiveFile, folder_id: null, id: "image_" + n, kind: "image", mime_type: "image/png", name: n + ".png",
    }));
    const folders = Array.from({ length: 100 }, (_, i) => ({
      ...sampleFolder, id: "root_" + i, name: "Folder " + i,
    }));
    const pages = vi.fn(async (q: PagedListingQuery) => ({
      revision: 11, files: q.preview_kind ? images : [], total_files: 3,
      has_more: !q.preview_kind, next_cursor: null, previous_cursor: null,
      folders, all_folders: folders, stats: makeUnlockedStatus().stats!,
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = pages;
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue({
      unlocked: true, authenticated: true, allow_lan_unlock: false, read_only: false,
      idle_remaining_secs: 900, state: "unlocked",
    });
    mockVaultApi.getFileDetails.mockResolvedValue({ entry: images[1] });
    mockVaultApi.getStreamUrl.mockImplementation(async (id: string) => "/sample/" + id);
    window.history.replaceState(null, "", "/#/?p=image_2");
    try {
      renderWithDialog(<App />);
      expect(await screen.findByAltText("2.png")).toBeInTheDocument();
      const prev = await screen.findByTitle("上一个");
      await waitFor(() => expect(prev).toBeEnabled());
      expect(screen.getByTitle("下一个")).toBeEnabled();
      await user.click(prev);
      expect(await screen.findByAltText("1.png")).toBeInTheDocument();
      expect(pages.mock.calls.filter(([q]) => !!q.preview_kind)).toHaveLength(1);
      expect(document.querySelector('[data-flip-key="file-image_1"]')).toBeNull();
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("advances from image 200 to 201 without appending to the grid", async () => {
    const user = userEvent.setup();
    const image = (n: number): FileEntry => ({
      ...sampleActiveFile, id: "img" + n, kind: "image", mime_type: "image/png", name: n + ".png",
    });
    const files = Array.from({ length: 200 }, (_, i) => image(i + 1));
    const pages = vi.fn(async (q: PagedListingQuery) => ({
      revision: 10, files: q.cursor ? [image(201)] : files, total_files: 201,
      has_more: !q.cursor, next_cursor: q.cursor ? null : "p2",
      folders: [], all_folders: [], stats: makeUnlockedStatus().stats!,
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = pages;
    mockVaultApi.getStreamUrl.mockImplementation(async (id: string) => "/sample/" + id);
    renderWithDialog(<App />);
    await user.click(await screen.findByTitle("200.png"));
    const next = await screen.findByTitle("下一个", {}, { timeout: 3000 });
    await waitFor(() => expect(next).toBeEnabled());
    expect(pages).toHaveBeenCalledWith(expect.objectContaining({
      cursor: "p2", preview_kind: "image", include_meta: false,
    }));
    await user.click(next);
    expect(await screen.findByAltText("201.png")).toBeInTheDocument();
    expect(document.querySelector('[data-flip-key="file-img201"]')).toBeNull();
  }, 10000);
});

describe("Library controls and organization tools", () => {
  afterEach(() => {
    delete (mockVaultApi as Record<string, unknown>).listPaged;
  });

  it("scopes folder searches, displays parents, and clears the search when entering a result", async () => {
    const user = userEvent.setup();
    const child = { ...sampleFolder, parent_id: sampleFolder.id, name: "Notes folder", id: "child" };
    const note = { ...sampleActiveFile, folder_id: child.id };
    const pages = vi.fn(async (q: PagedListingQuery) => ({
      revision: 1, stats: makeUnlockedStatus().stats!, has_more: false,
      files: q.search && q.filters?.scope !== "current" ? [note] : [],
      total_files: q.search && q.filters?.scope !== "current" ? 1 : 0,
      folders: q.search || q.folder_id === sampleFolder.id ? [child] : q.folder_id ? [] : [sampleFolder],
      all_folders: [sampleFolder, child],
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = pages;
    renderWithDialog(<App />);
    await user.click(await screen.findByTitle(sampleFolder.name));
    await screen.findByTitle(child.name);
    const field = screen.getByPlaceholderText("搜索名称或标签");
    await user.type(field, "notes");
    await screen.findByTitle("notes.md");
    expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({
      search: "notes", folder_id: sampleFolder.id, filters: { scope: "subtree", tags: [], tag_match: "any" },
    }));
    expect(screen.getByText("/WorkDocs/Notes folder")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "仅当前目录" }));
    await waitFor(() => expect(screen.queryByTitle("notes.md")).toBeNull());
    expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({
      folder_id: sampleFolder.id, filters: expect.objectContaining({ scope: "current" }),
    }));
    await user.click(screen.getByRole("button", { name: "全库" }));
    await screen.findByTitle("notes.md");
    expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({
      folder_id: null, filters: expect.objectContaining({ scope: "all" }),
    }));
    await user.click(screen.getByTitle(child.name));
    await waitFor(() => expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({
      folder_id: child.id, search: null,
    })));
    expect(field).toHaveValue("");
    expect(document.querySelector("[data-search-filters]")).toBeNull();
  });

  it("keeps the tag menu's animation surface across a direct toolbar open and outside dismissal", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    const trigger = screen.getByRole("button", { name: "搜索范围和标签" });
    const menu = document.querySelector('[data-library-search][role="group"]')!;
    expect(menu).toHaveAttribute("aria-hidden", "true");
    await user.click(trigger);
    expect(screen.getByRole("group", { name: "按标签筛选" })).toBe(menu);
    await user.click(document.body);
    expect(document.querySelector("[data-search-filters]")).toBeNull();
    expect(menu).toBeInTheDocument();
    expect(menu).toHaveAttribute("aria-hidden", "true");
    expect(menu).toHaveStyle({ pointerEvents: "none" });
  });

  it("defaults to any selected tag, switches to all, keeps the filters on page 2 and resets the page", async () => {
    const user = userEvent.setup();
    const pages = vi.fn(async (q: PagedListingQuery) => ({
      ...makeListing(), files: [{ ...sampleActiveFile, tags: ["旅行"] }],
      tag_catalog: [{ name: "旅行", count: 12 }, { name: "家人", count: 7 }],
      revision: 2, has_more: !q.page_start, total_files: 150,
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = pages;
    renderWithDialog(<App />);
    await user.click(await screen.findByRole("button", { name: "筛选标签「旅行」" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "按标签筛选" }));
    await user.click(screen.getByRole("button", { name: "家人" }));
    const any = { scope: "all", tags: ["旅行", "家人"], tag_match: "any" };
    await waitFor(() => expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({
      filters: any, search: null, page_start: 0,
    })));
    expect(screen.getByRole("button", { name: "包含任一" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({
      filters: any, page_start: 100,
    })));
    await user.click(screen.getByRole("button", { name: "同时包含" }));
    await waitFor(() => expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({
      filters: { ...any, tag_match: "all" }, page_start: 0,
    })));
    await user.click(screen.getByRole("button", { name: "清空搜索和筛选" }));
    await waitFor(() => expect(pages.mock.calls.at(-1)?.[0].filters).toBeUndefined());
    expect(screen.queryByRole("button", { name: "取消筛选「旅行」" })).toBeNull();
  });

  it("keeps selected tags across categories and shows additional labels without opening the file", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      ...makeListing(), files: [{ ...sampleActiveFile, tags: ["日记", "工作", "山海"] }],
    });
    renderWithDialog(<App />);
    await user.click(await screen.findByRole("button", { name: "展开或收起此项的标签" }));
    await user.click(screen.getByRole("button", { name: "筛选标签「山海」" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const filters = { scope: "all", tag_match: "any", tags: ["山海"] };
    const sidebar = within(document.querySelector("aside")!);
    await user.click(sidebar.getByRole("button", { name: /^文本与笔记/ }));
    await waitFor(() => expect(mockVaultApi.list).toHaveBeenLastCalledWith(null, "text", "", filters));
    await user.click(sidebar.getByRole("button", { name: /^全部文件/ }));
    await waitFor(() => expect(mockVaultApi.list).toHaveBeenLastCalledWith(null, null, "", filters));
    await user.click(screen.getByRole("button", { name: "编辑「notes.md」的标签" }));
    expect(await screen.findByRole("dialog", { name: "编辑标签" })).toBeInTheDocument();
  });

  it("keeps a compact keyword visible and reopens it from the filter row", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle(sampleActiveFile.name);
    await user.click(document.querySelector("[data-compact-search-btn]")!);
    await user.type(screen.getByRole("textbox", { name: "搜索名称或标签输入框" }), "会议{Enter}");
    expect(document.querySelector("[data-compact-search-overlay]")).toBeNull();
    await user.click(within(document.querySelector("[data-search-filters]")!).getByText("会议"));
    expect(screen.getByRole("textbox", { name: "搜索名称或标签输入框" })).toHaveValue("会议");
  });

  it("updates file and folder tags in one edit while leaving mixed tags untouched", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockResolvedValue({
      ...makeListing(), files: [{ ...sampleActiveFile, tags: ["旅行", "旧标签"] }],
      folders: [{ ...sampleFolder, tags: ["旧标签"] }],
    });
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await enterSelection(user);
    await user.click(screen.getByTitle(sampleFolder.name));
    await user.click(screen.getByTitle("notes.md"));
    const bar = within(await screen.findByRole("toolbar", { name: "批量操作栏" }));
    await user.click(bar.getByRole("button", { name: "编辑标签" }));
    const editor = within(await screen.findByRole("dialog", { name: "编辑标签" }));
    const mixed = editor.getByRole("checkbox", { name: "旅行" });
    expect(mixed).toHaveAttribute("aria-checked", "mixed");
    await user.click(editor.getByRole("button", { name: "全部移除" }));
    expect(mixed).toHaveAttribute("aria-checked", "false");
    await user.click(editor.getByRole("button", { name: "撤销「旅行」的修改" }));
    expect(mixed).toHaveAttribute("aria-checked", "mixed");
    await user.click(editor.getByRole("checkbox", { name: "旧标签" }));
    await user.type(editor.getByRole("textbox"), " 家人 {Enter}旅行照");
    await user.click(editor.getByRole("button", { name: "保存标签" }));
    await waitFor(() => expect(mockVaultApi.updateTags).toHaveBeenCalledWith({
      file_ids: [sampleActiveFile.id], folder_ids: [sampleFolder.id], add: ["家人", "旅行照"], remove: ["旧标签"],
    }));
    expect(mockVaultApi.updateTags).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the tag editor for single entries and retains edits after a save error", async () => {
    const user = userEvent.setup();
    mockVaultApi.updateTags.mockRejectedValueOnce(new Error("save failed"));
    renderWithDialog(<App />);
    fireEvent.contextMenu(await screen.findByTitle("notes.md"));
    await user.click(screen.getByRole("button", { name: "编辑标签" }));
    const editor = within(await screen.findByRole("dialog", { name: "编辑标签" }));
    await user.type(editor.getByRole("textbox"), "个人");
    await user.click(editor.getByRole("button", { name: "保存标签" }));
    expect(await editor.findByRole("alert")).toHaveTextContent("save failed");
    expect(editor.getByRole("textbox")).toHaveValue("个人");
    await user.click(editor.getByRole("button", { name: "保存标签" }));
    expect(mockVaultApi.updateTags).toHaveBeenLastCalledWith({
      file_ids: [sampleActiveFile.id], folder_ids: [], add: ["个人"], remove: [],
    });
    await user.click(screen.getByRole("button", { name: "更多操作 WorkDocs" }));
    await user.click(screen.getByRole("button", { name: "编辑标签" }));
    const folder = within(await screen.findByRole("dialog", { name: "编辑标签" }));
    await user.type(folder.getByRole("textbox"), "工作");
    await user.click(folder.getByRole("button", { name: "保存标签" }));
    expect(mockVaultApi.updateTags).toHaveBeenLastCalledWith({
      file_ids: [], folder_ids: [sampleFolder.id], add: ["工作"], remove: [],
    });
  });

  it("discards search controls, tag drafts and late save results on lock", async () => {
    const user = userEvent.setup();
    let finish!: (count: number) => void;
    mockVaultApi.updateTags.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mockVaultApi.lockVault.mockImplementationOnce(async () => {
      mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus({ state: "locked", stats: null }));
    });
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await user.type(screen.getByPlaceholderText("搜索名称或标签"), "secret-query");
    await user.click(screen.getByRole("button", { name: "编辑「notes.md」的标签" }));
    const dialog = within(screen.getByRole("dialog", { name: "编辑标签" }));
    await user.type(dialog.getByRole("textbox"), "private-draft");
    await user.click(dialog.getByRole("button", { name: "保存标签" }));
    expect(mockVaultApi.updateTags).toHaveBeenCalledOnce();
    // An external lock may occur while saving, even if the dialog has trapped focus.
    fireEvent.click(screen.getByRole("button", { name: "立即锁定" }));
    const password = await screen.findByPlaceholderText("输入保险箱主密码...");
    mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus());
    await user.type(password, "test-only{Enter}");
    await screen.findByTitle("notes.md");
    expect(screen.getByPlaceholderText("搜索名称或标签")).toHaveValue("");
    expect(screen.queryByRole("dialog", { name: "编辑标签" })).toBeNull();
    expect(document.querySelector("[data-search-filters]")).toBeNull();
    const requests = mockVaultApi.list.mock.calls.length;
    await act(async () => finish(1));
    expect(mockVaultApi.list.mock.calls).toHaveLength(requests);
    expect(screen.queryByText("已更新 1 项的标签")).toBeNull();
  });

  it("allows read-only WebUI tag search without offering editing or exposing labels in routes", async () => {
    const user = userEvent.setup();
    mockVaultApi.isDesktop.mockReturnValue(false);
    mockVaultApi.getLanAuthStatus.mockResolvedValue({
      unlocked: true, authenticated: true, allow_lan_unlock: false, read_only: true,
      idle_remaining_secs: 900, state: "unlocked",
    });
    mockVaultApi.list.mockResolvedValue({
      ...makeListing(), files: [{ ...sampleActiveFile, tags: ["private-tag"] }],
    });
    renderWithDialog(<App />);
    await user.click(await screen.findByRole("button", { name: "筛选标签「private-tag」" }));
    await waitFor(() => expect(mockVaultApi.list).toHaveBeenCalledWith(null, null, "", {
      scope: "all", tags: ["private-tag"], tag_match: "any",
    }));
    expect(window.location.href).not.toContain("private-tag");
    fireEvent.contextMenu(screen.getByTitle("notes.md"));
    expect(screen.queryByRole("button", { name: "编辑标签" })).toBeNull();
    expect(mockVaultApi.updateTags).not.toHaveBeenCalled();
  });

  it("switches the main workspace to File tools and leaves only the current sidebar item selected", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await enterSelection(user);
    const tools = screen.getByRole("button", { name: "文件工具" });
    await user.click(tools);
    const page = await screen.findByRole("main", { name: "文件工具" });
    await within(page).findByRole("tab", { name: "空间分析", selected: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelectorAll('aside [aria-current="page"]')).toHaveLength(1);
    expect(tools).toHaveAttribute("aria-current", "page");
    expect(page.querySelector("[data-file-id], [data-header-toolbar-row], [role=toolbar]")).toBeNull();
    await user.keyboard("{Control>}a{/Control}{Escape}");
    expect(within(page).getByRole("tablist")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^回收站/ }));
    await screen.findByText("secret_diary.md");
    expect(tools).not.toHaveAttribute("aria-current");
    await user.click(tools);
    expect(document.querySelectorAll('aside [aria-current="page"]')).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: /^全部文件/ }));
    await screen.findByTitle("notes.md");
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("saves import filters per vault and validates name patterns before saving", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("tab", { name: "导入设置" }));
    const panel = within(await screen.findByTestId("import-settings"));
    expect(panel.getByRole("switch", { name: "跳过常见系统文件" })).toBeChecked();
    await user.click(panel.getByRole("switch", { name: /macOS/ }));
    const rules = panel.getByRole("textbox", { name: "自定义忽略规则" });
    fireEvent.change(rules, { target: { value: "dir/file.tmp" } });
    expect(panel.getByRole("alert")).toBeInTheDocument();
    const save = panel.getByRole("button", { name: "保存设置" });
    expect(save).toBeDisabled();
    fireEvent.change(rules, { target: { value: " *.tmp \n\n备份?.log " } });
    await user.click(screen.getByRole("tab", { name: "常规" }));
    await user.click(screen.getByRole("tab", { name: "导入设置" }));
    await user.click(screen.getByRole("button", { name: "保存设置" }));
    expect(mockVaultApi.setImportSettings).toHaveBeenCalledWith({
      skip_system_files: true, skip_macos_metadata: true, skip_dot_names: false,
      patterns: ["*.tmp", "备份?.log"], show_skipped: true,
    });
    expect(await screen.findByText("已保存，下次导入时生效")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "恢复默认" }));
    expect(screen.getByRole("textbox", { name: "自定义忽略规则" })).toHaveValue("");
    expect(screen.getByRole("switch", { name: /macOS/ })).not.toBeChecked();
  });

  it("shows the verification phase after encryption and keeps muted skips available in the sidebar", async () => {
    const user = userEvent.setup();
    let encrypted!: () => void;
    let finish!: () => void;
    mockVaultApi.onImportProgress.mockImplementationOnce(async cb => {
      encrypted = () => cb({ current_name: "", completed_files: 1, total_files: 1 });
      return () => {};
    });
    mockVaultApi.pickLocalFilesToImport.mockResolvedValueOnce(["C:\\Demo\\a.txt", "C:\\Demo\\.DS_Store"]);
    mockVaultApi.importLocalFilesDetailed.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({
        entries: [sampleActiveFile], skipped: 1, show_skipped: false,
        skipped_items: [{ path: ".DS_Store", is_folder: false, reason: "system_file" }],
        shred_report: { requested: true, deleted_count: 1, skipped_changed: [], skipped_linked: [], failed_paths: [] },
      });
    }));
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await user.click(screen.getByRole("button", { name: "加密导入" }));
    await user.click(screen.getByRole("checkbox", { name: /导入后粉碎已入库的原件/ }));
    await user.click(screen.getByRole("button", { name: "选择文件..." }));
    await user.click(await screen.findByRole("button", { name: "导入并粉碎原文件" }));
    await waitFor(() => expect(mockVaultApi.importLocalFilesDetailed).toHaveBeenCalled());
    act(() => encrypted());
    expect(screen.getByText(/正在校验入库副本/)).toBeInTheDocument();
    await act(async () => finish());
    await screen.findByText(/已加密导入 1 个文件/);
    expect(screen.queryByText(/正在校验入库副本|已跳过 1 项/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "最近导入明细" }));
    expect(screen.getByText(".DS_Store")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "清除记录" }));
    expect(screen.queryByRole("button", { name: "最近导入明细" })).toBeNull();
  });

  it("shows searchable import skips, separates retained sources and forgets the report on lock", async () => {
    const user = userEvent.setup();
    let lock!: () => void;
    mockVaultApi.onDesktopLocked.mockImplementationOnce(async cb => { lock = cb; return () => {}; });
    mockVaultApi.pickLocalFolderToImport.mockResolvedValueOnce("C:\\Demo\\Album");
    mockVaultApi.importLocalFolder.mockResolvedValueOnce({
      root_folder: { ...sampleFolder, name: "Album" }, files_imported: 1, folders_created: 1,
      skipped: 2, show_skipped: true, skipped_items: [
        { path: "Album/.DS_Store", is_folder: false, reason: "system_file" },
        { path: "Album/Build", is_folder: true, reason: "custom_pattern" },
      ],
      shred_report: { requested: true, deleted_count: 0, skipped_changed: [], skipped_linked: ["Album/file.txt"], failed_paths: [] },
    });
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await user.click(screen.getByRole("button", { name: "加密导入" }));
    await user.click(screen.getByRole("button", { name: /选择整个文件夹/ }));
    expect(await screen.findByText(/已跳过 2 项/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "查看详情" }));
    const dialog = within(screen.getByRole("dialog", { name: "导入明细" }));
    expect(dialog.getByText("Album/.DS_Store")).toBeInTheDocument();
    expect(dialog.getByText("常见系统文件")).toBeInTheDocument();
    expect(dialog.getByText("Album/Build")).toBeInTheDocument();
    await user.type(dialog.getByRole("searchbox"), "bui");
    expect(dialog.queryByText("Album/.DS_Store")).toBeNull();
    await user.click(dialog.getByRole("button", { name: /原件清理/ }));
    expect(dialog.getByText("Album/file.txt")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "最近导入明细" }));
    expect(screen.getByText("Album/.DS_Store")).toBeInTheDocument();
    act(() => lock());
    expect(screen.queryByText("Album/.DS_Store")).toBeNull();
    expect(screen.queryByRole("button", { name: "最近导入明细" })).toBeNull();
  });

  it("shows Settings in the main pane, keeps navigation available and clears sensitive inputs when leaving", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await enterSelection(user);
    const settings = screen.getByRole("button", { name: "设置" });
    await user.click(settings);
    const page = screen.getByRole("main", { name: "设置" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭设置" })).toBeNull();
    expect(settings).toHaveAttribute("aria-current", "page");
    expect(document.querySelectorAll('aside [aria-current="page"]')).toHaveLength(1);
    expect(page.querySelector("[data-file-id], [data-header-toolbar-row], [role=toolbar]")).toBeNull();
    const body = within(page).getByRole("tabpanel", { name: "常规" });
    body.scrollTop = 200;
    await user.click(within(page).getByRole("tab", { name: "常规" }));
    await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
    expect(within(page).getByRole("tab", { name: "安全与恢复", selected: true })).toHaveFocus();
    expect(within(page).getByRole("tabpanel", { name: "安全与恢复" })).toBe(body);
    expect(body.scrollTop).toBe(0);
    await user.type(within(page).getByPlaceholderText("当前主密码"), "test-only");
    await user.click(screen.getByRole("button", { name: /^回收站/ }));
    await screen.findByText("secret_diary.md");
    expect(settings).not.toHaveAttribute("aria-current");
    await user.click(screen.getByRole("button", { name: "打开菜单" }));
    const drawer = screen.getByRole("dialog", { name: "导航菜单" });
    await user.click(within(drawer).getByRole("button", { name: "设置" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("tab", { name: "安全与恢复" }));
    expect(screen.getByPlaceholderText("当前主密码")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "返回之前的文件列表" }));
    expect(await screen.findByText("secret_diary.md")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("keeps a pending LAN preference across navigation and opens the recovery reminder in place", async () => {
    const user = userEvent.setup();
    const status = makeUnlockedStatus({ has_recovery_key: false, recovery_key_id: null, recovery_created_at: null });
    mockVaultApi.getDesktopStatus.mockResolvedValue(status);
    let finish!: (cfg: VaultStatus["config"]) => void;
    mockVaultApi.updateConfig.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderWithDialog(<App />);
    const lan = await screen.findByTestId("sidebar-webui-status");
    await user.click(lan);
    await user.click(screen.getByRole("checkbox", { name: /内网只读预览模式/ }));
    const next = { ...status.config, lan_read_only: true };
    expect(mockVaultApi.updateConfig).toHaveBeenCalledWith(next);
    await user.click(screen.getByRole("button", { name: "文件工具" }));
    await screen.findByRole("tab", { name: "空间分析" });
    await act(async () => finish(next));
    await user.click(lan);
    expect(screen.getByRole("checkbox", { name: /内网只读预览模式/ })).toBeChecked();
    const tabs = screen.getByRole("tablist");
    await user.click(screen.getByRole("button", { name: "去生成恢复密钥" }));
    expect(screen.getByRole("tablist")).toBe(tabs);
    expect(screen.getByRole("tab", { name: "安全与恢复", selected: true })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("ignores a late Settings save after locking directly from the sidebar", async () => {
    const user = userEvent.setup();
    let finish!: (saved: VaultStatus) => void;
    mockVaultApi.setPasswordHint.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mockVaultApi.lockVault.mockImplementationOnce(async () => {
      mockVaultApi.getDesktopStatus.mockResolvedValue(makeUnlockedStatus({ state: "locked", stats: null }));
    });
    renderWithDialog(<App />);
    await user.click(await screen.findByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("tab", { name: "安全与恢复" }));
    await user.click(screen.getByRole("button", { name: "保存提示" }));
    expect(mockVaultApi.setPasswordHint).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "立即锁定" }));
    await screen.findByPlaceholderText("输入保险箱主密码...");
    await act(async () => finish(makeUnlockedStatus()));
    expect(screen.getByPlaceholderText("输入保险箱主密码...")).toBeInTheDocument();
    expect(screen.queryByRole("main", { name: "设置" })).toBeNull();
    expect(screen.queryByTitle("notes.md")).toBeNull();
  });

  it("returns from Settings and File tools to the same folder, list and scroll position", async () => {
    const user = userEvent.setup();
    mockVaultApi.list.mockImplementation(async id => id === sampleFolder.id ? {
      ...makeListing(), folders: [], files: [{ ...sampleActiveFile, name: "inside.md", folder_id: id }],
    } : makeListing());
    renderWithDialog(<App />);
    await user.click(await screen.findByTitle("WorkDocs"));
    await screen.findByTitle("inside.md");
    await user.click(screen.getByRole("button", { name: "切换列表视图" }));
    const scroll = () => document.querySelector<HTMLElement>("[data-list-scroller]")!;
    scroll().scrollTop = 325;
    const settings = screen.getByRole("button", { name: "设置" });
    const tools = screen.getByRole("button", { name: "文件工具" });
    await user.click(settings);
    expect(scroll()).toBeNull();
    await user.click(tools);
    await screen.findByRole("tab", { name: "空间分析" });
    expect(settings).not.toHaveAttribute("aria-current");
    await user.click(settings);
    expect(tools).not.toHaveAttribute("aria-current");
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    expect(scroll()).toBeNull();
    await user.click(screen.getByRole("button", { name: "返回之前的文件列表" }));
    expect(scroll().scrollTop).toBe(325);
    expect(within(scroll()).getByText("inside.md")).toBeInTheDocument();
  });

  it("keeps a running scan across sidebar navigation and restores the reviewed results without rescanning", async () => {
    const user = userEvent.setup();
    let complete!: () => void;
    const report = {
      revision: 19, total_files: 2, checked_files: 2, unreadable_files: 0,
      groups: [{ size: sampleActiveFile.size, files: [
        sampleActiveFile, { ...sampleActiveFile, id: "copy", name: "Notes copy.md" },
      ] }],
    };
    mockVaultApi.scanDuplicates.mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve(report); }));
    mockVaultApi.duplicateReview.mockResolvedValue({ revision: 19, files: null });
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    const menu = screen.getByRole("button", { name: "文件工具" });
    await user.click(menu);
    await user.click(await screen.findByRole("tab", { name: "重复文件" }));
    await user.click(screen.getByRole("button", { name: "开始扫描" }));
    await user.click(screen.getByRole("button", { name: /^全部文件/ }));
    await screen.findByTitle("notes.md");
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(mockVaultApi.cancelDuplicateJob).not.toHaveBeenCalled();
    await user.click(menu);
    expect(await screen.findByRole("tab", { name: "重复文件", selected: true })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: /^全部文件/ }));
    await act(async () => complete());
    expect(mockVaultApi.cancelDuplicateJob).not.toHaveBeenCalled();
    await user.click(menu);
    await screen.findByText(/已保留上次扫描结果/);
    await user.click(await screen.findByRole("button", { name: "定位文件 notes.md" }));
    await waitFor(() => expect(document.querySelector("[data-located]")).toHaveFocus());
    await user.click(menu);
    await screen.findByText(/已保留上次扫描结果/);
    expect(screen.getByLabelText("/Notes copy.md")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "定位文件 notes.md" }));
    await waitFor(() => expect(document.querySelector("[data-located]")).toHaveFocus());
    expect(mockVaultApi.scanDuplicates).toHaveBeenCalledTimes(1);
  });

  it("cancels a background tool job and discards its results when locked", async () => {
    const user = userEvent.setup();
    let unlocked = true;
    mockVaultApi.getDesktopStatus.mockImplementation(async () => unlocked
      ? makeUnlockedStatus() : makeUnlockedStatus({ state: "locked", stats: null, idle_remaining_secs: null }));
    mockVaultApi.lockVault.mockImplementationOnce(async () => { unlocked = false; });
    mockVaultApi.unlockDesktop.mockImplementationOnce(async () => { unlocked = true; return makeUnlockedStatus(); });
    const report = { revision: 10, total_files: 1, checked_files: 1, groups: [] };
    let finish!: () => void;
    mockVaultApi.scanDuplicates.mockResolvedValueOnce(report)
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(report); }));
    renderWithDialog(<App />);
    const tools = () => screen.findByRole("button", { name: "文件工具" });
    await user.click(await tools());
    await user.click(await screen.findByRole("tab", { name: "重复文件" }));
    await user.click(screen.getByRole("button", { name: "开始扫描" }));
    await user.click(await screen.findByRole("button", { name: "重新扫描" }));
    await user.click(screen.getByRole("button", { name: /^全部文件/ }));
    await user.click(screen.getByRole("button", { name: /立即锁定/ }));
    const password = await screen.findByPlaceholderText("输入保险箱主密码...");
    expect(mockVaultApi.cancelDuplicateJob).toHaveBeenCalledExactlyOnceWith(mockVaultApi.scanDuplicates.mock.calls[1][0]);
    await act(async () => finish());
    await user.type(password, "temporary-session");
    await user.click(screen.getByRole("button", { name: /解锁保险箱/ }));
    await user.click(await tools());
    await screen.findByRole("tab", { name: "空间分析", selected: true });
    await user.click(screen.getByRole("tab", { name: "重复文件" }));
    expect(screen.getByRole("button", { name: "开始扫描" })).toBeEnabled();
    expect(mockVaultApi.duplicateReview).not.toHaveBeenCalled();
  });

  it("moves a single folder from its menu and excludes it and all descendants, even during search", async () => {
    const user = userEvent.setup();
    const sub = { ...sampleFolder, id: "sub", name: "Nested", parent_id: sampleFolder.id };
    const target = { ...sampleFolder, id: "target", name: "Target" };
    const leaf = { ...sub, id: "leaf", parent_id: target.id, name: "Destination" };
    mockVaultApi.list.mockResolvedValue({ ...makeListing(), folders: [sampleFolder, target],
      all_folders: [sampleFolder, sub, target, leaf] });
    mockVaultApi.batchMoveFiles.mockResolvedValue(1);
    renderWithDialog(<App />);
    fireEvent.contextMenu((await screen.findByTitle("WorkDocs")).closest("[data-flip-key]")!);
    await user.click(await screen.findByRole("button", { name: "移动到目录..." }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.queryByRole("treeitem", { name: "/WorkDocs" })).toBeNull();
    const query = dialog.getByRole("searchbox");
    await user.type(query, "Nested");
    expect(dialog.queryByRole("treeitem")).toBeNull();
    expect(dialog.getByRole("button", { name: "移动到这里" })).toBeDisabled();
    await user.clear(query);
    await user.click(dialog.getByRole("button", { name: "展开 Target" }));
    await user.click(dialog.getByRole("button", { name: "/Target/Destination" }));
    expect(mockVaultApi.batchMoveFiles).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "移动到这里" }));
    await waitFor(() => expect(mockVaultApi.batchMoveFiles).toHaveBeenCalledWith([], "leaf", [sampleFolder.id]));
    expect(await screen.findByText("已移动 1 项")).toBeInTheDocument();
  });

  it("supports a folder-only move and snapshots folder and file selection in display order for rename", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await enterSelection(user);
    await user.click(screen.getByTitle("WorkDocs"));
    const bar = within(await screen.findByRole("toolbar", { name: "批量操作栏" }));
    await user.click(bar.getByRole("button", { name: "移动到目录" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "取消" }));
    await user.click(screen.getByTitle("WorkDocs"));
    await user.click(screen.getByTitle("notes.md"));
    await user.click(screen.getByTitle("WorkDocs"));
    await user.click(bar.getByRole("button", { name: "批量重命名" }));
    const modal = within(await screen.findByRole("dialog", { name: "批量重命名" }));
    await user.click(modal.getByRole("button", { name: "名称加序号" }));
    await user.type(modal.getByLabelText("统一名称（可留空）"), "Project");
    expect(modal.getByText("Project-001")).toBeInTheDocument();
    expect(modal.getByText("Project-002.md")).toBeInTheDocument();
    const apply = modal.getByRole("button", { name: "应用改名" });
    await waitFor(() => expect(apply).toBeEnabled());
    await user.click(apply);
    expect(mockVaultApi.batchRename).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "确认改名" }));
    await waitFor(() => expect(mockVaultApi.batchRename).toHaveBeenCalledWith([
      { id: sampleFolder.id, parent_id: null, kind: "folder", old_name: "WorkDocs", new_name: "Project-001" },
      { id: sampleActiveFile.id, parent_id: null, kind: "file", old_name: "notes.md", new_name: "Project-002.md" },
    ], false));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("keeps the privacy blur across both settings entry points and disables it when all thumbnails are off", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    expect(screen.queryByText(/无痕窗口/)).not.toBeInTheDocument();
    expect(document.querySelector("[data-blur-thumbnails]")).toBeNull();
    await user.click(screen.getByRole("button", { name: "文件工具" }));
    const tools = within(await screen.findByRole("main", { name: "文件工具" }));
    await user.click(await tools.findByRole("tab", { name: "浏览设置" }));
    const blur = tools.getByRole("checkbox", { name: "模糊缩略图" });
    expect(blur).not.toBeChecked();
    expect(tools.queryByRole("slider")).toBeNull();
    await user.click(blur);
    await waitFor(() => expect(mockVaultApi.setLibraryPreferences).toHaveBeenLastCalledWith({
      ...standardPrefs, blurThumbnails: true,
    }));
    const root = document.querySelector<HTMLElement>("[data-blur-thumbnails]")!;
    const strength = tools.getByRole("slider", { name: "模糊度" });
    const transparency = tools.getByRole("slider", { name: "透明度" });
    expect(strength).toHaveValue("50");
    expect(transparency).toHaveValue("0");
    fireEvent.pointerDown(strength);
    fireEvent.change(strength, { target: { value: "70" } });
    fireEvent.change(strength, { target: { value: "80" } });
    expect(strength).toHaveAttribute("aria-valuetext", "80%");
    expect(root.querySelector<HTMLElement>(".rv-thumbnail-sample")!.style.getPropertyValue("--rv-thumbnail-blur")).toBe("1.6");
    expect(mockVaultApi.setLibraryPreferences).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(strength);
    fireEvent.pointerDown(transparency);
    fireEvent.blur(strength);
    fireEvent.change(transparency, { target: { value: "20" } });
    fireEvent.change(transparency, { target: { value: "35" } });
    fireEvent.pointerUp(transparency);
    expect(root.style.getPropertyValue("--rv-thumbnail-blur")).toBe("1.6");
    expect(root.style.getPropertyValue("--rv-thumbnail-opacity")).toBe("65%");
    await waitFor(() => expect(mockVaultApi.setLibraryPreferences).toHaveBeenLastCalledWith({
      ...standardPrefs, blurThumbnails: true, thumbnailBlur: 80, thumbnailTransparency: 35,
    }));
    expect(mockVaultApi.setLibraryPreferences).toHaveBeenCalledTimes(3);
    await user.click(tools.getByLabelText("显示文件缩略图"));
    expect(blur).toBeEnabled();
    await user.click(tools.getByLabelText("显示文件夹缩略图"));
    expect(blur).toBeDisabled();
    expect(blur).toBeChecked();
    expect(tools.queryByRole("slider")).toBeNull();
    await user.click(screen.getByRole("button", { name: "设置" }));
    const settings = within(await screen.findByRole("main", { name: "设置" }));
    await user.click(settings.getByLabelText("显示文件缩略图"));
    const restored = settings.getByRole("checkbox", { name: "模糊缩略图" });
    expect(restored).toBeChecked();
    expect(settings.getByRole("slider", { name: "模糊度" })).toHaveValue("80");
    expect(settings.getByRole("slider", { name: "透明度" })).toHaveValue("35");
    await user.click(restored);
    expect(document.querySelector("[data-blur-thumbnails]")).toBeNull();
    await user.click(restored);
    expect(settings.getByRole("slider", { name: "透明度" })).toHaveValue("35");
    await user.click(settings.getByRole("button", { name: "恢复默认" }));
    expect(settings.getByRole("slider", { name: "模糊度" })).toHaveValue("50");
    expect(settings.getByRole("slider", { name: "透明度" })).toHaveValue("0");
    expect(restored).toBeChecked();
    await waitFor(() => expect(mockVaultApi.setLibraryPreferences).toHaveBeenLastCalledWith({
      ...standardPrefs, folderThumbnails: false, blurThumbnails: true,
    }));
  });

  it("keeps blur settings local to the LAN browser and reads old or out-of-range values safely", async () => {
    const toast = vi.fn();
    const read = () => useLibraryPreferences(false, toast);
    try {
      localStorage.setItem(LIBRARY_SETTINGS_KEY, JSON.stringify({ blurThumbnails: true, pageSize: 200 }));
      const first = renderHook(read);
      expect(first.result.current.library).toMatchObject({ thumbnailBlur: 50, thumbnailTransparency: 0, pageSize: 200 });
      await act(async () => first.result.current.updateLibrary({ thumbnailBlur: 0, thumbnailTransparency: 100 }));
      first.unmount();
      const reopened = renderHook(read);
      expect(reopened.result.current.library).toMatchObject({
        blurThumbnails: true, thumbnailBlur: 0, thumbnailTransparency: 100, pageSize: 200,
      });
      await act(async () => reopened.result.current.updateLibrary({ thumbnailBlur: -1, thumbnailTransparency: 101 }));
      expect(reopened.result.current.library).toMatchObject({ thumbnailBlur: 50, thumbnailTransparency: 0 });
      expect(mockVaultApi.setLibraryPreferences).not.toHaveBeenCalled();
      expect(toast).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem(LIBRARY_SETTINGS_KEY);
    }
  });

  it("persists separate thumbnail settings without changing the selected directory", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await user.click(screen.getByRole("button", { name: "文件工具" }));
    const tools = within(await screen.findByRole("main", { name: "文件工具" }));
    expect(mockVaultApi.scanDuplicates).not.toHaveBeenCalled();
    await user.click(await tools.findByRole("tab", { name: "浏览设置" }));
    await user.click(tools.getByLabelText("显示文件缩略图"));
    await waitFor(() => expect(mockVaultApi.setLibraryPreferences).toHaveBeenCalledWith({
      ...standardPrefs, fileThumbnails: false,
    }));
    expect(tools.getByLabelText("显示文件夹缩略图")).toBeChecked();
    await user.click(tools.getByLabelText("显示文件夹缩略图"));
    await user.click(screen.getByRole("button", { name: /^全部文件/ }));
    await waitFor(() => expect(mockVaultApi.setLibraryPreferences).toHaveBeenLastCalledWith({
      ...standardPrefs, fileThumbnails: false, folderThumbnails: false,
    }));
    expect(await screen.findByTitle("notes.md")).toBeInTheDocument();
  });

  it("hides cached thumbnails and stops new thumbnail requests independently for folders and files", async () => {
    const user = userEvent.setup();
    clearSessionCoverCache();
    setCachedCover("inside", "/sample/cached");
    mockVaultApi.getLibraryPreferences.mockResolvedValue({
      ...standardPrefs, fileThumbnails: false, folderThumbnails: false,
    });
    mockVaultApi.getThumbUrl.mockImplementation(async (id: string) => "/sample/thumb/" + id);
    mockVaultApi.list.mockResolvedValue({
      ...makeListing(),
      files: [{ ...sampleActiveFile, id: "outside", name: "test.jpg", kind: "image", mime_type: "image/jpeg" }],
      folder_summaries: {
        [sampleFolder.id]: { file_count: 2, subfolder_count: 0, total_bytes: 1000, preview_files: [
          { id: "inside", name: "a.jpg", kind: "image", thumb_blob_id: "a" },
          { id: "other", name: "b.jpg", kind: "image", thumb_blob_id: "b" },
        ] },
      },
    });
    renderWithDialog(<App />);
    await screen.findByTitle("test.jpg");
    const getFile = () => document.querySelector("[data-media-cover] img");
    const getFolder = () => document.querySelectorAll("[data-folder-cover] img");
    const showCovers = () => act(() => {
      document.querySelectorAll("[data-folder-cover],[data-media-cover]").forEach((el) =>
        el.dispatchEvent(new Event("test-visible")));
    });
    showCovers();
    expect(getFile()).toBeNull();
    expect(getFolder()).toHaveLength(0);
    expect(mockVaultApi.getThumbUrl).not.toHaveBeenCalled();
    const togglePreference = async (label: string) => {
      await user.click(screen.getByRole("button", { name: "文件工具" }));
      await user.click(await screen.findByRole("tab", { name: "浏览设置" }));
      await user.click(screen.getByLabelText(label));
      await user.click(screen.getByRole("button", { name: /^全部文件/ }));
      await screen.findByTitle("test.jpg");
    };
    await togglePreference("显示文件缩略图");
    showCovers();
    await waitFor(() => expect(getFile()).toBeTruthy());
    expect(getFolder()).toHaveLength(0);
    expect(mockVaultApi.getThumbUrl).toHaveBeenCalledTimes(1);
    await togglePreference("显示文件夹缩略图");
    showCovers();
    await waitFor(() => expect(getFolder()).toHaveLength(2));
    expect(mockVaultApi.getThumbUrl).toHaveBeenCalledTimes(2);
    await togglePreference("显示文件缩略图");
    showCovers();
    expect(getFile()).toBeNull();
    expect(getFolder()).toHaveLength(2);
    clearSessionCoverCache();
  });

  it("finishing a long import refreshes the active category without changing its original target", async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    type Drag = (event: { type: "drop"; paths: string[] }) => void;
    let drop!: Drag;
    mockVaultApi.onDesktopDragDrop.mockImplementation(async (cb: Drag) => {
      drop = cb;
      return () => {};
    });
    mockVaultApi.importLocalPaths.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ files_imported: 1, folders_created: 0, skipped: 0 });
    }));
    mockVaultApi.list.mockImplementation(async (_folder, kind) => ({
      ...makeListing(), files: [{ ...sampleActiveFile, name: kind === "video" ? "only-video.mp4" : "root.md" }],
    }));
    renderWithDialog(<App />);
    await screen.findByTitle("root.md");
    act(() => drop({ type: "drop", paths: ["new.txt"] }));
    await user.click(await screen.findByRole("button", { name: /导入当前目录/ }));
    await waitFor(() => expect(mockVaultApi.importLocalPaths).toHaveBeenCalledWith(["new.txt"], null, false));
    await user.click(within(document.querySelector("aside")!).getByRole("button", { name: /视频/ }));
    await screen.findByTitle("only-video.mp4");
    await act(async () => finish());
    await screen.findByText(/已拖入加密导入/);
    expect(mockVaultApi.list).toHaveBeenLastCalledWith(null, "video", "");
    expect(screen.queryByTitle("root.md")).toBeNull();
  });

  it("locally pages the recycle bin and clears the page selection on navigation", async () => {
    const user = userEvent.setup();
    const listing = makeTrashListing();
    mockVaultApi.listTrash.mockResolvedValue({
      ...listing, folders: [], files: Array.from({ length: 101 }, (_, i) => ({
        ...listing.files[0], id: "deleted-" + i, name: "deleted-" + i + ".txt",
      })),
    });
    const pages = vi.fn(async () => ({
      revision: 30, files: [sampleActiveFile], total_files: 1, has_more: false,
      folders: [], all_folders: [], stats: makeUnlockedStatus().stats!,
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = pages;
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    await user.click(screen.getByRole("button", { name: /^回收站/ }));
    const next = await screen.findByRole("button", { name: "下一页" });
    await enterSelection(user);
    await user.click(screen.getByRole("button", { name: "全选本页 (100)" }));
    expect(screen.getByRole("toolbar", { name: "批量操作栏" })).toHaveTextContent("100 个文件");
    await user.click(next);
    expect(screen.getByLabelText("跳转到指定页")).toHaveValue("2");
    expect(screen.queryByRole("toolbar", { name: "批量操作栏" })).toBeNull();
    expect(document.querySelectorAll('[data-flip-key]')).toHaveLength(1);
    expect(mockVaultApi.listTrash).toHaveBeenCalledTimes(1);
  });

  it("reveals the exact category result on its numbered page without a second listing or selecting it", async () => {
    const user = userEvent.setup();
    const target = { ...sampleActiveFile, name: "target.md", folder_id: sampleFolder.id };
    const pages = vi.fn(async (q: PagedListingQuery) => ({
      revision: 11, files: q.kind || q.locate_file_id ? [target] : [],
      total_files: q.locate_file_id ? 250 : 1, has_more: false,
      located_index: q.locate_file_id ? 230 : null,
      folders: q.kind || q.folder_id ? [] : [sampleFolder], all_folders: [sampleFolder],
      stats: makeUnlockedStatus().stats!,
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = pages;
    renderWithDialog(<App />);
    await screen.findByTitle("WorkDocs");
    await user.click(screen.getByRole("button", { name: /文本与笔记/ }));
    fireEvent.contextMenu((await screen.findByTitle("target.md")).closest("[data-file-id]")!);
    pages.mockClear();
    await user.click(await screen.findByRole("button", { name: /定位到所在目录（WorkDocs）/ }));
    await waitFor(() => expect(document.querySelector("[data-located]")).toHaveFocus());
    expect(document.activeElement).toHaveAttribute("data-file-id", target.id);
    expect(screen.getByLabelText("跳转到指定页")).toHaveValue("3");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(pages).toHaveBeenCalledTimes(1);
    expect(pages).toHaveBeenCalledWith(expect.objectContaining({
      folder_id: sampleFolder.id, kind: null, locate_file_id: target.id,
    }));
  });

  it("keeps both cursor directions after revealing a deep result in continuous scrolling", async () => {
    const user = userEvent.setup();
    useContinuousPages();
    const target = { ...sampleActiveFile, folder_id: sampleFolder.id };
    const pages = vi.fn(async (q: PagedListingQuery) => ({
      revision: 11, files: q.cursor ? [{ ...target, id: q.cursor, name: q.cursor + ".md" }]
        : q.kind || q.locate_file_id ? [target] : [],
      total_files: q.folder_id ? 950 : 1, has_more: !!q.locate_file_id,
      next_cursor: q.locate_file_id ? "after" : null,
      previous_cursor: q.locate_file_id ? "before" : null,
      located_index: q.locate_file_id ? 640 : null,
      folders: q.kind || q.folder_id ? [] : [sampleFolder], all_folders: [sampleFolder],
      stats: makeUnlockedStatus().stats!,
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = pages;
    renderWithDialog(<App />);
    await screen.findByTitle("WorkDocs");
    await user.click(screen.getByRole("button", { name: /文本与笔记/ }));
    fireEvent.contextMenu((await screen.findByTitle(target.name)).closest("[data-file-id]")!);
    await user.click(await screen.findByRole("button", { name: /定位到所在目录（WorkDocs）/ }));
    await waitFor(() => expect(document.querySelector("[data-located]")).toHaveFocus());
    expect(pages.mock.calls.at(-1)?.[0]).not.toHaveProperty("page_start");
    await user.click(screen.getByRole("button", { name: "加载前面的文件" }));
    await screen.findByTitle("before.md");
    expect(screen.queryByRole("button", { name: "加载前面的文件" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /加载更多/ }));
    await screen.findByTitle("after.md");
    expect(Array.from(document.querySelectorAll<HTMLElement>("[data-file-id]"), el => el.dataset.fileId))
      .toEqual(["before", target.id, "after"]);
  });

  it("reverses a closing sort menu and keeps keyboard selection and focus on its trigger", async () => {
    const user = userEvent.setup();
    renderWithDialog(<App />);
    await screen.findByTitle("notes.md");
    const sort = screen.getByRole("combobox", { name: "排序依据" });
    await user.click(sort);
    const menu = screen.getByRole("listbox");
    const size = within(menu).getByRole("option", { name: "大小" });
    await user.keyboard("{Escape}");
    expect(sort).toHaveFocus();
    expect(menu).toHaveAttribute("aria-hidden", "true");
    expect(size).toBeDisabled();
    await user.keyboard("{Enter}{Home}{ArrowDown}");
    expect(screen.getByRole("listbox")).toBe(menu);
    expect(sort).toHaveAttribute("aria-activedescendant", size.id);
    await user.keyboard("{Enter}");
    expect(sort).toHaveTextContent("大小");
    expect(sort).toHaveFocus();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("jumps to an indexed page, resets selection, switches page size and restores keyset scrolling", async () => {
    const user = userEvent.setup();
    const pages = vi.fn(async (q: PagedListingQuery) => ({
      revision: 10, files: [{ ...sampleActiveFile, name: `item-${q.page_start ?? "scroll"}.md` }],
      total_files: 320, has_more: true, next_cursor: "more",
      folders: [], all_folders: [], stats: makeUnlockedStatus().stats!,
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = pages;
    renderWithDialog(<App />);
    await screen.findByTitle("item-0.md");
    expect(pages).toHaveBeenCalledWith(expect.objectContaining({
      sort_field: "name", sort_dir: "asc", page_start: 0, limit: 100,
    }));
    await enterSelection(user);
    await user.click(screen.getByTitle("item-0.md"));
    const pager = within(screen.getByRole("navigation", { name: "翻页" }));
    const jump = pager.getByLabelText("跳转到指定页");
    fireEvent.change(jump, { target: { value: "3" } });
    fireEvent.blur(jump);
    await screen.findByTitle("item-200.md");
    expect(screen.queryByRole("toolbar", { name: "批量操作栏" })).toBeNull();
    expect(pages).toHaveBeenCalledTimes(2);
    await user.click(pager.getByRole("button", { name: "下一页" }));
    await screen.findByTitle("item-300.md");
    expect(pager.getByRole("button", { name: "下一页" })).toBeDisabled();
    const change = async (name: string) => {
      await user.click(pager.getByRole("combobox", { name: "浏览方式" }));
      await user.click(screen.getByRole("option", { name }));
    };
    await change("每页 50 项");
    await screen.findByTitle("item-0.md");
    expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 50, page_start: 0 }));
    await change("每页 200 项");
    await waitFor(() => expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 200, page_start: 0 })));
    await change("连续滚动");
    await screen.findByTitle("item-scroll.md");
    expect(pages.mock.calls.at(-1)?.[0]).not.toHaveProperty("page_start");
    expect(screen.getByRole("button", { name: "加载更多" })).toBeInTheDocument();
  });

  it("loads the previous image from the last numbered page without replacing the grid", async () => {
    const user = userEvent.setup();
    const image = (n: number): FileEntry => ({
      ...sampleActiveFile, id: "img" + n, kind: "image", mime_type: "image/png", name: n + ".png",
    });
    const pages = vi.fn(async (q: PagedListingQuery) => ({
      revision: 12, files: q.cursor ? [image(99), image(100)] : [image(q.page_start ? 101 : 1)],
      total_files: 101, has_more: false, previous_cursor: q.page_start ? "before101" : null,
      folders: [], all_folders: [], stats: makeUnlockedStatus().stats!,
    }));
    (mockVaultApi as Record<string, unknown>).listPaged = pages;
    mockVaultApi.getStreamUrl.mockImplementation(async (id: string) => "/sample/" + id);
    renderWithDialog(<App />);
    await screen.findByTitle("1.png");
    await user.click(screen.getByRole("button", { name: "下一页" }));
    await user.click(await screen.findByTitle("101.png"));
    const prev = await screen.findByTitle("上一个");
    await waitFor(() => expect(prev).toBeEnabled());
    await user.click(prev);
    expect(await screen.findByAltText("100.png")).toBeInTheDocument();
    expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({
      cursor: "before101", preview_kind: "image", include_meta: false,
    }));
    expect(document.querySelector('[data-flip-key="file-img100"]')).toBeNull();
    expect(screen.getByLabelText("跳转到指定页")).toHaveValue("2");
  });
});
