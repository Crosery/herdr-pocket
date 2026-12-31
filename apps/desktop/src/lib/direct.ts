import {
  DIRECT_FROM_PHONE,
  DIRECT_LOCAL_AUTH_LABEL,
  DIRECT_LOCAL_KEY_LABEL,
  DIRECT_OVERFLOW_DIAL_STAGGER_MS,
  DIRECT_PATH,
  DirectCipher,
  SAFE_IDEMPOTENT_READ_RPCS,
  WEBRTC_BIN_CHUNK_BYTES,
  splitWebRtcRpcPayload,
  mergeWebRtcCandidates,
  WEBRTC_GET_CHANNEL,
  WEBRTC_PORTAL_CHANNEL,
  WEBRTC_PUT_CHANNEL,
  WEBRTC_RPC_CHANNEL,
  formatDirectWsHost,
  isSafeIdempotentReadRpc,
  portalFrameAckBudgetMs,
  resolveDefaultWebRtcStunPool, selectWebRtcStunUrls,
  WEBRTC_GATHER_BUDGET_MS,
  decodeBinaryPortalBatch,
  decodeBinaryPortalStreamFrame,
  decodePortalVideoFrame,
  isPortalBatchPacket,
  isPortalVideoPacket,
  portalCodecToMime,
  jsChaCha20Poly1305,
  utf8Decode,
  computeInteractiveRttThresholdMs,
  detectWebRtcProxyHairpin,
  type DirectMeshProvider,
  type DirectOffer,
  type DirectTransportRouteKind,
  type PortalFrameTransport,
  type RpcError,
  type RpcMethod,
  type ServerFrame,
  type StreamKind,
  type WebRtcAnswerResult,
  type WebRtcOfferParams,
  type WebRtcProxyHairpinReason,
  type WebRtcProxyHairpinVerdict,
} from "@herdr-pocket/protocol";
import {
  canPortalUseWebRtc, canStreamUseDirectTransport, classifyDirectRouteKind, evaluateWebRtcHairpinEscalation,
  extractSelectedCandidatePair, isValidWebRtcGetFileTransfer, resolveBurstProbePingTimeoutMs,
  summarizeDirectOpenErrorPayload, tryOpenFileDataChannel, waitDcBufferedBelow, watchPeerConnectionClosed,
  type DirectStreamPolicyInput, type PortalWebRtcPolicyInput,
} from "./directRouting";
import {
  DIRECT_OPEN_TOTAL_BUDGET_MS, NATIVE_UDP_STAGGER_AFTER_TCP_MS, canRunNativeUdpPunch,
  computeNetworkFingerprint, computeWebRtcStaggerMs, desktopRouteMemory, detectNetworkTopologyHints,
  evaluateDirectRpcTimeoutEviction, isWanUdpDirectLinkKind, openNativeTcpOrMappedTunnel, openNativeUdpP2pTunnel,
  planFirstBatchDirectRace, planNativeFirstBatchTunnels, prepareOfferTcpEndpoints,
  raceDirectCandidatesWithLanPriority, routeKeyForEndpoint, type UdpPunchSignaler,
} from "./directNativeP2p";
import { resolveDirectKeepaliveConfig, resolveMeshProviderFromOffer } from "./netbirdP2pEngine";
import { formatOptionalMs } from "./globalErrorDedup";
export type { UdpPunchSignaler };

export { formatDirectWsHost, canPortalUseWebRtc, canStreamUseDirectTransport, type DirectStreamPolicyInput, type PortalWebRtcPolicyInput };
import { native, type LocalDirectBootstrap } from "./native";
import { DIAL_LOCAL_BOOTSTRAP_MS, LOCAL_LOOPBACK_EVICTABLE_INPUT_METHODS } from "./localDirectSync";
import { logger } from "./log";
import { transportTraffic } from "./transportTraffic";

/** Native errors may contain hostnames, addresses, or untrusted HTTP response data. */
export function nativeTunnelFailure(error: unknown): string {
  const message = String(error).toLowerCase();
  if (message.includes("host mismatch")) return "host_mismatch";
  if (/permission|not permitted|denied/.test(message)) return "permission";
  if (/no route|unreachable/.test(message)) return "unreachable";
  if (/timed out|timeout/.test(message)) return "timeout";
  if (/refused/.test(message)) return "refused";
  if (/http|probe/.test(message)) return "probe";
  return "unavailable";
}

export type DirectLinkKind = DirectTransportRouteKind;
/** Classifies a direct transport path from its remote address, socket kind, and optional endpoint kind. */
export function classifyDirectLinkKind(displayAddr: string, transportKind: "ws" | "webrtc", endpointKind?: string | null): DirectLinkKind {
  return classifyDirectRouteKind(displayAddr, { transportKind, endpointKind });
}

export class DirectError extends Error {
  code: RpcError["code"];
  uncertain?: boolean;
  /** True when the timeout timer fired late due to OS App Nap / hidden-window timer throttling. */
  timerThrottled?: boolean;
  constructor(code: RpcError["code"], message: string, uncertain?: boolean, timerThrottled?: boolean) {
    super(message);
    this.code = code;
    this.uncertain = uncertain;
    if (timerThrottled) this.timerThrottled = true;
  }
}

/** Wall-clock timer overrun threshold indicating OS App Nap / hidden-window timer throttling (matches relay.ts). */
export const DIRECT_RPC_TIMER_GAP_MS = 6_000;
/** Single-shot wake grace granted when an RPC timeout fires late after timer throttling. */
export const DIRECT_RPC_WAKE_GRACE_MS = 6_000;

export interface DirectRpcTimeoutInput {
  firedAt: number;
  dueAt: number;
  wakeExtended: boolean;
  timerGapMs?: number;
}

/**
 * Classifies whether a fired RPC timeout timer represents a real timeout or an OS App Nap timer stall
 * that warrants a single wake-grace extension before failing over or evicting a healthy direct link.
 */
export function directRpcTimeoutVerdict(i: DirectRpcTimeoutInput): "extend_wake_grace" | "timeout" {
  const gapMs = i.timerGapMs ?? DIRECT_RPC_TIMER_GAP_MS;
  if (!i.wakeExtended && i.firedAt - i.dueAt > gapMs) {
    return "extend_wake_grace";
  }
  return "timeout";
}

/** Read-only or idempotent RPCs safe to replay over the relay if the direct socket drops mid-flight. */
export const SAFE_AGAIN: ReadonlySet<RpcMethod> = SAFE_IDEMPOTENT_READ_RPCS;

/**
 * True when an RPC is safe to transparently replay over the Relay if a direct link drops or times out mid-flight:
 * - Any read-only/idempotent method in `SAFE_IDEMPOTENT_READ_RPCS` (`SAFE_AGAIN`)
 * - `terminal.input` carrying a non-empty `inputId` (deduplicated atomically per agent on hostd)
 */
export function isSafeToRetryOnRelay(method: RpcMethod, params: unknown): boolean {
  if (isSafeIdempotentReadRpc(method)) return true;
  if (method === "terminal.input" && params && typeof params === "object") {
    const inputId = (params as { inputId?: unknown }).inputId;
    return typeof inputId === "string" && inputId.trim().length > 0;
  }
  return false;
}

export type WebRtcSignaler = (offer: WebRtcOfferParams) => Promise<WebRtcAnswerResult>;

export interface DirectHandlers {
  onStream: (frame: ServerFrame) => void;
  onClose: (link: DirectLink) => void;
  onRtt?: (link: DirectLink, rttMs: number) => void;
  onDegraded?: (link: DirectLink, reason: string) => void;
  /** Fired when a WebRTC link becomes eligible (or recovers) to host direct streams after warmup/degradation. */
  onStreamEligible?: (link: DirectLink, reason: string) => void;
  /** Optional provider for the latest Relay RTT (ms) used during continuous WebRTC recovery evaluation. */
  getRelayRttMs?: () => number | null | undefined;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  startedAt: number;
  method: RpcMethod;
  wakeExtended?: boolean;
}

/** Dual DataChannel labels negotiated on top of `hp-rpc` (gracefully falls back to `hp-rpc` on older hosts). */
export const WEBRTC_FAST_CHANNEL = "hp-fast";
export const WEBRTC_BULK_CHANNEL = "hp-bulk";

/**
 * Server-side long-running operations and heavy backend read/scan RPCs whose latency reflects host
 * disk/SQLite/git/capture work rather than WebRTC transport stalls.
 * Note: `portal.list` intentionally stays outside this set as a fast-RPC control probe.
 */
export const WEBRTC_LONG_SERVER_METHODS = new Set<RpcMethod>([
  "agent.create",
  "tools.update",
  "sessions.resume",
  "cu.act",
  "cu.install",
  "cu.setup",
  "cu.doctor",
  "session.events",
  "session.children",
  "sessions.list",
  "sessions.search",
  "sessions.read",
  "sessions.usage",
  "agent.usage",
  "agent.runtime",
  "host.quotas",
  "host.usage",
  "agent.models",
  "agent.commands",
  "spaces.list",
  "browser.status", "browser.act", "browser.run", "browser.net",
  "portal.frame",
  "portal.bundleHtml",
  "portal.fileTicket",
  "files.read",
  "files.readChunk",
  "files.write",
  "terminal.put",
  "terminal.putBegin",
  "terminal.putChunk",
  "terminal.putFinish",
  "git.status",
  "git.diff",
  "git.log",
]);

/**
 * File & HTML preview/transfer RPCs that stay on open healthy WebRTC P2P even when interactive
 * latency exceeds LAN-relay budgets or interactive queues are busy, degrading to Relay only on
 * genuine transport faults (closed, timeout/stall, or UDP loss >= `WEBRTC_LOSS_DEGRADE_THRESHOLD`).
 */
export const WEBRTC_FILE_TRANSFER_METHODS = new Set<RpcMethod>([
  "portal.fileTicket",
  "portal.bundleHtml",
  "files.read",
  "files.readChunk",
]);

/** Interactive terminal input/ack RPCs that keep strict 1.8s failover and immediate WebRTC stall eviction. */
export const WEBRTC_INTERACTIVE_INPUT_METHODS = new Set<RpcMethod>([
  "terminal.input",
  "terminal.resize",
  "terminal.send",
  "terminal.keys",
  "terminal.interrupt",
  "agent.seen",
]);

/**
 * Latency-sensitive RPC methods routed on `hp-fast` to avoid head-of-line blocking behind
 * `hp-bulk` media transfers (includes interactive terminal input, control/status RPCs, and fast folder/UI metadata reads).
 * Keep aligned with `WEBRTC_CONTROL_RPC_METHODS` in `apps/hostd/src/webrtc.ts` and `RpcMethods` in `@herdr-pocket/protocol`.
 */
export const WEBRTC_FAST_LANE_METHODS = new Set<RpcMethod>([
  ...WEBRTC_INTERACTIVE_INPUT_METHODS,
  "host.info",
  "host.metrics",
  "host.quotas",
  "host.usage",
  "session.events",
  "portal.input",
  "files.list",
  "folders.list",
  "palette.search",
  "agent.runtime",
  "agent.process.detail",
  "agent.ports",
]);

/** True when `method` should route over the high-priority `hp-fast` DataChannel ahead of `hp-bulk`. */
export function isWebRtcFastLaneMethod(method: RpcMethod): boolean {
  return WEBRTC_FAST_LANE_METHODS.has(method);
}

/** True when `method` is interactive terminal input subject to tight 1.8s failover & instant stall eviction. */
export function isWebRtcInteractiveInputMethod(method: RpcMethod): boolean {
  return WEBRTC_INTERACTIVE_INPUT_METHODS.has(method);
}

export interface WebRtcQualitySnapshot {
  udpLossRate: number;
  iceRttMs: number | null;
  appRttMs: number | null;
  rollingAppRttMs: number | null;
  slowRpcCount: number;
  hostQueueBytes: number;
  degraded: boolean;
  proxyHairpin?: boolean;
  hairpinReason?: WebRtcProxyHairpinReason | null;
}

interface PartialRpcChunk {
  total: number;
  parts: Array<string | undefined>;
  received: number;
  bytes: number;
  expiresAt: number;
  rpcId?: string;
}

export interface DroppedWebRtcChunkInfo {
  id: string;
  rpcId?: string;
  reason: string;
  bytes: number;
  at: number;
}

interface PartialBinaryFrame {
  total: number;
  parts: Array<Uint8Array | undefined>;
  received: number;
  bytes: number;
  expiresAt: number;
}

const DIAL_LOCAL_MS = 5_000;
const DIAL_REMOTE_MS = 2800;
// Bound connection establishment separately from relay signaling. A valid
// answer near the relay deadline must still get the full ICE/DTLS/SCTP budget.
const DIAL_WEBRTC_MS = 6500;
export const WEBRTC_SIGNAL_TIMEOUT_MS = 12_000;

const WEBRTC_SRFLX_GRACE_MS = 120;
const PING_MS = 20_000;
const PONG_WAIT_MS = 10_000;
/**
 * Maximum age (ms) of the last bidirectional proof (`pong` or `rpc_result`) for a non-loopback
 * direct link (`lan-p2p`, `vpn-p2p`, `webrtc-p2p`) to survive independently when Relay reports the host offline.
 * Covers two WS heartbeat cycles (2 * PING_MS = 40s) plus jitter margin.
 */
export const DIRECT_INDEPENDENT_FRESH_MS = 45_000;
export const WEBRTC_PING_MS = 6_000;
export const WEBRTC_PONG_WAIT_MS = 2_500;
/** Full ping+pong silence window before an RPC timeout alone treats a direct link as bidirectionally stale. */
export const WEBRTC_BIDIRECTIONAL_STALE_MS = WEBRTC_PING_MS + WEBRTC_PONG_WAIT_MS;
export const WS_BIDIRECTIONAL_STALE_MS = PING_MS + PONG_WAIT_MS;
export const WEBRTC_INTERACTIVE_FAILOVER_MS = 1_800;
const PONG_DRAIN_GRACE_MS = 250;
const MISSED_PONG_LIMIT = 2;
/** Wider missed-pong tolerance for `127.0.0.1` loopback so brief local hostd CPU spikes do not falsely drop localhost. */
const LOCAL_LOOPBACK_MISSED_PONG_LIMIT = 3;
const TIMEOUT_EVICT_LIMIT = 2;

/**
 * Computes the direct-link RPC deadline. Interactive retryable calls (e.g. `terminal.input` with `inputId`)
 * on WebRTC P2P use a tight deadline when Relay is connected so a silent NAT stall fails over to Relay
 * in <2s instead of blocking for 6s and failing in the user's face.
 */
export function resolveDirectCallTimeoutMs(
  transportKind: "ws" | "webrtc",
  method: RpcMethod,
  params: unknown,
  requestedTimeoutMs: number,
  relayReady: boolean,
  linkKind?: DirectLinkKind,
): number {
  if (
    (transportKind === "webrtc" || linkKind === "native-udp-p2p") &&
    relayReady &&
    WEBRTC_INTERACTIVE_INPUT_METHODS.has(method) &&
    isSafeToRetryOnRelay(method, params)
  ) {
    return Math.min(requestedTimeoutMs, WEBRTC_INTERACTIVE_FAILOVER_MS);
  }
  return requestedTimeoutMs;
}
const WEBRTC_CONGESTED_BYTES = 64 * 1024;
/** Maximum WS send buffer (bytes) considered uncongested for long-backend-RPC stall immunity. */
export const WS_LONG_RPC_HEALTHY_BUFFER_BYTES = WEBRTC_CONGESTED_BYTES;
const WEBRTC_INTERACTIVE_CONGESTED_BYTES = 32 * 1024;
export const WEBRTC_SLOW_RPC_MS = 600;
const WEBRTC_SLOW_DECAY_MS = 30_000;
export const WEBRTC_LOSS_DEGRADE_THRESHOLD = 0.02;
export const WEBRTC_BURST_PROBE_MAX_LOSS = 0.01;
/** Default ping sample count for the pre-rehome WebRTC burst health probe. */
export const WEBRTC_BURST_PROBE_DEFAULT_COUNT = 3;
/** Default per-ping timeout (ms) for burst probe when Relay RTT is unavailable. */
export const WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS = 900;
/**
 * Fast-fail initial UDP NAT blackhole liveness floor (ms) on burst-probe ping #0 when a brand-new
 * WebRTC link has zero prior received pongs; accommodates ~320ms cold-start jitter while evicting
 * total UDP blackholes promptly. Once any pong proves bidirectional UDP liveness, subsequent pings
 * use the full `WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS..WEBRTC_BURST_PROBE_TIMEOUT_MAX_MS` window.
 */
export const WEBRTC_BURST_PROBE_INITIAL_LIVENESS_MIN_MS = 350;
/** Floor/ceiling & Relay RTT multiplier for per-ping burst probe deadline after initial UDP liveness. */
export const WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS = 750;
export const WEBRTC_BURST_PROBE_TIMEOUT_MAX_MS = 1_200;
export const WEBRTC_BURST_PROBE_TIMEOUT_RELAY_MULTIPLIER = 2;
/** Realistic minimum RTT budget (ms) for zero-loss WebRTC P2P vs fast LAN Relay. */
export const WEBRTC_BURST_PROBE_MIN_BUDGET_MS = 45;
/** Default RTT budget (ms) for burst probe when Relay RTT is unavailable. */
export const WEBRTC_BURST_PROBE_DEFAULT_BUDGET_MS = 250;
/** Relay RTT multiplier for zero-loss WebRTC P2P stream rehome budget. */
export const WEBRTC_BURST_PROBE_RELAY_MULTIPLIER = 1.15;
/** Percentile rank used to evaluate burst probe RTT latency. */
export const WEBRTC_BURST_PROBE_PERCENTILE = 0.95;
/** Consecutive clean heartbeat/pong samples required before promoting a WebRTC link onto direct streams. */
export const WEBRTC_RECOVERY_HEALTHY_SAMPLES = 2;
/** Interactive RTT degradation threshold floor, fallback Relay RTT, and Relay multiplier. */
export const WEBRTC_INTERACTIVE_RTT_MIN_THRESHOLD_MS = 250;
export const WEBRTC_INTERACTIVE_RTT_FALLBACK_RELAY_MS = 120;
export const WEBRTC_INTERACTIVE_RTT_RELAY_MULTIPLIER = 2;

/** Computes the WebRTC stream-promotion RTT budget from Relay RTT using locked burst-probe constants. */
export function computeWebRtcStreamRttBudgetMs(relayRttMs?: number | null): number {
  return relayRttMs && relayRttMs > 0
    ? Math.max(WEBRTC_BURST_PROBE_MIN_BUDGET_MS, relayRttMs * WEBRTC_BURST_PROBE_RELAY_MULTIPLIER)
    : WEBRTC_BURST_PROBE_DEFAULT_BUDGET_MS;
}

export interface WebRtcRecoverySampleInput {
  open: boolean;
  rttMs: number;
  relayRttMs?: number | null;
  udpLossRate: number;
  burstProbeTimedOut: boolean;
  consecutiveTimeouts: number;
  interactiveBufferedBytes: number;
  hostQueueBytes: number;
  hasSlowInFlightRpc: boolean;
}

/**
 * True when a single heartbeat/pong sample proves a WebRTC link is clean and within the effective
 * stream RTT budget to count toward post-warmup or post-degradation stream promotion.
 */
export function isCleanWebRtcRecoverySample(input: WebRtcRecoverySampleInput): boolean {
  if (!input.open) return false;
  if (input.burstProbeTimedOut) return false;
  if (input.consecutiveTimeouts > 0) return false;
  if (input.hasSlowInFlightRpc) return false;
  if (input.interactiveBufferedBytes > WEBRTC_INTERACTIVE_CONGESTED_BYTES) return false;
  if (input.hostQueueBytes > WEBRTC_INTERACTIVE_CONGESTED_BYTES) return false;
  if (!Number.isFinite(input.udpLossRate) || input.udpLossRate >= WEBRTC_LOSS_DEGRADE_THRESHOLD) return false;
  if (!Number.isFinite(input.rttMs) || input.rttMs <= 0) return false;
  return input.rttMs <= computeWebRtcStreamRttBudgetMs(input.relayRttMs);
}

export interface WebRtcLongRpcTimeoutInput {
  transportKind: "ws" | "webrtc";
  method: RpcMethod;
  dcOpen: boolean;
  burstProbeTimedOut: boolean;
  missedPongs: number;
  bufferedBytes: number;
  udpLossRate: number;
  startedAt: number;
  firedAt: number;
  lastBidirectionalRxAt: number;
  lastRealBidirectionalRxAt: number;
  lastPongAt: number;
  lastIceStatsAt: number;
  iceRttMs: number | null;
}

/**
 * True when a timeout on a `WEBRTC_LONG_SERVER_METHODS` RPC occurred over an actively healthy
 * WebRTC transport (open DataChannel, low loss, low send buffer, zero missed pongs, and fresh
 * pong / ICE RTT / real bidirectional response within `WEBRTC_BIDIRECTIONAL_STALE_MS`).
 * Prevents slow host backend read RPCs from triggering stall eviction and 30-minute P2P bans.
 */
export function shouldSkipWebRtcStallPenaltyForLongRpc(input: WebRtcLongRpcTimeoutInput): boolean {
  if (input.transportKind !== "webrtc") return false;
  if (!WEBRTC_LONG_SERVER_METHODS.has(input.method)) return false;
  if (!input.dcOpen || input.burstProbeTimedOut) return false;
  if (input.missedPongs > 0) return false;
  if (input.bufferedBytes > WEBRTC_CONGESTED_BYTES) return false;
  if (!Number.isFinite(input.udpLossRate) || input.udpLossRate > WEBRTC_LOSS_DEGRADE_THRESHOLD) return false;
  if (input.firedAt - input.lastBidirectionalRxAt > WEBRTC_BIDIRECTIONAL_STALE_MS) return false;
  const freshPong = input.lastPongAt > 0 && input.firedAt - input.lastPongAt <= WEBRTC_BIDIRECTIONAL_STALE_MS;
  const freshBidirectionalSinceStart =
    input.lastRealBidirectionalRxAt > 0 && input.lastRealBidirectionalRxAt >= input.startedAt;
  const freshHealthyIce =
    input.iceRttMs !== null &&
    Number.isFinite(input.iceRttMs) &&
    input.iceRttMs <= WEBRTC_BURST_PROBE_DEFAULT_BUDGET_MS &&
    input.lastIceStatsAt > 0 &&
    input.firedAt - input.lastIceStatsAt <= WEBRTC_BIDIRECTIONAL_STALE_MS;
  return freshPong || freshBidirectionalSinceStart || freshHealthyIce;
}

export interface DirectWsLongRpcTimeoutInput {
  transportKind: "ws" | "webrtc";
  linkKind: DirectLinkKind;
  method: RpcMethod;
  wsOpen: boolean;
  missedPongs: number;
  bufferedBytes: number;
  startedAt: number;
  firedAt: number;
  lastBidirectionalRxAt: number;
  lastRealBidirectionalRxAt: number;
  lastPongAt: number;
}

/**
 * True when a timeout on a heavy backend read/scan RPC (`WEBRTC_LONG_SERVER_METHODS`) occurred
 * over an actively healthy WS direct link (especially `127.0.0.1` loopback: open socket, low send
 * buffer, zero missed pongs, and fresh pong / bidirectional activity within `WS_BIDIRECTIONAL_STALE_MS`).
 * Prevents slow local host reads (`agent.runtime`, `agent.usage`, `agent.commands`, `session.events`)
 * from falsely evicting `127.0.0.1` loopback and dumping interactive local sends onto the remote Relay.
 */
export function shouldSkipWsStallPenaltyForLongRpc(input: DirectWsLongRpcTimeoutInput): boolean {
  if (input.transportKind !== "ws" || input.linkKind === "native-udp-p2p") return false;
  if (!WEBRTC_LONG_SERVER_METHODS.has(input.method)) return false;
  if (!input.wsOpen) return false;
  if (input.missedPongs > 0) return false;
  if (input.bufferedBytes > WS_LONG_RPC_HEALTHY_BUFFER_BYTES) return false;
  if (input.firedAt - input.lastBidirectionalRxAt > WS_BIDIRECTIONAL_STALE_MS) return false;
  const freshPong = input.lastPongAt > 0 && input.firedAt - input.lastPongAt <= WS_BIDIRECTIONAL_STALE_MS;
  const freshBidirectionalSinceStart =
    input.lastRealBidirectionalRxAt > 0 && input.lastRealBidirectionalRxAt >= input.startedAt;
  return freshPong || freshBidirectionalSinceStart;
}

export interface DirectLocalLongRpcDeferInput {
  transportKind: "ws" | "webrtc";
  linkKind: DirectLinkKind;
  method: RpcMethod;
  wsOpen: boolean;
  missedPongs: number;
  bufferedBytes: number;
  /**
   * True when the link has proven bidirectional liveness at least once via a real `pong` or
   * `rpc_result` reply (not merely a server-pushed `welcome` or one-way `stream_event`).
   * A wedged client->host link that has never replied must still evict on consecutive timeouts.
   */
  hasProvenBidirectional?: boolean;
}

/**
 * On an open, bidirectionally proven `127.0.0.1` loopback WS link with a low send buffer, slow
 * backend RPC timeouts (`browser.status`, `portal.*`, `session.*`, `agent.*`, `files.*`, `spaces.*`,
 * etc.) MUST NOT evict the loopback socket before the dedicated ping/pong watchdog hits
 * `MISSED_PONG_LIMIT`. Failing `127.0.0.1` over to a remote cloud Relay never speeds up local
 * `hostd`; only interactive input timeouts, unverified zombie sockets, congestion, or missed pongs evict.
 */
export function shouldDeferLocalLongRpcEvictionToPing(input: DirectLocalLongRpcDeferInput): boolean {
  if (input.transportKind !== "ws" || input.linkKind !== "local") return false;
  if (LOCAL_LOOPBACK_EVICTABLE_INPUT_METHODS.has(input.method)) return false;
  if (!input.wsOpen || input.hasProvenBidirectional === false) return false;
  if (input.missedPongs >= MISSED_PONG_LIMIT || input.bufferedBytes > WS_LONG_RPC_HEALTHY_BUFFER_BYTES) return false;
  return true;
}

export interface DirectRelayFailoverInput {
  linkKind: DirectLinkKind;
  linkOpen: boolean;
  method: RpcMethod;
  errCode: DirectError["code"];
  errUncertain?: boolean;
  safeToRetry: boolean;
}

/**
 * Decides whether a failed direct RPC should fail over to the remote Relay.
 * When a long backend read/scan RPC times out over a still-open `127.0.0.1` loopback link,
 * retrying the exact same slow read through a remote Relay only adds internet RTT and duplicates
 * load on the same local `hostd` process, amplifying read storms.
 */
export function shouldFailoverDirectErrorToRelay(input: DirectRelayFailoverInput): boolean {
  if (input.errCode !== "offline" && input.errCode !== "timeout") return false;
  if (!input.safeToRetry && input.errUncertain !== false) return false;
  if (
    input.linkKind === "local" &&
    input.linkOpen &&
    input.errCode === "timeout" &&
    (WEBRTC_LONG_SERVER_METHODS.has(input.method) || input.method === "agent.seen")
  ) {
    return false;
  }
  return true;
}

/**
 * Aggregates all racer errors from `DirectLink.open`'s `Promise.any` race so logs and callers
 * always see every transport failure reason (e.g. native tunnel + WebRTC) while preserving
 * `DirectError` type and the most specific error code.
 */
export function summarizeDirectOpenErrors(errors: readonly unknown[], labels?: readonly string[]): DirectError {
  const { code, message } = summarizeDirectOpenErrorPayload(errors, labels);
  return new DirectError(code, message);
}
/** Rx silence beyond this threshold is classified as OS sleep/wake gap rather than NAT stall. */
const WEBRTC_EVICT_SLEEP_GAP_MS = 30_000;
/** Upper bound (ms) to wait for final WebRTC stats logging during stall eviction. */
const WEBRTC_EVICT_STATS_TIMEOUT_MS = 300;
const WEBRTC_STATS_INIT_MS = 600;
const WEBRTC_STATS_POLL_MS = 1_500;
const PUT_OPEN_TIMEOUT_MS = 8_000;
const PUT_IDLE_TIMEOUT_MS = 20_000;
/** Max wait (ms) for a WebRTC `hp-get` DataChannel to open and receive its initial `meta` header. */
export const WEBRTC_GET_FILE_OPEN_TIMEOUT_MS = 6_000;
/** Max silence (ms) between consecutive `hp-get` chunks before aborting the channel cleanly. */
export const WEBRTC_GET_FILE_IDLE_TIMEOUT_MS = 15_000;
/** Maximum bounded extra staggered pong re-probe rounds allowed while zero-loss downstream frames actively arrive. */
export const WEBRTC_ACTIVE_RX_PONG_EXTRA_PROBES = 1;
/** Single-entry UTF-16 byte cap (32 MiB = 16M chars) for one reassembled WebRTC `__chunk` RPC response. */
export const RPC_MAX_PARTIAL_BYTES = 32 * 1024 * 1024;
/** Maximum concurrent incomplete WebRTC `__chunk` assemblies kept in memory. */
export const MAX_WEBRTC_PARTIALS = 64;
/**
 * Maximum aggregate UTF-16 bytes (48 MiB) held across all concurrent incomplete WebRTC `__chunk`
 * assemblies so a single 12-16 MiB HTML RPC or 4x2 MiB concurrent file chunks reassemble without mutual eviction.
 */
export const MAX_WEBRTC_PARTIALS_BYTES = 48 * 1024 * 1024;
/** Maximum chunk parts permitted in a single WebRTC `__chunk` RPC assembly. */
const MAX_WEBRTC_CHUNK_PARTS = 2048;
/** Maximum recently-dropped chunk IDs tracked so trailing fragments cannot recreate zombie entries. */
const MAX_DROPPED_PARTIAL_IDS = 64;
const WEBRTC_PARTIAL_TTL_MS = 30_000;
const DC_HIGH_WATER = 512 * 1024;
const DC_LOW_WATER = 256 * 1024;

/** Linear prefix scan extracting the RPC `id` from chunk 0 of a serialized `rpc_result` frame. */
const RPC_RESULT_CHUNK_ID_RE =
  /"type"\s*:\s*"rpc_result"[\s\S]{0,64}?"id"\s*:\s*"([^"]{1,64})"|"id"\s*:\s*"([^"]{1,64})"[\s\S]{0,64}?"type"\s*:\s*"rpc_result"/;
const RPC_RESULT_CHUNK_PREFIX_SCAN_CHARS = 256;

function extractRpcResultIdFromChunkPart(part: string): string | undefined {
  const head = part.length > RPC_RESULT_CHUNK_PREFIX_SCAN_CHARS ? part.slice(0, RPC_RESULT_CHUNK_PREFIX_SCAN_CHARS) : part;
  const m = RPC_RESULT_CHUNK_ID_RE.exec(head);
  return m?.[1] || m?.[2] || undefined;
}

export { splitWebRtcRpcPayload, mergeWebRtcCandidates };

function isPageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function isHttpsOrigin(): boolean {
  return typeof window !== "undefined" && window.location?.protocol === "https:";
}

/** True when an address refers strictly to this machine's loopback interface (never remote P2P). */
export function isLoopbackAddr(addr: string): boolean {
  const trimmed = addr.trim().toLowerCase();
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return bare === "127.0.0.1" || bare === "localhost" || bare === "::1";
}

function decodeBase64(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function rawToBytesSync(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

async function rawToBytes(data: unknown): Promise<Uint8Array | null> {
  const sync = rawToBytesSync(data);
  if (sync) return sync;
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  return null;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export interface LocalDirectAuth {
  nonce: string;
  proof: string;
  key: Uint8Array;
}

/**
 * Derives the loopback handshake (see `DIRECT_LOCAL_*` in the protocol): a fresh nonce, the HMAC
 * proof sent instead of the token, and the link key. `null` when WebCrypto is unavailable.
 */
export async function deriveLocalDirectAuth(tokenHex: string, nonceHex?: string): Promise<LocalDirectAuth | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || !/^[0-9a-f]{64}$/i.test(tokenHex)) return null;
  const nonce =
    nonceHex ?? bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const hmacKey = await subtle.importKey("raw", hexToBytes(tokenHex.toLowerCase()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const enc = new TextEncoder();
  const [proof, key] = await Promise.all([
    subtle.sign("HMAC", hmacKey, enc.encode(`${DIRECT_LOCAL_AUTH_LABEL}${nonce}`)),
    subtle.sign("HMAC", hmacKey, enc.encode(`${DIRECT_LOCAL_KEY_LABEL}${nonce}`)),
  ]);
  return { nonce, proof: bytesToHex(new Uint8Array(proof)), key: new Uint8Array(key) };
}

/** Query string of a loopback bootstrap dial (never contains the token itself). */
export function localDirectQuery(deviceId: string, auth: LocalDirectAuth): string {
  return `local=1&device=${encodeURIComponent(deviceId)}&nonce=${auth.nonce}&proof=${auth.proof}`;
}

type WsDialWinner = { kind: "ws"; ws: WebSocket; cipher: DirectCipher; addr: string; port: number; remotePort?: number; displayAddr: string; endpointKind?: string; meshProvider?: DirectMeshProvider };
type WebRtcDialWinner = {
  kind: "webrtc";
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  fastDc: RTCDataChannel | null;
  bulkDc: RTCDataChannel | null;
  fastDcConfirmed: boolean;
  bulkDcConfirmed: boolean;
  portalDc: RTCDataChannel;
  peerId: string;
};
type DialWinner = WsDialWinner | WebRtcDialWinner;

function dialCandidate(
  addr: string,
  port: number,
  ticket: string,
  key: Uint8Array,
  timeoutMs: number,
  displayAddr = addr,
  authQuery?: string,
  expectedDevice?: string,
): Promise<WsDialWinner> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws: WebSocket;
    const cipher = new DirectCipher(jsChaCha20Poly1305, key, DIRECT_FROM_PHONE);
    const host = formatDirectWsHost(addr);
    const url = `ws://${host}:${port}${DIRECT_PATH}?${authQuery ?? `ticket=${encodeURIComponent(ticket)}`}`;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new DirectError("offline", `${displayAddr} dial timed out`));
    }, timeoutMs);

    try {
      ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      clearTimeout(timer);
      reject(new DirectError("offline", String(err)));
      return;
    }

    const fail = (msg: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new DirectError("offline", msg));
    };

    ws.onmessage = async (ev) => {
      if (settled) return;
      try {
        const bytes = await rawToBytes(ev.data);
        if (settled) return;
        const text = bytes ? cipher.open(bytes) : null;
        if (text === null) {
          fail("bad encrypted welcome frame");
          return;
        }
        const frame = JSON.parse(text) as { type?: string; device?: unknown } | null;
        if (!frame || typeof frame !== "object" || frame.type !== "welcome") {
          fail("unexpected first frame");
          return;
        }
        if (expectedDevice && frame.device !== undefined && frame.device !== expectedDevice) {
          fail(`unexpected direct peer device (${String(frame.device)})`);
          return;
        }
        settled = true;
        clearTimeout(timer);
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        resolve({ kind: "ws", ws, cipher, addr, port, displayAddr });
      } catch (err) {
        fail(`welcome decode failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    ws.onerror = () => fail(`connect error on ${displayAddr}`);
    ws.onclose = (ev) => fail(`closed during handshake (${ev.code})`);
  });
}

async function dialWebRtcOnce(
  to: string,
  signalWebRtc: WebRtcSignaler,
  stunUrls: readonly string[],
  stunPool: "cn" | "global",
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ winner: WebRtcDialWinner; seenSrflx: boolean }> {
  const pc = new RTCPeerConnection({
    iceServers: stunUrls.map((urls) => ({ urls })),
  });
  const dc = pc.createDataChannel(WEBRTC_RPC_CHANNEL, { ordered: true });
  dc.binaryType = "arraybuffer";
  let fastDc: RTCDataChannel | null = null;
  let bulkDc: RTCDataChannel | null = null;
  try {
    fastDc = pc.createDataChannel(WEBRTC_FAST_CHANNEL, { ordered: true });
    fastDc.binaryType = "arraybuffer";
    bulkDc = pc.createDataChannel(WEBRTC_BULK_CHANNEL, { ordered: true });
    bulkDc.binaryType = "arraybuffer";
  } catch {
    // Gracefully fall back to single hp-rpc channel in restricted RTCPeerConnection shims.
    fastDc = null;
    bulkDc = null;
  }
  // Unordered, zero-retransmit media lane avoids SCTP stalling fresh motion JPEGs behind
  // packet loss; keyframes & still PNGs ride reliable channels (hp-bulk / hp-rpc).
  const portalDc = pc.createDataChannel(WEBRTC_PORTAL_CHANNEL, { ordered: false, maxRetransmits: 0 });
  portalDc.binaryType = "arraybuffer";

  const gathered: string[] = [];
  let stage = "gather";
  let answerHasSrflx = false;
  let peerId = "";
  let seenSrflx = false;
  let fastDcConfirmed = false;
  let bulkDcConfirmed = false;
  let settled = false;
  let overallTimer: ReturnType<typeof setTimeout> | null = null;

  if (fastDc) {
    fastDc.onmessage = () => {
      fastDcConfirmed = true;
    };
  }
  if (bulkDc) {
    bulkDc.onmessage = () => {
      bulkDcConfirmed = true;
    };
  }

  const cleanupFailed = () => {
    if (overallTimer) {
      clearTimeout(overallTimer);
      overallTimer = null;
    }
    dc.onopen = dc.onmessage = dc.onclose = dc.onerror = null;
    if (fastDc) fastDc.onopen = fastDc.onmessage = fastDc.onclose = fastDc.onerror = null;
    if (bulkDc) bulkDc.onopen = bulkDc.onmessage = bulkDc.onclose = bulkDc.onerror = null;
    portalDc.onopen = portalDc.onmessage = portalDc.onclose = portalDc.onerror = null;
    pc.onicecandidate = pc.onicegatheringstatechange = pc.onconnectionstatechange = null;
    try {
      dc.close();
    } catch {
      // ignore
    }
    try {
      fastDc?.close();
    } catch {
      // ignore
    }
    try {
      bulkDc?.close();
    } catch {
      // ignore
    }
    try {
      portalDc.close();
    } catch {
      // ignore
    }
    try {
      pc.close();
    } catch {
      // ignore
    }
  };

  return await new Promise<{ winner: WebRtcDialWinner; seenSrflx: boolean }>((resolve, reject) => {
    const fail = (err: DirectError) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      cleanupFailed();
      reject(Object.assign(err, { seenSrflx, retryPool: stage === "gather" || stage === "ice" }));
    };

    const cancel = () => fail(new DirectError("offline", "cancelled"));
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const armDeadline = (ms: number) => {
      if (overallTimer) clearTimeout(overallTimer);
      overallTimer = setTimeout(() => {
        fail(new DirectError("offline", `WebRTC P2P 握手超时 (stage=${stage} pool=${stunPool} localSrflx=${seenSrflx} remoteSrflx=${answerHasSrflx} ice=${pc.iceConnectionState} pc=${pc.connectionState} dc=${dc.readyState})`));
      }, ms);
    };
    armDeadline(timeoutMs);

    dc.onopen = () => { stage = "welcome"; };
    dc.onmessage = (ev) => {
      if (settled) return;
      const raw = typeof ev.data === "string" ? ev.data : "";
      if (!raw) return;
      try {
        const frame = JSON.parse(raw) as {
          type?: string;
          device?: string;
          channels?: unknown;
          dualChannel?: unknown;
        };
        if (frame.type === "welcome") {
          if (frame.device !== undefined && frame.device !== to) {
            fail(new DirectError("forbidden", "WebRTC 对端设备不匹配"));
            return;
          }
          // Do not blindly confirm hp-fast/hp-bulk from welcome metadata alone:
          // let attachAuxChannel's real ping->pong probe prove bidirectional delivery
          // while hp-rpc safely carries traffic in the interim.
          settled = true;
          signal?.removeEventListener("abort", cancel);
          if (overallTimer) {
            clearTimeout(overallTimer);
            overallTimer = null;
          }
          dc.onopen = dc.onmessage = dc.onclose = dc.onerror = null;
          if (fastDc) fastDc.onmessage = null;
          if (bulkDc) bulkDc.onmessage = null;
          pc.onicecandidate = pc.onicegatheringstatechange = pc.onconnectionstatechange = null;
          resolve({
            winner: {
              kind: "webrtc",
              pc,
              dc,
              fastDc,
              bulkDc,
              fastDcConfirmed,
              bulkDcConfirmed,
              portalDc,
              peerId,
            },
            seenSrflx,
          });
        }
      } catch {
        // ignore non-welcome
      }
    };

    dc.onerror = () => fail(new DirectError("offline", "WebRTC DataChannel 连接失败"));
    dc.onclose = () => fail(new DirectError("offline", "WebRTC DataChannel 已关闭"));
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        fail(new DirectError("offline", `WebRTC state ${pc.connectionState}`));
      }
    };

    void (async () => {
      let srflxTimer: ReturnType<typeof setTimeout> | null = null;
      let gatherTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        let resolveGather: (() => void) | null = null;
        const gatherDone = new Promise<void>((r) => {
          resolveGather = r;
        });

        pc.onicecandidate = (ev) => {
          if (!ev.candidate) {
            resolveGather?.();
            return;
          }
          if (ev.candidate.candidate) {
            gathered.push(ev.candidate.candidate);
            if (!seenSrflx && /\styp\s+srflx\b/.test(ev.candidate.candidate)) {
              seenSrflx = true;
              srflxTimer = setTimeout(() => resolveGather?.(), WEBRTC_SRFLX_GRACE_MS);
            }
          }
        };
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") resolveGather?.();
        };

        const offer = await pc.createOffer();
        if (settled) return;
        gatherTimer = setTimeout(() => resolveGather?.(), WEBRTC_GATHER_BUDGET_MS);
        let setLocalDone = false;
        const setLocalPromise = pc.setLocalDescription(offer);
        const setLocalSettled = setLocalPromise.then(() => {
          setLocalDone = true;
          if (pc.iceGatheringState === "complete") resolveGather?.();
        });
        await Promise.race([
          setLocalSettled.then(() => (pc.iceGatheringState === "complete" ? undefined : gatherDone)),
          gatherDone,
        ]);
        if (!setLocalDone) void setLocalPromise.catch(() => {});
        if (srflxTimer) clearTimeout(srflxTimer);
        if (gatherTimer) clearTimeout(gatherTimer);
        if (settled) return;

        const baseSdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
        const sdp = mergeWebRtcCandidates(baseSdp, gathered);
        seenSrflx = /\styp\s+srflx\b/.test(sdp);
        stage = "signaling";
        armDeadline(WEBRTC_SIGNAL_TIMEOUT_MS);
        const answer = await signalWebRtc({ type: "offer", sdp, stunPool });
        if (settled) return;
        peerId = answer.peerId;
        answerHasSrflx = /\styp\s+srflx\b/.test(answer.sdp);
        stage = "ice";
        armDeadline(timeoutMs);
        await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      } catch (err) {
        if (srflxTimer) clearTimeout(srflxTimer);
        if (gatherTimer) clearTimeout(gatherTimer);
        const code =
          err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "string"
            ? ((err as { code: RpcError["code"] }).code)
            : "offline";
        const msg = err instanceof Error ? err.message : String(err);
        fail(new DirectError(code, msg));
      }
    })();
  });
}

async function dialWebRtc(
  to: string,
  signalWebRtc: WebRtcSignaler,
  timeoutMs = DIAL_WEBRTC_MS,
  signal?: AbortSignal,
  relayStunUrls?: readonly string[],
): Promise<WebRtcDialWinner> {
  if (typeof RTCPeerConnection === "undefined") {
    throw new DirectError("unsupported", "当前环境不支持 WebRTC P2P");
  }
  // Never mix CN and overseas STUN on one UDP socket: inject relayStunUrls on primary pool only, never on cross-pool fallback.
  const primaryPool: "cn" | "global" = resolveDefaultWebRtcStunPool();
  const primaryStun = selectWebRtcStunUrls({ ...(primaryPool === "cn" ? { pool: "cn" } : {}), ...(relayStunUrls?.length ? { relayStunUrls } : {}) });
  try {
    const res = await dialWebRtcOnce(to, signalWebRtc, primaryStun, primaryPool, timeoutMs, signal);
    return res.winner;
  } catch (err) {
    const retryPool = (err as { retryPool?: boolean } | null)?.retryPool === true;
    const code = err instanceof DirectError ? err.code : "offline";
    if (signal?.aborted || !retryPool || code !== "offline") {
      throw err;
    }
    const fallbackPool: "cn" | "global" = primaryPool === "cn" ? "global" : "cn";
    const fallbackStun = selectWebRtcStunUrls({ pool: fallbackPool });
    if (fallbackStun.length === primaryStun.length && fallbackStun.every((u, i) => u === primaryStun[i])) {
      throw err;
    }
    logger.info("link.webrtc", `ICE failed (${primaryPool}): ${(err as Error).message}; retrying on a separate ${fallbackPool} connection`);
    const res = await dialWebRtcOnce(to, signalWebRtc, fallbackStun, fallbackPool, timeoutMs, signal);
    return res.winner;
  }
}

function closeDialWinner(w: DialWinner): void {
  if (w.kind === "ws") {
    w.ws.onopen = w.ws.onmessage = w.ws.onclose = w.ws.onerror = null;
    try {
      w.ws.close();
    } catch {
      // ignore
    }
  } else {
    w.dc.onopen = w.dc.onmessage = w.dc.onclose = w.dc.onerror = null;
    if (w.fastDc) w.fastDc.onopen = w.fastDc.onmessage = w.fastDc.onclose = w.fastDc.onerror = null;
    if (w.bulkDc) w.bulkDc.onopen = w.bulkDc.onmessage = w.bulkDc.onclose = w.bulkDc.onerror = null;
    w.portalDc.onopen = w.portalDc.onmessage = w.portalDc.onclose = w.portalDc.onerror = null;
    w.pc.onicecandidate = w.pc.onicegatheringstatechange = w.pc.onconnectionstatechange = null;
    try {
      w.dc.close();
    } catch {
      // ignore
    }
    try {
      w.fastDc?.close();
    } catch {
      // ignore
    }
    try {
      w.bulkDc?.close();
    } catch {
      // ignore
    }
    try {
      w.portalDc.close();
    } catch {
      // ignore
    }
    try {
      w.pc.close();
    } catch {
      // ignore
    }
  }
}

export class DirectLink {
  private static nextLinkId = 0;
  readonly linkId: number = ++DirectLink.nextLinkId;
  readonly to: string;
  readonly transportKind: "ws" | "webrtc";
  readonly linkKind: DirectLinkKind;
  readonly meshProvider?: DirectMeshProvider;
  readonly addr: string;
  readonly displayAddr: string;
  readonly port: number;
  private ws: WebSocket | null = null;
  private cipher: DirectCipher | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private fastDc: RTCDataChannel | null = null;
  private bulkDc: RTCDataChannel | null = null;
  private fastDcConfirmed = false;
  private bulkDcConfirmed = false;
  private portalDc: RTCDataChannel | null = null;
  private partials = new Map<string, PartialRpcChunk>();
  private partialsBytes = 0;
  private droppedPartialIds = new Map<string, number>();
  private lastDroppedChunkError: DroppedWebRtcChunkInfo | null = null;
  private binPartials = new Map<number, PartialBinaryFrame>();
  private handlers: DirectHandlers;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private chunkSeq = 0;
  private pingTimer: ReturnType<typeof setInterval>;
  private initPingTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setTimeout> | null = null;
  private qualityTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private pongGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRxAt = Date.now();
  /** Last time a bidirectional response (`pong` or `rpc_result`) proved client -> host -> client works. */
  private lastBidirectionalRxAt = Date.now();
  /** Timestamp of the most recent real `pong` or `rpc_result` received after open (0 until confirmed). */
  private lastRealBidirectionalRxAt = 0;
  private lastPongAt = 0;
  private lastIceStatsAt = 0;
  private lastKnownRelayRttMs: number | null = null;
  private lastPingSentAt = 0;
  private readonly openedAt = Date.now();
  private rttMs: number | null = null;
  private rollingAppRttMs: number | null = null;
  private iceRttMs: number | null = null;
  private selectedLocalCandType: string | null = null;
  private selectedRemoteCandType: string | null = null;
  private selectedLocalIp: string | null = null;
  private selectedRemoteIp: string | null = null;
  private proxyHairpinReason: WebRtcProxyHairpinReason | null = null;
  private udpLossRate = 0;
  private lastHighLossAt = 0;
  private prevStatsReqSent: number | null = null;
  private prevStatsResRecv: number | null = null;
  private prevStatsPktsSent: number | null = null;
  private prevStatsPktsLost: number | null = null;
  private hostQueueBytes = 0;
  private degradedNotified = false;
  private streamProbePassed = true;
  private burstProbeTimedOut = false;
  private burstProbeInFlight = false;
  private initialBurstProbeCompleted = false;
  private lastBurstProbeP95Ms: number | null = null;
  private healthyRecoverySamples = 0;
  private healthyPortalRecoverySamples = 0;
  private portalWebRtcEligibleNotified = false;
  private missedPongs = 0;
  private activeRxPongReprobes = 0;
  private consecutiveTimeouts = 0;
  private readTimeoutPendingProbe = false;
  private slowRpcCount = 0;
  private lastSlowRpcAt = 0;
  private provenHealthyTraffic = false;
  private evictedForStall = false;
  private evictedReason: string | null = null;
  private evictedAfterSleepGap = false;
  private closing = false;
  private pongWaiters: Array<(rttMs: number | null) => void> = [];
  private rxChain: Promise<void> = Promise.resolve();
  private rxInFlight = 0;
  private activeFileTransfers = 0;
  private consecutiveFarSlowerHairpinSamples = 0;
  private closed = false;

  private constructor(
    to: string,
    winner: DialWinner,
    handlers: DirectHandlers,
  ) {
    this.to = to;
    this.transportKind = winner.kind;
    this.handlers = handlers;

    if (winner.kind === "ws") {
      this.addr = winner.addr; this.displayAddr = winner.displayAddr; this.meshProvider = winner.meshProvider;
      this.linkKind = classifyDirectLinkKind(winner.displayAddr, "ws", winner.endpointKind);
      this.port = winner.port;
      this.ws = winner.ws;
      this.cipher = winner.cipher;

      winner.ws.onmessage = (ev) => {
        this.enqueueWsMessage(ev.data);
      };
      winner.ws.onclose = (ev) => {
        logger.info("link.direct", `ws closed on ${this.displayAddr} (code=${ev?.code ?? "?"})`);
        this.close();
      };
      winner.ws.onerror = () => {
        logger.warn("link.direct", `ws error on ${this.displayAddr}`);
        this.close();
      };
    } else {
      this.addr = winner.peerId ? `webrtc:${winner.peerId}` : "webrtc";
      this.displayAddr = "WebRTC P2P";
      this.linkKind = "webrtc-p2p";
      this.port = 0;
      this.pc = winner.pc;
      this.dc = winner.dc;
      this.fastDc = winner.fastDc;
      this.bulkDc = winner.bulkDc;
      this.fastDcConfirmed = winner.fastDcConfirmed;
      this.bulkDcConfirmed = winner.bulkDcConfirmed;
      this.portalDc = winner.portalDc;
      // Require burst health probe before rehoming active streams onto WebRTC.
      this.streamProbePassed = false;

      winner.dc.onmessage = (ev) => {
        this.handleWebRtcMessage(ev.data);
      };
      winner.dc.onclose = () => {
        logger.info("link.direct", `webrtc channel closed on ${this.displayAddr}`);
        this.close();
      };
      winner.dc.onerror = () => {
        logger.warn("link.direct", `webrtc channel error on ${this.displayAddr}`);
        this.close();
      };

      const attachAuxChannel = (ch: RTCDataChannel | null, kind: "fast" | "bulk") => {
        if (!ch) return;
        const probeChannel = () => {
          if (this.closed || ch.readyState !== "open") return;
          if (kind === "fast" ? this.fastDcConfirmed : this.bulkDcConfirmed) return;
          try {
            const ping = JSON.stringify({ type: "ping", t: Date.now(), ch: ch.label });
            ch.send(ping);
            transportTraffic.add(this.linkKind, "tx", ping);
          } catch {
            // ignore
          }
        };
        ch.onopen = () => {
          probeChannel();
        };
        ch.onmessage = (ev) => {
          if (kind === "fast") this.fastDcConfirmed = true;
          else this.bulkDcConfirmed = true;
          this.handleWebRtcMessage(ev.data);
        };
        ch.onclose = () => {
          if (kind === "fast") this.fastDcConfirmed = false;
          else this.bulkDcConfirmed = false;
        };
        ch.onerror = () => {
          if (kind === "fast") this.fastDcConfirmed = false;
          else this.bulkDcConfirmed = false;
        };
        if (ch.readyState === "open") probeChannel();
      };
      attachAuxChannel(winner.fastDc, "fast");
      attachAuxChannel(winner.bulkDc, "bulk");

      winner.portalDc.onmessage = (ev) => {
        this.handleWebRtcMessage(ev.data);
      };
      winner.portalDc.onclose = () => {
        logger.info("link.direct", `webrtc portal channel closed on ${this.displayAddr}`);
      };
      winner.portalDc.onerror = () => {
        logger.warn("link.direct", `webrtc portal channel error on ${this.displayAddr}`);
      };
      winner.pc.onconnectionstatechange = () => {
        const st = winner.pc.connectionState;
        if (st === "failed" || st === "closed") {
          logger.info("link.direct", `webrtc connection ${st}`);
          this.close();
        } else if (st === "disconnected") {
          this.probeStallNow("conn-disconnected");
        }
      };
      winner.pc.oniceconnectionstatechange = () => {
        const st = winner.pc.iceConnectionState;
        if (st === "failed" || st === "closed") {
          logger.info("link.direct", `webrtc ice connection ${st}`);
          this.close();
        } else if (st === "disconnected") {
          this.probeStallNow("ice-disconnected");
        }
      };
    }

    const { pingIntervalMs } = resolveDirectKeepaliveConfig(this.linkKind, this.transportKind);
    this.pingTimer = setInterval(() => this.sendPing(), pingIntervalMs);
    this.initPingTimer = setTimeout(() => {
      this.initPingTimer = null;
      this.sendPing();
    }, 60);
    if (this.transportKind === "webrtc") {
      this.statsTimer = setTimeout(() => {
        this.statsTimer = null;
        void this.sampleWebRtcStats("open");
      }, WEBRTC_STATS_INIT_MS);
      this.qualityTimer = setInterval(() => {
        if (this.closed || isPageHidden()) return;
        void this.sampleWebRtcStats();
      }, WEBRTC_STATS_POLL_MS);
    }
  }

  getRttMs(): number | null {
    return this.rttMs;
  }

  /** Latest measured ICE/UDP packet loss rate in `[0, 1]`. */
  getUdpLossRate(): number {
    return this.udpLossRate;
  }

  /** Most recent burst-probe p95 RTT sample (ms), or `null` when zero probe pings succeeded. */
  getLastBurstProbeP95Ms(): number | null {
    return this.lastBurstProbeP95Ms;
  }

  get connectedDurationMs(): number {
    return Date.now() - this.openedAt;
  }

  get wasEvictedForStall(): boolean {
    return this.evictedForStall;
  }

  get wasSleepGap(): boolean {
    return this.evictedAfterSleepGap;
  }

  /** True once this link has completed real zero-loss bidirectional traffic (`pong` or `rpc_result`). */
  get hasProvenHealthyTraffic(): boolean {
    return this.provenHealthyTraffic;
  }

  /** Reason supplied to `evictForStall(reason)` when evicted, or `null` otherwise. */
  get lastEvictReason(): string | null {
    return this.evictedReason;
  }

  /** Most recent dropped/evicted WebRTC `__chunk` diagnostic record, if any. */
  getLastDroppedChunkError(): DroppedWebRtcChunkInfo | null {
    return this.lastDroppedChunkError;
  }

  getBufferedAmount(): number {
    if (this.closed) return 0;
    if (this.transportKind === "webrtc") {
      const mainBuf = this.dc?.readyState === "open" ? this.dc.bufferedAmount ?? 0 : 0;
      const fastBuf = this.fastDcConfirmed && this.fastDc?.readyState === "open" ? this.fastDc.bufferedAmount ?? 0 : 0;
      const bulkBuf = this.bulkDcConfirmed && this.bulkDc?.readyState === "open" ? this.bulkDc.bufferedAmount ?? 0 : 0;
      return Math.max(mainBuf, fastBuf, bulkBuf);
    }
    return this.ws?.readyState === WebSocket.OPEN ? this.ws.bufferedAmount ?? 0 : 0;
  }

  getInteractiveBufferedAmount(): number {
    if (this.closed) return 0;
    if (this.transportKind === "webrtc") {
      if (this.fastDcConfirmed && this.fastDc?.readyState === "open") {
        return this.fastDc.bufferedAmount ?? 0;
      }
      return this.dc?.readyState === "open" ? this.dc.bufferedAmount ?? 0 : 0;
    }
    return this.getBufferedAmount();
  }

  /** True when the direct link has passed its burst health probe and is eligible to host active streams. */
  isStreamProbePassed(): boolean {
    return this.transportKind !== "webrtc" || this.streamProbePassed;
  }

  /** Evaluates proxy-hairpin routing status from selected ICE candidate pair + RTT telemetry. */
  getProxyHairpinVerdict(relayRttMs?: number | null): WebRtcProxyHairpinVerdict {
    if (this.transportKind !== "webrtc") return { isHairpin: false, effectiveRttMs: this.rttMs };
    const resolvedRelayRtt =
      relayRttMs !== undefined ? relayRttMs : (this.handlers.getRelayRttMs?.() ?? this.lastKnownRelayRttMs);
    const verdict = detectWebRtcProxyHairpin({
      localCandidateType: this.selectedLocalCandType,
      remoteCandidateType: this.selectedRemoteCandType,
      localIp: this.selectedLocalIp,
      remoteIp: this.selectedRemoteIp,
      iceRttMs: this.iceRttMs,
      appRttMs: this.rttMs,
      relayRttMs: resolvedRelayRtt,
    });
    if (verdict.isHairpin) {
      if (
        verdict.reason === "far_slower_than_relay" &&
        (this.activeFileTransfers > 0 || (this.iceRttMs !== null && this.iceRttMs > 0 && this.iceRttMs < 100))
      ) {
        return { isHairpin: false, effectiveRttMs: verdict.effectiveRttMs };
      }
      return verdict;
    }
    if (this.proxyHairpinReason !== null) {
      return { isHairpin: true, reason: this.proxyHairpinReason, effectiveRttMs: verdict.effectiveRttMs };
    }
    return verdict;
  }

  /** True when this WebRTC link is flagged as an overseas proxy hairpin or far slower than Relay. */
  isProxyHairpin(relayRttMs?: number | null): boolean {
    return this.getProxyHairpinVerdict(relayRttMs).isHairpin;
  }

  /**
   * True when this direct link is eligible to host the specified `stream` kind.
   * Portal media streams (`stream === "portal"`) prefer healthy domestic WebRTC P2P (`hp-portal`)
   * while blocking proxy hairpins, `>=2%` loss, and slow-vs-Relay routes.
   */
  canHostStream(stream?: StreamKind, relayRttMs?: number | null): boolean {
    const resolvedRelayRtt =
      relayRttMs !== undefined ? relayRttMs : (this.handlers.getRelayRttMs?.() ?? this.lastKnownRelayRttMs);
    const effectiveRtt = this.rttMs ?? this.iceRttMs;
    return canStreamUseDirectTransport({
      stream: stream ?? "terminal",
      open: this.open,
      transportKind: this.transportKind,
      streamProbePassed: this.streamProbePassed,
      degradedForInteractive: this.isDegradedForInteractive(resolvedRelayRtt),
      burstProbeTimedOut: this.burstProbeTimedOut,
      udpLossRate: this.udpLossRate,
      rttMs: effectiveRtt,
      relayRttMs: resolvedRelayRtt,
      consecutiveTimeouts: this.consecutiveTimeouts,
      bufferedAmount: this.getBufferedAmount(),
      hairpin: this.getProxyHairpinVerdict(resolvedRelayRtt),
    });
  }

  /** True when any monitored in-flight RPC has already exceeded `WEBRTC_SLOW_RPC_MS`. */
  private hasSlowInFlightRpc(now = Date.now()): boolean {
    for (const p of this.pending.values()) {
      if (!WEBRTC_LONG_SERVER_METHODS.has(p.method) && now - p.startedAt >= WEBRTC_SLOW_RPC_MS) {
        return true;
      }
    }
    return false;
  }

  private recordAppRttSample(sampleMs: number): void {
    const clamped = Math.max(1, Math.min(9999, Math.round(sampleMs)));
    this.rollingAppRttMs =
      this.rollingAppRttMs === null ? clamped : Math.round(this.rollingAppRttMs * 0.65 + clamped * 0.35);
  }

  private notifyDegradedOnce(reason: string): void {
    this.healthyRecoverySamples = 0;
    this.healthyPortalRecoverySamples = 0;
    this.portalWebRtcEligibleNotified = false;
    if (this.degradedNotified || this.closed) return;
    this.degradedNotified = true;
    logger.warn(
      "link.webrtc",
      `[quality-gate] ${this.to} degraded (${reason}; udpLoss=${(this.udpLossRate * 100).toFixed(1)}%, iceRtt=${formatOptionalMs(this.iceRttMs)}, appRtt=${formatOptionalMs(this.rollingAppRttMs ?? this.rttMs)}, slowRpcs=${this.slowRpcCount})`,
    );
    this.handlers.onDegraded?.(this, reason);
  }

  /**
   * Continuous heartbeat-driven recovery check: promotes a healthy WebRTC link back to stream-eligible
   * once DTLS/SCTP warmup settles (or after transient degradation decays) across
   * `WEBRTC_RECOVERY_HEALTHY_SAMPLES` consecutive clean pongs, without adding any extra background timer.
   */
  private evaluateWebRtcRecovery(measuredRttMs: number, now: number): void {
    if (this.transportKind !== "webrtc" || this.closed || !this.open) return;
    if (this.burstProbeInFlight || !this.initialBurstProbeCompleted || this.burstProbeTimedOut) return;
    const relayRttMs = this.handlers.getRelayRttMs?.() ?? this.lastKnownRelayRttMs;
    const hairpin = this.getProxyHairpinVerdict(relayRttMs);
    if (hairpin.isHairpin) {
      this.healthyRecoverySamples = 0;
      this.healthyPortalRecoverySamples = 0;
      return;
    }
    const decayCleared =
      (this.slowRpcCount === 0 || now - this.lastSlowRpcAt >= WEBRTC_SLOW_DECAY_MS) &&
      (this.lastHighLossAt === 0 || now - this.lastHighLossAt >= WEBRTC_SLOW_DECAY_MS);

    if (!this.streamProbePassed || this.degradedNotified) {
      const cleanFullSample =
        decayCleared &&
        isCleanWebRtcRecoverySample({
          open: this.open,
          rttMs: measuredRttMs,
          relayRttMs,
          udpLossRate: this.udpLossRate,
          burstProbeTimedOut: this.burstProbeTimedOut,
          consecutiveTimeouts: this.consecutiveTimeouts,
          interactiveBufferedBytes: this.getInteractiveBufferedAmount(),
          hostQueueBytes: this.hostQueueBytes,
          hasSlowInFlightRpc: this.hasSlowInFlightRpc(now),
        });
      if (cleanFullSample) {
        this.healthyRecoverySamples += 1;
        if (this.healthyRecoverySamples >= WEBRTC_RECOVERY_HEALTHY_SAMPLES) {
          const reason = this.degradedNotified ? "quality-recovered" : "post-warmup-recovered";
          this.streamProbePassed = true;
          this.degradedNotified = false;
          this.slowRpcCount = 0;
          this.lastSlowRpcAt = 0;
          this.rollingAppRttMs = measuredRttMs;
          this.healthyRecoverySamples = 0;
          this.healthyPortalRecoverySamples = 0;
          this.portalWebRtcEligibleNotified = true;
          logger.info(
            "link.webrtc",
            `[recovery] ${this.to} promoted to direct streams (${reason}; rtt=${measuredRttMs}ms, budget=${Math.round(computeWebRtcStreamRttBudgetMs(relayRttMs))}ms, udpLoss=${(this.udpLossRate * 100).toFixed(1)}%)`,
          );
          this.handlers.onStreamEligible?.(this, reason);
          return;
        }
      } else {
        this.healthyRecoverySamples = 0;
      }
    }

    if (!this.portalWebRtcEligibleNotified) {
      const cleanPortalSample =
        decayCleared &&
        canPortalUseWebRtc({
          open: this.open,
          burstProbeTimedOut: this.burstProbeTimedOut,
          udpLossRate: this.udpLossRate,
          rttMs: measuredRttMs,
          relayRttMs,
          consecutiveTimeouts: this.consecutiveTimeouts,
          bufferedAmount: this.getBufferedAmount(),
          hairpin,
        });
      if (cleanPortalSample) {
        this.healthyPortalRecoverySamples += 1;
        if (this.healthyPortalRecoverySamples >= WEBRTC_RECOVERY_HEALTHY_SAMPLES) {
          this.healthyPortalRecoverySamples = 0;
          this.portalWebRtcEligibleNotified = true;
          logger.info(
            "link.webrtc",
            `[recovery] ${this.to} portal media stream eligible for P2P (rtt=${measuredRttMs}ms, udpLoss=${(this.udpLossRate * 100).toFixed(1)}%)`,
          );
          this.handlers.onStreamEligible?.(this, "portal-webrtc-eligible");
        }
      } else {
        this.healthyPortalRecoverySamples = 0;
      }
    }
  }

  /** True when the direct channel is backed up or recently timed out and interactive writes should bypass it. */
  isCongested(): boolean {
    if (!this.open) return true;
    if (this.consecutiveTimeouts > 0) return true;
    if (isWanUdpDirectLinkKind(this.linkKind, this.transportKind)) {
      if (this.readTimeoutPendingProbe) return true;
      if (this.getBufferedAmount() > WEBRTC_CONGESTED_BYTES) return true;
    }
    return false;
  }

  /**
   * True only when this link has a genuine transport fault (closed, consecutive timeouts, burst probe
   * timeout, or UDP loss >= `WEBRTC_LOSS_DEGRADE_THRESHOLD`). Decouples file/HTML transfer routing
   * (`hp-get`, `hp-put`, `portal.fileTicket`, `files.read*`, `portal.bundleHtml`) from interactive
   * RTT budgets and interactive/bulk queue depth.
   */
  isDegradedForFileTransfer(relayRttMs?: number | null): boolean {
    if (!this.open) return true;
    if (this.transportKind !== "webrtc") return this.consecutiveTimeouts > 0 || (this.linkKind === "native-udp-p2p" && this.readTimeoutPendingProbe);
    if (this.consecutiveTimeouts > 0 || this.readTimeoutPendingProbe || this.burstProbeTimedOut) return true;
    if (this.isProxyHairpin(relayRttMs)) return true;
    return !Number.isFinite(this.udpLossRate) || this.udpLossRate >= WEBRTC_LOSS_DEGRADE_THRESHOLD;
  }

  /**
   * Adaptive WebRTC-vs-Relay Quality Gate:
   * Returns true immediately on proxy hairpin, pending post-timeout liveness probe, >2% UDP loss,
   * slow/stalled RPCs (>=600ms), SCTP/host queue congestion, or RTT > `computeInteractiveRttThresholdMs`.
   */
  isDegradedForInteractive(relayRttMs?: number | null): boolean {
    if (!this.open) return true;
    if (this.transportKind !== "webrtc") return this.isCongested();
    const now = Date.now();
    const resolvedRelayRtt = relayRttMs !== undefined ? relayRttMs : this.handlers.getRelayRttMs?.();
    if (this.consecutiveTimeouts > 0 || this.readTimeoutPendingProbe || this.burstProbeTimedOut || this.isProxyHairpin(resolvedRelayRtt)) return true;
    if (this.getInteractiveBufferedAmount() > WEBRTC_INTERACTIVE_CONGESTED_BYTES) return true;
    if (this.hostQueueBytes > WEBRTC_INTERACTIVE_CONGESTED_BYTES) return true;
    if (this.udpLossRate > WEBRTC_LOSS_DEGRADE_THRESHOLD && now - this.lastHighLossAt < WEBRTC_SLOW_DECAY_MS) {
      return true;
    }
    if (this.slowRpcCount > 0 && now - this.lastSlowRpcAt < WEBRTC_SLOW_DECAY_MS) {
      return true;
    }
    if (this.hasSlowInFlightRpc(now)) {
      return true;
    }
    const effectiveRtt =
      this.rollingAppRttMs !== null && this.rttMs !== null
        ? Math.max(this.rollingAppRttMs, this.rttMs)
        : (this.rollingAppRttMs ?? this.rttMs);
    if (effectiveRtt !== null && effectiveRtt > computeInteractiveRttThresholdMs(resolvedRelayRtt)) {
      return true;
    }
    return false;
  }

  /**
   * True when this direct link has proven independent reachability and should survive
   * even if the public Relay temporarily reports the host offline.
   */
  isHealthyForRelayIndependence(now = Date.now()): boolean {
    if (!this.open) return false;
    if (this.linkKind === "local") return true;
    return now - this.lastBidirectionalRxAt <= DIRECT_INDEPENDENT_FRESH_MS && !this.isDegradedForInteractive(null);
  }

  /** Snapshot of the continuous WebRTC quality monitor for diagnostics and routing decisions. */
  getQualitySnapshot(relayRttMs?: number | null): WebRtcQualitySnapshot {
    const hairpin = this.getProxyHairpinVerdict(relayRttMs);
    return {
      udpLossRate: this.udpLossRate,
      iceRttMs: this.iceRttMs,
      appRttMs: this.rttMs,
      rollingAppRttMs: this.rollingAppRttMs,
      slowRpcCount: this.slowRpcCount,
      hostQueueBytes: this.hostQueueBytes,
      degraded: this.isDegradedForInteractive(relayRttMs),
      proxyHairpin: hairpin.isHairpin,
      hairpinReason: hairpin.reason ?? this.proxyHairpinReason,
    };
  }

  /**
   * Runs a burst health probe (rapid ping burst + `pc.getStats()`) before migrating active streams
   * onto a WebRTC link. Separates actual transport failures (ping timeout / packet loss / proxy hairpin)
   * from healthy-but-slower-than-LAN-relay paths so healthy P2P links never fire false degraded alerts.
   */
  async runBurstHealthProbe(
    relayRttMs?: number | null,
    count = WEBRTC_BURST_PROBE_DEFAULT_COUNT,
  ): Promise<{
    ok: boolean;
    lossRate: number;
    p95Ms: number | null;
    transportFailed: boolean;
    proxyHairpin?: boolean;
    hairpinReason?: WebRtcProxyHairpinReason;
  }> {
    if (this.transportKind !== "webrtc") {
      return { ok: this.open, lossRate: 0, p95Ms: this.rttMs, transportFailed: !this.open };
    }
    if (!this.open) {
      this.streamProbePassed = false;
      this.burstProbeTimedOut = true;
      this.initialBurstProbeCompleted = true;
      return { ok: false, lossRate: 1, p95Ms: null, transportFailed: true };
    }
    this.lastKnownRelayRttMs = relayRttMs ?? null;
    this.burstProbeInFlight = true;
    this.healthyRecoverySamples = 0;
    this.healthyPortalRecoverySamples = 0;
    let hiddenDuringProbe = isPageHidden();
    const onVisChange = () => {
      if (isPageHidden()) hiddenDuringProbe = true;
    };
    const docTarget =
      typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : null;
    docTarget?.addEventListener("visibilitychange", onVisChange);
    try {
      const samples: number[] = [];
      let failed = 0;
      let consecutiveFailed = 0;
      const pingTimeout = (initialUnproven: boolean) =>
        resolveBurstProbePingTimeoutMs({
          relayRttMs,
          initialUnproven,
          initialMinMs: WEBRTC_BURST_PROBE_INITIAL_LIVENESS_MIN_MS,
          minMs: WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS,
          maxMs: WEBRTC_BURST_PROBE_TIMEOUT_MAX_MS,
          defaultMs: WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS,
          relayMultiplier: WEBRTC_BURST_PROBE_TIMEOUT_RELAY_MULTIPLIER,
        });
      if (!hiddenDuringProbe) {
        for (let i = 0; i < count; i += 1) {
          if (isPageHidden()) { hiddenDuringProbe = true; break; }
          if (!this.open) { failed += count - i; break; }
          const rtt = await this.measureRtt(pingTimeout(i === 0 && this.rttMs === null && samples.length === 0));
          if (isPageHidden()) hiddenDuringProbe = true;
          if (rtt === null) {
            if (hiddenDuringProbe) break;
            failed += 1;
            consecutiveFailed += 1;
            const unprovenBlackhole = i === 0 && this.rttMs === null && samples.length === 0;
            if (unprovenBlackhole || count <= 2 || consecutiveFailed >= 2) break;
            continue;
          }
          consecutiveFailed = 0;
          samples.push(rtt);
        }
        if (!hiddenDuringProbe && this.open && count >= 3 && failed === 1 && samples.length >= 2) {
          const confirmRtt = await this.measureRtt(pingTimeout(false));
          if (isPageHidden()) hiddenDuringProbe = true;
          else if (confirmRtt !== null) { samples.push(confirmRtt); failed = 0; }
          else { failed += 1; }
        }
      }
      await this.sampleWebRtcStats();
      if (isPageHidden()) {
        hiddenDuringProbe = true;
      }
      const sorted = [...samples].sort((a, b) => a - b);
      const p95Ms =
        sorted.length > 0
          ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * WEBRTC_BURST_PROBE_PERCENTILE) - 1)]!
          : null;
      this.lastBurstProbeP95Ms = p95Ms;
      // Background hidden guard: macOS WKWebView / browser tabs throttle timers and suppress sendPing()
      // while hidden. Never evict a healthy link into long backoff due to background probe timeouts.
      if (hiddenDuringProbe && (failed > 0 || samples.length < count)) {
        this.streamProbePassed = false;
        logger.info(
          "link.webrtc",
          `[burst-probe] ${this.to} deferred while page hidden (samples=${samples.length}/${count}, udpLoss=${(this.udpLossRate * 100).toFixed(1)}%, p95=${formatOptionalMs(p95Ms)}); keeping link open`,
        );
        return { ok: false, lossRate: this.udpLossRate, p95Ms, transportFailed: false };
      }
      const pingLoss = count > 0 ? failed / count : 1;
      const lossRate = Math.max(this.udpLossRate, pingLoss);
      const medianMs = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)]! : null;
      if (
        failed === 0 &&
        samples.length >= 2 &&
        medianMs !== null &&
        samples[0]! > medianMs * 2 &&
        medianMs <= computeInteractiveRttThresholdMs(relayRttMs)
      ) {
        this.rollingAppRttMs = medianMs;
      }
      const hairpin = this.getProxyHairpinVerdict(relayRttMs);
      if (hairpin.isHairpin) {
        const reason = hairpin.reason ?? "far_slower_than_relay";
        this.proxyHairpinReason = reason;
        this.streamProbePassed = false;
        this.portalWebRtcEligibleNotified = false;
        this.notifyDegradedOnce(`proxy-hairpin:${reason}`);
        return { ok: false, lossRate, p95Ms, transportFailed: true, proxyHairpin: true, hairpinReason: reason };
      }
      const rttBudget = computeWebRtcStreamRttBudgetMs(relayRttMs);
      const timedOut = !this.open || failed > 0 || p95Ms === null;
      this.burstProbeTimedOut = timedOut;
      const transportFailed = timedOut || lossRate >= WEBRTC_BURST_PROBE_MAX_LOSS;
      const degraded = this.isDegradedForInteractive(relayRttMs);
      const ok = !transportFailed && p95Ms !== null && p95Ms <= rttBudget && !degraded;
      this.streamProbePassed = ok;
      this.portalWebRtcEligibleNotified = !transportFailed && !degraded && this.canHostStream("portal", relayRttMs);
      if (transportFailed || degraded) {
        this.notifyDegradedOnce(
          `burst-probe-failed(loss=${(lossRate * 100).toFixed(1)}%,p95=${formatOptionalMs(p95Ms)},failed=${failed})`,
        );
      } else if (!ok) {
        logger.info(
          "link.webrtc",
          `[burst-probe] ${this.to} healthy but slower than LAN relay budget (p95=${p95Ms}ms > budget=${Math.round(rttBudget)}ms, relayRtt=${formatOptionalMs(relayRttMs)}, loss=${(lossRate * 100).toFixed(1)}%); keeping non-portal streams on relay until settled`,
        );
      }
      return { ok, lossRate, p95Ms, transportFailed };
    } finally {
      docTarget?.removeEventListener("visibilitychange", onVisChange);
      this.burstProbeInFlight = false;
      this.initialBurstProbeCompleted = true;
    }
  }

  private async logWebRtcStats(reason: string): Promise<void> {
    await this.sampleWebRtcStats(reason);
  }

  private async sampleWebRtcStats(logReason?: string): Promise<void> {
    const pc = this.pc;
    if (!pc || typeof pc.getStats !== "function") return;
    try {
      const pair = extractSelectedCandidatePair(await pc.getStats());
      if (!pair) return;
      this.selectedLocalCandType = pair.localCandidateType;
      this.selectedRemoteCandType = pair.remoteCandidateType;
      this.selectedLocalIp = pair.localIp;
      this.selectedRemoteIp = pair.remoteIp;
      if (pair.iceRttMs !== null) {
        this.iceRttMs = pair.iceRttMs;
        this.lastIceStatsAt = Date.now();
      }
      const rttLabel = this.iceRttMs !== null ? `${this.iceRttMs}ms` : "n/a";
      const { bytesSent: sent, bytesReceived: recv, requestsSent: reqSent, responsesReceived: resRecv, packetsSent: pktsSent, packetsLost: pktsLost } = pair;

      let measuredLoss: number | null = null;
      if (reqSent !== undefined && resRecv !== undefined) {
        if (this.prevStatsReqSent !== null && this.prevStatsResRecv !== null) {
          const dSent = reqSent - this.prevStatsReqSent;
          const dRecv = resRecv - this.prevStatsResRecv;
          if (dSent >= 4) {
            const dLost = Math.max(0, dSent - dRecv);
            measuredLoss = dLost >= 2 ? dLost / dSent : 0;
            this.prevStatsReqSent = reqSent;
            this.prevStatsResRecv = resRecv;
          }
        } else {
          this.prevStatsReqSent = reqSent;
          this.prevStatsResRecv = resRecv;
          if (reqSent >= 10) {
            const cLost = Math.max(0, reqSent - resRecv);
            measuredLoss = cLost >= 2 ? cLost / reqSent : 0;
          }
        }
      } else if (pktsSent !== undefined && pktsLost !== undefined) {
        if (this.prevStatsPktsSent !== null && this.prevStatsPktsLost !== null) {
          const dSent = pktsSent - this.prevStatsPktsSent;
          const dLost = Math.max(0, pktsLost - this.prevStatsPktsLost);
          if (dSent >= 4) {
            measuredLoss = dLost >= 2 ? dLost / dSent : 0;
            this.prevStatsPktsSent = pktsSent;
            this.prevStatsPktsLost = pktsLost;
          }
        } else {
          this.prevStatsPktsSent = pktsSent;
          this.prevStatsPktsLost = pktsLost;
          if (pktsSent >= 10) {
            measuredLoss = pktsLost >= 2 ? pktsLost / pktsSent : 0;
          }
        }
      }

      if (measuredLoss !== null) {
        this.udpLossRate = measuredLoss;
        if (measuredLoss > WEBRTC_LOSS_DEGRADE_THRESHOLD) {
          this.lastHighLossAt = Date.now();
          this.notifyDegradedOnce(`udp-loss-${Math.round(measuredLoss * 100)}pct`);
        }
      }

      const hairpinEsc = evaluateWebRtcHairpinEscalation({
        verdict: this.getProxyHairpinVerdict(),
        provenHealthyTraffic: this.provenHealthyTraffic,
        activeFileTransfers: this.activeFileTransfers,
        iceRttMs: this.iceRttMs,
        prevConsecutiveFarSlower: this.consecutiveFarSlowerHairpinSamples,
      });
      this.consecutiveFarSlowerHairpinSamples = hairpinEsc.nextConsecutiveFarSlower;
      if (hairpinEsc.shouldEvict && hairpinEsc.reason) {
        this.proxyHairpinReason = hairpinEsc.reason as WebRtcProxyHairpinReason;
        this.streamProbePassed = false;
        this.portalWebRtcEligibleNotified = false;
        this.notifyDegradedOnce(`proxy-hairpin:${this.proxyHairpinReason}`);
      }

      if (logReason) {
        logger.info(
          "link.webrtc",
          `[${logReason}] ${this.to} pair: ${pair.localSummary} -> ${pair.remoteSummary} (iceRtt=${rttLabel}, appRtt=${formatOptionalMs(this.rttMs)}, loss=${(this.udpLossRate * 100).toFixed(1)}%, dualDc=${this.fastDcConfirmed ? "fast" : "rpc"}/${this.bulkDcConfirmed ? "bulk" : "rpc"}, tx=${sent}B, rx=${recv}B${reqSent !== undefined ? `, stunReq=${reqSent}/${resRecv ?? 0}` : ""})`,
        );
      }
    } catch {
      // ignore stats errors on closed peer connections
    }
  }

  pingNow(): void {
    this.sendPing();
  }

  /**
   * Triggers an immediate fast bidirectional liveness probe (e.g. after a terminal `seq gap` or ICE
   * `disconnected` event) so a silent NAT/UDP blackhole is detected and evicted within ~2.5s before
   * the user's next keystroke stalls.
   */
  probeStallNow(reason = "probe"): void {
    if (!this.open || this.closed || this.closing) return;
    logger.debug("link.direct", `probing direct liveness on ${this.displayAddr} (${reason})`);
    this.sendPing(true);
  }

  /** Actively measures direct RTT via ping/pong (resolves `null` if link is closed or times out). */
  measureRtt(timeoutMs = 3_500): Promise<number | null> {
    if (!this.open) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const done = (val: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        const idx = this.pongWaiters.indexOf(done);
        if (idx >= 0) this.pongWaiters.splice(idx, 1);
        done(null);
      }, timeoutMs);
      this.pongWaiters.push(done);
      this.sendPing();
    });
  }

  get open(): boolean {
    if (this.closed || this.closing) return false;
    if (this.transportKind === "ws") {
      return this.ws?.readyState === WebSocket.OPEN;
    }
    return this.dc?.readyState === "open";
  }

  evictForStall(reason: string): void {
    if (this.closed || this.closing) return;
    this.closing = true;
    this.evictedReason = reason;
    const rxGapMs = Date.now() - this.lastRxAt;
    this.evictedAfterSleepGap = rxGapMs > WEBRTC_EVICT_SLEEP_GAP_MS;
    this.evictedForStall = !this.evictedAfterSleepGap;
    if (this.transportKind === "webrtc" && this.pc) {
      const statsDone = Promise.race([
        this.logWebRtcStats(reason),
        new Promise<void>((resolve) => setTimeout(resolve, WEBRTC_EVICT_STATS_TIMEOUT_MS)),
      ]);
      void statsDone.finally(() => this.close());
    } else {
      this.close();
    }
  }

  /**
   * Opens a `127.0.0.1` link to this computer's own hostd from the 0600 bootstrap file: no relay,
   * no ticket. Throws `DirectError("offline")` when the daemon does not answer.
   */
  static async openLocal(
    to: string,
    bootstrap: LocalDirectBootstrap,
    deviceId: string,
    handlers: DirectHandlers,
  ): Promise<DirectLink> {
    if (bootstrap.hostId !== to) throw new DirectError("offline", "本机直连引导不属于这台电脑");
    const auth = await deriveLocalDirectAuth(bootstrap.token);
    if (!auth) throw new DirectError("unsupported", "本机直连需要 WebCrypto");
    const win = await dialCandidate("127.0.0.1", bootstrap.port, "", auth.key, DIAL_LOCAL_BOOTSTRAP_MS, "127.0.0.1", localDirectQuery(deviceId, auth), to);
    return new DirectLink(to, win, handlers);
  }

  static async open(
    to: string,
    offer: DirectOffer | null,
    handlers: DirectHandlers,
    opts?: boolean | { preferLoopback?: boolean; signalWebRtc?: WebRtcSignaler; signalUdpPunch?: UdpPunchSignaler; quietProbe?: boolean; relayStunUrls?: readonly string[]; tcpOnly?: boolean },
  ): Promise<DirectLink> {
    const preferLoopback = typeof opts === "boolean" ? opts : Boolean(opts?.preferLoopback);
    const tcpOnly = typeof opts === "object" && opts !== null ? Boolean(opts.tcpOnly) : false;
    const signalWebRtc = !tcpOnly && typeof opts === "object" && opts !== null ? opts.signalWebRtc : undefined;
    const signalUdpPunch = !tcpOnly && typeof opts === "object" && opts !== null ? opts.signalUdpPunch : undefined;
    const quietProbe = typeof opts === "object" && opts !== null ? Boolean(opts.quietProbe) : false;
    const relayStunUrls = typeof opts === "object" && opts !== null ? opts.relayStunUrls : undefined;
    const httpsBrowser = !native.available() && isHttpsOrigin();

    if (preferLoopback) {
      // Local hostd MUST strictly use 127.0.0.1 loopback — never fall through to WebRTC STUN or LAN P2P probing.
      if (!offer) {
        throw new DirectError("offline", "本机直连引导不可用");
      }
      const key = decodeBase64(offer.key);
      const candidates = ["127.0.0.1", ...offer.addrs.filter((a) => a !== "127.0.0.1")];
      if (!candidates.length) throw new DirectError("offline", "没有可直连的本地地址");
      const win = await dialCandidate(
        candidates[0]!,
        offer.port,
        offer.ticket,
        key,
        DIAL_LOCAL_MS,
        "127.0.0.1",
        undefined,
        to,
      );
      return new DirectLink(to, win, handlers);
    }

    const routePref = desktopRouteMemory.getRoutePreference();
    if (!preferLoopback && routePref === "relay_only") throw new DirectError("offline", "当前链路策略为「仅中继」，已跳过直连探测");
    if (httpsBrowser) {
      if (!signalWebRtc) throw new DirectError("unsupported", "未提供 WebRTC 信令通道");
      logger.info("link.direct", `probing WebRTC direct for ${to}`);
      return new DirectLink(to, await dialWebRtc(to, signalWebRtc, DIAL_WEBRTC_MS, undefined, relayStunUrls), handlers);
    }

    const netFingerprint = computeNetworkFingerprint(offer?.addrs);
    const topology = detectNetworkTopologyHints({ localAddrs: offer?.addrs });
    const endpoints = prepareOfferTcpEndpoints(offer, { hostId: to, fingerprint: netFingerprint, preference: routePref, topology });
    const candidates = endpoints.length > 0 ? endpoints.map((e) => e.host) : (offer ? [...offer.addrs] : []);
    const dialStartedAt = Date.now();
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const waiters: Array<() => void> = [];
    let settled = false;
    const cancelStaggers = () => { for (const t of timers) clearTimeout(t); timers.length = 0; for (const wake of waiters.splice(0)) wake(); };
    const stagger = (ms: number) => new Promise<void>((resolve) => { if (settled || ms <= 0) { resolve(); return; } waiters.push(resolve); timers.push(setTimeout(resolve, ms)); });
    const racers: Array<{ label: string; lane: "lan" | "vpn" | "other"; run: () => Promise<DialWinner> }> = [];
    const rtcAttempt = new AbortController(), udpAttempt = new AbortController();
    const tcpAttempts: AbortController[] = [];
    const abortTcp = () => { for (const c of tcpAttempts) c.abort(); };
    const hasNative = native.available();
    const canNativeUdp = canRunNativeUdpPunch(offer, { hasNative, hasSignalUdpPunch: Boolean(signalUdpPunch), preferLoopback, httpsBrowser });
    if (offer && endpoints.length > 0) {
      const key = decodeBase64(offer.key);
      if (hasNative) {
        for (const tunnelLane of planNativeFirstBatchTunnels(endpoints, routePref)) {
          const laneAbort = new AbortController();
          tcpAttempts.push(laneAbort);
          const laneHosts = tunnelLane.endpoints.map((e) => e.host);
          racers.push({
            label: tunnelLane.label,
            lane: tunnelLane.lane,
            run: async () => {
              if (tunnelLane.delayMs > 0) { await stagger(tunnelLane.delayMs); if (settled) throw new DirectError("offline", "cancelled"); }
              logger[quietProbe ? "debug" : "info"]("link.direct", `probing ${laneHosts.join(", ")}:${offer.port} via native ${tunnelLane.label}`);
              const tunnel = await openNativeTcpOrMappedTunnel(to, offer, tunnelLane.endpoints, undefined, laneAbort.signal).catch((error: unknown) => {
                throw new DirectError("offline", `native tunnel unavailable (${nativeTunnelFailure(error)})`);
              });
              if (settled || laneAbort.signal.aborted || !tunnel || tunnel.localPort <= 0) throw new DirectError("offline", `native tunnel unavailable for ${laneHosts.join(", ")}`);
              const win = await dialCandidate("127.0.0.1", tunnel.localPort, offer.ticket, key, DIAL_LOCAL_MS, tunnel.remoteAddr, undefined, to);
              if (settled) { closeDialWinner(win); throw new DirectError("offline", "cancelled"); }
              win.endpointKind = tunnel.endpointKind; win.meshProvider = resolveMeshProviderFromOffer(offer, tunnel.remoteAddr, tunnel.endpointKind);
              win.remotePort = tunnel.remotePort ?? offer.port;
              logger.info("link.direct", `tunnel connected -> ${tunnel.remoteAddr}:${win.remotePort} (${tunnel.endpointKind ?? "tcp"})`);
              return win;
            },
          });
        }
      } else {
        const racePlan = planFirstBatchDirectRace(endpoints, { preference: routePref });
        const dialQueue = [
          ...racePlan.firstBatch.map((ep) => ({ ep, delayMs: 0 })),
          ...racePlan.overflow.map((ep, idx) => ({ ep, delayMs: (idx + 1) * DIRECT_OVERFLOW_DIAL_STAGGER_MS })),
        ];
        for (const { ep, delayMs } of dialQueue) {
          racers.push({
            label: ep.host,
            lane: ep.kind === "lan" ? "lan" : ep.kind === "vpn" ? "vpn" : "other",
            run: async () => {
              if (delayMs > 0) await stagger(delayMs);
              if (settled) throw new DirectError("offline", "cancelled");
              const win = await dialCandidate(ep.host, ep.port, offer.ticket, key, ep.host === "127.0.0.1" ? DIAL_LOCAL_MS : DIAL_REMOTE_MS, ep.host, undefined, to);
              if (settled) { closeDialWinner(win); throw new DirectError("offline", "cancelled"); }
              win.endpointKind = ep.kind; win.meshProvider = ep.meshProvider ?? resolveMeshProviderFromOffer(offer, ep.host, ep.kind);
              return win;
            },
          });
        }
      }
    }
    if (offer && canNativeUdp && signalUdpPunch) {
      const key = decodeBase64(offer.key);
      racers.push({
        label: "native-udp",
        lane: "other",
        run: async () => {
          if (endpoints.length > 0) await stagger(NATIVE_UDP_STAGGER_AFTER_TCP_MS);
          if (settled) throw new DirectError("offline", "cancelled");
          const tunnel = await openNativeUdpP2pTunnel(to, offer, signalUdpPunch, relayStunUrls, { signal: udpAttempt.signal }).catch((error: unknown) => {
            throw new DirectError("offline", `native udp unavailable (${nativeTunnelFailure(error)})`);
          });
          if (settled || udpAttempt.signal.aborted || !tunnel || tunnel.localPort <= 0) throw new DirectError("offline", "native udp tunnel unavailable");
          const win = await dialCandidate("127.0.0.1", tunnel.localPort, offer.ticket, key, DIAL_LOCAL_MS, tunnel.remoteAddr, undefined, to);
          if (settled) { closeDialWinner(win); throw new DirectError("offline", "cancelled"); }
          win.endpointKind = "native-udp-p2p";
          win.remotePort = tunnel.remotePort ?? offer.udpPunch?.port ?? offer.port;
          logger.info("link.direct", `native UDP connected -> ${tunnel.remoteAddr}:${win.remotePort} (local:${tunnel.localPort})`);
          return win;
        },
      });
    }
    if (signalWebRtc && typeof RTCPeerConnection !== "undefined") {
      racers.push({
        label: "webrtc",
        lane: "other",
        run: async () => {
          const delayMs = computeWebRtcStaggerMs(endpoints.length > 0, canNativeUdp);
          if (delayMs > 0) { await stagger(delayMs); if (settled) throw new DirectError("offline", "cancelled"); }
          return await dialWebRtc(to, signalWebRtc, DIAL_WEBRTC_MS, rtcAttempt.signal, relayStunUrls);
        },
      });
    }

    if (racers.length === 0) {
      throw new DirectError("offline", "这台电脑没有可直连的地址");
    }
    timers.push(setTimeout(() => { if (!settled) { settled = true; abortTcp(); rtcAttempt.abort(); udpAttempt.abort(); cancelStaggers(); } }, DIRECT_OPEN_TOTAL_BUDGET_MS));

    try {
      const win = await raceDirectCandidatesWithLanPriority(racers, {
        preferLanOverVpn: routePref === "auto",
        isAlive: (res) => (res.kind === "ws" ? res.ws.readyState === (WebSocket.OPEN ?? 1) : res.dc.readyState !== "closing" && res.dc.readyState !== "closed"),
        watchDrop: (res, onDrop) => {
          if (res.kind === "ws") {
            const ws = res.ws;
            ws.onclose = onDrop; ws.onerror = onDrop;
            return () => { if (ws.onclose === onDrop) ws.onclose = null; if (ws.onerror === onDrop) ws.onerror = null; };
          }
          const dc = res.dc;
          dc.onclose = onDrop; dc.onerror = onDrop;
          return () => { if (dc.onclose === onDrop) dc.onclose = null; if (dc.onerror === onDrop) dc.onerror = null; };
        },
        onWin: (res) => {
          settled = true;
          if (res.kind === "ws") { rtcAttempt.abort(); abortTcp(); if (res.endpointKind !== "native-udp-p2p") udpAttempt.abort(); }
          else { abortTcp(); udpAttempt.abort(); }
          cancelStaggers();
        },
        closeLoser: closeDialWinner,
      });
      cancelStaggers();
      if (win.kind === "ws" && win.displayAddr && win.endpointKind !== "native-udp-p2p") {
        const epKind = win.endpointKind === "vpn" || win.endpointKind === "mapped_public" || win.endpointKind === "public"
          ? win.endpointKind
          : (classifyDirectLinkKind(win.displayAddr, "ws", win.endpointKind) === "vpn-p2p" ? "vpn" : "lan");
        desktopRouteMemory.recordSuccess(to, netFingerprint, routeKeyForEndpoint({ host: win.displayAddr, port: win.remotePort ?? win.port, kind: epKind }), Math.max(1, Date.now() - dialStartedAt));
      }
      return new DirectLink(to, win, handlers);
    } catch (agg) {
      settled = true; cancelStaggers();
      for (const ep of endpoints) desktopRouteMemory.recordFailure(to, netFingerprint, routeKeyForEndpoint(ep));
      if (agg && typeof agg === "object" && "errors" in agg && Array.isArray((agg as { errors: unknown[] }).errors)) {
        throw summarizeDirectOpenErrors((agg as { errors: unknown[] }).errors, racers.map((r) => r.label));
      }
      throw agg instanceof DirectError ? agg : new DirectError("offline", agg instanceof Error ? agg.message : "无法直连这台电脑");
    }
  }

  private enqueueWsMessage(data: unknown): void {
    if (this.closed) return;
    const syncBytes = rawToBytesSync(data);
    // Zero-overhead synchronous fast path when no async Blob decode is in flight.
    // Once a Blob is queued, subsequent ArrayBuffer frames MUST wait in strict FIFO order
    // so ChaCha20-Poly1305 monotonic receive nonces never decrypt out of order.
    if (syncBytes && this.rxInFlight === 0) {
      this.processWsBytes(syncBytes);
      return;
    }
    this.rxInFlight += 1;
    this.rxChain = this.rxChain.then(async () => {
      try {
        if (this.closed) return;
        const bytes = syncBytes ?? (await rawToBytes(data));
        if (this.closed) return;
        if (!bytes) {
          logger.warn("link.direct", `unexpected non-binary direct frame on ${this.displayAddr}`);
          this.close();
          return;
        }
        this.processWsBytes(bytes);
      } catch (err) {
        logger.warn("link.direct", `direct frame rx error on ${this.displayAddr}: ${String(err)}`);
        this.close();
      } finally {
        this.rxInFlight = Math.max(0, this.rxInFlight - 1);
      }
    });
  }

  private decodeAndEmitBinaryFrame(pkt: Uint8Array, transport: PortalFrameTransport): boolean {
    if (isPortalBatchPacket(pkt)) {
      const items = decodeBinaryPortalBatch(pkt);
      if (!items) return false;
      let any = false;
      for (const item of items) {
        if (this.decodeAndEmitBinaryFrame(item, transport)) any = true;
      }
      return any;
    }
    if (isPortalVideoPacket(pkt)) {
      const v = decodePortalVideoFrame(pkt);
      if (!v) return false;
      const mime = portalCodecToMime(v.codec);
      const isVideo = mime === "video/h264" || mime === "video/hevc";
      const eventFrame: ServerFrame = {
        type: "stream_event",
        id: v.streamId,
        event: {
          kind: "portal_frame",
          portalId: v.portalId,
          seq: v.seq,
          mime,
          codec: v.codec,
          keyframe: v.keyframe,
          streamFormat: isVideo ? (v.lengthPrefixed ? "avcc" : "annexb") : "image",
          captureUs: v.timestampUs,
          qpHint: v.qpHint,
          refinementPass: v.refinement ? 1 : 0,
          data: "",
          rawBytes: v.payload,
          byteLength: v.payload.byteLength,
          transport,
          width: v.width,
          height: v.height,
          logicalWidth: v.logicalWidth,
          logicalHeight: v.logicalHeight,
          at: Date.now(),
        },
      };
      this.onDecodedFrame(eventFrame);
      return true;
    }
    const decoded = decodeBinaryPortalStreamFrame(pkt);
    if (!decoded) return false;
    // Both the decrypted WS packet and the reassembled RTC packet own stable storage.
    // Preserve the image slice (including its offset) through to Blob construction.
    const eventFrame: ServerFrame = {
      type: "stream_event",
      id: decoded.id,
      event: {
        kind: "portal_frame",
        portalId: decoded.meta.portalId,
        seq: decoded.meta.seq,
        mime: decoded.meta.mime,
        data: "",
        rawBytes: decoded.bytes,
        byteLength: decoded.bytes.byteLength,
        transport,
        width: decoded.meta.width,
        height: decoded.meta.height,
        ...(decoded.meta.url !== undefined ? { url: decoded.meta.url } : {}),
        ...(decoded.meta.title !== undefined ? { title: decoded.meta.title } : {}),
        ...(decoded.meta.canGoBack !== undefined ? { canGoBack: decoded.meta.canGoBack } : {}),
        ...(decoded.meta.canGoForward !== undefined ? { canGoForward: decoded.meta.canGoForward } : {}),
        ...(decoded.meta.cursorX !== undefined ? { cursorX: decoded.meta.cursorX } : {}),
        ...(decoded.meta.cursorY !== undefined ? { cursorY: decoded.meta.cursorY } : {}),
        ...(decoded.meta.cursorVisible !== undefined ? { cursorVisible: decoded.meta.cursorVisible } : {}),
        ...(decoded.meta.captureMs !== undefined ? { captureMs: decoded.meta.captureMs } : {}),
        at: decoded.meta.at,
      },
    };
    this.onDecodedFrame(eventFrame);
    return true;
  }

  private processWsBytes(bytes: Uint8Array): void {
    if (this.closed || !this.cipher) return;
    transportTraffic.add(this.linkKind, "rx", bytes);
    let plain: Uint8Array | null;
    try {
      plain = this.cipher.openBytes(bytes);
    } catch (err) {
      logger.warn("link.direct", `cipher open threw on ${this.displayAddr}: ${String(err)}`);
      this.close();
      return;
    }
    if (plain === null) {
      logger.warn("link.direct", `cipher open failed on ${this.displayAddr}`);
      this.close();
      return;
    }
    if (
      plain.byteLength >= 4 &&
      ((plain[0] === 0x50 && plain[1] === 0x4b && plain[2] === 0x46 && plain[3] === 0x31) ||
        isPortalVideoPacket(plain) ||
        isPortalBatchPacket(plain))
    ) {
      if (this.decodeAndEmitBinaryFrame(plain, this.linkKind)) return;
    }
    let frame: ServerFrame;
    try {
      const parsed = JSON.parse(utf8Decode(plain)) as unknown;
      if (!parsed || typeof parsed !== "object") return;
      frame = parsed as ServerFrame;
    } catch {
      return;
    }
    this.onDecodedFrame(frame);
  }

  private failDroppedPartial(id: string, reason: string, bytes: number, rpcId?: string): void {
    const now = Date.now();
    this.lastDroppedChunkError = {
      id,
      ...(rpcId ? { rpcId } : {}),
      reason,
      bytes,
      at: now,
    };
    while (this.droppedPartialIds.size >= MAX_DROPPED_PARTIAL_IDS) {
      const oldest = this.droppedPartialIds.keys().next().value;
      if (oldest === undefined) break;
      this.droppedPartialIds.delete(oldest);
    }
    this.droppedPartialIds.set(id, now + WEBRTC_PARTIAL_TTL_MS);
    logger.warn(
      "link.direct",
      `webrtc __chunk dropped on ${this.displayAddr} (id=${id}, reason=${reason}, bytes=${bytes}${rpcId ? `, rpcId=${rpcId}` : ""})`,
    );
    if (rpcId) {
      const pending = this.pending.get(rpcId);
      if (pending) {
        this.pending.delete(rpcId);
        clearTimeout(pending.timer);
        pending.reject(new DirectError("offline", `WebRTC 分片响应丢弃（${reason}）`, true));
      }
    }
  }

  private handleWebRtcMessage(data: unknown): void {
    if (this.closed) return;
    this.lastRxAt = Date.now();
    transportTraffic.add(this.linkKind, "rx", data);
    let raw = "";
    if (typeof data === "string") {
      raw = data;
    } else {
      const bytes = rawToBytesSync(data);
      if (bytes && bytes.byteLength >= 4) {
        if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x42 && bytes[3] === 0x31) {
          this.decodeAndEmitBinaryFrame(bytes.subarray(4), "webrtc-p2p");
          return;
        }
        if (
          bytes.byteLength >= 12 &&
          bytes[0] === 0x50 &&
          bytes[1] === 0x4b &&
          bytes[2] === 0x43 &&
          bytes[3] === 0x31
        ) {
          const msgSeq =
            ((bytes[4]! << 24) | (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!) >>> 0;
          const idx = (bytes[8]! << 8) | bytes[9]!;
          const total = (bytes[10]! << 8) | bytes[11]!;
          if (total <= 0 || total > 65535 || idx < 0 || idx >= total) return;
          const now = Date.now();
          for (const [k, v] of this.binPartials) {
            if (v.expiresAt < now) this.binPartials.delete(k);
          }
          if (!this.binPartials.has(msgSeq) && this.binPartials.size >= 8) {
            const oldestKey = this.binPartials.keys().next().value;
            if (oldestKey !== undefined) this.binPartials.delete(oldestKey);
          }
          let entry = this.binPartials.get(msgSeq);
          if (!entry) {
            entry = { total, parts: new Array(total), received: 0, bytes: 0, expiresAt: now + 8_000 };
            this.binPartials.set(msgSeq, entry);
          }
          if (entry.total !== total) return;
          const chunk = bytes.subarray(12);
          if (entry.parts[idx] === undefined) {
            const copy = new Uint8Array(chunk.byteLength);
            copy.set(chunk);
            entry.parts[idx] = copy;
            entry.bytes += copy.byteLength;
            entry.received += 1;
            if (entry.bytes > 8 * 1024 * 1024) {
              this.binPartials.delete(msgSeq);
              return;
            }
          }
          entry.expiresAt = now + 8_000;
          if (entry.received < entry.total) return;
          this.binPartials.delete(msgSeq);
          const assembled = new Uint8Array(entry.bytes);
          let off = 0;
          for (let i = 0; i < entry.total; i += 1) {
            const part = entry.parts[i];
            if (!part) return;
            assembled.set(part, off);
            off += part.byteLength;
          }
          this.decodeAndEmitBinaryFrame(assembled, "webrtc-p2p");
          return;
        }
      }
      if (bytes) {
        raw = utf8Decode(bytes);
      }
    }
    if (!raw) return;
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") return;
      frame = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (frame.type === "__chunk") {
      const now = Date.now();
      for (const [k, expiresAt] of this.droppedPartialIds) {
        if (expiresAt < now) this.droppedPartialIds.delete(k);
      }
      const deletePartial = (key: string) => {
        const existing = this.partials.get(key);
        if (!existing) return;
        this.partialsBytes = Math.max(0, this.partialsBytes - existing.bytes);
        this.partials.delete(key);
      };
      for (const [k, v] of [...this.partials.entries()]) {
        if (v.expiresAt < now) {
          deletePartial(k);
          this.failDroppedPartial(k, "ttl-expired", v.bytes, v.rpcId);
        }
      }
      const id = typeof frame.id === "string" ? frame.id : "";
      const idx = typeof frame.idx === "number" ? frame.idx : -1;
      const total = typeof frame.total === "number" ? frame.total : -1;
      const part = typeof frame.part === "string" ? frame.part : null;
      if (
        !id ||
        !Number.isInteger(idx) ||
        !Number.isInteger(total) ||
        total <= 0 ||
        idx < 0 ||
        idx >= total ||
        part === null
      ) {
        return;
      }
      if (this.droppedPartialIds.has(id)) {
        return;
      }
      const partRpcId = idx === 0 ? extractRpcResultIdFromChunkPart(part) : undefined;
      const chunkBytes = part.length * 2;
      if (total > MAX_WEBRTC_CHUNK_PARTS) {
        const existing = this.partials.get(id);
        deletePartial(id);
        this.failDroppedPartial(id, "too-many-parts", chunkBytes, existing?.rpcId ?? partRpcId);
        return;
      }
      const singleEntryByteCap = Math.min(RPC_MAX_PARTIAL_BYTES, MAX_WEBRTC_PARTIALS_BYTES);
      if (chunkBytes > singleEntryByteCap) {
        const existing = this.partials.get(id);
        deletePartial(id);
        this.failDroppedPartial(id, "entry-cap-exceeded", chunkBytes, existing?.rpcId ?? partRpcId);
        return;
      }
      let entry = this.partials.get(id);
      if (!entry) {
        while (this.partials.size >= MAX_WEBRTC_PARTIALS) {
          const oldestKey = this.partials.keys().next().value;
          if (oldestKey === undefined) break;
          const evictedEntry = this.partials.get(oldestKey);
          deletePartial(oldestKey);
          if (evictedEntry) {
            this.failDroppedPartial(oldestKey, "max-entries-evicted", evictedEntry.bytes, evictedEntry.rpcId);
          }
        }
        entry = {
          total,
          parts: new Array(total),
          received: 0,
          bytes: 0,
          expiresAt: now + WEBRTC_PARTIAL_TTL_MS,
          ...(partRpcId ? { rpcId: partRpcId } : {}),
        };
        this.partials.set(id, entry);
      } else if (!entry.rpcId && partRpcId) {
        entry.rpcId = partRpcId;
      }
      if (entry.total !== total) return;
      if (entry.parts[idx] === undefined) {
        if (entry.bytes + chunkBytes > singleEntryByteCap) {
          const failedBytes = entry.bytes + chunkBytes;
          const failedRpcId = entry.rpcId ?? partRpcId;
          deletePartial(id);
          this.failDroppedPartial(id, "entry-cap-exceeded", failedBytes, failedRpcId);
          return;
        }
        while (this.partialsBytes + chunkBytes > MAX_WEBRTC_PARTIALS_BYTES) {
          let evicted = false;
          for (const oldestKey of this.partials.keys()) {
            if (oldestKey === id) continue;
            const evictedEntry = this.partials.get(oldestKey);
            deletePartial(oldestKey);
            if (evictedEntry) {
              this.failDroppedPartial(oldestKey, "total-budget-evicted", evictedEntry.bytes, evictedEntry.rpcId);
            }
            evicted = true;
            break;
          }
          if (!evicted) break;
        }
        if (this.partialsBytes + chunkBytes > MAX_WEBRTC_PARTIALS_BYTES) {
          const failedBytes = entry.bytes + chunkBytes;
          const failedRpcId = entry.rpcId ?? partRpcId;
          deletePartial(id);
          this.failDroppedPartial(id, "total-budget-exceeded", failedBytes, failedRpcId);
          return;
        }
        entry.bytes += chunkBytes;
        this.partialsBytes += chunkBytes;
        entry.parts[idx] = part;
        entry.received += 1;
      }
      entry.expiresAt = now + WEBRTC_PARTIAL_TTL_MS;
      if (entry.received < entry.total) return;
      deletePartial(id);
      try {
        const parsed = JSON.parse(entry.parts.join("")) as unknown;
        if (!parsed || typeof parsed !== "object") {
          this.failDroppedPartial(id, "json-parse-failed", entry.bytes, entry.rpcId);
          return;
        }
        frame = parsed as Record<string, unknown>;
      } catch {
        this.failDroppedPartial(id, "json-parse-failed", entry.bytes, entry.rpcId);
        return;
      }
    }
    this.onDecodedFrame(frame as unknown as ServerFrame);
  }

  private clearPongTimers(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    if (this.pongGraceTimer) {
      clearTimeout(this.pongGraceTimer);
      this.pongGraceTimer = null;
    }
  }

  private onDecodedFrame(frame: ServerFrame): void {
    if (!frame || typeof frame !== "object") return;
    const now = Date.now();
    this.lastRxAt = now;

    if (frame.type === "pong") {
      this.lastBidirectionalRxAt = now;
      this.lastRealBidirectionalRxAt = now;
      this.lastPongAt = now;
      this.missedPongs = 0;
      this.activeRxPongReprobes = 0;
      this.consecutiveTimeouts = 0;
      this.readTimeoutPendingProbe = false;
      if (this.udpLossRate === 0) this.provenHealthyTraffic = true;
      this.clearPongTimers();
      const rawQueue =
        (frame as { queueBytes?: unknown; txQueueBytes?: unknown }).queueBytes ??
        (frame as { txQueueBytes?: unknown }).txQueueBytes;
      if (typeof rawQueue === "number" && Number.isFinite(rawQueue) && rawQueue >= 0) {
        this.hostQueueBytes = rawQueue;
        if (this.transportKind === "webrtc" && rawQueue > WEBRTC_INTERACTIVE_CONGESTED_BYTES) {
          this.notifyDegradedOnce(`host-queue-${rawQueue}B`);
        }
      }
      const echoedT =
        typeof (frame as { t?: unknown }).t === "number"
          ? (frame as { t: number }).t
          : this.lastPingSentAt;
      if (echoedT > 0) {
        const measured = Math.max(1, Math.min(9999, now - echoedT));
        // Avoid poisoning baseline path RTT with self-induced SCTP queuing delay while hp-get/hp-put saturates the pipe.
        if (this.activeFileTransfers === 0 || (this.rttMs !== null && measured < this.rttMs)) {
          this.rttMs = measured;
          this.recordAppRttSample(measured);
          this.handlers.onRtt?.(this, measured);
        }
        for (const w of this.pongWaiters.splice(0)) w(measured);
        if (this.transportKind === "webrtc" && !this.burstProbeInFlight) {
          const hairpinEsc = evaluateWebRtcHairpinEscalation({
            verdict: this.getProxyHairpinVerdict(),
            provenHealthyTraffic: this.provenHealthyTraffic,
            activeFileTransfers: this.activeFileTransfers,
            iceRttMs: this.iceRttMs,
            prevConsecutiveFarSlower: this.consecutiveFarSlowerHairpinSamples,
          });
          this.consecutiveFarSlowerHairpinSamples = hairpinEsc.nextConsecutiveFarSlower;
          if (hairpinEsc.shouldEvict && hairpinEsc.reason) {
            this.proxyHairpinReason = hairpinEsc.reason as WebRtcProxyHairpinReason;
            this.notifyDegradedOnce(`proxy-hairpin:${this.proxyHairpinReason}`);
          } else if (this.initialBurstProbeCompleted) {
            this.evaluateWebRtcRecovery(measured, now);
          }
        }
      } else {
        for (const w of this.pongWaiters.splice(0)) w(this.rttMs);
      }
      return;
    }
    if (frame.type === "rpc_result") {
      this.lastBidirectionalRxAt = now;
      this.lastRealBidirectionalRxAt = now;
      this.missedPongs = 0;
      this.activeRxPongReprobes = 0;
      this.consecutiveTimeouts = 0;
      this.readTimeoutPendingProbe = false;
      if (this.udpLossRate === 0) this.provenHealthyTraffic = true;
      this.clearPongTimers();
      const p = this.pending.get(frame.id);
      if (!p) return;
      this.pending.delete(frame.id);
      clearTimeout(p.timer);
      if (!p.wakeExtended && this.transportKind === "webrtc" && !WEBRTC_LONG_SERVER_METHODS.has(p.method)) {
        const dur = now - p.startedAt;
        this.recordAppRttSample(dur);
        if (dur >= WEBRTC_SLOW_RPC_MS) {
          this.slowRpcCount += 1;
          this.lastSlowRpcAt = now;
          this.notifyDegradedOnce(`slow-rpc:${p.method}:${dur}ms`);
        }
      }
      if (frame.error) p.reject(new DirectError(frame.error.code, frame.error.message));
      else p.resolve(frame.result);
      return;
    }
    if (frame.type === "stream_open" || frame.type === "stream_event") {
      this.handlers.onStream(frame);
    }
  }

  private sendPing(urgent = false): void {
    if (!this.open) return;
    // While hidden, WKWebView/browser throttles timers and delivers queued pong frames out-of-phase.
    if (isPageHidden()) {
      this.clearPongTimers();
      return;
    }
    const now = Date.now();
    this.lastPingSentAt = now;
    if (!this.send({ type: "ping", t: now }, "fast")) return;
    const { pongWaitMs } = resolveDirectKeepaliveConfig(this.linkKind, this.transportKind);
    if (urgent) {
      this.clearPongTimers();
    }
    if (!this.pongTimer && !this.pongGraceTimer) {
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        if (this.closed || isPageHidden()) return;
        // Only bidirectional responses (pong / rpc_result) prove client -> host -> client is alive.
        if (this.lastBidirectionalRxAt >= now || (!urgent && Date.now() - this.lastBidirectionalRxAt < pongWaitMs)) {
          this.missedPongs = 0;
          return;
        }
        // Let queued WebSocket/DataChannel message callbacks drain on wakeup before counting a miss.
        this.pongGraceTimer = setTimeout(() => {
          this.pongGraceTimer = null;
          if (this.closed || isPageHidden()) return;
          if (
            this.lastBidirectionalRxAt >= now ||
            (!urgent && Date.now() - this.lastBidirectionalRxAt < pongWaitMs + PONG_DRAIN_GRACE_MS)
          ) {
            this.missedPongs = 0;
            return;
          }
          this.missedPongs += 1;
          const missedLimit = this.linkKind === "local" ? LOCAL_LOOPBACK_MISSED_PONG_LIMIT : MISSED_PONG_LIMIT;
          if (this.missedPongs < missedLimit) {
            if (this.transportKind === "webrtc" && this.fastDcConfirmed) {
              // Demote unresponding aux channel so the retry ping probes hp-rpc directly.
              this.fastDcConfirmed = false;
            }
            this.sendPing(urgent);
            return;
          }
          // Under active zero-loss downstream data flow (e.g. multi-megabyte WebRTC file transfer),
          // allow strictly ONE bounded staggered re-probe across hp-rpc & hp-fast instead of falsely
          // killing a healthy link; true blackholes (silent rx or still missing pong) still evict promptly.
          const rxIdleMs = Date.now() - this.lastRxAt;
          if (
            this.transportKind === "webrtc" &&
            this.udpLossRate === 0 &&
            rxIdleMs < WEBRTC_PONG_WAIT_MS &&
            this.activeRxPongReprobes < WEBRTC_ACTIVE_RX_PONG_EXTRA_PROBES
          ) {
            this.activeRxPongReprobes += 1;
            if (this.fastDcConfirmed) {
              this.fastDcConfirmed = false;
            }
            logger.info(
              "link.direct",
              `deferring pong-timeout on active zero-loss WebRTC ${this.displayAddr} (rxIdle=${rxIdleMs}ms, reprobe=${this.activeRxPongReprobes}/${WEBRTC_ACTIVE_RX_PONG_EXTRA_PROBES})`,
            );
            this.sendPing(true);
            if (this.fastDc && this.fastDc.readyState === "open") {
              try {
                const staggerPing = JSON.stringify({ type: "ping", t: Date.now(), ch: WEBRTC_FAST_CHANNEL });
                this.fastDc.send(staggerPing);
                transportTraffic.add(this.linkKind, "tx", staggerPing);
              } catch {
                // ignore
              }
            }
            return;
          }
          logger.warn(
            "link.direct",
            `direct pong timeout on ${this.displayAddr} (${Date.now() - this.lastBidirectionalRxAt}ms bidirectional idle, ${rxIdleMs}ms rx idle)`,
          );
          this.evictForStall("pong-timeout");
        }, PONG_DRAIN_GRACE_MS);
      }, pongWaitMs);
    }
  }

  private selectWebRtcChannel(lane: "fast" | "bulk" | "default"): RTCDataChannel | null {
    if (lane === "fast" && this.fastDcConfirmed && this.fastDc?.readyState === "open") {
      return this.fastDc;
    }
    if (lane === "bulk" && this.bulkDcConfirmed && this.bulkDc?.readyState === "open") {
      return this.bulkDc;
    }
    return this.dc && this.dc.readyState === "open" ? this.dc : null;
  }

  /**
   * Sends a frame over WS or WebRTC DataChannel (using `hp-fast` / `hp-bulk` when negotiated,
   * gracefully falling back to `hp-rpc` with older hosts).
   * Returns `"sent"` on success, `"not_sent"` when refused before transmitting any bytes
   * (e.g. closed or WebRTC send buffer full), or `"failed_midway"` if a multi-chunk send threw mid-stream.
   */
  private sendFrame(
    frame: Record<string, unknown>,
    lane: "fast" | "bulk" | "default" = "default",
  ): "sent" | "not_sent" | "failed_midway" {
    if (!this.open) return "not_sent";
    let json: string;
    try {
      json = JSON.stringify(frame);
    } catch {
      return "not_sent";
    }
    if (this.transportKind === "ws") {
      if (!this.cipher || !this.ws) return "not_sent";
      try {
        const bytes = this.cipher.seal(json);
        this.ws.send(bytes);
        transportTraffic.add(this.linkKind, "tx", bytes);
        return "sent";
      } catch {
        this.close();
        return "not_sent";
      }
    }
    const targetDc = this.selectWebRtcChannel(lane);
    if (!targetDc || targetDc.readyState !== "open") return "not_sent";
    const parts = splitWebRtcRpcPayload(json);
    // Avoid head-of-line deadlocking the ordered DataChannel with a large burst when SCTP buffer is already full.
    if (parts.length > 1 && (targetDc.bufferedAmount ?? 0) > DC_HIGH_WATER) {
      logger.warn(
        "link.direct",
        `webrtc ${targetDc.label} buffer saturated (${targetDc.bufferedAmount}B); refusing ${parts.length}-chunk frame pre-send`,
      );
      return "not_sent";
    }
    let chunksSent = 0;
    try {
      if (parts.length === 1) {
        targetDc.send(parts[0]!);
        transportTraffic.add(this.linkKind, "tx", parts[0]);
        return "sent";
      }
      const id = `c${++this.chunkSeq}`;
      for (let idx = 0; idx < parts.length; idx += 1) {
        const chunk = JSON.stringify({ type: "__chunk", id, idx, total: parts.length, part: parts[idx] });
        targetDc.send(chunk);
        transportTraffic.add(this.linkKind, "tx", chunk);
        chunksSent += 1;
      }
      return "sent";
    } catch (err) {
      logger.warn("link.direct", `webrtc send failed on ${targetDc.label} after ${chunksSent}/${parts.length} chunks: ${String(err)}`);
      if (targetDc === this.dc) {
        this.close();
      } else if (targetDc === this.fastDc) {
        this.fastDcConfirmed = false;
      } else if (targetDc === this.bulkDc) {
        this.bulkDcConfirmed = false;
      }
      return chunksSent > 0 ? "failed_midway" : "not_sent";
    }
  }

  private send(frame: Record<string, unknown>, lane: "fast" | "bulk" | "default" = "default"): boolean {
    return this.sendFrame(frame, lane) === "sent";
  }

  /** Streams a Blob/File directly over a dedicated ordered binary WebRTC DataChannel (`hp-put`). */
  async putFile(
    token: string,
    file: Blob,
    onProgress?: (pct: number) => void,
    opts?: { signal?: AbortSignal; openTimeoutMs?: number; idleTimeoutMs?: number; drainStallMs?: number },
  ): Promise<boolean> {
    if (this.transportKind !== "webrtc" || !this.open || this.isDegradedForFileTransfer() || opts?.signal?.aborted) return false;
    const dc = tryOpenFileDataChannel(this.pc, WEBRTC_PUT_CHANNEL);
    if (!dc || !this.pc) return false;
    const openTimeoutMs = opts?.openTimeoutMs ?? PUT_OPEN_TIMEOUT_MS, idleTimeoutMs = opts?.idleTimeoutMs ?? PUT_IDLE_TIMEOUT_MS;
    const pc = this.pc;
    this.activeFileTransfers += 1;

    return await new Promise<boolean>((resolve) => {
      let settled = false, initSent = false, uploadStarted = false;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      let unwatchPc: (() => void) | null = null;
      const bumpTimer = (ms: number) => { if (stallTimer) clearTimeout(stallTimer); stallTimer = setTimeout(() => finish(false), ms); };
      const onAbort = () => finish(false);
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.activeFileTransfers = Math.max(0, this.activeFileTransfers - 1);
        if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
        unwatchPc?.(); unwatchPc = null;
        opts?.signal?.removeEventListener("abort", onAbort);
        dc.onopen = dc.onmessage = dc.onclose = dc.onerror = null;
        try { dc.close(); } catch { /* ignore */ }
        resolve(ok);
      };
      unwatchPc = watchPeerConnectionClosed(pc, () => finish(false));
      if (settled) return;
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      bumpTimer(openTimeoutMs);

      const waitDrain = (threshold: number) => waitDcBufferedBelow(dc, threshold, {
        signal: opts?.signal, ...(opts?.drainStallMs ? { progressStallMs: opts.drainStallMs } : {}), onDrainProgress: () => bumpTimer(idleTimeoutMs),
      });

      const startUpload = async () => {
        if (uploadStarted || settled) return;
        uploadStarted = true;
        try {
          const total = Math.max(1, file.size);
          let sent = 0;
          for (let off = 0; off < file.size; off += WEBRTC_BIN_CHUNK_BYTES) {
            if (settled || dc.readyState !== "open" || opts?.signal?.aborted) return;
            const buf = await file.slice(off, Math.min(file.size, off + WEBRTC_BIN_CHUNK_BYTES)).arrayBuffer();
            while (!settled && dc.readyState === "open" && dc.bufferedAmount > DC_HIGH_WATER) {
              if (!(await waitDrain(DC_LOW_WATER))) { finish(false); return; }
            }
            if (settled || dc.readyState !== "open" || opts?.signal?.aborted) return;
            dc.send(buf); transportTraffic.add(this.linkKind, "tx", buf); bumpTimer(idleTimeoutMs);
            sent += buf.byteLength; onProgress?.(Math.min(99, Math.round((sent / total) * 100)));
          }
          // Drain queued SCTP chunks before sending `eof` so large WAN uploads never time out waiting for `done`.
          while (!settled && dc.readyState === "open" && dc.bufferedAmount > DC_LOW_WATER) {
            if (!(await waitDrain(DC_LOW_WATER))) { finish(false); return; }
          }
          if (settled || dc.readyState !== "open" || opts?.signal?.aborted) return;
          const command = JSON.stringify({ type: "eof" });
          dc.send(command); transportTraffic.add(this.linkKind, "tx", command); bumpTimer(idleTimeoutMs);
        } catch { finish(false); }
      };

      const sendPutInit = () => {
        if (initSent || settled || dc.readyState !== "open") return;
        initSent = true; bumpTimer(openTimeoutMs);
        try {
          const command = JSON.stringify({ type: "put", token });
          dc.send(command); transportTraffic.add(this.linkKind, "tx", command);
        } catch { finish(false); }
      };

      dc.onopen = sendPutInit;
      dc.onmessage = (ev) => {
        this.lastRxAt = Date.now(); transportTraffic.add(this.linkKind, "rx", ev.data);
        if (typeof ev.data !== "string") return;
        bumpTimer(idleTimeoutMs);
        try {
          const msg = JSON.parse(ev.data) as { type?: string; receivedBytes?: number };
          if (msg.type === "ready") void startUpload();
          else if (msg.type === "done") { onProgress?.(99); finish(typeof msg.receivedBytes === "number" && msg.receivedBytes === file.size); }
          else if (msg.type === "error") finish(false);
        } catch { finish(false); }
      };
      dc.onerror = () => finish(false);
      dc.onclose = () => finish(false);
      if (dc.readyState === "open") sendPutInit();
    });
  }

  /** Downloads a full file or byte range over a dedicated binary WebRTC DataChannel (`hp-get`). */
  async getFile(
    req: { token: string; path?: string; start?: number; end?: number },
    onProgress?: (loaded: number, total: number) => void,
    opts?: { signal?: AbortSignal; openTimeoutMs?: number; idleTimeoutMs?: number; onFirstByte?: () => void },
  ): Promise<{ blob: Blob; mime: string; size: number } | null> {
    if (this.transportKind !== "webrtc" || !this.open || this.isDegradedForFileTransfer() || opts?.signal?.aborted) return null;
    const dc = tryOpenFileDataChannel(this.pc, WEBRTC_GET_CHANNEL);
    if (!dc || !this.pc) return null;
    const openTimeoutMs = opts?.openTimeoutMs ?? WEBRTC_GET_FILE_OPEN_TIMEOUT_MS, idleTimeoutMs = opts?.idleTimeoutMs ?? WEBRTC_GET_FILE_IDLE_TIMEOUT_MS;
    const pc = this.pc;
    this.activeFileTransfers += 1;

    return await new Promise<{ blob: Blob; mime: string; size: number } | null>((resolve) => {
      let settled = false, cmdSent = false, gotMeta = false, firstByteNotified = false;
      let mime = "application/octet-stream", totalSize = 0, loaded = 0, rxInFlight = 0;
      let metaStart: number | null = null, metaEnd: number | null = null;
      let rxChain: Promise<void> = Promise.resolve();
      const parts: BlobPart[] = [];
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      let unwatchPc: (() => void) | null = null;

      const notifyFirstByte = () => { if (!firstByteNotified) { firstByteNotified = true; opts?.onFirstByte?.(); } };
      const bumpTimer = (ms: number) => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => { logger.warn("link.direct", `webrtc hp-get timed out after ${ms}ms on ${this.displayAddr}`); finish(null); }, ms);
      };
      const onAbort = () => finish(null);
      const finish = (out: { blob: Blob; mime: string; size: number } | null) => {
        if (settled) return;
        settled = true;
        this.activeFileTransfers = Math.max(0, this.activeFileTransfers - 1);
        if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
        unwatchPc?.(); unwatchPc = null;
        opts?.signal?.removeEventListener("abort", onAbort);
        dc.onopen = dc.onmessage = dc.onclose = dc.onerror = null;
        try { dc.close(); } catch { /* ignore */ }
        resolve(out);
      };
      unwatchPc = watchPeerConnectionClosed(pc, () => finish(null));
      if (settled) return;
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      bumpTimer(openTimeoutMs);

      const handleControl = (raw: string) => {
        if (settled) return;
        try {
          const msg = JSON.parse(raw) as { type?: string; mime?: string; size?: number; start?: number; end?: number; bytes?: number };
          if (msg.type === "meta") {
            gotMeta = true; mime = msg.mime || mime; totalSize = Number(msg.size ?? 0);
            metaStart = typeof msg.start === "number" && Number.isFinite(msg.start) ? msg.start : null;
            metaEnd = typeof msg.end === "number" && Number.isFinite(msg.end) ? msg.end : null;
            notifyFirstByte(); bumpTimer(idleTimeoutMs);
          } else if (msg.type === "eof") {
            if (!gotMeta || !isValidWebRtcGetFileTransfer({ loadedBytes: loaded, eofDeclaredBytes: msg.bytes, metaTotalSize: totalSize, metaStart, metaEnd, reqStart: req.start, reqEnd: req.end })) {
              logger.warn("link.direct", `webrtc hp-get integrity mismatch on ${this.displayAddr} (gotMeta=${gotMeta}, loaded=${loaded}, eof=${msg.bytes ?? "n/a"}, total=${totalSize})`);
              finish(null); return;
            }
            finish({ blob: new Blob(parts, { type: mime }), mime, size: totalSize || loaded });
          } else if (msg.type === "error") finish(null);
        } catch { finish(null); }
      };

      const appendBytes = (bytes: Uint8Array) => {
        if (settled) return;
        if (!gotMeta) { finish(null); return; }
        notifyFirstByte(); bumpTimer(idleTimeoutMs);
        const copy = new Uint8Array(bytes.byteLength); copy.set(bytes);
        parts.push(copy.buffer); loaded += copy.byteLength; onProgress?.(loaded, totalSize);
      };

      const sendGetCmd = () => {
        if (cmdSent || settled || dc.readyState !== "open") return;
        cmdSent = true; bumpTimer(openTimeoutMs);
        try {
          const command = JSON.stringify({ type: "get", ...req });
          dc.send(command); transportTraffic.add(this.linkKind, "tx", command);
        } catch { finish(null); }
      };

      dc.onopen = sendGetCmd;
      dc.onmessage = (ev) => {
        if (settled) return;
        this.lastRxAt = Date.now();
        transportTraffic.add(this.linkKind, "rx", ev.data);
        if (typeof ev.data === "string") {
          if (rxInFlight === 0) { handleControl(ev.data); return; }
          rxInFlight += 1;
          rxChain = rxChain.then(() => { handleControl(ev.data as string); }).finally(() => { rxInFlight = Math.max(0, rxInFlight - 1); });
          return;
        }
        const syncBytes = rawToBytesSync(ev.data);
        if (syncBytes && rxInFlight === 0) { appendBytes(syncBytes); return; }
        rxInFlight += 1;
        rxChain = rxChain
          .then(async () => {
            if (settled) return;
            const bytes = syncBytes ?? (await rawToBytes(ev.data));
            if (bytes) appendBytes(bytes); else finish(null);
          })
          .catch(() => finish(null))
          .finally(() => { rxInFlight = Math.max(0, rxInFlight - 1); });
      };
      dc.onerror = () => finish(null);
      dc.onclose = () => finish(null);
      if (dc.readyState === "open") sendGetCmd();
    });
  }

  call(method: RpcMethod, params: unknown, timeoutMs = 15_000): Promise<unknown> {
    if (!this.open) {
      return Promise.reject(new DirectError("offline", "直连已断开", false));
    }
    const id = `d${++this.seq}`;
    const startedAt = Date.now();
    const ackBudget = portalFrameAckBudgetMs(method, params, this.linkKind);
    if (ackBudget !== null) timeoutMs = Math.min(timeoutMs, ackBudget);
    const lane: "fast" | "bulk" = WEBRTC_FAST_LANE_METHODS.has(method) ? "fast" : "bulk";
    const sentAuxChannel: "fast" | "bulk" | null =
      this.transportKind === "webrtc"
        ? lane === "fast" && this.fastDcConfirmed && this.fastDc?.readyState === "open"
          ? "fast"
          : lane === "bulk" && this.bulkDcConfirmed && this.bulkDc?.readyState === "open"
            ? "bulk"
            : null
        : null;
    return new Promise((resolve, reject) => {
      let dueAt = startedAt + timeoutMs;
      let wakeExtended = false;
      const entry: Pending = {
        resolve,
        reject,
        timer: 0 as unknown as ReturnType<typeof setTimeout>,
        startedAt,
        method,
        wakeExtended: false,
      };
      const onTimeout = () => {
        if (this.pending.get(id) !== entry) return;
        // A later receipt supersedes this one. Its short deadline says nothing
        // about socket health. Keep the ordinary ping and input watchdogs intact.
        if (ackBudget !== null) {
          this.pending.delete(id);
          reject(new DirectError("timeout", "画面确认超时", true));
          return;
        }
        const firedAt = Date.now();
        if (directRpcTimeoutVerdict({ firedAt, dueAt, wakeExtended }) === "extend_wake_grace") {
          const overrunS = Math.max(1, Math.round((firedAt - dueAt) / 1000));
          wakeExtended = true;
          entry.wakeExtended = true;
          dueAt = firedAt + DIRECT_RPC_WAKE_GRACE_MS;
          logger.info(
            "link.direct",
            `${method} timer delayed by ${overrunS}s on ${this.displayAddr} (timers throttled); granting ${DIRECT_RPC_WAKE_GRACE_MS}ms wake grace`,
          );
          this.sendPing(false);
          entry.timer = setTimeout(onTimeout, DIRECT_RPC_WAKE_GRACE_MS);
          return;
        }
        this.pending.delete(id);
        const timerThrottled = wakeExtended;
        if (timerThrottled && this.linkKind === "local") {
          reject(new DirectError("timeout", "直连请求超时", true, true));
          this.sendPing(false);
          return;
        }
        if (sentAuxChannel === "fast") {
          this.fastDcConfirmed = false;
        } else if (sentAuxChannel === "bulk") {
          this.bulkDcConfirmed = false;
        }
        const isWebRtc = this.transportKind === "webrtc";
        const buffered = this.getBufferedAmount();
        if (
          shouldSkipWebRtcStallPenaltyForLongRpc({
            transportKind: this.transportKind,
            method,
            dcOpen: this.dc?.readyState === "open",
            burstProbeTimedOut: this.burstProbeTimedOut,
            missedPongs: this.missedPongs,
            bufferedBytes: buffered,
            udpLossRate: this.udpLossRate,
            startedAt,
            firedAt,
            lastBidirectionalRxAt: this.lastBidirectionalRxAt,
            lastRealBidirectionalRxAt: this.lastRealBidirectionalRxAt,
            lastPongAt: this.lastPongAt,
            lastIceStatsAt: this.lastIceStatsAt,
            iceRttMs: this.iceRttMs,
          })
        ) {
          logger.info(
            "link.direct",
            `long backend RPC ${method} timed out on healthy ${this.displayAddr} (iceRtt=${formatOptionalMs(this.iceRttMs)}, appRtt=${formatOptionalMs(this.rttMs)}, loss=${(this.udpLossRate * 100).toFixed(1)}%, buf=${buffered}B); bypassing reads until liveness pong confirms`,
          );
          if (!timerThrottled) this.readTimeoutPendingProbe = true;
          reject(new DirectError("timeout", "直连请求超时", true, timerThrottled || undefined));
          // Never clear an already in-flight pongTimer so staggered 3s read timeouts cannot stall missedPongs eviction.
          if (!this.pongTimer && !this.pongGraceTimer) this.sendPing(true);
          return;
        }
        if (
          shouldSkipWsStallPenaltyForLongRpc({
            transportKind: this.transportKind,
            linkKind: this.linkKind,
            method,
            wsOpen: this.open,
            missedPongs: this.missedPongs,
            bufferedBytes: buffered,
            startedAt,
            firedAt,
            lastBidirectionalRxAt: this.lastBidirectionalRxAt,
            lastRealBidirectionalRxAt: this.lastRealBidirectionalRxAt,
            lastPongAt: this.lastPongAt,
          })
        ) {
          logger.info(
            "link.direct",
            `long backend RPC ${method} timed out on healthy ${this.displayAddr} (${this.linkKind}, appRtt=${formatOptionalMs(this.rttMs)}, buf=${buffered}B); keeping direct link open and probing liveness`,
          );
          reject(new DirectError("timeout", "直连请求超时", true, timerThrottled || undefined));
          // On local loopback, use a non-urgent ping so repeated slow reads never keep resetting an in-flight pongTimer.
          this.sendPing(this.linkKind !== "local");
          return;
        }
        if (
          shouldDeferLocalLongRpcEvictionToPing({
            transportKind: this.transportKind,
            linkKind: this.linkKind,
            method,
            wsOpen: this.open,
            missedPongs: this.missedPongs,
            bufferedBytes: buffered,
            hasProvenBidirectional: this.lastPongAt > 0 || this.lastRealBidirectionalRxAt > 0,
          })
        ) {
          logger.info(
            "link.direct",
            `long backend RPC ${method} timed out on open ${this.displayAddr} (local, missedPongs=${this.missedPongs}, buf=${buffered}B); deferring teardown to ping/pong watchdog`,
          );
          reject(new DirectError("timeout", "直连请求超时", true, timerThrottled || undefined));
          this.sendPing(false);
          return;
        }
        const isWanUdp = isWanUdpDirectLinkKind(this.linkKind, this.transportKind);
        this.consecutiveTimeouts += 1;
        this.slowRpcCount += 1;
        this.lastSlowRpcAt = firedAt;
        if (isWanUdp && !timerThrottled) this.readTimeoutPendingProbe = true;
        const staleBidirectional = !timerThrottled && firedAt - this.lastBidirectionalRxAt > (isWanUdp ? WEBRTC_BIDIRECTIONAL_STALE_MS : WS_BIDIRECTIONAL_STALE_MS);
        const { deferNativeUdpToPong, shouldEvict } = evaluateDirectRpcTimeoutEviction({
          linkKind: this.linkKind, wsOpen: this.open, isWanUdp, isInteractiveFast: WEBRTC_INTERACTIVE_INPUT_METHODS.has(method),
          bufferedBytes: buffered, missedPongs: this.missedPongs, consecutiveTimeouts: this.consecutiveTimeouts,
          timeoutEvictLimit: TIMEOUT_EVICT_LIMIT, webrtcCongestedBytes: WEBRTC_CONGESTED_BYTES,
          staleBidirectional, startedAt, firedAt, lastPongAt: this.lastPongAt,
          lastBidirectionalRxAt: this.lastBidirectionalRxAt, lastRealBidirectionalRxAt: this.lastRealBidirectionalRxAt,
        });
        reject(new DirectError("timeout", "直连请求超时", true, timerThrottled || undefined));
        if (shouldEvict) {
          logger.warn("link.direct", `evicting stalled direct link on ${this.displayAddr} (${method} timed out, timeouts=${this.consecutiveTimeouts}, buf=${buffered}B)`);
          this.evictForStall("evict");
        } else {
          if (deferNativeUdpToPong) logger.info("link.direct", `deferring native-udp-p2p eviction on slow backend RPC ${method} (${this.displayAddr}, buf=${buffered}B, missedPongs=${this.missedPongs}); probing liveness`);
          if (!this.pongTimer && !this.pongGraceTimer) this.sendPing(isWanUdp);
        }
      };
      entry.timer = setTimeout(onTimeout, timeoutMs);
      this.pending.set(id, entry);
      const status = this.sendFrame({ type: "rpc", id, to: this.to, method, params }, lane);
      if (status !== "sent") {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new DirectError("offline", "直连已断开", status === "failed_midway"));
      }
    });
  }

  subscribe(id: string, stream: StreamKind, params: unknown): boolean {
    const lane = stream === "terminal" ? "fast" : "bulk";
    return this.send({ type: "stream_subscribe", id, to: this.to, stream, params }, lane);
  }

  unsubscribe(id: string): void {
    this.send({ type: "stream_unsubscribe", id, to: this.to }, "fast");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pingTimer);
    if (this.initPingTimer) {
      clearTimeout(this.initPingTimer);
      this.initPingTimer = null;
    }
    if (this.statsTimer) {
      clearTimeout(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.qualityTimer) {
      clearInterval(this.qualityTimer);
      this.qualityTimer = null;
    }
    this.clearPongTimers();
    for (const w of this.pongWaiters.splice(0)) w(null);
    this.partials.clear();
    this.partialsBytes = 0;
    this.droppedPartialIds.clear();
    this.binPartials.clear();
    if (this.ws) {
      this.ws.onopen = this.ws.onmessage = this.ws.onclose = this.ws.onerror = null;
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }
    if (this.portalDc) {
      this.portalDc.onopen = this.portalDc.onmessage = this.portalDc.onclose = this.portalDc.onerror = null;
      try {
        this.portalDc.close();
      } catch {
        // ignore
      }
    }
    if (this.fastDc) {
      this.fastDc.onopen = this.fastDc.onmessage = this.fastDc.onclose = this.fastDc.onerror = null;
      try {
        this.fastDc.close();
      } catch {
        // ignore
      }
    }
    if (this.bulkDc) {
      this.bulkDc.onopen = this.bulkDc.onmessage = this.bulkDc.onclose = this.bulkDc.onerror = null;
      try {
        this.bulkDc.close();
      } catch {
        // ignore
      }
    }
    if (this.dc) {
      this.dc.onopen = this.dc.onmessage = this.dc.onclose = this.dc.onerror = null;
      try {
        this.dc.close();
      } catch {
        // ignore
      }
    }
    if (this.pc) {
      this.pc.onicecandidate =
        this.pc.onicegatheringstatechange =
        this.pc.onconnectionstatechange =
        this.pc.oniceconnectionstatechange =
          null;
      try {
        this.pc.close();
      } catch {
        // ignore
      }
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new DirectError("offline", "直连断开了", true));
    }
    this.pending.clear();
    this.handlers.onClose(this);
  }
}

/**
 * Log level for a failed direct-link attempt. The same unreachable LAN / VPN candidate used to log
 * `direct attempt #1..#33 failed: native tunnel unavailable` at `warn` every backoff tick. Warn once for a
 * new failure (first attempt, or the error text changed); identical repeats are `debug`.
 */
export function directFailureLogLevel(fails: number, errMsg: string, prevErr: string | null): "warn" | "debug" {
  if (fails <= 1) return "warn";
  const norm = (m: string | null) => (m ?? "").replace(/\d+(?:\.\d+)?\s*ms\b/g, "").trim();
  return norm(errMsg) === norm(prevErr) ? "debug" : "warn";
}

export interface RpcRouteInput {
  linkOpen: boolean;
  relayReady: boolean;
  /** `direct.offer` / `webrtc.offer` must go through the relay (they set the link up). */
  signalingMethod: boolean;
  /** Bulk upload on WebRTC, congested or degraded link: prefer the relay when it is there. */
  preferRelay: boolean;
}

/**
 * Where an RPC goes. An open direct link (above all the `127.0.0.1` loopback one) carries calls
 * even while the public relay is reconnecting; the relay is only preferred when it is actually up.
 */
export function chooseRpcRoute(i: RpcRouteInput): "direct" | "relay" {
  if (!i.linkOpen) return "relay";
  if (i.signalingMethod) return "relay";
  if (i.preferRelay && i.relayReady) return "relay";
  return "direct";
}

/**
 * Whether a "host offline" from the relay should tear the direct link down. A loopback link to this
 * computer proves the host is alive on its own (it has its own ping/pong), so a relay-side flap of
 * hostd's socket must not kill it.
 */
export function shouldCloseDirectOnRelayHostOffline(link: { open: boolean; linkKind: DirectLinkKind } | null | undefined): boolean {
  if (!link) return false;
  return !(link.open && link.linkKind === "local");
}

/**
 * Whether an active direct link should be preserved when the Relay reports the host offline.
 * Loopback (`local`) links always survive while open; remote direct links (`lan-p2p`, `vpn-p2p`,
 * `webrtc-p2p`) survive when independently verified healthy (`isHealthyForRelayIndependence()`).
 */
export function shouldPreserveVerifiedDirectOnRelayHostOffline(
  link: { open: boolean; linkKind: DirectLinkKind; healthy: boolean } | null | undefined,
): boolean {
  return Boolean(link?.open && (link.linkKind === "local" || link.healthy));
}

