import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Liricle from "liricle";
import {
  Disc3,
  ListMusic,
  Loader2,
  Music,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X,
  AlignLeft,
  Columns2,
} from "lucide-react";
import type { AudioDesktopView, AudioPlayMode, AudioPlaybackMeta, FileEntry } from "../types";
import { vaultApi } from "../api";
import { readCoverDimensions, type CoverDimensions } from "../coverArtwork";
import { formatBytes } from "../utils";
import { useI18n, type TranslationKey } from "../i18n";

export interface LyricCue {
  id: number;
  time: number;
  text: string;
  translations: string[];
  words?: { time: number; text: string }[] | null;
  rawLineIndices: number[];
  /** Optional explicit end timestamp parsed from a blank LRC timestamp line `[mm:ss.xx]` */
  explicitEndTime?: number;
}

export interface LeadInWindow {
  /** Index of the upcoming LyricCue that this countdown precedes (0 = intro, >0 = interlude) */
  beforeCueIdx: number;
  /** Audio timestamp (seconds) when the 3-dot indicator appears */
  startTime: number;
  /** Audio timestamp (seconds) when the upcoming lyric cue starts singing */
  endTime: number;
  kind: "intro" | "interlude";
}

export interface ActiveLeadInState {
  window: LeadInWindow;
  remainingAudioSecs: number;
  remainingWallSecs: number;
  /** "waiting" (> 3.6s away: gentle breathing) | "countdown" (<= 3.6s: crisp 3-beat lead-in) */
  phase: "waiting" | "countdown";
  /** Per-dot fill progress [0..1] for the 3 dots */
  dots: [number, number, number];
  /** Smooth fade-out in the final 0.3s before lyric onset */
  exitOpacity: number;
}

export const MIN_INTRO_LEAD_IN_SECS = 4.0;
export const MIN_EXPLICIT_INTERLUDE_SECS = 4.0;
export const MIN_INTERLUDE_GAP_SECS = 10.0;
export const LEAD_IN_COUNTDOWN_WALL_SECS = 3.6;

const CREDIT_LINE_RE =
  /^(作词|作曲|编曲|词|曲|演唱|歌手|制作人|监制|混音|母带|录音|吉他|贝斯|鼓|弦乐|和声|统筹|出品|发行|原唱|翻唱|曲目|专辑|lyricist|composer|arranger|producer|mixing|mastering|vocal)\s*[:：]/i;

function isLikelyCreditLine(text: string, cueIndex: number): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (CREDIT_LINE_RE.test(trimmed)) return true;
  // Common NetEase/QQ title header at index 0..1 like "晴天 - 周杰伦"
  if (cueIndex <= 1 && trimmed.includes(" - ") && trimmed.length <= 48) {
    return true;
  }
  return false;
}

function estimateCueSingDuration(cue: LyricCue): number {
  if (cue.words && cue.words.length > 0) {
    const lastWordTime = cue.words[cue.words.length - 1].time;
    if (lastWordTime > cue.time) {
      return Math.min(8.0, Math.max(2.5, lastWordTime - cue.time + 1.1));
    }
  }
  const cjkCount = (cue.text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) ?? []).length;
  const nonCjkWords = cue.text
    .replace(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const est = cjkCount * 0.38 + nonCjkWords * 0.45 + 0.8;
  return Math.min(6.5, Math.max(3.0, est));
}

/**
 * Computes all intro & interlude lead-in windows from parsed LyricCues:
 * - Songs starting right away (`cues[0].time < 4.0s`) get NO intro countdown (zero flash/jitter).
 * - NetEase/QQ credit header lines (`作词/作曲`) naturally yield an interlude window before the first sung verse.
 * - Explicit blank timestamp lines (`[mm:ss.xx]`) yield exact interlude boundaries; otherwise gaps >= 10s
 *   estimate singing duration so dots never appear while the singer is still singing the previous line.
 */
export function computeLeadInWindows(cues: LyricCue[]): LeadInWindow[] {
  if (cues.length === 0) return [];
  const windows: LeadInWindow[] = [];

  if (cues[0].time >= MIN_INTRO_LEAD_IN_SECS) {
    windows.push({
      beforeCueIdx: 0,
      startTime: 0,
      endTime: cues[0].time,
      kind: "intro",
    });
  }

  for (let i = 0; i < cues.length - 1; i++) {
    const prev = cues[i];
    const next = cues[i + 1];
    const gap = next.time - prev.time;
    if (gap <= 0) continue;

    if (
      prev.explicitEndTime !== undefined &&
      prev.explicitEndTime > prev.time &&
      next.time - prev.explicitEndTime >= MIN_EXPLICIT_INTERLUDE_SECS
    ) {
      windows.push({
        beforeCueIdx: i + 1,
        startTime: prev.explicitEndTime,
        endTime: next.time,
        kind: "interlude",
      });
      continue;
    }

    if (isLikelyCreditLine(prev.text, i) && gap >= MIN_EXPLICIT_INTERLUDE_SECS + 1.0) {
      const startTime = Math.min(prev.time + 1.5, next.time - MIN_EXPLICIT_INTERLUDE_SECS);
      if (next.time - startTime >= MIN_EXPLICIT_INTERLUDE_SECS) {
        windows.push({
          beforeCueIdx: i + 1,
          startTime,
          endTime: next.time,
          kind: "interlude",
        });
      }
      continue;
    }

    if (gap >= MIN_INTERLUDE_GAP_SECS) {
      const estSing = estimateCueSingDuration(prev);
      const startTime = Math.max(
        prev.time + 3.0,
        Math.min(prev.time + estSing, next.time - 4.2)
      );
      if (next.time - startTime >= MIN_EXPLICIT_INTERLUDE_SECS) {
        windows.push({
          beforeCueIdx: i + 1,
          startTime,
          endTime: next.time,
          kind: "interlude",
        });
      }
    }
  }

  return windows;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Evaluates the two-phase 3-dot countdown visual state at `effectiveTime` (already offset-adjusted):
 * - Waiting phase (`remainingWallSecs > 3.6s`): soft staggered breathing dots.
 * - Countdown phase (`remainingWallSecs <= 3.6s`): 3 crisp ~1.1s beats lighting up left-to-right,
 *   followed by a smooth 0.3s fade-out right before the upcoming lyric highlights.
 */
export function evaluateLeadInDots(
  windows: LeadInWindow[],
  effectiveTime: number,
  playbackRate = 1
): ActiveLeadInState | null {
  if (!Number.isFinite(effectiveTime) || windows.length === 0) return null;
  const safeRate = playbackRate > 0 && Number.isFinite(playbackRate) ? playbackRate : 1;

  for (const w of windows) {
    if (effectiveTime >= w.startTime && effectiveTime < w.endTime - 0.04) {
      const remainingAudioSecs = Math.max(0, w.endTime - effectiveTime);
      const remainingWallSecs = remainingAudioSecs / safeRate;

      if (remainingWallSecs > LEAD_IN_COUNTDOWN_WALL_SECS) {
        return {
          window: w,
          remainingAudioSecs,
          remainingWallSecs,
          phase: "waiting",
          dots: [0.22, 0.22, 0.22],
          exitOpacity: 1,
        };
      }

      const elapsed = LEAD_IN_COUNTDOWN_WALL_SECS - remainingWallSecs;
      const d0 = clamp01((elapsed - 0.0) / 0.85);
      const d1 = clamp01((elapsed - 1.1) / 0.85);
      const d2 = clamp01((elapsed - 2.2) / 0.85);
      const exitOpacity = remainingWallSecs < 0.3 ? clamp01(remainingWallSecs / 0.3) : 1;

      return {
        window: w,
        remainingAudioSecs,
        remainingWallSecs,
        phase: "countdown",
        dots: [d0, d1, d2],
        exitOpacity,
      };
    }
  }
  return null;
}

export interface ParsedLyricsResult {
  mode: "synced" | "plain" | "empty";
  cues: LyricCue[];
  plainLines: string[];
  enhanced: boolean;
  tags: { ti?: string; ar?: string; al?: string };
  offsetSecs: number;
}

/**
 * Normalizes minor LRC timestamp variations (`[0:12.3]`, `[00:12:34]`, `[0:5]`)
 * into standard `[mm:ss.xx]` so `liricle` parses 100% of real-world `.lrc` files.
 */
export function normalizeLrcTimestamps(raw: string): string {
  return raw.replace(
    /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g,
    (_m, minStr: string, secStr: string, fracStr?: string) => {
      const mm = minStr.padStart(2, "0");
      const ss = secStr.padStart(2, "0");
      if (!fracStr) return `[${mm}:${ss}.00]`;
      const frac = fracStr.length === 1 ? `${fracStr}0` : fracStr;
      return `[${mm}:${ss}.${frac}]`;
    }
  );
}

/**
 * Groups consecutive liricle lines with near-identical timestamps (<= 0.035s)
 * into bilingual/multi-line LyricCues (original + translation highlight together),
 * while capturing blank timestamp lines (`[mm:ss.xx]`) as `explicitEndTime` for accurate interlude detection.
 */
export function groupLiricleLines(
  lines: Array<{ time: number; text: string; words?: Array<{ time: number; text: string }> | null }>
): LyricCue[] {
  const cues: LyricCue[] = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const clean = (ln.text ?? "").trim();
    if (!clean) {
      const prev = cues[cues.length - 1];
      if (prev && ln.time > prev.time + 0.05 && prev.explicitEndTime === undefined) {
        prev.explicitEndTime = ln.time;
      }
      continue;
    }
    const prev = cues[cues.length - 1];
    if (prev && Math.abs(ln.time - prev.time) <= 0.035) {
      if (clean !== prev.text && !prev.translations.includes(clean)) {
        prev.translations.push(clean);
      }
      prev.rawLineIndices.push(i);
    } else {
      cues.push({
        id: cues.length,
        time: ln.time,
        text: clean,
        translations: [],
        words: ln.words ?? null,
        rawLineIndices: [i],
      });
    }
  }
  return cues;
}

function stripExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(0, idx) : name;
}

function formatClock(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return "00:00";
  const total = Math.floor(secs);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatAudioQualityBadge(meta: AudioPlaybackMeta | null): string | null {
  if (!meta) return null;
  const parts: string[] = [];
  if (meta.codec) parts.push(meta.codec);
  if (meta.bit_depth && meta.sample_rate_hz) {
    const khz = +(meta.sample_rate_hz / 1000).toFixed(1);
    parts.push(`${meta.bit_depth}-bit / ${khz} kHz`);
  } else if (meta.bitrate_bps && meta.bitrate_bps > 0) {
    parts.push(`${Math.round(meta.bitrate_bps / 1000)} kbps`);
  } else if (meta.sample_rate_hz) {
    const khz = +(meta.sample_rate_hz / 1000).toFixed(1);
    parts.push(`${khz} kHz`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

const PLAY_MODE_ORDER: AudioPlayMode[] = ["list-loop", "single-loop", "shuffle"];
const PLAY_MODE_KEYS: Record<AudioPlayMode, TranslationKey> = {
  "list-loop": "music.modeListLoop",
  "single-loop": "music.modeSingleLoop",
  shuffle: "music.modeShuffle",
};
const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2];

const EMPTY_PARSED_LYRICS: ParsedLyricsResult = {
  mode: "empty",
  cues: [],
  plainLines: [],
  enhanced: false,
  tags: {},
  offsetSecs: 0,
};

interface CachedTrackAssets {
  meta: AudioPlaybackMeta | null;
  coverUrl: string | null;
  coverDims: CoverDimensions | null;
}

const MAX_TRACK_CACHE_ENTRIES = 64;

// Memoized track rows so 250ms audio timeupdate & 60fps lead-in ticks NEVER re-render the playlist mid-animation!
const PlaylistTrackList = React.memo<{
  tracks: FileEntry[];
  currentTrackId: string;
  onSelectTrack: (track: FileEntry) => void;
}>(({ tracks, currentTrackId, onSelectTrack }) => (
  <>
    {tracks.map((track, idx) => {
      const isCurrent = track.id === currentTrackId;
      return (
        <button
          key={track.id}
          type="button"
          data-playlist-current={isCurrent ? "true" : "false"}
          onClick={() => onSelectTrack(track)}
          className={`w-full px-3 py-2.5 rounded-xl flex items-center gap-3 text-left transition-colors duration-150 active:scale-[0.99] cursor-pointer ${
            isCurrent
              ? "bg-emerald-500/15 border border-emerald-500/30 text-emerald-300"
              : "hover:bg-zinc-800/70 text-zinc-200 border border-transparent"
          }`}
        >
          <span className="w-5 text-center font-mono text-[11px] text-zinc-500 shrink-0">
            {isCurrent ? (
              <Music className="w-3.5 h-3.5 text-emerald-400 mx-auto" />
            ) : (
              idx + 1
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-xs sm:text-sm font-medium truncate">
              {stripExtension(track.name)}
            </div>
            <div className="text-[11px] text-zinc-500 truncate">
              {formatBytes(track.size)}
            </div>
          </div>
        </button>
      );
    })}
  </>
));

function parseRawLyricsSync(rawLyrics: string): {
  parsed: ParsedLyricsResult;
  liricle: Liricle | null;
  rawIndexToCueMap: Map<number, number>;
} {
  const trimmed = rawLyrics.trim();
  if (!trimmed) {
    return { parsed: EMPTY_PARSED_LYRICS, liricle: null, rawIndexToCueMap: new Map() };
  }

  const liricle = new Liricle();
  const normalized = normalizeLrcTimestamps(trimmed);
  let parsed: ParsedLyricsResult = EMPTY_PARSED_LYRICS;
  const rawIndexToCueMap = new Map<number, number>();

  liricle.on("load", (data) => {
    const cues = groupLiricleLines(data.lines ?? []);
    cues.forEach((cue, cueIdx) => {
      cue.rawLineIndices.forEach((ri) => rawIndexToCueMap.set(ri, cueIdx));
    });

    const parsedOffsetMs = Number(data.tags?.offset);
    const offsetSecs =
      Number.isFinite(parsedOffsetMs) && parsedOffsetMs !== 0 ? parsedOffsetMs / 1000 : 0;
    if (offsetSecs !== 0) {
      liricle.offset = parsedOffsetMs;
    }

    if (cues.length > 0) {
      parsed = {
        mode: "synced",
        cues,
        plainLines: [],
        enhanced: Boolean(data.enhanced),
        tags: {
          ti: data.tags?.ti,
          ar: data.tags?.ar,
          al: data.tags?.al,
        },
        offsetSecs,
      };
    } else {
      const plain = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      parsed = {
        mode: plain.length > 0 ? "plain" : "empty",
        cues: [],
        plainLines: plain,
        enhanced: false,
        tags: {},
        offsetSecs: 0,
      };
    }
  });

  try {
    // Preserve blank timestamp lines so groupLiricleLines captures explicitEndTime for exact interlude detection
    liricle.load({ text: normalized, skipBlankLine: false });
  } catch {
    const plain = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    parsed = {
      mode: plain.length > 0 ? "plain" : "empty",
      cues: [],
      plainLines: plain,
      enhanced: false,
      tags: {},
      offsetSecs: 0,
    };
  }

  return { parsed, liricle, rawIndexToCueMap };
}

export interface MusicPlayerProps {
  file: FileEntry;
  streamUrl: string;
  siblings: FileEntry[];
  playMode: AudioPlayMode;
  onPlayModeChange: (mode: AudioPlayMode) => void;
  desktopView?: AudioDesktopView;
  onDesktopViewChange?: (view: AudioDesktopView) => void;
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  onSelectFile: (file: FileEntry) => void;
  isDialogOpen?: boolean;
  detailsOpen?: boolean;
  onRequestCloseDetails?: () => void;
}

export const MusicPlayer: React.FC<MusicPlayerProps> = ({
  file,
  streamUrl,
  siblings,
  playMode,
  onPlayModeChange,
  desktopView: controlledDesktopView,
  onDesktopViewChange,
  playbackRate,
  onPlaybackRateChange,
  onSelectFile,
  isDialogOpen = false,
  detailsOpen = false,
  onRequestCloseDetails,
}) => {
  const { t } = useI18n();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const liricleRef = useRef<Liricle | null>(null);
  const desktopLyricsScrollRef = useRef<HTMLDivElement | null>(null);
  const mobileLyricsScrollRef = useRef<HTMLDivElement | null>(null);
  const desktopStageHostRef = useRef<HTMLDivElement | null>(null);
  const desktopCanvasRef = useRef<HTMLDivElement | null>(null);
  const desktopCoverRef = useRef<HTMLDivElement | null>(null);
  const desktopMetaRef = useRef<HTMLDivElement | null>(null);
  const desktopLyricsPanelRef = useRef<HTMLDivElement | null>(null);
  const desktopAnimsRef = useRef<Animation[]>([]);
  const desktopFlipSnapRef = useRef<{
    fromView: AudioDesktopView;
    trackId: string;
    coverRect: DOMRect | null;
    metaRect: DOMRect | null;
    lyricsRect: DOMRect | null;
  } | null>(null);
  const prevDesktopViewRef = useRef<AudioDesktopView | null>(null);
  const exitingGhostTimerRef = useRef<number | null>(null);
  const [exitingLyricsGhost, setExitingLyricsGhost] = useState<{
    from: "split" | "lyrics";
    style: React.CSSProperties;
  } | null>(null);

  // Mobile / Narrow-screen (< md) FLIP shared-element refs
  const mobileStageHostRef = useRef<HTMLDivElement | null>(null);
  const mobileCanvasRef = useRef<HTMLDivElement | null>(null);
  const mobileCoverRef = useRef<HTMLDivElement | null>(null);
  const mobileMetaRef = useRef<HTMLDivElement | null>(null);
  const mobileLyricsPanelRef = useRef<HTMLDivElement | null>(null);
  const mobileAnimsRef = useRef<Animation[]>([]);
  const mobileFlipSnapRef = useRef<{
    fromTab: "cover" | "lyrics";
    trackId: string;
    coverRect: DOMRect | null;
    metaRect: DOMRect | null;
    lyricsRect: DOMRect | null;
  } | null>(null);
  const prevMobileTabRef = useRef<"cover" | "lyrics" | null>(null);
  const exitingMobileGhostTimerRef = useRef<number | null>(null);
  const [exitingMobileLyricsGhost, setExitingMobileLyricsGhost] = useState<{
    style: React.CSSProperties;
  } | null>(null);

  // Track-switch animation direction (-1 prev, 0 direct jump, +1 next), component-scoped cache & dual-slot crossfade
  const trackSwitchDirRef = useRef<-1 | 0 | 1>(0);
  const prevAnimatedTrackIdRef = useRef<string>(file.id);
  const prevTrackIdxRef = useRef<number>(-1);
  const desktopFlippedThisCommitRef = useRef<boolean>(false);
  const settledDesktopViewRef = useRef<AudioDesktopView | null>(null);
  const effectiveDesktopViewRef = useRef<AudioDesktopView>("split");
  const trackAnimsRef = useRef<Animation[]>([]);
  const trackCacheRef = useRef<Map<string, CachedTrackAssets>>(new Map());

  // Permanent dual-slot A/B ambient blurred backdrop (zero black flash across track switches)
  const [ambientSlots, setAmbientSlots] = useState<[string | null, string | null]>([null, null]);
  const [activeAmbientSlot, setActiveAmbientSlot] = useState<0 | 1 | null>(null);
  const ambientSlotsRef = useRef<[string | null, string | null]>([null, null]);
  ambientSlotsRef.current = ambientSlots;
  const activeAmbientSlotRef = useRef<0 | 1 | null>(null);
  activeAmbientSlotRef.current = activeAmbientSlot;

  // Dual-layer cover crossfade (holds previous decoded cover underneath until incoming cover decodes -> zero Disc3/blank flash)
  const lastLoadedCoverRef = useRef<{
    url: string;
    dims: CoverDimensions | null;
  } | null>(null);
  const [outgoingCover, setOutgoingCover] = useState<{
    url: string;
    dims: CoverDimensions | null;
  } | null>(null);
  const outgoingCoverTimerRef = useRef<number | null>(null);
  const [coverDecodedUrl, setCoverDecodedUrl] = useState<string | null>(null);
  const [showLyricsSpinner, setShowLyricsSpinner] = useState(false);

  // Two-phase Playlist mount/visibility for lag-free 60fps GPU open & close animations
  const [playlistMounted, setPlaylistMounted] = useState(false);
  const playlistMountedRef = useRef(false);
  playlistMountedRef.current = playlistMounted;
  const [playlistVisible, setPlaylistVisible] = useState(false);
  const playlistCloseTimerRef = useRef<number | null>(null);
  const playlistListRef = useRef<HTMLDivElement | null>(null);

  const userScrollTimerRef = useRef<number | null>(null);
  const scrubbingRef = useRef(false);
  const draggingTimeRef = useRef<number | null>(null);

  // Track-scoped metadata/cover with instant component-scoped cache hits (zero stale flash, zero 40ms gap on prefetched switches)
  const [metaState, setMetaState] = useState<{
    trackId: string;
    data: AudioPlaybackMeta | null;
    loading: boolean;
  }>({ trackId: file.id, data: null, loading: true });
  const [coverState, setCoverState] = useState<{
    trackId: string;
    url: string | null;
    error: boolean;
    dims: CoverDimensions | null;
  }>({ trackId: file.id, url: null, error: false, dims: null });

  const cachedTrack = trackCacheRef.current.get(file.id);
  const meta =
    metaState.trackId === file.id ? metaState.data : (cachedTrack?.meta ?? null);
  const metaLoading =
    metaState.trackId === file.id ? metaState.loading : !cachedTrack;
  const coverUrl =
    coverState.trackId === file.id ? coverState.url : (cachedTrack?.coverUrl ?? null);
  const coverError = coverState.trackId === file.id ? coverState.error : false;
  const coverDims =
    coverState.trackId === file.id ? coverState.dims : (cachedTrack?.coverDims ?? null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [draggingTime, setDraggingTime] = useState<number | null>(null);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);

  // Mobile view switcher: "cover" (large cover + mini 2-line lyrics) vs "lyrics" (full-screen lyrics)
  const [mobileTab, setMobileTab] = useState<"cover" | "lyrics">("cover");
  // Desktop view mode: "cover" | "split" (cover + lyrics) | "lyrics" (centered theater lyrics)
  const [localDesktopView, setLocalDesktopView] = useState<AudioDesktopView>("split");
  const preferredDesktopView = controlledDesktopView ?? localDesktopView;
  const [manualEmptyDesktopOverride, setManualEmptyDesktopOverride] = useState(false);
  const [playlistOpen, setPlaylistOpen] = useState(false);
  const playlistOpenRef = useRef(false);
  playlistOpenRef.current = playlistOpen;
  const [userScrollingLyrics, setUserScrollingLyrics] = useState(false);

  // Keep FileDetailsDrawer and Playlist mutually exclusive so neither ever covers the other
  useEffect(() => {
    if (detailsOpen && playlistOpenRef.current) {
      setPlaylistOpen(false);
    }
  }, [detailsOpen]);

  // Synchronously parse lyrics from current track metadata so parsedLyrics & layout are ready on the EXACT same frame!
  const lyricsBundle = useMemo(() => parseRawLyricsSync(meta?.lyrics ?? ""), [meta?.lyrics]);
  const parsedLyrics = lyricsBundle.parsed;
  const [activeCueIdx, setActiveCueIdx] = useState<number>(-1);
  const [activeWordIdx, setActiveWordIdx] = useState<number>(-1);
  const [smoothLeadTime, setSmoothLeadTime] = useState<number>(0);
  const rawIndexToCueMapRef = useRef<Map<number, number>>(new Map());
  const parsedLyricsRef = useRef<ParsedLyricsResult>(parsedLyrics);
  parsedLyricsRef.current = parsedLyrics;

  const leadInWindows = useMemo(
    () => (parsedLyrics.mode === "synced" ? computeLeadInWindows(parsedLyrics.cues) : []),
    [parsedLyrics.mode, parsedLyrics.cues]
  );
  const leadInWindowByBeforeCue = useMemo(() => {
    const map = new Map<number, LeadInWindow>();
    for (const w of leadInWindows) {
      map.set(w.beforeCueIdx, w);
    }
    return map;
  }, [leadInWindows]);

  const audioSiblings = useMemo(
    () => siblings.filter((s) => s.kind === "audio"),
    [siblings]
  );
  const currentTrackIdx = useMemo(
    () => audioSiblings.findIndex((s) => s.id === file.id),
    [audioSiblings, file.id]
  );

  const readLiveRect = (el: HTMLElement | null): DOMRect | null => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? r : null;
  };

  const captureDesktopFlipSnapshot = useCallback(() => {
    desktopFlipSnapRef.current = {
      fromView: effectiveDesktopViewRef.current,
      trackId: file.id,
      coverRect: readLiveRect(desktopCoverRef.current),
      metaRect: readLiveRect(desktopMetaRef.current),
      lyricsRect: readLiveRect(desktopLyricsPanelRef.current),
    };
  }, [file.id]);

  const putTrackCache = useCallback((trackId: string, entry: CachedTrackAssets) => {
    const cache = trackCacheRef.current;
    if (!cache.has(trackId) && cache.size >= MAX_TRACK_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(trackId, entry);
  }, []);

  // Preserve previous decoded cover across track switches BEFORE paint so cover box never flashes blank or green Disc3!
  useLayoutEffect(() => {
    const prevLoaded = lastLoadedCoverRef.current;
    const incomingUrl = trackCacheRef.current.get(file.id)?.coverUrl ?? null;
    if (prevLoaded && prevLoaded.url === incomingUrl && incomingUrl) {
      if (outgoingCoverTimerRef.current !== null) {
        window.clearTimeout(outgoingCoverTimerRef.current);
        outgoingCoverTimerRef.current = null;
      }
      setOutgoingCover(null);
      setCoverDecodedUrl(incomingUrl);
      return;
    }
    if (prevLoaded && prevLoaded.url !== incomingUrl) {
      if (outgoingCoverTimerRef.current !== null) {
        window.clearTimeout(outgoingCoverTimerRef.current);
        outgoingCoverTimerRef.current = null;
      }
      setOutgoingCover(prevLoaded);
    }
    setCoverDecodedUrl(null);
  }, [file.id]);

  // Fetch rich audio metadata (title, artist, album, embedded/sibling lyrics, cover availability) with component-scoped cache
  useEffect(() => {
    let cancelled = false;
    const targetTrackId = file.id;
    const cached = trackCacheRef.current.get(targetTrackId);

    setCurrentTime(0);
    setSmoothLeadTime(0);
    setDuration(cached?.meta?.duration_secs && cached.meta.duration_secs > 0 ? cached.meta.duration_secs : 0);
    setDraggingTime(null);
    setActiveCueIdx(-1);
    setActiveWordIdx(-1);
    setUserScrollingLyrics(false);
    setManualEmptyDesktopOverride(false);
    mobileFlipSnapRef.current = null;
    setExitingLyricsGhost(null);
    setExitingMobileLyricsGhost(null);
    if (exitingGhostTimerRef.current !== null) {
      window.clearTimeout(exitingGhostTimerRef.current);
      exitingGhostTimerRef.current = null;
    }
    if (exitingMobileGhostTimerRef.current !== null) {
      window.clearTimeout(exitingMobileGhostTimerRef.current);
      exitingMobileGhostTimerRef.current = null;
    }

    if (cached) {
      setMetaState({ trackId: targetTrackId, data: cached.meta, loading: false });
      setCoverState({
        trackId: targetTrackId,
        url: cached.coverUrl,
        error: false,
        dims: cached.coverDims,
      });
      return () => {
        cancelled = true;
      };
    }

    setMetaState({ trackId: targetTrackId, data: null, loading: true });
    setCoverState({ trackId: targetTrackId, url: null, error: false, dims: null });

    (async () => {
      try {
        const res = await vaultApi.getAudioMeta?.(targetTrackId);
        if (cancelled) return;
        let resolvedCoverUrl: string | null = null;
        if (res?.has_cover) {
          resolvedCoverUrl = (await vaultApi.getAudioCoverUrl?.(targetTrackId)) ?? null;
          if (cancelled) return;
        }
        putTrackCache(targetTrackId, {
          meta: res ?? null,
          coverUrl: resolvedCoverUrl,
          coverDims: null,
        });
        // Capture current layout before meta resolves so any automatic split <-> cover switch smoothly FLIP-glides!
        captureDesktopFlipSnapshot();
        setMetaState({ trackId: targetTrackId, data: res ?? null, loading: false });
        if (res?.duration_secs && res.duration_secs > 0) {
          setDuration((prev) => (prev > 0 ? prev : res.duration_secs ?? 0));
        }
        if (resolvedCoverUrl) {
          setCoverState({ trackId: targetTrackId, url: resolvedCoverUrl, error: false, dims: null });
        }
      } catch {
        // Metadata/cover is optional; direct encrypted audio playback always works
        if (!cancelled) {
          captureDesktopFlipSnapshot();
          setMetaState({ trackId: targetTrackId, data: null, loading: false });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [file.id, captureDesktopFlipSnapshot, putTrackCache]);

  // Quietly prefetch adjacent Next / Prev track metadata & decode cover images so Prev/Next switching is 0ms instant!
  useEffect(() => {
    if (metaLoading || audioSiblings.length <= 1 || currentTrackIdx < 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const nextTrack = audioSiblings[(currentTrackIdx + 1) % audioSiblings.length];
      const prevTrack = audioSiblings[(currentTrackIdx - 1 + audioSiblings.length) % audioSiblings.length];
      const targets = [nextTrack, prevTrack].filter(
        (t, idx, arr) =>
          t &&
          t.id !== file.id &&
          arr.findIndex((x) => x.id === t.id) === idx &&
          !trackCacheRef.current.has(t.id)
      );
      for (const target of targets) {
        void (async () => {
          try {
            const res = await vaultApi.getAudioMeta?.(target.id);
            if (cancelled) return;
            let url: string | null = null;
            if (res?.has_cover) {
              url = (await vaultApi.getAudioCoverUrl?.(target.id)) ?? null;
              if (cancelled) return;
            }
            const entry: CachedTrackAssets = { meta: res ?? null, coverUrl: url, coverDims: null };
            putTrackCache(target.id, entry);
            if (url && typeof Image !== "undefined") {
              const img = new Image();
              img.crossOrigin = "anonymous";
              img.onload = () => {
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  const existing = trackCacheRef.current.get(target.id);
                  if (existing && existing.coverUrl === url) {
                    existing.coverDims ??= readCoverDimensions(img);
                  }
                }
              };
              img.src = url;
            }
          } catch {
            // Prefetch is best-effort only
          }
        })();
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [metaLoading, audioSiblings, currentTrackIdx, file.id, putTrackCache]);

  // Bind live Liricle sync listener to the synchronously parsed lyrics bundle
  useEffect(() => {
    rawIndexToCueMapRef.current = lyricsBundle.rawIndexToCueMap;
    liricleRef.current = lyricsBundle.liricle;
    setActiveCueIdx(-1);
    setActiveWordIdx(-1);

    const liricle = lyricsBundle.liricle;
    if (!liricle) return;

    liricle.on("sync", (line, word) => {
      if (!line || line.index === undefined) {
        setActiveCueIdx(-1);
        setActiveWordIdx(-1);
        return;
      }
      const cueIdx = rawIndexToCueMapRef.current.get(line.index);
      if (cueIdx !== undefined) {
        setActiveCueIdx(cueIdx);
      } else {
        // Explicit blank timestamp line marks the end of the previous lyric line -> yield cleanly to interlude
        setActiveCueIdx(-1);
      }
      setActiveWordIdx(word?.index ?? -1);
    });

    return () => {
      if (liricleRef.current === liricle) {
        liricleRef.current = null;
      }
    };
  }, [lyricsBundle]);

  // Keep playbackRate, defaultPlaybackRate, volume, and muted synced onto HTMLAudioElement
  const playbackRateRef = useRef<number>(playbackRate);
  playbackRateRef.current = playbackRate;

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.defaultPlaybackRate = playbackRate;
    if (Math.abs(el.playbackRate - playbackRate) > 0.005) {
      el.playbackRate = playbackRate;
    }
  }, [playbackRate, streamUrl]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.volume = volume;
    el.muted = muted;
  }, [volume, muted, streamUrl]);

  // Ensure seamless audio->audio src swaps immediately resume playback even if the previous track was paused
  const prevStreamUrlRef = useRef<string>(streamUrl);
  useEffect(() => {
    if (prevStreamUrlRef.current === streamUrl) return;
    prevStreamUrlRef.current = streamUrl;
    const el = audioRef.current;
    if (!el || !streamUrl) return;
    const p = el.play?.();
    if (p && typeof p.catch === "function") {
      p.catch(() => {});
    }
  }, [streamUrl]);

  // Sync Liricle on currentTime updates (also handles immediate seek sync & backwards seek into intro)
  const syncLyricsToTime = useCallback((t: number, forceContinuous = false) => {
    setSmoothLeadTime(t);
    const parsed = parsedLyricsRef.current;
    if (parsed.mode === "synced" && parsed.cues.length > 0) {
      if (t + parsed.offsetSecs < parsed.cues[0].time) {
        setActiveCueIdx(-1);
        setActiveWordIdx(-1);
        return;
      }
    }
    const liricle = liricleRef.current;
    if (!liricle || !liricle.data?.lines?.length) return;
    try {
      liricle.sync(t, forceContinuous);
    } catch {
      // ignore
    }
  }, []);

  // Determine whether we are currently inside (or <= 0.6s from entering) an intro/interlude window
  const effectiveLeadClock = (draggingTime ?? smoothLeadTime) + parsedLyrics.offsetSecs;
  const activeLeadIn = useMemo(
    () =>
      parsedLyrics.mode === "synced"
        ? evaluateLeadInDots(leadInWindows, effectiveLeadClock, playbackRate)
        : null,
    [parsedLyrics.mode, leadInWindows, effectiveLeadClock, playbackRate]
  );

  const nearLeadInWindow = useMemo(() => {
    if (parsedLyrics.mode !== "synced" || leadInWindows.length === 0) return false;
    const t = (draggingTime ?? currentTime) + parsedLyrics.offsetSecs;
    return leadInWindows.some((w) => t >= w.startTime - 0.6 && t < w.endTime + 0.15);
  }, [parsedLyrics.mode, leadInWindows, draggingTime, currentTime, parsedLyrics.offsetSecs]);

  // Run lightweight 60fps rAF strictly while playing inside/approaching a lead-in window (0 idle CPU otherwise)
  useEffect(() => {
    if (!isPlaying || !nearLeadInWindow || draggingTime !== null) return;
    let rafId = 0;
    const tick = () => {
      const el = audioRef.current;
      if (el) {
        setSmoothLeadTime(el.currentTime);
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, nearLeadInWindow, draggingTime]);

  // Smooth auto-scroll active lyric line (or active lead-in row) to vertical center
  const scrollSelectorIntoCenter = useCallback(
    (selector: string, behavior: ScrollBehavior = "smooth") => {
      const containers = [desktopLyricsScrollRef.current, mobileLyricsScrollRef.current];
      for (const box of containers) {
        if (!box || box.clientHeight === 0) continue;
        const activeEl = box.querySelector<HTMLElement>(selector);
        if (!activeEl) continue;
        const targetTop =
          activeEl.offsetTop - box.clientHeight / 2 + activeEl.clientHeight / 2;
        if (typeof box.scrollTo === "function") {
          box.scrollTo({ top: Math.max(0, targetTop), behavior });
        } else {
          box.scrollTop = Math.max(0, targetTop);
        }
      }
    },
    []
  );

  const scrollActiveCueIntoCenter = useCallback(
    (cueIdx: number, behavior: ScrollBehavior = "smooth") => {
      if (cueIdx < 0) return;
      scrollSelectorIntoCenter(`[data-lyric-cue="${cueIdx}"]`, behavior);
    },
    [scrollSelectorIntoCenter]
  );

  const activeLeadInBeforeCue = activeLeadIn?.window.beforeCueIdx ?? -1;

  useEffect(() => {
    if (userScrollingLyrics) return;
    if (activeLeadInBeforeCue >= 0) {
      scrollSelectorIntoCenter(`[data-leadin-before="${activeLeadInBeforeCue}"]`, "smooth");
    } else if (activeCueIdx >= 0) {
      scrollActiveCueIntoCenter(activeCueIdx, "smooth");
    }
  }, [activeLeadInBeforeCue, activeCueIdx, userScrollingLyrics, scrollSelectorIntoCenter, scrollActiveCueIntoCenter]);

  // When switching to mobile full lyrics tab, jump smoothly to current active lyric or lead-in row
  useEffect(() => {
    if (mobileTab === "lyrics") {
      const raf = window.requestAnimationFrame(() => {
        if (activeLeadInBeforeCue >= 0) {
          scrollSelectorIntoCenter(`[data-leadin-before="${activeLeadInBeforeCue}"]`, "auto");
        } else if (activeCueIdx >= 0) {
          scrollActiveCueIntoCenter(activeCueIdx, "auto");
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [mobileTab, activeLeadInBeforeCue, activeCueIdx, scrollSelectorIntoCenter, scrollActiveCueIntoCenter]);

  const markUserScrollingLyrics = useCallback(() => {
    setUserScrollingLyrics(true);
    if (userScrollTimerRef.current !== null) {
      window.clearTimeout(userScrollTimerRef.current);
    }
    userScrollTimerRef.current = window.setTimeout(() => {
      setUserScrollingLyrics(false);
      userScrollTimerRef.current = null;
    }, 3500);
  }, []);

  useEffect(() => {
    return () => {
      if (userScrollTimerRef.current !== null) {
        window.clearTimeout(userScrollTimerRef.current);
      }
    };
  }, []);

  const displayTitle = useMemo(
    () => meta?.title?.trim() || parsedLyrics.tags.ti?.trim() || stripExtension(file.name),
    [meta?.title, parsedLyrics.tags.ti, file.name]
  );
  const displayArtist = useMemo(
    () => meta?.artist?.trim() || parsedLyrics.tags.ar?.trim() || "",
    [meta?.artist, parsedLyrics.tags.ar]
  );
  const displayAlbum = useMemo(
    () => meta?.album?.trim() || parsedLyrics.tags.al?.trim() || "",
    [meta?.album, parsedLyrics.tags.al]
  );
  const qualityBadge = useMemo(() => formatAudioQualityBadge(meta), [meta]);
  const effectiveCoverUrl = !coverError ? coverUrl : null;
  const effectiveCoverUrlRef = useRef<string | null>(null);
  effectiveCoverUrlRef.current = effectiveCoverUrl;

  // Permanent dual-slot A/B ambient blurred backdrop crossfade (never drops to pitch black during track switch!)
  useEffect(() => {
    if (!effectiveCoverUrl) {
      if (!metaLoading) {
        setActiveAmbientSlot(null);
      }
      return;
    }
    const [slot0, slot1] = ambientSlotsRef.current;
    const active = activeAmbientSlotRef.current;
    if ((active === 0 && slot0 === effectiveCoverUrl) || (active === 1 && slot1 === effectiveCoverUrl)) {
      return;
    }
    if (slot0 === effectiveCoverUrl) {
      const raf = window.requestAnimationFrame(() => setActiveAmbientSlot(0));
      return () => window.cancelAnimationFrame(raf);
    }
    if (slot1 === effectiveCoverUrl) {
      const raf = window.requestAnimationFrame(() => setActiveAmbientSlot(1));
      return () => window.cancelAnimationFrame(raf);
    }
    const targetSlot: 0 | 1 = active === 0 ? 1 : 0;
    setAmbientSlots((prev) =>
      targetSlot === 0 ? [effectiveCoverUrl, prev[1]] : [prev[0], effectiveCoverUrl]
    );
  }, [effectiveCoverUrl, metaLoading]);

  // Clear held outgoing cover once we know the newly loaded track genuinely has no cover
  useEffect(() => {
    if (!metaLoading && !effectiveCoverUrl) {
      lastLoadedCoverRef.current = null;
      if (outgoingCoverTimerRef.current !== null) {
        window.clearTimeout(outgoingCoverTimerRef.current);
        outgoingCoverTimerRef.current = null;
      }
      setOutgoingCover(null);
    }
  }, [metaLoading, effectiveCoverUrl]);

  // Debounce lyrics loading spinner by 240ms so fast / prefetched track switches never flash a spinner!
  useEffect(() => {
    if (!metaLoading || parsedLyrics.mode !== "empty") {
      setShowLyricsSpinner(false);
      return;
    }
    const timer = window.setTimeout(() => setShowLyricsSpinner(true), 240);
    return () => window.clearTimeout(timer);
  }, [metaLoading, parsedLyrics.mode, file.id]);

  // Two-phase Playlist mount/visible lifecycle (no self-cancelling dependency, pre-scroll before animating!)
  useEffect(() => {
    if (playlistOpen) {
      if (playlistCloseTimerRef.current !== null) {
        window.clearTimeout(playlistCloseTimerRef.current);
        playlistCloseTimerRef.current = null;
      }
      setPlaylistMounted(true);
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        // Position scroll cleanly BEFORE opening transition starts (zero mid-animation layout reflow!)
        const box = playlistListRef.current;
        const curItem = box?.querySelector<HTMLElement>('[data-playlist-current="true"]');
        if (box && curItem) {
          const targetTop = Math.max(
            0,
            curItem.offsetTop - box.clientHeight / 2 + curItem.clientHeight / 2
          );
          box.scrollTop = targetTop;
        }
        raf2 = window.requestAnimationFrame(() => {
          setPlaylistVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    } else if (playlistMountedRef.current) {
      setPlaylistVisible(false);
      if (playlistCloseTimerRef.current !== null) {
        window.clearTimeout(playlistCloseTimerRef.current);
      }
      playlistCloseTimerRef.current = window.setTimeout(() => {
        setPlaylistMounted(false);
        playlistCloseTimerRef.current = null;
      }, 290);
    }
  }, [playlistOpen]);

  const handleSelectPlaylistTrack = useCallback(
    (track: FileEntry) => {
      if (track.id !== file.id) {
        trackSwitchDirRef.current = 0;
        captureDesktopFlipSnapshot();
        onSelectFile(track);
      }
      setPlaylistOpen(false);
    },
    [file.id, captureDesktopFlipSnapshot, onSelectFile]
  );

  useEffect(() => {
    return () => {
      if (playlistCloseTimerRef.current !== null) {
        window.clearTimeout(playlistCloseTimerRef.current);
      }
      if (outgoingCoverTimerRef.current !== null) {
        window.clearTimeout(outgoingCoverTimerRef.current);
      }
    };
  }, []);

  const handleCoverLoad = useCallback(
    (e: React.SyntheticEvent<HTMLImageElement>) => {
      const loadedSrc = effectiveCoverUrlRef.current;
      if (!loadedSrc || e.currentTarget.getAttribute("src") !== loadedSrc) return;
      const cached = trackCacheRef.current.get(file.id);
      const dims = (cached?.coverUrl === loadedSrc ? cached.coverDims : null)
        ?? readCoverDimensions(e.currentTarget);
      if (dims) {
        if (cached?.coverUrl === loadedSrc) cached.coverDims = dims;
        setCoverState(prev => prev.trackId === file.id && prev.dims !== dims
          ? { ...prev, dims }
          : prev
        );
      }
      lastLoadedCoverRef.current = { url: loadedSrc, dims };
      setCoverDecodedUrl((prev) => (prev === loadedSrc ? prev : loadedSrc));
      if (outgoingCoverTimerRef.current !== null) {
        window.clearTimeout(outgoingCoverTimerRef.current);
      }
      outgoingCoverTimerRef.current = window.setTimeout(() => {
        setOutgoingCover(null);
        outgoingCoverTimerRef.current = null;
      }, 320);
    },
    [file.id]
  );

  const handleCoverError = useCallback(() => {
    setCoverState((prev) => (prev.trackId === file.id ? { ...prev, error: true } : prev));
    lastLoadedCoverRef.current = null;
    if (outgoingCoverTimerRef.current !== null) {
      window.clearTimeout(outgoingCoverTimerRef.current);
      outgoingCoverTimerRef.current = null;
    }
    setOutgoingCover(null);
  }, [file.id]);

  // Preserve previous cover aspect ratio while next cover is still loading/decoding (prevents 16:9 -> 1:1 -> 16:9 snap!)
  const activeCoverDims = coverDims ?? (outgoingCover ? outgoingCover.dims : null);
  const hasVisibleCoverArtwork = Boolean(effectiveCoverUrl || outgoingCover);

  // Both layouts use the same crop for the active image and its outgoing crossfade.
  const coverImages = hasVisibleCoverArtwork ? (
    <>
      {outgoingCover && outgoingCover.url !== effectiveCoverUrl && (
        <img
          crossOrigin="anonymous"
          src={outgoingCover.url}
          alt=""
          aria-hidden="true"
          style={outgoingCover.dims?.crop}
          className="absolute inset-0 w-full h-full object-cover pointer-events-none"
        />
      )}
      {effectiveCoverUrl && (
        <img
          key={effectiveCoverUrl}
          crossOrigin="anonymous"
          src={effectiveCoverUrl}
          alt={displayTitle}
          onLoad={handleCoverLoad}
          onError={handleCoverError}
          style={coverDims?.crop}
          className={`absolute inset-0 z-10 block w-full h-full object-cover transition-opacity duration-300 ease-out ${
            coverDecodedUrl === effectiveCoverUrl ? "opacity-100" : "opacity-0"
          }`}
        />
      )}
    </>
  ) : null;

  const coverAspectRatio = useMemo(() => {
    if (!hasVisibleCoverArtwork || !activeCoverDims || activeCoverDims.width <= 0 || activeCoverDims.height <= 0) {
      return 1;
    }
    return Math.min(3.0, Math.max(0.35, activeCoverDims.width / activeCoverDims.height));
  }, [hasVisibleCoverArtwork, activeCoverDims]);

  const coverRatioStr = useMemo(() => {
    if (!hasVisibleCoverArtwork || !activeCoverDims || activeCoverDims.width <= 0 || activeCoverDims.height <= 0) {
      return "1 / 1";
    }
    const r = activeCoverDims.width / activeCoverDims.height;
    if (r >= 0.35 && r <= 3.0) {
      return `${activeCoverDims.width} / ${activeCoverDims.height}`;
    }
    return `${coverAspectRatio}`;
  }, [hasVisibleCoverArtwork, activeCoverDims, coverAspectRatio]);

  const getAdaptiveCoverFrameStyle = useCallback(
    (
      variant:
        | "desktop-cover"
        | "desktop-split"
        | "desktop-mini"
        | "mobile-cover"
        | "mobile-mini"
    ): React.CSSProperties => {
      const r = coverAspectRatio.toFixed(5);
      if (variant === "desktop-cover") {
        return {
          aspectRatio: coverRatioStr,
          width: `min(100%, 560px, 78vw, calc(min(400px, 42dvh) * ${r}))`,
          maxHeight: "min(400px, 42dvh)",
        };
      }
      if (variant === "desktop-split") {
        return {
          aspectRatio: coverRatioStr,
          width: `min(100%, calc(min(320px, 44dvh) * ${r}))`,
          maxHeight: "min(320px, 44dvh)",
        };
      }
      if (variant === "desktop-mini") {
        return {
          aspectRatio: coverRatioStr,
          width: `min(72px, calc(42px * ${r}))`,
          maxHeight: "42px",
        };
      }
      if (variant === "mobile-mini") {
        return {
          aspectRatio: coverRatioStr,
          width: `min(64px, calc(38px * ${r}))`,
          maxHeight: "38px",
        };
      }
      return {
        aspectRatio: coverRatioStr,
        width: `min(84vw, 340px, calc(min(256px, 31dvh) * ${r}))`,
        maxHeight: "min(256px, 31dvh)",
      };
    },
    [coverAspectRatio, coverRatioStr]
  );

  const seekTo = useCallback(
    (targetTime: number) => {
      const el = audioRef.current;
      if (!el) return;
      const maxDur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration;
      const clamped = Math.max(0, maxDur > 0 ? Math.min(targetTime, maxDur) : targetTime);
      el.currentTime = clamped;
      setCurrentTime(clamped);
      syncLyricsToTime(clamped, true);
    },
    [duration, syncLyricsToTime]
  );

  const togglePlay = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      const p = el.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {});
      }
    } else {
      el.pause();
    }
  }, []);

  const stepTrack = useCallback(
    (direction: -1 | 1, fromAutoEnd = false) => {
      const el = audioRef.current;
      // Clicking Previous after 3s on a single track restarts the song cleanly
      if (direction === -1 && !fromAutoEnd && audioSiblings.length <= 1) {
        seekTo(0);
        return;
      }

      if (audioSiblings.length <= 1) {
        if (el) {
          el.currentTime = 0;
          setCurrentTime(0);
          syncLyricsToTime(0, true);
          const p = el.play();
          if (p && typeof p.catch === "function") p.catch(() => {});
        }
        return;
      }

      if (playMode === "shuffle") {
        const candidates = audioSiblings.filter((s) => s.id !== file.id);
        const pick = candidates[Math.floor(Math.random() * candidates.length)] ?? audioSiblings[0];
        trackSwitchDirRef.current = direction;
        captureDesktopFlipSnapshot();
        onSelectFile(pick);
        return;
      }

      const idx = currentTrackIdx >= 0 ? currentTrackIdx : 0;
      const nextIdx = (idx + direction + audioSiblings.length) % audioSiblings.length;
      trackSwitchDirRef.current = direction;
      captureDesktopFlipSnapshot();
      onSelectFile(audioSiblings[nextIdx]);
    },
    [
      audioSiblings,
      captureDesktopFlipSnapshot,
      currentTrackIdx,
      file.id,
      onSelectFile,
      playMode,
      seekTo,
      syncLyricsToTime,
    ]
  );

  const handleTrackEnded = useCallback(() => {
    if (playMode === "single-loop") {
      const el = audioRef.current;
      if (el) {
        el.currentTime = 0;
        setCurrentTime(0);
        syncLyricsToTime(0, true);
        const p = el.play();
        if (p && typeof p.catch === "function") p.catch(() => {});
      }
      return;
    }
    stepTrack(1, true);
  }, [playMode, stepTrack, syncLyricsToTime]);

  const cyclePlayMode = useCallback(() => {
    const idx = PLAY_MODE_ORDER.indexOf(playMode);
    const next = PLAY_MODE_ORDER[(idx + 1) % PLAY_MODE_ORDER.length];
    onPlayModeChange(next);
  }, [playMode, onPlayModeChange]);

  const cycleSpeed = useCallback(() => {
    const next = SPEED_OPTIONS.find((r) => r > playbackRate + 0.005) ?? SPEED_OPTIONS[0];
    onPlaybackRateChange(next);
  }, [playbackRate, onPlaybackRateChange]);

  // System Media Session API (mobile lock-screen / notification shade & Windows media keys)
  useEffect(() => {
    const ms = typeof navigator !== "undefined" ? navigator.mediaSession : undefined;
    if (!ms) return;

    try {
      if (typeof MediaMetadata !== "undefined") {
        ms.metadata = new MediaMetadata({
          title: displayTitle,
          artist: displayArtist || t("music.defaultArtist"),
          album: displayAlbum || "",
          artwork: effectiveCoverUrl ? [{ src: effectiveCoverUrl }] : [],
        });
      }
    } catch {
      // ignore unsupported MediaMetadata
    }

    const safeSetHandler = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler | null
    ) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // unsupported action in current browser
      }
    };

    safeSetHandler("play", () => {
      const p = audioRef.current?.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    });
    safeSetHandler("pause", () => {
      audioRef.current?.pause();
    });
    safeSetHandler("previoustrack", () => stepTrack(-1));
    safeSetHandler("nexttrack", () => stepTrack(1));
    safeSetHandler("seekto", (details) => {
      if (typeof details.seekTime === "number") {
        seekTo(details.seekTime);
      }
    });
    safeSetHandler("seekbackward", (details) => {
      seekTo((audioRef.current?.currentTime ?? 0) - (details.seekOffset ?? 10));
    });
    safeSetHandler("seekforward", (details) => {
      seekTo((audioRef.current?.currentTime ?? 0) + (details.seekOffset ?? 10));
    });

    return () => {
      try {
        ms.metadata = null;
        ms.playbackState = "none";
      } catch {
        // ignore
      }
      const actions: MediaSessionAction[] = [
        "play",
        "pause",
        "previoustrack",
        "nexttrack",
        "seekto",
        "seekbackward",
        "seekforward",
      ];
      for (const act of actions) {
        safeSetHandler(act, null);
      }
    };
  }, [displayTitle, displayArtist, displayAlbum, effectiveCoverUrl, stepTrack, seekTo]);

  // Update Media Session playbackState & positionState
  useEffect(() => {
    const ms = typeof navigator !== "undefined" ? navigator.mediaSession : undefined;
    if (!ms) return;
    try {
      ms.playbackState = isPlaying ? "playing" : "paused";
      if (typeof ms.setPositionState === "function" && duration > 0 && Number.isFinite(duration)) {
        ms.setPositionState({
          duration,
          playbackRate,
          position: Math.min(Math.max(0, currentTime), duration),
        });
      }
    } catch {
      // ignore invalid position state
    }
  }, [isPlaying, duration, playbackRate, currentTime]);

  // Keyboard shortcuts when PreviewModal is active (ignoring inputs & open confirm dialogs)
  const shortcutRef = useRef({
    isDialogOpen,
    togglePlay,
    seekTo,
    stepTrack,
    cyclePlayMode,
    currentTime,
  });
  shortcutRef.current = {
    isDialogOpen,
    togglePlay,
    seekTo,
    stepTrack,
    cyclePlayMode,
    currentTime,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && playlistOpenRef.current) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setPlaylistOpen(false);
        return;
      }
      const cur = shortcutRef.current;
      if (cur.isDialogOpen) return;
      const target = e.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === " " || e.code === "Space") {
        e.preventDefault();
        cur.togglePlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (e.shiftKey) cur.stepTrack(-1);
        else cur.seekTo((audioRef.current?.currentTime ?? cur.currentTime) - 5);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (e.shiftKey) cur.stepTrack(1);
        else cur.seekTo((audioRef.current?.currentTime ?? cur.currentTime) + 5);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setMuted(false);
        setVolume((v) => Math.min(1, +(v + 0.1).toFixed(2)));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setVolume((v) => Math.max(0, +(v - 0.1).toFixed(2)));
      } else if (e.key.toLowerCase() === "m") {
        e.preventDefault();
        setMuted((m) => !m);
      } else if (e.key.toLowerCase() === "l") {
        e.preventDefault();
        cur.cyclePlayMode();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // Stop & release audio element cleanly on unmount (modal close or vault lock).
  // Capture `audioRef.current` at setup time because React 18 clears ref.current before passive effect cleanups run.
  useEffect(() => {
    const el = audioRef.current;
    return () => {
      if (el) {
        try {
          el.pause();
          el.removeAttribute("src");
          el.load();
        } catch {
          // ignore media teardown errors
        }
      }
    };
  }, []);

  const displayedTime = draggingTime ?? currentTime;
  const progressPct =
    duration > 0 ? Math.min(100, Math.max(0, (displayedTime / duration) * 100)) : 0;

  const activeCue = activeCueIdx >= 0 ? parsedLyrics.cues[activeCueIdx] : null;
  const nextCue =
    parsedLyrics.mode === "synced"
      ? activeCueIdx >= 0
        ? parsedLyrics.cues[activeCueIdx + 1] ?? null
        : parsedLyrics.cues[0] ?? null
      : null;

  const handleClickLyricCue = (cue: LyricCue) => {
    setUserScrollingLyrics(false);
    seekTo(cue.time);
    const el = audioRef.current;
    if (el && el.paused) {
      const p = el.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
  };

  const renderPlayModeIcon = (sizeClass = "w-4 h-4") => {
    if (playMode === "single-loop") return <Repeat1 className={sizeClass} />;
    if (playMode === "shuffle") return <Shuffle className={sizeClass} />;
    return <Repeat className={sizeClass} />;
  };

  const hasLyrics = parsedLyrics.mode !== "empty" || Boolean(meta?.lyrics?.trim());
  // When a track has no lyrics, default desktop view cleanly centers the album cover unless user explicitly picks split/lyrics.
  // Hold the previous settled view while a newly switched track is still fetching metadata so layout NEVER jumps cover -> split -> cover!
  const rawDesktopView: AudioDesktopView =
    !hasLyrics && !metaLoading && !manualEmptyDesktopOverride && preferredDesktopView !== "cover"
      ? "cover"
      : preferredDesktopView;
  const effectiveDesktopView: AudioDesktopView =
    metaLoading && settledDesktopViewRef.current !== null && !manualEmptyDesktopOverride
      ? settledDesktopViewRef.current
      : rawDesktopView;
  effectiveDesktopViewRef.current = effectiveDesktopView;
  if (!metaLoading) {
    settledDesktopViewRef.current = effectiveDesktopView;
  }

  const handleSelectDesktopView = useCallback(
    (next: AudioDesktopView) => {
      if (next !== effectiveDesktopView) {
        // Capture LIVE mid-flight rects BEFORE React re-renders so rapid clicks stay 100% interruptible!
        captureDesktopFlipSnapshot();
      }
      settledDesktopViewRef.current = next;
      if (!hasLyrics && next !== "cover") {
        setManualEmptyDesktopOverride(true);
      } else {
        setManualEmptyDesktopOverride(false);
      }
      if (controlledDesktopView === undefined) {
        setLocalDesktopView(next);
      }
      onDesktopViewChange?.(next);
    },
    [
      effectiveDesktopView,
      captureDesktopFlipSnapshot,
      hasLyrics,
      controlledDesktopView,
      onDesktopViewChange,
    ]
  );

  // Apple-style physically continuous FLIP choreography across 仅封面 / 封面+歌词 / 仅歌词
  useLayoutEffect(() => {
    desktopFlippedThisCommitRef.current = false;
    const prevView = prevDesktopViewRef.current;
    prevDesktopViewRef.current = effectiveDesktopView;
    const snap = desktopFlipSnapRef.current;
    desktopFlipSnapRef.current = null;

    // Cancel any in-flight animations FIRST so target rects are measured at exact resting layout
    for (const anim of desktopAnimsRef.current) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    desktopAnimsRef.current = [];

    if (
      !snap ||
      prevView === null ||
      prevView === effectiveDesktopView ||
      snap.fromView !== prevView
    ) {
      return;
    }

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setExitingLyricsGhost(null);
      return;
    }

    desktopFlippedThisCommitRef.current = true;

    const APPLE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
    const DURATION = 500;
    const launched: Animation[] = [];

    // 1. Shared-element FLIP morph for the persistent Album Cover (pure GPU transform-only for zero end-of-animation snap!)
    const coverEl = desktopCoverRef.current;
    if (coverEl && snap.coverRect && typeof coverEl.animate === "function") {
      const nextRect = coverEl.getBoundingClientRect();
      if (nextRect.width > 0 && nextRect.height > 0) {
        const dx =
          snap.coverRect.left + snap.coverRect.width / 2 - (nextRect.left + nextRect.width / 2);
        const dy =
          snap.coverRect.top + snap.coverRect.height / 2 - (nextRect.top + nextRect.height / 2);
        const sx = snap.coverRect.width / nextRect.width;
        const sy = snap.coverRect.height / nextRect.height;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5 || Math.abs(sx - 1) > 0.01) {
          launched.push(
            coverEl.animate(
              [
                {
                  transform: `translate3d(${dx.toFixed(3)}px, ${dy.toFixed(3)}px, 0) scale(${sx.toFixed(5)}, ${sy.toFixed(5)})`,
                },
                {
                  transform: "translate3d(0, 0, 0) scale(1, 1)",
                },
              ],
              { duration: DURATION, easing: APPLE_EASE }
            )
          );
        }
      }
    }

    // 2. Position-only FLIP glide for Track Title / Artist / Quality Meta (zero text scaling distortion!)
    const metaEl = desktopMetaRef.current;
    if (metaEl && snap.metaRect && typeof metaEl.animate === "function") {
      const nextRect = metaEl.getBoundingClientRect();
      if (nextRect.width > 0 && nextRect.height > 0) {
        const dx =
          snap.metaRect.left + snap.metaRect.width / 2 - (nextRect.left + nextRect.width / 2);
        const dy =
          snap.metaRect.top + snap.metaRect.height / 2 - (nextRect.top + nextRect.height / 2);
        const layoutMorph = snap.fromView === "lyrics" || effectiveDesktopView === "lyrics";
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          launched.push(
            metaEl.animate(
              [
                {
                  transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)`,
                  opacity: layoutMorph ? 0.72 : 1,
                },
                {
                  transform: "translate3d(0, 0, 0)",
                  opacity: 1,
                },
              ],
              { duration: DURATION, easing: APPLE_EASE }
            )
          );
        }
      }
    }

    // 3. Lyrics Panel continuity: FLIP glide between split <-> lyrics, directional unfurl from cover, receding ghost to cover
    const lyricsEl = desktopLyricsPanelRef.current;
    if (effectiveDesktopView === "cover") {
      if (snap.lyricsRect && (snap.fromView === "split" || snap.fromView === "lyrics")) {
        if (exitingGhostTimerRef.current !== null) {
          window.clearTimeout(exitingGhostTimerRef.current);
        }
        const hostRect = (desktopStageHostRef.current ?? desktopCanvasRef.current)?.getBoundingClientRect();
        const relLeft = hostRect ? snap.lyricsRect.left - hostRect.left : snap.lyricsRect.left;
        const relTop = hostRect ? snap.lyricsRect.top - hostRect.top : snap.lyricsRect.top;
        setExitingLyricsGhost({
          from: snap.fromView,
          style: {
            left: `${relLeft}px`,
            top: `${relTop}px`,
            width: `${snap.lyricsRect.width}px`,
            height: `${snap.lyricsRect.height}px`,
          },
        });
        exitingGhostTimerRef.current = window.setTimeout(() => {
          setExitingLyricsGhost(null);
          exitingGhostTimerRef.current = null;
        }, 290);
      }
    } else {
      if (exitingGhostTimerRef.current !== null) {
        window.clearTimeout(exitingGhostTimerRef.current);
        exitingGhostTimerRef.current = null;
      }
      setExitingLyricsGhost(null);

      if (lyricsEl && typeof lyricsEl.animate === "function") {
        if (snap.fromView === "cover") {
          // Entering from cover-only: slide in cleanly from right (split) or rise gently from below (lyrics)
          const enterFrom =
            effectiveDesktopView === "split"
              ? "translate3d(44px, 0, 0) scale(0.965)"
              : "translate3d(0, 32px, 0) scale(0.97)";
          launched.push(
            lyricsEl.animate(
              [
                { transform: enterFrom, opacity: 0 },
                { transform: "translate3d(0, 0, 0) scale(1)", opacity: 1 },
              ],
              { duration: 480, delay: 25, easing: APPLE_EASE, fill: "backwards" }
            )
          );
        } else if (snap.lyricsRect) {
          // Switching split <-> lyrics: same persistent panel glides seamlessly to new position without stretching text!
          const nextRect = lyricsEl.getBoundingClientRect();
          if (nextRect.width > 0 && nextRect.height > 0) {
            const dx =
              snap.lyricsRect.left +
              snap.lyricsRect.width / 2 -
              (nextRect.left + nextRect.width / 2);
            const dy =
              snap.lyricsRect.top +
              snap.lyricsRect.height / 2 -
              (nextRect.top + nextRect.height / 2);
            if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
              launched.push(
                lyricsEl.animate(
                  [
                    {
                      transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)`,
                      opacity: 0.86,
                    },
                    { transform: "translate3d(0, 0, 0)", opacity: 1 },
                  ],
                  { duration: 480, easing: APPLE_EASE }
                )
              );
            }
          }
        }
      }
    }

    desktopAnimsRef.current = launched;
  }, [effectiveDesktopView, file.id]);

  // Cleanup exiting ghost timers on unmount
  useEffect(() => {
    return () => {
      if (exitingGhostTimerRef.current !== null) {
        window.clearTimeout(exitingGhostTimerRef.current);
      }
      if (exitingMobileGhostTimerRef.current !== null) {
        window.clearTimeout(exitingMobileGhostTimerRef.current);
      }
    };
  }, []);

  // Mobile / Narrow-screen (< md) interruptible Apple FLIP choreography across 封面 <-> 歌词
  const handleSelectMobileTab = useCallback(
    (next: "cover" | "lyrics") => {
      if (next !== mobileTab) {
        const readRect = (el: HTMLElement | null): DOMRect | null => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 ? r : null;
        };
        mobileFlipSnapRef.current = {
          fromTab: mobileTab,
          trackId: file.id,
          coverRect: readRect(mobileCoverRef.current),
          metaRect: readRect(mobileMetaRef.current),
          lyricsRect: readRect(mobileLyricsPanelRef.current),
        };
      }
      setMobileTab(next);
    },
    [mobileTab, file.id]
  );

  useLayoutEffect(() => {
    const prevTab = prevMobileTabRef.current;
    prevMobileTabRef.current = mobileTab;
    const snap = mobileFlipSnapRef.current;
    mobileFlipSnapRef.current = null;

    for (const anim of mobileAnimsRef.current) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    mobileAnimsRef.current = [];

    if (!snap || snap.trackId !== file.id || snap.fromTab === mobileTab || prevTab === mobileTab) {
      return;
    }

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setExitingMobileLyricsGhost(null);
      return;
    }

    const APPLE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
    const DURATION = 460;
    const launched: Animation[] = [];

    // 1. Mobile shared-element cover morph (pure GPU transform-only for zero end-of-animation snap!)
    const coverEl = mobileCoverRef.current;
    if (coverEl && snap.coverRect && typeof coverEl.animate === "function") {
      const nextRect = coverEl.getBoundingClientRect();
      if (nextRect.width > 0 && nextRect.height > 0) {
        const dx =
          snap.coverRect.left + snap.coverRect.width / 2 - (nextRect.left + nextRect.width / 2);
        const dy =
          snap.coverRect.top + snap.coverRect.height / 2 - (nextRect.top + nextRect.height / 2);
        const sx = snap.coverRect.width / nextRect.width;
        const sy = snap.coverRect.height / nextRect.height;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5 || Math.abs(sx - 1) > 0.01) {
          launched.push(
            coverEl.animate(
              [
                {
                  transform: `translate3d(${dx.toFixed(3)}px, ${dy.toFixed(3)}px, 0) scale(${sx.toFixed(5)}, ${sy.toFixed(5)})`,
                },
                {
                  transform: "translate3d(0, 0, 0) scale(1, 1)",
                },
              ],
              { duration: DURATION, easing: APPLE_EASE }
            )
          );
        }
      }
    }

    // 2. Mobile position-only FLIP glide for Track Title / Artist Meta
    const metaEl = mobileMetaRef.current;
    if (metaEl && snap.metaRect && typeof metaEl.animate === "function") {
      const nextRect = metaEl.getBoundingClientRect();
      if (nextRect.width > 0 && nextRect.height > 0) {
        const dx =
          snap.metaRect.left + snap.metaRect.width / 2 - (nextRect.left + nextRect.width / 2);
        const dy =
          snap.metaRect.top + snap.metaRect.height / 2 - (nextRect.top + nextRect.height / 2);
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          launched.push(
            metaEl.animate(
              [
                { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)`, opacity: 0.72 },
                { transform: "translate3d(0, 0, 0)", opacity: 1 },
              ],
              { duration: DURATION, easing: APPLE_EASE }
            )
          );
        }
      }
    }

    // 3. Mobile lyrics rise on enter / smooth downward recede ghost on exit
    if (mobileTab === "cover") {
      if (snap.lyricsRect) {
        if (exitingMobileGhostTimerRef.current !== null) {
          window.clearTimeout(exitingMobileGhostTimerRef.current);
        }
        const hostRect = (mobileStageHostRef.current ?? mobileCanvasRef.current)?.getBoundingClientRect();
        const relLeft = hostRect ? snap.lyricsRect.left - hostRect.left : snap.lyricsRect.left;
        const relTop = hostRect ? snap.lyricsRect.top - hostRect.top : snap.lyricsRect.top;
        setExitingMobileLyricsGhost({
          style: {
            left: `${relLeft}px`,
            top: `${relTop}px`,
            width: `${snap.lyricsRect.width}px`,
            height: `${snap.lyricsRect.height}px`,
          },
        });
        exitingMobileGhostTimerRef.current = window.setTimeout(() => {
          setExitingMobileLyricsGhost(null);
          exitingMobileGhostTimerRef.current = null;
        }, 290);
      }
    } else {
      if (exitingMobileGhostTimerRef.current !== null) {
        window.clearTimeout(exitingMobileGhostTimerRef.current);
        exitingMobileGhostTimerRef.current = null;
      }
      setExitingMobileLyricsGhost(null);
      const lyrEl = mobileLyricsPanelRef.current;
      if (lyrEl && typeof lyrEl.animate === "function") {
        launched.push(
          lyrEl.animate(
            [
              { transform: "translate3d(0, 32px, 0) scale(0.975)", opacity: 0 },
              { transform: "translate3d(0, 0, 0) scale(1)", opacity: 1 },
            ],
            { duration: 440, delay: 25, easing: APPLE_EASE, fill: "backwards" }
          )
        );
      }
    }

    mobileAnimsRef.current = launched;
  }, [mobileTab, file.id]);

  // Subtle, high-opacity directional track-switch glide (NEVER blanks the stage to dark!)
  useLayoutEffect(() => {
    const prevIdx = prevTrackIdxRef.current;
    prevTrackIdxRef.current = currentTrackIdx;
    if (prevAnimatedTrackIdRef.current === file.id) return;
    prevAnimatedTrackIdRef.current = file.id;

    let dir = trackSwitchDirRef.current;
    trackSwitchDirRef.current = 0;
    if (dir === 0 && prevIdx >= 0 && currentTrackIdx >= 0 && Math.abs(currentTrackIdx - prevIdx) === 1) {
      dir = currentTrackIdx > prevIdx ? 1 : -1;
    }

    for (const anim of trackAnimsRef.current) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    trackAnimsRef.current = [];

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) return;

    const APPLE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
    const offsetX = dir === 0 ? 0 : dir * 16;
    const launched: Animation[] = [];

    const animateStageNodes = (
      cover: HTMLElement | null,
      metaEl: HTMLElement | null,
      lyricsEl: HTMLElement | null,
      skipCoverAndMeta: boolean
    ) => {
      if (!skipCoverAndMeta) {
        if (cover && typeof cover.animate === "function" && cover.getBoundingClientRect().width > 0) {
          launched.push(
            cover.animate(
              [
                { transform: `translate3d(${offsetX}px, 0, 0) scale(0.985)`, opacity: 0.88 },
                { transform: "translate3d(0, 0, 0) scale(1)", opacity: 1 },
              ],
              { duration: 320, easing: APPLE_EASE }
            )
          );
        }
        if (metaEl && typeof metaEl.animate === "function" && metaEl.getBoundingClientRect().width > 0) {
          launched.push(
            metaEl.animate(
              [
                { transform: `translate3d(${Math.round(offsetX * 0.6)}px, 0, 0)`, opacity: 0.55 },
                { transform: "translate3d(0, 0, 0)", opacity: 1 },
              ],
              { duration: 260, easing: APPLE_EASE }
            )
          );
        }
      }
      if (
        !skipCoverAndMeta &&
        !metaLoading &&
        parsedLyricsRef.current.mode !== "empty" &&
        lyricsEl &&
        typeof lyricsEl.animate === "function" &&
        lyricsEl.getBoundingClientRect().width > 0
      ) {
        launched.push(
          lyricsEl.animate(
            [
              { transform: `translate3d(${Math.round(offsetX * 0.4)}px, 4px, 0)`, opacity: 0.55 },
              { transform: "translate3d(0, 0, 0)", opacity: 1 },
            ],
            { duration: 280, easing: APPLE_EASE }
          )
        );
      }
    };

    animateStageNodes(
      desktopCoverRef.current,
      desktopMetaRef.current,
      desktopLyricsPanelRef.current,
      desktopFlippedThisCommitRef.current
    );
    animateStageNodes(mobileCoverRef.current, mobileMetaRef.current, mobileLyricsPanelRef.current, false);
    trackAnimsRef.current = launched;
  }, [file.id, currentTrackIdx, metaLoading]);

  // When switching desktop view into split or lyrics mode, snap active cue / lead-in into center cleanly
  useEffect(() => {
    if (effectiveDesktopView === "cover") return;
    const raf = window.requestAnimationFrame(() => {
      if (activeLeadInBeforeCue >= 0) {
        scrollSelectorIntoCenter(`[data-leadin-before="${activeLeadInBeforeCue}"]`, "auto");
      } else if (activeCueIdx >= 0) {
        scrollActiveCueIntoCenter(activeCueIdx, "auto");
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [effectiveDesktopView, activeLeadInBeforeCue, activeCueIdx, scrollSelectorIntoCenter, scrollActiveCueIntoCenter]);

  const renderLeadInDots = (state: ActiveLeadInState, compact = false) => {
    const dotSize = compact ? "w-2 h-2" : "w-2.5 h-2.5";
    return (
      <div
        className="inline-flex items-center gap-2 transition-opacity duration-150"
        style={{ opacity: state.exitOpacity }}
        aria-label={
          state.window.kind === "intro" ? t("music.introCountdown") : t("music.interludeCountdown")
        }
      >
        {state.dots.map((fill, di) => {
          if (state.phase === "waiting") {
            return (
              <span
                key={di}
                data-leadin-dot={di}
                data-filled="false"
                className={`${dotSize} rounded-full bg-emerald-400/80 rv-leadin-dot-wait`}
                style={{ animationDelay: `${di * 260}ms` }}
              />
            );
          }
          const lit = fill >= 0.5;
          const opacity = 0.22 + fill * 0.78;
          const scale = 0.82 + fill * 0.34;
          return (
            <span
              key={di}
              data-leadin-dot={di}
              data-filled={lit ? "true" : "false"}
              className={`${dotSize} rounded-full bg-emerald-400 transition-shadow duration-150 ${
                lit ? "shadow-[0_0_10px_rgba(52,211,153,0.65)]" : ""
              }`}
              style={{
                opacity,
                transform: `scale(${scale.toFixed(3)})`,
              }}
            />
          );
        })}
      </div>
    );
  };

  const renderLyricsContent = (isMobilePane: boolean, theaterCentered = false) => {
    if (metaLoading && parsedLyrics.mode === "empty") {
      if (!showLyricsSpinner) {
        return <div className="h-full" aria-hidden="true" />;
      }
      return (
        <div className="rv-apple-fade-up h-full flex flex-col items-center justify-center gap-2 text-zinc-500 text-xs">
          <Loader2 className="w-5 h-5 animate-spin text-emerald-400" />
          <span>{t("music.parsingMeta")}</span>
        </div>
      );
    }

    if (parsedLyrics.mode === "empty") {
      return (
        <div
          data-testid={isMobilePane ? "mobile-lyrics-empty" : "desktop-lyrics-empty"}
          className="h-full flex flex-col items-center justify-center text-center px-6 gap-2.5"
        >
          <div className="w-12 h-12 rounded-2xl bg-zinc-900/80 border border-zinc-800 flex items-center justify-center text-zinc-500">
            <AlignLeft className="w-5 h-5" />
          </div>
          <div className="text-sm font-medium text-zinc-300">{t("music.noLyrics")}</div>
          <p className="text-xs text-zinc-500 max-w-xs leading-relaxed">
            {t("music.noLyricsHintPrefix")}
            <span className="font-mono text-zinc-400">.lrc</span>
            {t("music.noLyricsHintSuffix")}
          </p>
        </div>
      );
    }

    if (parsedLyrics.mode === "plain") {
      return (
        <div
          ref={isMobilePane ? mobileLyricsScrollRef : desktopLyricsScrollRef}
          data-testid={isMobilePane ? "mobile-lyrics-panel" : "desktop-lyrics-panel"}
          className="h-full overflow-y-auto overscroll-contain touch-pan-y px-4 sm:px-8 py-6 text-center"
        >
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 mb-5 rounded-full bg-zinc-900/80 border border-zinc-800 text-[11px] text-zinc-400">
            {t("music.plainLyricsHeader")}
          </div>
          <div className="space-y-3 pb-12">
            {parsedLyrics.plainLines.map((line, i) => (
              <p key={i} className="text-sm sm:text-[15px] text-zinc-200 leading-relaxed">
                {line}
              </p>
            ))}
          </div>
        </div>
      );
    }

    return (
      <div className="relative h-full min-h-0 flex flex-col">
        <div
          ref={isMobilePane ? mobileLyricsScrollRef : desktopLyricsScrollRef}
          data-testid={isMobilePane ? "mobile-lyrics-panel" : "desktop-lyrics-panel"}
          onWheel={markUserScrollingLyrics}
          onTouchStart={markUserScrollingLyrics}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain touch-pan-y px-3 sm:px-6 py-[32%] sm:py-[36%] scroll-smooth [mask-image:linear-gradient(to_bottom,transparent_0%,black_12%,black_88%,transparent_100%)]"
        >
          <div className={`space-y-1.5 sm:space-y-2 ${theaterCentered ? "max-w-2xl" : "max-w-xl"} mx-auto`}>
            {parsedLyrics.cues.map((cue, idx) => {
              const hasLeadWindow = leadInWindowByBeforeCue.has(idx);
              const isLeadActive = activeLeadIn !== null && activeLeadIn.window.beforeCueIdx === idx;
              const isActive = idx === activeCueIdx && activeLeadIn === null;
              const isPast =
                activeLeadIn !== null
                  ? idx < activeLeadIn.window.beforeCueIdx
                  : activeCueIdx >= 0 && idx < activeCueIdx;
              return (
                <React.Fragment key={cue.id}>
                  {hasLeadWindow && (
                    <div
                      data-testid={
                        isLeadActive
                          ? isMobilePane
                            ? "mobile-lyric-leadin"
                            : "desktop-lyric-leadin"
                          : undefined
                      }
                      data-leadin-before={idx}
                      data-leadin-active={isLeadActive ? "true" : "false"}
                      data-leadin-phase={isLeadActive ? activeLeadIn.phase : "idle"}
                      className={`grid transition-[grid-template-rows,opacity,margin] duration-300 ease-out ${
                        isLeadActive
                          ? "grid-rows-[1fr] opacity-100 my-1"
                          : "grid-rows-[0fr] opacity-0 my-0 pointer-events-none"
                      }`}
                    >
                      <div className="overflow-hidden">
                        <div
                          className={`px-3.5 py-2.5 flex items-center ${
                            theaterCentered ? "justify-center" : "justify-center md:justify-start"
                          }`}
                        >
                          {isLeadActive && renderLeadInDots(activeLeadIn)}
                        </div>
                      </div>
                    </div>
                  )}
                  <button
                    type="button"
                    data-lyric-cue={idx}
                    data-active={isActive ? "true" : "false"}
                    onClick={() => handleClickLyricCue(cue)}
                    className={`group w-full rounded-xl px-3.5 py-2.5 sm:py-2.5 transition-all duration-300 cursor-pointer flex flex-col gap-1 ${
                      theaterCentered
                        ? "text-center items-center"
                        : "text-center md:text-left items-center md:items-start"
                    } ${
                      isActive
                        ? "bg-emerald-500/10 text-emerald-300 scale-[1.01]"
                        : isPast
                          ? "text-zinc-500 hover:text-zinc-300 hover:bg-zinc-900/50"
                          : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/50"
                    }`}
                  >
                    <div
                      className={`w-full flex items-baseline gap-3 ${
                        theaterCentered ? "justify-center" : "justify-center md:justify-between"
                      }`}
                    >
                      <span
                        className={`leading-relaxed break-words transition-all duration-300 ${
                          isActive
                            ? theaterCentered
                              ? "text-xl lg:text-2xl font-semibold text-emerald-300"
                              : "text-base sm:text-lg font-semibold text-emerald-300"
                            : theaterCentered
                              ? "text-base font-normal"
                              : "text-sm sm:text-[15px] font-normal"
                        }`}
                      >
                        {isActive && parsedLyrics.enhanced && cue.words && cue.words.length > 0 ? (
                          cue.words.map((w, wi) => (
                            <span
                              key={wi}
                              className={
                                wi <= activeWordIdx
                                  ? "text-emerald-300"
                                  : "text-emerald-300/50"
                              }
                            >
                              {w.text}{" "}
                            </span>
                          ))
                        ) : (
                          cue.text
                        )}
                      </span>
                      {!theaterCentered && (
                        <span className="hidden md:inline shrink-0 font-mono text-[10px] text-zinc-500 opacity-0 group-hover:opacity-100 transition">
                          {formatClock(cue.time)}
                        </span>
                      )}
                    </div>
                    {cue.translations.map((tr, ti) => (
                      <span
                        key={ti}
                        className={`leading-snug break-words ${
                          theaterCentered ? "text-sm" : "text-xs sm:text-[13px]"
                        } ${isActive ? "text-emerald-200/85" : "text-zinc-500"}`}
                      >
                        {tr}
                      </span>
                    ))}
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        </div>

        {userScrollingLyrics && (activeCueIdx >= 0 || activeLeadInBeforeCue >= 0) && (
          <button
            type="button"
            onClick={() => {
              setUserScrollingLyrics(false);
              if (activeLeadInBeforeCue >= 0) {
                scrollSelectorIntoCenter(`[data-leadin-before="${activeLeadInBeforeCue}"]`, "smooth");
              } else {
                scrollActiveCueIntoCenter(activeCueIdx, "smooth");
              }
            }}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 px-3 py-1.5 rounded-full text-xs font-medium bg-zinc-900/90 border border-emerald-500/40 text-emerald-300 shadow-lg backdrop-blur-md hover:bg-zinc-800 transition cursor-pointer"
          >
            {t("music.backToCurrentLyric")}
          </button>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="music-player"
      className="@container relative w-full h-full flex flex-col overflow-hidden select-none overscroll-contain"
    >
      {/* Hidden native HTML5 Audio element (loop attribute ensures gapless native single-loop even in lock screen) */}
      <audio
        ref={audioRef}
        src={streamUrl}
        autoPlay
        loop={playMode === "single-loop"}
        preload="auto"
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onWaiting={() => setIsBuffering(true)}
        onPlaying={() => {
          setIsBuffering(false);
          setIsPlaying(true);
        }}
        onCanPlay={() => setIsBuffering(false)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
          e.currentTarget.defaultPlaybackRate = playbackRateRef.current;
          if (Math.abs(e.currentTarget.playbackRate - playbackRateRef.current) > 0.005) {
            e.currentTarget.playbackRate = playbackRateRef.current;
          }
          e.currentTarget.volume = volume;
          e.currentTarget.muted = muted;
        }}
        onRateChange={(e) => {
          const actual = Math.round(e.currentTarget.playbackRate * 100) / 100;
          if (
            Number.isFinite(actual) &&
            actual > 0 &&
            Math.abs(actual - playbackRateRef.current) > 0.005
          ) {
            onPlaybackRateChange(actual);
          }
        }}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onTimeUpdate={(e) => {
          const t = e.currentTarget.currentTime;
          setCurrentTime(t);
          syncLyricsToTime(t, false);
        }}
        onSeeked={(e) => {
          const t = e.currentTarget.currentTime;
          setCurrentTime(t);
          syncLyricsToTime(t, true);
        }}
        onEnded={handleTrackEnded}
      />

      {/* Permanent Dual-Slot A/B Ambient Blurred Backdrop (true GPU crossfade, ZERO black flash on track switch!) */}
      <div
        aria-hidden="true"
        data-testid="music-ambient-backdrop"
        className="pointer-events-none absolute inset-0 overflow-hidden"
      >
        {[0, 1].map((slotIdx) => {
          const url = ambientSlots[slotIdx];
          if (!url) return null;
          const isActive = activeAmbientSlot === slotIdx;
          return (
            <img
              key={slotIdx}
              crossOrigin="anonymous"
              data-ambient-slot={slotIdx}
              src={url}
              alt=""
              onLoad={() => {
                if (effectiveCoverUrlRef.current === url) {
                  setActiveAmbientSlot(slotIdx as 0 | 1);
                }
              }}
              className={`absolute inset-0 w-full h-full object-cover scale-125 blur-3xl transition-opacity duration-700 ease-out will-change-[opacity] ${
                isActive ? "opacity-20" : "opacity-0"
              }`}
            />
          );
        })}
        <div className="absolute inset-0 bg-gradient-to-b from-zinc-950/65 via-zinc-950/75 to-zinc-950/95" />
      </div>

      {/* ================= MOBILE / NARROW LAYOUT (< md) ================= */}
      <div className="relative z-10 flex-1 min-h-0 flex flex-col md:hidden">
        {/* Mobile / Narrow Top Icon-Only Switcher Pill: Cover / Lyrics (matches Desktop icon pill) */}
        <div className="shrink-0 pt-3 pb-1 px-4 flex items-center justify-center">
          <div
            role="tablist"
            aria-label={t("music.viewSwitchAria")}
            className="relative inline-flex items-center p-0.5 rounded-full bg-zinc-900/85 border border-zinc-800/90 shadow-sm backdrop-blur-sm"
          >
            <span
              aria-hidden="true"
              data-testid="mobile-view-pill-thumb"
              className="pointer-events-none absolute top-0.5 left-0.5 w-9 h-7 rounded-full bg-emerald-500/20 border border-emerald-500/35 shadow-xs transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
              style={{
                transform: `translate3d(${mobileTab === "cover" ? 0 : 100}%, 0, 0)`,
              }}
            />
            <button
              type="button"
              role="tab"
              aria-label={t("music.cover")}
              title={t("music.cover")}
              aria-selected={mobileTab === "cover"}
              onClick={() => handleSelectMobileTab("cover")}
              className={`relative z-10 w-9 h-7 rounded-full transition-colors duration-200 active:scale-95 cursor-pointer inline-flex items-center justify-center ${
                mobileTab === "cover"
                  ? "text-emerald-300"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Disc3 className="w-4 h-4" />
            </button>
            <button
              type="button"
              role="tab"
              aria-label={t("music.lyrics")}
              title={t("music.lyrics")}
              aria-selected={mobileTab === "lyrics"}
              onClick={() => handleSelectMobileTab("lyrics")}
              className={`relative z-10 w-9 h-7 rounded-full transition-colors duration-200 active:scale-95 cursor-pointer inline-flex items-center justify-center ${
                mobileTab === "lyrics"
                  ? "text-emerald-300"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <AlignLeft className="w-4 h-4" />
              {hasLyrics && (
                <span className="absolute top-1 right-1.5 w-1.5 h-1.5 rounded-full bg-emerald-400" />
              )}
            </button>
          </div>
        </div>

        {/* Unified Persistent Mobile/Narrow Stage (ghost sits in overflow-hidden host sibling -> never triggers transient scrollbar!) */}
        <div
          ref={mobileStageHostRef}
          className="relative flex-1 min-h-0 flex flex-col overflow-hidden"
        >
          <div
            ref={mobileCanvasRef}
            className={
              mobileTab === "cover"
                ? "relative z-10 flex-1 min-h-0 flex flex-col items-center gap-4 sm:gap-5 px-5 py-3 overflow-y-auto overflow-x-hidden overscroll-contain"
                : "relative z-10 flex-1 min-h-0 flex flex-col"
            }
          >
          {/* Persistent Mobile Hero Group (Cover + Metadata) */}
          <div
            onClick={mobileTab === "lyrics" ? () => handleSelectMobileTab("cover") : undefined}
            className={
              mobileTab === "cover"
                ? `relative z-10 w-full flex flex-col items-center gap-3 sm:gap-4 shrink-0 ${
                    hasLyrics ? "mt-auto" : "my-auto"
                  }`
                : "relative z-10 shrink-0 mx-4 mt-1 mb-1 px-3 py-2 rounded-xl bg-zinc-900/60 border border-zinc-800/70 flex items-center gap-2.5 text-left cursor-pointer transition-colors duration-200 active:scale-[0.99]"
            }
          >
            {/* Single Persistent Mobile Cover Frame — FLIP-morphs smoothly between hero & compact header! */}
            <div
              ref={mobileCoverRef}
              data-testid="mobile-cover-frame"
              role="button"
              tabIndex={0}
              aria-label={mobileTab === "cover" ? t("music.tapForFullLyrics") : t("music.backToCover")}
              onClick={(e) => {
                e.stopPropagation();
                handleSelectMobileTab(mobileTab === "cover" ? "lyrics" : "cover");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  handleSelectMobileTab(mobileTab === "cover" ? "lyrics" : "cover");
                }
              }}
              style={getAdaptiveCoverFrameStyle(
                mobileTab === "cover" ? "mobile-cover" : "mobile-mini"
              )}
              className={`group relative overflow-hidden flex items-center justify-center shrink-0 cursor-pointer will-change-transform ${
                mobileTab === "lyrics" ? "rounded-[10px] shadow-md" : "rounded-2xl shadow-2xl"
              } ${
                hasVisibleCoverArtwork
                  ? "bg-transparent"
                  : "border border-zinc-800/90 bg-zinc-900/90"
              }`}
            >
              {coverImages ?? (
                metaLoading ? (
                  <div className="w-full h-full bg-zinc-900/90" />
                ) : (
                  <div className="rv-apple-fade-up w-full h-full bg-gradient-to-br from-emerald-500/20 via-teal-500/10 to-zinc-900 flex items-center justify-center">
                    {mobileTab === "lyrics" ? (
                      <Music className="w-4 h-4 text-emerald-400" />
                    ) : (
                      <Disc3
                        className={`w-20 h-20 text-emerald-400/80 ${
                          isPlaying ? "animate-[spin_14s_linear_infinite]" : ""
                        }`}
                      />
                    )}
                  </div>
                )
              )}
            </div>

            {/* Single Persistent Mobile Title / Artist / Quality Meta */}
            <div
              ref={mobileMetaRef}
              data-testid="mobile-track-meta"
              className={
                mobileTab === "cover"
                  ? "w-full max-w-sm text-center space-y-1.5 shrink-0 will-change-transform"
                  : "min-w-0 flex-1 flex items-center justify-between gap-2 will-change-transform"
              }
            >
              <div className={mobileTab === "lyrics" ? "min-w-0 flex-1" : "space-y-1.5"}>
                <h2
                  className={
                    mobileTab === "lyrics"
                      ? "text-xs font-medium text-zinc-100 truncate"
                      : "text-base font-semibold text-zinc-100 line-clamp-2 leading-snug break-words"
                  }
                >
                  {displayTitle}
                </h2>
                <p
                  className={
                    mobileTab === "lyrics"
                      ? "text-[11px] text-zinc-500 truncate"
                      : "text-xs text-zinc-400 truncate"
                  }
                >
                  {displayArtist || t("music.unknownArtist")}
                  {mobileTab === "cover" && displayAlbum ? ` · ${displayAlbum}` : ""}
                  {mobileTab === "lyrics" && meta?.lyrics_file_name
                    ? ` · ${meta.lyrics_file_name}`
                    : ""}
                </p>
              </div>

              {mobileTab === "lyrics" ? (
                <span className="text-[10px] text-emerald-400 shrink-0">{t("music.backToCover")}</span>
              ) : (
                <div className="flex items-center justify-center flex-wrap gap-1.5 pt-0.5">
                  {qualityBadge && (
                    <span className="px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/25 text-[10px] font-mono text-emerald-300">
                      {qualityBadge}
                    </span>
                  )}
                  {!qualityBadge && (
                    <span className="px-2 py-0.5 rounded-md bg-zinc-900/80 border border-zinc-800 text-[10px] text-zinc-400">
                      {formatBytes(file.size)}
                    </span>
                  )}
                  {meta?.lyrics_source === "lrc_file" && (
                    <span className="px-2 py-0.5 rounded-md bg-zinc-900/80 border border-zinc-800 text-[10px] text-zinc-400">
                      {t("music.externalLrc")}
                    </span>
                  )}
                  {meta?.lyrics_source === "embedded" && (
                    <span className="px-2 py-0.5 rounded-md bg-zinc-900/80 border border-zinc-800 text-[10px] text-zinc-400">
                      {t("music.embeddedLyrics")}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          {mobileTab === "cover" ? (
            /* Unified sleek single-line lyric / countdown capsule matching Desktop Cover mode! */
            hasLyrics ? (
              <button
                type="button"
                data-testid="mobile-mini-lyrics"
                onClick={() => handleSelectMobileTab("lyrics")}
                title={t("music.expandLyrics")}
                className="rv-apple-fade-up relative z-10 mb-auto max-w-full sm:max-w-lg px-4 py-2 rounded-full bg-zinc-900/55 border border-zinc-800/70 hover:border-emerald-500/35 text-xs text-emerald-300/95 transition cursor-pointer inline-flex items-center justify-center gap-2.5 shrink-0"
              >
                {parsedLyrics.mode === "synced" && activeLeadIn ? (
                  <>
                    <span
                      data-testid="mobile-mini-leadin"
                      data-leadin-phase={activeLeadIn.phase}
                      className="inline-flex items-center shrink-0"
                    >
                      {renderLeadInDots(activeLeadIn, true)}
                    </span>
                    <span className="text-zinc-400 truncate max-w-[230px] sm:max-w-[300px]">
                      {parsedLyrics.cues[activeLeadIn.window.beforeCueIdx]?.text ??
                        t("music.aboutToSing")}
                    </span>
                  </>
                ) : parsedLyrics.mode === "synced" ? (
                  <span className="truncate max-w-[280px] sm:max-w-[380px]">
                    {activeCue?.text ?? nextCue?.text ?? t("music.clickViewLyrics")}
                  </span>
                ) : (
                  <span className="truncate max-w-[280px] sm:max-w-[380px] text-zinc-300">
                    {parsedLyrics.plainLines[0] ?? t("music.clickViewPlainLyrics")}
                  </span>
                )}
              </button>
            ) : null
          ) : (
            <div ref={mobileLyricsPanelRef} className="relative z-10 flex-1 min-h-0 will-change-transform">
              {renderLyricsContent(true)}
            </div>
          )}

          {/* Smooth downward receding ghost hosted outside scroll container so it NEVER spawns a scrollbar */}
          </div>
          {exitingMobileLyricsGhost && (
            <div
              aria-hidden="true"
              style={exitingMobileLyricsGhost.style}
              className="pointer-events-none absolute z-0 rounded-2xl bg-zinc-900/20 rv-lyrics-exit-down"
            />
          )}
        </div>
      </div>

      {/* ================= DESKTOP LAYOUT (>= md) ================= */}
      <div
        data-testid="desktop-music-stage"
        data-desktop-view={effectiveDesktopView}
        className="relative z-10 hidden md:flex flex-1 min-h-0 flex-col w-full"
      >
        {/* Desktop 3-way Icon-Only View Switcher with Apple-style Sliding Liquid Thumb */}
        <div className="shrink-0 pt-3 pb-1 px-6 flex items-center justify-center">
          <div
            role="tablist"
            aria-label={t("music.desktopViewSwitchAria")}
            className="relative inline-flex items-center p-0.5 rounded-full bg-zinc-900/85 border border-zinc-800/90 shadow-sm backdrop-blur-sm"
          >
            <span
              aria-hidden="true"
              data-testid="desktop-view-pill-thumb"
              className="pointer-events-none absolute top-0.5 left-0.5 w-9 h-7 rounded-full bg-emerald-500/20 border border-emerald-500/35 shadow-xs transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
              style={{
                transform: `translate3d(${
                  effectiveDesktopView === "cover"
                    ? 0
                    : effectiveDesktopView === "split"
                      ? 100
                      : 200
                }%, 0, 0)`,
              }}
            />
            <button
              type="button"
              role="tab"
              aria-label={t("music.coverOnly")}
              title={t("music.coverOnly")}
              aria-selected={effectiveDesktopView === "cover"}
              onClick={() => handleSelectDesktopView("cover")}
              className={`relative z-10 w-9 h-7 rounded-full transition-colors duration-200 active:scale-95 cursor-pointer inline-flex items-center justify-center ${
                effectiveDesktopView === "cover"
                  ? "text-emerald-300"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Disc3 className="w-4 h-4" />
            </button>
            <button
              type="button"
              role="tab"
              aria-label={t("music.coverAndLyrics")}
              title={t("music.coverAndLyrics")}
              aria-selected={effectiveDesktopView === "split"}
              onClick={() => handleSelectDesktopView("split")}
              className={`relative z-10 w-9 h-7 rounded-full transition-colors duration-200 active:scale-95 cursor-pointer inline-flex items-center justify-center ${
                effectiveDesktopView === "split"
                  ? "text-emerald-300"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Columns2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              role="tab"
              aria-label={t("music.lyricsOnly")}
              title={t("music.lyricsOnly")}
              aria-selected={effectiveDesktopView === "lyrics"}
              onClick={() => handleSelectDesktopView("lyrics")}
              className={`relative z-10 w-9 h-7 rounded-full transition-colors duration-200 active:scale-95 cursor-pointer inline-flex items-center justify-center ${
                effectiveDesktopView === "lyrics"
                  ? "text-emerald-300"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <AlignLeft className="w-4 h-4" />
              {hasLyrics && (
                <span className="absolute top-1 right-1.5 w-1.5 h-1.5 rounded-full bg-emerald-400" />
              )}
            </button>
          </div>
        </div>

        {/* Unified Persistent Desktop Stage (ghost sits in overflow-hidden host sibling -> ZERO transient scrollbar shift on Lyrics -> Cover!) */}
        <div
          ref={desktopStageHostRef}
          className="relative flex-1 min-h-0 flex flex-col overflow-hidden"
        >
          <div
            ref={desktopCanvasRef}
            data-testid="desktop-music-canvas"
            className={
              effectiveDesktopView === "cover"
                ? "relative z-10 flex-1 min-h-0 flex flex-col items-center px-6 py-4 gap-5 overflow-y-auto overflow-x-hidden overscroll-contain"
                : effectiveDesktopView === "lyrics"
                  ? "relative z-10 flex-1 min-h-0 flex flex-col w-full max-w-3xl mx-auto px-6 pt-2 pb-4 gap-3"
                  : "relative z-10 flex-1 min-h-0 flex w-full max-w-5xl mx-auto px-6 lg:px-10 py-4 gap-8 lg:gap-12 items-center"
            }
          >
          {/* Persistent Hero Group (Album Cover + Track Metadata) */}
          <div
            className={
              effectiveDesktopView === "cover"
                ? "relative z-10 my-auto flex flex-col items-center text-center gap-5 shrink-0 w-full max-w-xl"
                : effectiveDesktopView === "lyrics"
                  ? "relative z-10 shrink-0 flex items-center gap-3 px-4 py-2 rounded-2xl bg-zinc-900/45 border border-zinc-800/65 backdrop-blur-sm transition-colors duration-300"
                  : "relative z-10 w-[44%] max-w-[380px] shrink-0 flex flex-col items-center text-center gap-4"
            }
          >
            {/* Single Persistent Cover Frame — FLIP-morphs smoothly across all 3 views */}
            <div
              ref={desktopCoverRef}
              data-testid="desktop-cover-frame"
              role={effectiveDesktopView === "lyrics" ? "button" : undefined}
              tabIndex={effectiveDesktopView === "lyrics" ? 0 : undefined}
              title={effectiveDesktopView === "lyrics" ? t("music.switchToSplit") : undefined}
              onClick={
                effectiveDesktopView === "lyrics"
                  ? () => handleSelectDesktopView("split")
                  : undefined
              }
              onKeyDown={
                effectiveDesktopView === "lyrics"
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleSelectDesktopView("split");
                      }
                    }
                  : undefined
              }
              style={getAdaptiveCoverFrameStyle(
                effectiveDesktopView === "cover"
                  ? "desktop-cover"
                  : effectiveDesktopView === "lyrics"
                    ? "desktop-mini"
                    : "desktop-split"
              )}
              className={`relative overflow-hidden flex items-center justify-center shrink-0 will-change-transform ${
                effectiveDesktopView === "lyrics"
                  ? "rounded-xl shadow-md cursor-pointer hover:ring-emerald-500/45"
                  : "rounded-2xl shadow-2xl"
              } ${
                hasVisibleCoverArtwork
                  ? "bg-transparent"
                  : "border border-zinc-800/90 bg-zinc-900/90"
              }`}
            >
              {coverImages ?? (
                metaLoading ? (
                  <div className="w-full h-full bg-zinc-900/90" />
                ) : (
                  <div className="rv-apple-fade-up w-full h-full bg-gradient-to-br from-emerald-500/20 via-teal-500/10 to-zinc-900 flex items-center justify-center">
                    {effectiveDesktopView === "lyrics" ? (
                      <Music className="w-4 h-4 text-emerald-400" />
                    ) : (
                      <Disc3
                        className={`${
                          effectiveDesktopView === "cover" ? "w-28 h-28" : "w-24 h-24"
                        } text-emerald-400/80 ${
                          isPlaying ? "animate-[spin_14s_linear_infinite]" : ""
                        }`}
                      />
                    )}
                  </div>
                )
              )}
            </div>

            {/* Single Persistent Track Metadata — FLIP-glides cleanly without stretching text */}
            <div
              ref={desktopMetaRef}
              className={
                effectiveDesktopView === "lyrics"
                  ? "min-w-0 flex-1 flex items-center justify-between gap-3 text-left will-change-transform"
                  : effectiveDesktopView === "cover"
                    ? "w-full max-w-md text-center space-y-1.5 shrink-0 will-change-transform"
                    : "w-full text-center space-y-1.5 shrink-0 will-change-transform"
              }
            >
              <div className={effectiveDesktopView === "lyrics" ? "min-w-0 flex-1" : "space-y-1.5"}>
                <h2
                  data-testid="music-track-title"
                  className={
                    effectiveDesktopView === "lyrics"
                      ? "text-sm font-semibold text-zinc-100 truncate"
                      : effectiveDesktopView === "cover"
                        ? "text-xl font-semibold text-zinc-100 line-clamp-2 leading-snug break-words"
                        : "text-lg font-semibold text-zinc-100 line-clamp-2 leading-snug break-words"
                  }
                  title={displayTitle}
                >
                  {displayTitle}
                </h2>
                <p
                  className={`${
                    effectiveDesktopView === "cover" ? "text-sm" : "text-xs"
                  } text-zinc-400 truncate`}
                >
                  {displayArtist || t("music.unknownArtist")}
                  {displayAlbum ? ` · ${displayAlbum}` : ""}
                </p>
              </div>

              <div
                className={
                  effectiveDesktopView === "lyrics"
                    ? "shrink-0 flex items-center gap-1.5"
                    : "flex items-center justify-center flex-wrap gap-1.5 pt-1"
                }
              >
                {qualityBadge && (
                  <span
                    data-testid="music-quality-badge"
                    className="px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/25 text-[11px] font-mono text-emerald-300"
                  >
                    {qualityBadge}
                  </span>
                )}
                {!qualityBadge && effectiveDesktopView === "cover" && (
                  <span className="px-2.5 py-0.5 rounded-md bg-zinc-900/80 border border-zinc-800 text-[11px] text-zinc-400">
                    {formatBytes(file.size)}
                  </span>
                )}
                {effectiveDesktopView !== "lyrics" && meta?.lyrics_source === "lrc_file" && (
                  <span className="px-2 py-0.5 rounded-md bg-zinc-900/80 border border-zinc-800 text-[11px] text-zinc-400">
                    {meta.lyrics_file_name ?? t("music.externalLrc")}
                  </span>
                )}
                {effectiveDesktopView !== "lyrics" && meta?.lyrics_source === "embedded" && (
                  <span className="px-2 py-0.5 rounded-md bg-zinc-900/80 border border-zinc-800 text-[11px] text-zinc-400">
                    {t("music.embeddedLyrics")}
                  </span>
                )}
              </div>
            </div>

            {/* Subtle live 1-line lyric / countdown strip when cover-only is chosen on a track with lyrics */}
            {effectiveDesktopView === "cover" && hasLyrics && (
              <button
                type="button"
                data-testid="desktop-cover-mini-lyric"
                onClick={() => handleSelectDesktopView("split")}
                title={t("music.expandLyrics")}
                className="rv-apple-fade-up max-w-lg px-4 py-2 rounded-full bg-zinc-900/55 border border-zinc-800/70 hover:border-emerald-500/35 text-xs text-emerald-300/95 transition cursor-pointer inline-flex items-center gap-2.5 shrink-0"
              >
                {parsedLyrics.mode === "synced" && activeLeadIn ? (
                  <>
                    {renderLeadInDots(activeLeadIn, true)}
                    <span className="text-zinc-400 truncate max-w-[300px]">
                      {parsedLyrics.cues[activeLeadIn.window.beforeCueIdx]?.text ??
                        t("music.aboutToSing")}
                    </span>
                  </>
                ) : parsedLyrics.mode === "synced" ? (
                  <span className="truncate max-w-[380px]">
                    {activeCue?.text ?? nextCue?.text ?? t("music.clickViewLyrics")}
                  </span>
                ) : (
                  <span className="truncate max-w-[380px] text-zinc-300">
                    {parsedLyrics.plainLines[0] ?? t("music.clickViewPlainLyrics")}
                  </span>
                )}
              </button>
            )}
          </div>

          {/* Single Persistent Lyrics Panel (mounted in both split & lyrics -> FLIP-glides & preserves scroll!) */}
          {effectiveDesktopView !== "cover" && (
            <div
              ref={desktopLyricsPanelRef}
              className={
                effectiveDesktopView === "lyrics"
                  ? "relative z-10 flex-1 min-h-0 rounded-2xl border border-zinc-800/60 bg-zinc-900/30 backdrop-blur-sm overflow-hidden will-change-transform"
                  : "relative z-10 flex-1 min-w-0 h-full max-h-[68vh] rounded-2xl border border-zinc-800/70 bg-zinc-900/35 backdrop-blur-sm overflow-hidden will-change-transform"
              }
            >
              {renderLyricsContent(false, effectiveDesktopView === "lyrics")}
            </div>
          )}

          </div>

          {/* Non-interactive receding ghost panel hosted outside scroll container so exiting animation NEVER triggers a scrollbar! */}
          {exitingLyricsGhost && (
            <div
              aria-hidden="true"
              style={exitingLyricsGhost.style}
              className={`pointer-events-none absolute z-0 rounded-2xl border border-zinc-800/60 bg-zinc-900/30 backdrop-blur-sm ${
                exitingLyricsGhost.from === "split"
                  ? "rv-lyrics-exit-right"
                  : "rv-lyrics-exit-down"
              }`}
            />
          )}
        </div>
      </div>

      {/* ================= BOTTOM CONTROL DOCK (Mobile & Desktop, Zero-Shift 3-Column Grid) ================= */}
      <div className="relative z-20 shrink-0 border-t border-zinc-800/80 bg-zinc-950/90 backdrop-blur-md px-4 sm:px-6 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="max-w-4xl mx-auto space-y-2">
          {/* Scrubber Bar */}
          <div className="flex items-center gap-2.5 sm:gap-3">
            <span className="w-11 text-right font-mono text-[11px] tabular-nums text-zinc-400 shrink-0">
              {formatClock(displayedTime)}
            </span>
            <div className="group relative flex-1 h-7 flex items-center">
              <div className="w-full h-1.5 rounded-full bg-zinc-800 overflow-hidden pointer-events-none">
                <div
                  className={`h-full bg-emerald-500 rounded-full ${
                    draggingTime !== null ? "" : "transition-[width] duration-75"
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <div
                className={`pointer-events-none absolute w-3.5 h-3.5 rounded-full bg-emerald-400 border-2 border-zinc-950 shadow-md -translate-x-1/2 transition-transform duration-150 ${
                  draggingTime !== null
                    ? "scale-125 ring-4 ring-emerald-500/25"
                    : "group-hover:scale-125"
                }`}
                style={{ left: `${progressPct}%` }}
              />
              <input
                type="range"
                aria-label={t("music.progressAria")}
                min={0}
                max={duration > 0 ? duration : 100}
                step={0.1}
                value={duration > 0 ? displayedTime : 0}
                onPointerDown={() => {
                  scrubbingRef.current = true;
                }}
                onTouchStart={() => {
                  scrubbingRef.current = true;
                }}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  draggingTimeRef.current = val;
                  if (scrubbingRef.current) {
                    setDraggingTime(val);
                    syncLyricsToTime(val, true);
                  } else {
                    setDraggingTime(null);
                    seekTo(val);
                  }
                }}
                onPointerUp={(e) => {
                  scrubbingRef.current = false;
                  const val = draggingTimeRef.current ?? Number((e.target as HTMLInputElement).value);
                  draggingTimeRef.current = null;
                  setDraggingTime(null);
                  seekTo(val);
                }}
                onPointerCancel={() => {
                  scrubbingRef.current = false;
                  draggingTimeRef.current = null;
                  setDraggingTime(null);
                }}
                onTouchEnd={(e) => {
                  if (!scrubbingRef.current) return;
                  scrubbingRef.current = false;
                  const val = draggingTimeRef.current ?? Number((e.target as HTMLInputElement).value);
                  draggingTimeRef.current = null;
                  setDraggingTime(null);
                  seekTo(val);
                }}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              />
            </div>
            <span className="w-11 font-mono text-[11px] tabular-nums text-zinc-500 shrink-0">
              {formatClock(duration)}
            </span>
          </div>

          {/* Primary Transport & Mode Controls — Locked 3-Column Grid so center buttons NEVER shift */}
          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5 sm:gap-2">
            {/* Left Wing: Fixed-Width Play Mode + Fixed-Width Speed */}
            <div className="flex items-center justify-start gap-1 sm:gap-1.5 min-w-0">
              <button
                type="button"
                data-testid="music-play-mode-btn"
                aria-label={t("music.playModeAria", { mode: t(PLAY_MODE_KEYS[playMode]) })}
                title={t("music.playModeTitle", { mode: t(PLAY_MODE_KEYS[playMode]) })}
                onClick={cyclePlayMode}
                className={`w-9 h-9 @min-[40rem]:w-[112px] sm:h-10 rounded-xl border text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors duration-200 active:scale-95 cursor-pointer shrink-0 ${
                  playMode !== "list-loop"
                    ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                    : "bg-zinc-900/80 border-zinc-800 text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                <span key={playMode} className="rv-icon-pop inline-flex items-center justify-center">
                  {renderPlayModeIcon("w-4 h-4")}
                </span>
                <span className="hidden @min-[40rem]:inline whitespace-nowrap">
                  {t(PLAY_MODE_KEYS[playMode])}
                </span>
              </button>

              <button
                type="button"
                data-testid="music-speed-btn"
                aria-label={t("music.speedAria", { rate: playbackRate })}
                title={t("music.speedTitle")}
                onClick={cycleSpeed}
                className={`w-[46px] h-9 sm:w-[52px] sm:h-10 rounded-xl border text-xs font-mono tabular-nums inline-flex items-center justify-center transition-colors duration-200 active:scale-95 cursor-pointer shrink-0 ${
                  playbackRate !== 1
                    ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                    : "bg-zinc-900/80 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800"
                }`}
              >
                {playbackRate}x
              </button>
            </div>

            {/* Center Transport: Mathematically pinned at exact horizontal center */}
            <div
              data-testid="music-center-transport"
              className="flex items-center justify-center gap-1.5 sm:gap-4 shrink-0"
            >
              <button
                type="button"
                aria-label={t("music.prevTrack")}
                title={t("music.prevTrackTitle")}
                onClick={() => stepTrack(-1)}
                className="w-9 h-9 sm:w-11 sm:h-11 rounded-full flex items-center justify-center text-zinc-200 hover:bg-zinc-800/80 active:scale-90 transition cursor-pointer"
              >
                <SkipBack className="w-5 h-5" />
              </button>

              <button
                type="button"
                aria-label={isPlaying ? t("music.pause") : t("music.play")}
                title={isPlaying ? t("music.pauseTitle") : t("music.playTitle")}
                onClick={togglePlay}
                className="w-11 h-11 sm:w-13 sm:h-13 rounded-full bg-emerald-500 hover:bg-emerald-400 active:scale-92 text-white shadow-lg shadow-emerald-500/25 flex items-center justify-center transition cursor-pointer"
              >
                {isBuffering ? (
                  <Loader2 className="w-5 h-5 animate-spin" />
                ) : isPlaying ? (
                  <Pause className="w-5 h-5 fill-current" />
                ) : (
                  <Play className="w-5 h-5 fill-current translate-x-0.5" />
                )}
              </button>

              <button
                type="button"
                aria-label={t("music.nextTrack")}
                title={t("music.nextTrackTitle")}
                onClick={() => stepTrack(1)}
                className="w-9 h-9 sm:w-11 sm:h-11 rounded-full flex items-center justify-center text-zinc-200 hover:bg-zinc-800/80 active:scale-90 transition cursor-pointer"
              >
                <SkipForward className="w-5 h-5" />
              </button>
            </div>

            {/* Right Wing: Volume (Desktop) + Fixed-Min-Width Playlist Button */}
            <div className="flex items-center justify-end gap-1.5 sm:gap-2 min-w-0">
              <div className="hidden @min-[48rem]:flex items-center gap-1.5 bg-zinc-900/80 border border-zinc-800 rounded-xl px-2.5 h-10 shrink-0">
                <button
                  type="button"
                  aria-label={muted || volume === 0 ? t("music.unmute") : t("music.mute")}
                  title={t("music.muteTitle")}
                  onClick={() => setMuted((m) => !m)}
                  className="text-zinc-400 hover:text-zinc-100 active:scale-90 transition cursor-pointer"
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="w-4 h-4 text-zinc-500" />
                  ) : (
                    <Volume2 className="w-4 h-4" />
                  )}
                </button>
                <input
                  type="range"
                  aria-label={t("music.volumeAria")}
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const nextV = Number(e.target.value);
                    setVolume(nextV);
                    if (nextV > 0 && muted) setMuted(false);
                  }}
                  className="w-20 accent-emerald-500 cursor-pointer"
                />
              </div>

              <button
                type="button"
                data-testid="music-playlist-btn"
                aria-label={t("music.playlist")}
                aria-expanded={playlistOpen}
                title={t("music.playlist")}
                onClick={() => {
                  const next = !playlistOpen;
                  if (next) onRequestCloseDetails?.();
                  setPlaylistOpen(next);
                }}
                className={`min-w-[52px] h-9 sm:min-w-[58px] sm:h-10 px-2.5 rounded-xl border text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors duration-200 active:scale-95 cursor-pointer shrink-0 ${
                  playlistOpen
                    ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                    : "bg-zinc-900/80 border-zinc-800 text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                <ListMusic className="w-4 h-4 shrink-0" />
                <span className="font-mono text-[11px] tabular-nums">{audioSiblings.length}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ================= PLAYLIST SHEET / POPOVER (Separate Pure-Opacity Scrim + GPU-Only Card) ================= */}
      {playlistMounted &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            {/* Pure GPU-opacity scrim sibling (NO full-screen backdrop-blur & NO parent opacity multiplying card!) */}
            <div
              aria-hidden="true"
              onClick={() => setPlaylistOpen(false)}
              className={`fixed inset-0 z-[100] bg-black/40 transition-opacity duration-200 ease-out will-change-[opacity] ${
                playlistVisible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"
              }`}
            />
            <div
              role={playlistVisible ? "dialog" : undefined}
              aria-label={t("music.playlist")}
              data-testid="music-playlist-panel"
              data-playlist-state={playlistVisible ? "open" : "closing"}
              onClick={(e) => e.stopPropagation()}
              className={`fixed inset-x-0 bottom-0 md:inset-x-auto md:bottom-24 md:right-6 z-[101] w-full md:w-96 max-h-[68dvh] md:max-h-[64vh] rounded-t-2xl md:rounded-2xl bg-zinc-900/98 border border-zinc-800 shadow-2xl flex flex-col overflow-hidden origin-bottom md:origin-bottom-right will-change-[translate,scale,opacity] transition-[transform,translate,scale,opacity] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                playlistVisible
                  ? "translate-y-0 md:scale-100 opacity-100 pointer-events-auto"
                  : "translate-y-full md:translate-y-4 md:scale-[0.94] opacity-100 md:opacity-0 pointer-events-none"
              }`}
            >
              {/* Subtle iOS Sheet Grabber Handle on Mobile / Narrow */}
              <div className="md:hidden pt-2 pb-0.5 flex justify-center shrink-0">
                <span className="w-9 h-1 rounded-full bg-zinc-700/90" />
              </div>

              <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <ListMusic className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span className="text-sm font-semibold text-zinc-100 truncate">
                    {t("music.playlistHeader", { count: audioSiblings.length })}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={cyclePlayMode}
                    className="w-[98px] py-1 rounded-lg bg-zinc-800/80 hover:bg-zinc-800 active:scale-95 text-[11px] text-zinc-300 inline-flex items-center justify-center gap-1 transition cursor-pointer"
                  >
                    <span key={playMode} className="rv-icon-pop inline-flex">
                      {renderPlayModeIcon("w-3.5 h-3.5 text-emerald-400")}
                    </span>
                    <span className="whitespace-nowrap">{t(PLAY_MODE_KEYS[playMode])}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("music.closePlaylist")}
                    onClick={() => setPlaylistOpen(false)}
                    className="p-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 active:scale-90 transition cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              <div
                ref={playlistListRef}
                className="flex-1 overflow-y-auto overscroll-contain touch-pan-y p-2 space-y-1"
              >
                <PlaylistTrackList
                  tracks={audioSiblings}
                  currentTrackId={file.id}
                  onSelectTrack={handleSelectPlaylistTrack}
                />
              </div>
            </div>
          </>,
          document.body
        )}
    </div>
  );
};
