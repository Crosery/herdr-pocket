import { useEffect, useRef, useState } from "react";
import {
  DIRECT_PORTAL_FS_PREFIX, PortalFrameProgress, RELAY_PORTAL_STREAM_SESSION_PATH,
  resolvePortalInputBanner, resolveRelaySubpathUrl, sanitizePortalPulseMessage, utf8Decode,
  type BrowserCursorOverlay, type HostPortalCapabilities, type PortalFileTicket, type PortalFramePayload,
  type PortalFrameTransport, type PortalHeartbeatPayload, type PortalInputAction, type PortalInputBannerState,
  type PortalItem, type PortalKind, type PortalPulseMessage, type PortalStreamEvent, type RemoteWindowInfo,
} from "@herdr-pocket/protocol";
import { detectPlatform, isTauri } from "./bridge";
import { localHostIdStore } from "./fonts";
import { logger } from "./log";
import { native } from "./native";
import { resolvePortalDirectTransportLabel } from "./netbirdP2pEngine";
import { getDirectEndpoint, getDirectLink, nudgeDirectForPortal, rpcCall, subscribeStream } from "./relay";
import { liveStore } from "./store";
import { fetchPortalHttpWithHeadersTimeout, hasPortalItemTargetSwitched, isNonHttpPortalDirectAddr, isNonHttpPortalDirectLink, parseLocalPortalCaptureMeta, shouldAllowPortalResubscribe, shouldRunPortalRpcFallbackPoll, type LocalPortalCaptureMeta } from "./portalStageResilience";
export { parseLocalPortalCaptureMeta, type LocalPortalCaptureMeta };

export function encodePortalRelPath(rel: string): string {
  return rel
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function buildPortalP2pUrl(
  hostId: string,
  ticket: Pick<PortalFileTicket, "token" | "entryPath" | "port" | "addrs">,
  directOverride?: { addr: string; port: number } | null,
): string | null {
  const link = directOverride === undefined ? getDirectLink(hostId) : null;
  if (isNonHttpPortalDirectLink(link)) return null;
  const endpoint = directOverride !== undefined ? directOverride : getDirectEndpoint(hostId);
  const storeAddr = liveStore.get().direct[hostId];
  const addr = endpoint?.addr ?? (!isNonHttpPortalDirectAddr(storeAddr) ? storeAddr : undefined) ?? ticket.addrs[0];
  const port = endpoint?.port ?? ticket.port;
  if (!endpoint && isNonHttpPortalDirectAddr(storeAddr)) return null;
  if (!addr || !port || isNonHttpPortalDirectAddr(addr)) return null;
  const isLoopback = addr === "127.0.0.1" || addr === "localhost" || addr === "::1";
  if (!isLoopback && typeof window !== "undefined" && window.location?.protocol === "https:") {
    return null;
  }
  const host = addr.includes(":") ? `[${addr}]` : addr;
  const path = ticket.entryPath ? `/${encodePortalRelPath(ticket.entryPath)}` : "/";
  return `http://${host}:${port}${DIRECT_PORTAL_FS_PREFIX}/${encodeURIComponent(ticket.token)}${path}`;
}

export async function fetchPortalFileP2p(
  hostId: string,
  ticket: PortalFileTicket,
  opts?: {
    relPath?: string;
    start?: number;
    end?: number;
    signal?: AbortSignal;
    headersTimeoutMs?: number;
    onProgress?: (loaded: number, total: number) => void;
  },
): Promise<{ blob: Blob; mime: string; size: number; via: "http-p2p" | "webrtc" } | null> {
  if (ticket.isDir) return null;
  const directUrl = buildPortalP2pUrl(hostId, opts?.relPath ? { ...ticket, entryPath: opts.relPath } : ticket);
  if (directUrl) {
    const headers: Record<string, string> = {};
    if (opts?.start !== undefined) {
      headers.Range = opts.end !== undefined ? `bytes=${opts.start}-${opts.end}` : `bytes=${opts.start}-`;
    }
    const resp = await fetchPortalHttpWithHeadersTimeout(directUrl, {
      headers,
      signal: opts?.signal,
      headersTimeoutMs: opts?.headersTimeoutMs,
    });
    if (resp && resp.ok) {
      const blob = await resp.blob().catch(() => null);
      if (blob) {
        const total = Number.parseInt(resp.headers.get("content-length") ?? "", 10) || blob.size || ticket.size;
        return {
          blob,
          mime: resp.headers.get("content-type") || ticket.mime || blob.type || "application/octet-stream",
          size: total,
          via: "http-p2p",
        };
      }
    }
  }
  const link = getDirectLink(hostId);
  if (link?.open && link.transportKind === "webrtc" && !link.isDegradedForFileTransfer()) {
    const got = await link.getFile(
      {
        token: ticket.token,
        ...(opts?.relPath ? { path: opts.relPath } : {}),
        ...(opts?.start !== undefined ? { start: opts.start } : {}),
        ...(opts?.end !== undefined ? { end: opts.end } : {}),
      },
      opts?.onProgress,
      { signal: opts?.signal },
    ).catch(() => null);
    if (got) return { ...got, via: "webrtc" };
  }
  return null;
}

export function buildPortalP2pSiblingUrl(baseEntryUrl: string, siblingName: string): string {
  const idx = baseEntryUrl.lastIndexOf("/");
  if (idx < 0) return baseEntryUrl;
  return `${baseEntryUrl.slice(0, idx + 1)}${encodeURIComponent(siblingName)}`;
}

/** Timeout (ms) for Desktop/H5 `POST /v1/portal-fs/stream-session` request to Relay. */
export const DESKTOP_RELAY_STREAM_SESSION_TIMEOUT_MS = 10_000;

/**
 * Classifies host portal input capabilities for Desktop `PortalViewerModal`.
 * Browser portals use CDP directly rather than host OS input injection.
 */
export function resolveDesktopPortalInputBanner(
  caps: HostPortalCapabilities | null | undefined,
  itemKind?: PortalKind | null,
): PortalInputBannerState {
  if (itemKind && itemKind !== "window") return { kind: "none" };
  return resolvePortalInputBanner(caps);
}

/**
 * Requests a short-lived opaque HTTP Range streaming URL from Relay for remote media playback
 * when direct LAN HTTP is unavailable. Returns `null` on legacy Relays (`404`/`405`/`501`) or errors.
 */
export async function requestDesktopRelayPortalStreamUrl(opts: {
  server: string | null | undefined;
  token: string | null | undefined;
  deviceId: string;
  agent?: string;
  path: string;
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<string | null> {
  const base = opts.server?.trim().replace(/\/+$/, "");
  const token = opts.token?.trim();
  if (!base || !/^https?:\/\//i.test(base) || !token || !opts.deviceId || !opts.path) {
    return null;
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const onParentAbort = () => ctrl?.abort();
  opts.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timeoutMs = opts.timeoutMs ?? DESKTOP_RELAY_STREAM_SESSION_TIMEOUT_MS;
  const timer = ctrl && timeoutMs > 0 ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(`${base}${RELAY_PORTAL_STREAM_SESSION_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        deviceId: opts.deviceId,
        ...(opts.agent ? { agent: opts.agent } : {}),
        path: opts.path,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      }),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { streamUrl?: unknown } | null;
    if (typeof body?.streamUrl !== "string" || !body.streamUrl.trim()) return null;
    const absUrl = resolveRelaySubpathUrl(base, body.streamUrl);
    return absUrl && !absUrl.includes(token) ? absUrl : null;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}

export function isLoopbackPortalUrl(url?: string | null): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\./.test(host);
  } catch {
    return /^https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(url.trim());
  }
}

/** Canonical separator for host-scoped composite keys (`${hostId}:${portalId}` / `${hostId}:${spaceId}`). */
export const PORTAL_COMPOSITE_KEY_SEP = ":";

/** Builds a collision-free host-scoped portal key (`${hostId}:${portalId}`), falling back to bare `portalId` when `hostId` is absent. */
export function makePortalKey(hostId: string | null | undefined, portalId: string): string {
  const hid = typeof hostId === "string" ? hostId.trim() : "";
  return hid ? `${hid}${PORTAL_COMPOSITE_KEY_SEP}${portalId}` : portalId;
}

/** Builds a collision-free host-scoped browser space key (`${hostId}:${spaceId}`). */
export function makeSpaceKey(hostId: string | null | undefined, spaceId: string): string {
  const hid = typeof hostId === "string" ? hostId.trim() : "";
  return hid ? `${hid}${PORTAL_COMPOSITE_KEY_SEP}${spaceId}` : spaceId;
}

/** Extracts `(hostId, portalId)` from a composite portal key (supports portalIds without colons or with host prefix). */
export function parsePortalKey(key: string): { hostId: string | null; portalId: string } {
  const idx = key.indexOf(PORTAL_COMPOSITE_KEY_SEP);
  if (idx <= 0) return { hostId: null, portalId: key };
  return { hostId: key.slice(0, idx), portalId: key.slice(idx + 1) };
}

function projectHostScopedRecord<T>(
  byKey: Record<string, T>,
  bareIdOf: (key: string, val: T) => string,
): Record<string, T> {
  const counts = new Map<string, number>();
  const entries = Object.entries(byKey);
  for (const [k, v] of entries) {
    const bare = bareIdOf(k, v);
    counts.set(bare, (counts.get(bare) ?? 0) + 1);
  }
  const out: Record<string, T> = {};
  for (const [k, v] of entries) {
    const bare = bareIdOf(k, v);
    out[(counts.get(bare) ?? 0) > 1 ? k : bare] = v;
  }
  return out;
}

/** Looks up a `PortalItem` strictly scoped by `(hostId, portalId)` so identical bare IDs across hosts never collide. */
export function selectPortalItem(
  s: Pick<PortalState, "itemsById"> & Partial<Pick<PortalState, "itemsByKey">>,
  hostId: string | null | undefined,
  portalId: string | null | undefined,
): PortalItem | undefined {
  if (!portalId) return undefined;
  const cleanHost = hostId?.trim() || "";
  const key = makePortalKey(cleanHost, portalId);
  if (s.itemsByKey && cleanHost) {
    return s.itemsByKey[key];
  }
  const direct = s.itemsByKey?.[key];
  if (direct) return direct;
  const fromIdByComposite = s.itemsById[key];
  if (fromIdByComposite) return fromIdByComposite;
  const bare = s.itemsById[portalId];
  if (bare && (!cleanHost || !bare.hostId || bare.hostId === cleanHost)) return bare;
  return undefined;
}

/** Looks up a `PortalFramePayload` strictly scoped by `(hostId, portalId)` with ZERO cross-host bare fallback. */
export function selectPortalFrame(
  s: Pick<PortalState, "framesById"> & Partial<Pick<PortalState, "framesByKey" | "itemsById" | "itemsByKey">>,
  hostId: string | null | undefined,
  portalId: string | null | undefined,
): PortalFramePayload | undefined {
  if (!portalId) return undefined;
  const cleanHost = hostId?.trim() || "";
  const key = makePortalKey(cleanHost, portalId);
  if (s.framesByKey && cleanHost) {
    return s.framesByKey[key];
  }
  const direct = s.framesByKey?.[key];
  if (direct) return direct;
  const compositeInBare = s.framesById[key];
  if (compositeInBare) return compositeInBare;
  const bare = s.framesById[portalId];
  if (!bare) return undefined;
  if (!cleanHost) return bare;
  const owner = s.itemsByKey?.[key] ?? s.itemsById?.[portalId];
  if (owner && owner.hostId === cleanHost) return bare;
  return undefined;
}

/** Looks up a `PortalHeartbeatPayload` strictly scoped by `(hostId, portalId)` with ZERO cross-host bare fallback. */
export function selectPortalHeartbeat(
  s: Pick<PortalState, "heartbeatsById"> & Partial<Pick<PortalState, "heartbeatsByKey">>,
  hostId: string | null | undefined,
  portalId: string | null | undefined,
): PortalHeartbeatPayload | undefined {
  if (!portalId) return undefined;
  const cleanHost = hostId?.trim() || "";
  const key = makePortalKey(cleanHost, portalId);
  if (s.heartbeatsByKey && cleanHost) {
    return s.heartbeatsByKey[key];
  }
  return s.heartbeatsByKey?.[key] ?? s.heartbeatsById[key] ?? s.heartbeatsById[portalId];
}

/** Looks up `openSeq` strictly scoped by `(hostId, portalId)` with ZERO cross-host bare fallback. */
export function selectPortalOpenSeq(
  s: Pick<PortalState, "openSeqById"> & Partial<Pick<PortalState, "openSeqByKey">>,
  hostId: string | null | undefined,
  portalId: string | null | undefined,
): number {
  if (!portalId) return 0;
  const cleanHost = hostId?.trim() || "";
  const key = makePortalKey(cleanHost, portalId);
  if (s.openSeqByKey && cleanHost) {
    return s.openSeqByKey[key] ?? 0;
  }
  return s.openSeqByKey?.[key] ?? s.openSeqById[key] ?? s.openSeqById[portalId] ?? 0;
}

/** Looks up `openedAt` strictly scoped by `(hostId, portalId)` with ZERO cross-host bare fallback. */
export function selectPortalOpenedAt(
  s: Pick<PortalState, "openedAtById"> & Partial<Pick<PortalState, "openedAtByKey">>,
  hostId: string | null | undefined,
  portalId: string | null | undefined,
): number | undefined {
  if (!portalId) return undefined;
  const cleanHost = hostId?.trim() || "";
  const key = makePortalKey(cleanHost, portalId);
  if (s.openedAtByKey && cleanHost) {
    return s.openedAtByKey[key];
  }
  return s.openedAtByKey?.[key] ?? s.openedAtById[key] ?? s.openedAtById[portalId];
}

/** Looks up a `PortalFileTicket` strictly scoped by `(hostId, portalId)` with ZERO cross-host bare fallback. */
export function selectPortalTicket(
  s: Pick<PortalState, "ticketsById"> & Partial<Pick<PortalState, "ticketsByKey">>,
  hostId: string | null | undefined,
  portalId: string | null | undefined,
): PortalFileTicket | undefined {
  if (!portalId) return undefined;
  const cleanHost = hostId?.trim() || "";
  const key = makePortalKey(cleanHost, portalId);
  if (s.ticketsByKey && cleanHost) {
    return s.ticketsByKey[key];
  }
  return s.ticketsByKey?.[key] ?? s.ticketsById[key] ?? s.ticketsById[portalId];
}

/** Resolves a bare `portalId` to its owning `hostId` ONLY when strictly one host owns it (never guesses across collisions). */
function resolveUniquePortalHostId(itemsByKey: Record<string, PortalItem>, portalId: string): string {
  let matchedHostId = "";
  for (const item of Object.values(itemsByKey)) {
    if (item.id !== portalId || !item.hostId) continue;
    if (matchedHostId && matchedHostId !== item.hostId) return "";
    matchedHostId = item.hostId;
  }
  return matchedHostId;
}

export function filterVisiblePortalItems(opts: {
  itemsById: Record<string, PortalItem>;
  dismissedIds: Record<string, true>;
  dismissedByKey?: Record<string, true>;
  manualIds?: Record<string, true>;
  manualByKey?: Record<string, true>;
  openedAtById?: Record<string, number>;
  openedAtByKey?: Record<string, number>;
  agent: { deviceId: string; key: string };
  isTauriApp?: boolean;
  localHostId?: string | null;
}): PortalItem[] {
  if (!opts.agent.key) return [];
  const openedAtStrict = opts.openedAtByKey;
  return Object.values(opts.itemsById)
    .filter((i) => {
      if (i.hostId !== opts.agent.deviceId) return false;
      if (i.agentKey !== opts.agent.key) return false;
      const key = makePortalKey(i.hostId, i.id);
      if (opts.dismissedByKey) {
        if (opts.dismissedByKey[key]) return false;
      } else if (opts.dismissedIds[key] || opts.dismissedIds[i.id]) {
        return false;
      }
      return true;
    })
    .sort(
      (a, b) =>
        (openedAtStrict
          ? (openedAtStrict[makePortalKey(b.hostId, b.id)] ?? b.updatedAt)
          : (opts.openedAtById?.[makePortalKey(b.hostId, b.id)] ?? opts.openedAtById?.[b.id] ?? b.updatedAt)) -
          (openedAtStrict
            ? (openedAtStrict[makePortalKey(a.hostId, a.id)] ?? a.updatedAt)
            : (opts.openedAtById?.[makePortalKey(a.hostId, a.id)] ?? opts.openedAtById?.[a.id] ?? a.updatedAt)) ||
        a.id.localeCompare(b.id),
    );
}

/**
 * Filters host portal items shown inside `PortalViewerModal`: preserves strict agentKey
 * isolation for regular portals while always including unowned CLI OpenCU `computerUse`
 * sessions (and any explicitly active portal).
 */
export function filterHostPortalModalItems(
  itemsById: Record<string, PortalItem>,
  hostId: string,
  agentKey?: string,
  activePortalId?: string | null,
): PortalItem[] {
  return Object.values(itemsById)
    .filter((entry) => {
      if (entry.hostId !== hostId) return false;
      if (!agentKey) return true;
      if (entry.agentKey === agentKey) return true;
      if (activePortalId && entry.id === activePortalId) return true;
      return Boolean(entry.computerUse && !entry.agentKey);
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

const NON_INTERACTIVE_PORTAL_INPUT_TYPES = new Set<PortalInputAction["type"]>([
  "ack",
  "config",
  "promptPermission",
]);

/**
 * Returns true when sending `portal.input` for `item` is permitted.
 * Stream control actions (`ack`, `config`, `promptPermission`) remain allowed on any interactive
 * portal, whereas user input actions on OpenCU `computerUse` portals strictly require
 * `ownership === "user"` so agent-controlled / handoff / stopped sessions never fire doomed RPCs.
 */
export interface PortalLocalControlPolicy {
  /** True when viewing a physical OS window on the exact same computer as this Pocket desktop app. */
  isLocalPhysicalWindow: boolean;
  /** Safe initial control mode ("view" on local physical windows so pointer move never hijacks the OS mouse). */
  defaultControlMode: "view" | "pointer" | "trackpad";
  /** Whether pointer forwarding should be active automatically without explicit opt-in. */
  allowPointerPassthroughByDefault: boolean;
}

/**
 * Unified local-window read-only decision shared by PortalTabPane, PortalViewerModal, and FloatingPiP.
 * Viewing a physical OS window on the same computer MUST default to read-only ("view") so moving the
 * cursor across Pocket never warps the user's own hardware mouse cursor back onto the target window.
 */
export function resolvePortalLocalControlPolicy(opts: {
  isRemoteHost: boolean;
  item: Pick<PortalItem, "kind" | "computerUse"> | null | undefined;
  narrowViewport?: boolean;
}): PortalLocalControlPolicy {
  const item = opts.item;
  const isLocalPhysicalWindow = Boolean(
    !opts.isRemoteHost &&
      item &&
      item.kind === "window" &&
      item.computerUse?.platform !== "android" &&
      item.computerUse?.mode !== "agent-desktop",
  );
  if (isLocalPhysicalWindow) {
    return {
      isLocalPhysicalWindow: true,
      defaultControlMode: "view",
      allowPointerPassthroughByDefault: false,
    };
  }
  return {
    isLocalPhysicalWindow: false,
    defaultControlMode: opts.narrowViewport ? "trackpad" : "pointer",
    allowPointerPassthroughByDefault: true,
  };
}

export function canSendPortalInputForItem(
  item: Pick<PortalItem, "canInteract" | "computerUse" | "egoSpace"> | null | undefined,
  input?: Pick<PortalInputAction, "type">,
): boolean {
  if (item?.egoSpace?.pagePreview) return input?.type === "ack" || input?.type === "config";
  if (!item || !item.canInteract) return false;
  if (input && NON_INTERACTIVE_PORTAL_INPUT_TYPES.has(input.type)) return true;
  if (item.computerUse) {
    return item.computerUse.ownership === "user";
  }
  return true;
}

/**
 * Guard deciding whether `subscribePortalFrames` may use the local Tauri macOS binary
 * screen-recording fast path. OpenCU (`item.computerUse`) portals — including macOS OpenCU
 * and Android ADB sessions — MUST NEVER enter the local Mac window capture fast-path.
 */
export function shouldUseLocalMacWindowCapture(opts: {
  localBinaryCaptureSupported: boolean;
  isTauriApp: boolean;
  platform: string;
  localHostId: string | null | undefined;
  hostId: string;
  item?: Pick<PortalItem, "kind" | "windowId" | "computerUse" | "egoSpace"> | null;
}): boolean {
  return Boolean(
    opts.localBinaryCaptureSupported &&
      opts.isTauriApp &&
      opts.platform === "macos" &&
      opts.localHostId &&
      opts.localHostId === opts.hostId &&
      opts.item?.kind === "window" &&
      opts.item.windowId &&
      !opts.item.egoSpace?.pagePreview &&
      !opts.item.computerUse,
  );
}

/**
 * Merges incoming portal metadata while preserving monotonic `updatedAt` progress so
 * state / ownership / `agentHandoff` updates re-surface and sort accurately without
 * regressing on out-of-order snapshots.
 */
export function mergePortalItemUpdatedAt(
  prevItem: PortalItem | undefined,
  nextItem: PortalItem,
  eventAt?: number,
): PortalItem {
  if (!prevItem) return nextItem;
  const prevTs = typeof prevItem.updatedAt === "number" && Number.isFinite(prevItem.updatedAt) ? prevItem.updatedAt : 0;
  const nextTs = typeof nextItem.updatedAt === "number" && Number.isFinite(nextItem.updatedAt) ? nextItem.updatedAt : 0;
  const prevActionAt =
    typeof prevItem.aiBrowserLastActionAt === "number" && Number.isFinite(prevItem.aiBrowserLastActionAt)
      ? prevItem.aiBrowserLastActionAt
      : 0;
  const nextActionAt =
    typeof nextItem.aiBrowserLastActionAt === "number" && Number.isFinite(nextItem.aiBrowserLastActionAt)
      ? nextItem.aiBrowserLastActionAt
      : 0;
  const aibStateChanged =
    prevItem.aiBrowserOwnership !== nextItem.aiBrowserOwnership ||
    prevItem.aiBrowserCursor?.at !== nextItem.aiBrowserCursor?.at ||
    prevItem.aiBrowserStatusText !== nextItem.aiBrowserStatusText ||
    prevItem.aiBrowserPageLabel !== nextItem.aiBrowserPageLabel ||
    prevItem.url !== nextItem.url;
  const stateChanged =
    prevItem.computerUse?.ownership !== nextItem.computerUse?.ownership ||
    prevItem.computerUse?.handoffReason !== nextItem.computerUse?.handoffReason ||
    prevItem.computerUse?.statusText !== nextItem.computerUse?.statusText ||
    prevItem.computerUse?.mode !== nextItem.computerUse?.mode ||
    prevItem.computerUse?.cursor?.at !== nextItem.computerUse?.cursor?.at ||
    aibStateChanged;
  const evTs =
    stateChanged && typeof eventAt === "number" && Number.isFinite(eventAt) ? eventAt : 0;
  const mergedUpdatedAt = Math.max(prevTs, nextTs, evTs);

  const isAiOwned =
    nextItem.aiBrowserOwnership === "agentWorking" ||
    nextItem.aiBrowserOwnership === "agentHandoff";
  const cursorAt =
    typeof nextItem.aiBrowserCursor?.at === "number" && Number.isFinite(nextItem.aiBrowserCursor.at)
      ? nextItem.aiBrowserCursor.at
      : 0;
  let mergedActionAt = Math.max(prevActionAt, nextActionAt);
  if (isAiOwned && aibStateChanged) {
    mergedActionAt = Math.max(mergedActionAt, mergedUpdatedAt, cursorAt, evTs);
  }

  const updatedChanged = mergedUpdatedAt !== nextItem.updatedAt;
  const actionChanged = mergedActionAt > 0 && mergedActionAt !== nextItem.aiBrowserLastActionAt;
  if (!updatedChanged && !actionChanged) return nextItem;
  return {
    ...nextItem,
    ...(updatedChanged ? { updatedAt: mergedUpdatedAt } : {}),
    ...(actionChanged ? { aiBrowserLastActionAt: mergedActionAt } : {}),
  };
}

/**
 * Maps viewer client coordinates `(clientX, clientY)` onto `[0, 1]` coordinates of the
 * remote image rendered with `object-fit: contain` inside `(rectWidth x rectHeight)`.
 */
export function mapContainedPointer(opts: {
  clientX: number;
  clientY: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  imageWidth?: number;
  imageHeight?: number;
}): { nx: number; ny: number } {
  const { nx, ny } = mapZoomedStagePointer(opts);
  return { nx, ny };
}

/** Computes fitted base image box `(drawLeft, drawTop, drawW, drawH)` inside container `(boxW x boxH)`. */
export function computeContainedRect(
  boxW: number,
  boxH: number,
  imageWidth?: number,
  imageHeight?: number,
): { drawLeft: number; drawTop: number; drawW: number; drawH: number } {
  if (boxW <= 0 || boxH <= 0) return { drawLeft: 0, drawTop: 0, drawW: 1, drawH: 1 };
  let drawLeft = 0;
  let drawTop = 0;
  let drawW = boxW;
  let drawH = boxH;
  if (imageWidth && imageHeight && imageWidth > 0 && imageHeight > 0) {
    const imgAspect = imageWidth / imageHeight;
    const boxAspect = boxW / boxH;
    if (boxAspect > imgAspect) {
      drawH = boxH;
      drawW = boxH * imgAspect;
      drawLeft = (boxW - drawW) / 2;
    } else {
      drawW = boxW;
      drawH = rectHeightScaled(boxW, imgAspect);
      drawTop = (boxH - drawH) / 2;
    }
  }
  return { drawLeft, drawTop, drawW, drawH };
}

function rectHeightScaled(boxW: number, imgAspect: number): number {
  return boxW / imgAspect;
}

/**
 * Maps viewer client coordinates onto `[0, 1]` coordinates of the remote frame with optional
 * stage zoom (`>= 1`) and centered pan offsets (`panX`, `panY` in CSS pixels).
 */
export function mapZoomedStagePointer(opts: {
  clientX: number;
  clientY: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  imageWidth?: number;
  imageHeight?: number;
  zoom?: number;
  panX?: number;
  panY?: number;
}): { nx: number; ny: number; inside: boolean } {
  const {
    clientX,
    clientY,
    rectLeft,
    rectTop,
    rectWidth,
    rectHeight,
    imageWidth,
    imageHeight,
    zoom = 1,
    panX = 0,
    panY = 0,
  } = opts;
  if (rectWidth <= 0 || rectHeight <= 0) return { nx: 0.5, ny: 0.5, inside: false };
  const z = Math.max(0.5, zoom);
  const { drawLeft, drawTop, drawW, drawH } = computeContainedRect(rectWidth, rectHeight, imageWidth, imageHeight);
  const px = clientX - rectLeft;
  const py = clientY - rectTop;
  const unzoomX = (px - rectWidth / 2 - panX) / z + rectWidth / 2;
  const unzoomY = (py - rectHeight / 2 - panY) / z + rectHeight / 2;
  const rawNx = (unzoomX - drawLeft) / Math.max(1, drawW);
  const rawNy = (unzoomY - drawTop) / Math.max(1, drawH);
  return {
    nx: Math.min(1, Math.max(0, rawNx)),
    ny: Math.min(1, Math.max(0, rawNy)),
    inside: rawNx >= 0 && rawNx <= 1 && rawNy >= 0 && rawNy <= 1,
  };
}

/** Integrates relative trackpad movement `(dxPx, dyPx)` with pointer acceleration and clamping. */
export function stepTrackpadCursor(
  cur: { nx: number; ny: number },
  dxPx: number,
  dyPx: number,
  stageWidth: number,
  stageHeight: number,
): { nx: number; ny: number } {
  const w = Math.max(120, stageWidth);
  const h = Math.max(120, stageHeight);
  const speed = Math.hypot(dxPx, dyPx);
  const accel = 1 + Math.min(1.8, speed / 18) * 0.55;
  return {
    nx: Math.min(1, Math.max(0, cur.nx + (dxPx * accel) / w)),
    ny: Math.min(1, Math.max(0, cur.ny + (dyPx * accel) / h)),
  };
}

interface PortalState {
  itemsById: Record<string, PortalItem>;
  framesById: Record<string, PortalFramePayload>;
  heartbeatsById: Record<string, PortalHeartbeatPayload>;
  ticketsById: Record<string, PortalFileTicket>;
  /** Authoritative host-scoped maps keyed by `${hostId}:${portalId}` so identical bare IDs across hosts never collide. */
  itemsByKey: Record<string, PortalItem>;
  framesByKey: Record<string, PortalFramePayload>;
  heartbeatsByKey: Record<string, PortalHeartbeatPayload>;
  ticketsByKey: Record<string, PortalFileTicket>;
  capsByHost: Record<string, HostPortalCapabilities>;
  windowsByHost: Record<string, RemoteWindowInfo[]>;
  dismissedIds: Record<string, true>;
  manualIds: Record<string, true>;
  openSeqById: Record<string, number>;
  openedAtById: Record<string, number>;
  dismissedByKey: Record<string, true>;
  manualByKey: Record<string, true>;
  openSeqByKey: Record<string, number>;
  openedAtByKey: Record<string, number>;
}

const initialState: PortalState = {
  itemsById: {},
  framesById: {},
  heartbeatsById: {},
  ticketsById: {},
  itemsByKey: {},
  framesByKey: {},
  heartbeatsByKey: {},
  ticketsByKey: {},
  capsByHost: {},
  windowsByHost: {},
  dismissedIds: {},
  manualIds: {},
  openSeqById: {},
  openedAtById: {},
  dismissedByKey: {},
  manualByKey: {},
  openSeqByKey: {},
  openedAtByKey: {},
};

export interface PortalResolvedTransport {
  kind: PortalFrameTransport;
  isDirect: boolean;
  label: string;
  addr: string | null;
  rttMs: number | null;
}

const DIRECT_TRANSPORT_LABELS: Record<PortalFrameTransport, string> = {
  local: "本机直连", "lan-p2p": "局域网 P2P", "vpn-p2p": "Tailscale P2P",
  "mapped-tcp-p2p": "直连(路由器映射)", "native-udp-p2p": "直连(UDP穿透)",
  "webrtc-p2p": "WebRTC P2P", relay: "中继转发",
};

/** Resolves actual portal transport strictly from the live direct socket or measured frame delivery path. */
export function resolvePortalTransport(
  hostId: string,
  localHostId?: string | null,
  frame?: PortalFramePayload | null,
): PortalResolvedTransport {
  const link = getDirectLink(hostId);
  if (link?.open) {
    return {
      kind: link.linkKind, isDirect: true,
      label: resolvePortalDirectTransportLabel(link.linkKind, link.meshProvider),
      addr: link.displayAddr, rttMs: link.getRttMs(),
    };
  }
  if (localHostId && hostId === localHostId && frame?.transport === "local") {
    return { kind: "local", isDirect: true, label: DIRECT_TRANSPORT_LABELS.local, addr: "127.0.0.1", rttMs: null };
  }
  return { kind: "relay", isDirect: false, label: DIRECT_TRANSPORT_LABELS.relay, addr: null, rttMs: null };
}

let state: PortalState = initialState;
const listeners = new Set<() => void>();
const unsupportedHostVersions = new Map<string, string>();
const PORTAL_WATCHER_GRACE_MS = 120_000;
interface HostPortalWatcherEntry {
  refs: number;
  disposeTimer?: ReturnType<typeof setTimeout>;
  stop: () => void;
  suspended?: boolean;
}
interface HostPortalFrameSubController {
  portalId: string;
  suspend: () => void;
  resume: () => void;
  isSuspended: () => boolean;
  forceResubscribe?: (opts?: { disableVideoCodecs?: boolean }) => void;
}
const hostPortalWatchers = new Map<string, HostPortalWatcherEntry>();
const hostPortalSuspensions = new Map<string, number>();
const activePortalFrameSubscriptions = new Map<string, Set<HostPortalFrameSubController>>();

function hostVersionKey(hostId: string): string {
  const dev = liveStore.get().devices[hostId];
  return `${dev?.version ?? ""}:${dev?.online ? 1 : 0}`;
}

const UNSUPPORTED_PORTAL_CAPS: HostPortalCapabilities = {
  platform: "unknown",
  sessionType: "headless",
  canListWindows: false,
  canCaptureWindow: false,
  canCaptureScreen: false,
  canInjectInput: false,
  hasCdpBrowser: false,
};

export function isHostPortalUnsupported(hostId: string): boolean {
  const cached = unsupportedHostVersions.get(hostId);
  if (!cached) return false;
  if (cached === hostVersionKey(hostId)) return true;
  unsupportedHostVersions.delete(hostId);
  return false;
}

export function isPortalUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  const msg = String((err as { message?: unknown; error?: unknown }).message ?? (err as { error?: unknown }).error ?? "");
  if (code === "unsupported") return true;
  return /unknown method\s+portal\.|unknown stream\b|unsupported.*portal/i.test(msg);
}

export function markHostPortalUnsupported(hostId: string): void {
  unsupportedHostVersions.set(hostId, hostVersionKey(hostId));
}

export function getPortalWatcherSnapshotForTest(
  hostId: string,
): { refs: number; hasDisposeTimer: boolean; suspended?: boolean } | null {
  const cur = hostPortalWatchers.get(hostId);
  if (!cur) return null;
  return {
    refs: cur.refs,
    hasDisposeTimer: cur.disposeTimer !== undefined,
    ...(cur.suspended ? { suspended: true } : {}),
  };
}

export function getPortalFrameSubsSnapshotForTest(hostId: string): {
  frameSubs: number;
  suspendedFrameSubs: number;
} {
  const frameSet = activePortalFrameSubscriptions.get(hostId);
  const frameSubs = frameSet?.size ?? 0;
  let suspendedFrameSubs = 0;
  if (frameSet) {
    for (const sub of frameSet) {
      if (sub.isSuspended()) suspendedFrameSubs += 1;
    }
  }
  return { frameSubs, suspendedFrameSubs };
}

export function isHostPortalSuspended(hostId: string): boolean {
  return (hostPortalSuspensions.get(hostId) ?? 0) > 0;
}

const CURSOR_CLOCK_SKEW_CLAMP_MS = 500;
/** Hard cap on per-portal cursor clock caches so 7x24h portal churn stays bounded. */
const MAX_PORTAL_CURSOR_CACHE_ENTRIES = 512;
const lastRawCursorByKey = new Map<string, { sig: string; normalizedAt: number }>();

function setPortalCursorCacheEntry(cacheKey: string, value: { sig: string; normalizedAt: number }): void {
  lastRawCursorByKey.delete(cacheKey);
  lastRawCursorByKey.set(cacheKey, value);
  while (lastRawCursorByKey.size > MAX_PORTAL_CURSOR_CACHE_ENTRIES) {
    const oldest = lastRawCursorByKey.keys().next().value;
    if (oldest === undefined) break;
    lastRawCursorByKey.delete(oldest);
  }
}

function rawCursorSignature(c: BrowserCursorOverlay): string {
  return `${c.at}|${c.x}|${c.y}|${c.op ?? ""}|${c.label ?? ""}|${c.fromX ?? ""}|${c.fromY ?? ""}`;
}

function clearPortalCursorCache(portalId: string, hostId?: string): void {
  const key = makePortalKey(hostId, portalId);
  lastRawCursorByKey.delete(`${key}:aib`);
  lastRawCursorByKey.delete(`${key}:cu`);
  if (key !== portalId) {
    lastRawCursorByKey.delete(`${portalId}:aib`);
    lastRawCursorByKey.delete(`${portalId}:cu`);
  }
}

/**
 * Normalizes a remote host's cursor timestamp against the local viewer's clock so
 * cross-host clock skew (>500ms) never prematurely hides or freezes the virtual cursor.
 * Unchanged cursor payloads reuse their cached normalized timestamp so idle cursors
 * still expire cleanly instead of being artificially refreshed.
 */
export function normalizePortalCursorClock(
  cursor: BrowserCursorOverlay | undefined,
  prevNormalizedCursor: BrowserCursorOverlay | undefined,
  cacheKey: string,
  nowMs = Date.now(),
): BrowserCursorOverlay | undefined {
  if (!cursor) {
    lastRawCursorByKey.delete(cacheKey);
    return undefined;
  }
  const sig = rawCursorSignature(cursor);
  let cached = lastRawCursorByKey.get(cacheKey);
  if (
    !cached &&
    prevNormalizedCursor &&
    prevNormalizedCursor.x === cursor.x &&
    prevNormalizedCursor.y === cursor.y &&
    prevNormalizedCursor.op === cursor.op &&
    prevNormalizedCursor.label === cursor.label
  ) {
    const suffix = `:${cacheKey}`;
    let matched: { sig: string; normalizedAt: number } | undefined;
    let ambiguous = false;
    for (const [k, entry] of lastRawCursorByKey.entries()) {
      if (!k.endsWith(suffix)) continue;
      if (entry.sig === sig && entry.normalizedAt === prevNormalizedCursor.at) {
        if (matched) {
          ambiguous = true;
          break;
        }
        matched = entry;
      }
    }
    if (matched && !ambiguous) {
      cached = matched;
    }
  }
  if (cached && cached.sig === sig) {
    return cursor.at === cached.normalizedAt ? cursor : { ...cursor, at: cached.normalizedAt };
  }
  if (
    !cached &&
    prevNormalizedCursor &&
    prevNormalizedCursor.at === cursor.at &&
    prevNormalizedCursor.x === cursor.x &&
    prevNormalizedCursor.y === cursor.y &&
    (prevNormalizedCursor.op ?? "") === (cursor.op ?? "")
  ) {
    setPortalCursorCacheEntry(cacheKey, { sig, normalizedAt: prevNormalizedCursor.at });
    return cursor;
  }
  const skew = Math.abs(nowMs - cursor.at);
  const normalizedAt = !Number.isFinite(cursor.at) || skew > CURSOR_CLOCK_SKEW_CLAMP_MS ? nowMs : cursor.at;
  setPortalCursorCacheEntry(cacheKey, { sig, normalizedAt });
  return normalizedAt === cursor.at ? cursor : { ...cursor, at: normalizedAt };
}

function normalizePortalItemCursors(
  item: PortalItem,
  prevItem: PortalItem | undefined,
  isOpened: boolean,
  nowMs = Date.now(),
): PortalItem {
  const itemKey = makePortalKey(item.hostId, item.id);
  if (isOpened) {
    clearPortalCursorCache(item.id, item.hostId);
  }
  const nextAibCursor = normalizePortalCursorClock(
    item.aiBrowserCursor,
    isOpened ? undefined : prevItem?.aiBrowserCursor,
    `${itemKey}:aib`,
    nowMs,
  );
  const nextCuCursor = item.computerUse
    ? normalizePortalCursorClock(
        item.computerUse.cursor,
        isOpened ? undefined : prevItem?.computerUse?.cursor,
        `${itemKey}:cu`,
        nowMs,
      )
    : undefined;
  if (!item.computerUse) {
    lastRawCursorByKey.delete(`${itemKey}:cu`);
  }
  const aibChanged = nextAibCursor !== item.aiBrowserCursor;
  const cuChanged = Boolean(item.computerUse && nextCuCursor !== item.computerUse.cursor);
  if (!aibChanged && !cuChanged) return item;
  return {
    ...item,
    ...(aibChanged ? { aiBrowserCursor: nextAibCursor } : {}),
    ...(cuChanged && item.computerUse
      ? { computerUse: { ...item.computerUse, cursor: nextCuCursor } }
      : {}),
  };
}

export function resetPortalClientStateForTest(): void {
  unsupportedHostVersions.clear();
  closedPortals.clear();
  closedPortalTombstones.clear();
  lastRawCursorByKey.clear();
  localBinaryCaptureSupported = true;
  for (const w of hostPortalWatchers.values()) {
    if (w.disposeTimer !== undefined) {
      clearTimeout(w.disposeTimer);
      w.disposeTimer = undefined;
    }
    w.stop();
  }
  for (const set of activePortalFrameSubscriptions.values()) {
    for (const sub of set) sub.suspend();
  }
  hostPortalWatchers.clear();
  hostPortalSuspensions.clear();
  activePortalFrameSubscriptions.clear();
  state = initialState;
}

function setState(updater: (prev: PortalState) => PortalState): void {
  const prev = state;
  let next = updater(prev);
  if (next === prev) return;
  const itemsChanged = next.itemsByKey !== prev.itemsByKey;
  const framesChanged = next.framesByKey !== prev.framesByKey;
  const heartbeatsChanged = next.heartbeatsByKey !== prev.heartbeatsByKey;
  const ticketsChanged = next.ticketsByKey !== prev.ticketsByKey;
  const dismissedChanged = next.dismissedByKey !== prev.dismissedByKey;
  const manualChanged = next.manualByKey !== prev.manualByKey;
  const openSeqChanged = next.openSeqByKey !== prev.openSeqByKey;
  const openedAtChanged = next.openedAtByKey !== prev.openedAtByKey;
  if (
    itemsChanged ||
    framesChanged ||
    heartbeatsChanged ||
    ticketsChanged ||
    dismissedChanged ||
    manualChanged ||
    openSeqChanged ||
    openedAtChanged
  ) {
    next = {
      ...next,
      ...(itemsChanged ? { itemsById: projectHostScopedRecord(next.itemsByKey, (_k, v) => v.id) } : {}),
      ...(framesChanged ? { framesById: projectHostScopedRecord(next.framesByKey, (_k, v) => v.portalId) } : {}),
      ...(heartbeatsChanged
        ? { heartbeatsById: projectHostScopedRecord(next.heartbeatsByKey, (_k, v) => v.portalId) }
        : {}),
      ...(ticketsChanged
        ? { ticketsById: projectHostScopedRecord(next.ticketsByKey, (k) => parsePortalKey(k).portalId) }
        : {}),
      ...(dismissedChanged
        ? { dismissedIds: projectHostScopedRecord(next.dismissedByKey, (k) => parsePortalKey(k).portalId) }
        : {}),
      ...(manualChanged
        ? { manualIds: projectHostScopedRecord(next.manualByKey, (k) => parsePortalKey(k).portalId) }
        : {}),
      ...(openSeqChanged
        ? { openSeqById: projectHostScopedRecord(next.openSeqByKey, (k) => parsePortalKey(k).portalId) }
        : {}),
      ...(openedAtChanged
        ? { openedAtById: projectHostScopedRecord(next.openedAtByKey, (k) => parsePortalKey(k).portalId) }
        : {}),
    };
  }
  state = next;
  for (const fn of listeners) fn();
}

/** Formats a PortalItem's title cleanly: strips verbose raw OAuth query strings and extracts readable labels. */
export function formatPortalDisplayTitle(item: Pick<PortalItem, "title" | "url" | "kind" | "egoSpace" | "highlightName" | "targetPath">): string {
  if (item.egoSpace?.spaceName) {
    return item.egoSpace.activeTabTitle
      ? `${item.egoSpace.spaceName} · ${item.egoSpace.activeTabTitle}`
      : `浏览器空间 · ${item.egoSpace.spaceName}`;
  }
  const raw = (item.title || "").trim();
  const formatUrl = (urlStr: string): string | null => {
    try {
      const u = new URL(urlStr);
      const host = u.port ? `${u.hostname}:${u.port}` : u.hostname;
      const pathLower = `${u.pathname}${u.search}`.toLowerCase();
      if (/oauth|authorize|auth|login|signin|sso|callback|token/.test(pathLower)) {
        return `${host} · 登录授权`;
      }
      const cleanPath = u.pathname.replace(/\/+$/, "");
      if (!cleanPath || cleanPath === "/") return host;
      const shortPath = cleanPath.length > 22 ? `${cleanPath.slice(0, 19)}…` : cleanPath;
      return `${host}${shortPath}`;
    } catch {
      return null;
    }
  };
  if (raw && !/^https?:\/\//i.test(raw)) {
    return raw.length > 42 ? `${raw.slice(0, 41)}…` : raw;
  }
  const candidate = raw || item.url || "";
  if (/^https?:\/\//i.test(candidate)) {
    const formatted = formatUrl(candidate);
    if (formatted) return formatted;
  }
  if (item.highlightName) return item.highlightName;
  if (item.targetPath) return item.targetPath.split(/[\\/]/).pop() || item.targetPath;
  return item.kind === "browser" ? "远程浏览器" : item.kind === "window" ? "系统窗口" : "实时预览";
}

/** Preserve human titles on hover while keeping raw URLs and their query parameters private. */
export function formatPortalTooltipTitle(item: Parameters<typeof formatPortalDisplayTitle>[0]): string {
  const title = item.title?.trim();
  if (title && !item.egoSpace?.spaceName && !/^https?:\/\//i.test(title)) return title;
  return formatPortalDisplayTitle(item);
}

export const portalStore = {
  get: () => state,
  subscribe: (fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  use<T>(selector: (s: PortalState) => T): T {
    const selectorRef = useRef(selector);
    selectorRef.current = selector;
    const [val, setVal] = useState(() => selector(state));
    const current = selector(state);
    useEffect(() => {
      setVal((prev) => {
        const next = selectorRef.current(state);
        return Object.is(prev, next) ? prev : next;
      });
      return portalStore.subscribe(() => {
        setVal((prev) => {
          const next = selectorRef.current(state);
          return Object.is(prev, next) ? prev : next;
        });
      });
    }, []);
    return Object.is(val, current) ? val : current;
  },
};

export function ingestPortalStreamEvent(ev: unknown, hostId?: string): void {
  if (!ev || typeof ev !== "object") return;
  const e = ev as Partial<PortalStreamEvent>;
  if (e.kind === "portal_event" && e.item) {
    const rawItem = e.item;
    const resolvedHostId = rawItem.hostId || hostId || "";
    const item: PortalItem = resolvedHostId && !rawItem.hostId ? { ...rawItem, hostId: resolvedHostId } : rawItem;
    const key = makePortalKey(resolvedHostId, item.id);
    if (e.action === "closed") {
      const prevItem = selectPortalItem(state, resolvedHostId, item.id);
      const closedItem: PortalItem = prevItem
        ? { ...prevItem, ...item, ...(resolvedHostId ? { hostId: resolvedHostId } : {}) }
        : item;
      clearPortalCursorCache(item.id, resolvedHostId);
      recordPortalClosedTombstone(resolvedHostId, item.id);
      setState((prev) => {
        if (!prev.itemsByKey[key] && !prev.framesByKey[key] && !prev.heartbeatsByKey[key]) return prev;
        const itemsByKey = { ...prev.itemsByKey };
        delete itemsByKey[key];
        const framesByKey = { ...prev.framesByKey };
        delete framesByKey[key];
        const heartbeatsByKey = { ...prev.heartbeatsByKey };
        delete heartbeatsByKey[key];
        const ticketsByKey = { ...prev.ticketsByKey };
        delete ticketsByKey[key];
        const openedAtByKey = { ...prev.openedAtByKey };
        delete openedAtByKey[key];
        return { ...prev, itemsByKey, framesByKey, heartbeatsByKey, ticketsByKey, openedAtByKey };
      });
      notifyPortalClosed(closedItem);
    } else {
      if (e.action === "opened") {
        clearPortalClosedTombstone(resolvedHostId, item.id);
      } else if (isPortalMarkedClosed(resolvedHostId, item.id)) {
        // Ignore stale post-close `updated` events so closed portals are never resurrected.
        return;
      }
      const nowMs = Date.now();
      setState((prev) => {
        const dismissedByKey = { ...prev.dismissedByKey };
        const openSeqByKey = { ...prev.openSeqByKey };
        const openedAtByKey = { ...prev.openedAtByKey };
        const prevItem = prev.itemsByKey[key];
        const normalizedItem = normalizePortalItemCursors(
          item,
          prevItem,
          e.action === "opened",
          nowMs,
        );
        if (e.action === "opened") {
          delete dismissedByKey[key];
          delete dismissedByKey[item.id];
          openSeqByKey[key] = (openSeqByKey[key] ?? 0) + 1;
          openedAtByKey[key] = e.at ?? normalizedItem.updatedAt ?? nowMs;
        } else if (openedAtByKey[key] === undefined) {
          openedAtByKey[key] = prevItem?.updatedAt ?? normalizedItem.updatedAt ?? normalizedItem.createdAt;
        }
        const storedItem =
          e.action === "opened" || !prevItem
            ? normalizedItem
            : mergePortalItemUpdatedAt(prevItem, normalizedItem, e.at);
        const evictStaleFrame = Boolean(prev.framesByKey[key] && hasPortalItemTargetSwitched(prevItem, storedItem));
        const framesByKey = evictStaleFrame ? (({ [key]: _drop, ...rest }) => rest)(prev.framesByKey) : prev.framesByKey;
        return { ...prev, itemsByKey: { ...prev.itemsByKey, [key]: storedItem }, framesByKey, dismissedByKey, openSeqByKey, openedAtByKey };
      });
    }
    return;
  }
  const pulse = sanitizePortalPulseMessage(ev);
  if (pulse) {
    const pHostId = hostId || resolveUniquePortalHostId(state.itemsByKey, pulse.portalId);
    if (pHostId && isPortalMarkedClosed(pHostId, pulse.portalId)) return;
    dispatchDirectPulse(pHostId || hostId, pulse.portalId, { kind: "portal_pulse", pulse });
    return;
  }
  if (e.kind === "portal_heartbeat" && e.portalId) {
    const hb = e as PortalHeartbeatPayload;
    const hbHostId = hostId || resolveUniquePortalHostId(state.itemsByKey, hb.portalId);
    if (hbHostId && isPortalMarkedClosed(hbHostId, hb.portalId)) return;
    const hbKey = makePortalKey(hbHostId, hb.portalId);
    setState((prev) => ({ ...prev, heartbeatsByKey: { ...prev.heartbeatsByKey, [hbKey]: hb } }));
    dispatchDirectPulse(hbHostId || hostId, hb.portalId, { kind: "portal_heartbeat", heartbeat: hb });
    return;
  }
  if (e.kind === "portal_frame" && e.portalId && (e.data || e.rawBytes)) {
    const raw = e as PortalFramePayload;
    const frameHostId = hostId || resolveUniquePortalHostId(state.itemsByKey, raw.portalId);
    if (frameHostId && isPortalMarkedClosed(frameHostId, raw.portalId)) return;
    const frameKey = makePortalKey(frameHostId, raw.portalId);
    const resolvedTransport =
      raw.transport ??
      (hostId ? (getDirectLink(hostId)?.linkKind ?? "relay") : undefined);
    const frame: PortalFramePayload = {
      ...raw,
      byteLength:
        raw.byteLength ??
        raw.rawBytes?.byteLength ??
        (raw.data ? Math.floor((raw.data.length * 3) / 4) : 0),
      ...(resolvedTransport ? { transport: resolvedTransport } : {}),
    };
    const directActive = hasDirectFrameListeners(frameHostId || hostId, frame.portalId);
    if (directActive) {
      dispatchDirectFrame(frameHostId || hostId, frame);
      // Throttle React store updates while direct canvas listeners own high-FPS rendering.
      const dKey = directFrameKey(frameHostId || hostId, frame.portalId);
      const prevState = portalStore.get();
      const curFrame = prevState.framesByKey[frameKey];
      const existing = prevState.itemsByKey[frameKey];
      const metaChanged = Boolean(
        !curFrame ||
          (existing &&
            (existing.streamError ||
              existing.width !== frame.width ||
              existing.height !== frame.height ||
              (!existing.egoSpace && frame.url && frame.url !== existing.url))),
      );
      const now = Date.now();
      const lastCommit = lastDirectStoreCommitAt.get(dKey) ?? 0;
      if (!metaChanged && now - lastCommit < 1_200) {
        return;
      }
      lastDirectStoreCommitAt.set(dKey, now);
    }
    setState((prev) => {
      const cur = prev.framesByKey[frameKey];
      if (cur && cur.seq >= frame.seq && cur.at >= frame.at) return prev;
      const existing = prev.itemsByKey[frameKey];
      let nextItem: PortalItem | undefined;
      if (existing) {
        const isEgo = Boolean(existing.egoSpace);
        const isAiBrowser = Boolean(existing.aiBrowserSpaceId);
        const hadError = Boolean(existing.streamError);
        const urlChanged = Boolean(!isEgo && frame.url && frame.url !== existing.url);
        const titleChanged = Boolean(!isEgo && !isAiBrowser && frame.title && frame.title !== existing.title);
        const sizeChanged = existing.width !== frame.width || existing.height !== frame.height;
        if (hadError || urlChanged || titleChanged || sizeChanged) {
          const { streamError: _clearedError, ...restExisting } = existing;
          nextItem = {
            ...restExisting,
            ...(urlChanged && frame.url
              ? { url: frame.url, ...(isAiBrowser ? {} : { subtitle: frame.url }) }
              : {}),
            ...(titleChanged && frame.title ? { title: frame.title } : {}),
            width: frame.width,
            height: frame.height,
          };
        }
      }
      return {
        ...prev,
        framesByKey: { ...prev.framesByKey, [frameKey]: frame },
        ...(nextItem ? { itemsByKey: { ...prev.itemsByKey, [frameKey]: nextItem } } : {}),
      };
    });
  }
}

export type DirectPortalTelemetryEvent =
  | { kind: "portal_pulse"; pulse: PortalPulseMessage }
  | { kind: "portal_heartbeat"; heartbeat: PortalHeartbeatPayload };

const directFrameListeners = new Map<string, Set<(frame: PortalFramePayload) => void>>();
const directPulseListeners = new Map<string, Set<(ev: DirectPortalTelemetryEvent) => void>>();
const lastDirectStoreCommitAt = new Map<string, number>();

function directFrameKey(hostId: string | undefined, portalId: string): string {
  return hostId ? `${hostId}\u0000${portalId}` : portalId;
}

export function subscribePortalPulseDirect(hostId: string, portalId: string, cb: (ev: DirectPortalTelemetryEvent) => void): () => void {
  const key = directFrameKey(hostId, portalId);
  let set = directPulseListeners.get(key);
  if (!set) { set = new Set(); directPulseListeners.set(key, set); }
  set.add(cb);
  return () => { const s = directPulseListeners.get(key); if (!s) return; s.delete(cb); if (s.size === 0) directPulseListeners.delete(key); };
}

function dispatchDirectPulse(hostId: string | undefined, portalId: string, ev: DirectPortalTelemetryEvent): void {
  const scoped = directPulseListeners.get(directFrameKey(hostId, portalId));
  if (scoped) for (const cb of scoped) cb(ev);
  if (hostId) { const bare = directPulseListeners.get(portalId); if (bare) for (const cb of bare) cb(ev); }
}

/** Zero-React-render frame subscription for high-FPS `<canvas>` renderers (`PortalRemoteStage`). */
export function subscribePortalFrameDirect(hostId: string, portalId: string, cb: (frame: PortalFramePayload) => void): () => void {
  const key = directFrameKey(hostId, portalId);
  let set = directFrameListeners.get(key);
  if (!set) { set = new Set(); directFrameListeners.set(key, set); }
  set.add(cb);
  const existing = selectPortalFrame(portalStore.get(), hostId, portalId);
  if (existing) cb(existing);
  return () => { const s = directFrameListeners.get(key); if (!s) return; s.delete(cb); if (s.size === 0) { directFrameListeners.delete(key); lastDirectStoreCommitAt.delete(key); } };
}

function hasDirectFrameListeners(hostId: string | undefined, portalId: string): boolean {
  const scoped = directFrameListeners.get(directFrameKey(hostId, portalId));
  if (scoped && scoped.size > 0) return true;
  const bare = directFrameListeners.get(portalId);
  return Boolean(bare && bare.size > 0);
}

function dispatchDirectFrame(hostId: string | undefined, frame: PortalFramePayload): void {
  const scoped = directFrameListeners.get(directFrameKey(hostId, frame.portalId));
  if (scoped) {
    for (const cb of scoped) cb(frame);
  }
  if (hostId) {
    const bare = directFrameListeners.get(frame.portalId);
    if (bare) {
      for (const cb of bare) cb(frame);
    }
  }
}

/**
 * Pure snapshot reconciliation for one host's portal map: removes any portals belonging to `hostId`
 * that disappeared from the authoritative `liveItems` list and upserts all live entries without
 * colliding with identical bare IDs owned by other hosts.
 */
export function reconcilePortalItemsForHost(
  prevItemsById: Record<string, PortalItem>,
  hostId: string,
  liveItems: readonly PortalItem[],
): Record<string, PortalItem> {
  const byKey: Record<string, PortalItem> = {};
  const liveIds = new Set(liveItems.map((it) => it.id));
  for (const it of Object.values(prevItemsById)) {
    if (it.hostId === hostId && !liveIds.has(it.id)) continue;
    byKey[makePortalKey(it.hostId, it.id)] = it;
  }
  for (const rawItem of liveItems) {
    const item = rawItem.hostId ? rawItem : { ...rawItem, hostId };
    const key = makePortalKey(item.hostId, item.id);
    const prevItem = byKey[key];
    byKey[key] = mergePortalItemUpdatedAt(prevItem, normalizePortalItemCursors(item, prevItem, false));
  }
  return projectHostScopedRecord(byKey, (_k, v) => v.id);
}

function reconcilePortalItemsByKeyForHost(
  prevItemsByKey: Record<string, PortalItem>,
  hostId: string,
  liveItems: readonly PortalItem[],
): Record<string, PortalItem> {
  const liveKeys = new Set(liveItems.map((it) => makePortalKey(it.hostId || hostId, it.id)));
  const next: Record<string, PortalItem> = {};
  for (const [key, it] of Object.entries(prevItemsByKey)) {
    if (it.hostId === hostId && !liveKeys.has(key)) continue;
    next[key] = it;
  }
  for (const rawItem of liveItems) {
    const item = rawItem.hostId ? rawItem : { ...rawItem, hostId };
    const key = makePortalKey(item.hostId, item.id);
    const prevItem = prevItemsByKey[key];
    next[key] = mergePortalItemUpdatedAt(prevItem, normalizePortalItemCursors(item, prevItem, false));
  }
  return next;
}

/**
 * Pure pruning of zombie AI-browser portals on `hostId` contradicted by an authoritative
 * `browser.status` response (`liveSpaceIds`). Non-AI-browser portals & other hosts stay untouched.
 */
export function pruneAiBrowserPortalsNotInSpaces(
  prevItemsById: Record<string, PortalItem>,
  hostId: string,
  liveSpaceIds: ReadonlySet<string>,
): Record<string, PortalItem> {
  let changed = false;
  const next: Record<string, PortalItem> = {};
  for (const [id, it] of Object.entries(prevItemsById)) {
    if (it.hostId === hostId && it.aiBrowserSpaceId && !liveSpaceIds.has(it.aiBrowserSpaceId)) {
      changed = true;
      continue;
    }
    next[id] = it;
  }
  return changed ? next : prevItemsById;
}

/** Evicts stale AI-browser portals for `hostId` absent from `liveSpaceIds` from `portalStore`. */
export function reconcileHostAiBrowserPortals(hostId: string, liveSpaceIds: ReadonlySet<string>): void {
  if (!hostId) return;
  setState((prev) => {
    const nextItemsByKey = pruneAiBrowserPortalsNotInSpaces(prev.itemsByKey, hostId, liveSpaceIds);
    if (nextItemsByKey === prev.itemsByKey) return prev;
    const framesByKey = { ...prev.framesByKey };
    const heartbeatsByKey = { ...prev.heartbeatsByKey };
    const ticketsByKey = { ...prev.ticketsByKey };
    const openedAtByKey = { ...prev.openedAtByKey };
    for (const key of Object.keys(prev.itemsByKey)) {
      if (!nextItemsByKey[key]) {
        delete framesByKey[key];
        delete heartbeatsByKey[key];
        delete ticketsByKey[key];
        delete openedAtByKey[key];
      }
    }
    return {
      ...prev,
      itemsByKey: nextItemsByKey,
      framesByKey,
      heartbeatsByKey,
      ticketsByKey,
      openedAtByKey,
    };
  });
}

/** Immediately removes all portals bound to `(hostId, spaceId)` when a browser space is deleted. */
export function removeAiBrowserSpacePortals(hostId: string, spaceId: string): void {
  if (!hostId || !spaceId) return;
  const canonicalId = `ptl-aib-${spaceId}`;
  setState((prev) => {
    const doomedKeys: string[] = [];
    for (const [key, it] of Object.entries(prev.itemsByKey)) {
      if (it.hostId === hostId && (it.aiBrowserSpaceId === spaceId || it.id === canonicalId)) {
        doomedKeys.push(key);
      }
    }
    if (!doomedKeys.length) return prev;
    const itemsByKey = { ...prev.itemsByKey };
    const framesByKey = { ...prev.framesByKey };
    const heartbeatsByKey = { ...prev.heartbeatsByKey };
    const ticketsByKey = { ...prev.ticketsByKey };
    const openedAtByKey = { ...prev.openedAtByKey };
    for (const key of doomedKeys) {
      delete itemsByKey[key];
      delete framesByKey[key];
      delete heartbeatsByKey[key];
      delete ticketsByKey[key];
      delete openedAtByKey[key];
    }
    return { ...prev, itemsByKey, framesByKey, heartbeatsByKey, ticketsByKey, openedAtByKey };
  });
}

export function dismissPortalInUi(portalId: string, hostId?: string): void {
  const key = makePortalKey(hostId, portalId);
  setState((prev) => ({
    ...prev,
    dismissedByKey: { ...prev.dismissedByKey, [key]: true },
  }));
}

const portalListInFlight = new Map<
  string,
  Promise<{ items: PortalItem[]; windows?: RemoteWindowInfo[]; capabilities: HostPortalCapabilities }>
>();

export async function refreshHostPortals(
  hostId: string,
  agentKey?: string,
  includeWindows = false,
): Promise<{ items: PortalItem[]; windows?: RemoteWindowInfo[]; capabilities: HostPortalCapabilities }> {
  const inflightKey = `${hostId}|${agentKey ?? ""}|${includeWindows ? 1 : 0}`;
  const existing = portalListInFlight.get(inflightKey);
  if (existing) return existing;
  const run = (async () => {
    if (isHostPortalUnsupported(hostId) && !includeWindows) {
      return {
        items: [],
        capabilities: UNSUPPORTED_PORTAL_CAPS,
      };
    }
    let res: { items: PortalItem[]; windows?: RemoteWindowInfo[]; capabilities: HostPortalCapabilities };
    const startedAt = Date.now();
    try {
      res = await rpcCall(hostId, "portal.list", {
        ...(agentKey ? { agent: agentKey } : {}),
        includeWindows,
      });
      unsupportedHostVersions.delete(hostId);
    } catch (err) {
      if (isPortalUnsupportedError(err)) {
        markHostPortalUnsupported(hostId);
        if (includeWindows) {
          throw new Error("这台电脑的 hrp 版本较旧，暂不支持跨端窗口回传，请先更新工具");
        }
        return {
          items: [],
          capabilities: UNSUPPORTED_PORTAL_CAPS,
        };
      }
      throw err;
    }
    setState((prev) => {
      const nextItemsByKey = { ...prev.itemsByKey };
      const nextOpenedAtByKey = { ...prev.openedAtByKey };
      const liveKeySet = new Set(res.items.map((x) => makePortalKey(x.hostId || hostId, x.id)));
      if (agentKey) {
        for (const [key, it] of Object.entries(nextItemsByKey)) {
          if (it.hostId === hostId && it.agentKey === agentKey && !liveKeySet.has(key)) {
            delete nextItemsByKey[key];
            delete nextOpenedAtByKey[key];
          }
        }
      } else {
        for (const [key, it] of Object.entries(nextItemsByKey)) {
          if (it.hostId === hostId && !liveKeySet.has(key)) {
            delete nextItemsByKey[key];
            delete nextOpenedAtByKey[key];
          }
        }
      }
      for (const rawItem of res.items) {
        const item = rawItem.hostId ? rawItem : { ...rawItem, hostId };
        if ((closedPortalTombstones.get(closedKey(hostId, item.id)) ?? 0) >= startedAt) {
          continue;
        }
        clearPortalClosedTombstone(hostId, item.id);
        const key = makePortalKey(item.hostId, item.id);
        const prevItem = prev.itemsByKey[key];
        nextItemsByKey[key] = mergePortalItemUpdatedAt(prevItem, normalizePortalItemCursors(item, prevItem, false));
        if (nextOpenedAtByKey[key] === undefined) {
          nextOpenedAtByKey[key] = prevItem?.updatedAt ?? item.updatedAt ?? item.createdAt;
        }
      }
      return {
        ...prev,
        itemsByKey: nextItemsByKey,
        openedAtByKey: nextOpenedAtByKey,
        capsByHost: { ...prev.capsByHost, [hostId]: res.capabilities },
        ...(res.windows ? { windowsByHost: { ...prev.windowsByHost, [hostId]: res.windows } } : {}),
      };
    });
    return res;
  })().finally(() => {
    portalListInFlight.delete(inflightKey);
  });
  portalListInFlight.set(inflightKey, run);
  return run;
}

export async function openPortalSurface(
  hostId: string,
  params: { agent?: string; kind: PortalKind; target?: string; url?: string; windowId?: string; reveal?: boolean; title?: string },
  beforePublish?: (result: { item: PortalItem; ticket?: PortalFileTicket }) => void,
): Promise<{ item: PortalItem; ticket?: PortalFileTicket }> {
  logger.info("portal", "portal.open", { kind: params.kind, reveal: Boolean(params.reveal) });
  const res = await rpcCall(hostId, "portal.open", params, 20_000).catch((err) => {
    logger.warn("portal", params.kind === "browser" ? "portal.open failed" : `portal.open failed: ${(err as Error)?.message ?? String(err)}`, { kind: params.kind });
    throw err;
  });
  beforePublish?.(res);
  clearPortalClosedTombstone(hostId, res.item.id);
  const openedItem = normalizePortalItemCursors(res.item.hostId ? res.item : { ...res.item, hostId }, undefined, true);
  const openedKey = makePortalKey(openedItem.hostId, openedItem.id);
  setState((prev) => {
    const dismissedByKey = { ...prev.dismissedByKey };
    delete dismissedByKey[openedKey];
    delete dismissedByKey[openedItem.id];
    return {
      ...prev,
      itemsByKey: { ...prev.itemsByKey, [openedKey]: openedItem },
      ...(res.ticket ? { ticketsByKey: { ...prev.ticketsByKey, [openedKey]: res.ticket } } : {}),
      dismissedByKey,
      manualByKey: { ...prev.manualByKey, [openedKey]: true },
      openSeqByKey: { ...prev.openSeqByKey, [openedKey]: (prev.openSeqByKey[openedKey] ?? 0) + 1 },
      openedAtByKey: { ...prev.openedAtByKey, [openedKey]: openedItem.updatedAt ?? Date.now() },
    };
  });
  return res;
}

export async function closePortalSurface(hostId: string, portalId: string): Promise<void> {
  logger.info("portal", "portal.close", { hostId, portalId });
  const key = makePortalKey(hostId, portalId);
  const prevItem = selectPortalItem(state, hostId, portalId);
  clearPortalCursorCache(portalId, hostId);
  recordPortalClosedTombstone(hostId, portalId);
  await rpcCall(hostId, "portal.close", { portalId }).catch(() => {});
  setState((prev) => {
    const itemsByKey = { ...prev.itemsByKey };
    delete itemsByKey[key];
    const framesByKey = { ...prev.framesByKey };
    delete framesByKey[key];
    const heartbeatsByKey = { ...prev.heartbeatsByKey };
    delete heartbeatsByKey[key];
    const ticketsByKey = { ...prev.ticketsByKey };
    delete ticketsByKey[key];
    const openedAtByKey = { ...prev.openedAtByKey };
    delete openedAtByKey[key];
    return { ...prev, itemsByKey, framesByKey, heartbeatsByKey, ticketsByKey, openedAtByKey };
  });
  if (prevItem) {
    notifyPortalClosed(prevItem);
  }
}

type AcceptCapturedFrame = (frame: PortalFramePayload) => boolean;
const acceptManualCapture: AcceptCapturedFrame = () => true;
const inflightFrames = new Map<string, {
  result: Promise<PortalFramePayload | null>;
  viewers: Set<AcceptCapturedFrame>;
}>();

export function capturePortalFrameOnce(
  hostId: string,
  portalId: string,
  opts?: { maxWidth?: number; quality?: number; showCursor?: boolean },
  acceptFrame: AcceptCapturedFrame = acceptManualCapture,
): Promise<PortalFramePayload | null> {
  if (isPortalMarkedClosed(hostId, portalId)) {
    return Promise.resolve(null);
  }
  const key = `${hostId}\0${portalId}`;
  const pending = inflightFrames.get(key);
  if (pending) {
    pending.viewers.add(acceptFrame);
    return pending.result;
  }
  const viewers = new Set([acceptFrame]);
  const startedAt = Date.now();
  const p = (async () => {
    try {
      const res = await rpcCall(
        hostId,
        "portal.frame",
        {
          portalId,
          ...(opts?.maxWidth ? { maxWidth: opts.maxWidth } : {}),
          ...(opts?.quality ? { quality: opts.quality } : {}),
          ...(opts?.showCursor !== undefined ? { showCursor: opts.showCursor } : {}),
        },
        12_000,
      );
      const resItemId = res.item?.id ?? portalId;
      const resHostId = res.item?.hostId || hostId;
      if (
        wasPortalClosedSince(hostId, portalId, startedAt) ||
        wasPortalClosedSince(resHostId, resItemId, startedAt)
      ) {
        return null;
      }
      if (res.item) {
        const resItem = res.item.hostId ? res.item : { ...res.item, hostId: resHostId };
        const resKey = makePortalKey(resItem.hostId, resItem.id);
        setState((prev) => {
          const prevItem = prev.itemsByKey[resKey];
          return { ...prev, itemsByKey: { ...prev.itemsByKey, [resKey]: mergePortalItemUpdatedAt(prevItem, normalizePortalItemCursors(resItem, prevItem, false)) } };
        });
      }
      if (res.frame?.portalId === portalId && (res.frame.data || res.frame.rawBytes?.byteLength)) {
        // Advance every live viewer sharing the RPC, but dispatch only once.
        // The first viewer may have unmounted before the response came back.
        let deliver = false;
        for (const accept of viewers) if (accept(res.frame)) deliver = true;
        if (deliver) ingestPortalStreamEvent({ kind: "portal_frame", ...res.frame }, hostId);
      }
      return res.frame;
    } catch (err) {
      if (isPortalClosedError(err)) {
        markPortalClosed(hostId, portalId);
      }
      logger.warn("portal", `portal.frame error: ${(err as Error)?.message ?? String(err)}`, { portalId });
      throw err;
    }
  })().finally(() => {
    inflightFrames.delete(key);
  });
  inflightFrames.set(key, { result: p, viewers });
  return p;
}

// Closed portal windows ---------------------------------------------------------------------------
//
// When a portal window closes on the host, the viewer used to keep streaming mouse moves / acks into
// it: the host logged `portal.input failed: 回传窗口不存在或已关闭` 15 times in 3 s. The first such
// answer now marks the portal closed: later input is rejected locally (no RPC), the item leaves the UI
// and the host's portal list is refreshed once. A portal id that reappears in a list is usable again.

const PORTAL_CLOSED_RE = /回传窗口不存在或已关闭|portal (?:window )?(?:not found|closed)/i;
const CLOSED_PORTAL_TOMBSTONE_TTL_MS = 60_000;
/** Hard FIFO cap on remembered closed portal IDs so 7x24h sessions never accumulate unbounded keys. */
export const MAX_CLOSED_PORTALS = 512;
const MAX_CLOSED_PORTAL_TOMBSTONES = 256;
const closedPortals = new Set<string>();
const closedPortalTombstones = new Map<string, number>();
const portalClosedListeners = new Set<(item: PortalItem) => void>();

/** Subscribes synchronously to `portal_event(action === "closed")` and local close transitions. */
export function subscribePortalClosed(fn: (item: PortalItem) => void): () => void {
  portalClosedListeners.add(fn);
  return () => {
    portalClosedListeners.delete(fn);
  };
}

export const registerPortalClosedListener = subscribePortalClosed;

function notifyPortalClosed(item: PortalItem): void {
  for (const fn of [...portalClosedListeners]) {
    try {
      fn(item);
    } catch {
      // keep portal event dispatch isolated from listener errors
    }
  }
}

function recordPortalClosedTombstone(hostId: string, portalId: string, now = Date.now()): void {
  const key = closedKey(hostId, portalId);
  closedPortals.delete(key);
  closedPortals.add(key);
  while (closedPortals.size > MAX_CLOSED_PORTALS) {
    const oldestClosed = closedPortals.values().next().value;
    if (oldestClosed === undefined) break;
    closedPortals.delete(oldestClosed);
  }
  closedPortalTombstones.delete(key);
  closedPortalTombstones.set(key, now);
  if (closedPortalTombstones.size > MAX_CLOSED_PORTAL_TOMBSTONES) {
    const cutoff = now - CLOSED_PORTAL_TOMBSTONE_TTL_MS;
    for (const [k, ts] of closedPortalTombstones) {
      if (ts < cutoff) closedPortalTombstones.delete(k);
      else break;
    }
    while (closedPortalTombstones.size > MAX_CLOSED_PORTAL_TOMBSTONES) {
      const oldest = closedPortalTombstones.keys().next().value;
      if (oldest === undefined) break;
      closedPortalTombstones.delete(oldest);
    }
  }
}

function clearPortalClosedTombstone(hostId: string, portalId: string): void {
  const key = closedKey(hostId, portalId);
  closedPortals.delete(key);
  closedPortalTombstones.delete(key);
}

function wasPortalClosedSince(hostId: string, portalId: string, sinceMs: number): boolean {
  const key = closedKey(hostId, portalId);
  if (closedPortals.has(key)) return true;
  const closedAt = closedPortalTombstones.get(key);
  return closedAt !== undefined && closedAt >= sinceMs;
}

export class PortalClosedError extends Error {
  constructor() {
    super("回传窗口不存在或已关闭");
    this.name = "PortalClosedError";
  }
}

export function isPortalClosedError(err: unknown): boolean {
  if (err instanceof PortalClosedError) return true;
  const msg = (err as { message?: string } | null)?.message ?? (typeof err === "string" ? err : "");
  return PORTAL_CLOSED_RE.test(msg);
}

function closedKey(hostId: string, portalId: string): string {
  return `${hostId}|${portalId}`;
}

export function isPortalMarkedClosed(hostId: string, portalId: string): boolean {
  return closedPortals.has(closedKey(hostId, portalId));
}

/** Marks a portal closed after the host said so: drops it from the UI and refreshes the host list once. */
export function markPortalClosed(hostId: string, portalId: string): void {
  const key = closedKey(hostId, portalId);
  if (closedPortals.has(key)) return;
  const pKey = makePortalKey(hostId, portalId);
  const prevItem = selectPortalItem(state, hostId, portalId);
  clearPortalCursorCache(portalId, hostId);
  recordPortalClosedTombstone(hostId, portalId);
  setState((prev) => {
    if (!prev.itemsByKey[pKey] && !prev.framesByKey[pKey] && !prev.heartbeatsByKey[pKey]) return prev;
    const itemsByKey = { ...prev.itemsByKey };
    delete itemsByKey[pKey];
    const framesByKey = { ...prev.framesByKey };
    delete framesByKey[pKey];
    const heartbeatsByKey = { ...prev.heartbeatsByKey };
    delete heartbeatsByKey[pKey];
    const ticketsByKey = { ...prev.ticketsByKey };
    delete ticketsByKey[pKey];
    const openedAtByKey = { ...prev.openedAtByKey };
    delete openedAtByKey[pKey];
    return { ...prev, itemsByKey, framesByKey, heartbeatsByKey, ticketsByKey, openedAtByKey };
  });
  if (prevItem) {
    notifyPortalClosed(prevItem);
  }
  void refreshHostPortals(hostId).catch(() => {});
}

export async function sendPortalInput(
  hostId: string,
  portalId: string,
  input: PortalInputAction,
): Promise<{ url?: string; title?: string; clipboardText?: string }> {
  if (isPortalMarkedClosed(hostId, portalId)) throw new PortalClosedError();
  let res: { url?: string; title?: string; clipboardText?: string };
  try {
    res = await rpcCall(hostId, "portal.input", { portalId, input }, 10_000);
  } catch (err) {
    if (isPortalClosedError(err)) {
      markPortalClosed(hostId, portalId);
      throw new PortalClosedError();
    }
    throw err;
  }
  if (res.url || res.title) {
    const pKey = makePortalKey(hostId, portalId);
    setState((prev) => {
      const existing = prev.itemsByKey[pKey];
      if (!existing) return prev;
      return {
        ...prev,
        itemsByKey: {
          ...prev.itemsByKey,
          [pKey]: {
            ...existing,
            ...(res.url ? { url: res.url } : {}),
            ...(res.title ? { title: res.title } : {}),
            updatedAt: Date.now(),
          },
        },
      };
    });
  }
  return res;
}

export async function updatePortalStreamConfig(
  hostId: string,
  portalId: string,
  cfg: { fps?: number; maxWidth?: number; quality?: number; showCursor?: boolean },
): Promise<void> {
  await sendPortalInput(hostId, portalId, { type: "config", ...cfg }).catch(() => {});
}

export async function syncPortalClipboard(
  hostId: string,
  portalId: string,
  action: "get" | "set",
  text?: string,
): Promise<string | undefined> {
  const res = await sendPortalInput(hostId, portalId, { type: "clipboard", action, ...(text !== undefined ? { text } : {}) });
  return res.clipboardText;
}

export function subscribeHostPortals(hostId: string): () => void {
  return subscribeAgentPortalUpdates(hostId, "");
}

function attachHostPortalWatcherStream(hostId: string, entry: HostPortalWatcherEntry): void {
  let alive = true;
  let streamFailed = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopRecoveryTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const startRecoveryTimer = () => {
    if (!alive || timer !== null || isHostPortalUnsupported(hostId)) return;
    // Light recovery poll only while stream: "portal" is degraded/unsupported on an older relay.
    timer = setInterval(() => {
      if (!alive) return;
      if (isHostPortalUnsupported(hostId) || !streamFailed) {
        stopRecoveryTimer();
        return;
      }
      void refreshHostPortals(hostId, undefined, false).catch(() => {});
    }, 5000);
  };

  if (!isHostPortalUnsupported(hostId)) {
    void refreshHostPortals(hostId, undefined, false).catch(() => {});
  }

  const unsub = subscribeStream(
    hostId,
    "portal",
    {},
    (ev) => {
      if (alive) ingestPortalStreamEvent(ev, hostId);
    },
    (st) => {
      if (!alive) return;
      if (st?.kind === "error") {
        streamFailed = true;
        if (isPortalUnsupportedError(st)) {
          markHostPortalUnsupported(hostId);
          stopRecoveryTimer();
        } else {
          startRecoveryTimer();
        }
      } else if (st?.kind === "live") {
        streamFailed = false;
        stopRecoveryTimer();
        unsupportedHostVersions.delete(hostId);
        if (Array.isArray(st.result?.items)) {
          const liveItems = st.result.items as PortalItem[];
          const droppedItems: PortalItem[] = [];
          setState((prev) => {
            const nextItemsByKey = reconcilePortalItemsByKeyForHost(prev.itemsByKey, hostId, liveItems);
            const nextOpenedAtByKey = { ...prev.openedAtByKey };
            const nextFramesByKey = { ...prev.framesByKey };
            const nextHeartbeatsByKey = { ...prev.heartbeatsByKey };
            const nextTicketsByKey = { ...prev.ticketsByKey };
            for (const [key, prevItem] of Object.entries(prev.itemsByKey)) {
              if (!nextItemsByKey[key]) {
                droppedItems.push(prevItem);
                delete nextOpenedAtByKey[key];
                delete nextFramesByKey[key];
                delete nextHeartbeatsByKey[key];
                delete nextTicketsByKey[key];
              }
            }
            for (const item of liveItems) {
              clearPortalClosedTombstone(hostId, item.id);
              const key = makePortalKey(item.hostId || hostId, item.id);
              if (nextOpenedAtByKey[key] === undefined) {
                nextOpenedAtByKey[key] = prev.itemsByKey[key]?.updatedAt ?? item.updatedAt ?? item.createdAt;
              }
            }
            return {
              ...prev,
              itemsByKey: nextItemsByKey,
              openedAtByKey: nextOpenedAtByKey,
              framesByKey: nextFramesByKey,
              heartbeatsByKey: nextHeartbeatsByKey,
              ticketsByKey: nextTicketsByKey,
            };
          });
          for (const dropped of droppedItems) {
            notifyPortalClosed(dropped);
          }
        }
      }
    },
  );

  entry.suspended = false;
  entry.stop = () => {
    alive = false;
    stopRecoveryTimer();
    unsub();
  };
}

/**
 * Immediately tears down the global `"portal"` stream for `hostId` (bypassing the 120s grace delay)
 * and prevents new watcher streams from opening until the returned `resume()` callback is invoked.
 * Required to upgrade legacy `hostd` builds (such as v0.3.32) that treat passive portal streams as
 * active work and reject `tools.update`.
 */
export function suspendHostPortalWatcher(hostId: string): () => void {
  hostPortalSuspensions.set(hostId, (hostPortalSuspensions.get(hostId) ?? 0) + 1);
  const cur = hostPortalWatchers.get(hostId);
  if (cur) {
    if (cur.disposeTimer !== undefined) {
      clearTimeout(cur.disposeTimer);
      cur.disposeTimer = undefined;
    }
    if (!cur.suspended) {
      const stopNow = cur.stop;
      cur.suspended = true;
      cur.stop = () => {};
      stopNow();
    }
    if (cur.refs <= 0) {
      hostPortalWatchers.delete(hostId);
    }
  }
  const frameSubs = activePortalFrameSubscriptions.get(hostId);
  if (frameSubs) {
    for (const sub of [...frameSubs]) {
      sub.suspend();
    }
  }

  let resumed = false;
  return () => {
    if (resumed) return;
    resumed = true;
    const left = Math.max(0, (hostPortalSuspensions.get(hostId) ?? 0) - 1);
    if (left > 0) {
      hostPortalSuspensions.set(hostId, left);
      return;
    }
    hostPortalSuspensions.delete(hostId);
    const latest = hostPortalWatchers.get(hostId);
    if (latest && latest.suspended) {
      if (latest.refs > 0) {
        attachHostPortalWatcherStream(hostId, latest);
      } else {
        hostPortalWatchers.delete(hostId);
      }
    }
    const latestFrameSubs = activePortalFrameSubscriptions.get(hostId);
    if (latestFrameSubs) {
      for (const sub of [...latestFrameSubs]) {
        sub.resume();
      }
    }
  };
}

export function subscribeAgentPortalUpdates(hostId: string, _agentKey: string): () => void {
  const releaseWatcher = () => {
    const cur = hostPortalWatchers.get(hostId);
    if (!cur) return;
    cur.refs = Math.max(0, cur.refs - 1);
    if (cur.refs <= 0) {
      if (cur.suspended) {
        hostPortalWatchers.delete(hostId);
        return;
      }
      if (cur.disposeTimer === undefined) {
        cur.disposeTimer = setTimeout(() => {
          const latest = hostPortalWatchers.get(hostId);
          if (latest === cur && cur.refs <= 0) {
            hostPortalWatchers.delete(hostId);
            cur.stop();
          }
        }, PORTAL_WATCHER_GRACE_MS);
      }
    }
  };

  const existing = hostPortalWatchers.get(hostId);
  if (existing) {
    if (existing.disposeTimer !== undefined) {
      clearTimeout(existing.disposeTimer);
      existing.disposeTimer = undefined;
    }
    existing.refs += 1;
    return releaseWatcher;
  }

  const entry: HostPortalWatcherEntry = {
    refs: 1,
    suspended: isHostPortalSuspended(hostId),
    stop: () => {},
  };
  hostPortalWatchers.set(hostId, entry);
  if (!entry.suspended) {
    attachHostPortalWatcherStream(hostId, entry);
  }

  return releaseWatcher;
}

const LOCAL_BINARY_CAPTURE_CMD_MISSING_RE = /unknown command|not found|command .* not found|unsupported/i;
/** Status bytes returned by Tauri `local_portal_capture_frame`: 0 = JPEG frame, 1 = unchanged, 2 = permission/capture denied. */
const LOCAL_CAPTURE_STATUS_FRAME = 0;
const LOCAL_CAPTURE_STATUS_UNCHANGED = 1;
const LOCAL_CAPTURE_STATUS_PERM_DENIED = 2;
/** Retry cadence (ms) when local binary capture returns status 2. */
const LOCAL_CAPTURE_DENIED_RETRY_MS = 1_200;
/** Non-permission retry copy when macOS TCC Screen Recording is already granted. */
const LOCAL_CAPTURE_TEMP_UNAVAILABLE_MSG = "窗口暂时不可捕获，正在重试";
/** Permission prompt copy when macOS TCC Screen Recording is not granted. */
const LOCAL_CAPTURE_PERM_DENIED_MSG = "需开启 Atmamis「屏幕录制」权限以捕获窗口画面";

let localBinaryCaptureSupported = true;

/**
 * Returns true ONLY when a Tauri `local_portal_capture_frame` invoke error indicates the native
 * command does not exist or is unsupported. Transient IPC/capture errors must NOT poison
 * `localBinaryCaptureSupported` globally for other windows.
 */
export function isLocalBinaryCaptureCommandMissingError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : typeof (err as { message?: unknown } | null)?.message === "string"
          ? (err as { message: string }).message
          : "";
  return LOCAL_BINARY_CAPTURE_CMD_MISSING_RE.test(msg);
}

/** Exposes current `localBinaryCaptureSupported` flag for deterministic unit testing. */
export function isLocalBinaryCaptureSupported(): boolean {
  return localBinaryCaptureSupported;
}

/** Coalesce window for cumulative portal frame ACKs so high-FPS streams get sub-frame flow-control feedback. */
const PORTAL_ACK_COALESCE_LOCAL_MS = 10;
const PORTAL_ACK_COALESCE_REMOTE_MS = 10;

export interface LocalPortalCaptureOptions {
  fps: number;
  maxWidth: number;
  quality: number;
  showCursor: boolean;
}

/** Coalesces concurrent local portal viewers (PiP + Tab + Modal) to max quality/resolution/fps. */
export function mergeLocalPortalCaptureOptions(
  subs: readonly LocalPortalCaptureOptions[],
): LocalPortalCaptureOptions {
  if (subs.length === 0) {
    return { fps: 30, maxWidth: 1600, quality: 68, showCursor: true };
  }
  let fps = subs[0]!.fps;
  let maxWidth = subs[0]!.maxWidth;
  let quality = subs[0]!.quality;
  let showCursor = subs[0]!.showCursor;
  for (let i = 1; i < subs.length; i += 1) {
    const s = subs[i]!;
    if (s.fps > fps) fps = s.fps;
    if (s.maxWidth > maxWidth) maxWidth = s.maxWidth;
    if (s.quality > quality) quality = s.quality;
    if (s.showCursor) showCursor = true;
  }
  return { fps, maxWidth, quality, showCursor };
}

interface LocalPortalCaptureSubscriber extends LocalPortalCaptureOptions {
  fallbackToRemote: () => void;
}

interface LocalPortalCaptureGroup {
  hostId: string;
  portalId: string;
  windowId: string;
  subs: Map<symbol, LocalPortalCaptureSubscriber>;
  sinceSeq?: string;
  lastIdleBeatAt: number;
  consecutiveLocalMisses: number;
  consecutiveDeniedWhileGranted: number;
  loopTimer: ReturnType<typeof setTimeout> | null;
  running: boolean;
}

const localPortalCaptureGroups = new Map<string, LocalPortalCaptureGroup>();
const localPortalMonotonicSeq = new Map<string, number>();

function nextLocalPortalSeq(groupKey: string): number {
  const next = (localPortalMonotonicSeq.get(groupKey) ?? 0) + 1;
  localPortalMonotonicSeq.set(groupKey, next);
  return next;
}

function stopLocalPortalCaptureGroup(groupKey: string): void {
  const group = localPortalCaptureGroups.get(groupKey);
  if (!group) return;
  group.running = false;
  if (group.loopTimer !== null) {
    clearTimeout(group.loopTimer);
    group.loopTimer = null;
  }
  localPortalCaptureGroups.delete(groupKey);
}

function startLocalPortalCaptureGroupLoop(groupKey: string, group: LocalPortalCaptureGroup): void {
  const pumpLocal = () => {
    if (!group.running || group.subs.size === 0 || localPortalCaptureGroups.get(groupKey) !== group) return;
    const merged = mergeLocalPortalCaptureOptions([...group.subs.values()]);
    const intervalMs = Math.max(2, Math.floor(1000 / Math.max(1, merged.fps)));
    const latestWindowId = selectPortalItem(state, group.hostId, group.portalId)?.windowId || group.windowId;
    group.windowId = latestWindowId;
    const startedAt = Date.now();
    void native
      .localPortalCaptureFrame({
        windowId: latestWindowId,
        maxWidth: merged.maxWidth,
        quality: merged.quality,
        showCursor: merged.showCursor,
        fps: merged.fps,
        sinceSeq: group.sinceSeq,
      })
      .then((buf) => {
        if (!group.running || group.subs.size === 0 || localPortalCaptureGroups.get(groupKey) !== group) return;
        const fallbackAllToRemote = () => {
          const subscribers = [...group.subs.values()];
          stopLocalPortalCaptureGroup(groupKey);
          for (const sub of subscribers) sub.fallbackToRemote();
        };
        if (!buf || buf.byteLength < 5) {
          group.consecutiveLocalMisses += 1;
          if (group.consecutiveLocalMisses >= 4) {
            fallbackAllToRemote();
            return;
          }
          group.loopTimer = setTimeout(pumpLocal, 250);
          return;
        }
        const bytes = new Uint8Array(buf);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const status = bytes[0];
        const metaLen = view.getUint32(1, false);
        const metaEnd = Math.min(bytes.byteLength, 5 + metaLen);
        const meta = utf8Decode(bytes.subarray(5, metaEnd));
        const curItem = selectPortalItem(state, group.hostId, group.portalId);
        const parsed = parseLocalPortalCaptureMeta(meta, curItem);

        if (status === LOCAL_CAPTURE_STATUS_PERM_DENIED) {
          group.consecutiveLocalMisses = 0;
          void native
            .getPermissions()
            .catch(() => null)
            .then((perms) => {
              if (!group.running || localPortalCaptureGroups.get(groupKey) !== group) return;
              if (perms?.screenRecording === "granted") {
                group.consecutiveDeniedWhileGranted += 1;
                if (group.consecutiveDeniedWhileGranted >= 4) {
                  fallbackAllToRemote();
                  return;
                }
              } else {
                group.consecutiveDeniedWhileGranted = 0;
              }
              const latestItem = selectPortalItem(state, group.hostId, group.portalId);
              const nextMsg =
                perms?.screenRecording === "granted"
                  ? LOCAL_CAPTURE_TEMP_UNAVAILABLE_MSG
                  : LOCAL_CAPTURE_PERM_DENIED_MSG;
              if (latestItem && latestItem.streamError !== nextMsg) {
                ingestPortalStreamEvent(
                  {
                    kind: "portal_event",
                    action: "updated",
                    item: { ...latestItem, streamError: nextMsg },
                    at: Date.now(),
                  },
                  group.hostId,
                );
              }
              if (group.running && localPortalCaptureGroups.get(groupKey) === group) {
                group.loopTimer = setTimeout(pumpLocal, LOCAL_CAPTURE_DENIED_RETRY_MS);
              }
            });
          return;
        }

        if (status === LOCAL_CAPTURE_STATUS_UNCHANGED) {
          group.consecutiveLocalMisses = 0;
          group.consecutiveDeniedWhileGranted = 0;
          if (parsed.seq) group.sinceSeq = parsed.seq;
          const now = Date.now();
          if (((localPortalMonotonicSeq.get(groupKey) ?? 0) > 0 || Boolean(selectPortalFrame(state, group.hostId, group.portalId))) && now - group.lastIdleBeatAt >= 400) {
            group.lastIdleBeatAt = now;
            ingestPortalStreamEvent(
              {
                kind: "portal_heartbeat",
                portalId: group.portalId,
                fps: merged.fps,
                idle: true,
                width: parsed.logicalWidth ?? parsed.width,
                height: parsed.logicalHeight ?? parsed.height,
                at: now,
              },
              group.hostId,
            );
          }
          const wait = Math.max(2, intervalMs - (now - startedAt));
          group.loopTimer = setTimeout(pumpLocal, wait);
          return;
        }

        if (status === LOCAL_CAPTURE_STATUS_FRAME && bytes.byteLength > metaEnd) {
          group.consecutiveLocalMisses = 0;
          group.consecutiveDeniedWhileGranted = 0;
          if (parsed.seq) group.sinceSeq = parsed.seq;
          if (curItem?.streamError) {
            const { streamError: _clearedError, ...clearedItem } = curItem;
            ingestPortalStreamEvent(
              {
                kind: "portal_event",
                action: "updated",
                item: clearedItem,
                at: Date.now(),
              },
              group.hostId,
            );
          }
          const payload = bytes.subarray(metaEnd);
          ingestPortalStreamEvent(
            {
              kind: "portal_frame",
              portalId: group.portalId,
              seq: nextLocalPortalSeq(groupKey),
              mime: "image/jpeg",
              data: "",
              rawBytes: payload,
              byteLength: payload.byteLength,
              transport: "local",
              width: parsed.width,
              height: parsed.height,
              ...(parsed.logicalWidth !== undefined && parsed.logicalHeight !== undefined
                ? {
                    logicalWidth: parsed.logicalWidth,
                    logicalHeight: parsed.logicalHeight,
                    ...(parsed.displayScale !== undefined ? { displayScale: parsed.displayScale } : {}),
                  }
                : {}),
              ...(parsed.cursor
                ? {
                    cursorX: parsed.cursor.x,
                    cursorY: parsed.cursor.y,
                    cursorVisible: parsed.cursor.visible,
                  }
                : {}),
              captureMs: Math.max(1, Date.now() - startedAt),
              at: Date.now(),
            },
            group.hostId,
          );
          const wait = Math.max(1, intervalMs - (Date.now() - startedAt));
          group.loopTimer = setTimeout(pumpLocal, wait);
          return;
        }

        group.consecutiveLocalMisses += 1;
        if (group.consecutiveLocalMisses >= 4) {
          fallbackAllToRemote();
          return;
        }
        group.loopTimer = setTimeout(pumpLocal, 180);
      })
      .catch((err) => {
        if (!group.running || localPortalCaptureGroups.get(groupKey) !== group) return;
        if (isLocalBinaryCaptureCommandMissingError(err)) {
          localBinaryCaptureSupported = false;
        }
        const subscribers = [...group.subs.values()];
        stopLocalPortalCaptureGroup(groupKey);
        for (const sub of subscribers) sub.fallbackToRemote();
      });
  };
  pumpLocal();
}

export function subscribePortalFrames(
  hostId: string,
  portalId: string,
  fpsOrOpts: number | { fps?: number; maxWidth?: number; quality?: number; showCursor?: boolean; allowVideoCodecs?: boolean } = 30,
): () => void {
  const opts = typeof fpsOrOpts === "number" ? { fps: fpsOrOpts } : fpsOrOpts;
  const fps = Math.max(1, Math.min(480, opts.fps ?? 30));
  const isLocalLoopbackHost = Boolean(localHostIdStore.get() && localHostIdStore.get() === hostId);
  let alive = true;
  let stopImpl: (() => void) | null = null;

  const startRemoteSubscription = () => {
    if (!alive || isPortalMarkedClosed(hostId, portalId)) return;
    let streamLive = false;
    let lastStreamActivityAt = 0;
    const progress = new PortalFrameProgress();
    let busy = false;
    const capture = async () => {
      if (busy || !alive) return null;
      busy = true;
      try {
        return await capturePortalFrameOnce(hostId, portalId, opts, frame => {
          if (!alive || !progress.accept(frame.seq)) return false;
          lastStreamActivityAt = Date.now();
          return true;
        });
      } finally { busy = false; }
    };
    let consecutivePollErrors = 0;
    let ackInFlight = false;
    let ackTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingAckSeq = 0;
    let pendingLanAck = false;
    let lastAckedSeq = 0;
    let consecutiveAckTimeouts = 0;
    let lastAckDegradedLogAt = 0;
    let unsubStream: (() => void) | null = null;
    let unsubClosed: (() => void) | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let initialFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let streamSuspended = false;
    let videoCodecsDisabled = opts.allowVideoCodecs === false;
    let lastAttachAt = 0;

    const detachStreamAndTimers = () => {
      streamLive = false;
      pendingAckSeq = lastAckedSeq;
      if (initialFallbackTimer !== null) {
        clearTimeout(initialFallbackTimer);
        initialFallbackTimer = null;
      }
      if (ackTimer !== null) {
        clearTimeout(ackTimer);
        ackTimer = null;
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (unsubStream) {
        const fn = unsubStream;
        unsubStream = null;
        fn();
      }
    };

    const frameSubCtrl: HostPortalFrameSubController = {
      portalId,
      suspend: () => {
        if (!alive || streamSuspended) return;
        streamSuspended = true;
        detachStreamAndTimers();
      },
      resume: () => {
        if (!alive || !streamSuspended || isPortalMarkedClosed(hostId, portalId)) return;
        streamSuspended = false;
        attachStreamAndTimers();
      },
      isSuspended: () => streamSuspended,
      forceResubscribe: (resubOpts) => {
        if (!alive || isPortalMarkedClosed(hostId, portalId)) return;
        const nextDisabled = resubOpts?.disableVideoCodecs ? true : videoCodecsDisabled;
        if (!shouldAllowPortalResubscribe({ lastAttachAt, prevVideoDisabled: videoCodecsDisabled, nextVideoDisabled: nextDisabled, now: Date.now() })) return;
        videoCodecsDisabled = nextDisabled;
        if (streamSuspended) return;
        lastStreamActivityAt = 0;
        attachStreamAndTimers();
      },
    };
    let hostFrameSet = activePortalFrameSubscriptions.get(hostId);
    if (!hostFrameSet) {
      hostFrameSet = new Set();
      activePortalFrameSubscriptions.set(hostId, hostFrameSet);
    }
    hostFrameSet.add(frameSubCtrl);

    const stopSubscription = () => {
      alive = false;
      streamSuspended = false;
      const set = activePortalFrameSubscriptions.get(hostId);
      if (set) {
        set.delete(frameSubCtrl);
        if (set.size === 0) activePortalFrameSubscriptions.delete(hostId);
      }
      detachStreamAndTimers();
      if (unsubClosed) {
        const fn = unsubClosed;
        unsubClosed = null;
        fn();
      }
    };

    unsubClosed = subscribePortalClosed((closedItem) => {
      if (closedItem.id === portalId && (!closedItem.hostId || closedItem.hostId === hostId)) {
        stopSubscription();
      }
    });

    const flushAck = () => {
      if (ackTimer !== null) {
        clearTimeout(ackTimer);
        ackTimer = null;
      }
      if (!alive || streamSuspended || ackInFlight || pendingAckSeq <= lastAckedSeq) return;
      if (isPortalMarkedClosed(hostId, portalId)) {
        stopSubscription();
        return;
      }
      const seq = pendingAckSeq;
      ackInFlight = true;
      lastAckedSeq = seq;
      // The active transport bounds this receipt by the host's next probe.
      void rpcCall(hostId, "portal.input", { portalId, input: { type: "ack", seq } })
        .then(() => {
          consecutiveAckTimeouts = 0;
        })
        .catch((err) => {
          // The window is gone: stop acking immediately instead of hammering the host every frame.
          if (isPortalClosedError(err)) {
            markPortalClosed(hostId, portalId);
            stopSubscription();
            return;
          }
          if (!alive || isPortalMarkedClosed(hostId, portalId)) {
            stopSubscription();
            return;
          }
          const code = (err as { code?: unknown } | null)?.code;
          const msg = (err as Error | null)?.message ?? String(err ?? "");
          if (code === "timeout" || /timeout|timed out|超时|没有及时回应/i.test(msg)) {
            consecutiveAckTimeouts += 1;
            const now = Date.now();
            if (consecutiveAckTimeouts >= 2 && now - lastAckDegradedLogAt >= 15_000) {
              lastAckDegradedLogAt = now;
              logger.warn("portal", "portal.ack.degraded", {
                hostId,
                portalId,
                consecutiveTimeouts: consecutiveAckTimeouts,
                seq,
                error: msg,
              });
            }
          }
        })
        .finally(() => {
          ackInFlight = false;
          if (!alive || streamSuspended || isPortalMarkedClosed(hostId, portalId) || pendingAckSeq <= lastAckedSeq) return;
          if (consecutiveAckTimeouts >= 2) {
            const backoffMs = Math.min(2_000, 150 * consecutiveAckTimeouts);
            ackTimer = setTimeout(flushAck, backoffMs);
            return;
          }
          if (consecutiveAckTimeouts || pendingLanAck || pendingAckSeq - lastAckedSeq >= 2) {
            flushAck();
          } else {
            ackTimer = setTimeout(
              flushAck,
              isLocalLoopbackHost ? PORTAL_ACK_COALESCE_LOCAL_MS : PORTAL_ACK_COALESCE_REMOTE_MS,
            );
          }
        });
    };

    const pollInterval = Math.max(450, Math.round(1000 / Math.max(1, Math.min(4, fps))));
    let lastErrorPollAt = 0;

    const attachStreamAndTimers = () => {
      if (!alive || streamSuspended || isPortalMarkedClosed(hostId, portalId)) return;
      detachStreamAndTimers();
      lastAttachAt = Date.now();
      nudgeDirectForPortal(hostId);
      initialFallbackTimer = setTimeout(() => {
        initialFallbackTimer = null;
        if (!alive || streamSuspended || streamLive || lastStreamActivityAt > 0 || selectPortalFrame(state, hostId, portalId) || isPortalMarkedClosed(hostId, portalId)) {
          return;
        }
        void capture().catch((err) => {
          if (!alive || streamSuspended) return;
          if (isPortalClosedError(err)) {
            markPortalClosed(hostId, portalId);
            stopSubscription();
            return;
          }
          consecutivePollErrors += 1;
          const curItem = selectPortalItem(state, hostId, portalId);
          if (curItem && !curItem.streamError && !selectPortalFrame(state, hostId, portalId) && consecutivePollErrors >= 2) {
            ingestPortalStreamEvent(
              {
                kind: "portal_event",
                action: "updated",
                item: { ...curItem, streamError: (err as Error)?.message || "暂时无法获取远端画面" },
                at: Date.now(),
              },
              hostId,
            );
          }
        });
      }, 350);

      const canDecodeWebCodecs = !videoCodecsDisabled && typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function";
      unsubStream = subscribeStream(
        hostId,
        "portal",
        {
          portalId,
          fps,
          binaryFrames: true,
          relayBinary: true,
          ...(canDecodeWebCodecs ? { videoCodecs: ["h264"] } : {}),
          ...(opts.maxWidth ? { maxWidth: opts.maxWidth } : {}),
          ...(opts.quality ? { quality: opts.quality } : {}),
          ...(opts.showCursor !== undefined ? { showCursor: opts.showCursor } : {}),
        },
        (ev) => {
          if (!alive || streamSuspended) return;
          if (ev?.kind === "portal_event" && ev.action === "closed" && ev.item?.id === portalId) {
            ingestPortalStreamEvent(ev, hostId);
            stopSubscription();
            return;
          }
          if (isPortalMarkedClosed(hostId, portalId)) {
            stopSubscription();
            return;
          }
          if (ev?.kind === "host_resumed") {
            lastStreamActivityAt = Date.now();
            void sendPortalInput(hostId, portalId, { type: "config", keyframe: true }).catch(() => {});
            void capture().catch(() => {});
            return;
          }
          if (ev?.portalId === portalId) {
            if (ev.kind === "portal_frame" && (ev.data || ev.rawBytes) && !progress.accept(ev.seq)) return;
            if (ev.kind === "portal_heartbeat" && ev.idle && !busy && progress.requestRepair(ev.lastSentSeq)) {
              void capture().catch(err => { if (isPortalClosedError(err)) stopSubscription(); });
            }
          }
          const hasFrameYet = Boolean(selectPortalFrame(state, hostId, portalId));
          if (ev?.portalId === portalId && (ev?.kind === "portal_frame" || ev?.kind === "portal_pulse" || (ev?.kind === "portal_heartbeat" && hasFrameYet))) {
            lastStreamActivityAt = Date.now();
            consecutivePollErrors = 0;
          }
          if (ev?.kind === "portal_frame" && ev.portalId === portalId && typeof ev.seq === "number") {
            if (ev.seq > pendingAckSeq) {
              pendingAckSeq = ev.seq;
              // On LAN, return credit on receipt instead of waiting a display frame for a pair.
              // A slow ACK still leaves just one request and the latest cumulative sequence.
              pendingLanAck = ev.transport === "lan-p2p";
              if (consecutiveAckTimeouts >= 2) {
                if (ackTimer === null && !ackInFlight) {
                  const backoffMs = Math.min(2_000, 150 * consecutiveAckTimeouts);
                  ackTimer = setTimeout(flushAck, backoffMs);
                }
              } else if (pendingLanAck || pendingAckSeq - lastAckedSeq >= 2) {
                flushAck();
              } else if (ackTimer === null && !ackInFlight) {
                ackTimer = setTimeout(
                  flushAck,
                  isLocalLoopbackHost || ev.transport === "local"
                    ? PORTAL_ACK_COALESCE_LOCAL_MS
                    : PORTAL_ACK_COALESCE_REMOTE_MS,
                );
              }
            }
          }
          ingestPortalStreamEvent(ev, hostId);
        },
        (st) => {
          if (alive && !streamSuspended && st?.kind === "live") {
            streamLive = true;
            if (lastStreamActivityAt === 0 && selectPortalFrame(state, hostId, portalId)) {
              lastStreamActivityAt = Date.now();
            }
          }
          if (alive && st?.kind === "error") streamLive = false;
        },
      );

      pollTimer = setInterval(() => {
        if (!alive || streamSuspended || busy || isPortalMarkedClosed(hostId, portalId)) return;
        const hasFrame = Boolean(selectPortalFrame(state, hostId, portalId));
        if (!shouldRunPortalRpcFallbackPoll({ streamLive, hasFrame, lastStreamActivityAt, subscribedAt: lastAttachAt, now: Date.now() })) return;
        if (selectPortalItem(state, hostId, portalId)?.streamError) {
          const now = Date.now();
          if (now - lastErrorPollAt < 4000) return;
          lastErrorPollAt = now;
        }
        void capture()
          .then((res) => {
            if (res) consecutivePollErrors = 0;
          })
          .catch((err) => {
            if (!alive || streamSuspended) return;
            if (isPortalClosedError(err)) {
              markPortalClosed(hostId, portalId);
              stopSubscription();
              return;
            }
            consecutivePollErrors += 1;
            const curItem = selectPortalItem(state, hostId, portalId);
            if (curItem && !curItem.streamError && !selectPortalFrame(state, hostId, portalId) && consecutivePollErrors >= 3) {
              ingestPortalStreamEvent(
                {
                  kind: "portal_event",
                  action: "updated",
                  item: { ...curItem, streamError: (err as Error)?.message || "画面流连接超时，请点击重连" },
                  at: Date.now(),
                },
                hostId,
              );
            }
          });
      }, pollInterval);
    };

    if (isHostPortalSuspended(hostId)) {
      streamSuspended = true;
    } else {
      attachStreamAndTimers();
    }

    stopImpl = stopSubscription;
  };

  const item = selectPortalItem(state, hostId, portalId);
  const isLocalMacWindow = shouldUseLocalMacWindowCapture({
    localBinaryCaptureSupported,
    isTauriApp: isTauri(),
    platform: detectPlatform(),
    localHostId: localHostIdStore.get(),
    hostId,
    item,
  });

  if (isLocalMacWindow && item?.windowId) {
    const groupKey = `${hostId}\u0000${portalId}`;
    const subToken = Symbol("local-portal-sub");
    const subEntry: LocalPortalCaptureSubscriber = {
      fps,
      maxWidth: opts.maxWidth ?? 1600,
      quality: opts.quality ?? 68,
      showCursor: opts.showCursor ?? true,
      fallbackToRemote: () => {
        if (alive) startRemoteSubscription();
      },
    };
    let group = localPortalCaptureGroups.get(groupKey);
    if (!group) {
      group = {
        hostId,
        portalId,
        windowId: item.windowId,
        subs: new Map([[subToken, subEntry]]),
        lastIdleBeatAt: 0,
        consecutiveLocalMisses: 0,
        consecutiveDeniedWhileGranted: 0,
        loopTimer: null,
        running: true,
      };
      localPortalCaptureGroups.set(groupKey, group);
      startLocalPortalCaptureGroupLoop(groupKey, group);
    } else {
      group.windowId = item.windowId;
      group.subs.set(subToken, subEntry);
    }
    return () => {
      alive = false;
      const curGroup = localPortalCaptureGroups.get(groupKey);
      if (curGroup) {
        curGroup.subs.delete(subToken);
        if (curGroup.subs.size === 0) {
          stopLocalPortalCaptureGroup(groupKey);
        }
      }
      stopImpl?.();
    };
  }

  startRemoteSubscription();

  return () => {
    alive = false;
    stopImpl?.();
  };
}

/** Forces active frame subscriptions for `(hostId, portalId)` to clear stale diff watermarks and re-establish live capture. */
export function resubscribePortalFrameStreams(
  hostId: string,
  portalId: string,
  opts?: { disableVideoCodecs?: boolean },
): number {
  let count = 0;
  const localGroup = localPortalCaptureGroups.get(`${hostId}\u0000${portalId}`);
  if (localGroup && localGroup.running) {
    localGroup.sinceSeq = undefined;
    count += 1;
  }
  const set = activePortalFrameSubscriptions.get(hostId);
  if (set) {
    for (const sub of set) {
      if (sub.portalId !== portalId) continue;
      sub.forceResubscribe?.(opts);
      count += 1;
    }
  }
  return count;
}
