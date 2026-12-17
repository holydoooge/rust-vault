import React, { useEffect, useMemo, useState } from "react";
import {
  X,
  ChevronLeft,
  ChevronRight,
  Save,
  Download,
  ZoomIn,
  ZoomOut,
  RotateCw,
  FileText,
  Music,
  Film,
  Image as ImageIcon,
  ShieldCheck,
  Loader2,
  Check,
  AlertCircle,
  Eye,
  Columns2,
  Code2,
  Wand2,
  Info,
  Copy,
} from "lucide-react";
import type { AudioDesktopView, AudioPlayMode, FileEntry, VideoPlayMode, VideoQualitiesResponse } from "../types";
import { vaultApi } from "../api";
import { formatBytes, formatDate, isCopyableRasterImage } from "../utils";
import { detectTextFormat } from "../textFormats";
import { formatJsonLossless, validateStrictJson } from "../jsonFormat";
import { FileDetailsDrawer } from "./FileDetailsPanel";
import { useAppDialog } from "./AppDialog";
import { LazyBoundary } from "./LazyBoundary";
import type { ArtVideoPlayerHandle } from "./ArtVideoPlayer";
import { useI18n } from "../i18n";

const loadTextRichViewer = () =>
  import("./TextRichViewer").then((m) => ({ default: m.TextRichViewer }));
const LazyTextRichViewer = React.lazy(loadTextRichViewer);

const loadArtVideoPlayer = () =>
  import("./ArtVideoPlayer").then((m) => ({ default: m.ArtVideoPlayer }));
const LazyArtVideoPlayer = React.lazy(loadArtVideoPlayer);

const loadMusicPlayer = () =>
  import("./MusicPlayer").then((m) => ({ default: m.MusicPlayer }));
const LazyMusicPlayer = React.lazy(loadMusicPlayer);

interface PreviewModalProps {
  file: FileEntry;
  siblings: FileEntry[];
  nextPagePending?: boolean;
  isDesktop: boolean;
  readOnly: boolean;
  videoPlayMode?: VideoPlayMode;
  onVideoPlayModeChange?: (mode: VideoPlayMode) => void;
  audioPlayMode?: AudioPlayMode;
  onAudioPlayModeChange?: (mode: AudioPlayMode) => void;
  audioDesktopView?: AudioDesktopView;
  onAudioDesktopViewChange?: (view: AudioDesktopView) => void;
  showInfo?: boolean;
  onShowInfoChange?: (open: boolean) => void;
  onWebFullscreenChange?: (active: boolean) => void;
  exitWebFullscreenSignal?: number;
  onDirtyChange?: (dirty: boolean) => void;
  onClose: () => void;
  onSelectFile: (f: FileEntry) => void;
  onFileUpdated: (f: FileEntry) => void;
  onNotify?: (
    text: string,
    tone?: "ok" | "err",
    action?: { label: string; onClick: () => void }
  ) => void;
}

type TextMode = "preview" | "split" | "edit";

export const PreviewModal: React.FC<PreviewModalProps> = ({
  file,
  siblings,
  nextPagePending,
  isDesktop,
  readOnly,
  videoPlayMode,
  onVideoPlayModeChange,
  audioPlayMode,
  onAudioPlayModeChange,
  audioDesktopView,
  onAudioDesktopViewChange,
  showInfo: controlledShowInfo,
  onShowInfoChange,
  onWebFullscreenChange,
  exitWebFullscreenSignal,
  onDirtyChange,
  onClose,
  onSelectFile,
  onFileUpdated,
  onNotify,
}) => {
  const { t, locale } = useI18n();
  const { confirm, isDialogOpen } = useAppDialog();
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [textContent, setTextContent] = useState<string>("");
  const [originalText, setOriginalText] = useState<string>("");
  const [textEncoding, setTextEncoding] = useState<string>("UTF-8");
  const [textEditable, setTextEditable] = useState<boolean>(true);
  const [textLossy, setTextLossy] = useState<boolean>(false);
  const [loadedBlobId, setLoadedBlobId] = useState<string>(file.blob_id ?? "");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [textMode, setTextMode] = useState<TextMode>("preview");
  const [localShowInfo, setLocalShowInfo] = useState(false);
  const showInfo = controlledShowInfo ?? localShowInfo;
  const showInfoRef = React.useRef(showInfo);
  showInfoRef.current = showInfo;
  const setShowInfo = React.useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(showInfoRef.current) : next;
      showInfoRef.current = resolved;
      if (controlledShowInfo === undefined) {
        setLocalShowInfo(resolved);
      }
      onShowInfoChange?.(resolved);
    },
    [controlledShowInfo, onShowInfoChange]
  );
  const [copyingImage, setCopyingImage] = useState(false);
  const [copiedImageNotice, setCopiedImageNotice] = useState(false);
  const canCopyImage = isCopyableRasterImage(file);

  // Image controls
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const swapImageAxes = rotation % 180 !== 0;
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = React.useRef<{ x: number; y: number; panX: number; panY: number } | null>(
    null
  );
  const touchGestureRef = React.useRef<{
    startX: number;
    startY: number;
    panX: number;
    panY: number;
    mode: "swipe" | "pan";
  } | null>(null);

  // Playback speed & Artplayer Web Fullscreen / adaptive aspect ratio / session playback mode
  const [playbackRate, setPlaybackRate] = useState(1);
  const [localVideoPlayMode, setLocalVideoPlayMode] = useState<VideoPlayMode>("stop");
  const [localAudioPlayMode, setLocalAudioPlayMode] = useState<AudioPlayMode>("list-loop");
  const [localAudioDesktopView, setLocalAudioDesktopView] = useState<AudioDesktopView>("split");
  const [webFullscreen, setWebFullscreen] = useState(false);
  // undefined while probing, null for a stream without a video track.
  const [videoDims, setVideoDims] = useState<{ width: number; height: number } | null>();
  const [videoQualities, setVideoQualities] = useState<VideoQualitiesResponse | null>(null);
  const [selectedQuality, setSelectedQuality] = useState<string>("original");
  const artPlayerRef = React.useRef<ArtVideoPlayerHandle | null>(null);
  const prevLoadedKindRef = React.useRef<FileEntry["kind"] | null>(null);

  const videoResolution = videoDims ? ` · ${videoDims.width}×${videoDims.height}` : "";
  const videoQuality = selectedQuality === "original"
    ? ""
    : t("preview.videoCaptionTranscode", {
        quality: selectedQuality.toUpperCase(),
        encoder: videoQualities?.encoder ? ` (${videoQualities.encoder})` : "",
      });

  const effectiveVideoPlayMode = videoPlayMode ?? localVideoPlayMode;
  const handleVideoPlayModeChange = React.useCallback(
    (next: VideoPlayMode) => {
      setLocalVideoPlayMode(next);
      onVideoPlayModeChange?.(next);
    },
    [onVideoPlayModeChange]
  );

  const effectiveAudioPlayMode = audioPlayMode ?? localAudioPlayMode;
  const handleAudioPlayModeChange = React.useCallback(
    (next: AudioPlayMode) => {
      setLocalAudioPlayMode(next);
      onAudioPlayModeChange?.(next);
    },
    [onAudioPlayModeChange]
  );

  const effectiveAudioDesktopView = audioDesktopView ?? localAudioDesktopView;
  const handleAudioDesktopViewChange = React.useCallback(
    (next: AudioDesktopView) => {
      setLocalAudioDesktopView(next);
      onAudioDesktopViewChange?.(next);
    },
    [onAudioDesktopViewChange]
  );

  const toggleWebFullscreen = React.useCallback(() => {
    if (artPlayerRef.current) {
      artPlayerRef.current.toggleWebFullscreen();
    }
  }, []);

  const adjustZoom = React.useCallback((delta: number) => {
    setZoom((z) => {
      const next = Math.min(5, Math.max(0.25, +(z + delta).toFixed(2)));
      if (next <= 1) {
        setPan({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const resetImageView = React.useCallback(() => {
    setZoom(1);
    setRotation(0);
    setPan({ x: 0, y: 0 });
  }, []);

  const textFormat = useMemo(() => detectTextFormat(file), [file.name, file.mime_type, locale]);
  const sameKindList = siblings.filter((s) => s.kind === file.kind);
  const currentIdx = sameKindList.findIndex((s) => s.id === file.id);
  const hasPrev = currentIdx > 0;
  const hasNext = currentIdx >= 0 && currentIdx < sameKindList.length - 1;

  const textReadOnly = readOnly || !textEditable;
  const isDirty = file.kind === "text" && !textReadOnly && textContent !== originalText;

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    if (!exitWebFullscreenSignal) return;
    if (document.fullscreenElement || artPlayerRef.current?.isFullscreen()) {
      artPlayerRef.current?.exitFullscreen();
    }
    if (webFullscreen || artPlayerRef.current?.isWebFullscreen()) {
      artPlayerRef.current?.exitWebFullscreen();
      setWebFullscreen(false);
      onWebFullscreenChange?.(false);
    }
  }, [exitWebFullscreenSignal]);

  useEffect(() => {
    let cancelled = false;
    // Keep the music transition and the video player's fullscreen element alive.
    const samePlayer = prevLoadedKindRef.current === file.kind && streamUrl !== null;
    const switchingVideo = samePlayer && file.kind === "video";
    prevLoadedKindRef.current = file.kind;

    if (switchingVideo) artPlayerRef.current?.pause();
    if (!switchingVideo && !(samePlayer && file.kind === "audio")) {
      setLoading(true);
      setStreamUrl(null);
      setPlaybackRate(1);
    }
    setError(null);
    setActionError(null);
    setTextEncoding("UTF-8");
    setTextEditable(true);
    setTextLossy(false);
    setLoadedBlobId(file.blob_id ?? "");
    setZoom(1);
    setRotation(0);
    setPan({ x: 0, y: 0 });
    setIsDragging(false);
    if (!switchingVideo) {
      setWebFullscreen(false);
      onWebFullscreenChange?.(false);
    }
    setVideoDims(undefined);
    setVideoQualities(null);
    setSelectedQuality("original");
    setSavedNotice(false);
    setTextMode("preview");

    (async () => {
      try {
        if (file.kind === "text") {
          const meta =
            typeof vaultApi.readTextFileWithMeta === "function"
              ? await vaultApi.readTextFileWithMeta(file.id)
              : null;
          if (meta && typeof meta.content === "string") {
            if (!cancelled) {
              setTextContent(meta.content);
              setOriginalText(meta.content);
              setTextEncoding(meta.encoding || "UTF-8");
              setTextLossy(Boolean(meta.lossy));
              setTextEditable(meta.editable ?? !meta.lossy);
              setLoadedBlobId(meta.blob_id || (file.blob_id ?? ""));
            }
          } else {
            const txt = await vaultApi.readTextFile(file.id);
            if (!cancelled) {
              setTextContent(txt);
              setOriginalText(txt);
              setTextEncoding("UTF-8");
              setTextLossy(false);
              setTextEditable(true);
              setLoadedBlobId(file.blob_id ?? "");
            }
          }
        } else if (
          file.kind === "video" ||
          file.kind === "audio" ||
          file.kind === "image" ||
          file.kind === "pdf"
        ) {
          const url = await vaultApi.getStreamUrl(file.id);
          if (cancelled) return;
          setStreamUrl(url);
          if (file.kind === "video") {
            void vaultApi
              .getVideoQualities?.(file.id)
              ?.then((q) => {
                if (!cancelled && q && Array.isArray(q.options) && q.options.length > 0) {
                  setVideoQualities(q);
                }
              })
              .catch(() => {
                // Quality probing is optional; direct original playback still works seamlessly
              });
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      if (file.kind === "video") {
        void vaultApi.releaseVideoTranscode?.(file.id);
      }
    };
  }, [file.id, file.kind]);

  // Ensure closing a WebUI tab directly while playing a transcoded video also frees backend cache
  useEffect(() => {
    if (file.kind !== "video") return;
    const onUnloadRelease = (ev: Event) => {
      if (ev.type === "pagehide" && (ev as PageTransitionEvent).persisted) return;
      artPlayerRef.current?.pause();
      void vaultApi.releaseVideoTranscode?.(file.id);
    };
    window.addEventListener("beforeunload", onUnloadRelease);
    window.addEventListener("pagehide", onUnloadRelease);
    return () => {
      window.removeEventListener("beforeunload", onUnloadRelease);
      window.removeEventListener("pagehide", onUnloadRelease);
    };
  }, [file.id, file.kind]);

  const MAX_TEXT_BYTES = 16 * 1024 * 1024;

  const handleSaveText = async () => {
    if (textReadOnly || !isDirty || saving) return;
    setActionError(null);

    if (textFormat.viewKind === "json" && textFormat.label !== "JSONC") {
      const validation = validateStrictJson(textContent);
      if (!validation.ok) {
        const msg = t("preview.jsonSaveError", { message: validation.message });
        setActionError(msg);
        onNotify?.(msg, "err");
        return;
      }
    }

    const encodedBytes = new TextEncoder().encode(textContent).length;
    if (encodedBytes > MAX_TEXT_BYTES) {
      const msg = t("preview.textTooLarge");
      setActionError(msg);
      onNotify?.(msg, "err");
      return;
    }

    setSaving(true);
    try {
      const updated = await vaultApi.updateTextFile(file.id, textContent, loadedBlobId || undefined);
      setOriginalText(textContent);
      if (updated?.blob_id) {
        setLoadedBlobId(updated.blob_id);
      }
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2000);
      onFileUpdated(updated);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      onNotify?.(msg, "err");
    } finally {
      setSaving(false);
    }
  };

  const handleFormatJson = () => {
    if (textReadOnly) return;
    setActionError(null);
    if (textFormat.label === "JSONC") {
      const msg = t("preview.jsoncNoFormat");
      setActionError(msg);
      onNotify?.(msg, "err");
      return;
    }
    try {
      const formatted = formatJsonLossless(textContent, 2);
      setTextContent(formatted);
    } catch (e) {
      const msg = t("preview.jsonFormatError", {
        message: e instanceof Error ? e.message : String(e),
      });
      setActionError(msg);
      onNotify?.(msg, "err");
    }
  };

  const requestClose = async () => {
    if (isDialogOpen) return;
    if (isDirty) {
      const ok = await confirm({
        title: t("preview.discardTitle"),
        message: t("preview.discardCloseMsg"),
        confirmText: t("preview.discardCloseConfirm"),
        danger: true,
      });
      if (!ok) return;
    }
    onClose();
  };

  const navigate = async (delta: number) => {
    if (isDialogOpen) return;
    const target = sameKindList[currentIdx + delta];
    if (!target) return;
    if (isDirty) {
      const ok = await confirm({
        title: t("preview.discardTitle"),
        message: t("preview.discardSwitchMsg"),
        confirmText: t("preview.discardSwitchConfirm"),
        danger: true,
      });
      if (!ok) return;
    }
    onSelectFile(target);
  };

  const handleCopyImage = async () => {
    if (!isDesktop || !canCopyImage || copyingImage) return;
    setActionError(null);
    setCopyingImage(true);
    try {
      const info = await vaultApi.copyImageToClipboard(file.id);
      setCopiedImageNotice(true);
      setTimeout(() => setCopiedImageNotice(false), 1800);
      onNotify?.(
        t("toast.imageCopied", { width: info.width, height: info.height }),
        "ok"
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      onNotify?.(msg, "err");
    } finally {
      setCopyingImage(false);
    }
  };

  useEffect(() => {
    setCopiedImageNotice(false);
  }, [file.id]);

  const latestRef = React.useRef({
    fileKind: file.kind,
    isDesktop,
    canCopyImage,
    isDialogOpen,
    webFullscreen,
    hasPrev,
    hasNext,
    requestClose,
    handleSaveText,
    handleCopyImage,
    adjustZoom,
    resetImageView,
    toggleWebFullscreen,
    setShowInfo,
    onWebFullscreenChange,
    navigate,
  });
  latestRef.current = {
    fileKind: file.kind,
    isDesktop,
    canCopyImage,
    isDialogOpen,
    webFullscreen,
    hasPrev,
    hasNext,
    requestClose,
    handleSaveText,
    handleCopyImage,
    adjustZoom,
    resetImageView,
    toggleWebFullscreen,
    setShowInfo,
    onWebFullscreenChange,
    navigate,
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const cur = latestRef.current;
      if (cur.isDialogOpen) return;

      const target = e.target as HTMLElement | null;
      const inEditable =
        target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

      if (e.key === "Escape") {
        e.preventDefault();
        if (document.fullscreenElement || artPlayerRef.current?.isFullscreen()) {
          artPlayerRef.current?.exitFullscreen();
          return;
        }
        if (cur.webFullscreen || artPlayerRef.current?.isWebFullscreen()) {
          artPlayerRef.current?.exitWebFullscreen();
          setWebFullscreen(false);
          cur.onWebFullscreenChange?.(false);
          return;
        }
        void cur.requestClose();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && cur.fileKind === "text") {
        e.preventDefault();
        void cur.handleSaveText();
        return;
      }

      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "c" &&
        cur.isDesktop &&
        cur.canCopyImage &&
        !inEditable
      ) {
        const selectedText = window.getSelection()?.toString() ?? "";
        if (!selectedText) {
          e.preventDefault();
          void cur.handleCopyImage();
          return;
        }
      }

      if (!inEditable && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "f" && cur.fileKind === "video") {
        e.preventDefault();
        cur.toggleWebFullscreen();
        return;
      }

      if (!inEditable && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        cur.setShowInfo((v) => !v);
        return;
      }

      if (cur.fileKind === "image" && !inEditable && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (e.key === "ArrowUp" || lower === "w" || e.key === "+" || e.key === "=") {
          e.preventDefault();
          cur.adjustZoom(0.25);
        } else if (e.key === "ArrowDown" || lower === "s" || e.key === "-") {
          e.preventDefault();
          cur.adjustZoom(-0.25);
        } else if (e.key === "0") {
          e.preventDefault();
          cur.resetImageView();
        } else if (e.key === "ArrowLeft" || lower === "a") {
          e.preventDefault();
          if (cur.hasPrev) void cur.navigate(-1);
        } else if (e.key === "ArrowRight" || lower === "d") {
          e.preventDefault();
          if (cur.hasNext) void cur.navigate(1);
        }
      }
    };

    let lastWheelNavAt = 0;

    const onWheel = (e: WheelEvent) => {
      const cur = latestRef.current;
      if (cur.isDialogOpen || cur.fileKind !== "image") return;
      if (e.target instanceof Element && e.target.closest('[data-testid="file-details-drawer"]')) {
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const step = e.deltaY < 0 ? 0.2 : -0.2;
        cur.adjustZoom(step);
        return;
      }
      if (!e.altKey) {
        const dominantDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        if (Math.abs(dominantDelta) < 4) return;
        e.preventDefault();
        const now = Date.now();
        if (now - lastWheelNavAt < 160) return;
        if (dominantDelta > 0 && cur.hasNext) {
          lastWheelNavAt = now;
          void cur.navigate(1);
        } else if (dominantDelta < 0 && cur.hasPrev) {
          lastWheelNavAt = now;
          void cur.navigate(-1);
        }
      }
    };

    window.addEventListener("keydown", onKey);
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("wheel", onWheel);
    };
  }, []);

  const handleExport = async () => {
    if (!isDesktop) return;
    setActionError(null);
    try {
      const dest = await vaultApi.pickExportPath(file.name);
      if (!dest) return;
      await vaultApi.exportFile(file.id, dest);
      onNotify?.(t("toast.fileExportedTo", { dest }), "ok", {
        label: t("common.openDirectory"),
        onClick: () => {
          void vaultApi.revealInExplorer(dest, true).catch((err) => {
            onNotify?.(err instanceof Error ? err.message : String(err), "err");
          });
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      onNotify?.(msg, "err");
    }
  };

  return (
    <div
      className={`fixed inset-0 z-50 flex flex-col overscroll-contain ${
        webFullscreen ? "bg-black" : "bg-zinc-950/92 backdrop-blur-md"
      }`}
    >
      {/* Top Toolbar (hidden cleanly during zero-toast Web Fullscreen) */}
      {!webFullscreen && (
      <div className="h-14 shrink-0 border-b border-zinc-800/90 bg-zinc-950/90 px-2.5 sm:px-4 flex items-center justify-between gap-2 sm:gap-4">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-zinc-900 border border-zinc-800 flex items-center justify-center text-emerald-400 shrink-0">
            {file.kind === "video" && <Film className="w-4 h-4" />}
            {file.kind === "audio" && <Music className="w-4 h-4" />}
            {file.kind === "image" && <ImageIcon className="w-4 h-4" />}
            {file.kind === "text" && <FileText className="w-4 h-4" />}
            {(file.kind === "pdf" || file.kind === "other") && <FileText className="w-4 h-4" />}
          </div>
          <div className="min-w-0">
            <div className="text-xs sm:text-sm font-medium text-zinc-100 truncate flex items-center gap-1.5 sm:gap-2">
              <span className="truncate">{file.name}</span>
              {file.kind === "text" && (
                <span className="hidden sm:inline-block text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/25 shrink-0">
                  {textFormat.label}
                </span>
              )}
              {file.kind === "text" && textEncoding !== "UTF-8" && (
                <span className="hidden sm:inline-block text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 border border-zinc-700 shrink-0 font-mono">
                  {textEncoding}
                </span>
              )}
              {file.kind === "text" && textLossy && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 shrink-0">
                  {t("preview.readOnlyBadge")}
                </span>
              )}
              {isDirty && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 shrink-0">
                  {t("preview.unsavedBadge")}
                </span>
              )}
            </div>
            <div className="text-[11px] text-zinc-500 flex items-center gap-1.5 sm:gap-2 truncate">
              {file.kind === "image" && currentIdx >= 0 && sameKindList.length > 1 && (
                <>
                  <span className="shrink-0 tabular-nums">{currentIdx + 1} / {sameKindList.length}</span>
                  <span>·</span>
                </>
              )}
              <span className="shrink-0">{formatBytes(file.size)}</span>
              {file.kind === "video" && (videoResolution || videoQuality) && (
                <span
                  className="shrink-0"
                  title={
                    t("preview.videoCaptionBase") + videoResolution + videoQuality +
                    t(isDesktop ? "preview.videoCaptionDesktop" : "preview.videoCaptionWeb")
                  }
                >
                  {videoResolution}{videoQuality}
                </span>
              )}
              <span className="hidden sm:inline">·</span>
              <span className="hidden sm:inline shrink-0">{formatDate(file.updated_at)}</span>
              <span className="hidden md:inline">·</span>
              <span className="hidden md:inline-flex items-center gap-1 text-emerald-400/80">
                <ShieldCheck className="w-3 h-3" />
                {t("preview.memoryStreamHint")}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {/* Universal Text View Mode Toggle */}
          {file.kind === "text" && (
            <div className="flex items-center gap-0.5 bg-zinc-900 border border-zinc-800 rounded-lg p-0.5">
              <button
                type="button"
                aria-label={t("preview.richPreview")}
                title={t("preview.richPreview")}
                onClick={() => setTextMode("preview")}
                className={`inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 rounded-md text-xs font-medium transition cursor-pointer ${
                  textMode === "preview"
                    ? "bg-emerald-500/20 text-emerald-300"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">{t("preview.richPreview")}</span>
              </button>
              {!textReadOnly && textFormat.supportsSplit && (
                <button
                  type="button"
                  onClick={() => setTextMode("split")}
                  className={`hidden md:inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition cursor-pointer ${
                    textMode === "split"
                      ? "bg-emerald-500/20 text-emerald-300"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <Columns2 className="w-3.5 h-3.5" />
                  {t("preview.splitView")}
                </button>
              )}
              <button
                type="button"
                aria-label={textReadOnly ? t("preview.source") : t("preview.edit")}
                title={textReadOnly ? t("preview.viewSourceTitle") : t("preview.editTextTitle")}
                onClick={() => setTextMode("edit")}
                className={`inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 rounded-md text-xs font-medium transition cursor-pointer ${
                  textMode === "edit"
                    ? "bg-emerald-500/20 text-emerald-300"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Code2 className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">
                  {textReadOnly ? t("preview.source") : t("preview.edit")}
                </span>
              </button>
            </div>
          )}

          {file.kind === "text" &&
            !textReadOnly &&
            textFormat.viewKind === "json" &&
            textFormat.label !== "JSONC" &&
            textMode !== "preview" && (
              <button
                type="button"
                aria-label={t("preview.prettify")}
                onClick={handleFormatJson}
                className="inline-flex items-center gap-1 px-2 sm:px-2.5 py-1.5 rounded-lg text-xs text-zinc-200 bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 transition cursor-pointer"
                title={t("preview.prettifyTitle")}
              >
                <Wand2 className="w-3.5 h-3.5 text-emerald-400" />
                <span className="hidden sm:inline">{t("preview.prettify")}</span>
              </button>
            )}

          {file.kind === "text" && !textReadOnly && (
            <button
              type="button"
              aria-label={savedNotice ? t("preview.savedEncrypted") : t("preview.saveEncrypted")}
              title={savedNotice ? t("preview.savedEncrypted") : t("preview.saveEncryptedShortcut")}
              onClick={handleSaveText}
              disabled={!isDirty || saving}
              className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white transition cursor-pointer"
            >
              {saving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : savedNotice ? (
                <Check className="w-3.5 h-3.5" />
              ) : (
                <Save className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">
                {savedNotice ? t("preview.savedEncrypted") : t("preview.saveEncryptedShortcut")}
              </span>
            </button>
          )}

          {file.kind === "video" && (
            <>
              <button
                type="button"
                aria-label={t("preview.playbackSpeedAria")}
                onClick={() => {
                  const rates = [0.75, 1, 1.25, 1.5, 2];
                  const next = rates[(rates.indexOf(playbackRate) + 1) % rates.length];
                  setPlaybackRate(next);
                }}
                className="sm:hidden px-2 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-xs font-mono text-emerald-300 cursor-pointer"
                title={t("preview.playbackSpeedTitle")}
              >
                {playbackRate}x
              </button>
              <div className="hidden sm:flex items-center gap-1 bg-zinc-900 border border-zinc-800 rounded-lg p-0.5">
                {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
                  <button
                    key={rate}
                    type="button"
                    onClick={() => setPlaybackRate(rate)}
                    className={`px-2 py-1 rounded text-[11px] font-medium transition cursor-pointer ${
                      playbackRate === rate
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {rate}x
                  </button>
                ))}
              </div>
            </>
          )}

          {file.kind === "image" && (
            <div className="flex items-center gap-0.5 sm:gap-1 bg-zinc-900 border border-zinc-800 rounded-lg p-0.5 sm:p-1">
              <button
                type="button"
                onClick={() => adjustZoom(-0.25)}
                className="p-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                title={t("preview.zoomOutTitle")}
              >
                <ZoomOut className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
              </button>
              <button
                type="button"
                onClick={resetImageView}
                className="text-[11px] sm:text-xs text-zinc-300 hover:text-emerald-300 w-10 sm:w-12 text-center font-mono cursor-pointer"
                title={t("preview.zoomResetTitle")}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => adjustZoom(0.25)}
                className="p-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                title={t("preview.zoomInTitle")}
              >
                <ZoomIn className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
              </button>
              <button
                type="button"
                onClick={() => setRotation((r) => (r + 90) % 360)}
                className="p-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
                title={t("preview.rotateTitle")}
              >
                <RotateCw className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
              </button>
            </div>
          )}

          {sameKindList.length > 1 && (
            <div className={`hidden sm:flex items-center gap-1 ${
              !isDesktop && file.kind === "video" ? "[@media(pointer:coarse)]:hidden" : ""
            }`}>
              <button
                type="button"
                disabled={!hasPrev}
                onClick={() => navigate(-1)}
                className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800 disabled:opacity-30 cursor-pointer"
                title={t("preview.prevTitle")}
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                disabled={!hasNext}
                onClick={() => navigate(1)}
                className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800 disabled:opacity-30 cursor-pointer"
                title={t("preview.nextTitle")}
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          )}

          <button
            type="button"
            aria-label={t("preview.details")}
            aria-pressed={showInfo}
            onClick={() => setShowInfo((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg text-xs border transition cursor-pointer ${
              showInfo
                ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                : "text-zinc-300 bg-zinc-900 hover:bg-zinc-800 border-zinc-800"
            }`}
            title={t("preview.detailsTitle")}
          >
            <Info className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{t("preview.details")}</span>
          </button>

          {isDesktop && canCopyImage && (
            <button
              type="button"
              aria-label={t("preview.copyImage")}
              disabled={copyingImage}
              onClick={() => void handleCopyImage()}
              className={`inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg text-xs border transition cursor-pointer disabled:opacity-50 ${
                copiedImageNotice
                  ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                  : "text-zinc-300 bg-zinc-900 hover:bg-zinc-800 border-zinc-800"
              }`}
              title={t("preview.copyImageTitle")}
            >
              {copyingImage ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : copiedImageNotice ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">
                {copiedImageNotice ? t("common.copied") : t("preview.copyImage")}
              </span>
            </button>
          )}

          {isDesktop && (
            <button
              type="button"
              aria-label={t("common.export")}
              onClick={handleExport}
              className="inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg text-xs text-zinc-300 bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 transition cursor-pointer"
              title={t("preview.exportTitle")}
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{t("common.export")}</span>
            </button>
          )}

          <button
            type="button"
            aria-label={t("preview.closeAria")}
            onClick={() => void requestClose()}
            className="p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-zinc-100 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
      )}

      {/* Read-only guard banner for non-UTF-8 / lossy text encodings */}
      {file.kind === "text" && textLossy && !loading && !error && (
        <div
          role="alert"
          className="shrink-0 px-4 py-2 bg-amber-500/15 border-b border-amber-500/30 flex items-center gap-2 text-xs text-amber-200"
        >
          <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>{t("preview.readOnlyBanner", { encoding: textEncoding })}</span>
        </div>
      )}

      {/* Non-destructive action error strip (e.g. JSON format typo / save error) */}
      {actionError && (
        <div className="shrink-0 px-4 py-2 bg-rose-500/15 border-b border-rose-500/30 flex items-center justify-between gap-3 text-xs text-rose-200">
          <span className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span className="truncate">{actionError}</span>
          </span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="p-1 text-rose-300/80 hover:text-rose-100 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Preview Content + Optional Right-Side File Info Drawer */}
      <div className="relative flex-1 min-h-0 flex overflow-hidden">
      <div
        data-testid="preview-stage"
        className={`rv-preview-stage flex-1 min-w-0 min-h-0 flex items-center justify-center ${
          webFullscreen
            ? "p-0 overflow-hidden bg-black"
            : file.kind === "audio"
              ? "relative z-0 isolate p-0 overflow-hidden"
              : file.kind === "image" || file.kind === "video"
                ? "relative z-0 isolate p-2 sm:pt-4 overflow-hidden [container-type:size]"
                : "relative z-0 isolate p-2 sm:p-4 overflow-auto"
        } ${showInfo ? "pointer-events-none md:pointer-events-auto" : ""}`}
      >
        {loading ? (
          <div className="flex flex-col items-center gap-3 text-zinc-400">
            <Loader2 className="w-8 h-8 animate-spin text-emerald-500" />
            <span className="text-sm">{t("preview.decrypting")}</span>
          </div>
        ) : error ? (
          <div className="max-w-md rounded-2xl bg-rose-500/10 border border-rose-500/30 p-6 text-center text-rose-200">
            <AlertCircle className="w-8 h-8 mx-auto mb-2 text-rose-400" />
            <div className="text-sm font-medium mb-1">{t("preview.loadFailed")}</div>
            <div className="text-xs text-rose-300/80">{error}</div>
          </div>
        ) : file.kind === "video" && streamUrl ? (
          (() => {
            // Browser dimensions include display rotation and pixel aspect ratio. A quality
            // probe can return raw encoded dimensions first, so never size the frame from it.
            const ratio = videoDims ? videoDims.width / videoDims.height : 16 / 9;
            const pending = videoDims === undefined;
            const orientation = ratio < 1 ? "portrait" : ratio > 1 ? "landscape" : "square";
            const fillStage = webFullscreen || pending;
            return (
              <div
                data-testid="video-adaptive-frame"
                data-video-orientation={pending ? "pending" : orientation}
                className="rv-video-frame"
                style={
                  fillStage
                    ? { width: "100%", height: "100%" }
                    : { aspectRatio: ratio, width: `min(100%, calc(100cqh * ${ratio}))` }
                }
              >
                <LazyBoundary
                  initialComponent={LazyArtVideoPlayer}
                  loader={loadArtVideoPlayer}
                  variant="inline"
                  loadingText={t("preview.loadingPlayer")}
                >
                  {(VideoPlayer) => (
                    <VideoPlayer
                      ref={artPlayerRef}
                      onPrevious={hasPrev ? () => void navigate(-1) : undefined}
                      onNext={hasNext ? () => void navigate(1) : undefined}
                      url={streamUrl}
                      isDesktop={isDesktop}
                      fileName={file.name}
                      fileSize={file.size}
                      playbackRate={playbackRate}
                      fileId={file.id}
                      nextPagePending={nextPagePending}
                      playMode={effectiveVideoPlayMode}
                      qualities={videoQualities?.options}
                      qualityMeta={videoQualities}
                      selectedQuality={selectedQuality}
                      resolveQualityUrl={async (qualityId) => {
                        if (qualityId === "original") {
                          return vaultApi.getStreamUrl(file.id);
                        }
                        return vaultApi.getHlsPlaylistUrl(file.id, qualityId);
                      }}
                      onPlaybackRateChange={(r) => setPlaybackRate(r)}
                      onPlayModeChange={handleVideoPlayModeChange}
                      onQualityChange={(qId) => {
                        setSelectedQuality(qId);
                        if (qId === "original") {
                          void vaultApi.releaseVideoTranscode?.(file.id);
                        }
                      }}
                      onVideoDimensions={(dims) => {
                        setVideoDims((prev) =>
                          selectedQuality === "original" ? dims : prev ?? dims
                        );
                      }}
                      onWebFullscreenChange={(active) => {
                        setWebFullscreen(active);
                        onWebFullscreenChange?.(active);
                        if (active) setShowInfo(false);
                      }}
                    />
                  )}
                </LazyBoundary>
              </div>
            );
          })()
        ) : file.kind === "audio" && streamUrl ? (
          <LazyBoundary
            initialComponent={LazyMusicPlayer}
            loader={loadMusicPlayer}
            variant="inline"
            loadingText={t("preview.loadingPlayer")}
          >
            {(AudioPlayer) => (
              <AudioPlayer
                file={file}
                streamUrl={streamUrl}
                siblings={siblings}
                playMode={effectiveAudioPlayMode}
                onPlayModeChange={handleAudioPlayModeChange}
                desktopView={effectiveAudioDesktopView}
                onDesktopViewChange={handleAudioDesktopViewChange}
                playbackRate={playbackRate}
                onPlaybackRateChange={setPlaybackRate}
                onSelectFile={onSelectFile}
                isDialogOpen={isDialogOpen}
                detailsOpen={showInfo}
                onRequestCloseDetails={() => setShowInfo(false)}
              />
            )}
          </LazyBoundary>
        ) : file.kind === "image" && streamUrl ? (
          <div
            className={`relative w-full h-full flex items-center justify-center overflow-hidden select-none ${
              zoom > 1 ? (isDragging ? "cursor-grabbing" : "cursor-grab") : "cursor-default"
            }`}
            onMouseDown={(e) => {
              if (e.button !== 0 || zoom <= 1) return;
              setIsDragging(true);
              dragStartRef.current = {
                x: e.clientX,
                y: e.clientY,
                panX: pan.x,
                panY: pan.y,
              };
            }}
            onMouseMove={(e) => {
              if (!isDragging || !dragStartRef.current) return;
              setPan({
                x: dragStartRef.current.panX + (e.clientX - dragStartRef.current.x),
                y: dragStartRef.current.panY + (e.clientY - dragStartRef.current.y),
              });
            }}
            onMouseUp={() => {
              setIsDragging(false);
              dragStartRef.current = null;
            }}
            onMouseLeave={() => {
              setIsDragging(false);
              dragStartRef.current = null;
            }}
            onTouchStart={(e) => {
              if (e.touches.length !== 1) return;
              const t = e.touches[0];
              touchGestureRef.current = {
                startX: t.clientX,
                startY: t.clientY,
                panX: pan.x,
                panY: pan.y,
                mode: zoom > 1 ? "pan" : "swipe",
              };
              if (zoom > 1) setIsDragging(true);
            }}
            onTouchMove={(e) => {
              const g = touchGestureRef.current;
              if (!g || e.touches.length !== 1) return;
              if (g.mode === "pan") {
                const t = e.touches[0];
                setPan({
                  x: g.panX + (t.clientX - g.startX),
                  y: g.panY + (t.clientY - g.startY),
                });
              }
            }}
            onTouchEnd={(e) => {
              const g = touchGestureRef.current;
              touchGestureRef.current = null;
              setIsDragging(false);
              if (!g || g.mode !== "swipe" || e.changedTouches.length !== 1) return;
              const t = e.changedTouches[0];
              const dx = t.clientX - g.startX;
              const dy = t.clientY - g.startY;
              if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.25) {
                if (dx < 0 && hasNext) {
                  void navigate(1);
                } else if (dx > 0 && hasPrev) {
                  void navigate(-1);
                }
              }
            }}
            onDoubleClick={() => {
              if (zoom === 1) {
                setZoom(2);
              } else {
                resetImageView();
              }
            }}
          >
            {/* Left Full-Height Click Zone (no aiming required) */}
            {sameKindList.length > 1 && (
              <button
                type="button"
                disabled={!hasPrev}
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  navigate(-1);
                }}
                className="rv-image-step group absolute left-0 top-0 bottom-0 w-[16%] sm:w-[18%] min-w-[48px] sm:min-w-[96px] max-w-[220px] z-20 flex items-center justify-start pl-2 sm:pl-5 bg-transparent transition-all duration-150 cursor-pointer disabled:cursor-not-allowed outline-none"
                title={t("preview.imagePrevZone")}
              >
                <span className="w-10 h-10 sm:w-14 sm:h-14 rounded-full bg-zinc-900/65 group-hover:bg-zinc-800/95 group-disabled:opacity-15 backdrop-blur-md border border-zinc-700/60 group-hover:border-emerald-500/40 text-zinc-200 group-hover:text-zinc-100 flex items-center justify-center group-hover:scale-105 transition-all duration-150">
                  <ChevronLeft className="w-5 h-5 sm:w-7 sm:h-7" />
                </span>
              </button>
            )}

            <img
              src={streamUrl}
              alt={file.name}
              draggable={false}
              style={{
                // Fit the unrotated box to the opposite axes before a quarter turn.
                width: swapImageAxes ? "100cqh" : "100%",
                height: swapImageAxes ? "100cqw" : "100%",
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rotation}deg)`,
                transition: isDragging ? "none" : "transform 120ms ease-out",
              }}
              className="max-w-none shrink-0 object-contain select-none"
            />

            {/* Right Full-Height Click Zone (no aiming required) */}
            {sameKindList.length > 1 && (
              <button
                type="button"
                disabled={!hasNext}
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  navigate(1);
                }}
                className="rv-image-step group absolute right-0 top-0 bottom-0 w-[16%] sm:w-[18%] min-w-[48px] sm:min-w-[96px] max-w-[220px] z-20 flex items-center justify-end pr-2 sm:pr-5 bg-transparent transition-all duration-150 cursor-pointer disabled:cursor-not-allowed outline-none"
                title={t("preview.imageNextZone")}
              >
                <span className="w-10 h-10 sm:w-14 sm:h-14 rounded-full bg-zinc-900/65 group-hover:bg-zinc-800/95 group-disabled:opacity-15 backdrop-blur-md border border-zinc-700/60 group-hover:border-emerald-500/40 text-zinc-200 group-hover:text-zinc-100 flex items-center justify-center group-hover:scale-105 transition-all duration-150">
                  <ChevronRight className="w-5 h-5 sm:w-7 sm:h-7" />
                </span>
              </button>
            )}

            {/* Bottom Floating Indicator & Shortcut Hint */}
            <div className="rv-image-hint absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 z-30 max-w-[calc(100%-24px)] px-3 sm:px-3.5 py-1.5 rounded-full bg-zinc-950/75 backdrop-blur-md border border-zinc-800/90 text-[11px] text-zinc-400 flex items-center gap-2 sm:gap-2.5 whitespace-nowrap pointer-events-none">
              <span className="font-mono text-emerald-300">{Math.round(zoom * 100)}%</span>
              <span className="text-zinc-700">·</span>
              <span className="md:hidden">{t("preview.imageHintMobile")}</span>
              <span className="hidden md:inline">{t("preview.imageHintDesktop")}</span>
            </div>
          </div>
        ) : file.kind === "text" ? (
          textMode === "preview" ? (
            <div className="w-full max-w-5xl h-full">
              <LazyBoundary
                initialComponent={LazyTextRichViewer}
                loader={loadTextRichViewer}
                variant="inline"
                loadingText={t("preview.loadingViewer")}
              >
                {(RichViewer) => <RichViewer content={textContent} format={textFormat} />}
              </LazyBoundary>
            </div>
          ) : textMode === "split" ? (
            <div className="w-full max-w-6xl h-full grid grid-cols-2 gap-4">
              <textarea
                value={textContent}
                onChange={(e) => {
                  if (!textReadOnly) setTextContent(e.target.value);
                }}
                readOnly={textReadOnly}
                spellCheck={false}
                className="w-full h-full rounded-2xl bg-zinc-900/90 border border-zinc-800 focus:border-emerald-500/50 outline-none p-5 font-mono text-sm leading-relaxed text-zinc-100 resize-none shadow-inner"
                placeholder={t("preview.editorPlaceholder")}
              />
              <div className="w-full h-full min-h-0">
                <LazyBoundary
                  initialComponent={LazyTextRichViewer}
                  loader={loadTextRichViewer}
                  variant="inline"
                  loadingText={t("preview.loadingViewer")}
                >
                  {(RichViewer) => <RichViewer content={textContent} format={textFormat} />}
                </LazyBoundary>
              </div>
            </div>
          ) : (
            <div className="w-full max-w-5xl h-full flex flex-col">
              <textarea
                value={textContent}
                onChange={(e) => {
                  if (!textReadOnly) setTextContent(e.target.value);
                }}
                readOnly={textReadOnly}
                spellCheck={false}
                className="flex-1 w-full rounded-2xl bg-zinc-900/90 border border-zinc-800 focus:border-emerald-500/50 outline-none p-3.5 sm:p-5 font-mono text-base sm:text-sm leading-relaxed text-zinc-100 resize-none shadow-inner"
                placeholder={t("preview.editorPlaceholder")}
              />
            </div>
          )
        ) : file.kind === "pdf" && streamUrl ? (
          <iframe
            src={streamUrl}
            title={file.name}
            className="w-full max-w-5xl h-[82vh] rounded-xl border border-zinc-800 bg-zinc-900"
          />
        ) : (
          <div className="max-w-md rounded-2xl bg-zinc-900 border border-zinc-800 p-8 text-center">
            <FileText className="w-12 h-12 mx-auto text-zinc-500 mb-3" />
            <div className="text-base font-medium text-zinc-100 mb-1">{file.name}</div>
            <p className="text-xs text-zinc-400 mb-5">
              {t("preview.unsupportedDesc", { mime: file.mime_type })}
            </p>
            {isDesktop && (
              <button
                type="button"
                onClick={handleExport}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-sm font-medium cursor-pointer"
              >
                <Download className="w-4 h-4" />
                {t("preview.exportToExternal")}
              </button>
            )}
          </div>
        )}
      </div>
      <FileDetailsDrawer file={file} open={showInfo} onClose={() => setShowInfo(false)} />
      </div>
    </div>
  );
};
