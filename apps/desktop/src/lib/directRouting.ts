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
  type RpcError,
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

/** Consecutive `far_slower_than_relay` samples required on a proven-healthy link before hairpin eviction. */
export const WEBRTC_HAIRPIN_HEALTHY_CONFIRM_SAMPLES = 2;
/** Poll cadence (ms) for checking WebRTC DataChannel `bufferedAmount` drain progress during `putFile`. */
export const WEBRTC_DC_DRAIN_POLL_MS = 15;
/** Max consecutive silence (ms) with zero `bufferedAmount` decrease before declaring `hp-put` stalled. */
export const WEBRTC_DC_PROGRESS_STALL_MS = 10_000;
/** Hard wall-clock ceiling (ms) for a single `waitDcBufferedBelow` drain wait even under slow drip. */
export const WEBRTC_DC_MAX_WAIT_MS = 45_000;

export interface WaitDcBufferedBelowOptions {
  signal?: AbortSignal;
  pollMs?: number;
  progressStallMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  onDrainProgress?: (bufferedAmount: number) => void;
}

/**
 * Progress-aware WebRTC DataChannel backpressure wait (`dc.bufferedAmount <= threshold`).
 * Replaces the legacy 2s hard timer that blindly resolved while saturated (triggering browser SCTP
 * `OperationError` aborts on WAN uploads): resets its stall timer whenever `bufferedAmount` decreases,
 * returns `true` only once drained `<= threshold`, and returns `false` on close/abort/stall.
 */
export async function waitDcBufferedBelow(
  dc: RTCDataChannel,
  threshold: number,
  opts?: WaitDcBufferedBelowOptions,
): Promise<boolean> {
  if (dc.readyState !== "open" || opts?.signal?.aborted) return false;
  if (dc.bufferedAmount <= threshold) return true;
  const pollMs = Math.max(1, opts?.pollMs ?? WEBRTC_DC_DRAIN_POLL_MS);
  const progressStallMs = Math.max(pollMs, opts?.progressStallMs ?? WEBRTC_DC_PROGRESS_STALL_MS);
  const maxWaitMs = Math.max(progressStallMs, opts?.maxWaitMs ?? WEBRTC_DC_MAX_WAIT_MS);
  const nowFn = opts?.now ?? Date.now;
  try {
    dc.bufferedAmountLowThreshold = threshold;
  } catch {
    // ignore in minimal shims
  }
  return await new Promise<boolean>((resolve) => {
    let done = false;
    const startedAt = nowFn();
    let lastProgressAt = startedAt;
    let minSeenBuffered = dc.bufferedAmount;

    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      dc.removeEventListener?.("bufferedamountlow", check);
      dc.removeEventListener?.("close", onFail);
      dc.removeEventListener?.("error", onFail);
      opts?.signal?.removeEventListener("abort", onFail);
      resolve(ok);
    };
    const onFail = () => finish(false);
    const check = () => {
      if (dc.readyState !== "open" || opts?.signal?.aborted) {
        finish(false);
        return;
      }
      const cur = dc.bufferedAmount;
      if (cur <= threshold) {
        opts?.onDrainProgress?.(cur);
        finish(true);
        return;
      }
      const now = nowFn();
      if (cur < minSeenBuffered) {
        minSeenBuffered = cur;
        lastProgressAt = now;
        opts?.onDrainProgress?.(cur);
      }
      if (now - lastProgressAt >= progressStallMs || now - startedAt >= maxWaitMs) {
        finish(false);
      }
    };

    dc.addEventListener?.("bufferedamountlow", check);
    dc.addEventListener?.("close", onFail);
    dc.addEventListener?.("error", onFail);
    opts?.signal?.addEventListener("abort", onFail, { once: true });
    const poll = setInterval(check, pollMs);
    (poll as { unref?: () => void }).unref?.();
  });
}

export interface WebRtcGetFileIntegrityInput {
  loadedBytes: number;
  eofDeclaredBytes?: number;
  metaTotalSize: number;
  metaStart: number | null;
  metaEnd: number | null;
  reqStart?: number;
  reqEnd?: number;
}

/**
 * Validates byte completeness of a WebRTC `hp-get` transfer on `eof` so dropped Blob frames or
 * premature EOFs never silently return truncated/empty files instead of falling back to Relay.
 */
export function isValidWebRtcGetFileTransfer(input: WebRtcGetFileIntegrityInput): boolean {
  if (
    typeof input.eofDeclaredBytes === "number" &&
    Number.isFinite(input.eofDeclaredBytes) &&
    input.eofDeclaredBytes >= 0
  ) {
    return input.loadedBytes === input.eofDeclaredBytes;
  }
  if (input.metaStart !== null && input.metaEnd !== null && input.metaEnd >= input.metaStart) {
    return input.loadedBytes === input.metaEnd - input.metaStart + 1;
  }
  if (input.reqStart === undefined && input.reqEnd === undefined && input.metaTotalSize > 0) {
    return input.loadedBytes === input.metaTotalSize;
  }
  return true;
}

export interface WebRtcHairpinEscalationInput {
  verdict: WebRtcProxyHairpinVerdict;
  provenHealthyTraffic: boolean;
  activeFileTransfers: number;
  iceRttMs: number | null;
  prevConsecutiveFarSlower: number;
}

/** Computes per-ping deadline (ms) for a WebRTC burst probe sample using locked floor/ceiling bounds. */
export function resolveBurstProbePingTimeoutMs(opts: {
  relayRttMs?: number | null;
  initialUnproven: boolean;
  initialMinMs: number;
  minMs: number;
  maxMs: number;
  defaultMs: number;
  relayMultiplier: number;
}): number {
  const floor = opts.initialUnproven ? opts.initialMinMs : opts.minMs;
  if (opts.relayRttMs && opts.relayRttMs > 0) {
    return Math.max(floor, Math.min(opts.maxMs, Math.round(opts.relayRttMs * opts.relayMultiplier)));
  }
  return opts.defaultMs;
}

/**
 * Guards against single-ping JS/queuing jitter or active bulk file-transfer bufferbloat falsely
 * triggering `far_slower_than_relay` hairpin eviction & 300s bans, while preserving instant
 * eviction for structural `same_public_srflx_high_rtt` and unproven overseas proxy routes.
 */
export function evaluateWebRtcHairpinEscalation(input: WebRtcHairpinEscalationInput): {
  shouldEvict: boolean;
  reason: string | null;
  nextConsecutiveFarSlower: number;
} {
  if (!input.verdict.isHairpin) {
    return { shouldEvict: false, reason: null, nextConsecutiveFarSlower: 0 };
  }
  const reason = input.verdict.reason ?? "far_slower_than_relay";
  if (reason === "same_public_srflx_high_rtt") {
    return { shouldEvict: true, reason, nextConsecutiveFarSlower: 0 };
  }
  if (input.activeFileTransfers > 0) {
    return { shouldEvict: false, reason: null, nextConsecutiveFarSlower: 0 };
  }
  if (input.iceRttMs !== null && Number.isFinite(input.iceRttMs) && input.iceRttMs > 0 && input.iceRttMs < 100) {
    return { shouldEvict: false, reason: null, nextConsecutiveFarSlower: 0 };
  }
  if (!input.provenHealthyTraffic) {
    return { shouldEvict: true, reason, nextConsecutiveFarSlower: 0 };
  }
  const next = input.prevConsecutiveFarSlower + 1;
  if (next >= WEBRTC_HAIRPIN_HEALTHY_CONFIRM_SAMPLES) {
    return { shouldEvict: true, reason, nextConsecutiveFarSlower: next };
  }
  return { shouldEvict: false, reason: null, nextConsecutiveFarSlower: next };
}

/** Long-horizon backoff for persistently unreachable remote LAN/VPN hosts (5s..30m); resets on network online or host reconnect. */
export const REMOTE_DIRECT_BACKOFF_STEPS_MS = [
  5_000, 10_000, 20_000, 40_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000,
] as const;

/** Backoff between failed direct-link attempts: local loopback retries rapidly (200ms..5s), remote peers back off gently (5s..60s). */
export function directRetryBackoffMs(fails: number, isLocal: boolean): number {
  const step = Math.max(0, Math.min(5, Math.floor(fails) - 1));
  return Math.min(isLocal ? 5_000 : 60_000, (isLocal ? 200 : 5_000) * 2 ** step);
}

/** Long-horizon remote direct probe backoff (5s -> 10s -> 20s -> 40s -> 60s -> 2m -> 5m -> 10m -> 15m -> 30m). */
export function remoteDirectRetryBackoffMs(fails: number): number {
  const idx = Math.max(0, Math.min(REMOTE_DIRECT_BACKOFF_STEPS_MS.length - 1, Math.floor(fails) - 1));
  return REMOTE_DIRECT_BACKOFF_STEPS_MS[idx]!;
}

const KNOWN_DIRECT_RPC_CODES = new Set<RpcError["code"]>([
  "unauthorized", "forbidden", "not_found", "offline", "timeout", "bad_request", "unsupported", "internal",
]);

/** Aggregates racer errors from `DirectLink.open`'s `Promise.any` into a single `{ code, message }` summary. */
export function summarizeDirectOpenErrorPayload(
  errors: readonly unknown[],
  labels?: readonly string[],
): { code: RpcError["code"]; message: string } {
  const parts: string[] = [];
  const seen = new Set<string>();
  let fallbackCancelled: string | null = null;
  let chosenCode: RpcError["code"] | null = null;
  for (let i = 0; i < errors.length; i += 1) {
    const err = errors[i];
    let code: RpcError["code"] | null = null;
    if (err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "string") {
      const candidate = (err as { code: string }).code as RpcError["code"];
      if (KNOWN_DIRECT_RPC_CODES.has(candidate)) code = candidate;
    }
    if (code && (chosenCode === null || (chosenCode === "offline" && code !== "offline"))) chosenCode = code;
    const rawMsg = (err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "")).trim();
    if (!rawMsg) continue;
    if (rawMsg === "cancelled") { fallbackCancelled ??= rawMsg; continue; }
    const label = labels?.[i]?.trim();
    const alreadyLabeled = !label || rawMsg.toLowerCase().includes(label.toLowerCase()) || (label.toLowerCase() === "webrtc" && /datachannel/i.test(rawMsg));
    const formatted = alreadyLabeled ? rawMsg : `${label}: ${rawMsg}`;
    if (!seen.has(formatted)) { seen.add(formatted); parts.push(formatted); }
  }
  return { code: chosenCode ?? "offline", message: parts.length > 0 ? parts.join("; ") : (fallbackCancelled ?? "无法直连这台电脑") };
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

/**
 * Watches an `RTCPeerConnection` for `"failed"` / `"closed"` transitions so dynamic file
 * DataChannels (`hp-get` / `hp-put`) fail fast into HTTP/Relay fallback instead of waiting
 * 6-20s for a silent channel open/idle timeout when the underlying ICE path drops.
 */
export function watchPeerConnectionClosed(
  pc: Pick<RTCPeerConnection, "connectionState" | "iceConnectionState"> & {
    addEventListener?: RTCPeerConnection["addEventListener"];
    removeEventListener?: RTCPeerConnection["removeEventListener"];
  },
  onClosed: () => void,
): () => void {
  const isDead = () =>
    pc.connectionState === "closed" ||
    pc.connectionState === "failed" ||
    pc.iceConnectionState === "closed" ||
    pc.iceConnectionState === "failed";
  if (isDead()) {
    onClosed();
    return () => {};
  }
  const check = () => {
    if (isDead()) onClosed();
  };
  pc.addEventListener?.("connectionstatechange", check);
  pc.addEventListener?.("iceconnectionstatechange", check);
  return () => {
    pc.removeEventListener?.("connectionstatechange", check);
    pc.removeEventListener?.("iceconnectionstatechange", check);
  };
}

/**
 * Safely opens an ordered binary DataChannel (`hp-get`/`hp-put`) on an `RTCPeerConnection`,
 * returning `null` instead of throwing `InvalidStateError` when the peer connection closed
 * in the race window between `open` check and `createDataChannel`.
 */
export function tryOpenFileDataChannel(
  pc: RTCPeerConnection | null | undefined,
  label: string,
): RTCDataChannel | null {
  if (!pc || pc.connectionState === "closed" || pc.connectionState === "failed") return null;
  if (pc.iceConnectionState === "closed" || pc.iceConnectionState === "failed") return null;
  try {
    const dc = pc.createDataChannel(label, { ordered: true });
    dc.binaryType = "arraybuffer";
    return dc;
  } catch {
    return null;
  }
}

export {
  DIRECT_SESSION_FAILOVER_COOLDOWN_MS,
  DIRECT_SESSION_RPC_FAST_TIMEOUT_MS,
  DIRECT_VS_RELAY_RTT_MIN_FLOOR_MS,
  DIRECT_VS_RELAY_RTT_MULTIPLIER,
  DirectRelayPreferenceTracker,
  FAST_SESSION_BIND_RETRY_DELAYS_MS,
  MAX_DIRECT_PREFERENCE_ENTRIES,
  MAX_SESSION_CURSOR_TRACKERS,
  SESSION_STREAM_CATCHUP_LIMIT,
  SESSION_STREAM_CATCHUP_WAKE_MIN_GAP_MS,
  SessionStreamCursorTracker,
  computeFastSessionBindRetryDelayMs,
  extractSessionResyncParams,
  isDirectRttWorseThanRelay,
  isWanP2pDirectLink,
  planClientSessionCatchup,
  resolveSessionControlDirectTimeoutMs,
  shouldTriggerInstantSessionFailoverOnTimeout,
  type ClientSessionCatchupPlan,
  type SessionCatchupPage,
  type SessionStreamCursor,
} from "./sessionSyncRouting";
