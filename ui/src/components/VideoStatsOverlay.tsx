import React, { useState } from "react";
import { Activity, Check, Copy, X } from "lucide-react";
import { formatBytes } from "../utils";
import { useI18n } from "../i18n";

export interface VideoRealtimeStats {
  fileName: string;
  fileSize?: number;
  mode: "original" | "hls-js" | "hls-native";
  qualityId: string;
  qualityLabel: string;
  viewportWidth: number;
  viewportHeight: number;
  dpr: number;
  videoWidth: number;
  videoHeight: number;
  originalWidth: number;
  originalHeight: number;
  liveFps: number | null;
  sourceFps: number | null;
  totalFrames: number;
  droppedFrames: number;
  encoder: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  protocol: string;
  connectionSpeedMbps: number | null;
  realtimeBitrateMbps: number | null;
  sourceBitrateMbps: number | null;
  sessionTransferredBytes: number;
  lastSegmentName: string | null;
  lastSegmentMs: number | null;
  lastSegmentBytes: number | null;
  lastSegmentCache: "HIT" | "MISS" | null;
  bufferedAheadSecs: number;
  bufferedTotalSecs: number;
  currentTime: number;
  duration: number;
  volumePercent: number;
  muted: boolean;
  playbackRate: number;
  readyState: number;
  paused: boolean;
  speedHistory: number[];
  bufferHistory: number[];
}

interface VideoStatsOverlayProps {
  stats: VideoRealtimeStats;
  onClose: () => void;
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const whole = Math.floor(sec);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatRate(mbps: number | null): string {
  if (mbps === null || !Number.isFinite(mbps) || mbps <= 0) return "--";
  if (mbps >= 1) return `${mbps.toFixed(2)} Mbps`;
  return `${Math.round(mbps * 1000)} kbps`;
}

function readyStateLabel(rs: number): string {
  switch (rs) {
    case 0:
      return "HAVE_NOTHING (0)";
    case 1:
      return "HAVE_METADATA (1)";
    case 2:
      return "HAVE_CURRENT_DATA (2)";
    case 3:
      return "HAVE_FUTURE_DATA (3)";
    case 4:
      return "HAVE_ENOUGH_DATA (4)";
    default:
      return String(rs);
  }
}

const MiniSparkline: React.FC<{
  values: number[];
  stroke: string;
  fill: string;
  minMax?: number;
}> = ({ values, stroke, fill, minMax = 1 }) => {
  const width = 92;
  const height = 18;
  const samples = values.length > 0 ? values : [0];
  const maxVal = Math.max(minMax, ...samples);
  const stepX = samples.length > 1 ? width / (samples.length - 1) : width;

  const points = samples
    .map((v, i) => {
      const x = +(i * stepX).toFixed(1);
      const ratio = Math.min(1, Math.max(0, v / maxVal));
      const y = +(height - 2 - ratio * (height - 4)).toFixed(1);
      return `${x},${y}`;
    })
    .join(" ");

  const areaPoints =
    samples.length > 1
      ? `0,${height} ${points} ${width},${height}`
      : `0,${height} 0,${height - 2} ${width},${height - 2} ${width},${height}`;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="shrink-0 overflow-visible rounded bg-white/[0.04]"
      aria-hidden="true"
    >
      <polygon points={areaPoints} fill={fill} />
      <polyline
        points={samples.length > 1 ? points : `0,${height - 2} ${width},${height - 2}`}
        fill="none"
        stroke={stroke}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
};

export const VideoStatsOverlay: React.FC<VideoStatsOverlayProps> = ({ stats, onClose }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const dropPct =
    stats.totalFrames > 0 ? ((stats.droppedFrames / stats.totalFrames) * 100).toFixed(1) : "0.0";
  const isTranscoding = stats.mode !== "original";
  const fpsDisplay =
    stats.liveFps !== null && stats.liveFps > 0.5
      ? `${stats.liveFps.toFixed(1)} fps`
      : stats.sourceFps
        ? `${stats.sourceFps.toFixed(2).replace(/\.00$/, "")} fps`
        : "--";

  const codecStr = [stats.videoCodec || (isTranscoding ? "H264" : null), stats.audioCodec]
    .filter(Boolean)
    .join(" / ");

  const buildPlainText = () =>
    [
      `File: ${stats.fileName}${stats.fileSize ? ` (${formatBytes(stats.fileSize)})` : ""}`,
      `Mode: ${isTranscoding ? `Realtime Transcode (${stats.qualityLabel})` : `Original Direct (${stats.qualityLabel})`}`,
      `Viewport / Frames: ${stats.viewportWidth}x${stats.viewportHeight}*${stats.dpr.toFixed(2)} / ${stats.droppedFrames} dropped of ${stats.totalFrames} (${dropPct}%)`,
      `Current / Original Res: ${stats.videoWidth}x${stats.videoHeight} @ ${fpsDisplay} / ${stats.originalWidth}x${stats.originalHeight}`,
      `Codecs / Protocol: ${codecStr || "--"} | ${stats.protocol}${isTranscoding && stats.encoder ? ` | ${stats.encoder}` : ""}`,
      `Connection Speed: ${formatRate(stats.connectionSpeedMbps)}`,
      `Bitrate / Session Traffic: ${formatRate(stats.realtimeBitrateMbps ?? stats.sourceBitrateMbps)} | ${formatBytes(stats.sessionTransferredBytes)}`,
      stats.lastSegmentName
        ? `Last Segment: ${stats.lastSegmentName} (${stats.lastSegmentMs ?? 0}ms, ${stats.lastSegmentCache === "HIT" ? "RAM Cache HIT" : "Live Encode"})`
        : null,
      `Buffer Health: ${stats.bufferedAheadSecs.toFixed(2)}s (total ${stats.bufferedTotalSecs.toFixed(2)}s)`,
      `Playback: ${formatClock(stats.currentTime)} / ${formatClock(stats.duration)} | Vol ${stats.volumePercent}% | ${stats.playbackRate}x | ${readyStateLabel(stats.readyState)}`,
    ]
      .filter(Boolean)
      .join("\n");

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    const text = buildPlainText();
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      });
    }
  };

  const stopBubble = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  return (
    <div
      data-testid="video-stats-overlay"
      role="region"
      aria-label={t("stats.ariaRegion")}
      onClick={stopBubble}
      onDoubleClick={stopBubble}
      onMouseDown={stopBubble}
      onTouchStart={stopBubble}
      onContextMenu={stopBubble}
      className="rv-stats-hud absolute top-2.5 left-2.5 sm:top-3 sm:left-3 z-[65] w-[min(408px,calc(100%-20px))] max-h-[calc(100%-64px)] overflow-y-auto rounded-lg bg-zinc-950/82 backdrop-blur-md border border-white/15 shadow-2xl text-[11px] leading-[1.45] text-zinc-100 select-text pointer-events-auto"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-white/10 bg-white/[0.03]">
        <div className="flex items-center gap-1.5 min-w-0">
          <Activity className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="font-semibold tracking-wide text-[11px] text-zinc-100 truncate">
            {t("stats.title")}
          </span>
          <span
            className={`px-1.5 py-0.2 rounded text-[10px] font-medium shrink-0 ${
              isTranscoding
                ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                : "bg-sky-500/20 text-sky-300 border border-sky-500/30"
            }`}
          >
            {isTranscoding
              ? t("stats.badgeTranscode", { quality: stats.qualityLabel })
              : t("stats.badgeOriginal")}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleCopy}
            title={t("stats.copy")}
            aria-label={t("stats.copy")}
            className="p-1 rounded hover:bg-white/10 text-zinc-400 hover:text-zinc-100 transition cursor-pointer"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            title={t("stats.close")}
            aria-label={t("stats.close")}
            className="p-1 rounded hover:bg-white/10 text-zinc-400 hover:text-zinc-100 transition cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Key-value telemetry rows */}
      <div className="px-2.5 py-2 space-y-1 font-mono text-[10.5px] sm:text-[11px]">
        <div className="grid grid-cols-[106px_1fr] gap-x-2 items-baseline">
          <span className="text-zinc-400 truncate">{t("stats.file")}</span>
          <span className="text-zinc-100 truncate" title={stats.fileName}>
            {stats.fileName}
            {stats.fileSize ? ` (${formatBytes(stats.fileSize)})` : ""}
          </span>
        </div>

        <div className="grid grid-cols-[106px_1fr] gap-x-2 items-baseline">
          <span className="text-zinc-400 truncate">{t("stats.viewportFps")}</span>
          <span className="text-zinc-100">
            {stats.viewportWidth}×{stats.viewportHeight}
            {stats.dpr > 1.01 ? `*${stats.dpr.toFixed(2)}` : ""} · {fpsDisplay}
          </span>
        </div>

        <div className="grid grid-cols-[106px_1fr] gap-x-2 items-baseline">
          <span className="text-zinc-400 truncate">{t("stats.decodeSource")}</span>
          <span className="text-zinc-100">
            {stats.videoWidth > 0 && stats.videoHeight > 0
              ? `${stats.videoWidth}×${stats.videoHeight}`
              : "--"}
            {stats.originalWidth > 0 && stats.originalHeight > 0
              ? ` / ${stats.originalWidth}×${stats.originalHeight}`
              : ""}
            {stats.totalFrames > 0 && (
              <span
                className={
                  stats.droppedFrames > 0 ? " text-amber-300 ml-1.5" : " text-zinc-400 ml-1.5"
                }
              >
                {t("stats.droppedFrames", {
                  dropped: stats.droppedFrames,
                  total: stats.totalFrames,
                  pct: dropPct,
                })}
              </span>
            )}
          </span>
        </div>

        <div className="grid grid-cols-[106px_1fr] gap-x-2 items-baseline">
          <span className="text-zinc-400 truncate">{t("stats.codecProtocol")}</span>
          <span className="text-zinc-100 break-words">
            {codecStr || "--"} · {stats.protocol}
            {isTranscoding && stats.encoder ? (
              <span className="text-emerald-300"> · {stats.encoder}</span>
            ) : null}
          </span>
        </div>

        <div className="grid grid-cols-[106px_1fr] gap-x-2 items-center">
          <span className="text-zinc-400 truncate">{t("stats.connectionSpeed")}</span>
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="text-sky-300 font-medium truncate">
              {formatRate(stats.connectionSpeedMbps)}
            </span>
            <MiniSparkline
              values={stats.speedHistory}
              stroke="#38bdf8"
              fill="rgba(56, 189, 248, 0.18)"
              minMax={5}
            />
          </div>
        </div>

        <div className="grid grid-cols-[106px_1fr] gap-x-2 items-baseline">
          <span className="text-zinc-400 truncate">
            {isTranscoding ? t("stats.realtimeBitrate") : t("stats.avgBitrate")}
          </span>
          <span className="text-zinc-100">
            {formatRate(stats.realtimeBitrateMbps ?? stats.sourceBitrateMbps)}
            {!isTranscoding && stats.sourceBitrateMbps ? (
              <span className="text-zinc-400 ml-1">{t("stats.wholeAvg")}</span>
            ) : null}
            {stats.sourceBitrateMbps &&
            stats.realtimeBitrateMbps &&
            isTranscoding &&
            stats.sourceBitrateMbps > stats.realtimeBitrateMbps ? (
              <span className="text-emerald-300 ml-1.5">
                {t("stats.savedPct", {
                  pct: Math.max(
                    1,
                    Math.round((1 - stats.realtimeBitrateMbps / stats.sourceBitrateMbps) * 100)
                  ),
                })}
              </span>
            ) : null}
            {stats.sessionTransferredBytes > 0 && (
              <span className="text-zinc-400 ml-1.5">
                {t("stats.transferred", { bytes: formatBytes(stats.sessionTransferredBytes) })}
              </span>
            )}
          </span>
        </div>

        {isTranscoding && stats.lastSegmentName && (
          <div className="grid grid-cols-[106px_1fr] gap-x-2 items-baseline">
            <span className="text-zinc-400 truncate">{t("stats.currentSegment")}</span>
            <span className="text-zinc-100">
              {stats.lastSegmentName}
              {stats.lastSegmentBytes ? ` (${formatBytes(stats.lastSegmentBytes)})` : ""}
              {stats.lastSegmentMs !== null ? ` · ${stats.lastSegmentMs}ms` : ""}
              {stats.lastSegmentCache === "HIT" ? (
                <span className="text-sky-300 ml-1">{t("stats.ramHit")}</span>
              ) : stats.lastSegmentCache === "MISS" ? (
                <span className="text-emerald-300 ml-1">{t("stats.liveEncode")}</span>
              ) : null}
            </span>
          </div>
        )}

        <div className="grid grid-cols-[106px_1fr] gap-x-2 items-center">
          <span className="text-zinc-400 truncate">{t("stats.bufferHealth")}</span>
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span
              className={
                stats.bufferedAheadSecs >= 3
                  ? "text-emerald-300 font-medium"
                  : "text-amber-300 font-medium"
              }
            >
              {stats.bufferedAheadSecs.toFixed(1)} s
            </span>
            <MiniSparkline
              values={stats.bufferHistory}
              stroke="#10b981"
              fill="rgba(16, 185, 129, 0.2)"
              minMax={12}
            />
          </div>
        </div>

        <div className="grid grid-cols-[106px_1fr] gap-x-2 items-baseline">
          <span className="text-zinc-400 truncate">{t("stats.playbackStatus")}</span>
          <span className="text-zinc-200">
            {formatClock(stats.currentTime)} / {formatClock(stats.duration)} · {t("stats.volume")}{" "}
            {stats.muted ? t("stats.muted") : `${stats.volumePercent}%`} · {stats.playbackRate}x
          </span>
        </div>

        <div className="grid grid-cols-[106px_1fr] gap-x-2 items-baseline pt-0.5 border-t border-white/10 text-[10px]">
          <span className="text-zinc-400 truncate">{t("stats.streamState")}</span>
          <span className="text-zinc-400">
            {readyStateLabel(stats.readyState)} · {t("stats.zeroTempStream")}
          </span>
        </div>
      </div>
    </div>
  );
};
