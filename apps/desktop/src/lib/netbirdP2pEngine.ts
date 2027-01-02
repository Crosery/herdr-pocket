/**
 * Desktop Multi-Device NetBird P2P Engine (`netbirdP2pEngine.ts`).
 *
 * Centralizes:
 * - Mesh provider attribution (`DirectOffer.endpoints[].meshProvider` -> `DirectLink` / `DirectHostMeta`)
 * - NetBird-aware rapid transient jitter backoff (`2s -> 4s -> 8s -> 15s -> 30s -> 60s`)
 * - Multi-device priority dial ordering (`subscribed` -> `NetBird/LAN warm` -> `remaining`)
 * - Make-before-break silent background Relay/WebRTC -> NetBird/LAN P2P upgrade controller
 * - Bounded parallel multi-host health/RTT probing with strict per-host isolation
 */
import {
  DIRECT_BACKGROUND_UPGRADE_COOLDOWN_MS,
  DIRECT_BACKGROUND_UPGRADE_INTERVAL_MS,
  DIRECT_MULTI_HOST_CONCURRENCY,
  DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS,
  DIRECT_ROUTE_SWITCH_HYSTERESIS,
  DIRECT_TRANSPORT_ROUTE_PRIORITY,
  DIRECT_VPN_KEEPALIVE_MS,
  DIRECT_VPN_PONG_WAIT_MS,
  compareDirectMeshProviderPriority,
  computeSilentUpgradeBackoffMs,
  isCgnatVpnDirectHost,
  isPermanentDirectUnsupportedError,
  type DirectEndpoint,
  type DirectMeshProvider,
  type DirectOffer,
  type DirectTransportRouteKind,
  type PortalFrameTransport,
  type RpcMethod,
} from "@herdr-pocket/protocol";
import { directRetryBackoffMs, remoteDirectRetryBackoffMs } from "./directRouting";
import { isWanUdpDirectLinkKind } from "./directNativeP2p";

/** Default heartbeat cadence (ms) for LAN / local WS links. */
const DEFAULT_WS_PING_MS = 20_000;
/** Default pong wait deadline (ms) for LAN / local WS links. */
const DEFAULT_WS_PONG_WAIT_MS = 10_000;
/** Heartbeat cadence (ms) for WAN UDP direct links (`webrtc-p2p` / `native-udp-p2p`). */
const WAN_UDP_PING_MS = 6_000;
/** Pong wait deadline (ms) for WAN UDP direct links. */
const WAN_UDP_PONG_WAIT_MS = 2_500;
/** RTT ceiling (ms) when upgrading from Relay to NetBird/LAN P2P if Relay RTT is unmeasured. */
const SILENT_UPGRADE_DEFAULT_MAX_RTT_MS = 250;
/** Relay RTT multiplier allowed when upgrading Relay -> TCP/NetBird P2P (offloads Relay + zero proxy hops). */
const SILENT_UPGRADE_RELAY_RTT_FACTOR = 1.5;
/** Tolerance factor when upgrading WebRTC/Native-UDP -> NetBird/LAN TCP (prefers stable WireGuard/LAN TCP). */
const SILENT_UPGRADE_TCP_OVER_UDP_FACTOR = 1.1;
/** RTT probe timeout (ms) used to measure a newly opened silent-upgrade candidate before swapping. */
export const SILENT_UPGRADE_RTT_PROBE_TIMEOUT_MS = 1_200;

export {
  DIRECT_BACKGROUND_UPGRADE_COOLDOWN_MS,
  DIRECT_BACKGROUND_UPGRADE_INTERVAL_MS,
  DIRECT_MULTI_HOST_CONCURRENCY,
  DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS,
  DIRECT_VPN_KEEPALIVE_MS,
  DIRECT_VPN_PONG_WAIT_MS,
};

function normalizeHostLiteral(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[+|\]+$/g, "").split("%")[0] ?? "";
}

/** Resolves the winning endpoint's overlay mesh provider (`netbird`, `tailscale`, etc.) from a `DirectOffer`. */
export function resolveMeshProviderFromOffer(
  offer: DirectOffer | null | undefined,
  remoteAddr: string | null | undefined,
  endpointKind?: string | null,
): DirectMeshProvider | undefined {
  const norm = remoteAddr ? normalizeHostLiteral(remoteAddr) : "";
  if (norm && Array.isArray(offer?.endpoints)) {
    for (const ep of offer.endpoints) {
      if (!ep || typeof ep.host !== "string") continue;
      if (normalizeHostLiteral(ep.host) === norm && ep.meshProvider) {
        return ep.meshProvider;
      }
    }
  }
  if (norm.startsWith("fd7a:115c:a1e0:")) return "tailscale";
  if (endpointKind === "vpn" && Array.isArray(offer?.endpoints)) {
    const vpnProviders = offer.endpoints
      .filter((ep) => ep?.kind === "vpn" && ep.meshProvider)
      .map((ep) => ep.meshProvider!);
    if (vpnProviders.length === 1) return vpnProviders[0];
  }
  return undefined;
}

/** True when `offer.endpoints` advertises at least one NetBird P2P endpoint. */
export function offerHasNetBirdEndpoint(offer: DirectOffer | null | undefined): boolean {
  if (!Array.isArray(offer?.endpoints)) return false;
  return offer.endpoints.some((ep) => ep?.kind === "vpn" && ep.meshProvider === "netbird");
}

/**
 * True when `offer` carries ANY overlay mesh VPN candidate (explicit NetBird/Tailscale endpoint OR
 * unlabeled CGNAT `100.64.0.0/10` address from a cold-starting or legacy `hostd`).
 * Ensures macOS/Windows NetBird hosts keep fast transient retry (`2s..60s`) and background upgrade
 * tracking even before `netbird status --json` warms up.
 */
export function offerHasOverlayMeshEndpoint(offer: DirectOffer | null | undefined): boolean {
  if (offerHasNetBirdEndpoint(offer)) return true;
  if (Array.isArray(offer?.endpoints)) {
    for (const ep of offer.endpoints) {
      if (ep && (ep.kind === "vpn" || isCgnatVpnDirectHost(ep.host))) return true;
    }
  }
  if (Array.isArray(offer?.addrs)) {
    for (const addr of offer.addrs) {
      if (typeof addr === "string" && isCgnatVpnDirectHost(addr)) return true;
    }
  }
  return false;
}

/** Remote interactive RPCs that should trigger a non-blocking direct P2P wake when falling back to Relay. */
export const REMOTE_INTERACTION_DIRECT_NUDGE_METHODS: ReadonlySet<RpcMethod> = new Set<RpcMethod>([
  "spaces.list",
  "agent.create",
  "portal.open",
  "agents.list",
  "session.events",
  "terminal.input",
]);

/** Returns true when a remote RPC falling back to Relay should politely nudge direct P2P discovery. */
export function shouldNudgeDirectForRemoteRpc(opts: {
  readonly isLocalTarget: boolean;
  readonly method: RpcMethod;
  readonly signalingMethod: boolean;
  readonly relayUp: boolean;
  readonly hasOpenDirect: boolean;
}): boolean {
  if (opts.isLocalTarget || opts.signalingMethod || !opts.relayUp || opts.hasOpenDirect) return false;
  return REMOTE_INTERACTION_DIRECT_NUDGE_METHODS.has(opts.method);
}

/** Formats human-readable Portal transport badge accurately for NetBird vs Tailscale vs generic VPN P2P. */
export function resolvePortalDirectTransportLabel(
  linkKind: PortalFrameTransport,
  meshProvider?: DirectMeshProvider | null,
): string {
  if (linkKind === "vpn-p2p") {
    if (meshProvider === "netbird") return "NetBird P2P";
    if (meshProvider === "tailscale") return "Tailscale P2P";
    return "VPN P2P";
  }
  if (linkKind === "local") return "本机直连";
  if (linkKind === "lan-p2p") return "局域网 P2P";
  if (linkKind === "mapped-tcp-p2p") return "直连(路由器映射)";
  if (linkKind === "native-udp-p2p") return "直连(UDP穿透)";
  if (linkKind === "webrtc-p2p") return "WebRTC P2P";
  return "中继转发";
}

/** Sorts VPN endpoints so NetBird P2P always races first inside the VPN tunnel lane. */
export function sortVpnEndpointsNetBirdFirst(endpoints: readonly DirectEndpoint[]): DirectEndpoint[] {
  return [...endpoints].sort(
    (a, b) =>
      compareDirectMeshProviderPriority(a.meshProvider, b.meshProvider) ||
      (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER),
  );
}

/** Computes keepalive cadence & pong wait deadline tuned per transport tier (12s/6s for NetBird/VPN NAT pinholes). */
export function resolveDirectKeepaliveConfig(
  linkKind: DirectTransportRouteKind | string,
  transportKind: "ws" | "webrtc",
): { pingIntervalMs: number; pongWaitMs: number } {
  if (isWanUdpDirectLinkKind(linkKind, transportKind)) {
    return { pingIntervalMs: WAN_UDP_PING_MS, pongWaitMs: WAN_UDP_PONG_WAIT_MS };
  }
  if (linkKind === "vpn-p2p") {
    return { pingIntervalMs: DIRECT_VPN_KEEPALIVE_MS, pongWaitMs: DIRECT_VPN_PONG_WAIT_MS };
  }
  return { pingIntervalMs: DEFAULT_WS_PING_MS, pongWaitMs: DEFAULT_WS_PONG_WAIT_MS };
}

/**
 * Rapid-recovery retry backoff for NetBird-capable hosts (`2s -> 4s -> 8s -> 15s -> 30s -> 60s`),
 * preventing a single transient WireGuard handshake or roaming jitter from blacklisting P2P for 5–30 minutes.
 */
export function computeSmartDirectRetryBackoffMs(opts: {
  fails: number;
  isLocal: boolean;
  hasNetBirdCandidate?: boolean;
}): number {
  if (opts.isLocal) return directRetryBackoffMs(opts.fails, true);
  if (opts.hasNetBirdCandidate) {
    const idx = Math.max(0, Math.min(DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS.length - 1, Math.floor(opts.fails) - 1));
    return DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS[idx]!;
  }
  return remoteDirectRetryBackoffMs(opts.fails);
}

export interface PrioritizedHostDialItem {
  hostId: string;
  priority: "high" | "normal";
  tier: "subscribed" | "netbird_warm" | "standard";
}

/**
 * Orders multi-device hosts for concurrent dialing:
 * 1. Subscribed / user-focused hosts (`priority: "high"`)
 * 2. Hosts known to have NetBird/fast direct reachability (`tier: "netbird_warm"`)
 * 3. Remaining online hosts (`tier: "standard"`)
 */
export function prioritizeMultiHostDialOrder(
  hostIds: readonly string[],
  opts: {
    subscribedHostIds?: ReadonlySet<string>;
    focusedHostId?: string | null;
    netbirdKnownHostIds?: ReadonlySet<string>;
  },
): PrioritizedHostDialItem[] {
  const seen = new Set<string>();
  const out: PrioritizedHostDialItem[] = [];
  for (const raw of hostIds) {
    const hostId = raw.trim();
    if (!hostId || seen.has(hostId)) continue;
    seen.add(hostId);
    const isSub = Boolean(opts.subscribedHostIds?.has(hostId) || (opts.focusedHostId && opts.focusedHostId === hostId));
    const isNetBird = Boolean(opts.netbirdKnownHostIds?.has(hostId));
    out.push({
      hostId,
      priority: isSub ? "high" : "normal",
      tier: isSub ? "subscribed" : isNetBird ? "netbird_warm" : "standard",
    });
  }
  const tierRank: Record<PrioritizedHostDialItem["tier"], number> = {
    subscribed: 0,
    netbird_warm: 1,
    standard: 2,
  };
  return out.sort((a, b) => tierRank[a.tier] - tierRank[b.tier]);
}

export interface SilentUpgradeDecisionInput {
  currentKind: DirectTransportRouteKind | "relay";
  currentRttMs?: number | null;
  candidateKind: DirectTransportRouteKind;
  candidateRttMs?: number | null;
  relayRttMs?: number | null;
  candidateMeshProvider?: DirectMeshProvider | null;
}

/**
 * Decides whether a silently probed background P2P link should replace the current path via
 * make-before-break handoff. Never downgrades `local` loopback and uses hysteresis to avoid flapping.
 */
export function shouldUpgradeActiveDirectLink(input: SilentUpgradeDecisionInput): {
  upgrade: boolean;
  reason: string;
} {
  if (input.currentKind === "local") {
    return { upgrade: false, reason: "keep-local-loopback" };
  }
  const candRtt =
    typeof input.candidateRttMs === "number" && Number.isFinite(input.candidateRttMs) && input.candidateRttMs > 0
      ? input.candidateRttMs
      : null;
  const curRtt =
    typeof input.currentRttMs === "number" && Number.isFinite(input.currentRttMs) && input.currentRttMs > 0
      ? input.currentRttMs
      : null;
  const relayRtt =
    typeof input.relayRttMs === "number" && Number.isFinite(input.relayRttMs) && input.relayRttMs > 0
      ? input.relayRttMs
      : null;

  if (input.currentKind === "relay") {
    if (candRtt === null) return { upgrade: true, reason: "relay-to-direct" };
    const ceiling = relayRtt !== null
      ? Math.max(SILENT_UPGRADE_DEFAULT_MAX_RTT_MS, relayRtt * SILENT_UPGRADE_RELAY_RTT_FACTOR)
      : SILENT_UPGRADE_DEFAULT_MAX_RTT_MS;
    return candRtt <= ceiling
      ? { upgrade: true, reason: input.candidateMeshProvider === "netbird" ? "relay-to-netbird-p2p" : "relay-to-direct" }
      : { upgrade: false, reason: "candidate-slower-than-relay-ceiling" };
  }

  const curPrio = DIRECT_TRANSPORT_ROUTE_PRIORITY[input.currentKind];
  const candPrio = DIRECT_TRANSPORT_ROUTE_PRIORITY[input.candidateKind];
  if (candPrio > curPrio) {
    return { upgrade: false, reason: "candidate-lower-priority-tier" };
  }

  // Upgrading from WAN UDP/WebRTC onto LAN or NetBird/VPN TCP removes SCTP/ICE stalls and unlocks HTTP file transfer.
  if (
    (input.currentKind === "webrtc-p2p" || input.currentKind === "native-udp-p2p") &&
    (input.candidateKind === "lan-p2p" || input.candidateKind === "vpn-p2p" || input.candidateKind === "mapped-tcp-p2p")
  ) {
    if (curRtt === null || candRtt === null) {
      return { upgrade: true, reason: input.candidateMeshProvider === "netbird" ? "udp-to-netbird-p2p" : "udp-to-tcp-p2p" };
    }
    return candRtt <= curRtt * SILENT_UPGRADE_TCP_OVER_UDP_FACTOR
      ? { upgrade: true, reason: input.candidateMeshProvider === "netbird" ? "udp-to-netbird-p2p" : "udp-to-tcp-p2p" }
      : { upgrade: false, reason: "tcp-candidate-slower-than-active-udp" };
  }

  // Same-tier or VPN -> LAN upgrade requires clearing 1.3x RTT hysteresis so routes never oscillate.
  if (curRtt !== null && candRtt !== null && candRtt * DIRECT_ROUTE_SWITCH_HYSTERESIS < curRtt) {
    return { upgrade: true, reason: "lower-rtt-hysteresis-win" };
  }
  return { upgrade: false, reason: "hysteresis-hold" };
}

/** True when an active host on Relay or WAN UDP/WebRTC should be periodically checked for NetBird/LAN TCP upgrade. */
export function isHostEligibleForSilentDirectUpgrade(
  currentKind: DirectTransportRouteKind | "relay",
): boolean {
  return currentKind === "relay" || currentKind === "webrtc-p2p" || currentKind === "native-udp-p2p";
}

export interface MultiHostProbeOutcome<T> {
  hostId: string;
  ok: boolean;
  value?: T;
  error?: unknown;
  elapsedMs: number;
}

/**
 * Executes a probe/sync task across multiple hosts in parallel with bounded concurrency and
 * strict per-host fault isolation (one stalled host never blocks N-1 healthy NetBird hosts).
 */
export async function probeMultiHostParallel<T>(
  hostIds: readonly string[],
  probeFn: (hostId: string) => Promise<T>,
  concurrency = DIRECT_MULTI_HOST_CONCURRENCY,
): Promise<MultiHostProbeOutcome<T>[]> {
  const uniqueIds = [...new Set(hostIds.filter((id) => Boolean(id)))];
  if (uniqueIds.length === 0) return [];
  const width = Math.max(1, Math.min(uniqueIds.length, Math.floor(concurrency)));
  const results: MultiHostProbeOutcome<T>[] = new Array(uniqueIds.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < uniqueIds.length) {
      const idx = cursor++;
      const hostId = uniqueIds[idx]!;
      const t0 = Date.now();
      try {
        const value = await probeFn(hostId);
        results[idx] = { hostId, ok: true, value, elapsedMs: Math.max(0, Date.now() - t0) };
      } catch (error) {
        results[idx] = { hostId, ok: false, error, elapsedMs: Math.max(0, Date.now() - t0) };
      }
    }
  };

  await Promise.all(Array.from({ length: width }, () => worker()));
  return results;
}

export interface SilentUpgradeLinkLike {
  readonly open: boolean;
  readonly linkKind: DirectTransportRouteKind;
  readonly meshProvider?: DirectMeshProvider;
  getRttMs(): number | null;
  measureRtt(timeoutMs?: number): Promise<number | null>;
  close(): void;
}

/**
 * Multi-host silent background upgrade coordinator:
 * periodically checks hosts currently on Relay or fallback WebRTC/Native-UDP for a faster
 * NetBird/LAN TCP direct link, verifies RTT before swapping, and applies make-before-break handoff.
 */
export class SilentDirectUpgradeController<TLink extends SilentUpgradeLinkLike> {
  private readonly nextProbeAt = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  private readonly unsupportedHosts = new Set<string>();
  private readonly inflight = new Set<string>();
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(opts?: { cooldownMs?: number; now?: () => number }) {
    this.cooldownMs = Math.max(1_000, Math.floor(opts?.cooldownMs ?? DIRECT_BACKGROUND_UPGRADE_INTERVAL_MS));
    this.now = opts?.now ?? (() => Date.now());
  }

  canProbeHost(hostId: string, currentKind: DirectTransportRouteKind | "relay", force = false): boolean {
    if (!hostId || !isHostEligibleForSilentDirectUpgrade(currentKind)) return false;
    if (this.unsupportedHosts.has(hostId) || this.inflight.has(hostId)) return false;
    if (force) return true;
    return this.now() >= (this.nextProbeAt.get(hostId) ?? 0);
  }

  getHostNextProbeAt(hostId: string): number {
    return this.nextProbeAt.get(hostId) ?? 0;
  }

  markHostUnsupported(hostId: string): void {
    if (!hostId) return;
    this.unsupportedHosts.add(hostId);
    this.nextProbeAt.set(hostId, Infinity);
  }

  private recordFailure(hostId: string, isNetBirdKnown: boolean): void {
    const fails = (this.failures.get(hostId) ?? 0) + 1;
    this.failures.set(hostId, fails);
    this.nextProbeAt.set(hostId, this.now() + computeSilentUpgradeBackoffMs(fails, isNetBirdKnown));
  }

  async probeAndUpgradeHost(opts: {
    hostId: string;
    getCurrentLink: () => TLink | undefined;
    getRelayRttMs: () => number | null | undefined;
    dialTcpCandidate: () => Promise<TLink | null>;
    onPromote: (newLink: TLink, previousLink: TLink | undefined, reason: string) => void;
    onUnsupported?: () => void;
    isNetBirdKnown?: () => boolean;
    signal?: AbortSignal;
    force?: boolean;
  }): Promise<{ promoted: boolean; reason: string }> {
    if (opts.signal?.aborted) return { promoted: false, reason: "aborted" };
    const currentBefore = opts.getCurrentLink();
    const curKind: DirectTransportRouteKind | "relay" = currentBefore?.open ? currentBefore.linkKind : "relay";
    if (!this.canProbeHost(opts.hostId, curKind, opts.force)) {
      return { promoted: false, reason: "cooldown-or-ineligible" };
    }
    this.inflight.add(opts.hostId);
    this.nextProbeAt.set(opts.hostId, this.now() + this.cooldownMs);
    let candidate: TLink | null = null;
    try {
      candidate = await opts.dialTcpCandidate();
      if (opts.signal?.aborted) {
        if (candidate?.open) candidate.close();
        return { promoted: false, reason: "aborted" };
      }
      if (!candidate || !candidate.open) {
        this.recordFailure(opts.hostId, Boolean(opts.isNetBirdKnown?.()));
        return { promoted: false, reason: "no-direct-candidate" };
      }
      const candRtt = candidate.getRttMs() ?? (await candidate.measureRtt(SILENT_UPGRADE_RTT_PROBE_TIMEOUT_MS));
      if (opts.signal?.aborted) {
        if (candidate.open) candidate.close();
        return { promoted: false, reason: "aborted" };
      }
      if (!candidate.open) {
        this.recordFailure(opts.hostId, Boolean(opts.isNetBirdKnown?.()));
        return { promoted: false, reason: "candidate-closed-during-probe" };
      }
      const latestCurrent = opts.getCurrentLink();
      const latestKind: DirectTransportRouteKind | "relay" = latestCurrent?.open ? latestCurrent.linkKind : "relay";
      const decision = shouldUpgradeActiveDirectLink({
        currentKind: latestKind,
        currentRttMs: latestCurrent?.open ? latestCurrent.getRttMs() : null,
        candidateKind: candidate.linkKind,
        candidateRttMs: candRtt,
        relayRttMs: opts.getRelayRttMs(),
        candidateMeshProvider: candidate.meshProvider ?? null,
      });
      if (!decision.upgrade) {
        candidate.close();
        this.recordFailure(opts.hostId, Boolean(opts.isNetBirdKnown?.() || candidate.meshProvider === "netbird"));
        return { promoted: false, reason: decision.reason };
      }
      if (opts.signal?.aborted) {
        candidate.close();
        return { promoted: false, reason: "aborted" };
      }
      this.failures.delete(opts.hostId);
      this.nextProbeAt.set(opts.hostId, this.now() + this.cooldownMs);
      // Make-before-break: promote new link FIRST so streams rehome seamlessly before closing previous link.
      opts.onPromote(candidate, latestCurrent, decision.reason);
      return { promoted: true, reason: decision.reason };
    } catch (err) {
      if (candidate?.open) candidate.close();
      if (opts.signal?.aborted) return { promoted: false, reason: "aborted" };
      if (isPermanentDirectUnsupportedError(err)) {
        this.markHostUnsupported(opts.hostId);
        opts.onUnsupported?.();
        return { promoted: false, reason: "unsupported" };
      }
      this.recordFailure(opts.hostId, Boolean(opts.isNetBirdKnown?.()));
      return { promoted: false, reason: "probe-error" };
    } finally {
      this.inflight.delete(opts.hostId);
    }
  }

  /** Sweeps eligible online hosts in priority order and silently upgrades Relay/UDP links to NetBird/LAN TCP. */
  sweepHosts(opts: {
    remoteHostIds: readonly string[];
    subscribedHostIds?: ReadonlySet<string>;
    netbirdKnownHostIds?: ReadonlySet<string>;
    maxPerSweep?: number;
    signal?: AbortSignal;
    isHostSkipped?: (hostId: string) => boolean;
    getCurrentLink: (hostId: string) => TLink | undefined;
    getRelayRttMs: () => number | null | undefined;
    dialTcpCandidate: (hostId: string, priority: "high" | "normal") => Promise<TLink | null>;
    onPromote: (hostId: string, newLink: TLink, previousLink: TLink | undefined, reason: string) => void;
    onUnsupported?: (hostId: string) => void;
  }): number {
    if (opts.signal?.aborted) return 0;
    const ordered = prioritizeMultiHostDialOrder(opts.remoteHostIds, {
      subscribedHostIds: opts.subscribedHostIds,
      netbirdKnownHostIds: opts.netbirdKnownHostIds,
    });
    let budget = Math.max(1, Math.floor(opts.maxPerSweep ?? DIRECT_MULTI_HOST_CONCURRENCY));
    let launched = 0;
    for (const item of ordered) {
      if (budget <= 0) break;
      if (opts.isHostSkipped?.(item.hostId)) continue;
      const cur = opts.getCurrentLink(item.hostId);
      const curKind: DirectTransportRouteKind | "relay" = cur?.open ? cur.linkKind : "relay";
      if (!this.canProbeHost(item.hostId, curKind)) continue;
      budget -= 1;
      launched += 1;
      void this.probeAndUpgradeHost({
        hostId: item.hostId,
        getCurrentLink: () => opts.getCurrentLink(item.hostId),
        getRelayRttMs: opts.getRelayRttMs,
        dialTcpCandidate: () => opts.dialTcpCandidate(item.hostId, item.priority),
        onPromote: (newLink, prevLink, reason) => opts.onPromote(item.hostId, newLink, prevLink, reason),
        onUnsupported: () => opts.onUnsupported?.(item.hostId),
        isNetBirdKnown: () => Boolean(opts.netbirdKnownHostIds?.has(item.hostId)),
        signal: opts.signal,
      });
    }
    return launched;
  }

  /** Resets exponential failure backoff on network change / foreground wake while preserving permanent unsupported marks. */
  resetBackoff(hostId?: string): void {
    if (hostId) {
      this.failures.delete(hostId);
      if (!this.unsupportedHosts.has(hostId)) this.nextProbeAt.delete(hostId);
      return;
    }
    this.failures.clear();
    for (const id of [...this.nextProbeAt.keys()]) {
      if (!this.unsupportedHosts.has(id)) this.nextProbeAt.delete(id);
    }
  }

  clearHost(hostId: string): void {
    this.nextProbeAt.delete(hostId);
    this.failures.delete(hostId);
    this.unsupportedHosts.delete(hostId);
    this.inflight.delete(hostId);
  }

  clear(): void {
    this.nextProbeAt.clear();
    this.failures.clear();
    this.unsupportedHosts.clear();
    this.inflight.clear();
  }
}
