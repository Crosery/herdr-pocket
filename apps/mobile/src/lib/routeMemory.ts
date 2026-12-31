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
  DIRECT_LAN_PREFERENCE_GRACE_MS,
  DIRECT_OVERFLOW_DIAL_STAGGER_MS,
  DIRECT_ROUTE_FAIL_BACKOFF_BASE_MS,
  DIRECT_ROUTE_FAIL_BACKOFF_MAX_MS,
  DIRECT_ROUTE_MEMORY_TTL_MS,
  DIRECT_ROUTE_SWITCH_HYSTERESIS,
  isCgnatVpnDirectHost,
  normalizeDirectRoutePreference,
  parseDirectIpv4Octets,
  planFirstBatchDirectRace,
  type DirectEndpoint,
  type DirectRoutePreference,
  type PortalMobileZoomMode,
} from "@herdr-pocket/protocol";

export { planFirstBatchDirectRace };

const MOBILE_ROUTE_MEMORY_STORAGE_KEY = "herdr.mobile.direct.routeMemory.v1";
const MOBILE_ROUTE_PREF_STORAGE_KEY = "herdr.mobile.direct.routePreference.v1";
const MOBILE_ROUTE_EMA_PREV_WEIGHT = 0.7;
const MOBILE_ROUTE_EMA_SAMPLE_WEIGHT = 0.3;
const MOBILE_MAX_HOST_BUCKETS = 48;
const MOBILE_MAX_ROUTES_PER_BUCKET = 12;
const IPV6_PREFIX_HEXTET_COUNT = 3;
const MAX_FINGERPRINT_PREFIXES = 3;

export const MOBILE_ZOOM_FIT_SCALE = 1;
export const MOBILE_ZOOM_FILL_FALLBACK_SCALE = 1.35;
export const MOBILE_ZOOM_NATIVE_FALLBACK_SCALE = 2;
export const MOBILE_ZOOM_MAX_SCALE = 4;

export interface MobileRouteStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
}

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
const MOBILE_VPN_IFACE_RE = /^(?:utun\d+|tun\d+|wt\d*|nb\d+|netbird(?:\b|[\s_-].*|\d*)|tailscale\d*|wg\d+|zt\S+|ipsec\d*)$/i;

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

export function computeMobileNetworkFingerprint(addrs?: readonly string[], netKind = "mobile"): string {
  const prefixes: string[] = [];
  for (const raw of addrs ?? []) {
    const clean = raw.trim().toLowerCase().replace(/^\[+|\]+$/g, "");
    const oct = parseDirectIpv4Octets(clean);
    if (oct) { prefixes.push(`v4:${oct[0]}.${oct[1]}.${oct[2]}`); continue; }
    if (clean.includes(":")) {
      const segs = clean.split(":").slice(0, IPV6_PREFIX_HEXTET_COUNT).join(":");
      if (segs) prefixes.push(`v6:${segs}`);
    }
  }
  const uniq = [...new Set(prefixes)].sort().slice(0, MAX_FINGERPRINT_PREFIXES);
  return uniq.length > 0 ? `${netKind}|${uniq.join(",")}` : netKind;
}

/**
 * Computes mobile viewport zoom scale from actual frame & stage dimensions for `fit / fill / 1:1`,
 * using documented fallback constants only before frame dimensions are known.
 */
export function computeMobileZoomScale(
  mode: PortalMobileZoomMode,
  frameDims?: { width?: number; height?: number } | null,
  stageDims?: { width?: number; height?: number } | null,
): number {
  if (mode === "fit") return MOBILE_ZOOM_FIT_SCALE;
  const fw = frameDims?.width ?? 0;
  const fh = frameDims?.height ?? 0;
  const sw = stageDims?.width ?? 0;
  const sh = stageDims?.height ?? 0;
  if (fw > 0 && fh > 0 && sw > 0 && sh > 0) {
    const containScale = Math.min(sw / fw, sh / fh);
    const fitW = fw * containScale;
    const fitH = fh * containScale;
    if (mode === "fill") {
      const fillRatio = Math.max(sw / Math.max(1, fitW), sh / Math.max(1, fitH));
      return Math.min(MOBILE_ZOOM_MAX_SCALE, Math.max(MOBILE_ZOOM_FIT_SCALE, Number(fillRatio.toFixed(2))));
    }
    const nativeRatio = Math.max(fw / Math.max(1, fitW), fh / Math.max(1, fitH));
    return Math.min(MOBILE_ZOOM_MAX_SCALE, Math.max(MOBILE_ZOOM_FIT_SCALE, Number(nativeRatio.toFixed(2))));
  }
  return mode === "fill" ? MOBILE_ZOOM_FILL_FALLBACK_SCALE : MOBILE_ZOOM_NATIVE_FALLBACK_SCALE;
}

export class MobileFastReprobeScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;

  schedule(onProbe: (attempt: number) => void, shouldContinue: () => boolean): void {
    this.stop();
    const arm = () => {
      if (!shouldContinue()) { this.stop(); return; }
      const delayMs = nextMobileFastReprobeDelayMs(this.attempt);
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

function defaultMobileStorage(): MobileRouteStorage | null {
  try {
    if (typeof globalThis.localStorage !== "undefined") return globalThis.localStorage;
  } catch { /* ignore */ }
  return null;
}

export class MobileRouteMemory {
  private storage: MobileRouteStorage | null;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private buckets = new Map<string, Map<string, MobileRouteMemoryEntry>>();
  private preference: DirectRoutePreference = "auto";

  constructor(opts?: { storage?: MobileRouteStorage | null; ttlMs?: number; now?: () => number }) {
    this.storage = opts?.storage === undefined ? defaultMobileStorage() : opts.storage;
    this.ttlMs = Math.max(60_000, Math.floor(opts?.ttlMs ?? DIRECT_ROUTE_MEMORY_TTL_MS));
    this.now = opts?.now ?? (() => Date.now());
    void this.hydrate();
  }

  attachStorage(storage: MobileRouteStorage | null): Promise<void> {
    this.storage = storage;
    return this.hydrate();
  }

  hasPersistentStorage(): boolean {
    return this.storage !== null;
  }

  async hydrate(): Promise<void> {
    if (!this.storage) return;
    try {
      const savedPref = await this.storage.getItem(MOBILE_ROUTE_PREF_STORAGE_KEY);
      if (savedPref) this.preference = normalizeDirectRoutePreference(savedPref);
      const raw = await this.storage.getItem(MOBILE_ROUTE_MEMORY_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, MobileRouteMemoryEntry[]>;
      if (!parsed || typeof parsed !== "object") return;
      for (const [bKey, list] of Object.entries(parsed)) {
        if (!Array.isArray(list)) continue;
        const map = new Map<string, MobileRouteMemoryEntry>();
        for (const item of list) if (item && typeof item.routeKey === "string") map.set(item.routeKey, item);
        if (map.size > 0) this.buckets.set(bKey, map);
      }
      this.pruneExpired();
    } catch { /* ignore corrupted storage */ }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      void this.storage.setItem(MOBILE_ROUTE_PREF_STORAGE_KEY, this.preference);
      const obj: Record<string, MobileRouteMemoryEntry[]> = {};
      for (const [bKey, map] of this.buckets) obj[bKey] = [...map.values()];
      void this.storage.setItem(MOBILE_ROUTE_MEMORY_STORAGE_KEY, JSON.stringify(obj));
    } catch { /* ignore storage errors */ }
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
    this.persist();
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
    const rankGroup = (group: readonly DirectEndpoint[]): DirectEndpoint[] => {
      if (group.length <= 1) return [...group];
      const healthy: Array<{ ep: DirectEndpoint; score: number; idx: number }> = [];
      const cooled: Array<{ ep: DirectEndpoint; cooldownUntil: number; idx: number }> = [];
      group.forEach((ep, idx) => {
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
      if (healthy.length >= 2) {
        const topRec = routes?.get(mobileRouteKey(healthy[0]!.ep));
        const secondRec = routes?.get(mobileRouteKey(healthy[1]!.ep));
        if (
          topRec && secondRec && topRec.emaRttMs > 0 && secondRec.emaRttMs > 0 &&
          secondRec.lastSuccessAt > topRec.lastSuccessAt &&
          !shouldSwitchMobileRoute(secondRec.emaRttMs, topRec.emaRttMs)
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
      const vpnOnly = filtered.filter((ep) => isMobileVirtualMeshEndpoint(ep));
      const fallback = filtered.filter((ep) => !isMobileVirtualMeshEndpoint(ep));
      return [...rankGroup(vpnOnly), ...rankGroup(fallback)];
    }
    return rankGroup(filtered);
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

/**
 * Bounded healthy-LAN preference latch for concurrent first-batch LAN + VPN dialing on Mobile:
 * in `auto` mode, defers a VPN winner for up to `DIRECT_LAN_PREFERENCE_GRACE_MS` (25ms) only while
 * at least one first-batch LAN probe is still in flight; commits VPN immediately if all LAN probes fail.
 */
export interface MobileLanGraceLatch<T> {
  onLanSettled(commit: (v: T) => void, closeLoser?: (v: T) => void): void;
  onCandidateWon(lane: "lan" | "vpn" | "other", value: T, commit: (v: T) => void, closeLoser: (v: T) => void): "committed" | "deferred" | "closed";
  onDeferredDropped(value: T, commit: (v: T) => void, closeLoser: (v: T) => void): boolean;
  flushIfAllDone(commit: (v: T) => void, closeLoser?: (v: T) => void): boolean;
  cancel(closeLoser: (v: T) => void): void;
}

export function createMobileLanGraceLatch<T>(
  pendingLanCount: number,
  preferLanOverVpn: boolean,
  graceMs = DIRECT_LAN_PREFERENCE_GRACE_MS,
  isAlive?: (value: T) => boolean,
): MobileLanGraceLatch<T> {
  let pendingLan = Math.max(0, Math.floor(pendingLanCount));
  const useGrace = Boolean(preferLanOverVpn && graceMs > 0 && pendingLan > 0);
  const alive = (v: T) => (isAlive ? isAlive(v) : true);
  let committed = false;
  let deferred: { value: T; lane: "vpn" | "other"; timer: ReturnType<typeof setTimeout> } | null = null;
  let backup: { value: T; lane: "other" } | null = null;

  const dropBackup = (closeLoser?: (v: T) => void, keep?: T) => {
    if (!backup) return;
    const b = backup;
    backup = null;
    if (b.value !== keep) closeLoser?.(b.value);
  };
  const dropPrimary = (closeLoser?: (v: T) => void, keep?: T) => {
    if (!deferred) return;
    const d = deferred;
    deferred = null;
    clearTimeout(d.timer);
    if (d.value !== keep) closeLoser?.(d.value);
  };
  const commitNow = (val: T, commit: (v: T) => void, closeLoser?: (v: T) => void) => {
    committed = true;
    dropPrimary(closeLoser, val);
    dropBackup(closeLoser, val);
    commit(val);
  };
  const commitDeferred = (commit: (v: T) => void, closeLoser?: (v: T) => void): boolean => {
    while (deferred && !committed) {
      const d = deferred;
      deferred = null;
      clearTimeout(d.timer);
      if (alive(d.value)) {
        commitNow(d.value, commit, closeLoser);
        return true;
      }
      closeLoser?.(d.value);
      if (backup) {
        const b = backup;
        backup = null;
        if (alive(b.value)) {
          commitNow(b.value, commit, closeLoser);
          return true;
        }
        closeLoser?.(b.value);
      }
    }
    return false;
  };
  const armDeferred = (value: T, lane: "vpn" | "other", commit: (v: T) => void, closeLoser: (v: T) => void) => {
    const timer = setTimeout(() => { commitDeferred(commit, closeLoser); }, graceMs);
    deferred = { value, lane, timer };
  };

  return {
    onLanSettled(commit, closeLoser) {
      pendingLan = Math.max(0, pendingLan - 1);
      if (pendingLan === 0) commitDeferred(commit, closeLoser);
    },
    onCandidateWon(lane, value, commit, closeLoser) {
      if (lane === "lan") pendingLan = Math.max(0, pendingLan - 1);
      if (committed || !alive(value)) { closeLoser(value); return "closed"; }
      if (lane === "lan") { commitNow(value, commit, closeLoser); return "committed"; }
      if (lane === "vpn") {
        if (!useGrace || pendingLan === 0) { commitNow(value, commit, closeLoser); return "committed"; }
        if (deferred) {
          if (deferred.lane === "vpn") { closeLoser(value); return "closed"; }
          const prevOther = deferred;
          deferred = null;
          clearTimeout(prevOther.timer);
          dropBackup(closeLoser);
          backup = { value: prevOther.value, lane: "other" };
        }
        armDeferred(value, "vpn", commit, closeLoser);
        return "deferred";
      }
      // `other` (mapped_public / public) MUST NEVER preempt a live deferred VPN or an in-grace LAN.
      if (deferred) {
        if (deferred.lane === "vpn" && !backup) {
          backup = { value, lane: "other" };
          return "deferred";
        }
        closeLoser(value);
        return "closed";
      }
      if (useGrace && pendingLan > 0) {
        armDeferred(value, "other", commit, closeLoser);
        return "deferred";
      }
      commitNow(value, commit, closeLoser);
      return "committed";
    },
    onDeferredDropped(value, commit, closeLoser) {
      if (committed) return false;
      if (deferred && deferred.value === value) {
        dropPrimary(closeLoser);
        if (backup) {
          const b = backup;
          backup = null;
          if (!alive(b.value)) {
            closeLoser(b.value);
          } else if (!useGrace || pendingLan === 0) {
            commitNow(b.value, commit, closeLoser);
          } else {
            armDeferred(b.value, b.lane, commit, closeLoser);
          }
        }
        return true;
      }
      if (backup && backup.value === value) {
        dropBackup(closeLoser);
        return true;
      }
      return false;
    },
    flushIfAllDone(commit, closeLoser) {
      return commitDeferred(commit, closeLoser);
    },
    cancel(closeLoser) {
      committed = true;
      dropPrimary(closeLoser);
      dropBackup(closeLoser);
    },
  };
}

/** Builds a bounded concurrent first-batch LAN+VPN dial queue with staggered overflow for Mobile `DirectLink.open`. */
export function buildMobileDirectDialQueue(
  endpoints: readonly DirectEndpoint[],
  preference: DirectRoutePreference,
): { queue: Array<{ ep: DirectEndpoint; delayMs: number; inFirst: boolean; lane: "lan" | "vpn" | "other" }>; firstBatchLanCount: number } {
  const plan = planFirstBatchDirectRace(endpoints, { preference });
  const toLane = (ep: DirectEndpoint): "lan" | "vpn" | "other" => (ep.kind === "lan" ? "lan" : ep.kind === "vpn" ? "vpn" : "other");
  const queue = [
    ...plan.firstBatch.map((ep) => ({ ep, delayMs: 0, inFirst: true, lane: toLane(ep) })),
    ...plan.overflow.map((ep, idx) => ({ ep, delayMs: (idx + 1) * DIRECT_OVERFLOW_DIAL_STAGGER_MS, inFirst: false, lane: toLane(ep) })),
  ];
  return { queue, firstBatchLanCount: plan.firstBatch.filter((ep) => ep.kind === "lan").length };
}

/** Per-host bounded `10s -> 20s -> 30s` fast direct re-probe registry for Mobile relay fallbacks. */
export class MobileFastReprobeRegistry {
  private readonly map = new Map<string, MobileFastReprobeScheduler>();

  schedule(hostId: string, onProbe: (attempt: number) => void, shouldContinue: () => boolean): void {
    if (!hostId || mobileRouteMemory.getRoutePreference() === "relay_only") return;
    let sched = this.map.get(hostId);
    if (!sched) {
      sched = new MobileFastReprobeScheduler();
      this.map.set(hostId, sched);
    }
    sched.schedule(onProbe, () => mobileRouteMemory.getRoutePreference() !== "relay_only" && shouldContinue());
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

export interface ActiveMobileDirectLinkHandle {
  readonly open: boolean;
  readonly kind: string;
  close(): void;
  evictForStall(reason: string): void;
}

const activeMobileDirectLinks = new Map<string, Set<ActiveMobileDirectLinkHandle>>();

export function registerActiveMobileDirectLink(hostId: string, link: ActiveMobileDirectLinkHandle): void {
  let set = activeMobileDirectLinks.get(hostId);
  if (!set) { set = new Set(); activeMobileDirectLinks.set(hostId, set); }
  set.add(link);
}

export function unregisterActiveMobileDirectLink(hostId: string, link: ActiveMobileDirectLinkHandle): void {
  const set = activeMobileDirectLinks.get(hostId);
  if (set) { set.delete(link); if (set.size === 0) activeMobileDirectLinks.delete(hostId); }
}

/** Immediately disconnects non-compliant live mobile direct links when RoutePreference changes. */
export function enforceMobileRoutePreferenceOnActiveLink(hostId: string, pref: DirectRoutePreference): number {
  const set = activeMobileDirectLinks.get(hostId);
  if (!set || set.size === 0) return 0;
  let closed = 0;
  for (const link of [...set]) {
    if (!link.open) continue;
    const drop = pref === "relay_only" || (pref === "no_tailnet" && link.kind === "vpn-p2p") || (pref === "tailnet_only" && link.kind !== "vpn-p2p" && link.kind !== "local");
    if (drop) { link.close(); closed += 1; }
  }
  return closed;
}

/** Evicts active mobile direct links to fall back cleanly to Relay on silent input blackhole. */
export function evictMobileDirectLinkForBypass(hostId: string): number {
  const set = activeMobileDirectLinks.get(hostId);
  if (!set || set.size === 0) return 0;
  let closed = 0;
  for (const link of [...set]) {
    if (link.open && link.kind !== "local") { link.evictForStall("input_blackhole"); closed += 1; }
  }
  return closed;
}

function isReactNativeRuntime(): boolean {
  const g = globalThis as { navigator?: { product?: string }; HermesInternal?: unknown };
  return g.navigator?.product === "ReactNative" || typeof g.HermesInternal !== "undefined";
}

/** Lazily attaches AsyncStorage in real React Native runtimes while staying zero-RN-dependency in Node tests. */
export async function attachDefaultMobileRouteStorage(memory: MobileRouteMemory = mobileRouteMemory): Promise<boolean> {
  if (memory.hasPersistentStorage()) return true;
  if (!isReactNativeRuntime()) return false;
  try {
    const mod = (await import("@react-native-async-storage/async-storage")) as { default?: MobileRouteStorage } & Partial<MobileRouteStorage>;
    const store = mod.default && typeof mod.default.getItem === "function"
      ? mod.default
      : typeof mod.getItem === "function" ? (mod as MobileRouteStorage) : null;
    if (!store) return false;
    memory.attachStorage(store);
    await memory.hydrate();
    return true;
  } catch {
    return false;
  }
}

if (isReactNativeRuntime()) void attachDefaultMobileRouteStorage(mobileRouteMemory);
