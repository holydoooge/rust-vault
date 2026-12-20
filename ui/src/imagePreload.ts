import { useEffect, useState } from "react";
import type { FileEntry } from "./types";

const MiB = 1024 * 1024;
// Look at most this far each way. Spare memory may retain already decoded
// photos on the opposite side, but never starts extra transfers for them.
export const imageLookahead = 12;
type Connection = EventTarget & { saveData?: boolean; effectiveType?: string };
type BrowserHints = Navigator & { deviceMemory?: number; connection?: Connection };

export const frameKey = (file: FileEntry) => `${file.id}:${file.blob_id}`;

export function imageBytes(size: number, width: number, height: number) {
  // The compressed stream and a four-byte pixel buffer can coexist.
  return width > 0 && height > 0 ? size + width * height * 4 : Infinity;
}

function readBudget() {
  const { connection, deviceMemory } = navigator as BrowserHints;
  if (document.hidden || connection?.saveData || /^(slow-)?2g$/.test(connection?.effectiveType ?? "")) return 0;
  if (deviceMemory && deviceMemory <= 2) return 64 * MiB;
  if (deviceMemory && deviceMemory <= 4) return 128 * MiB;
  if (window.matchMedia?.("(pointer: coarse)").matches) return 256 * MiB;
  return 512 * MiB;
}

export function useImageBudget() {
  const [budget, setBudget] = useState(readBudget);
  useEffect(() => {
    const { connection } = navigator as BrowserHints;
    const update = () => setBudget(readBudget());
    document.addEventListener("visibilitychange", update);
    connection?.addEventListener?.("change", update);
    update();
    return () => {
      document.removeEventListener("visibilitychange", update);
      connection?.removeEventListener?.("change", update);
    };
  }, []);
  return budget;
}

export type DecodedPhoto = { file: FileEntry; bytes: number };
export type PreloadSlot = { file: FileEntry; limit: number };
// A measured photo may still be waiting for space to decode. Only a failed
// stream is excluded until the user explicitly opens it.
export type ImageCost = { bytes: number; decoded: boolean };
export type ImageCosts = Partial<Record<string, ImageCost | null>>;

// Each side is nearest first, in the same order as the navigation buttons.
export interface Neighbours {
  before: FileEntry[];
  after: FileEntry[];
}

export function imageNeighbours(photos: FileEntry[], index: number): Neighbours {
  if (index < 0 || index >= photos.length) return { before: [], after: [] };
  return {
    before: photos.slice(Math.max(0, index - imageLookahead), index).reverse(),
    after: photos.slice(index + 1, index + 1 + imageLookahead),
  };
}

function inTravelOrder({ before, after }: Neighbours, from?: FileEntry) {
  const backwards = from && after.some(f => f.id === from.id);
  const [ahead, behind] = backwards ? [before, after] : [after, before];
  // Warm both immediate neighbours. Without a direction split evenly,
  // otherwise spend about three quarters of the window in front.
  const order: FileEntry[] = [];
  let i = 0, j = 0;
  while (i < ahead.length || j < behind.length) {
    const stride = from && i > 0 ? 3 : 1;
    for (let n = 0; n < stride && i < ahead.length; n++) order.push(ahead[i++]);
    if (j < behind.length) order.push(behind[j++]);
  }
  return order;
}

function eligible(file: FileEntry, budget: number) {
  // Limit speculative transfer size before dimensions are available.
  // Explicitly selected originals are never subject to these restrictions.
  return file.kind === "image" && file.size > 0 && file.size <= budget / 4
    && !/\.(gif|svgz?|apng)$/i.test(file.name) && !/gif|svg|apng/i.test(file.mime_type);
}

export function planImagePreloads(
  current: DecodedPhoto,
  from: FileEntry | undefined,
  neighbours: Neighbours,
  budget: number,
  results: Readonly<ImageCosts>,
): PreloadSlot[] {
  if (!budget || current.bytes > budget) return [];
  const concurrency = budget <= 128 * MiB ? 1 : 2;
  const slots: PreloadSlot[] = [];
  let pending = 0;
  const seen = new Set([current.file.id]);
  const pixels = current.bytes - current.file.size;
  let remaining = budget;
  for (const file of inTravelOrder(neighbours, from)) {
    if (seen.has(file.id) || !eligible(file, budget)) continue;
    seen.add(file.id);
    const measured = results[frameKey(file)];
    if (measured === null) continue;
    if (!measured?.decoded && (slots.length >= imageLookahead || pending >= concurrency)) continue;
    // Charge decoded frames at their actual size. Until a new stream exposes
    // its dimensions, reserve the current photo's pixel cost plus its own bytes.
    const cost = measured?.bytes ?? (pixels + file.size);
    if (cost > remaining) continue;
    slots.push({ file, limit: cost });
    remaining -= cost;
    if (!measured?.decoded) pending++;
  }
  return slots;
}
