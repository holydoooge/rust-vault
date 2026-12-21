import type { FileKind } from "./types";

export type WebOverlayKind = "drawer" | "create" | "webfs" | "preview-info";
const fileTools = ["space", "duplicates", "repair", "display"] as const;
export type FileToolTab = typeof fileTools[number];

export interface WebRouteState {
  tool: FileToolTab | null;
  folderId: string | null;
  kind: FileKind | null;
  trashMode: boolean;
  trashFolderId: string | null;
  previewFileId: string | null;
  detailsFileId: string | null;
  overlay: WebOverlayKind | null;
}

export const ROOT_WEB_ROUTE: WebRouteState = {
  tool: null,
  folderId: null,
  kind: null,
  trashMode: false,
  trashFolderId: null,
  previewFileId: null,
  detailsFileId: null,
  overlay: null,
};

const VALID_KINDS = new Set<FileKind>(["text", "audio", "video", "image", "pdf", "other"]);
const SAFE_OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function sanitizeOpaqueId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return SAFE_OPAQUE_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * Serializes ONLY opaque UUIDs and fixed view keywords into the URL hash.
 * Plaintext filenames, folder names, search queries, and credentials are NEVER placed in the URL.
 */
export function serializeWebRouteHash(route: WebRouteState): string {
  if (route.tool && fileTools.includes(route.tool)) return `#/tools/${route.tool}`;
  let pathPart = "";
  if (route.trashMode) {
    const tf = sanitizeOpaqueId(route.trashFolderId);
    pathPart = tf ? `/trash/${tf}` : "/trash";
  } else if (route.kind && VALID_KINDS.has(route.kind)) {
    pathPart = `/k/${route.kind}`;
  } else if (route.folderId) {
    const fid = sanitizeOpaqueId(route.folderId);
    if (fid) pathPart = `/f/${fid}`;
  }

  const params = new URLSearchParams();
  const previewId = sanitizeOpaqueId(route.previewFileId);
  const detailsId = sanitizeOpaqueId(route.detailsFileId);
  if (previewId) params.set("p", previewId);
  else if (detailsId) params.set("i", detailsId);

  const qs = params.toString();
  if (!pathPart && !qs) return "";
  return `#${pathPart || "/"}${qs ? `?${qs}` : ""}`;
}

export function parseWebRouteHash(rawHash: string): WebRouteState {
  const base: WebRouteState = { ...ROOT_WEB_ROUTE };
  if (!rawHash || !rawHash.startsWith("#")) return base;

  const withoutHash = rawHash.slice(1);
  const qIdx = withoutHash.indexOf("?");
  const pathStr = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const queryStr = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";

  const segments = pathStr.split("/").filter(Boolean);
  if (segments[0] === "tools") {
    // Tools are a top-level destination. No file or modal data belongs here.
    base.tool = fileTools.find(tab => tab === (segments[1] ?? "space")) ?? null;
    return base;
  }
  if (segments[0] === "trash") {
    base.trashMode = true;
    base.trashFolderId = sanitizeOpaqueId(segments[1]);
  } else if (segments[0] === "k" && segments[1] && VALID_KINDS.has(segments[1] as FileKind)) {
    base.kind = segments[1] as FileKind;
  } else if (segments[0] === "f") {
    base.folderId = sanitizeOpaqueId(segments[1]);
  }

  if (queryStr) {
    const params = new URLSearchParams(queryStr);
    const p = sanitizeOpaqueId(params.get("p"));
    const i = sanitizeOpaqueId(params.get("i"));
    if (p) base.previewFileId = p;
    else if (i) base.detailsFileId = i;
  }

  return base;
}

export function webRouteKey(route: WebRouteState): string {
  return `${serializeWebRouteHash(route)}|${route.overlay ?? ""}`;
}

/**
 * Builds the logical history ancestor chain for a deep route landed on directly via refresh,
 * e.g. `#/f/<dir>?p=<file>` -> `[root, #/f/<dir>, #/f/<dir>?p=<file>]`,
 * so pressing mobile Back steps cleanly out of preview -> folder -> root instead of leaving WebUI.
 */
export function buildSeedHistoryChain(target: WebRouteState): WebRouteState[] {
  const chain: WebRouteState[] = [{ ...ROOT_WEB_ROUTE }];
  const pushUnique = (st: WebRouteState) => {
    if (webRouteKey(chain[chain.length - 1]) !== webRouteKey(st)) {
      chain.push(st);
    }
  };

  if (target.tool) {
    pushUnique({ ...ROOT_WEB_ROUTE, tool: target.tool });
    return chain;
  }
  if (target.trashMode) {
    pushUnique({ ...ROOT_WEB_ROUTE, trashMode: true });
    if (target.trashFolderId) {
      pushUnique({
        ...ROOT_WEB_ROUTE,
        trashMode: true,
        trashFolderId: target.trashFolderId,
      });
    }
  } else if (target.kind) {
    pushUnique({ ...ROOT_WEB_ROUTE, kind: target.kind });
  } else if (target.folderId) {
    pushUnique({ ...ROOT_WEB_ROUTE, folderId: target.folderId });
  }

  if (target.previewFileId) {
    pushUnique({
      ...chain[chain.length - 1],
      previewFileId: target.previewFileId,
    });
  } else if (target.detailsFileId) {
    pushUnique({
      ...chain[chain.length - 1],
      detailsFileId: target.detailsFileId,
    });
  }

  return chain;
}

export function isSamePreviewSiblingSwitch(prev: WebRouteState, next: WebRouteState): boolean {
  return (
    prev.folderId === next.folderId &&
    prev.kind === next.kind &&
    prev.trashMode === next.trashMode &&
    prev.trashFolderId === next.trashFolderId &&
    prev.overlay === null &&
    next.overlay === null &&
    prev.previewFileId !== null &&
    next.previewFileId !== null &&
    prev.previewFileId !== next.previewFileId
  );
}
