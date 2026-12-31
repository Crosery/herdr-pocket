/**
 * Mobile Multi-Device NetBird P2P Engine (`mobileNetbirdP2p.ts`).
 *
 * Pure, zero-React-Native-dependency companion to Desktop `netbirdP2pEngine.ts`:
 * - Mesh provider attribution (`DirectOffer.endpoints[].meshProvider` -> `DirectLink`)
 * - NetBird-aware rapid transient jitter retry backoff (`2s -> 4s -> 8s -> 15s -> 30s -> 60s`)
 * - NetBird/VPN NAT-pinhole keepalive tuning (`12s` ping / `6s` pong wait)
 * - Priority multi-host dial ordering (`subscribed` -> `NetBird warm` -> `remaining`)
 * - Make-before-break silent background Relay/WebRTC -> NetBird/LAN P2P upgrade controller
 * - Provider-aware transport label & status formatting (`NetBird P2P 直连 · Xms`)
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
  classifyDirectRouteKind,
  computeSilentUpgradeBackoffMs,
  formatDirectMeshRouteLabel,
  formatDirectRouteLabel,
  formatDirectRouteStatusPill,
  isPermanentDirectUnsupportedError,
  type DirectMeshProvider,
  type DirectOffer,
  type DirectTransportRouteKind,
} from "@herdr-pocket/protocol";

const DEFAULT_MOBILE_PING_MS = 20_000;
const DEFAULT_MOBILE_PONG_WAIT_MS = 10_000;
const ACTIVE_MOBILE_RTC_PROBE_MS = 2_500;
const MOBILE_SILENT_UPGRADE_MAX_RTT_MS = 250;
const MOBILE_SILENT_UPGRADE_RELAY_FACTOR = 1.5;
const MOBILE_SILENT_UPGRADE_TCP_OVER_UDP_FACTOR = 1.1;
export const MOBILE_SILENT_UPGRADE_RTT_PROBE_MS = 1_200;

export {
  DIRECT_BACKGROUND_UPGRADE_COOLDOWN_MS,
  DIRECT_BACKGROUND_UPGRADE_INTERVAL_MS,
  DIRECT_MULTI_HOST_CONCURRENCY,
  DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS,
  DIRECT_VPN_KEEPALIVE_MS,
  DIRECT_VPN_PONG_WAIT_MS,
  formatDirectMeshRouteLabel,
  formatDirectRouteStatusPill,
};

function normHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[+|\]+$/g, "").split("%")[0] ?? "";
}

/** Resolves winning endpoint mesh provider (`netbird` / `tailscale`) from a `DirectOffer`. */
export function resolveMobileMeshProviderFromOffer(
  offer: DirectOffer | null | undefined,
  remoteAddr: string | null | undefined,
  endpointKind?: string | null,
): DirectMeshProvider | undefined {
  const host = remoteAddr ? normHost(remoteAddr) : "";
  if (host && Array.isArray(offer?.endpoints)) {
    for (const ep of offer.endpoints) {
      if (!ep || typeof ep.host !== "string") continue;
      if (normHost(ep.host) === host && ep.meshProvider) return ep.meshProvider;
    }
  }
  if (host.startsWith("fd7a:115c:a1e0:")) return "tailscale";
  if (endpointKind === "vpn" && Array.isArray(offer?.endpoints)) {
    const providers = offer.endpoints
      .filter((ep) => ep?.kind === "vpn" && ep.meshProvider)
      .map((ep) => ep.meshProvider!);
    if (providers.length === 1) return providers[0];
  }
  return undefined;
}

/** True when `offer.endpoints` includes at least one NetBird P2P endpoint. */
export function mobileOfferHasNetBirdEndpoint(offer: DirectOffer | null | undefined): boolean {
  return Array.isArray(offer?.endpoints) && offer.endpoints.some((ep) => ep?.kind === "vpn" && ep.meshProvider === "netbird");
}

/** Computes mobile keepalive cadence & pong wait tuned for NetBird/VPN NAT pinholes vs LAN/WebRTC. */
export function resolveMobileDirectKeepaliveConfig(
  kind: DirectTransportRouteKind,
  hasActiveRtcStreams: boolean,
): { pingIntervalMs: number; pongWaitMs: number } {
  if (hasActiveRtcStreams) {
    return { pingIntervalMs: ACTIVE_MOBILE_RTC_PROBE_MS, pongWaitMs: ACTIVE_MOBILE_RTC_PROBE_MS };
  }
  if (kind === "vpn-p2p") {
    return { pingIntervalMs: DIRECT_VPN_KEEPALIVE_MS, pongWaitMs: DIRECT_VPN_PONG_WAIT_MS };
  }
  return { pingIntervalMs: DEFAULT_MOBILE_PING_MS, pongWaitMs: DEFAULT_MOBILE_PONG_WAIT_MS };
}

/** Computes NetBird-aware rapid jitter recovery backoff (`2s -> 4s -> 8s -> 15s -> 30s -> 60s`). */
export function computeMobileSmartDirectRetryMs(opts: {
  fails: number;
  hasNetBirdCandidate?: boolean;
  fallbackMs: number;
}): number {
  if (opts.hasNetBirdCandidate) {
    const idx = Math.max(0, Math.min(DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS.length - 1, Math.floor(opts.fails)));
    return DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS[idx]!;
  }
  return opts.fallbackMs;
}

export interface MobilePrioritizedDialItem {
  hostId: string;
  priority: "high" | "normal";
  tier: "subscribed" | "netbird_warm" | "standard";
}

/** Orders multi-device mobile hosts (`subscribed` -> `NetBird warm` -> `standard`) for parallel dialing. */
export function prioritizeMobileMultiHostDialOrder(
  hostIds: readonly string[],
  opts: { subscribedHostIds?: ReadonlySet<string>; netbirdKnownHostIds?: ReadonlySet<string> },
): MobilePrioritizedDialItem[] {
  const seen = new Set<string>();
  const out: MobilePrioritizedDialItem[] = [];
  for (const raw of hostIds) {
    const hostId = raw.trim();
    if (!hostId || seen.has(hostId)) continue;
    seen.add(hostId);
    const isSub = Boolean(opts.subscribedHostIds?.has(hostId));
    const isNb = Boolean(opts.netbirdKnownHostIds?.has(hostId));
    out.push({
      hostId,
      priority: isSub ? "high" : "normal",
      tier: isSub ? "subscribed" : isNb ? "netbird_warm" : "standard",
    });
  }
  const rank: Record<MobilePrioritizedDialItem["tier"], number> = {
    subscribed: 0,
    netbird_warm: 1,
    standard: 2,
  };
  return out.sort((a, b) => rank[a.tier] - rank[b.tier]);
}

/** Decides whether a silently probed Mobile TCP/NetBird direct link should replace Relay or WebRTC. */
export function shouldUpgradeMobileDirectLink(input: {
  currentKind: DirectTransportRouteKind | "relay";
  currentRttMs?: number | null;
  candidateKind: DirectTransportRouteKind;
  candidateRttMs?: number | null;
  relayRttMs?: number | null;
  candidateMeshProvider?: DirectMeshProvider | null;
}): { upgrade: boolean; reason: string } {
  if (input.currentKind === "local") return { upgrade: false, reason: "keep-local" };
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
      ? Math.max(MOBILE_SILENT_UPGRADE_MAX_RTT_MS, relayRtt * MOBILE_SILENT_UPGRADE_RELAY_FACTOR)
      : MOBILE_SILENT_UPGRADE_MAX_RTT_MS;
    return candRtt <= ceiling
      ? { upgrade: true, reason: input.candidateMeshProvider === "netbird" ? "relay-to-netbird-p2p" : "relay-to-direct" }
      : { upgrade: false, reason: "candidate-slower-than-relay-ceiling" };
  }

  if (DIRECT_TRANSPORT_ROUTE_PRIORITY[input.candidateKind] > DIRECT_TRANSPORT_ROUTE_PRIORITY[input.currentKind]) {
    return { upgrade: false, reason: "lower-priority-tier" };
  }

  if (
    (input.currentKind === "webrtc-p2p" || input.currentKind === "native-udp-p2p") &&
    (input.candidateKind === "lan-p2p" || input.candidateKind === "vpn-p2p" || input.candidateKind === "mapped-tcp-p2p")
  ) {
    if (curRtt === null || candRtt === null) {
      return { upgrade: true, reason: input.candidateMeshProvider === "netbird" ? "webrtc-to-netbird-p2p" : "webrtc-to-tcp-p2p" };
    }
    return candRtt <= curRtt * MOBILE_SILENT_UPGRADE_TCP_OVER_UDP_FACTOR
      ? { upgrade: true, reason: input.candidateMeshProvider === "netbird" ? "webrtc-to-netbird-p2p" : "webrtc-to-tcp-p2p" }
      : { upgrade: false, reason: "tcp-slower-than-webrtc" };
  }

  if (curRtt !== null && candRtt !== null && candRtt * DIRECT_ROUTE_SWITCH_HYSTERESIS < curRtt) {
    return { upgrade: true, reason: "lower-rtt-hysteresis-win" };
  }
  return { upgrade: false, reason: "hysteresis-hold" };
}

export interface MobileSilentUpgradeLinkLike {
  readonly open: boolean;
  readonly kind: DirectTransportRouteKind;
  readonly meshProvider?: DirectMeshProvider;
  getRttMs(): number | null;
  measureRtt(timeoutMs?: number): Promise<number | null>;
  close(): void;
}

/** Make-before-break silent background Relay/WebRTC -> NetBird/LAN P2P upgrader for Mobile. */
export class MobileSilentDirectUpgradeController<TLink extends MobileSilentUpgradeLinkLike> {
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
    if (!hostId) return false;
    if (currentKind !== "relay" && currentKind !== "webrtc-p2p" && currentKind !== "native-udp-p2p") return false;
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
    onPromote: (newLink: TLink, prevLink: TLink | undefined, reason: string) => void;
    onUnsupported?: () => void;
    isNetBirdKnown?: () => boolean;
    signal?: AbortSignal;
    force?: boolean;
  }): Promise<{ promoted: boolean; reason: string }> {
    if (opts.signal?.aborted) return { promoted: false, reason: "aborted" };
    const cur = opts.getCurrentLink();
    const curKind: DirectTransportRouteKind | "relay" = cur?.open ? cur.kind : "relay";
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
      const candRtt = candidate.getRttMs() ?? (await candidate.measureRtt(MOBILE_SILENT_UPGRADE_RTT_PROBE_MS));
      if (opts.signal?.aborted) {
        if (candidate.open) candidate.close();
        return { promoted: false, reason: "aborted" };
      }
      if (!candidate.open) {
        this.recordFailure(opts.hostId, Boolean(opts.isNetBirdKnown?.()));
        return { promoted: false, reason: "candidate-closed-during-probe" };
      }
      const latest = opts.getCurrentLink();
      const latestKind: DirectTransportRouteKind | "relay" = latest?.open ? latest.kind : "relay";
      const decision = shouldUpgradeMobileDirectLink({
        currentKind: latestKind,
        currentRttMs: latest?.open ? latest.getRttMs() : null,
        candidateKind: candidate.kind,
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
      opts.onPromote(candidate, latest, decision.reason);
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
    onPromote: (hostId: string, newLink: TLink, prevLink: TLink | undefined, reason: string) => void;
    onUnsupported?: (hostId: string) => void;
  }): number {
    if (opts.signal?.aborted) return 0;
    const ordered = prioritizeMobileMultiHostDialOrder(opts.remoteHostIds, {
      subscribedHostIds: opts.subscribedHostIds,
      netbirdKnownHostIds: opts.netbirdKnownHostIds,
    });
    let budget = Math.max(1, Math.floor(opts.maxPerSweep ?? DIRECT_MULTI_HOST_CONCURRENCY));
    let launched = 0;
    for (const item of ordered) {
      if (budget <= 0) break;
      if (opts.isHostSkipped?.(item.hostId)) continue;
      const cur = opts.getCurrentLink(item.hostId);
      const curKind: DirectTransportRouteKind | "relay" = cur?.open ? cur.kind : "relay";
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

  /** Resets exponential failure backoff on foreground resume / network switch while keeping permanent unsupported marks. */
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

/** Pure transport diagnostics formatter shared by Mobile `getDirectTransportInfo`. */
export function buildMobileDirectTransportInfo<TTraffic>(opts: {
  link: { open: boolean; kind: DirectTransportRouteKind; meshProvider?: DirectMeshProvider; addr: string; getRttMs(): number | null; isDegradedForInteractive(relayRtt?: number | null): boolean } | null;
  traffic: TTraffic;
  relayOnline: boolean;
  relayRttMs: number | null;
}): {
  kind: DirectTransportRouteKind | "relay";
  traffic: TTraffic;
  isDirect: boolean;
  label: string;
  meshProvider?: DirectMeshProvider;
  statusText: string;
  addr: string | null;
  rttMs: number | null;
} {
  const { link, traffic, relayOnline, relayRttMs } = opts;
  if (link?.open && !(link.kind === "webrtc-p2p" && link.isDegradedForInteractive(relayRttMs))) {
    const isRtc = link.kind === "webrtc-p2p";
    const rttMs = link.getRttMs();
    return {
      kind: link.kind,
      traffic,
      isDirect: true,
      label: formatDirectMeshRouteLabel(link.kind, link.meshProvider).label,
      ...(link.meshProvider ? { meshProvider: link.meshProvider } : {}),
      statusText: formatDirectRouteStatusPill({ kind: link.kind, meshProvider: link.meshProvider, rttMs }),
      addr: isRtc ? null : link.addr,
      rttMs,
    };
  }
  const label = relayOnline ? "中继转发" : "中继已断开";
  return {
    kind: "relay",
    traffic,
    isDirect: false,
    label,
    statusText: relayOnline && relayRttMs ? `中继转发 · ${Math.round(relayRttMs)}ms` : label,
    addr: null,
    rttMs: relayRttMs,
  };
}

export function classifyDirectAddr(
  addr: string,
  endpointKind?: string | null,
  meshProvider?: DirectMeshProvider | null,
): { kind: DirectTransportRouteKind; label: string } {
  const kind = classifyDirectRouteKind(addr, { endpointKind });
  if (kind === "local") return { kind, label: "本机直连" };
  if (kind === "vpn-p2p") return { kind, label: meshProvider === "netbird" ? formatDirectMeshRouteLabel("vpn-p2p", "netbird").label : "Tailscale 直连" };
  if (kind === "lan-p2p") return { kind, label: "局域网直连" };
  return { kind, label: formatDirectRouteLabel(kind).label };
}
