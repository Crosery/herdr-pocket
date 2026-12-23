/**
 * Low-Bandwidth Relay Portal Bitrate Guard, Adaptive FPS/Resolution Budget & Zero-Byte Idle Silence.
 *
 * Keeps high-bandwidth Direct P2P / Local streams crisp (`4–12 Mbps`, up to `60 fps`), while
 * constraining Relay-proxied Portal streams to a crisp-text-first budget (`600 kbps – 1.8 Mbps`,
 * `<= 30 fps`, adaptive step-down under RTT > 120ms or frame replacement > 20%) and enforcing
 * strict `0 B/s` silence on unchanged static screens outside forced keyframes.
 */
import type { PortalFramePayload, PortalIdleSilenceController } from "@herdr-pocket/protocol";

export type PortalWatcherTransport = "relay" | "p2p" | "local";

/** High-bandwidth local/P2P H.264 target bitrate bounds (4–12 Mbps) and frame-rate ceiling (60 fps). */
export const PORTAL_LOCAL_P2P_MIN_BITRATE_BPS = 4_000_000;
export const PORTAL_LOCAL_P2P_MAX_BITRATE_BPS = 12_000_000;
export const PORTAL_LOCAL_P2P_MAX_FPS = 60;
export const PORTAL_LOCAL_P2P_BITS_PER_PIXEL = 4;
export const PORTAL_LOCAL_P2P_PRESSURE_FACTOR = 0.75;
export const PORTAL_LOCAL_P2P_MAX_WIDTH_CAP = 2_560;
export const PORTAL_LOCAL_P2P_QUALITY_CAP = 92;

/** Low-bandwidth cloud Relay H.264 target bitrate bounds (600 kbps – 1.8 Mbps) and frame-rate caps. */
export const PORTAL_RELAY_MIN_BITRATE_BPS = 600_000;
export const PORTAL_RELAY_MAX_BITRATE_BPS = 1_800_000;
export const PORTAL_RELAY_BITS_PER_PIXEL = 0.95;
export const PORTAL_RELAY_MAX_FPS = 30;
export const PORTAL_RELAY_CONGESTED_FPS = 15;
export const PORTAL_RELAY_SEVERE_FPS = 10;

/** RTT and frame-replacement thresholds triggering Relay bitrate/FPS step-down. */
export const PORTAL_RELAY_PRESSURE_RTT_MS = 120;
export const PORTAL_RELAY_SEVERE_RTT_MS = 220;
export const PORTAL_RELAY_PRESSURE_REPLACEMENT_RATIO = 0.2;
export const PORTAL_RELAY_SEVERE_REPLACEMENT_RATIO = 0.35;
export const PORTAL_RELAY_STEP_DOWN_FACTOR = 0.72;
export const PORTAL_RELAY_SEVERE_STEP_DOWN_FACTOR = 0.5;

/** Resolution and JPEG quality ceilings applied under Relay transport states. */
export const PORTAL_RELAY_MAX_WIDTH_CAP = 1_600;
export const PORTAL_RELAY_PRESSURE_WIDTH_CAP = 1_280;
export const PORTAL_RELAY_SEVERE_WIDTH_CAP = 960;
export const PORTAL_RELAY_QUALITY_CAP = 72;
export const PORTAL_RELAY_PRESSURE_QUALITY_CAP = 58;
export const PORTAL_RELAY_SEVERE_QUALITY_CAP = 46;

const DEFAULT_BUDGET_WIDTH = 1_280;
const DEFAULT_BUDGET_HEIGHT = 720;
const MIN_BUDGET_WIDTH = 320;
const MAX_BUDGET_WIDTH = 3_840;
const MIN_BUDGET_HEIGHT = 240;
const MAX_BUDGET_HEIGHT = 2_160;
const FINGERPRINT_SLICE_CHARS = 32;
const FINGERPRINT_RAW_SLICE_BYTES = 24;

export interface PortalTransportBudgetInput {
  transport: PortalWatcherTransport;
  rttEwmaMs: number;
  replacementRatio: number;
  width: number;
  height: number;
  requestedFps: number;
}

export interface PortalTransportBudget {
  transport: PortalWatcherTransport;
  targetBitrateBps: number;
  minBitrateBps: number;
  maxBitrateBps: number;
  targetFps: number;
  maxFps: number;
  maxWidthCap: number;
  qualityCap: number;
  congested: boolean;
  severe: boolean;
}

export interface PortalIdleSilenceFrameInput {
  allowDedup: boolean;
  previousFingerprint?: string;
  currentFingerprint: string;
  forceKeyframe?: boolean;
  isExplicitKeyframe?: boolean;
  idleController?: PortalIdleSilenceController;
}

const clampNum = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));

/** Normalizes watcher transport while trusting host-authoritative Relay WS topology (`isDirect === false`). */
export function normalizePortalWatcherTransport(raw?: unknown, isDirect?: boolean, isLoopback?: boolean): PortalWatcherTransport {
  if (isDirect === false) return "relay";
  if (isLoopback) return "local";
  const tag = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (tag === "relay" || tag === "local") return tag;
  if (tag === "p2p" || tag === "direct" || tag === "webrtc" || tag === "webrtc-p2p" || tag === "lan-p2p" || tag === "vpn-p2p") return "p2p";
  return isDirect === true ? "p2p" : "local";
}

/**
 * Computes transport-aware Portal encoder bitrate, FPS, resolution, and quality budgets:
 * - `"local"` / `"p2p"`: crisp high-bandwidth budget (`4–12 Mbps`, up to `60 fps`).
 * - `"relay"`: low-bandwidth protected budget (`600 kbps – 1.8 Mbps`, `<= 30 fps`), stepping down
 *   promptly whenever `rttEwmaMs > 120ms` or `replacementRatio > 0.20`.
 */
export function resolvePortalTransportBudget(input: PortalTransportBudgetInput): PortalTransportBudget {
  const width = clampNum(Number.isFinite(input.width) && input.width > 0 ? Math.round(input.width) : DEFAULT_BUDGET_WIDTH, MIN_BUDGET_WIDTH, MAX_BUDGET_WIDTH);
  const height = clampNum(Number.isFinite(input.height) && input.height > 0 ? Math.round(input.height) : DEFAULT_BUDGET_HEIGHT, MIN_BUDGET_HEIGHT, MAX_BUDGET_HEIGHT);
  const requestedFps = clampNum(Number.isFinite(input.requestedFps) && input.requestedFps > 0 ? Math.round(input.requestedFps) : PORTAL_RELAY_MAX_FPS, 1, 480);
  const rttEwmaMs = Number.isFinite(input.rttEwmaMs) && input.rttEwmaMs > 0 ? input.rttEwmaMs : 0;
  const replacementRatio = clampNum(Number.isFinite(input.replacementRatio) ? input.replacementRatio : 0, 0, 1);
  const pixels = width * height;
  const severe = rttEwmaMs > PORTAL_RELAY_SEVERE_RTT_MS || replacementRatio >= PORTAL_RELAY_SEVERE_REPLACEMENT_RATIO;
  const congested = severe || rttEwmaMs > PORTAL_RELAY_PRESSURE_RTT_MS || replacementRatio > PORTAL_RELAY_PRESSURE_REPLACEMENT_RATIO;

  if (input.transport === "local" || input.transport === "p2p") {
    const base = clampNum(Math.round(pixels * PORTAL_LOCAL_P2P_BITS_PER_PIXEL), PORTAL_LOCAL_P2P_MIN_BITRATE_BPS, PORTAL_LOCAL_P2P_MAX_BITRATE_BPS);
    const targetBitrateBps = input.transport === "p2p" && severe ? clampNum(Math.round(base * PORTAL_LOCAL_P2P_PRESSURE_FACTOR), PORTAL_LOCAL_P2P_MIN_BITRATE_BPS, PORTAL_LOCAL_P2P_MAX_BITRATE_BPS) : base;
    return { transport: input.transport, targetBitrateBps, minBitrateBps: PORTAL_LOCAL_P2P_MIN_BITRATE_BPS, maxBitrateBps: PORTAL_LOCAL_P2P_MAX_BITRATE_BPS, targetFps: Math.min(requestedFps, PORTAL_LOCAL_P2P_MAX_FPS), maxFps: PORTAL_LOCAL_P2P_MAX_FPS, maxWidthCap: PORTAL_LOCAL_P2P_MAX_WIDTH_CAP, qualityCap: PORTAL_LOCAL_P2P_QUALITY_CAP, congested, severe };
  }

  const fpsScale = clampNum(requestedFps / PORTAL_RELAY_MAX_FPS, 0.5, 1);
  const baseRelay = clampNum(Math.round(pixels * PORTAL_RELAY_BITS_PER_PIXEL * fpsScale), PORTAL_RELAY_MIN_BITRATE_BPS, PORTAL_RELAY_MAX_BITRATE_BPS);
  const factor = severe ? PORTAL_RELAY_SEVERE_STEP_DOWN_FACTOR : congested ? PORTAL_RELAY_STEP_DOWN_FACTOR : 1;
  const targetBitrateBps = clampNum(Math.round(baseRelay * factor), PORTAL_RELAY_MIN_BITRATE_BPS, PORTAL_RELAY_MAX_BITRATE_BPS);
  const maxFps = severe ? PORTAL_RELAY_SEVERE_FPS : congested ? PORTAL_RELAY_CONGESTED_FPS : PORTAL_RELAY_MAX_FPS;
  const maxWidthCap = severe ? PORTAL_RELAY_SEVERE_WIDTH_CAP : congested ? PORTAL_RELAY_PRESSURE_WIDTH_CAP : PORTAL_RELAY_MAX_WIDTH_CAP;
  const qualityCap = severe ? PORTAL_RELAY_SEVERE_QUALITY_CAP : congested ? PORTAL_RELAY_PRESSURE_QUALITY_CAP : PORTAL_RELAY_QUALITY_CAP;
  return { transport: "relay", targetBitrateBps, minBitrateBps: PORTAL_RELAY_MIN_BITRATE_BPS, maxBitrateBps: PORTAL_RELAY_MAX_BITRATE_BPS, targetFps: Math.min(requestedFps, maxFps), maxFps, maxWidthCap, qualityCap, congested, severe };
}

/** Computes a lightweight structural fingerprint across head/mid/tail payload bytes & cursor/url metadata. */
export function computePortalFrameFingerprint(frame: PortalFramePayload): string {
  const byteLen = frame.rawBytes?.byteLength ?? frame.data.length;
  let head = "";
  let mid = "";
  let tail = "";
  if (frame.data) {
    const m = frame.data.length >> 1;
    head = frame.data.slice(0, FINGERPRINT_SLICE_CHARS);
    mid = frame.data.slice(m, m + FINGERPRINT_SLICE_CHARS);
    tail = frame.data.slice(-FINGERPRINT_SLICE_CHARS);
  } else if (frame.rawBytes && frame.rawBytes.byteLength > 0) {
    const rb = frame.rawBytes;
    const m = rb.byteLength >> 1;
    const toHex = (s: number, e: number) => Buffer.from(rb.buffer, rb.byteOffset + s, Math.max(0, e - s)).toString("hex");
    head = toHex(0, Math.min(FINGERPRINT_RAW_SLICE_BYTES, rb.byteLength));
    mid = toHex(m, Math.min(m + FINGERPRINT_RAW_SLICE_BYTES, rb.byteLength));
    tail = toHex(Math.max(0, rb.byteLength - FINGERPRINT_RAW_SLICE_BYTES), rb.byteLength);
  }
  return `${frame.width}x${frame.height}:${byteLen}:${head}:${mid}:${tail}:${frame.cursorX?.toFixed(3) ?? ""}:${frame.cursorY?.toFixed(3) ?? ""}:${frame.cursorVisible ? 1 : 0}:${frame.url ?? ""}`;
}

/**
 * Zero-byte idle-silence guard: skips sending frames whose fingerprint matches the previous frame
 * outside forced keyframes / explicit IDR recovery (and integrates with `PortalIdleSilenceController`
 * when video sharpening cadence is active).
 */
export function shouldSkipIdenticalPortalFrame(input: PortalIdleSilenceFrameInput): boolean {
  const sameFingerprint = Boolean(input.previousFingerprint) && input.previousFingerprint === input.currentFingerprint;
  const forceIdr = Boolean(input.forceKeyframe || input.isExplicitKeyframe);
  if (input.idleController) {
    if (!input.allowDedup || forceIdr) {
      input.idleController.step(!sameFingerprint, forceIdr);
      return false;
    }
    return input.idleController.step(!sameFingerprint, false).action === "skip_idle";
  }
  if (!input.allowDedup || forceIdr) return false;
  return sameFingerprint;
}

/** Builds macOS helper CLI arguments for window capture, including optional H.264/HEVC target bitrate. */
export function buildMacCaptureCliArgs(
  windowId: string,
  opts: {
    maxWidth: number;
    quality: number;
    showCursor: boolean;
    fps: number;
    sinceNativeSeq?: string;
    freshSinceMs?: number;
    preferredVideoCodec?: "h264" | "hevc";
    forceKeyframe?: boolean;
    targetBitrateBps?: number;
  },
): string[] {
  const base = ["capture", windowId, String(opts.maxWidth), String(opts.quality), opts.showCursor ? "1" : "0", String(opts.fps)];
  if (opts.preferredVideoCodec) {
    const bitrateArg = typeof opts.targetBitrateBps === "number" && Number.isFinite(opts.targetBitrateBps) && opts.targetBitrateBps > 0 ? String(Math.round(opts.targetBitrateBps)) : "0";
    return [...base, opts.sinceNativeSeq ?? "0", String(opts.freshSinceMs ?? 0), opts.preferredVideoCodec, opts.forceKeyframe ? "1" : "0", bitrateArg];
  }
  if (opts.freshSinceMs) return [...base, opts.sinceNativeSeq ?? "0", String(opts.freshSinceMs)];
  if (opts.sinceNativeSeq) return [...base, opts.sinceNativeSeq];
  return base;
}
