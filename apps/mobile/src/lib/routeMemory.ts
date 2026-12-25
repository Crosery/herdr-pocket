/**
 * Mobile 7-Day Network-Fingerprint Route Memory, Hotspot/VPN-over-WiFi Detection & Fast Re-Probe.
 *
 * Parity module with desktop `routeMemory.ts`: remembers fastest healthy route per
 * `(hostId, networkFingerprint)` for 7 days, enforces 1.3x RTT hysteresis and exponential failure
 * cooldown, detects iOS/Android personal hotspot (`bridge100`/`ap1`/tethering subnet) and
 * VPN-over-WiFi topologies, applies pure-Chinese `DirectRoutePreference` filtering, and schedules
 * `10s/20s/30s` fast direct re-probes after relay fallback.
 */
import {
  DIRECT_FAST_REPROBE_DELAYS_MS,
  DIRECT_ROUTE_FAIL_BACKOFF_BASE_MS,
  DIRECT_ROUTE_FAIL_BACKOFF_MAX_MS,
  DIRECT_ROUTE_MEMORY_TTL_MS,
  DIRECT_ROUTE_SWITCH_HYSTERESIS,
  isCgnatVpnDirectHost,
  normalizeDirectRoutePreference,
  parseDirectIpv4Octets,
  type DirectEndpoint,
  type DirectRoutePreference,
} from "@herdr-pocket/protocol";

const MOBILE_ROUTE_EMA_PREV_WEIGHT = 0.7;
const MOBILE_ROUTE_EMA_SAMPLE_WEIGHT = 0.3;
const MOBILE_MAX_HOST_BUCKETS = 48;
const MOBILE_MAX_ROUTES_PER_BUCKET = 12;

export interface MobileRouteMemoryEntry {
  routeKey: string;
  emaRttMs: number;
  lastSuccessAt: number;
  failCount: number;
  cooldownUntil: number;
  lastUpdatedAt: number;
}

export interface MobileNetworkTopologyInput {
  interfaceNames?: readonly string[];
  localAddrs?: readonly string[];
  wifiConnected?: boolean;
  cellularConnected?: boolean;
  vpnActive?: boolean;
}

export interface MobileNetworkTopologyHints {
  isPersonalHotspot: boolean;
  isVpnOverWifi: boolean;
  hotspotInterfaces: string[];
  vpnInterfaces: string[];
}

const MOBILE_HOTSPOT_IFACE_RE = /^(?:bridge100|ap\d+|pdp_ip\d+|rndis\d+|usb\d+)$/i;
const MOBILE_WIFI_IFACE_RE = /^(?:en\d+|wlan\d+|wlp\S+|wi-fi|wifi)$/i;
const MOBILE_VPN_IFACE_RE = /^(?:utun\d+|tun\d+|tailscale\d*|wg\d+|zt\S+|ipsec\d*)$/i;

function isMobileHotspotSubnetIpv4(addr: string): boolean {
  const oct = parseDirectIpv4Octets(addr);
  if (!oct) return false;
  return (oct[0] === 172 && oct[1] === 20 && oct[2] === 10) ||
    (oct[0] === 192 && oct[1] === 168 && oct[2] === 43);
}

export function detectMobileNetworkTopology(input: MobileNetworkTopologyInput): MobileNetworkTopologyHints {
  const ifaces = input.interfaceNames ?? [];
  const addrs = input.localAddrs ?? [];
  const hotspotInterfaces = ifaces.filter((n) => MOBILE_HOTSPOT_IFACE_RE.test(n.trim()));
  const vpnInterfaces = ifaces.filter((n) => MOBILE_VPN_IFACE_RE.test(n.trim()));
  const hasWifi = Boolean(input.wifiConnected) || ifaces.some((n) => MOBILE_WIFI_IFACE_RE.test(n.trim()));
  const hasHotspotSubnet = addrs.some((a) => isMobileHotspotSubnetIpv4(a));
  const hasVpn = Boolean(input.vpnActive) || vpnInterfaces.length > 0 || addrs.some((a) => isCgnatVpnDirectHost(a));
  return {
    isPersonalHotspot: hotspotInterfaces.length > 0 || hasHotspotSubnet,
    isVpnOverWifi: hasWifi && hasVpn,
    hotspotInterfaces,
    vpnInterfaces,
  };
}

export function shouldSwitchMobileRoute(
  currentRttMs: number,
  candidateRttMs: number,
  hysteresis = DIRECT_ROUTE_SWITCH_HYSTERESIS,
): boolean {
  if (!Number.isFinite(candidateRttMs) || candidateRttMs <= 0) return false;
  if (!Number.isFinite(currentRttMs) || currentRttMs <= 0) return true;
  return candidateRttMs * hysteresis < currentRttMs;
}

export function computeMobileRouteFailBackoffMs(
  failCount: number,
  baseMs = DIRECT_ROUTE_FAIL_BACKOFF_BASE_MS,
  maxMs = DIRECT_ROUTE_FAIL_BACKOFF_MAX_MS,
): number {
  const n = Math.max(1, Math.floor(failCount));
  return Math.min(maxMs, Math.floor(baseMs * 2 ** (n - 1)));
}

export function nextMobileFastReprobeDelayMs(attemptIndex: number): number {
  const idx = Math.max(0, Math.min(DIRECT_FAST_REPROBE_DELAYS_MS.length - 1, Math.floor(attemptIndex)));
  return DIRECT_FAST_REPROBE_DELAYS_MS[idx]!;
}

export function isMobileVirtualMeshEndpoint(ep: Pick<DirectEndpoint, "host" | "kind">): boolean {
  return ep.kind === "vpn" || isCgnatVpnDirectHost(ep.host);
}

export function filterMobileEndpointsByPreference(
  endpoints: readonly DirectEndpoint[],
  preference: DirectRoutePreference,
): DirectEndpoint[] {
  if (preference === "relay_only") return [];
  if (preference === "no_tailnet") {
    return endpoints.filter((ep) => !isMobileVirtualMeshEndpoint(ep));
  }
  if (preference === "tailnet_only") {
    const vpn = endpoints.filter((ep) => isMobileVirtualMeshEndpoint(ep));
    const others = endpoints.filter((ep) => !isMobileVirtualMeshEndpoint(ep));
    return [...vpn, ...others];
  }
  return [...endpoints];
}

export function mobileRouteKey(ep: Pick<DirectEndpoint, "host" | "port" | "kind">): string {
  return `${ep.kind}:${ep.host.trim().toLowerCase()}:${ep.port}`;
}

export class MobileRouteMemory {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private buckets = new Map<string, Map<string, MobileRouteMemoryEntry>>();
  private preference: DirectRoutePreference = "auto";

  constructor(opts?: { ttlMs?: number; now?: () => number }) {
    this.ttlMs = Math.max(60_000, Math.floor(opts?.ttlMs ?? DIRECT_ROUTE_MEMORY_TTL_MS));
    this.now = opts?.now ?? (() => Date.now());
  }

  getRoutePreference(): DirectRoutePreference {
    return this.preference;
  }

  setRoutePreference(pref: DirectRoutePreference): DirectRoutePreference {
    this.preference = normalizeDirectRoutePreference(pref);
    return this.preference;
  }

  private bucketKey(hostId: string, fingerprint: string): string {
    return `${hostId.trim()}::${fingerprint.trim() || "default"}`;
  }

  pruneExpired(nowMs = this.now()): void {
    const cutoff = nowMs - this.ttlMs;
    for (const [bKey, map] of this.buckets) {
      for (const [rKey, item] of map) {
        if (item.lastUpdatedAt < cutoff) map.delete(rKey);
      }
      if (map.size === 0) this.buckets.delete(bKey);
    }
  }

  recordSuccess(hostId: string, fingerprint: string, routeKey: string, rttMs: number, nowMs = this.now()): void {
    const t = Math.floor(nowMs);
    const safeRtt = Math.max(1, Math.round(Number.isFinite(rttMs) ? rttMs : 50));
    const bKey = this.bucketKey(hostId, fingerprint);
    let routes = this.buckets.get(bKey);
    if (!routes) {
      routes = new Map();
      this.buckets.set(bKey, routes);
    }
    const prev = routes.get(routeKey);
    const emaRttMs = prev && prev.emaRttMs > 0
      ? Math.round(prev.emaRttMs * MOBILE_ROUTE_EMA_PREV_WEIGHT + safeRtt * MOBILE_ROUTE_EMA_SAMPLE_WEIGHT)
      : safeRtt;
    routes.set(routeKey, {
      routeKey,
      emaRttMs,
      lastSuccessAt: t,
      failCount: 0,
      cooldownUntil: 0,
      lastUpdatedAt: t,
    });
    this.trimBounds();
  }

  recordFailure(hostId: string, fingerprint: string, routeKey: string, nowMs = this.now()): number {
    const t = Math.floor(nowMs);
    const bKey = this.bucketKey(hostId, fingerprint);
    let routes = this.buckets.get(bKey);
    if (!routes) {
      routes = new Map();
      this.buckets.set(bKey, routes);
    }
    const prev = routes.get(routeKey);
    const failCount = (prev?.failCount ?? 0) + 1;
    const backoffMs = computeMobileRouteFailBackoffMs(failCount);
    routes.set(routeKey, {
      routeKey,
      emaRttMs: prev?.emaRttMs ?? 0,
      lastSuccessAt: prev?.lastSuccessAt ?? 0,
      failCount,
      cooldownUntil: t + backoffMs,
      lastUpdatedAt: t,
    });
    this.trimBounds();
    return backoffMs;
  }

  getEntry(hostId: string, fingerprint: string, routeKey: string, nowMs = this.now()): MobileRouteMemoryEntry | null {
    this.pruneExpired(nowMs);
    return this.buckets.get(this.bucketKey(hostId, fingerprint))?.get(routeKey) ?? null;
  }

  rankEndpoints(
    hostId: string,
    fingerprint: string,
    endpoints: readonly DirectEndpoint[],
    opts?: { preference?: DirectRoutePreference; nowMs?: number; topology?: MobileNetworkTopologyHints },
  ): DirectEndpoint[] {
    const t = Math.floor(opts?.nowMs ?? this.now());
    this.pruneExpired(t);
    const pref = opts?.preference ?? this.preference;
    const filtered = filterMobileEndpointsByPreference(endpoints, pref);
    if (filtered.length <= 1) return filtered;

    const routes = this.buckets.get(this.bucketKey(hostId, fingerprint));
    const healthy: Array<{ ep: DirectEndpoint; score: number; idx: number }> = [];
    const cooled: Array<{ ep: DirectEndpoint; cooldownUntil: number; idx: number }> = [];

    filtered.forEach((ep, idx) => {
      const rec = routes?.get(mobileRouteKey(ep));
      if (rec && rec.cooldownUntil > t) {
        cooled.push({ ep, cooldownUntil: rec.cooldownUntil, idx });
        return;
      }
      let score = idx * 100;
      if (rec && rec.lastSuccessAt > 0 && rec.emaRttMs > 0) {
        score = rec.emaRttMs - 1_000;
      }
      if (opts?.topology?.isVpnOverWifi && pref === "auto" && isMobileVirtualMeshEndpoint(ep)) {
        score += 120;
      }
      if (opts?.topology?.isPersonalHotspot && ep.kind === "lan") {
        score -= 80;
      }
      healthy.push({ ep, score, idx });
    });

    healthy.sort((a, b) => a.score - b.score || a.idx - b.idx);
    cooled.sort((a, b) => a.cooldownUntil - b.cooldownUntil || a.idx - b.idx);
    return healthy.length > 0
      ? [...healthy.map((x) => x.ep), ...cooled.map((x) => x.ep)]
      : cooled.map((x) => x.ep);
  }

  private trimBounds(): void {
    while (this.buckets.size > MOBILE_MAX_HOST_BUCKETS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    for (const routes of this.buckets.values()) {
      while (routes.size > MOBILE_MAX_ROUTES_PER_BUCKET) {
        const oldest = routes.keys().next().value;
        if (oldest === undefined) break;
        routes.delete(oldest);
      }
    }
  }
}

export const mobileRouteMemory = new MobileRouteMemory();
