/**
 * Shared WebRTC P2P Routing, Proxy-Hairpin Circuit Breaker, and Fast-Failover Policy SSOT.
 *
 * Shared by both Desktop and Mobile clients so routing decisions, overseas proxy-hairpin
 * detection, Portal P2P eligibility, and safe read RPC fast-failover never drift across clients.
 */

/** Minimum RTT (ms) for identical public `srflx` endpoints to classify as an overseas proxy hairpin. */
export const WEBRTC_PROXY_HAIRPIN_MIN_RTT_MS = 100;
/** Minimum P2P-to-Relay RTT ratio triggering `far_slower_than_relay` hairpin protection. */
export const WEBRTC_PROXY_HAIRPIN_RELAY_RATIO = 3;
/** Absolute P2P RTT floor (ms) before `far_slower_than_relay` fires so domestic P2P (35–90ms) stays allowed. */
export const WEBRTC_PROXY_HAIRPIN_RELAY_FLOOR_MS = 120;

/** Interactive RTT threshold floor (ms) when a healthy Relay RTT is known. */
export const WEBRTC_INTERACTIVE_RTT_FLOOR_WITH_RELAY_MS = 90;
/** Fallback interactive RTT threshold (ms) when Relay RTT is unavailable. */
export const WEBRTC_INTERACTIVE_RTT_NO_RELAY_FALLBACK_MS = 250;
/** Relay RTT multiplier applied when computing the interactive WebRTC RTT ceiling. */
export const WEBRTC_INTERACTIVE_RTT_RELAY_MULTIPLIER = 2.2;

/** Portal media P2P RTT floor (ms) when a healthy Relay is connected. */
export const WEBRTC_PORTAL_MAX_RTT_WITH_RELAY_MS = 150;
/** Hard Portal media P2P RTT ceiling (ms), also used when Relay RTT is unknown/offline. */
export const WEBRTC_PORTAL_MAX_RTT_DEFAULT_MS = 250;
/** Maximum Portal P2P-to-Relay RTT ratio when Relay is healthy. */
export const WEBRTC_PORTAL_MAX_RELAY_RATIO = 3.5;
/** UDP packet loss ceiling (`>= 2%`) above which Portal must not route over WebRTC P2P. */
export const WEBRTC_PORTAL_MAX_UDP_LOSS_RATE = 0.02;
/** Default DataChannel send-buffer ceiling (bytes) for Portal WebRTC eligibility. */
export const WEBRTC_PORTAL_MAX_BUFFERED_BYTES = 64 * 1024;

/** Upper bound (ms) for safe idempotent read RPCs over WebRTC when Relay is connected (kills 8–20s hangs). */
export const WEBRTC_READ_FAILOVER_WITH_RELAY_MS = 3_000;

/** Base cooldown (300s) after detecting a proxy-hairpin WebRTC route (eliminates 60s thrash loops). */
export const WEBRTC_HAIRPIN_BACKOFF_BASE_MS = 300_000;
/** Progressive cooldown steps for repeated proxy-hairpin evictions: 300s -> 900s -> 1800s. */
export const WEBRTC_HAIRPIN_BACKOFF_STEPS_MS = [
  WEBRTC_HAIRPIN_BACKOFF_BASE_MS,
  WEBRTC_HAIRPIN_BACKOFF_BASE_MS * 3,
  WEBRTC_HAIRPIN_BACKOFF_BASE_MS * 6,
] as const;

/** Gentle progressive cooldown steps (15s -> 30s -> 60s -> 180s) for non-hairpin transient jitter/stalls. */
export const WEBRTC_TRANSIENT_BACKOFF_STEPS_MS = [15_000, 30_000, 60_000, 180_000] as const;
/** Minimum consecutive timeouts (or total probe timeouts) before classifying a WebRTC link as lossy/stalled. */
export const WEBRTC_BURST_PROBE_MIN_FAILURES_TO_REJECT = 2;
/** Default high-water send buffer cap (2 MiB) for dedicated bulk file-transfer DataChannels (`hp-get` / `hp-put`). */
export const WEBRTC_FILE_TRANSFER_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

/** Safe idempotent read RPCs eligible for bounded fast failover (`<= 3s`) over WebRTC when Relay is ready. */
const SAFE_READ_METHODS = [
  "host.info", "host.metrics", "host.quotas", "host.usage",
  "accounts.list", "agents.list", "spaces.list", "terminal.read",
  "session.events", "session.children", "sessions.list", "sessions.search", "sessions.read", "sessions.usage",
  "harness.icons", "herdr.layout", "herdr.doc.get",
  "agent.ports", "agent.runtime", "agent.process.detail", "palette.search",
  "files.list", "files.read", "files.readChunk", "files.search", "folders.list",
  "agent.commands", "agent.usage", "agent.models", "harness.models", "agent.btw",
  "git.status", "git.diff", "git.log",
  "tools.check", "tools.updateStatus",
  "portal.list", "portal.frame", "portal.fileTicket", "portal.dirList", "portal.bundleHtml",
  "browser.status", "browser.net", "skill.status", "restore.list", "restore.settings.get",
] as const;
export const WEBRTC_SAFE_READ_FAILOVER_RPCS: ReadonlySet<typeof SAFE_READ_METHODS[number]> = new Set(SAFE_READ_METHODS);
const safeReads: ReadonlySet<string> = WEBRTC_SAFE_READ_FAILOVER_RPCS;

export type WebRtcProxyHairpinReason = "same_public_srflx_high_rtt" | "far_slower_than_relay";

export interface WebRtcProxyHairpinInput {
  localCandidateType?: string | null;
  remoteCandidateType?: string | null;
  localIp?: string | null;
  remoteIp?: string | null;
  iceRttMs?: number | null;
  appRttMs?: number | null;
  relayRttMs?: number | null;
}

export interface WebRtcProxyHairpinVerdict {
  isHairpin: boolean;
  reason?: WebRtcProxyHairpinReason;
  effectiveRttMs: number | null;
}

export interface PortalWebRtcEligibilityInput {
  open: boolean;
  burstProbeTimedOut: boolean;
  udpLossRate: number;
  rttMs: number | null;
  relayRttMs?: number | null;
  relayHealthy?: boolean;
  consecutiveTimeouts?: number;
  bufferedAmount?: number;
  maxBufferedBytes?: number;
  hairpin?: WebRtcProxyHairpinInput | WebRtcProxyHairpinVerdict;
}

export type PortalWebRtcRejectReason =
  | "closed"
  | "burst_probe_timed_out"
  | "consecutive_timeouts"
  | "buffered_congested"
  | "udp_loss_too_high"
  | "missing_rtt"
  | "proxy_hairpin"
  | "rtt_exceeds_portal_budget";

export interface PortalWebRtcEligibilityResult {
  eligible: boolean;
  reason?: PortalWebRtcRejectReason;
  maxRttMs: number;
  hairpin: WebRtcProxyHairpinVerdict;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/;

function parseIpv4Octets(s: string): [number, number, number, number] | null {
  const m = IPV4_RE.exec(s);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]);
  return a <= 255 && b <= 255 && c <= 255 && d <= 255 ? [a, b, c, d] : null;
}

function parseIpv6Groups(ip: string): number[] | null {
  const parts = ip.split("::");
  if (parts.length > 2) return null;
  const parseSide = (side: string, allowV4Tail: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (allowV4Tail && i === tokens.length - 1 && tok.includes(".")) {
        const oct = parseIpv4Octets(tok);
        if (!oct) return null;
        out.push((oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3]);
        continue;
      }
      if (!HEX_GROUP_RE.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };
  const left = parseSide(parts[0]!, parts.length === 1);
  const right = parts.length === 2 ? parseSide(parts[1]!, true) : [];
  if (!left || !right) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Canonicalizes IPv4/IPv6 candidate literals: strips brackets/zone IDs, unwraps IPv4-mapped IPv6
 * (both dotted `::ffff:a.b.c.d` and hex `::ffff:hhhh:hhhh` / expanded forms) into dotted IPv4,
 * and collapses expanded IPv6 loopback (`0:...:1`) / unspecified (`0:...:0`) & hex groups.
 */
export function normalizeIpLiteral(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const stripped = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const zoneIdx = stripped.indexOf("%");
  const clean = zoneIdx >= 0 ? stripped.slice(0, zoneIdx) : stripped;
  if (!clean) return "";
  const oct = parseIpv4Octets(clean);
  if (oct) return `${oct[0]}.${oct[1]}.${oct[2]}.${oct[3]}`;
  if (clean.includes(":")) {
    const g = parseIpv6Groups(clean);
    if (!g) return clean;
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
    }
    if (g.every((v) => v === 0)) return "::";
    if (g.slice(0, 7).every((v) => v === 0) && g[7] === 1) return "::1";
    return g.map((v) => v.toString(16)).join(":");
  }
  return clean;
}

function isPositiveFinite(v: number | null | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

/**
 * Returns true for empty, non-IP, loopback, link-local, RFC 1918, CGNAT/mesh (`100.64.0.0/10`),
 * Fake-IP TUN (`198.18.0.0/15`), multicast, or IPv6 ULA/link-local/unspecified addresses.
 * Prevents LAN/same-NAT private addresses from ever false-triggering public `srflx` hairpin checks.
 */
export function isPrivateOrNonPublicIp(rawIp: string | null | undefined): boolean {
  const ip = normalizeIpLiteral(rawIp);
  if (!ip || ip === "?" || ip.endsWith(".local")) return true;
  const oct = parseIpv4Octets(ip);
  if (oct) {
    const [a, b] = oct;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (ip.includes(":")) {
    if (ip === "::" || ip === "::1") return true;
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    const head = g[0]!;
    if ((head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80 || (head & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

/** Computes the interactive WebRTC RTT ceiling from Relay RTT (`max(90ms, round(relayRtt * 2.2))`, or `250ms` offline). */
export function computeInteractiveRttThresholdMs(relayRttMs?: number | null): number {
  if (isPositiveFinite(relayRttMs)) {
    return Math.max(
      WEBRTC_INTERACTIVE_RTT_FLOOR_WITH_RELAY_MS,
      Math.round(relayRttMs * WEBRTC_INTERACTIVE_RTT_RELAY_MULTIPLIER),
    );
  }
  return WEBRTC_INTERACTIVE_RTT_NO_RELAY_FALLBACK_MS;
}

/**
 * Detects an overseas proxy-hairpinned WebRTC path while keeping genuine domestic P2P (35–90ms)
 * and LAN (`<10ms`) links untouched.
 */
export function detectWebRtcProxyHairpin(input: WebRtcProxyHairpinInput): WebRtcProxyHairpinVerdict {
  const ice = isPositiveFinite(input.iceRttMs) ? input.iceRttMs : null;
  const app = isPositiveFinite(input.appRttMs) ? input.appRttMs : null;
  // When transport-layer ICE RTT itself is already well below the overseas hairpin floor (<100ms),
  // trust ICE RTT for topological hairpin classification so a transient JS event-loop stall on
  // `appRttMs` never falsely bans a direct domestic/LAN P2P route for 300s -> 1800s.
  const effectiveRttMs =
    ice !== null && app !== null
      ? ice < WEBRTC_PROXY_HAIRPIN_MIN_RTT_MS
        ? ice
        : Math.max(ice, app)
      : (ice ?? app);

  const localType = typeof input.localCandidateType === "string" ? input.localCandidateType.trim().toLowerCase() : "";
  const remoteType = typeof input.remoteCandidateType === "string" ? input.remoteCandidateType.trim().toLowerCase() : "";
  const localIp = normalizeIpLiteral(input.localIp);
  const remoteIp = normalizeIpLiteral(input.remoteIp);

  if (
    localType === "srflx" &&
    remoteType === "srflx" &&
    localIp.length > 0 &&
    localIp === remoteIp &&
    !isPrivateOrNonPublicIp(localIp) &&
    effectiveRttMs !== null &&
    effectiveRttMs >= WEBRTC_PROXY_HAIRPIN_MIN_RTT_MS
  ) {
    return { isHairpin: true, reason: "same_public_srflx_high_rtt", effectiveRttMs };
  }

  if (isPositiveFinite(input.relayRttMs) && effectiveRttMs !== null) {
    const slowThresholdMs = Math.max(
      WEBRTC_PROXY_HAIRPIN_RELAY_FLOOR_MS,
      Math.round(input.relayRttMs * WEBRTC_PROXY_HAIRPIN_RELAY_RATIO),
    );
    if (effectiveRttMs >= slowThresholdMs) {
      return { isHairpin: true, reason: "far_slower_than_relay", effectiveRttMs };
    }
  }

  return { isHairpin: false, effectiveRttMs };
}

function resolveHairpinVerdict(input: PortalWebRtcEligibilityInput): WebRtcProxyHairpinVerdict {
  const h = input.hairpin;
  if (h && "isHairpin" in h && typeof h.isHairpin === "boolean") return h;
  const raw = h as WebRtcProxyHairpinInput | undefined;
  return detectWebRtcProxyHairpin({
    ...raw,
    appRttMs: raw?.appRttMs ?? input.rttMs,
    relayRttMs: input.relayHealthy === false ? null : (raw?.relayRttMs ?? input.relayRttMs),
  });
}

/**
 * Evaluates whether a WebRTC P2P link may carry Portal video media:
 * blocks proxy hairpins, `>=2%` UDP loss, and RTT above `min(250, max(150, relayRtt * 3.5))`
 * when Relay is healthy, while keeping healthy domestic P2P (35–100ms, 0% loss) off low-BW Relay.
 */
export function evaluatePortalWebRtcEligibility(input: PortalWebRtcEligibilityInput): PortalWebRtcEligibilityResult {
  const relayHealthy = input.relayHealthy !== false;
  const maxRttMs =
    relayHealthy && isPositiveFinite(input.relayRttMs)
      ? Math.min(
          WEBRTC_PORTAL_MAX_RTT_DEFAULT_MS,
          Math.max(WEBRTC_PORTAL_MAX_RTT_WITH_RELAY_MS, Math.round(input.relayRttMs * WEBRTC_PORTAL_MAX_RELAY_RATIO)),
        )
      : WEBRTC_PORTAL_MAX_RTT_DEFAULT_MS;
  const hairpin = resolveHairpinVerdict(input);
  const maxBuf = input.maxBufferedBytes ?? WEBRTC_PORTAL_MAX_BUFFERED_BYTES;

  if (!input.open) return { eligible: false, reason: "closed", maxRttMs, hairpin };
  if (input.burstProbeTimedOut) return { eligible: false, reason: "burst_probe_timed_out", maxRttMs, hairpin };
  if ((input.consecutiveTimeouts ?? 0) > 0) return { eligible: false, reason: "consecutive_timeouts", maxRttMs, hairpin };
  if ((input.bufferedAmount ?? 0) > maxBuf) return { eligible: false, reason: "buffered_congested", maxRttMs, hairpin };
  if (!Number.isFinite(input.udpLossRate) || input.udpLossRate < 0 || input.udpLossRate >= WEBRTC_PORTAL_MAX_UDP_LOSS_RATE) {
    return { eligible: false, reason: "udp_loss_too_high", maxRttMs, hairpin };
  }
  if (!isPositiveFinite(input.rttMs)) return { eligible: false, reason: "missing_rtt", maxRttMs, hairpin };
  if (relayHealthy && hairpin.isHairpin) return { eligible: false, reason: "proxy_hairpin", maxRttMs, hairpin };
  if (input.rttMs > maxRttMs) return { eligible: false, reason: "rtt_exceeds_portal_budget", maxRttMs, hairpin };
  return { eligible: true, maxRttMs, hairpin };
}

/**
 * Bounds WebRTC timeout for safe idempotent read RPCs to `<= 3s` when Relay is ready;
 * returns `0` (immediate Relay bypass) when WebRTC is degraded or proxy-hairpinned.
 */
export function resolveReadRpcWebRtcTimeoutMs(
  method: string,
  requestedMs: number,
  relayReady: boolean,
  degraded: boolean,
): number {
  const safeRequested = Number.isFinite(requestedMs) && requestedMs > 0 ? requestedMs : 0;
  if (!relayReady) return safeRequested;
  if (!safeReads.has(method)) return safeRequested;
  if (degraded) return 0;
  return Math.min(safeRequested, WEBRTC_READ_FAILOVER_WITH_RELAY_MS);
}

/** Progressive cooldown for proxy-hairpin evictions: `300s -> 900s -> 1800s` (capped at 1800s). */
export function computeHairpinBackoffMs(consecutiveHairpinCount: number): number {
  const count = Number.isFinite(consecutiveHairpinCount) ? Math.floor(consecutiveHairpinCount) : 1;
  const idx = Math.max(0, Math.min(WEBRTC_HAIRPIN_BACKOFF_STEPS_MS.length - 1, count - 1));
  return WEBRTC_HAIRPIN_BACKOFF_STEPS_MS[idx]!;
}

/** True when a DirectLink eviction reason corresponds to proxy-hairpin circuit breaking. */
export function isProxyHairpinEvictReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && reason.startsWith("proxy-hairpin");
}

/**
 * Computes WebRTC reconnect cooldown:
 * - Confirmed proxy-hairpin evictions keep the strict `300s -> 900s -> 1800s` circuit breaker.
 * - Non-hairpin transient jitter/timeout evictions use a gentle `15s -> 30s -> 60s -> 180s` ladder
 *   so a single network hiccup never strands P2P behind Relay for 5–30 minutes.
 */
export function computeTransientWebRtcBackoffMs(
  consecutiveFailures: number,
  opts?: { reason?: string | null; isHairpin?: boolean },
): number {
  if (opts?.isHairpin || isProxyHairpinEvictReason(opts?.reason)) {
    return computeHairpinBackoffMs(consecutiveFailures);
  }
  const count = Number.isFinite(consecutiveFailures) ? Math.floor(consecutiveFailures) : 1;
  const idx = Math.max(0, Math.min(WEBRTC_TRANSIENT_BACKOFF_STEPS_MS.length - 1, count - 1));
  return WEBRTC_TRANSIENT_BACKOFF_STEPS_MS[idx]!;
}

export interface WebRtcBurstProbeEvalInput {
  /** Per-ping RTT samples in ms (`null` or non-positive/non-finite denotes a ping timeout). */
  samples: readonly (number | null | undefined)[];
  relayRttMs?: number | null;
  relayHealthy?: boolean;
  hairpin?: WebRtcProxyHairpinInput | WebRtcProxyHairpinVerdict;
  consecutiveFailures?: number;
}

export type WebRtcBurstProbeRejectReason = "no_samples" | "burst_loss" | "proxy_hairpin" | "rtt_too_high";

export interface WebRtcBurstProbeEvalResult {
  healthy: boolean;
  transientJitter: boolean;
  successCount: number;
  timeoutCount: number;
  maxConsecutiveTimeouts: number;
  rawLossRate: number;
  effectiveLossRate: number;
  p95RttMs: number | null;
  hairpin: WebRtcProxyHairpinVerdict;
  reason?: WebRtcBurstProbeRejectReason;
  backoffMs?: number;
}

/**
 * Jitter-tolerant burst health probe evaluator shared by Desktop & Mobile clients:
 * - A single isolated timeout (`timeoutCount === 1`) followed/surrounded by healthy replies
 *   (`successCount >= 2` and `maxConsecutiveTimeouts === 1`) is treated as transient startup/radio
 *   jitter (`effectiveLossRate = 0`, `transientJitter = true`) instead of banning P2P at `loss=33.3%`.
 * - Two or more timeouts, consecutive timeouts, or confirmed proxy-hairpin routes are rejected cleanly.
 */
export function evaluateWebRtcBurstProbe(input: WebRtcBurstProbeEvalInput): WebRtcBurstProbeEvalResult {
  const total = input.samples.length;
  const okRtts: number[] = [];
  let timeoutCount = 0;
  let curConsec = 0;
  let maxConsecutiveTimeouts = 0;
  for (const s of input.samples) {
    if (isPositiveFinite(s)) {
      okRtts.push(s);
      curConsec = 0;
    } else {
      timeoutCount += 1;
      curConsec += 1;
      if (curConsec > maxConsecutiveTimeouts) maxConsecutiveTimeouts = curConsec;
    }
  }
  const successCount = okRtts.length;
  const rawLossRate = total > 0 ? timeoutCount / total : 1;
  okRtts.sort((a, b) => a - b);
  const p95RttMs =
    successCount > 0 ? okRtts[Math.min(successCount - 1, Math.floor((successCount - 1) * 0.95))]! : null;
  const relayHealthy = input.relayHealthy !== false;
  const rawHairpin = input.hairpin;
  const hairpin: WebRtcProxyHairpinVerdict =
    rawHairpin && "isHairpin" in rawHairpin && typeof rawHairpin.isHairpin === "boolean"
      ? rawHairpin
      : detectWebRtcProxyHairpin({
          ...(rawHairpin as WebRtcProxyHairpinInput | undefined),
          appRttMs: (rawHairpin as WebRtcProxyHairpinInput | undefined)?.appRttMs ?? p95RttMs,
          relayRttMs: relayHealthy ? ((rawHairpin as WebRtcProxyHairpinInput | undefined)?.relayRttMs ?? input.relayRttMs) : null,
        });

  if (total === 0 || successCount === 0) {
    return {
      healthy: false,
      transientJitter: false,
      successCount,
      timeoutCount,
      maxConsecutiveTimeouts,
      rawLossRate,
      effectiveLossRate: 1,
      p95RttMs,
      hairpin,
      reason: total === 0 ? "no_samples" : "burst_loss",
      backoffMs: computeTransientWebRtcBackoffMs(input.consecutiveFailures ?? 1),
    };
  }

  const singleIsolatedJitter =
    timeoutCount === 1 &&
    successCount >= 2 &&
    maxConsecutiveTimeouts < WEBRTC_BURST_PROBE_MIN_FAILURES_TO_REJECT;
  const effectiveLossRate = singleIsolatedJitter ? 0 : rawLossRate;

  if (relayHealthy && hairpin.isHairpin) {
    return {
      healthy: false,
      transientJitter: singleIsolatedJitter,
      successCount,
      timeoutCount,
      maxConsecutiveTimeouts,
      rawLossRate,
      effectiveLossRate,
      p95RttMs,
      hairpin,
      reason: "proxy_hairpin",
      backoffMs: computeHairpinBackoffMs(input.consecutiveFailures ?? 1),
    };
  }

  if (timeoutCount >= WEBRTC_BURST_PROBE_MIN_FAILURES_TO_REJECT || maxConsecutiveTimeouts >= WEBRTC_BURST_PROBE_MIN_FAILURES_TO_REJECT) {
    return {
      healthy: false,
      transientJitter: false,
      successCount,
      timeoutCount,
      maxConsecutiveTimeouts,
      rawLossRate,
      effectiveLossRate,
      p95RttMs,
      hairpin,
      reason: "burst_loss",
      backoffMs: computeTransientWebRtcBackoffMs(input.consecutiveFailures ?? 1),
    };
  }

  const interactiveCeiling = computeInteractiveRttThresholdMs(relayHealthy ? input.relayRttMs : null);
  if (p95RttMs !== null && p95RttMs > interactiveCeiling && relayHealthy) {
    return {
      healthy: false,
      transientJitter: singleIsolatedJitter,
      successCount,
      timeoutCount,
      maxConsecutiveTimeouts,
      rawLossRate,
      effectiveLossRate,
      p95RttMs,
      hairpin,
      reason: "rtt_too_high",
      backoffMs: computeTransientWebRtcBackoffMs(input.consecutiveFailures ?? 1),
    };
  }

  return {
    healthy: true,
    transientJitter: singleIsolatedJitter,
    successCount,
    timeoutCount,
    maxConsecutiveTimeouts,
    rawLossRate,
    effectiveLossRate,
    p95RttMs,
    hairpin,
  };
}

export interface WebRtcFileTransferEligibilityInput {
  open: boolean;
  relayHealthy?: boolean;
  consecutiveTimeouts?: number;
  bufferedAmount?: number;
  maxBufferedBytes?: number;
  hairpin?: WebRtcProxyHairpinInput | WebRtcProxyHairpinVerdict;
}

export type WebRtcFileTransferRejectReason =
  | "closed"
  | "proxy_hairpin"
  | "consecutive_timeouts"
  | "buffered_congested";

export interface WebRtcFileTransferEligibilityResult {
  eligible: boolean;
  reason?: WebRtcFileTransferRejectReason;
  hairpin: WebRtcProxyHairpinVerdict;
}

/**
 * Evaluates whether a WebRTC P2P connection should serve bulk file transfers (`hp-get` / `hp-put`).
 * Keeps P2P file transfer active through mild interactive RTT jitter or a single isolated ping blip,
 * rejecting only closed links, confirmed overseas proxy hairpins, repeated consecutive timeouts, or
 * wedged send buffers.
 */
export function evaluateWebRtcFileTransferEligibility(
  input: WebRtcFileTransferEligibilityInput,
): WebRtcFileTransferEligibilityResult {
  const relayHealthy = input.relayHealthy !== false;
  const rawH = input.hairpin;
  const hairpin: WebRtcProxyHairpinVerdict =
    rawH && "isHairpin" in rawH && typeof rawH.isHairpin === "boolean"
      ? rawH
      : detectWebRtcProxyHairpin({
          ...(rawH as WebRtcProxyHairpinInput | undefined),
          relayRttMs: relayHealthy ? (rawH as WebRtcProxyHairpinInput | undefined)?.relayRttMs : null,
        });
  if (!input.open) return { eligible: false, reason: "closed", hairpin };
  if (relayHealthy && hairpin.isHairpin) return { eligible: false, reason: "proxy_hairpin", hairpin };
  if ((input.consecutiveTimeouts ?? 0) >= WEBRTC_BURST_PROBE_MIN_FAILURES_TO_REJECT) {
    return { eligible: false, reason: "consecutive_timeouts", hairpin };
  }
  const maxBuf = input.maxBufferedBytes ?? WEBRTC_FILE_TRANSFER_MAX_BUFFERED_BYTES;
  if ((input.bufferedAmount ?? 0) > maxBuf) {
    return { eligible: false, reason: "buffered_congested", hairpin };
  }
  return { eligible: true, hairpin };
}
