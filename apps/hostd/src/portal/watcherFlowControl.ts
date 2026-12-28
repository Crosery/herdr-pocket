/**
 * Portal Window Watcher Flow Control, Backpressure Gate & Per-Watcher Video Sequence Contiguity.
 *
 * Extracted from `apps/hostd/src/portal/index.ts` so `portal/index.ts` stays strictly under its
 * file-size ratchet while enforcing:
 *  1. RTT-adaptive window credit escape (`1.5s–5.0s`, replacing the old 180ms credit leak).
 *  2. Pre-capture & pre-send transport backpressure pause (`> 128 KiB` pauses capture/send).
 *  3. Pre-ACK Relay startup pacing (caps un-ACKed Relay frames at 2 before pacing).
 *  4. Strictly contiguous per-watcher `seq` for `video/h264`/`video/hevc` streams so concurrent
 *     portals bumping global `windowSeq` never trigger client WebCodecs `pframe_seq_gap`.
 */
import type { PortalFramePayload } from "@herdr-pocket/protocol";
import type { PortalWatcherTransport } from "./lowBwProfile.ts";

/** Hard outbound socket backpressure ceiling (128 KiB) above which window capture/sending pauses cleanly. */
export const PORTAL_CAPTURE_BACKPRESSURE_BYTES = 128 * 1024;
/** Retry cadence (ms) while waiting for an overloaded Relay/Direct socket to drain below 128 KiB. */
export const PORTAL_BACKPRESSURE_RETRY_MS = 25;
/** Minimum RTT-adaptive credit escape window (ms), replacing the old 180ms leak cliff. */
export const PORTAL_CREDIT_ESCAPE_MIN_MS = 1_500;
/** Maximum RTT-adaptive credit escape window (ms) so genuinely lost ACKs still recover cleanly. */
export const PORTAL_CREDIT_ESCAPE_MAX_MS = 5_000;
/** RTT multiplier applied to compute the credit escape window (`clamp(rtt * 6, 1500, 5000)`). */
export const PORTAL_CREDIT_ESCAPE_RTT_MULT = 6;
/** Fallback RTT estimate (ms) used before the first ACK arrives on Relay vs direct transports. */
const DEFAULT_RELAY_RTT_ESTIMATE_MS = 250;
const DEFAULT_DIRECT_RTT_ESTIMATE_MS = 120;
/** Max un-ACKed frames permitted on Relay before startup pacing kicks in (`!w.hasAck`). */
export const PORTAL_RELAY_PRE_ACK_MAX_INFLIGHT = 2;

const HIGH_RTT_MS = 220;
const EXTREME_RTT_MS = 400;
const WINDOW_INFLIGHT_HIGH_FPS = 6;
const WINDOW_INFLIGHT_DEFAULT = 4;
const WINDOW_INFLIGHT_RELAY = 2;

/** Computes transport- and RTT-aware outstanding window frame credit limit. */
export function resolveWindowMaxInflight(
  transport: PortalWatcherTransport,
  captureFps: number,
  rttEwmaMs: number,
): number {
  const rtt = Number.isFinite(rttEwmaMs) && rttEwmaMs > 0 ? rttEwmaMs : 0;
  if (transport === "relay") {
    return rtt >= HIGH_RTT_MS ? 1 : WINDOW_INFLIGHT_RELAY;
  }
  if (rtt >= EXTREME_RTT_MS) return 1;
  if (rtt >= HIGH_RTT_MS) return 2;
  return captureFps >= 30 ? WINDOW_INFLIGHT_HIGH_FPS : WINDOW_INFLIGHT_DEFAULT;
}

/**
 * Computes the RTT-adaptive unacked-credit escape timeout (ms):
 * always stays in `[1500ms, 5000ms]` (`clamp(rtt * 6, 1500, 5000)`), eliminating the old 180ms
 * credit leak whenever WAN/mobile ACK RTT exceeded 180ms.
 */
export function resolveWindowCreditEscapeMs(
  rttEwmaMs: number,
  transport: PortalWatcherTransport,
): number {
  const est =
    Number.isFinite(rttEwmaMs) && rttEwmaMs > 0
      ? rttEwmaMs
      : transport === "relay"
        ? DEFAULT_RELAY_RTT_ESTIMATE_MS
        : DEFAULT_DIRECT_RTT_ESTIMATE_MS;
  return Math.max(
    PORTAL_CREDIT_ESCAPE_MIN_MS,
    Math.min(PORTAL_CREDIT_ESCAPE_MAX_MS, Math.round(est * PORTAL_CREDIT_ESCAPE_RTT_MULT)),
  );
}

/**
 * True when outbound socket buffering exceeds the low-water Portal cap (`128 KiB`) and a
 * steady-state watcher should pause frame capture/sending instead of piling up Relay/UDP backlog.
 * Always lets the very first frame (`!hasSentAnyFrame`) or an explicit keyframe recovery through
 * unless the socket is severely congested (`> 4x` budget).
 */
export function shouldPausePortalForBackpressure(opts: {
  bufferedBytes: number;
  hasSentAnyFrame: boolean;
  forceKeyframe?: boolean;
  limitBytes?: number;
}): boolean {
  const buffered = Number.isFinite(opts.bufferedBytes) && opts.bufferedBytes > 0 ? opts.bufferedBytes : 0;
  const limit = opts.limitBytes ?? PORTAL_CAPTURE_BACKPRESSURE_BYTES;
  if (!opts.hasSentAnyFrame) return false;
  if (opts.forceKeyframe) return buffered > limit * 4;
  return buffered > limit;
}

/** True when `frame` carries concrete visual payload bytes (never fabricates empty frames). */
export function hasRenderablePortalPayload(frame: PortalFramePayload): boolean {
  return Boolean(
    (frame.rawBytes && frame.rawBytes.byteLength > 0) ||
      (typeof frame.data === "string" && frame.data.length > 0),
  );
}

/** True for hardware video codecs whose inter-frame reference chain requires contiguous `seq` and zero drops. */
export function isPortalVideoMime(mime: PortalFramePayload["mime"] | string | undefined): boolean {
  return mime === "video/h264" || mime === "video/hevc";
}

/**
 * Computes the per-watcher wire `seq`:
 * - Video frames (`video/h264`, `video/hevc`) strictly advance by `+1` (`prevSentSeq + 1`) so
 *   concurrent portals bumping global `windowSeq` never cause client WebCodecs `pframe_seq_gap`.
 * - Still/browser image frames preserve `sourceSeq` monotonically (`Math.max(sourceSeq, prevSentSeq + 1)`).
 */
export function resolveWatcherWireSeq(opts: {
  prevSentSeq: number;
  sourceSeq: number;
  mime: PortalFramePayload["mime"] | string;
}): number {
  if (isPortalVideoMime(opts.mime)) {
    return opts.prevSentSeq + 1;
  }
  return Math.max(opts.sourceSeq, opts.prevSentSeq + 1);
}
