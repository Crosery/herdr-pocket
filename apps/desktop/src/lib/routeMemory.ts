/**
 * Desktop 7-Day Network-Fingerprint Route Memory, Hysteresis, Topology Detection & Fast Re-Probe.
 *
 * Remembers fastest healthy direct route per `(hostId, networkFingerprint)` for 7 days, prevents
 * oscillation via `1.3x` RTT hysteresis, applies exponential failure cooldown, detects personal
 * hotspot (`bridge100`/`ap1`/hotspot subnet) and VPN-over-WiFi topologies, enforces pure-Chinese
 * `DirectRoutePreference` filtering, and drives `10s/20s/30s` fast direct re-probing after relay
 * fallback.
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

const ROUTE_MEMORY_STORAGE_KEY = "herdr.direct.routeMemory.v1";
const ROUTE_PREF_STORAGE_KEY = "herdr.direct.routePreference.v1";
const ROUTE_EMA_PREV_WEIGHT = 0.7;
const ROUTE_EMA_SAMPLE_WEIGHT = 0.3;
const MAX_STORED_HOST_FINGERPRINTS = 64;
const MAX_ROUTES_PER_KEY = 12;
const IPV6_PREFIX_HEXTET_COUNT = 3;
const MAX_FINGERPRINT_PREFIXES = 3;

export interface RouteMemoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface RouteMemoryEntry {
  routeKey: string;
  emaRttMs: number;
  lastSuccessAt: number;
  failCount: number;
  cooldownUntil: number;
  lastUpdatedAt: number;
}

export interface NetworkTopologyInput {
  interfaceNames?: readonly string[];
  localAddrs?: readonly string[];
  wifiConnected?: boolean;
  vpnActive?: boolean;
}

export interface NetworkTopologyHints {
  isPersonalHotspot: boolean;
  isVpnOverWifi: boolean;
  hotspotInterfaces: string[];
  vpnInterfaces: string[];
}

const HOTSPOT_IFACE_RE = /^(?:bridge100|ap\d+|pdp_ip\d+)$/i;
const WIFI_IFACE_RE = /^(?:en\d+|wlan\d+|wlp\S+|wi-fi|wifi)$/i;
const VPN_IFACE_RE = /^(?:utun\d+|tun\d+|wt\d*|netbird\S*|tailscale\d*|wg\d+|zt\S+|ipsec\d*)$/i;

function isHotspotSubnetIpv4(addr: string): boolean {
  const oct = parseDirectIpv4Octets(addr);
  if (!oct) return false;
  // iOS Personal Hotspot (RFC 1918 class-B tethering prefix) & Android Tethering (class-C prefix)
  return (oct[0] === 172 && oct[1] === 20 && oct[2] === 10) ||
    (oct[0] === 192 && oct[1] === 168 && oct[2] === 43);
}

/** Detects personal hotspot (`bridge100`/`ap1`/tether subnet) and VPN-over-WiFi topologies. */
export function detectNetworkTopologyHints(input: NetworkTopologyInput): NetworkTopologyHints {
  const ifaces = input.interfaceNames ?? [];
  const addrs = input.localAddrs ?? [];
  const hotspotInterfaces = ifaces.filter((n) => HOTSPOT_IFACE_RE.test(n.trim()));
  const vpnInterfaces = ifaces.filter((n) => VPN_IFACE_RE.test(n.trim()));
  const hasWifiIface = Boolean(input.wifiConnected) || ifaces.some((n) => WIFI_IFACE_RE.test(n.trim()));
  const hasHotspotSubnet = addrs.some((a) => isHotspotSubnetIpv4(a));
  const hasVpnAddr = Boolean(input.vpnActive) || vpnInterfaces.length > 0 || addrs.some((a) => isCgnatVpnDirectHost(a));
  return {
    isPersonalHotspot: hotspotInterfaces.length > 0 || hasHotspotSubnet,
    isVpnOverWifi: hasWifiIface && hasVpnAddr,
    hotspotInterfaces,
    vpnInterfaces,
  };
}

/** Returns true ONLY when `candidateRttMs` beats `currentRttMs` by the 1.3x hysteresis margin. */
export function shouldSwitchRouteWithHysteresis(
  currentRttMs: number,
  candidateRttMs: number,
  hysteresis = DIRECT_ROUTE_SWITCH_HYSTERESIS,
): boolean {
  if (!Number.isFinite(candidateRttMs) || candidateRttMs <= 0) return false;
  if (!Number.isFinite(currentRttMs) || currentRttMs <= 0) return true;
  return candidateRttMs * hysteresis < currentRttMs;
}

/** Computes exponential failure cooldown (ms) for a failing direct endpoint. */
export function computeRouteFailureBackoffMs(
  failCount: number,
  baseMs = DIRECT_ROUTE_FAIL_BACKOFF_BASE_MS,
  maxMs = DIRECT_ROUTE_FAIL_BACKOFF_MAX_MS,
): number {
  const n = Math.max(1, Math.floor(failCount));
  return Math.min(maxMs, Math.floor(baseMs * 2 ** (n - 1)));
}

/** Fast direct re-probe interval sequence (`10s -> 20s -> 30s`) after falling back to relay. */
export function nextFastDirectReprobeDelayMs(attemptIndex: number): number {
  const idx = Math.max(0, Math.min(DIRECT_FAST_REPROBE_DELAYS_MS.length - 1, Math.floor(attemptIndex)));
  return DIRECT_FAST_REPROBE_DELAYS_MS[idx]!;
}

export function isTailnetOrVirtualMeshEndpoint(ep: Pick<DirectEndpoint, "host" | "kind">): boolean {
  return ep.kind === "vpn" || isCgnatVpnDirectHost(ep.host);
}

/** Filters and orders direct TCP endpoints according to the user's `DirectRoutePreference`. */
export function filterEndpointsByRoutePreference(
  endpoints: readonly DirectEndpoint[],
  preference: DirectRoutePreference,
): DirectEndpoint[] {
  if (preference === "relay_only") return [];
  if (preference === "no_tailnet") {
    return endpoints.filter((ep) => !isTailnetOrVirtualMeshEndpoint(ep));
  }
  if (preference === "tailnet_only") {
    const vpn = endpoints.filter((ep) => isTailnetOrVirtualMeshEndpoint(ep));
    const others = endpoints.filter((ep) => !isTailnetOrVirtualMeshEndpoint(ep));
    return [...vpn, ...others];
  }
  return [...endpoints];
}

export function routeKeyForEndpoint(ep: Pick<DirectEndpoint, "host" | "port" | "kind">): string {
  return `${ep.kind}:${ep.host.trim().toLowerCase()}:${ep.port}`;
}

/**
 * Derives a stable, privacy-safe network fingerprint from local/offered subnet prefixes & browser
 * connection type (never hardcoded `"default"` so switching Wi-Fi/hotspot/VPN isolates route memory).
 */
export function computeNetworkFingerprint(addrs?: readonly string[], connTypeHint?: string): string {
  const prefixes: string[] = [];
  for (const raw of addrs ?? []) {
    const clean = raw.trim().toLowerCase().replace(/^\[+|\]+$/g, "");
    const oct = parseDirectIpv4Octets(clean);
    if (oct) {
      prefixes.push(`v4:${oct[0]}.${oct[1]}.${oct[2]}`);
      continue;
    }
    if (clean.includes(":")) {
      const segs = clean.split(":").slice(0, IPV6_PREFIX_HEXTET_COUNT).join(":");
      if (segs) prefixes.push(`v6:${segs}`);
    }
  }
  const navConn = typeof navigator !== "undefined"
    ? (navigator as Navigator & { connection?: { type?: string; effectiveType?: string } }).connection
    : undefined;
  const linkKind = connTypeHint?.trim() || navConn?.type || navConn?.effectiveType || "net";
  const uniq = [...new Set(prefixes)].sort().slice(0, MAX_FINGERPRINT_PREFIXES);
  return uniq.length > 0 ? `${linkKind}|${uniq.join(",")}` : linkKind;
}

/**
 * Schedules bounded `10s -> 20s -> 30s` fast direct re-probes after falling back to relay.
 */
export class DirectFastReprobeScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;

  schedule(onProbe: (attempt: number) => void, shouldContinue: () => boolean): void {
    this.stop();
    const arm = () => {
      if (!shouldContinue()) { this.stop(); return; }
      const delayMs = nextFastDirectReprobeDelayMs(this.attempt);
      const curAttempt = this.attempt;
      this.attempt += 1;
      this.timer = setTimeout(() => {
        this.timer = null;
        if (!shouldContinue()) return;
        onProbe(curAttempt);
        if (this.attempt < DIRECT_FAST_REPROBE_DELAYS_MS.length) arm();
      }, delayMs);
    };
    arm();
  }

  stop(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.attempt = 0;
  }
}

function defaultStorage(): RouteMemoryStorage | null {
  try {
    if (typeof globalThis.localStorage !== "undefined") return globalThis.localStorage;
  } catch {
    // ignore private mode / SSR
  }
  return null;
}

export class DirectRouteMemory {
  private readonly storage: RouteMemoryStorage | null;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private buckets = new Map<string, Map<string, RouteMemoryEntry>>();
  private preference: DirectRoutePreference = "auto";

  constructor(opts?: {
    storage?: RouteMemoryStorage | null;
    ttlMs?: number;
    now?: () => number;
  }) {
    this.storage = opts?.storage === undefined ? defaultStorage() : opts.storage;
    this.ttlMs = Math.max(60_000, Math.floor(opts?.ttlMs ?? DIRECT_ROUTE_MEMORY_TTL_MS));
    this.now = opts?.now ?? (() => Date.now());
    this.load();
  }

  getRoutePreference(): DirectRoutePreference {
    return this.preference;
  }

  setRoutePreference(pref: DirectRoutePreference): DirectRoutePreference {
    this.preference = normalizeDirectRoutePreference(pref);
    this.persist();
    return this.preference;
  }

  private bucketKey(hostId: string, fingerprint: string): string {
    return `${hostId.trim()}::${fingerprint.trim() || "default"}`;
  }

  pruneExpired(nowMs = this.now()): void {
    const cutoff = nowMs - this.ttlMs;
    for (const [bKey, routes] of this.buckets) {
      for (const [rKey, entry] of routes) {
        if (entry.lastUpdatedAt < cutoff) routes.delete(rKey);
      }
      if (routes.size === 0) this.buckets.delete(bKey);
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
      ? Math.round(prev.emaRttMs * ROUTE_EMA_PREV_WEIGHT + safeRtt * ROUTE_EMA_SAMPLE_WEIGHT)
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
    this.persist();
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
    const backoffMs = computeRouteFailureBackoffMs(failCount);
    routes.set(routeKey, {
      routeKey,
      emaRttMs: prev?.emaRttMs ?? 0,
      lastSuccessAt: prev?.lastSuccessAt ?? 0,
      failCount,
      cooldownUntil: t + backoffMs,
      lastUpdatedAt: t,
    });
    this.trimBounds();
    this.persist();
    return backoffMs;
  }

  getEntry(hostId: string, fingerprint: string, routeKey: string, nowMs = this.now()): RouteMemoryEntry | null {
    this.pruneExpired(nowMs);
    return this.buckets.get(this.bucketKey(hostId, fingerprint))?.get(routeKey) ?? null;
  }

  /**
   * Ranks candidate direct endpoints using `DirectRoutePreference`, 7-day learned RTT,
   * and exponential failure cooldowns (never dropping all candidates if all are cooled down).
   */
  rankEndpoints(
    hostId: string,
    fingerprint: string,
    endpoints: readonly DirectEndpoint[],
    opts?: { preference?: DirectRoutePreference; nowMs?: number; topology?: NetworkTopologyHints },
  ): DirectEndpoint[] {
    const t = Math.floor(opts?.nowMs ?? this.now());
    this.pruneExpired(t);
    const pref = opts?.preference ?? this.preference;
    const filtered = filterEndpointsByRoutePreference(endpoints, pref);
    if (filtered.length <= 1) return filtered;

    const routes = this.buckets.get(this.bucketKey(hostId, fingerprint));
    const rankGroup = (group: readonly DirectEndpoint[]): DirectEndpoint[] => {
      if (group.length <= 1) return [...group];
      const healthy: Array<{ ep: DirectEndpoint; score: number; idx: number }> = [];
      const cooled: Array<{ ep: DirectEndpoint; cooldownUntil: number; idx: number }> = [];
      group.forEach((ep, idx) => {
        const rec = routes?.get(routeKeyForEndpoint(ep));
        if (rec && rec.cooldownUntil > t) {
          cooled.push({ ep, cooldownUntil: rec.cooldownUntil, idx });
          return;
        }
        let score = idx * 100;
        if (rec && rec.lastSuccessAt > 0 && rec.emaRttMs > 0) {
          score = rec.emaRttMs - 1_000;
        }
        if (opts?.topology?.isVpnOverWifi && pref === "auto" && isTailnetOrVirtualMeshEndpoint(ep)) {
          score += 120;
        }
        if (opts?.topology?.isPersonalHotspot && ep.kind === "lan") {
          score -= 80;
        }
        healthy.push({ ep, score, idx });
      });
      healthy.sort((a, b) => a.score - b.score || a.idx - b.idx);
      // Apply 1.3x RTT hysteresis between top learned candidates to avoid route flapping on close RTTs.
      if (healthy.length >= 2) {
        const topRec = routes?.get(routeKeyForEndpoint(healthy[0]!.ep));
        const secondRec = routes?.get(routeKeyForEndpoint(healthy[1]!.ep));
        if (
          topRec && secondRec && topRec.emaRttMs > 0 && secondRec.emaRttMs > 0 &&
          secondRec.lastSuccessAt > topRec.lastSuccessAt &&
          !shouldSwitchRouteWithHysteresis(secondRec.emaRttMs, topRec.emaRttMs)
        ) {
          const tmp = healthy[0]!; healthy[0] = healthy[1]!; healthy[1] = tmp;
        }
      }
      cooled.sort((a, b) => a.cooldownUntil - b.cooldownUntil || a.idx - b.idx);
      return healthy.length > 0
        ? [...healthy.map((x) => x.ep), ...cooled.map((x) => x.ep)]
        : cooled.map((x) => x.ep);
    };
    if (pref === "tailnet_only") {
      // Explicit "优先虚拟组网" MUST keep VPN/mesh strictly ahead of stale learned LAN entries, while keeping LAN as fallback.
      const vpnOnly = filtered.filter((ep) => isTailnetOrVirtualMeshEndpoint(ep));
      const fallback = filtered.filter((ep) => !isTailnetOrVirtualMeshEndpoint(ep));
      return [...rankGroup(vpnOnly), ...rankGroup(fallback)];
    }
    return rankGroup(filtered);
  }

  private trimBounds(): void {
    while (this.buckets.size > MAX_STORED_HOST_FINGERPRINTS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    for (const routes of this.buckets.values()) {
      while (routes.size > MAX_ROUTES_PER_KEY) {
        const oldest = routes.keys().next().value;
        if (oldest === undefined) break;
        routes.delete(oldest);
      }
    }
  }

  private load(): void {
    if (!this.storage) return;
    try {
      const savedPref = this.storage.getItem(ROUTE_PREF_STORAGE_KEY);
      if (savedPref) this.preference = normalizeDirectRoutePreference(savedPref);
      const raw = this.storage.getItem(ROUTE_MEMORY_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, RouteMemoryEntry[]>;
      if (!parsed || typeof parsed !== "object") return;
      for (const [bKey, list] of Object.entries(parsed)) {
        if (!Array.isArray(list)) continue;
        const map = new Map<string, RouteMemoryEntry>();
        for (const item of list) {
          if (item && typeof item.routeKey === "string") map.set(item.routeKey, item);
        }
        if (map.size > 0) this.buckets.set(bKey, map);
      }
      this.pruneExpired();
    } catch {
      // ignore corrupted storage safely
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(ROUTE_PREF_STORAGE_KEY, this.preference);
      const obj: Record<string, RouteMemoryEntry[]> = {};
      for (const [bKey, map] of this.buckets) {
        obj[bKey] = [...map.values()];
      }
      this.storage.setItem(ROUTE_MEMORY_STORAGE_KEY, JSON.stringify(obj));
    } catch {
      // ignore quota errors
    }
  }
}

export const desktopRouteMemory = new DirectRouteMemory();

/** Per-host bounded `10s -> 20s -> 30s` fast direct re-probe registry so relay fallbacks never strand a host. */
export class DirectFastReprobeRegistry {
  private readonly map = new Map<string, DirectFastReprobeScheduler>();

  schedule(hostId: string, onProbe: (attempt: number) => void, shouldContinue: () => boolean): void {
    if (!hostId || desktopRouteMemory.getRoutePreference() === "relay_only") return;
    let sched = this.map.get(hostId);
    if (!sched) {
      sched = new DirectFastReprobeScheduler();
      this.map.set(hostId, sched);
    }
    sched.schedule(onProbe, () => desktopRouteMemory.getRoutePreference() !== "relay_only" && shouldContinue());
  }

  stop(hostId: string): void {
    const sched = this.map.get(hostId);
    if (!sched) return;
    sched.stop();
    this.map.delete(hostId);
  }

  stopAll(): void {
    for (const sched of this.map.values()) sched.stop();
    this.map.clear();
  }
}

export interface DesktopActiveDirectLinkHandle {
  readonly open: boolean;
  readonly linkKind: string;
  close(): void;
}

/** Applies a RoutePreference change immediately: closes any non-compliant live direct link and triggers reprobe when appropriate. */
export function applyDesktopRoutePreferenceChange(
  hostId: string,
  raw: string,
  getDirectLink: (id: string) => DesktopActiveDirectLinkHandle | null,
  ensureDirectLinkNow: (id: string, force?: boolean) => void,
  memory: DirectRouteMemory = desktopRouteMemory,
): DirectRoutePreference {
  const next = memory.setRoutePreference(normalizeDirectRoutePreference(raw));
  const curLink = hostId ? getDirectLink(hostId) : null;
  if (curLink?.open && curLink.linkKind !== "local") {
    const nonCompliant =
      next === "relay_only" ||
      (next === "no_tailnet" && curLink.linkKind === "vpn-p2p") ||
      (next === "tailnet_only" && curLink.linkKind !== "vpn-p2p");
    if (nonCompliant) curLink.close();
  }
  if (next !== "relay_only" && hostId) ensureDirectLinkNow(hostId, true);
  return next;
}
