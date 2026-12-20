import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImagePreview } from "../components/ImagePreview";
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
  <ImagePreview file={file} zoom={zoom} rotation={0} hasNext hasPrev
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
    expect(first.style.transform).toContain("translate(40px, 5px)");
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
