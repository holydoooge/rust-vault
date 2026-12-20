import { useEffect, useLayoutEffect, useState } from "react";
import {
  frameKey,
  planImagePreloads,
  useImageBudget,
  type DecodedPhoto,
  type ImageCosts,
  type Neighbours,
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
  results: ImageCosts;
}

// All phases share one keyed list. Selecting a neighbour promotes its actual
// image (including an in-flight request). Dropping a key releases the stream.
export function useImageFrames(file: FileEntry, neighbours: Neighbours) {
  const [display, setDisplay] = useState<Display | null>(null);
  const budget = useImageBudget();
  const shown = display?.current;
  const ready = shown && frameKey(shown.file) === frameKey(file);

  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => {
      setDisplay(state => state?.current === shown ? { ...state, settled: true } : state);
    }, imageFadeMs + 40);
    return () => clearTimeout(timer);
  }, [shown]);

  const frames: Frame[] = [];
  const carried: ImageCosts = {};
  if (display && ready && display.settled) {
    const slots = planImagePreloads(display.current, display.from, neighbours, budget, display.results);
    for (const slot of slots) frames.push({ ...slot, phase: "preload" });
  } else if (display) {
    const outgoing = ready ? display.from : display.current.file;
    if (outgoing) frames.push({ file: outgoing, phase: ready ? "leaving" : "held" });

    // Keep a decoded neighbour through the crossfade if it still belongs to
    // this window. Never start another request during a foreground load.
    const used = ready && outgoing ? display.results[frameKey(outgoing)] ?? Infinity : display.current.bytes;
    for (const entry of [neighbours.previousFile, neighbours.nextFile, neighbours.retainOnly]) {
      if (!entry || entry.id === outgoing?.id || entry.id === file.id) continue;
      const bytes = display.results[frameKey(entry)];
      if (bytes === undefined || used + bytes > budget) continue;
      frames.push({ file: entry, phase: "preload", limit: bytes });
      carried[frameKey(entry)] = bytes;
      break;
    }
  }
  // A promoted photo must not animate from the outgoing photo's zoom or
  // rotation. Only animate view changes after the crossfade has settled.
  frames.push({ file, phase: ready ? "shown" : "pending", animateView: ready && display.settled });

  // Pagination, hiding the tab or a change of budget may remove a frame
  // without selecting a new photo. Never reuse its stale ready flag.
  useLayoutEffect(() => {
    if (!display) return;
    const stale = Object.keys(display.results).filter(id =>
      !budget || (Number.isFinite(display.results[id]) && !frames.some(f => frameKey(f.file) === id))
    );
    if (!stale.length) return;
    setDisplay(state => {
      if (!state || state.current !== shown) return state;
      const results = { ...state.results };
      for (const id of stale) delete results[id];
      return { ...state, results };
    });
  }, [display, frames, budget, shown]);

  function resolveFrame(frame: Frame, bytes: number | null) {
    if (frame.phase === "preload") {
      const id = frameKey(frame.file);
      const cost = bytes ?? Infinity;
      if (display?.results[id] !== cost) {
        setDisplay(state => state && { ...state, results: { ...state.results, [id]: cost } });
      }
    } else if (bytes === null) {
      if (display) setDisplay(null);
    } else {
      setDisplay({
        current: { file, bytes },
        from: shown?.file,
        settled: false,
        results: shown ? { ...carried, [frameKey(shown.file)]: shown.bytes } : {},
      });
    }
  }

  return { frames, resolveFrame };
}
