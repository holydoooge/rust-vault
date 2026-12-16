import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  VideoStatsOverlay,
  type VideoRealtimeStats,
} from "../components/VideoStatsOverlay";

const sampleHlsStats: VideoRealtimeStats = {
  fileName: "anime_ep01.mp4",
  fileSize: 85 * 1024 * 1024,
  mode: "hls-js",
  qualityId: "480p",
  qualityLabel: "480P",
  viewportWidth: 960,
  viewportHeight: 540,
  dpr: 1.25,
  videoWidth: 854,
  videoHeight: 480,
  originalWidth: 1920,
  originalHeight: 1080,
  liveFps: 23.98,
  sourceFps: 23.98,
  totalFrames: 420,
  droppedFrames: 2,
  encoder: "h264_nvenc",
  videoCodec: "avc1.4d401f",
  audioCodec: "mp4a.40.2",
  protocol: "HLS / MSE (hls.js)",
  connectionSpeedMbps: 48.2,
  realtimeBitrateMbps: 1.05,
  sourceBitrateMbps: 8.4,
  sessionTransferredBytes: 4.2 * 1024 * 1024,
  lastSegmentName: "seg_5.ts",
  lastSegmentMs: 138,
  lastSegmentBytes: 512 * 1024,
  lastSegmentCache: "MISS",
  bufferedAheadSecs: 11.4,
  bufferedTotalSecs: 16.0,
  currentTime: 22.5,
  duration: 1420,
  volumePercent: 80,
  muted: false,
  playbackRate: 1,
  readyState: 4,
  paused: false,
  speedHistory: [32, 41, 48.2],
  bufferHistory: [4.0, 8.2, 11.4],
};

describe("VideoStatsOverlay (YouTube-style Stats for Nerds)", () => {
  it("renders live HLS transcoding metrics, bandwidth savings, segment telemetry, and closes cleanly", () => {
    const onClose = vi.fn();
    render(<VideoStatsOverlay stats={sampleHlsStats} onClose={onClose} />);

    const panel = screen.getByTestId("video-stats-overlay");
    expect(panel.textContent).toContain("详细统计信息");
    expect(panel.textContent).toContain("转码 480P");
    expect(panel.textContent).toContain("anime_ep01.mp4");
    expect(panel.textContent).toContain("854×480 / 1920×1080");
    expect(panel.textContent).toContain("h264_nvenc");
    expect(panel.textContent).toContain("48.20 Mbps");
    expect(panel.textContent).toContain("1.05 Mbps");
    expect(panel.textContent).toContain("省 88%");
    expect(panel.textContent).toContain("seg_5.ts");
    expect(panel.textContent).toContain("实时编码");
    expect(panel.textContent).toContain("11.4 s");
    expect(panel.textContent).toContain("2/420 丢帧 0.5%");

    fireEvent.click(screen.getByLabelText("关闭统计信息"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
