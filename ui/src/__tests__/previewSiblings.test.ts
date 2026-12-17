import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { usePreviewSiblings } from "../hooks/usePreviewSiblings";
import type { FileEntry, PagedListingQuery, PagedListingResponse } from "../types";

const listPaged = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({ vaultApi: { listPaged } }));

const clip = (id: string): FileEntry => ({
  id, name: id + ".mp4", folder_id: null, kind: "video", mime_type: "video/mp4",
  blob_id: "blob-" + id, thumb_blob_id: null, updated_at: "", created_at: "",
  size: 5000, tags: [], deleted_at: null,
});

it("fetches a pending episode page once across thumbnail updates and merges against the latest grid", async () => {
  const last = clip("100");
  const query: PagedListingQuery = { preview_kind: "video", cursor: "tail" };
  const refresh = vi.fn(), toast = vi.fn();
  let finish!: (page: PagedListingResponse) => void;
  listPaged.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const { result, rerender } = renderHook((grid: FileEntry[]) =>
    usePreviewSiblings(last, grid, query, null, refresh, toast), { initialProps: [last] });
  await waitFor(() => expect(result.current.nextPagePending).toBe(true));
  for (let n = 0; n < 10; n++) {
    rerender([{ ...last, thumb_blob_id: "thumb-" + n }]);
  }
  rerender([clip("99"), { ...last, thumb_blob_id: "latest" }]);
  expect(listPaged).toHaveBeenCalledExactlyOnceWith(query);
  await act(async () => finish({
    revision: 1, total_files: 101, files: [clip("99"), clip("101")], has_more: false,
  }));
  expect(result.current.siblings.map(f => f.id)).toEqual(["99", "100", "101"]);
  expect(result.current.siblings[1].thumb_blob_id).toBe("latest");
  expect(result.current.nextPagePending).toBe(false);
  expect(toast).not.toHaveBeenCalled();
});
