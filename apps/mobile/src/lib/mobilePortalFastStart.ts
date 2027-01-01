/**
 * Mobile Remote Desktop Fast First-Frame Hydration, Transport-Switch Recovery,
 * Stale-Decode Watchdog, Touch-Target Precision & Local/LAN Long-RPC Eviction Guard.
 *
 * Pure, zero-RN-dependency module extracted from `MobilePortalModal.tsx` and `direct.ts` so
 * both files stay strictly under their file-size ratchet caps and all invariants are directly
 * verifiable in hermetic Node tests.
 */
import type { DirectTransportRouteKind, RpcMethod } from "@herdr-pocket/protocol";

/** Fast-start capture max width (px) before the live stream upgrades to full resolution. */
export const MOBILE_PORTAL_FAST_FIRST_FRAME_MAX_WIDTH = 1_080;

/** Fast-start JPEG quality for immediate first paint over cellular/WAN without blank stalls. */
export const MOBILE_PORTAL_FAST_FIRST_FRAME_QUALITY = 60;

/** Bounded retry delay (ms) if no visual frame has arrived after opening a mobile Remote Desktop portal. */
export const MOBILE_PORTAL_FIRST_FRAME_RETRY_MS = 1_200;

/** Second bounded retry delay (ms) forcing Relay/keyframe recovery well before the 4s freeze banner. */
export const MOBILE_PORTAL_SECOND_FRAME_RETRY_MS = 2_400;

/** Watchdog ceiling (ms) to release a silently wedged `<Image>` decode slot in `PortalFrameStage`. */
export const MOBILE_STAGE_DECODE_WATCHDOG_MS = 2_000;

/** UDP loss rate ceiling above which a WebRTC link is no longer protected from long-RPC timeout eviction. */
const MOBILE_WEBRTC_LONG_RPC_LOSS_CEILING = 0.02;

export interface MobileInitialCaptureConfigInput {
  hasFrame: boolean;
  presetMaxWidth: number;
  presetQuality: number;
}

/**
 * Selects compact initial capture dimensions when no frame is painted yet so the first pixel
 * arrives rapidly on cellular/Relay links, then uses the full user preset on subsequent captures.
 */
export function resolveMobileInitialCaptureConfig(input: MobileInitialCaptureConfigInput): {
  maxWidth: number;
  quality: number;
} {
  const safeW = Math.max(480, Math.round(input.presetMaxWidth || MOBILE_PORTAL_FAST_FIRST_FRAME_MAX_WIDTH));
  const safeQ = Math.max(40, Math.min(92, Math.round(input.presetQuality || MOBILE_PORTAL_FAST_FIRST_FRAME_QUALITY)));
  if (!input.hasFrame) {
    return {
      maxWidth: Math.min(safeW, MOBILE_PORTAL_FAST_FIRST_FRAME_MAX_WIDTH),
      quality: Math.min(safeQ, MOBILE_PORTAL_FAST_FIRST_FRAME_QUALITY),
    };
  }
  return { maxWidth: safeW, quality: safeQ };
}

export interface MobilePortalFastHydrationOptions {
  hasFrame: () => boolean;
  capture: (fastFirstFrame: boolean, opts?: { force?: boolean }) => void;
  subscribeStream: () => () => void;
  onRequestKeyframe?: () => void;
  onFirstFrameStalled?: () => void;
  retryDelayMs?: number;
  secondRetryDelayMs?: number;
}

/**
 * Runs parallel fast first-frame capture + live stream subscription on mobile portal open,
 * plus a bounded 2-stage recovery ladder (1.2s forced capture + keyframe, 2.4s Relay fallback
 * + keyframe) so a wedged WebRTC or initial capture never leaves the viewer blank for 6s.
 */
export function startMobilePortalFastHydration(opts: MobilePortalFastHydrationOptions): () => void {
  opts.capture(true);
  const unsub = opts.subscribeStream();
  const retryMs = opts.retryDelayMs ?? MOBILE_PORTAL_FIRST_FRAME_RETRY_MS;
  const secondRetryMs = opts.secondRetryDelayMs ?? Math.max(retryMs + 800, MOBILE_PORTAL_SECOND_FRAME_RETRY_MS);
  let retryTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    retryTimer = null;
    if (!opts.hasFrame()) {
      opts.onRequestKeyframe?.();
      opts.capture(false, { force: true });
    }
  }, retryMs);
  let secondTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    secondTimer = null;
    if (!opts.hasFrame()) {
      opts.onFirstFrameStalled?.();
      opts.onRequestKeyframe?.();
      opts.capture(false, { force: true });
    }
  }, secondRetryMs);
  return () => {
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
    if (secondTimer !== null) { clearTimeout(secondTimer); secondTimer = null; }
    unsub();
  };
}

/**
 * Detects a live transport transition (e.g. `relay:false` <-> `webrtc-p2p:true` / `lan-p2p:true`)
 * so `MobilePortalModal` resets frame sequence progress and requests an immediate keyframe instead
 * of freezing on mismatched stream sequence numbers.
 */
export function detectMobilePortalTransportSwitch(
  prevKey: string | null,
  nextKey: string,
): boolean {
  return prevKey !== null && prevKey !== nextKey;
}

/**
 * Formats the top-bar live transport + FPS badge (pure Chinese + monospace metrics, zero emojis).
 */
export function formatMobileTransportFpsBadge(
  transportPillText: string,
  fps: number,
  hasFrame: boolean,
): string {
  if (hasFrame && Number.isFinite(fps) && fps > 0) {
    return `${transportPillText} · ${Math.round(fps)}fps`;
  }
  return transportPillText;
}

/**
 * Primitive snapshot signature for mobile portal transport polling so unchanged 1Hz polls
 * skip React re-renders completely instead of churning the entire modal on Hermes.
 */
export function buildMobileTransportSignature(transport: {
  kind: string;
  isDirect: boolean;
  label: string;
  rttMs?: number | null;
}): string {
  const rtt = typeof transport.rttMs === "number" && Number.isFinite(transport.rttMs) ? Math.round(transport.rttMs) : "";
  return `${transport.kind}:${transport.isDirect ? 1 : 0}:${transport.label}:${rtt}`;
}

export interface MobilePointerTargetInput {
  controlMode: "trackpad" | "touch" | "view";
  cursor: { nx: number; ny: number };
  touchTarget: { nx: number; ny: number; inside: boolean };
}

/**
 * Resolves the normalized remote pointer coordinate for click/right-click/drag-start actions:
 * - In `trackpad` mode, clicks and long-press drags ALWAYS act at the current trackpad cursor
 *   without teleporting the remote cursor to the finger tap position.
 * - In `touch` mode, acts directly at the inverse-transformed finger coordinate.
 */
export function resolveMobilePointerActionTarget(input: MobilePointerTargetInput): {
  nx: number;
  ny: number;
  inside: boolean;
} {
  if (input.controlMode === "trackpad") {
    return { nx: input.cursor.nx, ny: input.cursor.ny, inside: true };
  }
  return input.touchTarget;
}

export interface MobileWsLongRpcDeferInput {
  kind: DirectTransportRouteKind;
  method: RpcMethod;
  wsOpen: boolean;
  missedPongs: number;
  missedPongLimit: number;
  staleBidirectional: boolean;
  isLongServerMethod: boolean;
  /** Optional WebRTC link health flags so healthy P2P links are never degraded by slow host RPCs. */
  burstProbeFailed?: boolean;
  udpLossRate?: number;
}

/**
 * Mirrors Desktop's healthy local/LAN WS direct-link guard on mobile: an open non-WebRTC direct
 * WS link (`local`, `lan-p2p`, `vpn-p2p`) with fresh bidirectional liveness and `missedPongs < limit`
 * must NOT be evicted because a heavy backend read RPC (`browser.status`, `session.events`, `cu.status`,
 * `accounts.list`) or passive read-receipt (`agent.seen`) timed out.
 */
export function shouldDeferMobileWsLongRpcEviction(input: MobileWsLongRpcDeferInput): boolean {
  if (input.kind === "webrtc-p2p" || input.kind === "native-udp-p2p") {
    return false;
  }
  const deferrable = input.isLongServerMethod || input.method === "agent.seen" || input.method === "cu.status" || input.method === "accounts.list";
  if (!input.wsOpen || !deferrable) return false;
  if (input.staleBidirectional || input.missedPongs >= input.missedPongLimit) return false;
  return true;
}

/**
 * Slow host-side external-probe RPCs whose timeout on a healthy, low-loss WebRTC P2P link
 * must not degrade or stall-evict the transport. Fast safe reads (`files.read`, `session.events`,
 * etc.) remain excluded so real UDP blackholes still fail over to Relay within <= 3s.
 */
export const MOBILE_WEBRTC_HOST_PROBE_DEFER_METHODS: ReadonlySet<string> = new Set<string>([
  "accounts.list",
  "accounts.capture",
  "accounts.switch",
  "agent.seen",
]);

/**
 * Protects BOTH healthy non-WebRTC WS links (all long server methods) AND healthy low-loss
 * WebRTC P2P links (slow host-side external-probe RPCs only) from being degraded or stall-evicted
 * due to host-side external probes rather than transport loss.
 */
export function shouldDeferMobileLongRpcEviction(input: MobileWsLongRpcDeferInput): boolean {
  if (shouldDeferMobileWsLongRpcEviction(input)) return true;
  if (input.kind !== "webrtc-p2p") return false;
  if (!input.wsOpen || !MOBILE_WEBRTC_HOST_PROBE_DEFER_METHODS.has(input.method)) return false;
  if (input.burstProbeFailed) return false;
  if (typeof input.udpLossRate === "number" && input.udpLossRate > MOBILE_WEBRTC_LONG_RPC_LOSS_CEILING) return false;
  if (input.staleBidirectional || input.missedPongs >= input.missedPongLimit) return false;
  return true;
}

export function formatEgoPhaseText(phase?: string): string {
  switch (phase) {
    case "handoff":
      return "等你接管";
    case "user":
      return "已移交";
    case "finished":
      return "已完成";
    case "idle":
      return "空间就绪";
    default:
      return "AI 操作中";
  }
}
