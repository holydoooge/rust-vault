import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { FileKind } from "../../types";
import { formatBytes } from "../../utils";
import { hitSpaceMap, kindBreakdown, nestedSpaceMap, tileTrail, type MapTile, type SpaceNode } from "./spaceMap";

// Keep colors stable when the sort order, size metric or current folder changes.
export const spacePalette: Record<FileKind, string> = {
  video: "#287cce", image: "#10957e", audio: "#8856c6",
  text: "#bc781f", pdf: "#ce5261", other: "#61728d",
};

function shortened(ctx: CanvasRenderingContext2D, label: string, width: number) {
  if (ctx.measureText(label).width <= width) return label;
  const chars = Array.from(label);
  let lo = 0, hi = chars.length;
  while (lo < hi) {
    const end = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(chars.slice(0, end).join("") + "…").width <= width) lo = end;
    else hi = end - 1;
  }
  return lo ? chars.slice(0, lo).join("") + "…" : "";
}

function paint(
  canvas: HTMLCanvasElement, tiles: MapTile[], title: (n: SpaceNode) => string, width: number, height: number,
) {
  const scale = Math.min(3, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(scale, scale);
  const light = document.documentElement.dataset.theme === "light";
  const font = getComputedStyle(canvas).fontFamily;
  ctx.textBaseline = "middle";
  ctx.fillStyle = light ? "#f5f6f8" : "#101216";
  ctx.fillRect(0, 0, width, height);
  for (const { node, x, y, w, h, header } of tiles) {
    const left = Math.round(x), top = Math.round(y);
    const cellW = Math.round(x + w) - left, cellH = Math.round(y + h) - top;
    if (cellW <= 0 || cellH <= 0) continue;
    const large = cellW >= 138 && cellH >= 82;
    const file = node.file;
    const gap = Math.min(cellW, cellH) <= 2 ? 0 : 1;
    if (file) {
      ctx.fillStyle = spacePalette[file.kind];
      ctx.fillRect(left, top, cellW - gap, cellH - gap);
      // Shading separates even adjacent files of the same type.
      if (cellW >= 7 && cellH >= 7) {
        const shade = ctx.createLinearGradient(left, top, left + cellW * 0.34, top + cellH);
        shade.addColorStop(0, "rgba(6, 15, 35, 0.24)");
        shade.addColorStop(0.65, "rgba(255, 255, 255, 0.06)");
        shade.addColorStop(1, "rgba(9, 18, 35, 0.09)");
        ctx.fillStyle = shade;
        ctx.fillRect(left, top, cellW - gap, cellH - gap);
      }
    } else if (!header) {
      // A group of tiny files still represents the types inside it. Give
      // each type a proportional band, even when individual pixels run out.
      const usable = cellW - gap;
      let bytes = 0, start = 0;
      for (const [kind, weight] of kindBreakdown(node)) {
        bytes += weight;
        const end = Math.round(usable * bytes / node.bytes);
        ctx.fillStyle = spacePalette[kind];
        ctx.fillRect(left + start, top, end - start, cellH - gap);
        start = end;
      }
      ctx.fillStyle = "rgba(8, 15, 30, 0.18)";
      ctx.fillRect(left, top, usable, cellH - gap);
    } else {
      ctx.fillStyle = light ? "#dce3e9" : "#343840";
      ctx.fillRect(left, top, cellW - gap, cellH - gap);
      ctx.fillStyle = light ? "#c2ccd6" : "#24272f";
      ctx.fillRect(left, top, cellW, 1);
      ctx.fillRect(left, top, 1, cellH);
    }
    if (cellW < 34 || cellH < 17) continue;
    const padding = large && file ? 10 : 5;
    const size = formatBytes(node.bytes);
    const available = cellW - padding * 2;
    const sideBySide = header > 0 && cellW > 122;
    const stacked = !header && !sideBySide && cellH >= 42 && cellW >= 60;
    const y0 = top + (header ? header / 2 : stacked ? (large ? 19 : 12) : cellH / 2);
    ctx.fillStyle = !header ? "#ffffff" : light ? "#1e293b" : "#f3f4f6";
    ctx.font = `${large && file ? "600 14" : header === 17 ? "500 11" : "500 12"}px ${font}`;
    const sizeWidth = sideBySide ? ctx.measureText(size).width + 10 : 0;
    const text = shortened(ctx, title(node), available - sizeWidth);
    if (text) ctx.fillText(text, left + padding, y0);
    if (sideBySide || stacked) {
      ctx.font = `${large && file ? "500 13" : "400 11"}px ${font}`;
      const sizeX = sideBySide ? left + cellW - padding - ctx.measureText(size).width : left + padding;
      ctx.fillStyle = !header ? "#fff" : light ? "#435260" : "#c5cbd3";
      ctx.fillText(size, sizeX, y0 + (sideBySide ? 0 : large ? 20 : 16), available);
    }
  }
}

interface Props {
  active: SpaceNode;
  title: (node: SpaceNode) => string;
  highlight?: SpaceNode;
  onHover: (trail?: SpaceNode[]) => void;
  onSelect: (trail: SpaceNode[]) => void;
}

// Use one canvas for the high-density map. The adjacent sorted list exposes
// the same navigation as focusable controls, including zero-byte entries.
export function SpaceTreemap({ active, title, highlight, onHover, onSelect }: Props) {
  const { t } = useI18n();
  const chart = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [[width, height], setSize] = useState([0, 0]);
  useLayoutEffect(() => {
    const el = chart.current;
    if (!el) return;
    const update = () => setSize(old => el.clientWidth === old[0] && el.clientHeight === old[1] ? old : [el.clientWidth, el.clientHeight]);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const tiles = useMemo(() => nestedSpaceMap(active, width, height), [active, width, height]);
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el || !tiles.length) return;
    const redraw = () => paint(el, tiles, title, width, height);
    redraw();
    const observer = new MutationObserver(redraw);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, [tiles, title, width, height]);
  const cellAt = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return hitSpaceMap(tiles, (e.clientX - box.left) * width / box.width, (e.clientY - box.top) * height / box.height);
  };
  const focus = highlight && tiles.find(t => t.node === highlight);
  return (
    <div role="group" aria-label={t("space.map")} ref={chart}
      className="relative min-w-0 w-full h-[clamp(220px,39dvh,390px)] @min-[720px]:flex-1 @min-[720px]:h-auto @min-[720px]:min-h-[245px] overflow-hidden rounded-xl bg-zinc-950">
      {active.bytes ? <canvas ref={canvas} aria-hidden="true" className="block w-full h-full cursor-pointer"
        onPointerMove={event => {
          if (event.pointerType === "touch") return;
          const tile = cellAt(event);
          if (tile?.node !== highlight) onHover(tile && tileTrail(tile));
        }}
        onPointerLeave={() => onHover()}
        onClick={event => {
          const tile = cellAt(event);
          if (tile) onSelect(tileTrail(tile));
        }}
      /> : <div className="absolute inset-0 grid place-items-center text-zinc-400">
        {t(active.count ? "space.noBytes" : "space.empty")}
      </div>}
      {focus && <div aria-hidden className="absolute pointer-events-none border-2 border-white ring-1 ring-emerald-500 bg-white/5"
        style={{ left: focus.x, top: focus.y, width: Math.max(2, focus.w - 1), height: Math.max(2, focus.h - 1) }} />}
    </div>
  );
}
