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
