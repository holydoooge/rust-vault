import { useCallback, useEffect, useRef, useState } from "react";
import { vaultApi } from "../api";
import { useI18n } from "../i18n";
import type { ExportProgress, FileEntry, FolderEntry } from "../types";

type Request =
  | { kind: "file"; file: FileEntry; preview?: boolean }
  | { kind: "folder"; folder: FolderEntry }
  | { kind: "batch"; fileIds: string[]; folderIds: string[] };

type Notify = (message: string, tone: "ok" | "err", action?: { label: string; onClick: () => void }) => void;

// Only the progress strip subscribes to byte updates. Keep the current snapshot
// when the user closes a preview or switches pages during a large export.
export class ExportTask {
  private progress: ExportProgress | null = null;
  private listeners = new Set<() => void>();
  constructor(readonly kind: Request["kind"]) {}
  snapshot = () => this.progress;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  report = (progress: ExportProgress) => {
    this.progress = progress;
    for (const listener of this.listeners) listener();
  };
}

export function useVaultExport(isDesktop: boolean, notify: Notify) {
  const { t } = useI18n();
  const active = useRef<ExportTask | null>(null);
  const [task, setTask] = useState<ExportTask | null>(null);
  useEffect(() => () => { active.current = null; }, []);

  const resetExport = useCallback(() => {
    active.current = null;
    setTask(null);
  }, []);

  function openDirectory(path: string, select: boolean) {
    return {
      label: t("common.openDirectory"),
      onClick: () => {
        void vaultApi.revealInExplorer(path, select).catch(err => {
          notify(err instanceof Error ? err.message : String(err), "err");
        });
      },
    };
  }

  async function startExport(request: Request): Promise<string | undefined> {
    if (active.current) return;
    const job = new ExportTask(request.kind);
    active.current = job;
    try {
      if (!isDesktop) {
        setTask(job);
        const download = await vaultApi.prepareDownload(
          request.kind === "batch" ? request.fileIds : request.kind === "file" ? [request.file.id] : [],
          request.kind === "batch" ? request.folderIds : request.kind === "folder" ? [request.folder.id] : [],
        );
        if (!download || active.current !== job) return;
        // Stream to the device's download manager. Never buffer entire files in a Blob.
        const link = document.createElement("a");
        link.href = download.url;
        link.download = download.name;
        link.referrerPolicy = "no-referrer";
        link.hidden = true;
        document.body.append(link);
        try {
          link.click();
        } finally {
          link.remove();
        }
        notify(t("toast.downloadRequested"), "ok");
        return;
      }
      const dest = request.kind === "file"
        ? await vaultApi.pickExportPath(request.file.name)
        : await vaultApi.pickExportDirectory(request.kind === "folder"
          ? t("toast.pickExportFolderPrompt", { name: request.folder.name })
          : t("toast.pickBatchExportPrompt"));
      if (!dest || active.current !== job) return;
      setTask(job);
      if (request.kind === "file") {
        await vaultApi.exportFile(request.file.id, dest, job.report);
        if (active.current !== job) return;
        notify(request.preview
          ? t("toast.fileExportedTo", { dest })
          : t("toast.fileExported", { name: request.file.name }), "ok", openDirectory(dest, true));
        return;
      }
      const fileIds = request.kind === "folder" ? [] : request.fileIds;
      const folderIds = request.kind === "folder" ? [request.folder.id] : request.folderIds;
      const summary = await vaultApi.exportItemsToDir(fileIds, folderIds, dest, job.report);
      if (active.current !== job) return;
      const { files_exported: files, folders_created: folders } = summary;
      const failed = summary.failed_files?.length ?? 0;
      let message: string;
      if (request.kind === "folder") {
        const name = request.folder.name;
        message = failed
          ? t("toast.folderExportPartial", { name, failed, ok: files })
          : files
            ? t("toast.folderExportSuccess", { name, files, folders })
            : t("toast.folderExportEmpty", { name, folders });
      } else {
        const parts = [];
        if (files) parts.push(t("common.fileCount", { count: files }));
        if (folders) parts.push(t("common.folderCount", { count: folders }));
        message = failed
          ? t("toast.batchExportPartial", { failed, ok: files })
          : parts.length
            ? t("toast.batchExportSuccess", { parts: parts.join(t("common.listSeparator")) })
            : t("toast.batchExportDone");
      }
      notify(message, failed ? "err" : "ok", openDirectory(summary.target_path, !fileIds.length && folderIds.length === 1));
    } catch (err) {
      if (active.current !== job) return;
      const message = err instanceof Error ? err.message : String(err);
      notify(message, "err");
      return message;
    } finally {
      if (active.current === job) resetExport();
    }
  }

  return { task, startExport, resetExport };
}
