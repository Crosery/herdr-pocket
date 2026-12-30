/**
 * Pure Portal stage resilience helpers (zero React/DOM globals at import time).
 *
 * Centralizes frame classification (preventing duplicate/empty/non-matching frames or
 * video payloads from poisoning `PortalFreezeWatch` or falling into image decoders),
 * config-only PiP control routing, and compact vs standard freeze notice layout mode.
 */
import type { PortalFramePayload, PortalInputAction } from "@herdr-pocket/protocol";

/** Stage width threshold (px) below which the freeze notice uses compact single-row PiP layout. */
export const PORTAL_FREEZE_COMPACT_WIDTH_PX = 360;
/** Stage height threshold (px) below which the freeze notice uses compact single-row PiP layout. */
export const PORTAL_FREEZE_COMPACT_HEIGHT_PX = 240;
/** Throttle interval (ms) for re-asserting JPEG fallback when residual video packets arrive. */
export const PORTAL_VIDEO_FALLBACK_REASSERT_MS = 1_500;
/** Minimum interval (ms) between automatic one-shot snapshot fallback pulls on PiP recovery. */
export const PORTAL_PIP_CAPTURE_FALLBACK_THROTTLE_MS = 1_200;
/** Max wait (ms) for direct LAN HTTP `/v1/portal-fs` response headers before failing over to WebRTC/Relay. */
export const PORTAL_HTTP_P2P_HEADERS_TIMEOUT_MS = 4_000;

export type PortalFreezeNoticeLayoutMode = "compact" | "standard";

export type PortalIncomingFrameDecision =
  | { accept: false; reason: "empty" | "portal_mismatch" | "duplicate_seq" }
  | { accept: true; kind: "video"; codec: "h264" | "hevc"; frame: PortalFramePayload }
  | { accept: true; kind: "image"; frame: PortalFramePayload };

/** Returns true iff `mime` is an Annex-B hardware/software video stream payload. */
export function isVideoStreamMime(mime: string | undefined): mime is "video/h264" | "video/hevc" {
  return mime === "video/h264" || mime === "video/hevc";
}

/**
 * Classifies an incoming portal frame before updating watchdog or decoder state.
 * Guarantees empty frames, wrong-portal frames, and duplicate `seq` replays (such as
 * synchronous store replays on mount) NEVER trigger false `not_drawn` freeze alerts,
 * and video payloads are strictly separated from image decoders.
 */
export function classifyIncomingPortalFrame(input: {
  incoming?: PortalFramePayload;
  expectedPortalId: string;
  lastSeq: number;
}): PortalIncomingFrameDecision {
  const { incoming, expectedPortalId, lastSeq } = input;
  const hasBinary = Boolean(incoming?.rawBytes && incoming.rawBytes.byteLength > 0);
  const hasBase64 = Boolean(incoming?.data);
  if (!incoming || (!hasBinary && !hasBase64)) {
    return { accept: false, reason: "empty" };
  }
  if (incoming.portalId && incoming.portalId !== expectedPortalId) {
    return { accept: false, reason: "portal_mismatch" };
  }
  if (incoming.seq === lastSeq) {
    return { accept: false, reason: "duplicate_seq" };
  }
  if (isVideoStreamMime(incoming.mime) && incoming.rawBytes && incoming.rawBytes.byteLength > 0) {
    return {
      accept: true,
      kind: "video",
      codec: incoming.mime === "video/hevc" ? "hevc" : "h264",
      frame: incoming,
    };
  }
  if (isVideoStreamMime(incoming.mime)) {
    // Video mime without rawBytes cannot be decoded by WebCodecs or image decoders.
    return { accept: false, reason: "empty" };
  }
  return { accept: true, kind: "image", frame: incoming };
}

/** True for background stream-control/ACK inputs that should never surface user error toasts. */
export function isNonUserPortalControlInput(
  input: Pick<PortalInputAction, "type"> | null | undefined,
): boolean {
  return input?.type === "config" || input?.type === "ack";
}

/**
 * Builds a strict stream-control-only `onSendInput` handler for view-only PiP stages.
 * Blocks all pointer/key/wheel/text/clipboard/navigate actions while forwarding `config`
 * (keyframe PLI, codec downgrade, JPEG fallback, viewer logs) and `ack` silently.
 */
export function createConfigOnlyPortalInputSender(opts: {
  hostId: string;
  portalId: string;
  send: (hostId: string, portalId: string, input: PortalInputAction) => Promise<unknown>;
  captureFallback?: () => Promise<unknown>;
  nowMs?: () => number;
}): (input: PortalInputAction) => Promise<void> {
  const nowMs = opts.nowMs ?? (() => Date.now());
  let lastFallbackCaptureAt = -Infinity;
  return async (input: PortalInputAction): Promise<void> => {
    if (!isNonUserPortalControlInput(input)) return;
    try {
      await opts.send(opts.hostId, opts.portalId, input);
    } catch {
      // Closed/not_found portals during teardown must remain silent in PiP.
    }
    const needsStillFallback =
      input.type === "config" &&
      (input.keyframe === true || (Array.isArray(input.videoCodecs) && input.videoCodecs.length === 0));
    if (needsStillFallback && opts.captureFallback) {
      const now = nowMs();
      if (now - lastFallbackCaptureAt >= PORTAL_PIP_CAPTURE_FALLBACK_THROTTLE_MS) {
        lastFallbackCaptureAt = now;
        try {
          await opts.captureFallback();
        } catch {
          // Ignore transient capture fallback errors on closing windows.
        }
      }
    }
  };
}

/** Chooses compact non-occluding PiP bar vs standard wide-stage banner by container size. */
export function resolveFreezeNoticeLayoutMode(
  stageWidth: number,
  stageHeight: number,
): PortalFreezeNoticeLayoutMode {
  const w = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : 960;
  const h = Number.isFinite(stageHeight) && stageHeight > 0 ? stageHeight : 540;
  if (w < PORTAL_FREEZE_COMPACT_WIDTH_PX || h < PORTAL_FREEZE_COMPACT_HEIGHT_PX) {
    return "compact";
  }
  return "standard";
}

/**
 * Measures the untransformed CSS layout dimensions of a remote stage element.
 * CSS `transform: scale(...)` animations (such as FLIP collapse/expand transitions) distort
 * `getBoundingClientRect()` and previously locked PiP stages to `260x23` slivers.
 */
export function measureUntransformedStageSize(
  el: Pick<HTMLElement, "clientWidth" | "clientHeight" | "offsetWidth" | "offsetHeight" | "getBoundingClientRect">,
  entry?: Pick<ResizeObserverEntry, "contentRect">,
): { width: number; height: number } {
  const crW = entry?.contentRect?.width ?? 0;
  const crH = entry?.contentRect?.height ?? 0;
  if (Number.isFinite(crW) && Number.isFinite(crH) && crW > 0 && crH > 0) {
    return { width: Math.max(1, Math.round(crW)), height: Math.max(1, Math.round(crH)) };
  }
  const clientW = el.clientWidth ?? 0;
  const clientH = el.clientHeight ?? 0;
  if (Number.isFinite(clientW) && Number.isFinite(clientH) && clientW > 0 && clientH > 0) {
    return { width: Math.max(1, Math.round(clientW)), height: Math.max(1, Math.round(clientH)) };
  }
  const offsetW = el.offsetWidth ?? 0;
  const offsetH = el.offsetHeight ?? 0;
  if (Number.isFinite(offsetW) && Number.isFinite(offsetH) && offsetW > 0 && offsetH > 0) {
    return { width: Math.max(1, Math.round(offsetW)), height: Math.max(1, Math.round(offsetH)) };
  }
  const rect = el.getBoundingClientRect?.();
  if (rect && Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0) {
    return { width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) };
  }
  return { width: 0, height: 0 };
}

/** Summarizes inter-frame arrival deltas into cadence telemetry when >= 15 samples span >= 10s. */
export function summarizeStageFrameCadence(
  deltas: number[],
  displayHz: number,
  targetFps?: number,
): {
  fpsAvg: number;
  frameP95Ms: number;
  frameMaxMs: number;
  displayHz: number;
  droppedFrames: number;
  sampleCount: number;
  targetFps?: number;
} {
  const samples = deltas.slice().sort((a, b) => a - b);
  const avgMs = samples.reduce((acc, v) => acc + v, 0) / Math.max(1, samples.length);
  const frameP95Ms = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))] ?? avgMs;
  const frameMaxMs = samples[samples.length - 1] ?? avgMs;
  const targetFrameMs = 1000 / Math.max(30, displayHz);
  return {
    fpsAvg: avgMs > 0 ? 1000 / avgMs : 0,
    frameP95Ms,
    frameMaxMs,
    displayHz,
    droppedFrames: samples.filter((d) => d > targetFrameMs * 2.2).length,
    sampleCount: samples.length,
    ...(typeof targetFps === "number" && targetFps > 0 ? { targetFps } : {}),
  };
}

/** True when a direct-link address/label cannot serve direct HTTP `/v1/portal-fs` requests. */
export function isNonHttpPortalDirectAddr(addr: string | null | undefined): boolean {
  if (!addr) return true;
  const trimmed = addr.trim();
  return !trimmed || trimmed.startsWith("webrtc:") || /^webrtc\b/i.test(trimmed) || /\s/.test(trimmed);
}

/** True when a live direct link uses a non-HTTP transport (WebRTC or native UDP P2P). */
export function isNonHttpPortalDirectLink(
  link: { transportKind?: string; linkKind?: string } | null | undefined,
): boolean {
  return Boolean(link && (link.transportKind === "webrtc" || link.linkKind === "native-udp-p2p"));
}

/**
 * Copies a decoded `VideoFrame` onto an offscreen 2D canvas so a first WebCodecs frame
 * arriving before `<canvas>` mounts is never lost when `VideoFrame.close()` runs in `finally`.
 */
export function snapshotVideoFrameToCanvas(
  vf: CanvasImageSource,
  width: number,
  height: number,
): HTMLCanvasElement | null {
  if (typeof document === "undefined" || width <= 0 || height <= 0) return null;
  try {
    const snap = document.createElement("canvas");
    snap.width = Math.max(1, Math.round(width));
    snap.height = Math.max(1, Math.round(height));
    const ctx = snap.getContext("2d", { alpha: false });
    if (!ctx) return null;
    ctx.drawImage(vf, 0, 0, snap.width, snap.height);
    return snap;
  } catch {
    return null;
  }
}

/**
 * Fetches a direct LAN HTTP resource with a bounded response-header connect timeout so firewalled
 * or blackholed LAN IPs fail over to WebRTC/Relay in seconds instead of stalling for 60-127s OS
 * TCP SYN timeouts. Clears the timeout the instant headers arrive so large file bodies stream freely.
 */
export async function fetchPortalHttpWithHeadersTimeout(
  url: string,
  opts?: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    headersTimeoutMs?: number;
    fetchFn?: typeof fetch;
  },
): Promise<Response | null> {
  if (opts?.signal?.aborted) return null;
  const fetchFn = opts?.fetchFn ?? fetch;
  const timeoutMs = Math.max(50, opts?.headersTimeoutMs ?? PORTAL_HTTP_P2P_HEADERS_TIMEOUT_MS);
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const onParentAbort = () => ctrl?.abort();
  opts?.signal?.addEventListener("abort", onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | null = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  const clearHeadersTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  try {
    const resp = await fetchFn(url, {
      cache: "no-store",
      ...(opts?.headers && Object.keys(opts.headers).length ? { headers: opts.headers } : {}),
      ...(ctrl ? { signal: ctrl.signal } : opts?.signal ? { signal: opts.signal } : {}),
    });
    clearHeadersTimer();
    return resp;
  } catch {
    clearHeadersTimer();
    return null;
  } finally {
    clearHeadersTimer();
    opts?.signal?.removeEventListener("abort", onParentAbort);
  }
}

/** Max wait (ms) for first decoded frame before proactively requesting still + JPEG image fallback. */
export const PORTAL_FIRST_FRAME_VIDEO_FALLBACK_MS = 1_500;

export interface LocalPortalCaptureMeta {
  width: number;
  height: number;
  logicalWidth?: number;
  logicalHeight?: number;
  displayScale?: number;
  seq?: string;
  cursor?: { x: number; y: number; visible: boolean };
}

/**
 * Parses metadata lines emitted by `hp-mac-portal-v3` (`dims:`, `bounds:`, `cursor:`, `seq:`)
 * into canonical logical + pixel dimensions so PiP/Tab/Modal maxWidth changes never cause
 * stage aspect-ratio or size oscillation.
 */
export function parseLocalPortalCaptureMeta(
  meta: string,
  fallback?: { width?: number; height?: number; logicalWidth?: number; logicalHeight?: number } | null,
): LocalPortalCaptureMeta {
  const dims = /dims:(\d+)x(\d+)/.exec(meta);
  const bounds = /bounds:[-0-9.]+,[-0-9.]+,([0-9.]+),([0-9.]+)/.exec(meta);
  const cur = /cursor:([0-9.]+),([0-9.]+),([01])/.exec(meta);
  const seqMatch = /seq:(\d+)/.exec(meta);
  const w = dims ? Number(dims[1]) : (fallback?.width ?? 1280);
  const h = dims ? Number(dims[2]) : (fallback?.height ?? 800);
  const rawLw = bounds ? Math.round(Number(bounds[1])) : fallback?.logicalWidth;
  const rawLh = bounds ? Math.round(Number(bounds[2])) : fallback?.logicalHeight;
  const hasLogical =
    typeof rawLw === "number" && Number.isFinite(rawLw) && rawLw > 0 &&
    typeof rawLh === "number" && Number.isFinite(rawLh) && rawLh > 0;
  const displayScale = hasLogical ? (w / Math.max(1, rawLw!) >= 1.75 ? 2 : 1) : undefined;
  return {
    width: w,
    height: h,
    ...(hasLogical ? { logicalWidth: rawLw, logicalHeight: rawLh, displayScale } : {}),
    ...(seqMatch?.[1] ? { seq: seqMatch[1] } : {}),
    ...(cur
      ? {
          cursor: {
            x: Math.min(1, Math.max(0, Number(cur[1]))),
            y: Math.min(1, Math.max(0, Number(cur[2]))),
            visible: cur[3] === "1",
          },
        }
      : {}),
  };
}

/**
 * Single-primary observer stack per `(hostId, portalId)` within a window.
 * Prevents duplicate `PortalFreezeWatch` evaluations / double `surface_rebuild` storms when
 * PiP + TabPane + Modal overlap, while cleanly handing ownership back to the previous
 * mounted observer when the topmost surface closes.
 */
export class PortalStageObserverArbiter {
  private stacks = new Map<string, symbol[]>();

  acquire(portalKey: string): symbol {
    const token = Symbol(portalKey);
    let stack = this.stacks.get(portalKey);
    if (!stack) {
      stack = [];
      this.stacks.set(portalKey, stack);
    }
    stack.push(token);
    return token;
  }

  isPrimary(portalKey: string, token: symbol): boolean {
    const stack = this.stacks.get(portalKey);
    return Boolean(stack && stack.length > 0 && stack[stack.length - 1] === token);
  }

  release(portalKey: string, token: symbol): void {
    const stack = this.stacks.get(portalKey);
    if (!stack) return;
    const idx = stack.lastIndexOf(token);
    if (idx >= 0) stack.splice(idx, 1);
    if (stack.length === 0) this.stacks.delete(portalKey);
  }

  activeCount(portalKey: string): number {
    return this.stacks.get(portalKey)?.length ?? 0;
  }

  resetForTest(): void {
    this.stacks.clear();
  }
}

export const portalStageObserverArbiter = new PortalStageObserverArbiter();

export interface PortalUserInputGateState {
  /** True only after at least one real decoded frame has painted for the active `(portalKey, windowId, surfaceEpoch)`. */
  hasPaintedCurrentSurface: boolean;
  /** True while canvas/decoder rebuild or manual reconnect is in flight before a fresh post-rebuild frame paints. */
  rebuildingSurface: boolean;
  /** True when the portal item reports a stream error without a painted live surface. */
  hasStreamError: boolean;
  /** True when host capture is stalled in flight and the displayed frame is stale. */
  captureStalled?: boolean;
}

export type PortalUserInputGateDecision =
  | { allow: true }
  | { allow: false; reason: "awaiting_first_paint" | "rebuilding_surface" | "stream_error" | "capture_stalled" };

/** Stable surface generation key incorporating `(hostId, portalId, windowId)` so window switches reset input readiness. */
export function makePortalSurfaceIdentity(
  hostId: string,
  portalId: string,
  windowId?: string | null,
): string {
  return `${hostId}\u0000${portalId}\u0000${windowId ?? ""}`;
}

/** True for user-driven remote interaction actions (pointer/wheel/keyboard/text/clipboard); false for protocol control/AI ops. */
export function isUserRemoteInputAction(input: PortalInputAction): boolean {
  return !isNonUserPortalControlInput(input);
}

/** True when an updated `PortalItem` switched target window or OpenCU target app (stale cached frames MUST be evicted). */
export function hasPortalItemTargetSwitched(
  prev: { windowId?: string; computerUse?: { targetApp?: string } } | undefined,
  next: { windowId?: string; computerUse?: { targetApp?: string } },
): boolean {
  if (!prev) return false;
  if (prev.windowId !== next.windowId) return true;
  if (prev.computerUse?.targetApp && next.computerUse?.targetApp && prev.computerUse.targetApp !== next.computerUse.targetApp) {
    return true;
  }
  return false;
}

/**
 * Explicit user-interaction gate based strictly on real decoded-paint, rebuild, and window-identity state.
 * NEVER uses pixel-black heuristics so genuinely dark/black remote desktops remain 100% interactive once decoded.
 */
export function evaluatePortalUserInputGate(
  state: PortalUserInputGateState,
): PortalUserInputGateDecision {
  if (state.rebuildingSurface) return { allow: false, reason: "rebuilding_surface" };
  if (state.captureStalled) return { allow: false, reason: "capture_stalled" };
  if (!state.hasPaintedCurrentSurface) {
    return { allow: false, reason: state.hasStreamError ? "stream_error" : "awaiting_first_paint" };
  }
  return { allow: true };
}

/** Captures a non-black handoff snapshot of an active portal canvas before unmount or portal switch. */
export function savePortalCanvasHandoff<TSnap>(opts: {
  canvas: HTMLCanvasElement | null;
  portalKey: string;
  hasLiveFrame: boolean;
  width: number;
  height: number;
  seq: number;
  captureFromRenderer?: (portalKey: string, w: number, h: number, seq: number) => TSnap | null;
  captureFromCanvas: (portalKey: string, canvas: HTMLCanvasElement, w: number, h: number, seq: number) => TSnap | null;
  save: (snap: TSnap) => void;
}): void {
  if (!opts.canvas || !opts.portalKey || !opts.hasLiveFrame) return;
  const snap =
    opts.captureFromRenderer?.(opts.portalKey, opts.width, opts.height, opts.seq) ??
    opts.captureFromCanvas(opts.portalKey, opts.canvas, opts.width, opts.height, opts.seq);
  if (snap) opts.save(snap);
}

/** Paints the stage background color over a canvas immediately on portal/window switch to avoid cross-bleed. */
export function clearPortalCanvasSurface(
  canvas: HTMLCanvasElement | null,
  stageEl: HTMLElement | null,
): void {
  if (!canvas) return;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return;
  const pageBg =
    typeof window !== "undefined" && stageEl ? getComputedStyle(stageEl).backgroundColor : "";
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = pageBg && pageBg !== "rgba(0, 0, 0, 0)" ? pageBg : "rgb(24, 18, 30)";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

/** Grace period (ms) to let an open live portal stream deliver its first frame without firing competing `rpc portal.frame` snapshots. */
export const PORTAL_LIVE_STREAM_RPC_GRACE_MS = 4_500;
/** Minimum interval (ms) between redundant `forceResubscribe` teardowns with identical codec settings. */
export const PORTAL_RESUBSCRIBE_COOLDOWN_MS = 2_500;

/**
 * Prevents `subscribePortalFrames` from firing competing `rpc portal.frame` calls while a live stream
 * is actively capturing Frame #1 on a slow bridge, while still preserving:
 * - Immediate RPC fallback when the live stream failed (`!streamLive`)
 * - Idle repair when an already-live stream goes silent for >= 2600ms (static screens send heartbeats so they stay quiet!)
 */
export function shouldRunPortalRpcFallbackPoll(opts: {
  streamLive: boolean;
  hasFrame: boolean;
  lastStreamActivityAt: number;
  subscribedAt: number;
  now: number;
}): boolean {
  if (!opts.streamLive) return true;
  if (opts.hasFrame) {
    return opts.lastStreamActivityAt <= 0 || opts.now - opts.lastStreamActivityAt >= 2_600;
  }
  // Live stream is open and waiting for slow-bridge Frame #1: never amplify bridge load until grace expires with zero stream activity.
  if (opts.lastStreamActivityAt > 0 && opts.now - opts.lastStreamActivityAt < PORTAL_LIVE_STREAM_RPC_GRACE_MS) {
    return false;
  }
  return opts.now - opts.subscribedAt >= PORTAL_LIVE_STREAM_RPC_GRACE_MS;
}

/** Cooldown guard preventing rapid back-to-back resubscribe storms from cancelling in-flight first frames. */
export function shouldAllowPortalResubscribe(opts: {
  lastAttachAt: number;
  prevVideoDisabled: boolean;
  nextVideoDisabled: boolean;
  now: number;
}): boolean {
  if (opts.lastAttachAt <= 0) return true;
  if (opts.prevVideoDisabled !== opts.nextVideoDisabled) return true;
  return opts.now - opts.lastAttachAt >= PORTAL_RESUBSCRIBE_COOLDOWN_MS;
}

/**
 * Formats the compact route/liveness status pill in `PortalViewerModal`.
 * Never masquerades a stalled capture (`heartbeat.captureStalled` / `heartbeat.idle === false`) as "就绪".
 */
export function formatPortalCompactStatusPill(opts: {
  transportLabel: string;
  fps: number;
  rttMs?: number | null;
  hasFrame: boolean;
  heartbeat?: { idle?: boolean; captureStalled?: boolean } | null;
}): string {
  const rttSuffix = typeof opts.rttMs === "number" ? ` · ${opts.rttMs}ms` : "";
  if (opts.heartbeat && (opts.heartbeat.captureStalled === true || opts.heartbeat.idle === false) && opts.fps === 0) {
    return `${opts.transportLabel} · 画面未更新${rttSuffix}`;
  }
  if (opts.fps > 0 && !(opts.heartbeat?.idle && opts.fps <= 1)) {
    return `${opts.transportLabel} · ${opts.fps}fps${rttSuffix}`;
  }
  if (opts.hasFrame) {
    return `${opts.transportLabel} · 就绪${rttSuffix}`;
  }
  return `${opts.transportLabel} · 等待首帧`;
}

/**
 * Resolves the secondary subtitle for an OpenCU floating PiP subrow, suppressing any text
 * that duplicates the primary header title or mode pill (e.g. repeating `targetApp` on Row 1 and Row 2).
 */
export function resolvePipSecondaryMetaText(opts: {
  displayTitle: string;
  modeLabel?: string | null;
  targetApp?: string | null;
  statusText?: string | null;
}): string | null {
  const primary = opts.displayTitle.trim();
  const mode = (opts.modeLabel ?? "").trim();
  for (const raw of [opts.statusText, opts.targetApp]) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || trimmed === primary || (mode && trimmed === mode)) continue;
    return trimmed;
  }
  return null;
}
