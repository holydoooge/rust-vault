import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  frameKey,
  planImagePreloads,
  useImageBudget,
  type DecodedPhoto,
  type ImageCost,
  type ImageCosts,
  type Neighbours,
  type PreloadSlot,
} from "../imagePreload";
import type { FileEntry } from "../types";

export const imageFadeMs = 180;
export interface Frame {
  file: FileEntry;
  phase: "pending" | "shown" | "held" | "leaving" | "preload";
  limit?: number;
  animateView?: boolean;
}

interface Display {
  current: DecodedPhoto;
  from?: FileEntry;
  settled: boolean;
  slots: PreloadSlot[];
  results: ImageCosts;
}

// Retain known dimensions for nearby photos, even if only one fits at a time.
// Dropping a frame releases its stream, so it must lose its decoded flag too.
function schedule(state: Display, neighbours: Neighbours, budget: number): Display {
  const slots = planImagePreloads(state.current, state.from, neighbours, budget, state.results);
  const results: ImageCosts = {};
  if (budget) {
    const mounted = new Set(slots.map(slot => frameKey(slot.file)));
    for (const entry of [...neighbours.before, ...neighbours.after]) {
      const id = frameKey(entry);
      const cost = state.results[id];
      if (cost !== undefined) results[id] = cost?.decoded && !mounted.has(id) ? { ...cost, decoded: false } : cost;
    }
  }
  return { ...state, slots, results };
}

export function useImageFrames(file: FileEntry, neighbours: Neighbours) {
  const [display, setDisplay] = useState<Display | null>(null);
  const budget = useImageBudget();
  const key = frameKey(file);
  const shown = display?.current;
  const ready = shown && frameKey(shown.file) === key;

  // The fade gates zoom animations only. Decode the next photos immediately,
  // even if the user steps faster than the fade duration.
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => {
      setDisplay(state => state?.current === shown ? { ...state, settled: true } : state);
    }, imageFadeMs + 40);
    return () => clearTimeout(timer);
  }, [shown]);

  // Neighbours may arrive later from another page, or disappear on lock/hide.
  useLayoutEffect(() => {
    setDisplay(state => {
      if (!state) return state;
      if (!budget) return { ...state, slots: [], results: {} };
      return frameKey(state.current.file) === key ? schedule(state, neighbours, budget) : state;
    });
  }, [key, neighbours, budget]);

  const resolveFrame = useCallback((entry: FileEntry, background: boolean, cost: ImageCost | null) => {
    const id = frameKey(entry);
    setDisplay(state => {
      if (background) {
        if (!state || !state.slots.some(slot => frameKey(slot.file) === id)) return state;
        if (state.results[id] === cost) return state;
        const updated = { ...state, results: { ...state.results, [id]: cost } };
        // While another original is opening, preserve existing transfers only.
        return frameKey(state.current.file) === key ? schedule(updated, neighbours, budget) : updated;
      }
      if (!cost) return null;
      const from = state?.current;
      const results = { ...state?.results };
      delete results[id];
      if (from) results[frameKey(from.file)] = { bytes: from.bytes, decoded: true };
      return schedule({
        current: { file: entry, bytes: cost.bytes }, from: from?.file, settled: false, slots: [], results,
      }, neighbours, budget);
    });
  }, [key, neighbours, budget]);

  // One keyed list promotes the original img, even mid-download. A frame that
  // is still fading out counts as cached but must only occur in the DOM once.
  const frames: Frame[] = [];
  const outgoing = ready ? (display.settled ? undefined : display.from) : shown?.file;
  if (outgoing) frames.push({ file: outgoing, phase: ready ? "leaving" : "held" });
  if (display && budget) {
    for (const slot of display.slots) {
      const id = frameKey(slot.file);
      if (id === key || (outgoing && id === frameKey(outgoing))) continue;
      frames.push({ ...slot, phase: "preload" });
    }
  }
  frames.push({ file, phase: ready ? "shown" : "pending", animateView: ready && display.settled });

  return { frames, resolveFrame };
}
