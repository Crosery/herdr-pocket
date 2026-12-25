/**
 * Desktop WebRTC Routing, Candidate-Pair Stats Extraction & Hairpin Backoff Helpers.
 *
 * Delegates policy math to `@herdr-pocket/protocol` (`webrtcRouting.ts`) so Desktop and Mobile
 * enforce identical proxy-hairpin detection, Portal eligibility, and backoff invariants while
 * keeping `direct.ts` and `relay.ts` below their file-size ratchet ceilings.
 */
import {
  WEBRTC_PORTAL_MAX_BUFFERED_BYTES,
  buildDirectTransportLadder,
  classifyDirectRouteKind,
  computeHairpinBackoffMs,
  evaluatePortalWebRtcEligibility,
  formatDirectRouteLabel,
  isPrivateOrNonPublicIp,
  isProxyHairpinEvictReason,
  normalizeIpLiteral,
  type DirectTransportRouteKind,
  type RpcMethod,
  type StreamKind,
  type WebRtcProxyHairpinInput,
  type WebRtcProxyHairpinVerdict,
} from "@herdr-pocket/protocol";
export {
  buildDirectTransportLadder,
  classifyDirectRouteKind,
  formatDirectRouteLabel,
  type DirectTransportRouteKind,
};

export interface SelectedCandidatePairSnapshot {
  localCandidateType: string | null;
  remoteCandidateType: string | null;
  localIp: string | null;
  remoteIp: string | null;
  localSummary: string;
  remoteSummary: string;
  iceRttMs: number | null;
  bytesSent: number;
  bytesReceived: number;
  requestsSent?: number;
  responsesReceived?: number;
  packetsSent?: number;
  packetsLost?: number;
}

/** Masks public IPv4/IPv6 candidate addresses (including IPv4-mapped IPv6) for privacy-safe logs. */
export function maskCandidateAddress(raw: string): string {
  const h = raw.trim();
  if (!h || isPrivateOrNonPublicIp(h)) return h;
  const norm = normalizeIpLiteral(h);
  const v4 = /^(\d+\.\d+)\.\d+\.\d+$/.exec(norm);
  if (v4) return `${v4[1]}.x.x`;
  if (norm.includes(":")) return `${norm.split(":").slice(0, 2).join(":")}:xxxx`;
  return norm;
}

function formatCandidateSummary(cand?: Record<string, unknown>): string {
  if (!cand) return "unknown";
  const addr = maskCandidateAddress(String(cand.address ?? cand.ip ?? "?"));
  const port = cand.port !== undefined ? `:${cand.port}` : "";
  return `${String(cand.candidateType ?? "?")} ${String(cand.protocol ?? "udp")} ${addr}${port}`;
}

function readOptionalString(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

/**
 * Extracts the selected/nominated ICE candidate pair (including raw in-memory local/remote IPs
 * for proxy-hairpin detection and privacy-masked summaries for logs) from an `RTCStatsReport`.
 */
export function extractSelectedCandidatePair(report: {
  forEach: (cb: (stat: unknown) => void) => void;
}): SelectedCandidatePairSnapshot | null {
  let selectedPair: Record<string, unknown> | null = null;
  const locals = new Map<string, Record<string, unknown>>();
  const remotes = new Map<string, Record<string, unknown>>();
  report.forEach((rawStat: unknown) => {
    const s = rawStat as Record<string, unknown>;
    if (s.type === "local-candidate" && typeof s.id === "string") locals.set(s.id, s);
    else if (s.type === "remote-candidate" && typeof s.id === "string") remotes.set(s.id, s);
    else if (s.type === "candidate-pair") {
      if (s.nominated || s.selected) selectedPair = s;
      else if (!selectedPair && s.state === "succeeded") selectedPair = s;
    }
  });
  if (!selectedPair) return null;
  const pair = selectedPair as Record<string, unknown>;
  const loc = typeof pair.localCandidateId === "string" ? locals.get(pair.localCandidateId) : undefined;
  const rem = typeof pair.remoteCandidateId === "string" ? remotes.get(pair.remoteCandidateId) : undefined;
  const rttSec = typeof pair.currentRoundTripTime === "number" ? pair.currentRoundTripTime : null;
  const iceRttMs = rttSec !== null && Number.isFinite(rttSec) && rttSec >= 0 ? Math.round(rttSec * 1000) : null;
  return {
    localCandidateType: readOptionalString(loc?.candidateType),
    remoteCandidateType: readOptionalString(rem?.candidateType),
    localIp: readOptionalString(loc?.address ?? loc?.ip),
    remoteIp: readOptionalString(rem?.address ?? rem?.ip),
    localSummary: formatCandidateSummary(loc),
    remoteSummary: formatCandidateSummary(rem),
    iceRttMs,
    bytesSent: typeof pair.bytesSent === "number" ? pair.bytesSent : 0,
    bytesReceived: typeof pair.bytesReceived === "number" ? pair.bytesReceived : 0,
    requestsSent: typeof pair.requestsSent === "number" ? pair.requestsSent : undefined,
    responsesReceived: typeof pair.responsesReceived === "number" ? pair.responsesReceived : undefined,
    packetsSent: typeof pair.packetsSent === "number" ? pair.packetsSent : undefined,
    packetsLost: typeof pair.packetsLost === "number" ? pair.packetsLost : undefined,
  };
}

export interface PortalWebRtcPolicyInput {
  open: boolean;
  burstProbeTimedOut: boolean;
  udpLossRate: number;
  rttMs: number | null;
  relayRttMs?: number | null;
  relayHealthy?: boolean;
  consecutiveTimeouts?: number;
  bufferedAmount?: number;
  hairpin?: WebRtcProxyHairpinInput | WebRtcProxyHairpinVerdict;
}

export interface DirectStreamPolicyInput extends PortalWebRtcPolicyInput {
  stream: StreamKind;
  transportKind: "ws" | "webrtc";
  streamProbePassed: boolean;
  degradedForInteractive: boolean;
}

/**
 * Portal video media streams (`hp-portal`) prefer healthy WebRTC P2P when not hairpinned,
 * low UDP loss (`<2%`), and within the Relay-aware Portal RTT budget.
 */
export function canPortalUseWebRtc(input: PortalWebRtcPolicyInput): boolean {
  return evaluatePortalWebRtcEligibility({
    ...input,
    maxBufferedBytes: WEBRTC_PORTAL_MAX_BUFFERED_BYTES,
  }).eligible;
}

/** Decides whether a stream subscription should use a DirectLink instead of Relay. */
export function canStreamUseDirectTransport(input: DirectStreamPolicyInput): boolean {
  if (!input.open) return false;
  if (input.transportKind !== "webrtc") return true;
  if (input.stream === "portal") return canPortalUseWebRtc(input);
  return input.streamProbePassed && !input.degradedForInteractive;
}

/** Minimum cooldown (ms) after direct failure, stall eviction, or portal nudge before Portal may reprobe P2P. */
export const PORTAL_DIRECT_REPROBE_COOLDOWN_MS = 15_000;

export interface PortalDirectNudgeInput {
  now: number;
  hasOpenDirect: boolean;
  busy: boolean;
  nextAllowedAt: number;
  lastFailAt: number;
  lastStallEvictAt: number;
  lastPortalNudgeAt: number;
  cooldownMs?: number;
  hairpinBlockedUntil?: number;
}

/** Decides whether opening a Portal viewport may politely reprobe P2P ahead of long background backoff. */
export function shouldNudgeDirectForPortal(input: PortalDirectNudgeInput): boolean {
  if (input.hasOpenDirect || input.busy) return false;
  if (input.nextAllowedAt === Infinity) return false;
  if (input.hairpinBlockedUntil && input.now < input.hairpinBlockedUntil) return false;
  const cooldownMs = input.cooldownMs ?? PORTAL_DIRECT_REPROBE_COOLDOWN_MS;
  const lastBlockedAt = Math.max(input.lastFailAt, input.lastStallEvictAt, input.lastPortalNudgeAt);
  if (lastBlockedAt > 0 && input.now - lastBlockedAt < cooldownMs) return false;
  return true;
}

export const WEBRTC_STALL_BACKOFF_STEPS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
] as const;

/** Maximum stall backoff (5 min) for a WebRTC link that proved healthy traffic or 0%-loss sampled jitter. */
export const DIRECT_STALL_BACKOFF_MAX_MS = 5 * 60_000;
/** Minimum timeout (ms) granted when failing a standard RPC over from direct link to Relay. */
export const RELAY_FAILOVER_MIN_TIMEOUT_MS = 12_000;
/** Minimum timeout (ms) granted when failing a heavy server RPC over to Relay. */
export const RELAY_FAILOVER_LONG_RPC_MIN_TIMEOUT_MS = 20_000;

/** Computes the Relay failover timeout budget after a direct RPC fails without starving remote calls. */
export function computeRelayFailoverTimeoutMs(
  opts: {
    method: RpcMethod;
    requestedTimeoutMs: number;
    directElapsedMs: number;
    timerThrottled: boolean;
  },
  isLongServerMethod: (method: RpcMethod) => boolean,
  wakeGraceMs: number,
): number {
  const minFailoverMs = isLongServerMethod(opts.method)
    ? RELAY_FAILOVER_LONG_RPC_MIN_TIMEOUT_MS
    : RELAY_FAILOVER_MIN_TIMEOUT_MS;
  if (opts.timerThrottled) {
    return Math.max(minFailoverMs, Math.min(opts.requestedTimeoutMs, wakeGraceMs));
  }
  const remaining = opts.requestedTimeoutMs - Math.round(opts.directElapsedMs);
  return Math.max(minFailoverMs, Math.min(opts.requestedTimeoutMs, remaining));
}

/** Exponential cooldown after standard WebRTC stall evictions: 60s -> 5m -> 15m -> 30m. */
export function webrtcStallBackoffMs(evictions: number): number {
  const idx = Math.max(0, Math.min(WEBRTC_STALL_BACKOFF_STEPS_MS.length - 1, Math.floor(evictions) - 1));
  return WEBRTC_STALL_BACKOFF_STEPS_MS[idx]!;
}

export interface WebRtcStallEvictionBackoffInput {
  nextEvictions: number;
  hasProvenHealthyTraffic: boolean;
  lastEvictReason: string | null;
  udpLossRate: number;
  rttMs: number | null;
  lastBurstProbeP95Ms?: number | null;
}

/**
 * Computes WebRTC stall backoff duration (ms) on eviction:
 * - Confirmed proxy-hairpin routes always enter `300s -> 900s -> 1800s` (`computeHairpinBackoffMs`).
 * - Otherwise preserves 0%-loss sampled jitter 300s capping and standard stall backoff ladder.
 */
export function computeWebRtcStallEvictionBackoffMs(input: WebRtcStallEvictionBackoffInput): number {
  if (isProxyHairpinEvictReason(input.lastEvictReason)) {
    return computeHairpinBackoffMs(input.nextEvictions);
  }
  const rawBackoffMs = webrtcStallBackoffMs(input.nextEvictions);
  const hasValidRttSample =
    (input.rttMs !== null && Number.isFinite(input.rttMs) && input.rttMs > 0) ||
    (input.lastBurstProbeP95Ms != null &&
      Number.isFinite(input.lastBurstProbeP95Ms) &&
      input.lastBurstProbeP95Ms > 0);
  const isZeroLossSampledBurstProbe =
    input.lastEvictReason === "burst-probe-failed" &&
    input.udpLossRate === 0 &&
    hasValidRttSample;
  const shouldCap =
    (input.hasProvenHealthyTraffic && input.lastEvictReason !== "burst-probe-failed") ||
    isZeroLossSampledBurstProbe;
  return shouldCap ? Math.min(rawBackoffMs, DIRECT_STALL_BACKOFF_MAX_MS) : rawBackoffMs;
}
