import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImagePreview } from "../components/ImagePreview";
import { frameKey, imageBytes, imageNeighbours, planImagePreloads, type ImageCosts } from "../imagePreload";
import type { FileEntry } from "../types";

const getStreamUrl = vi.hoisted(() => vi.fn<(id: string) => Promise<string>>());
vi.mock("../api", () => ({ vaultApi: { getStreamUrl } }));

const photo = (id: string): FileEntry => ({
  id, name: id + ".jpg", folder_id: null, kind: "image", mime_type: "image/jpeg",
  blob_id: "blob-" + id, thumb_blob_id: null, updated_at: "", created_at: "",
  size: 5000, tags: [], deleted_at: null,
});

const onStep = vi.fn();
const onDoubleClick = vi.fn();
const preview = (file: FileEntry, zoom = 1) => (
  <ImagePreview file={file} zoom={zoom} rotation={0} neighbours={{ before: [photo("prev")], after: [photo("next")] }}
    onStep={onStep} onDoubleClick={onDoubleClick} />
);
const img = (id: string) => screen.getByAltText(id + ".jpg") as HTMLImageElement;
const load = async (image: HTMLImageElement) => {
  await act(async () => { fireEvent.load(image); });
};

describe("Image preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStreamUrl.mockImplementation(async (id) => "/files/" + id);
  });

  afterEach(() => vi.useRealTimers());

  it("reveals the same element only after full decode and ignores superseded frames", async () => {
    const { rerender, container, unmount } = render(preview(photo("a"), 2));
    const first = img("a");
    expect(first).not.toBeVisible();
    let finish!: () => void;
    first.decode = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    await load(first);
    expect(first.decode).toHaveBeenCalledOnce();
    expect(first).not.toBeVisible();
    await act(async () => finish());
    expect(first).toBeVisible();
    expect(img("a")).toBe(first);

    rerender(preview(photo("b")));
    const slow = img("b");
    slow.decode = () => new Promise<void>((resolve) => { finish = resolve; });
    await load(slow);
    expect(first).toBeVisible();
    expect(first.style.transform).toContain("scale(2)");
    expect(slow).not.toBeVisible();

    rerender(preview(photo("c")));
    expect(slow).not.toHaveAttribute("src");
    await act(async () => finish());
    expect(container.querySelectorAll("img")).toHaveLength(2);
    expect(first).toBeVisible();
    const latest = img("c");
    expect(latest).not.toBeVisible();
    await load(latest);
    expect(latest).toBeVisible();
    expect(first.parentElement).toHaveAttribute("data-image-phase", "leaving");
    expect(getStreamUrl).toHaveBeenCalledTimes(3);
    unmount();
    expect(latest).not.toHaveAttribute("src");
  });

  it("reuses a decoded image on immediate reversal and releases the outgoing frame", async () => {
    vi.useFakeTimers();
    const { rerender, container } = render(preview(photo("a")));
    const first = img("a");
    await load(first);
    rerender(preview(photo("b")));
    const second = img("b");
    await load(second);
    rerender(preview(photo("a")));
    expect(img("a")).toBe(first);
    expect(first).toBeVisible();
    expect(getStreamUrl).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(300));
    expect(second).not.toHaveAttribute("src");
    expect(container.querySelectorAll("img")).toHaveLength(1);
  });

  it("removes the old photo on decode failure and retries with a fresh stream", async () => {
    const { rerender } = render(preview(photo("a")));
    const first = img("a");
    await load(first);
    rerender(preview(photo("b")));
    const second = img("b");
    second.decode = vi.fn().mockRejectedValueOnce(new Error("invalid data")).mockResolvedValue(undefined);
    await load(second);
    expect(first).not.toBeInTheDocument();
    expect(second).not.toBeVisible();
    getStreamUrl.mockResolvedValueOnce("/retry");
    fireEvent.click(screen.getByRole("alert").querySelector("button")!);
    await load(second);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(second).toHaveAttribute("src", "/retry");
    expect(second).toBeVisible();
  });

  it("handles taps after a swipe even without a synthetic click and keeps double-tap zoom", async () => {
    vi.useFakeTimers();
    const { container } = render(preview(photo("a")));
    const image = img("a");
    await load(image);
    const touch = (start: number, end: number) => {
      fireEvent.touchStart(image, { touches: [{ clientX: start, clientY: 80 }] });
      fireEvent.touchEnd(image, { cancelable: true, changedTouches: [{ clientX: end, clientY: 80 }] });
    };
    touch(230, 100);
    expect(onStep).toHaveBeenCalledExactlyOnceWith(1);
    touch(175, 174);
    act(() => vi.advanceTimersByTime(300));
    expect(container.querySelector(".rv-image-hint")).not.toBeVisible();
    touch(180, 180);
    touch(182, 183);
    act(() => vi.advanceTimersByTime(300));
    expect(onDoubleClick).toHaveBeenCalledOnce();
    expect(container.querySelector(".rv-image-hint")).not.toBeVisible();
  });

  it("toggles both controls across pages without stealing zoom, drag or edge clicks", async () => {
    vi.useFakeTimers();
    const { container, rerender } = render(preview(photo("a")));
    const hint = container.querySelector(".rv-image-hint");
    const controls = (visible: boolean) => {
      expect(container.querySelector(".rv-image-hint")).toBe(hint);
      expect(hint).toHaveStyle({ visibility: visible ? "visible" : "hidden" });
      expect(container.querySelectorAll(".rv-image-step")).toHaveLength(visible ? 2 : 0);
    };
    const advance = () => act(() => vi.advanceTimersByTime(4000));
    const first = img("a");
    await load(first);
    advance();
    controls(true);
    fireEvent.click(first, { detail: 1 });
    fireEvent.click(first, { detail: 2 });
    fireEvent.doubleClick(first);
    advance();
    expect(onDoubleClick).toHaveBeenCalledOnce();
    controls(true);

    rerender(preview(photo("a"), 2));
    fireEvent.mouseDown(first, { clientX: 10, clientY: 10 });
    fireEvent.mouseMove(first, { clientX: 50, clientY: 15 });
    fireEvent.mouseUp(first);
    fireEvent.click(first);
    advance();
    controls(true);
    expect(first.style.transform).toContain("translate3d(40px, 5px, 0px)");
    fireEvent.click(container.querySelector(".rv-image-step")!);
    expect(onStep).toHaveBeenCalledWith(-1);
    advance();
    controls(true);

    const draggedView = first.style.transform;
    fireEvent.mouseDown(first);
    fireEvent.mouseUp(first);
    fireEvent.click(first);
    advance();
    controls(false);
    expect(img("a")).toBe(first);
    expect(first.style.transform).toBe(draggedView);
    expect(getStreamUrl).toHaveBeenCalledOnce();
    rerender(preview(photo("b")));
    await load(img("b"));
    controls(false);
    fireEvent.click(img("b"));
    advance();
    controls(true);
  });
});

describe("Photo preloading", () => {
  const photos = ["a", "b", "c", "d"].map(photo);
  const at = (index: number, list = photos) => (
    <ImagePreview file={list[index]} neighbours={imageNeighbours(list, index)}
      zoom={1} rotation={0} onStep={onStep} onDoubleClick={onDoubleClick} />
  );
  const settle = () => act(async () => { vi.advanceTimersByTime(250); });
  const stream = (id: string) => document.querySelector<HTMLImageElement>(`img[src="/files/${id}"]`)!;
  const complete = async (image: HTMLImageElement, width = 4000, height = 3000) => {
    Object.defineProperties(image, {
      naturalWidth: { value: width },
      naturalHeight: { value: height },
    });
    await load(image);
  };
  const requests = () => getStreamUrl.mock.calls.map(([id]) => id);

  beforeEach(() => {
    vi.useFakeTimers();
    getStreamUrl.mockReset().mockImplementation(async id => "/files/" + id);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps a zoomed portrait composited across drags without promoting preloads or the reset view", async () => {
    const file = photo("tall");
    const { rerender } = render(preview(file));
    const image = img("tall");
    await complete(image, 2560, 31573);
    await settle();
    const next = stream("next");
    expect(image.style.transform).not.toContain("translate3d");
    rerender(preview(file, 5));
    expect(image.style.transform).toContain("translate3d(0px, 0px, 0px)");
    expect(next.style.transform).not.toContain("translate3d");
    for (const [x, offset] of [[110, 10], [50, -40], [130, -10]]) {
      fireEvent.mouseDown(image, { clientX: 100, clientY: 90 });
      fireEvent.mouseMove(image, { clientX: x, clientY: 90 });
      const moved = image.style.transform;
      expect(moved).toContain(`translate3d(${offset}px, 0px, 0px) scale(5)`);
      fireEvent.mouseUp(image);
      expect(image.style.transform).toBe(moved);
    }
    rerender(preview(file));
    expect(img("tall")).toBe(image);
    expect(image.style.transform).not.toContain("translate3d");
    expect(requests()).toEqual(["tall", "next"]);
  });

  it("starts both neighbours as soon as the current frame decodes, then reuses them on reversal", async () => {
    const { rerender, unmount } = render(at(2));
    await settle();
    expect(requests()).toEqual(["c"]);
    await complete(img("c"));
    expect(requests()).toEqual(["c", "d", "b"]);
    const next = stream("d");
    expect(next).not.toBeVisible();
    expect(next).toHaveAttribute("fetchpriority", "low");
    expect(screen.queryByRole("status")).toBeNull();
    await complete(next);
    expect(requests()).toEqual(["c", "d", "b", "a"]);
    const prev = stream("b");
    await complete(prev);
    rerender(at(3));
    expect(img("d")).toBe(next);
    expect(next).toBeVisible();
    expect(next).not.toHaveClass("motion-safe:transition-transform");
    await settle();
    expect(next).toHaveClass("motion-safe:transition-transform");
    rerender(at(2));
    await settle();
    rerender(at(1));
    expect(img("b")).toBe(prev);
    expect(prev).toBeVisible();
    expect(requests()).toEqual(["c", "d", "b", "a"]);
    unmount();
    expect(prev).not.toHaveAttribute("src");
    expect(next).not.toHaveAttribute("src");
  });

  it("promotes an in-flight request and lifts the background budget when explicitly opened", async () => {
    const { rerender } = render(at(0));
    const first = img("a");
    await complete(first);
    await settle();
    const next = stream("b");
    rerender(at(1));
    expect(img("b")).toBe(next);
    expect(next).toHaveAttribute("fetchpriority", "high");
    expect(next).not.toBeVisible();
    expect(first).toBeVisible();
    await complete(next, 16000, 12000);
    expect(next).toBeVisible();
    await settle();
    expect(requests()).toEqual(["a", "b", "c"]);
    expect(stream("c")).toBeNull();
  });

  it("keeps a pending neighbour alive while rapidly stepping between decoded frames", async () => {
    const { rerender } = render(at(0));
    await complete(img("a"));
    const next = stream("b"), pending = stream("c");
    await complete(next);
    rerender(at(1));
    expect(img("b")).toBe(next);
    expect(stream("c")).toBe(pending);
    await complete(pending);
    rerender(at(2));
    expect(img("c")).toBe(pending);
    expect(screen.queryByRole("status")).toBeNull();
    rerender(at(0));
    expect(img("a")).toBeVisible();
    expect(requests()).toEqual(["a", "b", "c", "d"]);
  });

  it("rejects huge or failing neighbours silently and retries on explicit selection", async () => {
    const list = photos.slice(0, 3);
    const { rerender } = render(at(1, list));
    await complete(img("b"));
    await settle();
    const tooBig = stream("c");
    tooBig.decode = vi.fn();
    await complete(tooBig, 16000, 12000);
    expect(tooBig.decode).not.toHaveBeenCalled();
    expect(tooBig).not.toHaveAttribute("src");
    fireEvent.error(stream("a"));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(requests()).toEqual(["b", "c", "a"]);
    rerender(at(0, list));
    await complete(img("a"));
    expect(img("a")).toBeVisible();
    expect(requests()).toEqual(["b", "c", "a", "a"]);
  });

  it("reallocates a small photo's spare space to a large neighbour before decoding it", async () => {
    const list = photos.slice(0, 3);
    const { rerender } = render(at(0, list));
    await complete(img("a"));
    const large = stream("b"), other = stream("c");
    large.decode = vi.fn();
    other.decode = vi.fn();
    // Each neighbour needs 300 MiB. Either one fits the budget, but both cannot.
    await complete(large, 10240, 7680);
    expect(large.decode).toHaveBeenCalledOnce();
    await complete(other, 10240, 7680);
    expect(other.decode).not.toHaveBeenCalled();
    expect(other).not.toHaveAttribute("src");
    expect(requests()).toEqual(["a", "b", "c"]);
    rerender(at(1, list));
    expect(img("b")).toBe(large);
    expect(large).toBeVisible();
    await settle();
    expect(requests()).toEqual(["a", "b", "c", "c"]);
    await complete(stream("c"), 10240, 7680);
    rerender(at(2, list));
    expect(img("c")).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps a slow decode reserved while other slots advance and promotes it without restarting", async () => {
    const { rerender } = render(at(0));
    const first = img("a");
    await complete(first);
    const slow = stream("b");
    let finish!: () => void;
    slow.decode = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    await complete(slow, 8192, 6400);
    await complete(stream("c"), 8192, 6400);
    await complete(stream("d"));
    rerender(at(1));
    expect(first).toBeVisible();
    expect(slow).not.toBeVisible();
    expect(screen.getByRole("status")).toBeInTheDocument();
    await act(async () => finish());
    expect(slow).toBeVisible();
    expect(slow.decode).toHaveBeenCalledOnce();
    expect(requests()).toEqual(["a", "b", "c", "d"]);
  });

  it("drops background images when hidden and cancels stale requests when a blob changes", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const { rerender } = render(at(1));
    const current = img("b");
    await complete(current);
    await settle();
    const old = stream("c");
    const changed = photos.map(f => f.id === "c" ? { ...f, blob_id: "replacement" } : f);
    rerender(at(1, changed));
    await settle();
    expect(old).not.toHaveAttribute("src");
    const replacement = stream("c");
    expect(replacement).not.toBe(old);
    await complete(replacement);
    const pending = stream("a");
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    expect(replacement).not.toHaveAttribute("src");
    expect(pending).not.toHaveAttribute("src");
    expect(current).toBeVisible();
    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    await settle();
    expect(requests()).toEqual(["b", "c", "a", "c", "d", "c", "a"]);
  });

  it("reserves decoded memory and prioritizes direction when only one photo fits", () => {
    const MiB = 1024 * 1024;
    const [a, b, c] = photos;
    const current = { file: b, bytes: imageBytes(b.size, 4000, 3000) };
    const decoded = { bytes: current.bytes, decoded: true };
    expect(current.bytes).toBe(b.size + 48_000_000);
    const plan = (budget: number, from = c) => planImagePreloads(
      current, from, imageNeighbours(photos, 1), budget * MiB, { [frameKey(from)]: decoded }
    );
    expect(plan(0)).toEqual([]);
    expect(plan(32)).toEqual([]);
    expect(plan(64).map(slot => slot.file.id)).toEqual(["a"]);
    expect(plan(64, a).map(slot => slot.file.id)).toEqual(["c"]);
    expect(plan(128).map(slot => slot.file.id)).toEqual(["a", "c"]);
    expect(plan(128)[0].limit).toBe(current.bytes);
    const larger = { ...a, size: 16 * MiB };
    expect(planImagePreloads(current, c, { before: [larger], after: [c] }, 100 * MiB,
      { [frameKey(c)]: decoded }).map(slot => slot.file.id)).toEqual(["a"]);
    expect(planImagePreloads(current, undefined, {
      before: [{ ...a, size: 40 * MiB }], after: [{ ...c, name: "clip.gif" }],
    }, 128 * MiB, {})).toEqual([]);
  });

  it("balances the first window, then favours travel without overbooking the 512 MiB budget", () => {
    const MiB = 1024 * 1024;
    const budget = 512 * MiB;
    const list = Array.from({ length: 31 }, (_, i) => ({ ...photo(String(i)), size: 5 * MiB }));
    const neighbours = imageNeighbours(list, 15);
    function fill(width: number, height: number, from?: FileEntry) {
      const current = { file: list[15], bytes: imageBytes(list[15].size, width, height) };
      const results: ImageCosts = {};
      const decoded = { bytes: current.bytes, decoded: true };
      if (from) results[frameKey(from)] = decoded;
      for (let step = 0; step < list.length; step++) {
        const slots = planImagePreloads(current, from, neighbours, budget, results);
        expect(slots.reduce((sum, s) => sum + s.limit, 0)).toBeLessThanOrEqual(budget);
        const pending = slots.filter(s => results[frameKey(s.file)] === undefined);
        expect(pending.length).toBeLessThanOrEqual(2);
        if (!pending.length) return slots.map(s => Number(s.file.id) - 15);
        for (const s of pending) results[frameKey(s.file)] = decoded;
      }
      throw new Error("Preload plan never settled");
    }
    expect(fill(1024, 768)).toEqual([1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6]);
    // 48 MiB decoded plus 5 MiB encoded per photo leaves room for nine.
    const forward = fill(4096, 3072, list[14]);
    expect(forward).toEqual([1, -1, 2, 3, 4, -2, 5, 6, 7]);
    expect(fill(4096, 3072, list[16])).toEqual(forward.map(offset => -offset));
  });
});
