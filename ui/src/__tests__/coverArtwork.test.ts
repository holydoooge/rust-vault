import { describe, expect, it } from "vitest";
import { measureArtwork, readCoverDimensions } from "../coverArtwork";

function artwork(width: number, height: number, pixel: (x: number, y: number) => number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = pixel(x, y);
      data.set([value, value, value, 255], (y * width + x) * 4);
    }
  }
  return { data, width, height };
}

describe("Music cover framing", () => {
  it("removes the two black bars around square artwork in a landscape image", () => {
    const sample = artwork(160, 90, x => x < 35 || x >= 125 ? 0 : 180);
    const result = measureArtwork(sample, 160, 90);
    expect(result.width).toBe(90);
    expect(result.height).toBe(90);
    expect(parseFloat(String(result.crop?.left))).toBeCloseTo(-35 / 90 * 100);
    expect(parseFloat(String(result.crop?.width))).toBeCloseTo(160 / 90 * 100);
  });

  it("trims JPEG-like dark bands above and below an asymmetric portrait", () => {
    const sample = artwork(100, 180, (x, y) => y < 18 || y >= 158 ? (x + y) % 13 : 150);
    const result = measureArtwork(sample, 100, 180);
    expect([result.width, result.height]).toEqual([100, 140]);
    expect(result.crop?.width).toBe("100%");
    expect(parseFloat(String(result.crop?.top))).toBeCloseTo(-18 / 140 * 100);
  });

  it("handles a four-sided matte and transparent margins", () => {
    const sample = artwork(112, 92, (x, y) => x < 6 || x >= 106 || y < 6 || y >= 86 ? 1 : 120);
    for (let x = 0; x < 112; x++) sample.data.set([255, 255, 255, 0], 4 * x);
    const result = measureArtwork(sample, 112, 92);
    expect([result.width, result.height]).toEqual([100, 80]);
  });

  it("preserves natural edges, intentional dark gradients and fully black art", () => {
    for (const pixels of [
      artwork(160, 90, () => 0),
      artwork(160, 90, x => Math.min(x, 159 - x) * 2),
      artwork(160, 90, (x, y) => (x + y) % 19 === 0 ? 180 : 5),
      artwork(160, 90, () => 170),
    ]) {
      expect(measureArtwork(pixels, 160, 90)).toEqual({ width: 160, height: 90 });
    }
  });

  it("uses natural dimensions when the drawing surface is unavailable", () => {
    const img = document.createElement("img");
    expect(readCoverDimensions(img)).toBeNull();
    Object.defineProperties(img, { naturalWidth: { value: 1920 }, naturalHeight: { value: 1080 } });
    expect(readCoverDimensions(img)).toEqual({ width: 1920, height: 1080 });
  });
});
