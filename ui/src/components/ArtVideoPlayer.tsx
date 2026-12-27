import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Artplayer from "artplayer";
import type Hls from "hls.js";
import { Activity, Check, ListEnd, ListVideo, Repeat1, SkipBack, SkipForward } from "lucide-react";
import type { VideoPlayMode, VideoQualitiesResponse, VideoQualityOption } from "../types";
import { vaultApi } from "../api";
import { bindFullscreenVideoSwipe } from "../fullscreenVideoSwipe";
import { tGlobal, translate, useI18n, type AppLocale } from "../i18n";
import { VideoStatsOverlay, type VideoRealtimeStats } from "./VideoStatsOverlay";

// Global privacy & mobile UX defaults for RustVault
Artplayer.LOG_VERSION = false;
Artplayer.CONTEXTMENU = false;
Artplayer.REMOVE_SRC_WHEN_DESTROY = true;
Artplayer.FULLSCREEN_WEB_IN_BODY = false;
Artplayer.DBCLICK_FULLSCREEN = false;
Artplayer.MOBILE_DBCLICK_PLAY = true;

export interface ArtVideoPlayerHandle {
  pause: () => void;
  setPlaybackRate: (rate: number) => void;
  toggleFullscreen: () => void;
  exitFullscreen: () => void;
  isFullscreen: () => boolean;
  toggleWebFullscreen: () => void;
  exitWebFullscreen: () => void;
  isWebFullscreen: () => boolean;
}

interface ArtVideoPlayerProps {
  url: string;
  onPrevious?: () => void;
  onNext?: () => void;
  nextPagePending?: boolean;
  playbackRate: number;
  isDesktop?: boolean;
  fileId?: string;
  playMode?: VideoPlayMode;
  fileName?: string;
  fileSize?: number;
  qualities?: VideoQualityOption[];
  qualityMeta?: VideoQualitiesResponse | null;
  selectedQuality?: string;
  resolveQualityUrl?: (qualityId: string) => Promise<string>;
  onPlaybackRateChange?: (rate: number) => void;
  onPlayModeChange?: (mode: VideoPlayMode) => void;
  onQualityChange?: (qualityId: string) => void;
  onWebFullscreenChange?: (active: boolean) => void;
  onVideoDimensions?: (dims: { width: number; height: number } | null) => void;
  className?: string;
}

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  mozFullScreenElement?: Element | null;
  msFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
  webkitCancelFullScreen?: () => Promise<void> | void;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: (options?: FullscreenOptions) => Promise<void> | void;
  webkitRequestFullScreen?: () => Promise<void> | void;
};

type FullscreenVideoElement = HTMLVideoElement & {
  webkitRequestFullscreen?: (options?: FullscreenOptions) => Promise<void> | void;
  webkitEnterFullscreen?: () => void;
  webkitEnterFullScreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
};

function getNativeFullscreenElement(): Element | null {
  if (typeof document === "undefined") return null;
  const doc = document as FullscreenDocument;
  return (
    doc.fullscreenElement ||
    doc.webkitFullscreenElement ||
    doc.mozFullScreenElement ||
    doc.msFullscreenElement ||
    null
  );
}

function detectMobileDevice(): boolean {
  if (typeof window === "undefined") return false;
  const coarse = window.matchMedia?.("(pointer: coarse)").matches ?? false;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return coarse || /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
}

const LOOP_ONE_ICON_SVG =
  '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11 10h1v4"/></svg>';

const PLAY_MODES = ["stop", "repeat-one", "sequential"] as const;
const MODE_ICONS = {
  stop: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><path d="M4 5h12M4 11h7M4 17h4"/><rect x="14" y="13" width="6" height="6" rx="1"/></svg>',
  "repeat-one": LOOP_ONE_ICON_SVG,
  sequential: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h17M3 11h8M3 17h6"/><path d="M15 10v10l7-5z" fill="currentColor"/></svg>',
};
const modeLabel = (mode: VideoPlayMode) => tGlobal(mode === "repeat-one" ? "video.loop" : `video.${mode}`);
const nextMode = (mode: VideoPlayMode) => PLAY_MODES[(PLAY_MODES.indexOf(mode) + 1) % PLAY_MODES.length];
const modeHint = (mode: VideoPlayMode) => tGlobal("video.changeMode", {
  mode: modeLabel(mode), next: modeLabel(nextMode(mode)),
});

const QUALITY_ICON_SVG =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 15V9"/><path d="M11 15V9"/><path d="M7 12h4"/><path d="M15 9h2a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-2V9z"/></svg>';

const STATS_ICON_SVG =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/></svg>';

function pushRolling(arr: number[], val: number, maxLen = 24): number[] {
  const safe = Number.isFinite(val) && val >= 0 ? val : 0;
  const next = arr.length >= maxLen ? arr.slice(arr.length - maxLen + 1) : arr.slice();
  next.push(safe);
  return next;
}

function toArtLang(locale: AppLocale): string {
  return locale === "zh-CN" ? "zh-cn" : locale;
}

export function buildArtplayerI18n(isDesktop: boolean) {
  return {
    "zh-cn": {
      "Web Fullscreen": translate("zh-CN", isDesktop ? "video.windowFullscreen" : "video.webFullscreen"),
      "Exit Web Fullscreen": translate(
        "zh-CN",
        isDesktop ? "video.exitWindowFullscreen" : "video.exitWebFullscreen"
      ),
    },
    en: {
      "Web Fullscreen": translate("en", isDesktop ? "video.windowFullscreen" : "video.webFullscreen"),
      "Exit Web Fullscreen": translate(
        "en",
        isDesktop ? "video.exitWindowFullscreen" : "video.exitWebFullscreen"
      ),
    },
    ja: {
      "Video Info": "動画情報",
      Close: "閉じる",
      "Video Load Failed": "動画の読み込みに失敗しました",
      Volume: "音量",
      Play: "再生",
      Pause: "一時停止",
      Rate: "速度",
      Mute: "ミュート",
      "Video Flip": "映像反転",
      Horizontal: "左右反転",
      Vertical: "上下反転",
      Reconnect: "再接続",
      "Show Setting": "設定を表示",
      "Hide Setting": "設定を隠す",
      Screenshot: "スクリーンショット",
      "Play Speed": "再生速度",
      "Aspect Ratio": "アスペクト比",
      Default: "デフォルト",
      Normal: "標準",
      Open: "開く",
      "Switch Video": "動画を切り替え",
      "Switch Subtitle": "字幕を切り替え",
      Fullscreen: "全画面",
      "Exit Fullscreen": "全画面を終了",
      "Web Fullscreen": translate("ja", isDesktop ? "video.windowFullscreen" : "video.webFullscreen"),
      "Exit Web Fullscreen": translate(
        "ja",
        isDesktop ? "video.exitWindowFullscreen" : "video.exitWebFullscreen"
      ),
      "Mini Player": "ミニプレイヤー",
      "PIP Mode": "ピクチャインピクチャ",
      "Exit PIP Mode": "ピクチャインピクチャ終了",
      "PIP Not Supported": "ピクチャインピクチャ非対応",
      "Fullscreen Not Supported": "全画面表示に非対応",
      "Subtitle Offset": "字幕オフセット",
      "Last Seen": "前回の続き",
      "Jump Play": "ジャンプ再生",
      AirPlay: "AirPlay",
      "AirPlay Not Available": "AirPlay は利用できません",
    },
  };
}

function formatQualityShortLabel(opt: VideoQualityOption): string {
  return opt.is_original ? tGlobal("video.originalQuality") : opt.label;
}

function formatQualityRowHtml(opt: VideoQualityOption): string {
  if (opt.is_original) {
    return opt.label.replace(/^原画/, tGlobal("video.originalQuality"));
  }
  const mbps = opt.bitrate_kbps
    ? opt.bitrate_kbps >= 1000
      ? `${(opt.bitrate_kbps / 1000).toFixed(1)} Mbps`
      : `${opt.bitrate_kbps} kbps`
    : "";
  return mbps
    ? `${opt.label} <span style="opacity:0.55;font-size:11px;margin-left:6px">${mbps}</span>`
    : opt.label;
}

const NATIVE_FS_ON_SVG =
  '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';

const NATIVE_FS_OFF_SVG =
  '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';

// Explicit root Settings menu ordering:
// Quality first -> Playback Rate -> Play mode -> Stats -> Aspect Ratio -> Flip (bottom)
const SETTING_SORT_ORDER: Record<string, number> = {
  rvQualitySetting: 10,
  "playback-rate": 20,
  rvLoopSetting: 30,
  rvStatsSetting: 40,
  "aspect-ratio": 90,
  flip: 100,
};

function reorderPlayerSettings(art: Artplayer): void {
  const setting = art.setting as unknown as {
    option?: Array<{ name?: string; $item?: HTMLElement }>;
    cache?: Map<unknown, HTMLElement>;
    resize?: () => void;
  };
  if (!setting?.option || !Array.isArray(setting.option)) return;
  const rank = (name?: string) =>
    name && name in SETTING_SORT_ORDER ? SETTING_SORT_ORDER[name] : 50;
  setting.option.sort((a, b) => rank(a.name) - rank(b.name));
  const rootPanel = setting.cache?.get(setting.option);
  if (rootPanel) {
    for (const item of setting.option) {
      if (item.$item && item.$item.parentNode === rootPanel) {
        rootPanel.appendChild(item.$item);
      }
    }
  }
  try {
    setting.resize?.();
  } catch {
    // ignore resize errors when setting panel is hidden
  }
}

function newTelemetry() {
  return {
    mode: "original" as const,
    sessionTransferredBytes: 0,
    connectionSpeedMbps: null,
    realtimeBitrateMbps: null,
    lastSegmentName: null,
    lastSegmentMs: null,
    lastSegmentBytes: null,
    lastSegmentCache: null,
    hlsEncoderHeader: null,
    hlsVideoCodec: null,
    hlsAudioCodec: null,
    speedHistory: [],
    bufferHistory: [],
    prevFrames: 0,
    prevFrameAtMs: 0,
    smoothedFps: null,
    prevBufferedEnd: 0,
    prevBufferedAtMs: 0,
    seenPerfEntries: 0,
  };
}

export const ArtVideoPlayer = React.forwardRef<ArtVideoPlayerHandle, ArtVideoPlayerProps>(
  (
    {
      url,
      onPrevious,
      onNext,
      nextPagePending,
      playbackRate,
      isDesktop: isDesktopProp,
      fileId,
      playMode = "stop",
      fileName,
      fileSize,
      qualities,
      qualityMeta,
      selectedQuality = "original",
      resolveQualityUrl,
      onPlaybackRateChange,
      onPlayModeChange,
      onQualityChange,
      onWebFullscreenChange,
      onVideoDimensions,
      className = "",
    },
    ref
  ) => {
    const { t, locale } = useI18n();
    const isDesktop = isDesktopProp ?? vaultApi.isDesktop();
    const effectiveFileName = fileName ?? t("video.defaultFileName");
    const mountRef = useRef<HTMLDivElement | null>(null);
    const artRef = useRef<Artplayer | null>(null);
    const hlsRef = useRef<Hls | null>(null);
    const switchSeqRef = useRef(0);
    const changeSource = useRef<((source: string) => void) | null>(null);
    const pausedByWindowRef = useRef(false);
    const activeQualityRef = useRef(selectedQuality);
    activeQualityRef.current = selectedQuality;
    const syncModeRef = useRef<((next: VideoPlayMode) => void) | null>(null);
    const pendingAdvance = useRef<(() => void) | null>(null);
    const cycleModeRef = useRef<(() => void) | null>(null);
    const switchQualityRef = useRef<((qualityId: string) => Promise<void>) | null>(null);
    const toggleStatsRef = useRef<
      ((next: boolean, opts?: { fromSetting?: boolean }) => void) | null
    >(null);
    const sampleStatsNowRef = useRef<(() => void) | null>(null);
    const modeRef = useRef(playMode);
    modeRef.current = playMode;
    const playbackRateRef = useRef(playbackRate);
    playbackRateRef.current = playbackRate;
    const mediaMetaRef = useRef({ fileName: effectiveFileName, fileSize, qualities, qualityMeta });
    mediaMetaRef.current = { fileName: effectiveFileName, fileSize, qualities, qualityMeta };

    const [playerHostEl, setPlayerHostEl] = useState<HTMLElement | null>(null);
    const [statsOpen, setStatsOpen] = useState(false);
    const statsOpenRef = useRef(false);
    statsOpenRef.current = statsOpen;
    const [liveStats, setLiveStats] = useState<VideoRealtimeStats | null>(null);
    const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);

    const telemetryRef = useRef<{
      mode: "original" | "hls-js" | "hls-native";
      sessionTransferredBytes: number;
      connectionSpeedMbps: number | null;
      realtimeBitrateMbps: number | null;
      lastSegmentName: string | null;
      lastSegmentMs: number | null;
      lastSegmentBytes: number | null;
      lastSegmentCache: "HIT" | "MISS" | null;
      hlsEncoderHeader: string | null;
      hlsVideoCodec: string | null;
      hlsAudioCodec: string | null;
      speedHistory: number[];
      bufferHistory: number[];
      prevFrames: number;
      prevFrameAtMs: number;
      smoothedFps: number | null;
      prevBufferedEnd: number;
      prevBufferedAtMs: number;
      seenPerfEntries: number;
    }>(newTelemetry());
    const nativeFsControlsRef = useRef<{
      toggle: () => void;
      exit: () => void;
      isActive: () => boolean;
    } | null>(null);

    const callbacksRef = useRef({
      resolveQualityUrl,
      fileId,
      onNext,
      nextPagePending,
      onPlaybackRateChange,
      onPlayModeChange,
      onQualityChange,
      onWebFullscreenChange,
      onVideoDimensions,
    });
    callbacksRef.current = {
      resolveQualityUrl,
      fileId,
      onNext,
      nextPagePending,
      onPlaybackRateChange,
      onPlayModeChange,
      onQualityChange,
      onWebFullscreenChange,
      onVideoDimensions,
    };

    useImperativeHandle(ref, () => ({
      pause() {
        const art = artRef.current;
        if (!art || art.isDestroy) return;
        try {
          art.pause();
        } catch {
          // ignore
        }
        try {
          const v = art.template.$video;
          if (v && !v.paused) {
            v.pause();
          }
        } catch {
          // ignore
        }
      },
      setPlaybackRate(rate: number) {
        const art = artRef.current;
        if (art && Math.abs(art.playbackRate - rate) > 0.001) {
          art.playbackRate = rate;
        }
      },
      toggleFullscreen() {
        nativeFsControlsRef.current?.toggle();
      },
      exitFullscreen() {
        nativeFsControlsRef.current?.exit();
      },
      isFullscreen() {
        return Boolean(nativeFsControlsRef.current?.isActive());
      },
      toggleWebFullscreen() {
        const art = artRef.current;
        if (art) {
          art.fullscreenWeb = !art.fullscreenWeb;
        }
      },
      exitWebFullscreen() {
        const art = artRef.current;
        if (art && art.fullscreenWeb) {
          art.fullscreenWeb = false;
        }
      },
      isWebFullscreen() {
        return Boolean(artRef.current?.fullscreenWeb);
      },
    }));

    useEffect(() => {
      const container = mountRef.current;
      if (!container) return;

      const isMobile = detectMobileDevice();
      const WEB_ROTATE_CLASS = "art-auto-orientation";
      let lockedNativeOrientation = false;
      let nativeFsBtnEl: HTMLElement | null = null;
      let modeButton: HTMLElement | null = null;
      let mode = modeRef.current;
      let loopEnabled = mode === "repeat-one";
      let activeFileId = fileId;
      let ended = false;
      let applyMode: ((next: VideoPlayMode, opts?: { fromSetting?: boolean; silent?: boolean }) => void) | null = null;

      const updateModeButton = () => {
        if (!modeButton) return;
        modeButton.innerHTML = MODE_ICONS[mode];
        modeButton.style.color = mode === "stop" ? "" : "#10b981";
        modeButton.dataset.playMode = mode;
        modeButton.setAttribute("aria-label", modeHint(mode));
      };
      const modeSetting = () => ({
        name: "rvLoopSetting",
        html: tGlobal("video.playMode"),
        icon: MODE_ICONS.sequential,
        tooltip: modeLabel(mode),
        selector: PLAY_MODES.map(value => ({ value, default: value === mode, html: modeLabel(value) })),
        onSelect(item: unknown) {
          const value = (item as { value: VideoPlayMode }).value;
          applyMode?.(value, { fromSetting: true });
          return modeLabel(value);
        },
      });

      const art = new Artplayer({
        container,
        url,
        theme: "#10b981",
        lang: toArtLang(locale),
        i18n: buildArtplayerI18n(isDesktop),
        autoplay: typeof document === "undefined" ? true : !document.hidden,
        loop: loopEnabled,
        playsInline: true,
        pip: !isMobile,
        setting: true,
        playbackRate: true,
        aspectRatio: true,
        flip: true,
        hotkey: true,
        mutex: true,
        backdrop: true,
        miniProgressBar: true,
        lock: true,
        gesture: true,
        fastForward: true,
        // Keep Artplayer's Web/Window Fullscreen button, and replace its built-in native fullscreen
        // button (which only initializes after `loadedmetadata` and lacks mobile fallbacks)
        // with our synchronous multi-fallback native fullscreen control below.
        fullscreenWeb: true,
        fullscreen: false,
        // Managed by our conflict-free orientation handler below
        autoOrientation: false,
        // Privacy: never persist playback history or dump screenshots to disk
        autoPlayback: false,
        screenshot: false,
        moreVideoAttr: {
          preload: "metadata",
          controlsList: "nodownload",
        } as Record<string, unknown>,
        settings: [
          modeSetting(),
          {
            name: "rvStatsSetting",
            html: tGlobal("video.stats"),
            icon: STATS_ICON_SVG,
            tooltip: statsOpenRef.current ? tGlobal("common.enabled") : tGlobal("common.disabled"),
            switch: statsOpenRef.current,
            onSwitch(item) {
              const next = !item.switch;
              toggleStatsRef.current?.(next, { fromSetting: true });
              return next;
            },
          },
        ],
        controls: [
          {
            name: "rvLoop",
            position: "right",
            index: 10,
            html: MODE_ICONS[mode],
            tooltip: modeHint(mode),
            mounted(el) {
              modeButton = el;
              el.setAttribute("role", "button");
              el.tabIndex = 0;
              el.onkeydown = event => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) applyMode?.(nextMode(mode));
              };
              updateModeButton();
            },
            click() {
              applyMode?.(nextMode(mode));
            },
          },
          {
            name: "fullscreen",
            position: "right",
            index: 70,
            html: NATIVE_FS_ON_SVG,
            tooltip: tGlobal("video.fullscreen"),
            mounted(el) {
              nativeFsBtnEl = el;
              el.setAttribute("aria-label", tGlobal("video.fullscreen"));
            },
            click() {
              nativeFsControlsRef.current?.toggle();
            },
          },
        ],
      });

      // PreviewModal owns Escape on desktop. If Artplayer exits window fullscreen
      // first, the same key reaches the preview and closes it as well.
      if (isDesktop) {
        for (const handler of [...(art.hotkey.keys.Escape ?? [])]) {
          art.hotkey.remove("Escape", handler);
        }
      }

      // Ensure native <video>.loop mirrors the initial repeat mode right away
      pausedByWindowRef.current = typeof document !== "undefined" && document.hidden;
      art.option.loop = loopEnabled;
      art.template.$video.loop = loopEnabled;
      reorderPlayerSettings(art);
      setPlayerHostEl(art.template.$player);
      setCtxMenu(null);

      const finishSwipe = bindFullscreenVideoSwipe(art, () =>
        !pausedByWindowRef.current && getNativeFullscreenElement() === art.template.$player
      );

      const pausePlaybackForWindow = () => {
        pendingAdvance.current = null;
        pausedByWindowRef.current = true;
        finishSwipe(false);
        if (art.isDestroy) return;
        try {
          art.pause();
        } catch {
          // ignore
        }
        try {
          const v = art.template.$video;
          if (v && !v.paused) {
            v.pause();
          }
        } catch {
          // ignore
        }
      };

      const resetEnd = () => {
        ended = false;
        pendingAdvance.current = null;
      };
      const onVideoPlayUserResume = () => {
        resetEnd();
        if (typeof document === "undefined" || !document.hidden) {
          pausedByWindowRef.current = false;
        }
      };
      art.template.$video.addEventListener("play", onVideoPlayUserResume);

      const onVisibilityChange = () => {
        if (document.hidden) {
          pausePlaybackForWindow();
        } else {
          // Clear suppression flag when visible again, while keeping video paused until user resumes
          pausedByWindowRef.current = false;
        }
      };
      const onWindowFocus = () => {
        if (!document.hidden) {
          pausedByWindowRef.current = false;
        }
      };
      const onPageHideOrUnload = () => {
        pausePlaybackForWindow();
      };

      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("focus", onWindowFocus);
      window.addEventListener("pagehide", onPageHideOrUnload);
      window.addEventListener("beforeunload", onPageHideOrUnload);

      let desktopPauseListenerCancelled = false;
      let unlistenDesktopPause: (() => void) | null = null;
      if (vaultApi.isDesktop()) {
        vaultApi
          .onWindowPauseMedia?.(() => {
            if (!desktopPauseListenerCancelled) {
              pausePlaybackForWindow();
            }
          })
          .then((fn) => {
            if (desktopPauseListenerCancelled) {
              fn();
            } else {
              unlistenDesktopPause = fn;
            }
          })
          .catch(() => {
            // ignore in non-Tauri environments
          });
      }

      telemetryRef.current = newTelemetry();

      const applyStatsOpen = (next: boolean, opts?: { fromSetting?: boolean }) => {
        statsOpenRef.current = next;
        setStatsOpen(next);
        if (!opts?.fromSetting) {
          try {
            art.setting.update({
              name: "rvStatsSetting",
              html: tGlobal("video.stats"),
              icon: STATS_ICON_SVG,
              tooltip: next ? tGlobal("common.enabled") : tGlobal("common.disabled"),
              switch: next,
              onSwitch(item) {
                const toggled = !item.switch;
                applyStatsOpen(toggled, { fromSetting: true });
                return toggled;
              },
            });
            reorderPlayerSettings(art);
          } catch {
            // ignore if setting panel is unavailable
          }
        }
      };
      toggleStatsRef.current = applyStatsOpen;

      const destroyHlsInstance = () => {
        if (hlsRef.current) {
          try {
            hlsRef.current.stopLoad();
            hlsRef.current.detachMedia();
            hlsRef.current.destroy();
          } catch {
            // ignore cleanup error
          }
          hlsRef.current = null;
        }
      };

      switchQualityRef.current = async (nextQualityId: string) => {
        const resolver = callbacksRef.current.resolveQualityUrl;
        if (!resolver || nextQualityId === activeQualityRef.current) return;

        finishSwipe();
        const seq = ++switchSeqRef.current;
        const video = art.template.$video;
        const resumeTime = Number.isFinite(video.currentTime) && video.currentTime > 0.25
          ? video.currentTime
          : 0;
        const shouldResume = !video.paused;

        art.loading.show = true;
        art.notice.show =
          nextQualityId === "original"
            ? tGlobal("video.switchingOriginal")
            : tGlobal("video.switchingTranscode", { quality: nextQualityId.toUpperCase() });

        let nextUrl: string;
        try {
          nextUrl = await resolver(nextQualityId);
        } catch (err) {
          if (seq === switchSeqRef.current && !art.isDestroy) {
            art.loading.show = false;
            art.notice.show =
              err instanceof Error
                ? tGlobal("video.switchQualityFailedMsg", { message: err.message })
                : tGlobal("video.switchQualityFailed");
          }
          return;
        }
        if (seq !== switchSeqRef.current || art.isDestroy) return;

        destroyHlsInstance();
        activeQualityRef.current = nextQualityId;
        callbacksRef.current.onQualityChange?.(nextQualityId);

        const isHlsUrl = /\.m3u8(\?|$)/i.test(nextUrl);
        let HlsClass: typeof Hls | null = null;
        if (isHlsUrl) {
          try {
            const mod = await import("hls.js");
            HlsClass = mod.default;
          } catch (err) {
            if (seq === switchSeqRef.current && !art.isDestroy) {
              art.loading.show = false;
              art.notice.show =
                err instanceof Error
                  ? tGlobal("video.switchQualityFailedMsg", { message: err.message })
                  : tGlobal("video.switchQualityFailed");
            }
            return;
          }
          if (seq !== switchSeqRef.current || art.isDestroy) return;
        }
        const useHlsJs = Boolean(isHlsUrl && HlsClass && HlsClass.isSupported());

        // Reset stream-specific telemetry counters on quality switch (keep cumulative session bytes)
        telemetryRef.current.mode = isHlsUrl
          ? useHlsJs
            ? "hls-js"
            : "hls-native"
          : "original";
        telemetryRef.current.connectionSpeedMbps = null;
        telemetryRef.current.realtimeBitrateMbps = null;
        telemetryRef.current.lastSegmentName = null;
        telemetryRef.current.lastSegmentMs = null;
        telemetryRef.current.lastSegmentBytes = null;
        telemetryRef.current.lastSegmentCache = null;
        telemetryRef.current.hlsVideoCodec = null;
        telemetryRef.current.hlsAudioCodec = null;
        telemetryRef.current.speedHistory = [];
        telemetryRef.current.prevFrames = 0;
        telemetryRef.current.prevFrameAtMs = 0;
        telemetryRef.current.smoothedFps = null;
        telemetryRef.current.prevBufferedEnd = 0;
        telemetryRef.current.prevBufferedAtMs = 0;

        if (useHlsJs && HlsClass) {
          const isDesktop = vaultApi.isDesktop();
          let firstFragDone = false;
          let mediaRecoverCount = 0;
          let networkRecoverCount = 0;

          const hls = new HlsClass({
            startPosition: resumeTime > 0.5 ? resumeTime : 0,
            maxBufferLength: 12,
            maxMaxBufferLength: 20,
            backBufferLength: 6,
            startFragPrefetch: true,
            enableWorker: true,
            manifestLoadingTimeOut: 15000,
            levelLoadingTimeOut: 15000,
            fragLoadingTimeOut: 40000,
            fragLoadingMaxRetry: 3,
            xhrSetup(xhr, reqUrl) {
              // Desktop LocalMediaServer (`/local/files/...`) uses per-file `?ticket=` query auth
              // on 127.0.0.1 and has no cookies; keeping withCredentials=false avoids cross-origin
              // credential CORS rejections / preflight overhead in WebView2, while LAN `/api/...`
              // (even on https://127.0.0.1:8443) keeps full Cookie + Bearer auth intact.
              const isDesktopLocalMedia =
                isDesktop || /\/local\/files\//i.test(reqUrl || nextUrl);
              xhr.withCredentials = !isDesktopLocalMedia;
              if (!isDesktopLocalMedia) {
                const authHdr = vaultApi.getLanAuthorizationHeader?.();
                if (authHdr) {
                  xhr.setRequestHeader("Authorization", authHdr);
                }
              }
            },
          });
          hlsRef.current = hls;

          const finishReady = () => {
            if (seq !== switchSeqRef.current || art.isDestroy) return;
            art.loading.show = false;
            video.loop = loopEnabled;
            art.option.loop = loopEnabled;
            video.playbackRate = playbackRateRef.current;
            const hiddenNow =
              (typeof document !== "undefined" && document.hidden) || pausedByWindowRef.current;
            if (shouldResume && video.paused && !hiddenNow) {
              void video.play().catch(() => {});
            }
          };

          hls.on(HlsClass.Events.MEDIA_ATTACHED, () => {
            if (seq !== switchSeqRef.current || art.isDestroy) return;
            hls.loadSource(nextUrl);
          });

          hls.on(HlsClass.Events.MANIFEST_PARSED, () => {
            if (seq !== switchSeqRef.current || art.isDestroy) return;
            video.loop = loopEnabled;
            art.option.loop = loopEnabled;
            video.playbackRate = playbackRateRef.current;
            const hiddenNow =
              (typeof document !== "undefined" && document.hidden) || pausedByWindowRef.current;
            if (shouldResume && !hiddenNow) {
              void video.play().catch(() => {});
            }
          });

          hls.on(HlsClass.Events.FRAG_LOADED, (_ev, data) => {
            if (seq !== switchSeqRef.current || art.isDestroy) return;
            const frag = data?.frag;
            const loadedBytes =
              frag?.stats?.loaded || data?.payload?.byteLength || 0;
            const loadStart = frag?.stats?.loading?.start ?? 0;
            const loadEnd = frag?.stats?.loading?.end ?? 0;
            const loadMs = loadEnd > loadStart ? loadEnd - loadStart : 1;
            const fragDur = Math.max(0.2, frag?.duration || 4);

            const rawRel = frag?.relurl || frag?.url || "";
            const segMatch = rawRel.match(/(seg_\d+\.ts)/i);
            const xhr = data?.networkDetails as XMLHttpRequest | undefined;
            const cacheHdr = xhr?.getResponseHeader?.("x-vault-cache")?.toUpperCase();
            const encHdr = xhr?.getResponseHeader?.("x-vault-encoder") || null;

            const tel = telemetryRef.current;
            if (loadedBytes > 0) {
              const speedMbps = (loadedBytes * 8) / (loadMs / 1000) / 1_000_000;
              const bitrateMbps = (loadedBytes * 8) / fragDur / 1_000_000;
              tel.sessionTransferredBytes += loadedBytes;
              tel.connectionSpeedMbps = speedMbps;
              tel.realtimeBitrateMbps = bitrateMbps;
              tel.speedHistory = pushRolling(tel.speedHistory, speedMbps);
            }
            tel.lastSegmentName = segMatch ? segMatch[1] : rawRel.split("?")[0] || null;
            tel.lastSegmentMs = Math.round(loadMs);
            tel.lastSegmentBytes = loadedBytes || null;
            tel.lastSegmentCache = cacheHdr === "HIT" || cacheHdr === "MISS" ? cacheHdr : null;
            if (encHdr) {
              tel.hlsEncoderHeader = encHdr;
            }
            if (statsOpenRef.current) {
              sampleStatsNowRef.current?.();
            }
          });

          hls.on(HlsClass.Events.BUFFER_CODECS, (_ev, data) => {
            if (seq !== switchSeqRef.current || art.isDestroy) return;
            if (data?.video?.codec) {
              telemetryRef.current.hlsVideoCodec = data.video.codec;
            }
            if (data?.audio?.codec) {
              telemetryRef.current.hlsAudioCodec = data.audio.codec;
            }
          });

          hls.on(HlsClass.Events.FRAG_BUFFERED, () => {
            if (seq !== switchSeqRef.current || art.isDestroy) return;
            if (!firstFragDone) {
              firstFragDone = true;
              finishReady();
              art.notice.show = tGlobal("video.switchedQuality", {
                quality: nextQualityId.toUpperCase(),
              });
            }
          });

          const onVideoCanPlay = () => {
            video.removeEventListener("canplay", onVideoCanPlay);
            finishReady();
          };
          video.addEventListener("canplay", onVideoCanPlay, { once: true });

          hls.on(HlsClass.Events.ERROR, (_ev, data) => {
            if (seq !== switchSeqRef.current || art.isDestroy) return;
            if (!data.fatal) return;

            if (data.type === HlsClass.ErrorTypes.MEDIA_ERROR && mediaRecoverCount < 2) {
              mediaRecoverCount += 1;
              hls.recoverMediaError();
              return;
            }
            const httpCode = data.response?.code ?? 0;
            const retryableNet =
              data.type === HlsClass.ErrorTypes.NETWORK_ERROR &&
              networkRecoverCount < 1 &&
              httpCode !== 400 &&
              httpCode !== 401 &&
              httpCode !== 403 &&
              httpCode !== 404;
            if (retryableNet) {
              networkRecoverCount += 1;
              hls.startLoad();
              return;
            }

            // Unrecoverable error: clear spinner and automatically fall back to original stream
            video.removeEventListener("canplay", onVideoCanPlay);
            destroyHlsInstance();
            art.loading.show = false;
            const reason =
              data.details ||
              (httpCode ? `HTTP ${httpCode}` : tGlobal("video.networkOrDecodeError"));
            art.notice.show = tGlobal("video.transcodeFallback", { reason });
            if (nextQualityId !== "original") {
              void switchQualityRef.current?.("original");
            }
          });

          hls.attachMedia(video);
        } else {
          // Direct original stream or iOS Safari native HLS (.m3u8)
          const onReady = () => {
            video.removeEventListener("loadedmetadata", onReady);
            video.removeEventListener("error", onError);
            if (seq !== switchSeqRef.current || art.isDestroy) return;
            art.loading.show = false;
            if (resumeTime > 0.5) {
              try {
                video.currentTime = resumeTime;
              } catch {
                // ignore seek failure
              }
            }
            video.loop = loopEnabled;
            art.option.loop = loopEnabled;
            video.playbackRate = playbackRateRef.current;
            const hiddenNow =
              (typeof document !== "undefined" && document.hidden) || pausedByWindowRef.current;
            if (shouldResume && !hiddenNow) {
              void video.play().catch(() => {});
            }
          };
          const onError = () => {
            video.removeEventListener("loadedmetadata", onReady);
            video.removeEventListener("error", onError);
            if (seq !== switchSeqRef.current || art.isDestroy) return;
            art.loading.show = false;
            art.notice.show = tGlobal("video.switchStreamFailed");
          };
          video.addEventListener("loadedmetadata", onReady, { once: true });
          video.addEventListener("error", onError, { once: true });
          video.src = nextUrl;
          video.load();
        }
      };

      applyMode = (next, opts) => {
        if (mode === next) return;
        pendingAdvance.current = null;
        mode = next;
        loopEnabled = mode === "repeat-one";
        art.option.loop = loopEnabled;
        art.template.$video.loop = loopEnabled;
        updateModeButton();
        if (!opts?.fromSetting) {
          art.setting.update(modeSetting());
          reorderPlayerSettings(art);
        }
        if (!opts?.silent) {
          callbacksRef.current.onPlayModeChange?.(mode);
          art.notice.show = modeLabel(mode);
        }
      };
      cycleModeRef.current = () => applyMode?.(nextMode(mode));
      syncModeRef.current = next => applyMode?.(next, { silent: true });

      artRef.current = art;
      if (playbackRate !== 1) {
        art.playbackRate = playbackRate;
      }

      const setArtRotateFlag = (flag: boolean) => {
        (art as unknown as { isRotate: boolean }).isRotate = flag;
      };

      const isNativeFsActive = () => {
        const video = art.template.$video as FullscreenVideoElement;
        return Boolean(getNativeFullscreenElement() || video.webkitDisplayingFullscreen);
      };

      const updateNativeFsButton = (active: boolean) => {
        const { $player } = art.template;
        $player.classList.toggle("art-fullscreen", active);
        if (nativeFsBtnEl) {
          const label = active ? tGlobal("video.exitFullscreen") : tGlobal("video.fullscreen");
          nativeFsBtnEl.innerHTML = active ? NATIVE_FS_OFF_SVG : NATIVE_FS_ON_SVG;
          nativeFsBtnEl.setAttribute("aria-label", label);
        }
      };

      const applyWebRotate = () => {
        const { $player } = art.template;
        const vw = window.innerWidth || document.documentElement.clientWidth;
        const vh = window.innerHeight || document.documentElement.clientHeight;
        if (vw >= vh) return;
        $player.style.width = `${vh}px`;
        $player.style.height = `${vw}px`;
        $player.style.transformOrigin = "0 0";
        $player.style.transform = `rotate(90deg) translate(0, -${vw}px)`;
        $player.classList.add(WEB_ROTATE_CLASS);
        setArtRotateFlag(true);
        art.emit("resize");
      };

      const clearWebRotate = () => {
        const { $player } = art.template;
        $player.style.transformOrigin = "";
        $player.style.transform = "";
        $player.classList.remove(WEB_ROTATE_CLASS);
        if (art.fullscreenWeb) {
          $player.style.width = "100%";
          $player.style.height = "100%";
        } else {
          $player.style.width = "";
          $player.style.height = "";
        }
        setArtRotateFlag(false);
        art.emit("resize");
      };

      const shouldAutoRotateLandscapeVideo = (assumeLandscapeIfUnknown = false) => {
        const { $video } = art.template;
        const vw = window.innerWidth || document.documentElement.clientWidth;
        const vh = window.innerHeight || document.documentElement.clientHeight;
        const isLandscapeVideo =
          $video.videoWidth > 0 && $video.videoHeight > 0
            ? $video.videoWidth > $video.videoHeight
            : assumeLandscapeIfUnknown;
        return isMobile && vw < vh && isLandscapeVideo;
      };

      const exitNativeFullscreen = async () => {
        const doc = document as FullscreenDocument;
        const video = art.template.$video as FullscreenVideoElement;
        try {
          if (getNativeFullscreenElement()) {
            if (doc.exitFullscreen) {
              await doc.exitFullscreen();
            } else if (doc.webkitExitFullscreen) {
              await doc.webkitExitFullscreen();
            } else if (doc.webkitCancelFullScreen) {
              await doc.webkitCancelFullScreen();
            }
          } else if (video.webkitDisplayingFullscreen && video.webkitExitFullscreen) {
            video.webkitExitFullscreen();
          }
        } catch {
          // ignore exit errors
        }
      };

      const enterNativeFullscreen = async () => {
        const player = art.template.$player as FullscreenElement;
        const video = art.template.$video as FullscreenVideoElement;
        const fsOpts: FullscreenOptions = { navigationUI: "hide" };

        // Synchronously clear Web Fullscreen & CSS 90deg rotation BEFORE requesting OS fullscreen
        // so `$player` enters the browser Top Layer cleanly without stale fixed/transform styles!
        if (art.isRotate) {
          clearWebRotate();
        }
        if (art.fullscreenWeb) {
          art.fullscreenWeb = false;
        }

        // 1. Standard Fullscreen API on Artplayer container (keeps custom controls & gestures)
        try {
          if (typeof player.requestFullscreen === "function") {
            await player.requestFullscreen(fsOpts);
            return;
          }
          if (typeof player.webkitRequestFullscreen === "function") {
            await player.webkitRequestFullscreen(fsOpts);
            return;
          }
          if (typeof player.webkitRequestFullScreen === "function") {
            await player.webkitRequestFullScreen();
            return;
          }
        } catch {
          // Fall through to <video>-level native fullscreen fallback
        }

        // 2. Fallback to <video> native fullscreen (iOS Safari & some mobile browsers/WebViews)
        try {
          if (typeof video.requestFullscreen === "function") {
            await video.requestFullscreen(fsOpts);
            return;
          }
          if (typeof video.webkitRequestFullscreen === "function") {
            await video.webkitRequestFullscreen(fsOpts);
            return;
          }
          if (typeof video.webkitEnterFullscreen === "function") {
            video.webkitEnterFullscreen();
            return;
          }
          if (typeof video.webkitEnterFullScreen === "function") {
            video.webkitEnterFullScreen();
            return;
          }
        } catch {
          // Fall through to explicit notice
        }

        art.notice.show = isDesktop
          ? tGlobal("video.fullscreenRestrictedDesktop")
          : tGlobal("video.fullscreenRestrictedWeb");
      };

      nativeFsControlsRef.current = {
        toggle() {
          if (isNativeFsActive()) {
            void exitNativeFullscreen();
          } else {
            void enterNativeFullscreen();
          }
        },
        exit() {
          void exitNativeFullscreen();
        },
        isActive: isNativeFsActive,
      };

      const handleNativeFullscreenChange = async () => {
        const active = isNativeFsActive();
        if (!active) finishSwipe();
        updateNativeFsButton(active);
        if (active) {
          if (art.isRotate) {
            clearWebRotate();
          }
          if (art.fullscreenWeb) {
            art.fullscreenWeb = false;
          }
          // Smart landscape lock: only when entering native fullscreen from portrait with a landscape video.
          // Never force-lock if the phone is already physically held in landscape!
          if (shouldAutoRotateLandscapeVideo(true)) {
            const orient = window.screen?.orientation as
              | (ScreenOrientation & { lock?: (o: string) => Promise<void>; unlock?: () => void })
              | undefined;
            if (orient?.lock) {
              try {
                await orient.lock("landscape");
                lockedNativeOrientation = true;
              } catch {
                lockedNativeOrientation = false;
              }
            }
          }
        } else if (lockedNativeOrientation) {
          try {
            window.screen?.orientation?.unlock?.();
          } catch {
            // ignore unlock failure
          }
          lockedNativeOrientation = false;
        }
        art.emit("resize");
      };

      const syncOrientationWithViewport = () => {
        if (art.fullscreenWeb && !isNativeFsActive() && shouldAutoRotateLandscapeVideo()) {
          // Recompute the rotated size when the mobile browser bars resize.
          applyWebRotate();
        } else if (art.isRotate) {
          clearWebRotate();
        }
      };

      art.on("fullscreenWeb", (active) => {
        if (active && isNativeFsActive()) {
          void exitNativeFullscreen();
        }
        callbacksRef.current.onWebFullscreenChange?.(active);
        syncOrientationWithViewport();
      });

      let lastReportedDims = "";
      let currentSource = url;
      changeSource.current = (source) => {
        if (source === currentSource || art.isDestroy) return;
        finishSwipe(false);
        currentSource = source;
        activeFileId = callbacksRef.current.fileId;
        resetEnd();
        // Invalidate pending quality probes before replacing the previous stream.
        ++switchSeqRef.current;
        destroyHlsInstance();
        activeQualityRef.current = "original";
        lastReportedDims = "";
        telemetryRef.current = newTelemetry();
        setLiveStats(null);
        setCtxMenu(null);
        art.setting.show = false;
        art.notice.show = "";
        const video = art.template.$video;
        video.defaultPlaybackRate = playbackRateRef.current;
        art.url = source;
        video.loop = loopEnabled;
        video.playbackRate = playbackRateRef.current;
        if (!document.hidden) void video.play()?.catch(() => {});
      };
      const reportVideoDimensions = () => {
        const { $video } = art.template;
        const w = $video.videoWidth;
        const h = $video.videoHeight;
        if (w > 0 && h > 0) {
          const key = `${w}x${h}`;
          if (key !== lastReportedDims) {
            lastReportedDims = key;
            syncOrientationWithViewport();
            callbacksRef.current.onVideoDimensions?.({ width: w, height: h });
            window.requestAnimationFrame(() => {
              if (!art.isDestroy) art.emit("resize");
            });
          }
        }
      };

      art.on("video:loadedmetadata", () => {
        reportVideoDimensions();
        if (!lastReportedDims) callbacksRef.current.onVideoDimensions?.(null);
      });

      art.on("video:seeking", resetEnd);
      art.on("video:ended", () => {
        if (ended || mode !== "sequential" || activeFileId !== callbacksRef.current.fileId ||
          art.isDestroy || document.hidden || pausedByWindowRef.current) return;
        ended = true;
        // Keep the same player and fullscreen host. Use the same filtered and
        // sorted neighbour as the Next button, including a late page fetch.
        const advance = () => {
          pendingAdvance.current = null;
          if (mode === "sequential" && activeFileId === callbacksRef.current.fileId &&
            !art.isDestroy && !document.hidden && !pausedByWindowRef.current) {
            callbacksRef.current.onNext?.();
          }
        };
        if (callbacksRef.current.onNext) advance();
        else if (callbacksRef.current.nextPagePending) pendingAdvance.current = advance;
      });

      art.on("video:ratechange", () => {
        const r = art.playbackRate;
        if (Number.isFinite(r) && r > 0) {
          callbacksRef.current.onPlaybackRateChange?.(r);
        }
      });

      const onFsChange = () => {
        void handleNativeFullscreenChange();
      };
      const videoEl = art.template.$video;
      document.addEventListener("fullscreenchange", onFsChange);
      document.addEventListener("webkitfullscreenchange", onFsChange);
      videoEl.addEventListener("webkitbeginfullscreen", onFsChange);
      videoEl.addEventListener("webkitendfullscreen", onFsChange);
      videoEl.addEventListener("resize", reportVideoDimensions);

      const playerEl = art.template.$player;
      const previewStage = container.closest(".rv-preview-stage");
      const desktopControls = isDesktop || !isMobile;
      // A hidden button may be over an empty margin. Wake it there without
      // treating the first tap as an episode change.
      if (previewStage) {
        art.proxy(previewStage, desktopControls ? "mousemove" : "click", (event) => {
          if (event.target === previewStage && playerEl.hasAttribute("data-controls-anchored")) {
            art.controls.show = true;
          }
        });
      }

      art.on("resize", () => {
        const ratio = videoEl.videoWidth / videoEl.videoHeight;
        const width = playerEl.clientWidth;
        const fullscreen = art.fullscreenWeb || getNativeFullscreenElement() === playerEl;
        const stageWidth = fullscreen ? width : previewStage?.clientWidth ?? width;
        const pictureWidth = Math.min(width, playerEl.clientHeight * ratio);
        const anchorToStage = desktopControls || window.innerWidth > window.innerHeight;
        playerEl.toggleAttribute("data-controls-anchored", anchorToStage);
        if (anchorToStage) {
          // All fitted videos share the stage center. Only the button backdrop
          // and overflow depend on where the picture ends.
          const offset = stageWidth / 2 - Math.max(36, stageWidth * 0.09);
          playerEl.style.setProperty("--rv-episode-x", `calc(50% - ${offset}px)`);
          playerEl.toggleAttribute("data-controls-outside", offset + 22 > pictureWidth / 2);
          return;
        }

        // On a portrait phone, keep the controls close to the picture.
        const gutter = (stageWidth - pictureWidth) / 2;
        const outside = ratio > 0 && ratio < 1 && gutter >= 64;
        playerEl.toggleAttribute("data-controls-outside", outside);
        if (outside) {
          const x = (width - pictureWidth) / 2 - Math.max(32, gutter / 3);
          playerEl.style.setProperty("--rv-episode-x", `${x}px`);
        } else {
          playerEl.style.removeProperty("--rv-episode-x");
        }
      });

      let resizeObserver: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => {
          if (!art.isDestroy) art.emit("resize");
        });
        resizeObserver.observe(container);
        if (previewStage) resizeObserver.observe(previewStage);
      }

      const settingEl = art.template.$setting;
      let lastTouchInteractionAt = 0;

      const onPlayerTouchStart = () => {
        lastTouchInteractionAt = Date.now();
      };
      const onPlayerPointerDown = (e: PointerEvent) => {
        if (e.pointerType === "touch" || e.pointerType === "pen") {
          lastTouchInteractionAt = Date.now();
        }
      };

      // Desktop mouse right-click opens our custom stats/playback mode menu.
      // Mobile / touch long-press NEVER opens this menu (and still blocks browser's native
      // callout menu) so mobile long-press is dedicated cleanly to Artplayer fastForward!
      const onPlayerContextMenu = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const ptrType = (e as MouseEvent & { pointerType?: string }).pointerType;
        const isTouchContext =
          isMobile ||
          ptrType === "touch" ||
          ptrType === "pen" ||
          Date.now() - lastTouchInteractionAt < 2000;
        if (isTouchContext) {
          setCtxMenu(null);
          return;
        }
        const rect = playerEl.getBoundingClientRect();
        const menuW = 196;
        const menuH = 92;
        const rawX = e.clientX - rect.left;
        const rawY = e.clientY - rect.top;
        const x = Math.max(8, Math.min(rawX, Math.max(8, rect.width - menuW - 8)));
        const y = Math.max(8, Math.min(rawY, Math.max(8, rect.height - menuH - 8)));
        setCtxMenu({ x, y });
      };
      const onDismissCtxMenu = () => setCtxMenu(null);

      // Mobile Web Fullscreen reliable touch-scrolling for `.art-settings`:
      // In Web Fullscreen, CSS `rotate(90deg)` (`art-auto-orientation`) maps the menu's local
      // vertical scroll axis onto the physical screen X axis (breaking native mobile compositor
      // touch-scrolling), and `position: fixed` + `backdrop-filter` can also stall native scroll
      // in mobile WebViews. Handling 1:1 `scrollTop` directly inside `$setting` fixes both cases
      // while preserving crisp taps and stopping touches from leaking to video gestures.
      let settingTouchActive = false;
      let settingTouchStartX = 0;
      let settingTouchStartY = 0;
      let settingTouchLastX = 0;
      let settingTouchLastY = 0;
      let settingTouchDragged = false;
      let suppressSettingClickUntil = 0;

      const onSettingTouchStart = (e: TouchEvent) => {
        e.stopPropagation();
        if (e.touches.length !== 1) {
          settingTouchActive = false;
          return;
        }
        const t = e.touches[0];
        settingTouchActive = true;
        settingTouchDragged = false;
        settingTouchStartX = t.clientX;
        settingTouchStartY = t.clientY;
        settingTouchLastX = t.clientX;
        settingTouchLastY = t.clientY;
      };

      const onSettingTouchMove = (e: TouchEvent) => {
        e.stopPropagation();
        if (!settingTouchActive || e.touches.length !== 1) return;
        const t = e.touches[0];
        const canScroll = settingEl.scrollHeight > settingEl.clientHeight + 1;
        if (art.isRotate) {
          // Under `transform: rotate(90deg) translate(0, -vw)` (origin 0 0),
          // local_y = vw - screen_x, so dragging toward top of menu (+screen_x) increases scrollTop.
          const totalMoved = Math.abs(t.clientX - settingTouchStartX);
          if (canScroll && (settingTouchDragged || totalMoved > 4)) {
            settingTouchDragged = true;
            e.preventDefault();
            settingEl.scrollTop += t.clientX - settingTouchLastX;
          }
        } else if (art.fullscreenWeb) {
          const totalY = Math.abs(t.clientY - settingTouchStartY);
          const totalX = Math.abs(t.clientX - settingTouchStartX);
          if (canScroll && (settingTouchDragged || (totalY > 4 && totalY >= totalX))) {
            settingTouchDragged = true;
            e.preventDefault();
            settingEl.scrollTop -= t.clientY - settingTouchLastY;
          }
        }
        settingTouchLastX = t.clientX;
        settingTouchLastY = t.clientY;
      };

      const onSettingTouchEnd = (e: TouchEvent) => {
        e.stopPropagation();
        if (settingTouchDragged) {
          suppressSettingClickUntil = Date.now() + 250;
        }
        settingTouchActive = false;
        settingTouchDragged = false;
      };

      const onSettingClickCapture = (e: MouseEvent) => {
        if (Date.now() < suppressSettingClickUntil) {
          e.preventDefault();
          e.stopPropagation();
        }
      };

      playerEl.addEventListener("touchstart", onPlayerTouchStart, { passive: true });
      playerEl.addEventListener("pointerdown", onPlayerPointerDown, { passive: true });
      playerEl.addEventListener("contextmenu", onPlayerContextMenu);
      document.addEventListener("mousedown", onDismissCtxMenu);
      settingEl.addEventListener("touchstart", onSettingTouchStart, { passive: true });
      settingEl.addEventListener("touchmove", onSettingTouchMove, { passive: false });
      settingEl.addEventListener("touchend", onSettingTouchEnd, { passive: true });
      settingEl.addEventListener("touchcancel", onSettingTouchEnd, { passive: true });
      settingEl.addEventListener("click", onSettingClickCapture, true);

      window.addEventListener("resize", syncOrientationWithViewport);
      const orientationApi = window.screen?.orientation;
      orientationApi?.addEventListener?.("change", syncOrientationWithViewport);

      return () => {
        finishSwipe(false);
        playerEl.removeEventListener("touchstart", onPlayerTouchStart);
        playerEl.removeEventListener("pointerdown", onPlayerPointerDown);
        playerEl.removeEventListener("contextmenu", onPlayerContextMenu);
        document.removeEventListener("mousedown", onDismissCtxMenu);
        settingEl.removeEventListener("touchstart", onSettingTouchStart);
        settingEl.removeEventListener("touchmove", onSettingTouchMove);
        settingEl.removeEventListener("touchend", onSettingTouchEnd);
        settingEl.removeEventListener("touchcancel", onSettingTouchEnd);
        settingEl.removeEventListener("click", onSettingClickCapture, true);
        document.removeEventListener("fullscreenchange", onFsChange);
        document.removeEventListener("webkitfullscreenchange", onFsChange);
        videoEl.removeEventListener("webkitbeginfullscreen", onFsChange);
        videoEl.removeEventListener("webkitendfullscreen", onFsChange);
        videoEl.removeEventListener("resize", reportVideoDimensions);
        resizeObserver?.disconnect();
        window.removeEventListener("resize", syncOrientationWithViewport);
        orientationApi?.removeEventListener?.("change", syncOrientationWithViewport);
        syncModeRef.current = null;
        cycleModeRef.current = null;
        changeSource.current = null;
        ++switchSeqRef.current;
        switchQualityRef.current = null;
        toggleStatsRef.current = null;
        nativeFsControlsRef.current = null;
        nativeFsBtnEl = null;
        pendingAdvance.current = null;
        modeButton = null;
        applyMode = null;
        setPlayerHostEl(null);
        setCtxMenu(null);
        destroyHlsInstance();
        // Explicitly release WebView2 / Chromium media pipeline & GPU decoder surfaces on unmount
        try {
          videoEl.pause();
          videoEl.removeAttribute("src");
          videoEl.load();
        } catch {
          // ignore media teardown errors in test environments
        }
        if (lockedNativeOrientation) {
          try {
            window.screen?.orientation?.unlock?.();
          } catch {
            // ignore
          }
          lockedNativeOrientation = false;
        }
        if (art.fullscreenWeb) {
          callbacksRef.current.onWebFullscreenChange?.(false);
        }
        desktopPauseListenerCancelled = true;
        unlistenDesktopPause?.();
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("focus", onWindowFocus);
        window.removeEventListener("pagehide", onPageHideOrUnload);
        window.removeEventListener("beforeunload", onPageHideOrUnload);
        art.template.$video.removeEventListener("play", onVideoPlayUserResume);
        artRef.current = null;
        try {
          art.destroy(true);
        } catch {
          // ignore cleanup errors on unmount
        }
      };
    }, [locale, isDesktop]);

    useEffect(() => {
      changeSource.current?.(url);
    }, [url]);

    useEffect(() => {
      const art = artRef.current;
      if (art && Math.abs(art.playbackRate - playbackRate) > 0.001) {
        art.playbackRate = playbackRate;
      }
    }, [playbackRate]);

    useEffect(() => {
      syncModeRef.current?.(playMode);
    }, [playMode]);

    useEffect(() => {
      if (onNext) pendingAdvance.current?.();
      else if (!nextPagePending) pendingAdvance.current = null;
    }, [onNext, nextPagePending]);

    useEffect(() => {
      const art = artRef.current;
      if (!art || art.isDestroy) return;
      if (!qualities?.length) {
        if (art.setting.find("rvQualitySetting")) art.setting.remove("rvQualitySetting");
        return;
      }

      const activeOpt =
        qualities.find((q) => q.id === selectedQuality) ?? qualities[0];

      try {
        art.setting.update({
          name: "rvQualitySetting",
          html: tGlobal("video.quality"),
          icon: QUALITY_ICON_SVG,
          tooltip: formatQualityShortLabel(activeOpt),
          selector: qualities.map((q) => ({
            default: q.id === activeOpt.id,
            html: formatQualityRowHtml(q),
            value: q.id,
            shortLabel: formatQualityShortLabel(q),
          })),
          onSelect(item) {
            const nextId = String((item as { value?: string }).value ?? "original");
            void switchQualityRef.current?.(nextId);
            return String((item as { shortLabel?: string }).shortLabel ?? item.html);
          },
        });
        reorderPlayerSettings(art);
      } catch {
        // ignore if Artplayer setting panel isn't initialized
      }
    }, [qualities, selectedQuality, url, locale]);

    useEffect(() => {
      if (!ctxMenu) return;
      const onEsc = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setCtxMenu(null);
        }
      };
      window.addEventListener("keydown", onEsc, true);
      return () => window.removeEventListener("keydown", onEsc, true);
    }, [ctxMenu]);

    useEffect(() => {
      if (!statsOpen) {
        sampleStatsNowRef.current = null;
        return;
      }

      const sample = () => {
        const art = artRef.current;
        if (!art || art.isDestroy) return;
        const video = art.template.$video;
        const tel = telemetryRef.current;
        const meta = mediaMetaRef.current;
        const now = performance.now();

        // Playback quality (total / dropped frames + smoothed live FPS)
        const pbq =
          typeof video.getVideoPlaybackQuality === "function"
            ? video.getVideoPlaybackQuality()
            : null;
        const totalFrames = pbq?.totalVideoFrames ?? 0;
        const droppedFrames = pbq?.droppedVideoFrames ?? 0;

        if (totalFrames > 0) {
          if (tel.prevFrameAtMs > 0 && now > tel.prevFrameAtMs && totalFrames >= tel.prevFrames) {
            const dt = (now - tel.prevFrameAtMs) / 1000;
            const df = totalFrames - tel.prevFrames;
            if (dt >= 0.25) {
              const instFps = df / dt;
              if (!video.paused && instFps > 0.5 && instFps <= 240) {
                tel.smoothedFps =
                  tel.smoothedFps === null
                    ? instFps
                    : tel.smoothedFps * 0.65 + instFps * 0.35;
              }
              tel.prevFrames = totalFrames;
              tel.prevFrameAtMs = now;
            }
          } else {
            tel.prevFrames = totalFrames;
            tel.prevFrameAtMs = now;
          }
        }

        // Buffer health ahead of currentTime + total buffered duration
        const curTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
        let bufferedAhead = 0;
        let bufferedTotal = 0;
        let activeRangeEnd = curTime;
        try {
          const br = video.buffered;
          for (let i = 0; i < br.length; i += 1) {
            const s = br.start(i);
            const e = br.end(i);
            bufferedTotal += Math.max(0, e - s);
            if (curTime >= s - 0.15 && curTime <= e + 0.15) {
              bufferedAhead = Math.max(0, e - curTime);
              activeRangeEnd = e;
            }
          }
        } catch {
          // ignore buffered range read errors
        }
        tel.bufferHistory = pushRolling(tel.bufferHistory, bufferedAhead);

        const duration =
          Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : meta.qualityMeta?.duration_secs ?? 0;
        const sourceBitrateMbps =
          meta.qualityMeta?.source_bitrate_kbps && meta.qualityMeta.source_bitrate_kbps > 0
            ? meta.qualityMeta.source_bitrate_kbps / 1000
            : meta.fileSize && duration > 0.5
              ? (meta.fileSize * 8) / duration / 1_000_000
              : null;

        // Estimate connection speed & transferred bytes for original direct HTTP Range stream
        if (tel.mode === "original") {
          try {
            const entries = performance.getEntriesByType?.("resource") as
              | PerformanceResourceTiming[]
              | undefined;
            if (entries && entries.length > tel.seenPerfEntries) {
              for (let i = tel.seenPerfEntries; i < entries.length; i += 1) {
                const entry = entries[i];
                if (
                  entry.name.includes("/stream") &&
                  (entry.transferSize > 0 || entry.encodedBodySize > 0)
                ) {
                  const bytes = entry.transferSize || entry.encodedBodySize;
                  tel.sessionTransferredBytes += bytes;
                  if (entry.duration > 1) {
                    const spd = (bytes * 8) / (entry.duration / 1000) / 1_000_000;
                    tel.connectionSpeedMbps = spd;
                    tel.speedHistory = pushRolling(tel.speedHistory, spd);
                  }
                }
              }
              tel.seenPerfEntries = entries.length;
            }
          } catch {
            // ignore Performance API limitations
          }

          if (sourceBitrateMbps && tel.prevBufferedAtMs > 0 && activeRangeEnd > tel.prevBufferedEnd + 0.05) {
            const dt = (now - tel.prevBufferedAtMs) / 1000;
            if (dt >= 0.25) {
              const deltaMediaSecs = activeRangeEnd - tel.prevBufferedEnd;
              const estBytes = (deltaMediaSecs * sourceBitrateMbps * 1_000_000) / 8;
              const estSpeedMbps = (deltaMediaSecs * sourceBitrateMbps) / dt;
              if (tel.sessionTransferredBytes === 0 || estBytes > 0) {
                tel.sessionTransferredBytes = Math.max(
                  tel.sessionTransferredBytes,
                  Math.round((bufferedTotal * sourceBitrateMbps * 1_000_000) / 8)
                );
              }
              if (tel.connectionSpeedMbps === null || estSpeedMbps > 0.1) {
                tel.connectionSpeedMbps = estSpeedMbps;
                tel.speedHistory = pushRolling(tel.speedHistory, estSpeedMbps);
              }
              tel.prevBufferedEnd = activeRangeEnd;
              tel.prevBufferedAtMs = now;
            }
          } else if (tel.prevBufferedAtMs === 0) {
            tel.prevBufferedEnd = activeRangeEnd;
            tel.prevBufferedAtMs = now;
            if (sourceBitrateMbps && tel.speedHistory.length === 0) {
              tel.speedHistory = pushRolling(tel.speedHistory, sourceBitrateMbps);
            }
          }
        }

        const qId = activeQualityRef.current;
        const activeOpt = meta.qualities?.find((q) => q.id === qId);
        const qualityLabel = activeOpt
          ? formatQualityShortLabel(activeOpt)
          : qId === "original"
            ? tGlobal("video.originalQuality")
            : qId.toUpperCase();

        const protocol =
          tel.mode === "hls-js"
            ? "HLS / MSE (hls.js)"
            : tel.mode === "hls-native"
              ? "HLS (Native)"
              : tGlobal("video.httpRangeOriginal");

        const isTranscoding = tel.mode !== "original";
        const videoCodec = isTranscoding
          ? tel.hlsVideoCodec || "H264 (avc1)"
          : meta.qualityMeta?.source_video_codec ?? null;
        const audioCodec = isTranscoding
          ? tel.hlsAudioCodec || (meta.qualityMeta?.source_audio_codec ? "AAC (mp4a)" : null)
          : meta.qualityMeta?.source_audio_codec ?? null;

        setLiveStats({
          fileName: meta.fileName,
          fileSize: meta.fileSize,
          mode: tel.mode,
          qualityId: qId,
          qualityLabel,
          viewportWidth: Math.round(video.clientWidth || art.template.$player.clientWidth || 0),
          viewportHeight: Math.round(video.clientHeight || art.template.$player.clientHeight || 0),
          dpr: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
          videoWidth: video.videoWidth || 0,
          videoHeight: video.videoHeight || 0,
          originalWidth: meta.qualityMeta?.width || video.videoWidth || 0,
          originalHeight: meta.qualityMeta?.height || video.videoHeight || 0,
          liveFps: tel.smoothedFps,
          sourceFps: meta.qualityMeta?.source_fps ?? null,
          totalFrames,
          droppedFrames,
          encoder: tel.hlsEncoderHeader || meta.qualityMeta?.encoder || null,
          videoCodec,
          audioCodec,
          protocol,
          connectionSpeedMbps: tel.connectionSpeedMbps,
          realtimeBitrateMbps: isTranscoding
            ? tel.realtimeBitrateMbps ??
              (activeOpt?.bitrate_kbps ? activeOpt.bitrate_kbps / 1000 : null)
            : sourceBitrateMbps,
          sourceBitrateMbps,
          sessionTransferredBytes: tel.sessionTransferredBytes,
          lastSegmentName: tel.lastSegmentName,
          lastSegmentMs: tel.lastSegmentMs,
          lastSegmentBytes: tel.lastSegmentBytes,
          lastSegmentCache: tel.lastSegmentCache,
          bufferedAheadSecs: bufferedAhead,
          bufferedTotalSecs: bufferedTotal,
          currentTime: curTime,
          duration,
          volumePercent: Math.round((video.volume ?? 1) * 100),
          muted: Boolean(video.muted),
          playbackRate: video.playbackRate || playbackRateRef.current,
          readyState: video.readyState,
          paused: Boolean(video.paused),
          speedHistory: tel.speedHistory,
          bufferHistory: tel.bufferHistory,
        });
      };

      sampleStatsNowRef.current = sample;
      sample();
      const timer = window.setInterval(sample, 500);
      return () => {
        window.clearInterval(timer);
        sampleStatsNowRef.current = null;
      };
    }, [statsOpen, url, selectedQuality, qualityMeta]);

    return (
      <>
        <div
          ref={mountRef}
          data-art-player-host=""
          className={`rv-art-player w-full h-full ${className}`}
        />
        {playerHostEl && (onPrevious || onNext) && createPortal(
          <div
            className="rv-episode-controls"
            onPointerDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <button type="button" aria-label={t("video.previousEpisode")}
              title={t("video.previousEpisode")} disabled={!onPrevious}
              onClick={(e) => { e.stopPropagation(); onPrevious?.(); }}>
              <SkipBack size={21} fill="currentColor" />
            </button>
            <button type="button" aria-label={t("video.nextEpisode")}
              title={t("video.nextEpisode")} disabled={!onNext}
              onClick={(e) => { e.stopPropagation(); onNext?.(); }}>
              <SkipForward size={21} fill="currentColor" />
            </button>
          </div>,
          playerHostEl
        )}
        {playerHostEl &&
          statsOpen &&
          liveStats &&
          createPortal(
            <VideoStatsOverlay
              stats={liveStats}
              onClose={() => toggleStatsRef.current?.(false)}
            />,
            playerHostEl
          )}
        {playerHostEl &&
          ctxMenu &&
          createPortal(
            <div
              data-testid="video-context-menu"
              role="menu"
              style={{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              className="rv-video-ctx-menu absolute z-[75] w-48 rounded-lg bg-zinc-950/92 backdrop-blur-md border border-white/15 shadow-2xl py-1 text-xs text-zinc-100 select-none"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  toggleStatsRef.current?.(!statsOpenRef.current);
                  setCtxMenu(null);
                }}
                className="w-full px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 transition cursor-pointer text-left"
              >
                <span className="flex items-center gap-2">
                  <Activity className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{t("video.stats")}</span>
                </span>
                {statsOpen && <Check className="w-3.5 h-3.5 text-emerald-400" />}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  cycleModeRef.current?.();
                  setCtxMenu(null);
                }}
                className="w-full px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 transition cursor-pointer text-left"
              >
                <span className="flex items-center gap-2">
                  {playMode === "stop" ? <ListEnd className="size-3.5" /> : playMode === "repeat-one"
                    ? <Repeat1 className="size-3.5 text-emerald-400" /> : <ListVideo className="size-3.5 text-emerald-400" />}
                  <span>{modeLabel(playMode)}</span>
                </span>
                <span className="opacity-70">→ {modeLabel(nextMode(playMode))}</span>
              </button>
            </div>,
            playerHostEl
          )}
      </>
    );
  }
);

ArtVideoPlayer.displayName = "ArtVideoPlayer";
