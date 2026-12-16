import type { FileEntry, FileKind } from "./types";
import { getCurrentLocale, tGlobal } from "./i18n/core";

export function isMarkdownFile(file: Pick<FileEntry, "name" | "mime_type">): boolean {
  const lower = file.name.toLowerCase();
  return (
    lower.endsWith(".md") ||
    lower.endsWith(".markdown") ||
    lower.endsWith(".mdx") ||
    file.mime_type.toLowerCase().includes("markdown")
  );
}

export function isCopyableRasterImage(
  file: Pick<FileEntry, "kind" | "name" | "mime_type">
): boolean {
  return (
    file.kind === "image" &&
    !file.name.toLowerCase().endsWith(".svg") &&
    !file.mime_type.toLowerCase().includes("svg")
  );
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatDate(iso: string): string {
  try {
    const d = new Date(iso);
    const locale = getCurrentLocale();
    const intlLocale = locale === "en" ? "en-US" : locale === "ja" ? "ja-JP" : "zh-CN";
    return d.toLocaleString(intlLocale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function formatCountdown(secs: number | null): string {
  if (secs === null) return tGlobal("time.autoLockDisabled");
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function kindLabel(kind: FileKind): string {
  switch (kind) {
    case "text":
      return tGlobal("kind.text");
    case "video":
      return tGlobal("kind.video");
    case "audio":
      return tGlobal("kind.audio");
    case "image":
      return tGlobal("kind.image");
    case "pdf":
      return "PDF";
    default:
      return tGlobal("kind.other");
  }
}
