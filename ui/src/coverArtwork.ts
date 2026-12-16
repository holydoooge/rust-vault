import type { CSSProperties } from "react";

export interface CoverDimensions {
  width: number;
  height: number;
  // Expand the original image behind its clipped frame, without re-encoding it.
  crop?: CSSProperties;
}

type Sample = Pick<ImageData, "data" | "width" | "height">;

// A matte has flat, near-black scanlines followed by a distinct jump into artwork.
// Reject gradual shading, isolated dark corners and uniformly dark illustrations.
function edgeDepth(sample: Sample, vertical: boolean, reverse: boolean): number {
  const { data, width, height } = sample;
  const depth = vertical ? width : height;
  const span = vertical ? height : width;
  const limit = Math.floor(depth * 0.36);
  const stride = vertical ? width : 1;
  let start = -1;
  for (let d = 0; d <= limit + 2; d++) {
    const pos = reverse ? depth - d - 1 : d;
    const offset = vertical ? pos : pos * width;
    let bright = 0;
    let nonBlack = 0;
    let sum = 0;
    for (let i = 0; i < span; i++) {
      const p = 4 * (offset + i * stride);
      const value = Math.max(data[p], data[p + 1], data[p + 2]) * data[p + 3] / 255;
      if (value > 22) nonBlack++;
      if (value > 46) bright++;
      sum += value;
    }
    if (start < 0 && sum <= 16 * span && nonBlack <= span * 0.015) continue;
    if (start < 0) start = d;
    if (start === 0 || start > limit || d - start > 2) return 0;
    if (bright >= span * 0.22) return d;
  }
  return 0;
}

export function measureArtwork(sample: Sample, width: number, height: number): CoverDimensions {
  const raw = { width, height };
  if (Math.min(sample.width, sample.height) < 16) return raw;
  const scaleX = width / sample.width;
  const scaleY = height / sample.height;
  // Round towards the artwork, accounting for a subpixel of interpolation on large covers.
  const inset = (n: number, scale: number) => n ? Math.ceil((n + (scale > 1 ? 0.5 : 0)) * scale) : 0;
  const left = inset(edgeDepth(sample, true, false), scaleX);
  const right = inset(edgeDepth(sample, true, true), scaleX);
  const top = inset(edgeDepth(sample, false, false), scaleY);
  const bottom = inset(edgeDepth(sample, false, true), scaleY);
  if (!(left || right || top || bottom)) return raw;

  const w = width - left - right;
  const h = height - top - bottom;
  if (w < width * 0.24 || h < height * 0.24) return raw;
  return {
    width: w,
    height: h,
    crop: {
      width: 100 * width / w + "%",
      height: 100 * height / h + "%",
      maxWidth: "none",
      left: -100 * left / w + "%",
      top: -100 * top / h + "%",
    },
  };
}

export function readCoverDimensions(img: HTMLImageElement): CoverDimensions | null {
  const { naturalWidth: width, naturalHeight: height } = img;
  if (!width || !height) return null;
  const raw = { width, height };
  if (typeof CanvasRenderingContext2D === "undefined") return raw;
  try {
    const canvas = document.createElement("canvas");
    const ratio = Math.min(1, 512 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return raw;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return measureArtwork(ctx.getImageData(0, 0, canvas.width, canvas.height), width, height);
  } catch {
    // Drawing is optional. A readable cover must still display if pixel access is unavailable.
    return raw;
  }
}
