/**
 * Desktop Native Anti-TUN Direct Transport Orchestration (`directNativeP2p.ts`).
 *
 * Extracted from `direct.ts` so `direct.ts` stays within its file-size ratchet ceiling while
 * coordinating the smart connection priority ladder:
 *   1. `local` (`127.0.0.1`)
 *   2. `lan-p2p` / `vpn-p2p` (`100.64.0.0/10`) / `mapped-tcp-p2p` (router-mapped TCP via `IP_BOUND_IF`)
 *   3. `native-udp-p2p` (Desktop Rust physical-NIC STUN + 10-wave symmetric NAT UDP hole punch)
 *   4. `webrtc-p2p` (fallback for browsers / mobile)
 *   5. `relay` (guaranteed fallback)
 */
import {
  DIRECT_LAN_PREFERENCE_GRACE_MS,
  DIRECT_TRANSPORT_ROUTE_PRIORITY,
  DIRECT_UDP_CIPHER_AES256GCM,
  buildDirectTransportLadder,
  classifyDirectRouteKind,
  formatDirectRouteLabel,
  isCgnatVpnDirectHost,
  normalizeStunUrlList,
  planFirstBatchDirectRace,
  sanitizeDirectEndpoints,
  sanitizeDirectUdpEndpoints,
  selectWebRtcStunUrls,
  type DirectEndpoint,
  type DirectOffer,
  type DirectRoutePreference,
  type DirectTransportRouteKind,
  type DirectUdpPunchParams,
  type DirectUdpPunchResult,
} from "@herdr-pocket/protocol";
import { native, type DirectTunnelInfo } from "./native";
import {
  DirectFastReprobeScheduler,
  computeNetworkFingerprint,
  desktopRouteMemory,
  detectNetworkTopologyHints,
  nextFastDirectReprobeDelayMs,
  routeKeyForEndpoint,
  shouldSwitchRouteWithHysteresis,
  type NetworkTopologyHints,
} from "./routeMemory";

export {
  DirectFastReprobeScheduler,
  buildDirectTransportLadder,
  classifyDirectRouteKind,
  computeNetworkFingerprint,
  desktopRouteMemory,
  detectNetworkTopologyHints,
  formatDirectRouteLabel,
  nextFastDirectReprobeDelayMs,
  routeKeyForEndpoint,
  shouldSwitchRouteWithHysteresis,
};

/** Stagger (ms) before starting native UDP hole punching when LAN/VPN/mapped TCP candidates exist. */
export const NATIVE_UDP_STAGGER_AFTER_TCP_MS = 180;
/** Stagger (ms) before starting WebRTC signaling when only TCP candidates are racing. */
export const WEBRTC_STAGGER_AFTER_TCP_MS = 350;
/** Stagger (ms) before starting WebRTC fallback when native Anti-TUN UDP hole punching is racing (prevents 1s proxy-hairpin WebRTC preemption). */
export const WEBRTC_FALLBACK_AFTER_NATIVE_UDP_MS = 2_200;
export const WEBRTC_STAGGER_AFTER_UDP_MS = WEBRTC_FALLBACK_AFTER_NATIVE_UDP_MS;
/** Hard wall-clock ceiling (ms) for a full `DirectLink.open` race across native TCP/UDP + WebRTC. */
export const DIRECT_OPEN_TOTAL_BUDGET_MS = 8_500;
/** Byte length of the random hex nonce sent in `direct.udp_punch` RPC handshakes. */
const UDP_PUNCH_NONCE_BYTES = 16;

export type UdpPunchSignaler = (params: DirectUdpPunchParams) => Promise<DirectUdpPunchResult>;

/** Merges, filters by `DirectRoutePreference`, and ranks all direct TCP endpoints via 7-day `RouteMemory`. */
export function prepareOfferTcpEndpoints(
  offer: DirectOffer | null | undefined,
  opts?: { hostId?: string; fingerprint?: string; preference?: DirectRoutePreference; topology?: NetworkTopologyHints },
): DirectEndpoint[] {
  if (!offer) return [];
  const raw = sanitizeDirectEndpoints(offer.endpoints, offer.addrs, offer.port);
  if (!opts?.hostId && !opts?.preference) return raw;
  return desktopRouteMemory.rankEndpoints(opts.hostId ?? "default", opts.fingerprint ?? "default", raw, {
    preference: opts.preference,
    topology: opts.topology,
  });
}

/** Computes the WebRTC start stagger so native mapped-TCP and Anti-TUN UDP win before proxy-hairpinned WebRTC. */
export function computeWebRtcStaggerMs(hasTcpCandidates: boolean, hasNativeUdpRacer: boolean): number {
  if (hasNativeUdpRacer) return WEBRTC_FALLBACK_AFTER_NATIVE_UDP_MS;
  if (hasTcpCandidates) return WEBRTC_STAGGER_AFTER_TCP_MS;
  return 0;
}

/** True when Desktop native Anti-TUN UDP hole punching is available for this offer. */
export function canRunNativeUdpPunch(
  offer: DirectOffer | null | undefined,
  opts: { hasNative: boolean; hasSignalUdpPunch: boolean; preferLoopback: boolean; httpsBrowser: boolean },
): boolean {
  if (opts.preferLoopback || opts.httpsBrowser || !opts.hasNative || !opts.hasSignalUdpPunch) return false;
  return Boolean(offer?.udpPunch && offer.udpPunch.port > 0 && offer.udpPunch.sessionToken);
}

/**
 * Returns the HTTP-capable direct endpoint (`{ addr, port }`) for file upload/preview/Portal HTTP traffic.
 * Strictly returns `null` for single-connection `native-udp-p2p` bridges, `webrtc`, or invalid ports so
 * HTTP fetches never hit a single-connection local UDP bridge and hang.
 */
export function resolveDirectHttpEndpoint(
  link: { open: boolean; transportKind: string; linkKind: string; addr: string; port: number } | null | undefined,
): { addr: string; port: number } | null {
  if (!link?.open) return null;
  if (link.transportKind === "webrtc" || link.linkKind === "webrtc-p2p" || link.linkKind === "native-udp-p2p") {
    return null;
  }
  if (!link.addr || !Number.isInteger(link.port) || link.port <= 0) return null;
  return { addr: link.addr, port: link.port };
}

/** Legacy stall backoff ladder preserved for backward-compatible direct policy callers. */
export const NATIVE_UDP_STALL_BACKOFF_STEPS_MS = [60_000, 300_000, 600_000] as const;

/** Progressive rapid recovery ladder (ms) for transient `native-udp-p2p` stalls (`15s -> 45s -> 120s`, capped at 120s). */
export const NATIVE_UDP_TRANSIENT_STALL_BACKOFF_STEPS_MS = [15_000, 45_000, 120_000] as const;

/** Minimum sustained healthy duration (ms) on `native-udp-p2p` before resetting stall escalation back to step 1 (`15s`). */
export const NATIVE_UDP_STABLE_RESET_MS = 30_000;
/** Max age (ms) of a recent heartbeat pong proving the UDP transport itself is alive while peer hostd RPCs are slow. */
export const NATIVE_UDP_PING_FRESH_MAX_AGE_MS = 10_000;
/** Window (ms) within which repeated stall evictions indicate sustained hostd-load churn rather than a one-off spike. */
export const NATIVE_UDP_CHURN_WINDOW_MS = 3 * 60_000;
/** Minimum sustained healthy duration (ms) required to reset backoff escalation after recent stall-eviction churn. */
export const NATIVE_UDP_CHURN_RESET_DURATION_MS = 5 * 60_000;

export interface NativeUdpSlowRpcDeferInput {
  linkKind: string;
  wsOpen: boolean;
  bufferedBytes: number;
  missedPongs: number;
  staleBidirectional: boolean;
  startedAt: number;
  firedAt: number;
  lastPongAt: number;
  lastRealBidirectionalRxAt: number;
}

/**
 * Distinguishes peer `hostd` high-load RPC slowness from a dead `native-udp-p2p` transport tunnel.
 * When `bufferedBytes === 0` (zero send congestion), `missedPongs === 0` (heartbeat intact),
 * bidirectional traffic is not stale, and either a fresh pong (`<= NATIVE_UDP_PING_FRESH_MAX_AGE_MS`)
 * or real bidirectional reply arrived since RPC dispatch, defer teardown to the dedicated
 * ping/pong watchdog instead of immediately evicting and oscillating connect-evict-connect.
 */
export function shouldDeferNativeUdpRpcEvictionToPong(input: NativeUdpSlowRpcDeferInput): boolean {
  if (input.linkKind !== "native-udp-p2p") return false;
  if (!input.wsOpen || input.staleBidirectional) return false;
  if (input.bufferedBytes !== 0 || input.missedPongs > 0) return false;
  const freshPong = input.lastPongAt > 0 && input.firedAt - input.lastPongAt <= NATIVE_UDP_PING_FRESH_MAX_AGE_MS;
  const freshReplySinceStart =
    input.lastRealBidirectionalRxAt > 0 && input.lastRealBidirectionalRxAt >= input.startedAt;
  return freshPong || freshReplySinceStart;
}

/** Computes legacy cooldown duration (ms) for suppressing a stalled `native-udp-p2p` tunnel. */
export function computeNativeUdpStallBackoffMs(evictions: number): number {
  const idx = Math.max(0, Math.min(NATIVE_UDP_STALL_BACKOFF_STEPS_MS.length - 1, Math.floor(evictions) - 1));
  return NATIVE_UDP_STALL_BACKOFF_STEPS_MS[idx]!;
}

export interface NativeUdpTransientStallBackoffInput {
  evictions: number;
  connectedDurationMs?: number;
  hasProvenHealthyTraffic?: boolean;
  /** Elapsed ms since the previous stall eviction on this host; prevents 30s connect-evict oscillation under sustained hostd load. */
  recentStallEvictGapMs?: number;
}

/**
 * Computes rapid progressive cooldown (`15s -> 45s -> 120s`, cap `120s`) for transient
 * `native-udp-p2p` stall evictions so a brief host CPU spike never traps Remote Desktop on Relay
 * for 5–10 minutes. Resets escalation back to `15s` when the tunnel already sustained healthy
 * traffic (`>= NATIVE_UDP_STABLE_RESET_MS`, or `>= NATIVE_UDP_CHURN_RESET_DURATION_MS` when
 * recent churn occurred within `NATIVE_UDP_CHURN_WINDOW_MS`).
 */
export function computeNativeUdpTransientStallBackoffMs(
  input: NativeUdpTransientStallBackoffInput,
): { backoffMs: number; effectiveEvictions: number } {
  const inRecentChurn =
    typeof input.recentStallEvictGapMs === "number" &&
    Number.isFinite(input.recentStallEvictGapMs) &&
    input.recentStallEvictGapMs >= 0 &&
    input.recentStallEvictGapMs < NATIVE_UDP_CHURN_WINDOW_MS;
  const requiredStableMs = inRecentChurn ? NATIVE_UDP_CHURN_RESET_DURATION_MS : NATIVE_UDP_STABLE_RESET_MS;
  const stableReset =
    Boolean(input.hasProvenHealthyTraffic) &&
    typeof input.connectedDurationMs === "number" &&
    input.connectedDurationMs >= requiredStableMs;
  const effectiveEvictions = stableReset ? 1 : Math.max(1, Math.floor(input.evictions));
  const idx = Math.min(NATIVE_UDP_TRANSIENT_STALL_BACKOFF_STEPS_MS.length - 1, effectiveEvictions - 1);
  return { backoffMs: NATIVE_UDP_TRANSIENT_STALL_BACKOFF_STEPS_MS[idx]!, effectiveEvictions };
}

/**
 * True when opening/expanding a Remote Desktop Portal or regaining focus/network may reset
 * transient `native-udp-p2p` stall backoff while keeping strict proxy-hairpin WebRTC cooldowns intact.
 */
export function shouldResetNativeUdpBackoffOnRecovery(opts: {
  hairpinBlockedUntil?: number;
  nativeUdpBlockedUntil?: number;
  now?: number;
}): boolean {
  const now = opts.now ?? Date.now();
  if (opts.hairpinBlockedUntil && now < opts.hairpinBlockedUntil) return false;
  return Boolean(opts.nativeUdpBlockedUntil && now < opts.nativeUdpBlockedUntil);
}

/** True when a host's native UDP stall cooldown should suppress ONLY `native-udp-p2p` (allowing WebRTC P2P / LAN TCP). */
export function shouldSuppressNativeUdpForStall(nativeUdpBlockedUntil: number | undefined, now = Date.now()): boolean {
  return Boolean(nativeUdpBlockedUntil && now < nativeUdpBlockedUntil);
}

/** True when a direct link rides an internet UDP tunnel (`webrtc-p2p` or `native-udp-p2p`) requiring WAN heartbeat & <=3s failover. */
export function isWanUdpDirectLinkKind(linkKind: DirectTransportRouteKind | string, transportKind: "ws" | "webrtc"): boolean {
  return transportKind === "webrtc" || linkKind === "native-udp-p2p";
}

/** True when a host's proxy-hairpin cooldown should suppress WebRTC signaling ONLY (never native TCP/UDP). */
export function shouldSuppressWebRtcForHairpin(hairpinBlockedUntil: number | undefined, now = Date.now()): boolean {
  return Boolean(hairpinBlockedUntil && now < hairpinBlockedUntil);
}

/** Deterministically selects the highest-priority healthy transport route (excluding hairpinned WebRTC). */
export function selectBestDirectTransportRoute(
  available: readonly DirectTransportRouteKind[],
  opts?: { webrtcHairpin?: boolean },
): DirectTransportRouteKind | "relay" {
  const filtered = available.filter((k) => !(opts?.webrtcHairpin && k === "webrtc-p2p"));
  if (filtered.length === 0) return "relay";
  return [...filtered].sort((a, b) => DIRECT_TRANSPORT_ROUTE_PRIORITY[a] - DIRECT_TRANSPORT_ROUTE_PRIORITY[b])[0]!;
}

function generatePunchNonceHex(): string {
  const buf = new Uint8Array(UDP_PUNCH_NONCE_BYTES);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < buf.length; i += 1) buf[i] = (Date.now() + i * 31) & 0xff;
  }
  let out = "";
  for (const b of buf) out += b.toString(16).padStart(2, "0");
  return out;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("cancelled"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

/** Opens a native TCP tunnel racing ONLY the preference-filtered, ranked `endpoints` via physical-NIC binding. */
export async function openNativeTcpOrMappedTunnel(
  to: string,
  offer: DirectOffer,
  endpoints: DirectEndpoint[],
  openFn: typeof native.openDirectTunnel = native.openDirectTunnel,
  signal?: AbortSignal,
): Promise<DirectTunnelInfo | null> {
  if (signal?.aborted || endpoints.length === 0) return null;
  // Pass filtered endpoint hosts (never raw unfiltered `offer.addrs` which would leak excluded VPN IPs under `no_tailnet`).
  const filteredAddrs = endpoints.map((e) => e.host);
  return await raceWithAbort(openFn(filteredAddrs, offer.port, to, endpoints), signal);
}

export interface NativeTunnelRaceLane {
  label: string;
  lane: "lan" | "vpn" | "other";
  endpoints: DirectEndpoint[];
  delayMs: number;
}

/**
 * Splits native TCP tunnel endpoints into concurrent first-batch LAN + VPN lanes so reachable
 * NetBird/WireGuard/CGNAT VPN endpoints launch at `t=0ms` alongside LAN instead of waiting behind
 * multiple silent LAN addresses (`3 × 250ms = 750ms`) or getting preempted by slow UDP/WebRTC.
 */
export function planNativeFirstBatchTunnels(
  endpoints: readonly DirectEndpoint[],
  preference: DirectRoutePreference = "auto",
): NativeTunnelRaceLane[] {
  if (endpoints.length === 0 || preference === "relay_only") return [];
  const isVpnEp = (ep: DirectEndpoint) => ep.kind === "vpn" || isCgnatVpnDirectHost(ep.host);
  const vpnEndpoints = endpoints
    .filter(isVpnEp)
    .sort((a, b) => (a.meshProvider === "netbird" ? 0 : 1) - (b.meshProvider === "netbird" ? 0 : 1));
  const nonVpnEndpoints = endpoints.filter((ep) => !isVpnEp(ep));
  const hasLan = nonVpnEndpoints.some((ep) => ep.kind === "lan");
  if (vpnEndpoints.length > 0 && nonVpnEndpoints.length > 0) {
    if (preference === "tailnet_only") {
      return [
        { label: "vpn-tunnel", lane: "vpn", endpoints: vpnEndpoints, delayMs: 0 },
        { label: "lan-tunnel", lane: hasLan ? "lan" : "other", endpoints: nonVpnEndpoints, delayMs: 120 },
      ];
    }
    return [
      { label: "lan-tunnel", lane: hasLan ? "lan" : "other", endpoints: nonVpnEndpoints, delayMs: 0 },
      { label: "vpn-tunnel", lane: "vpn", endpoints: vpnEndpoints, delayMs: 0 },
    ];
  }
  if (vpnEndpoints.length > 0) {
    return [{ label: "vpn-tunnel", lane: "vpn", endpoints: vpnEndpoints, delayMs: 0 }];
  }
  return [{ label: "tunnel", lane: hasLan ? "lan" : "other", endpoints: [...endpoints], delayMs: 0 }];
}

/**
 * Races concurrent direct dial candidates while enforcing healthy-LAN priority:
 * in `auto` mode, if a concurrently launched VPN candidate connects while a LAN candidate is still
 * in flight, grants a brief bounded grace (`DIRECT_LAN_PREFERENCE_GRACE_MS = 25ms`) for healthy LAN
 * to finish and win before committing to VPN. Dead/foreign LAN never blocks VPN beyond 25ms.
 */
export function raceDirectCandidatesWithLanPriority<T>(
  racers: ReadonlyArray<{ label: string; lane: "lan" | "vpn" | "other"; run: () => Promise<T> }>,
  opts: {
    preferLanOverVpn: boolean;
    graceMs?: number;
    isAlive?: (candidate: T) => boolean;
    watchDrop?: (candidate: T, onDrop: () => void) => () => void;
    onWin: (winner: T, lane: "lan" | "vpn" | "other") => void;
    closeLoser: (loser: T) => void;
  },
): Promise<T> {
  if (racers.length === 0) return Promise.reject(new AggregateError([], "no racers"));
  const graceMs = Math.max(0, Math.floor(opts.graceMs ?? DIRECT_LAN_PREFERENCE_GRACE_MS));
  let pendingLan = racers.filter((r) => r.lane === "lan").length;
  const useLanGrace = Boolean(opts.preferLanOverVpn && graceMs > 0 && pendingLan > 0);
  const isAlive = (val: T) => (opts.isAlive ? opts.isAlive(val) : true);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let inFlight = racers.length;
    const errors: unknown[] = new Array(racers.length);
    let deferred: { value: T; lane: "vpn" | "other"; timer: ReturnType<typeof setTimeout>; unwatch?: () => void } | null = null;
    let deferredBackup: { value: T; lane: "other"; unwatch?: () => void } | null = null;

    const clearBackup = (keep?: T) => {
      if (!deferredBackup) return;
      const b = deferredBackup;
      deferredBackup = null;
      b.unwatch?.();
      if (b.value !== keep) opts.closeLoser(b.value);
    };
    const clearPrimary = (keep?: T) => {
      if (!deferred) return;
      const d = deferred;
      deferred = null;
      clearTimeout(d.timer);
      d.unwatch?.();
      if (d.value !== keep) opts.closeLoser(d.value);
    };
    const maybeReject = () => {
      if (!settled && inFlight === 0 && !deferred && !deferredBackup) {
        settled = true;
        reject(new AggregateError(errors, "all direct racers failed"));
      }
    };
    const commit = (value: T, lane: "lan" | "vpn" | "other") => {
      if (settled) { opts.closeLoser(value); return; }
      if (!isAlive(value)) { opts.closeLoser(value); maybeReject(); return; }
      settled = true;
      clearPrimary(value);
      clearBackup(value);
      opts.onWin(value, lane);
      resolve(value);
    };
    const commitDeferred = () => {
      if (settled || !deferred) return;
      const d = deferred;
      if (!isAlive(d.value)) { handleDrop(d.value); return; }
      commit(d.value, d.lane);
    };
    const armDeferred = (value: T, lane: "vpn" | "other", existingUnwatch?: () => void) => {
      const timer = setTimeout(commitDeferred, graceMs);
      const unwatch = existingUnwatch ?? opts.watchDrop?.(value, () => handleDrop(value));
      deferred = { value, lane, timer, unwatch };
    };
    const handleDrop = (dropped: T) => {
      if (settled) return;
      if (deferred && deferred.value === dropped) {
        clearPrimary();
        if (deferredBackup) {
          const b = deferredBackup;
          deferredBackup = null;
          if (!isAlive(b.value)) {
            b.unwatch?.();
            opts.closeLoser(b.value);
          } else if (!useLanGrace || pendingLan === 0) {
            b.unwatch?.();
            commit(b.value, b.lane);
            return;
          } else {
            armDeferred(b.value, b.lane, b.unwatch);
            return;
          }
        }
        maybeReject();
        return;
      }
      if (deferredBackup && deferredBackup.value === dropped) {
        clearBackup();
        maybeReject();
      }
    };

    racers.forEach((r, idx) => {
      r.run().then(
        (val) => {
          inFlight -= 1;
          if (r.lane === "lan") pendingLan = Math.max(0, pendingLan - 1);
          if (settled) { opts.closeLoser(val); return; }
          if (!isAlive(val)) {
            opts.closeLoser(val);
            if (r.lane === "lan" && pendingLan === 0 && deferred) { commitDeferred(); return; }
            maybeReject();
            return;
          }
          if (r.lane === "lan") { commit(val, "lan"); return; }
          if (r.lane === "vpn") {
            if (!useLanGrace || pendingLan === 0) { commit(val, "vpn"); return; }
            if (deferred) {
              if (deferred.lane === "vpn") { opts.closeLoser(val); return; }
              // VPN strictly outranks a waiting `other` (UDP/RTC/mapped) candidate: demote `other` to backup.
              const prevOther = deferred;
              deferred = null;
              clearTimeout(prevOther.timer);
              clearBackup();
              deferredBackup = { value: prevOther.value, lane: "other", unwatch: prevOther.unwatch };
            }
            armDeferred(val, "vpn");
            return;
          }
          // `other` (mapped_public / native-udp / webrtc) MUST NEVER preempt a live waiting VPN or an in-grace LAN.
          if (deferred) {
            if (deferred.lane === "vpn" && !deferredBackup) {
              deferredBackup = { value: val, lane: "other", unwatch: opts.watchDrop?.(val, () => handleDrop(val)) };
            } else {
              opts.closeLoser(val);
            }
            return;
          }
          if (useLanGrace && pendingLan > 0) {
            armDeferred(val, "other");
            return;
          }
          commit(val, "other");
        },
        (err) => {
          errors[idx] = err;
          inFlight -= 1;
          if (r.lane === "lan") pendingLan = Math.max(0, pendingLan - 1);
          if (!settled && pendingLan === 0 && deferred) { commitDeferred(); return; }
          maybeReject();
        },
      );
    });
  });
}

/**
 * Evaluates whether a wake/network/foreground event should reset direct failure backoff so hosts
 * that fell back to Relay immediately retry known LAN/NetBird/VPN direct paths.
 */
export function shouldResetDirectBackoffOnWake(opts: {
  cause: string;
  now: number;
  hasBackedOff: boolean;
  lastResetAt: number;
  cooldownMs: number;
  hiddenMs?: number;
}): { resetBackoff: boolean; updateResetTimestamp: boolean } {
  const isUser = opts.cause.includes("user");
  if (isUser) return { resetBackoff: true, updateResetTimestamp: false };
  const isNetwork = opts.cause.includes("network");
  const isForeground =
    (opts.cause.includes("visible") && (opts.hiddenMs ?? 0) >= 2_000) ||
    opts.cause.includes("app wake");
  if (!isNetwork && !isForeground) return { resetBackoff: false, updateResetTimestamp: false };
  if (!opts.hasBackedOff) return { resetBackoff: true, updateResetTimestamp: false };
  if (opts.now - opts.lastResetAt >= opts.cooldownMs) {
    return { resetBackoff: true, updateResetTimestamp: true };
  }
  return { resetBackoff: false, updateResetTimestamp: false };
}

export { planFirstBatchDirectRace };

/**
 * Executes the full Desktop Anti-TUN UDP hole-punching flow with AbortSignal cancellation and AES-256-GCM cipher negotiation:
 * 1. Physical-NIC STUN discovery (`probe_physical_stun` with `IP_BOUND_IF` + Fake-IP DNS bypass)
 * 2. Relay-authenticated endpoint exchange (`direct.udp_punch`, `cipherSuite: 2`) triggering Hostd 10-wave punch
 * 3. Native 10-wave symmetric NAT UDP punch + authenticated `prflx` latching + `127.0.0.1` TCP/WS bridge
 */
export async function openNativeUdpP2pTunnel(
  to: string,
  offer: DirectOffer,
  signalUdpPunch: UdpPunchSignaler,
  relayStunUrls?: readonly string[],
  deps?: {
    probePhysicalStun?: typeof native.probePhysicalStun;
    openP2pUdpTunnel?: typeof native.openP2pUdpTunnel;
    signal?: AbortSignal;
  },
): Promise<DirectTunnelInfo | null> {
  const signal = deps?.signal;
  if (signal?.aborted) return null;
  const udp = offer.udpPunch;
  if (!udp || !udp.sessionToken || udp.port <= 0) return null;
  const probeFn = deps?.probePhysicalStun ?? native.probePhysicalStun;
  const openFn = deps?.openP2pUdpTunnel ?? native.openP2pUdpTunnel;
  const mergedStun = normalizeStunUrlList([
    ...(relayStunUrls ?? []),
    ...(udp.stunUrls ?? []),
    ...selectWebRtcStunUrls({ pool: "cn" }),
  ]);
  const probe = await raceWithAbort(probeFn(mergedStun), signal);
  if (signal?.aborted) return null;
  const nonce = generatePunchNonceHex();
  const viewerEndpoints = sanitizeDirectUdpEndpoints(probe?.publicEndpoints);
  const punchRes = await raceWithAbort(
    signalUdpPunch({
      sessionToken: udp.sessionToken,
      nonce,
      viewerEndpoints,
      cipherSuite: DIRECT_UDP_CIPHER_AES256GCM,
    }),
    signal,
  );
  if (signal?.aborted || !punchRes?.accepted) return null;
  const hostEndpoints = sanitizeDirectUdpEndpoints([
    ...(punchRes.hostEndpoints ?? []),
    ...(udp.publicEndpoints ?? []),
  ]);
  if (hostEndpoints.length === 0 || signal?.aborted) return null;
  return await raceWithAbort(
    openFn({
      probeId: probe?.probeId ?? null,
      hostEndpoints,
      sessionToken: udp.sessionToken,
      keyBase64: offer.key,
      nonce,
      expectedHostId: to,
    }),
    signal,
  );
}

export interface DirectRpcTimeoutEvictionInput {
  linkKind: Parameters<typeof shouldDeferNativeUdpRpcEvictionToPong>[0]["linkKind"];
  wsOpen: boolean;
  isWanUdp: boolean;
  isInteractiveFast: boolean;
  bufferedBytes: number;
  missedPongs: number;
  consecutiveTimeouts: number;
  timeoutEvictLimit: number;
  webrtcCongestedBytes: number;
  staleBidirectional: boolean;
  startedAt: number;
  firedAt: number;
  lastPongAt: number;
  lastBidirectionalRxAt: number;
  lastRealBidirectionalRxAt: number;
}

export function evaluateDirectRpcTimeoutEviction(
  input: DirectRpcTimeoutEvictionInput,
): { deferNativeUdpToPong: boolean; shouldEvict: boolean } {
  const noBidirectionalSinceStart = input.lastBidirectionalRxAt < input.startedAt;
  const hasFreshNativeUdpPong =
    input.linkKind === "native-udp-p2p" &&
    input.missedPongs === 0 &&
    input.bufferedBytes === 0 &&
    input.lastPongAt > 0 &&
    input.firedAt - input.lastPongAt <= NATIVE_UDP_PING_FRESH_MAX_AGE_MS;
  const interactiveUdpStall =
    input.isWanUdp && input.isInteractiveFast && noBidirectionalSinceStart && !hasFreshNativeUdpPong;
  const deferNativeUdpToPong =
    !interactiveUdpStall &&
    shouldDeferNativeUdpRpcEvictionToPong({
      linkKind: input.linkKind,
      wsOpen: input.wsOpen,
      bufferedBytes: input.bufferedBytes,
      missedPongs: input.missedPongs,
      staleBidirectional: input.staleBidirectional,
      startedAt: input.startedAt,
      firedAt: input.firedAt,
      lastPongAt: input.lastPongAt,
      lastRealBidirectionalRxAt: input.lastRealBidirectionalRxAt,
    });
  const shouldEvict =
    !deferNativeUdpToPong &&
    (input.consecutiveTimeouts >= input.timeoutEvictLimit ||
      interactiveUdpStall ||
      (input.isWanUdp && input.bufferedBytes > input.webrtcCongestedBytes) ||
      input.staleBidirectional);
  return { deferNativeUdpToPong, shouldEvict };
}
