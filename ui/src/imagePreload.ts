import { useEffect, useState } from "react";
import type { FileEntry } from "./types";

const MiB = 1024 * 1024;
type Connection = EventTarget & { saveData?: boolean; effectiveType?: string };
type BrowserHints = Navigator & { deviceMemory?: number; connection?: Connection };

export const frameKey = (file: FileEntry) => `${file.id}:${file.blob_id}`;

export function imageBytes(size: number, width: number, height: number) {
  // The compressed stream and a four-byte pixel buffer can coexist. Unknown
  // dimensions are fine for an explicit open, but never admit them to the cache.
  return width > 0 && height > 0 ? size + width * height * 4 : Infinity;
}

function readBudget() {
  const { connection, deviceMemory } = navigator as BrowserHints;
  if (document.hidden || connection?.saveData || /^(slow-)?2g$/.test(connection?.effectiveType ?? "")) return 0;
  if (deviceMemory && deviceMemory <= 2) return 32 * MiB;
  const touch = window.matchMedia?.("(pointer: coarse)").matches;
  if (touch || (deviceMemory && deviceMemory <= 4)) return 64 * MiB;
  return 128 * MiB;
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
export type ImageCosts = Partial<Record<string, number>>;

export interface Neighbours {
  previousFile?: FileEntry;
  nextFile?: FileEntry;
  retainOnly?: FileEntry;
}

export function imageNeighbours(photos: FileEntry[], index: number): Neighbours {
  if (index < 0 || index >= photos.length) return {};
  return {
    previousFile: photos[index - 1],
    nextFile: photos[index + 1],
    // At either end the third slot can keep a decoded neighbour of the
    // penultimate photo, but must never request an extra original.
    retainOnly: index === 0 ? photos[2] : index === photos.length - 1 ? photos[index - 2] : undefined,
  };
}

function eligible(file: FileEntry | undefined, budget: number): file is FileEntry {
  // Limit speculative transfer size before the dimensions are available.
  // Never apply this restriction to an explicitly selected file.
  return !!file && file.kind === "image" && file.size > 0 && file.size <= budget / 4
    && !/(\.gif|\.svgz?|\.apng)$/i.test(file.name) && !/gif|svg|apng/i.test(file.mime_type);
}

// Results cover only this selection. A finite cost means a decoded frame is
// already mounted. Infinity marks a rejected candidate and prevents retry loops.
export function planImagePreloads(
  current: DecodedPhoto,
  from: FileEntry | undefined,
  { previousFile: prev, nextFile: next, retainOnly }: Neighbours,
  budget: number,
  results: Readonly<ImageCosts>,
): PreloadSlot[] {
  if (!budget || current.bytes > budget) return [];
  const backwards = from && from.id === next?.id;
  const candidates = (backwards ? [prev, next] : [next, prev]).filter(
    (item): item is FileEntry => eligible(item, budget) && item.id !== current.file.id
      && results[frameKey(item)] !== Infinity
  );
  if (candidates.length < 2 && eligible(retainOnly, budget) && retainOnly.id !== current.file.id
    && Number.isFinite(results[frameKey(retainOnly)])) {
    candidates.push(retainOnly);
  }
  const [ahead, behind] = candidates;
  if (!ahead) return [];

  // Until a neighbour exposes its dimensions, estimate its pixel buffer from
  // the current photo, but use the neighbour's own compressed file size.
  const estimate = (file: FileEntry) =>
    results[frameKey(file)] ?? (current.bytes - current.file.size + file.size);
  // Keep the outgoing photo when both fit. Otherwise favour the travel direction.
  const retained = behind && results[frameKey(behind)];
  if (retained && retained + estimate(ahead) <= budget && behind !== retainOnly) candidates.reverse();

  const slots: PreloadSlot[] = [];
  let remaining = budget;
  for (const file of candidates) {
    if (slots.some(slot => slot.file.id === file.id)) continue;
    const measured = results[frameKey(file)];
    if (slots.length && estimate(file) > remaining) break;
    if (measured !== undefined && measured > remaining) continue;
    slots.push({ file, limit: remaining });
    if (measured === undefined) break; // Only one background download/decode at a time.
    remaining -= measured;
  }
  return slots;
}
