/**
 * Native Anti-TUN Direct P2P Transport, Router Port Mapping & UDP Hole-Punching Protocol SSOT.
 *
 * Shared by Hostd, Desktop, Mobile, and Relay so offer schemas, named timing/sizing constants,
 * endpoint sanitization, route classification, and connection priority ladders never drift.
 */

export const DIRECT_UDP_PUNCH_WAVES = 10;
export const DIRECT_UDP_PUNCH_WAVE_INTERVAL_MS = 120;
export const DIRECT_UDP_PUNCH_TOTAL_TIMEOUT_MS = 3_500;
export const DIRECT_UDP_KEEPALIVE_MS = 10_000;
export const DIRECT_UDP_IDLE_TIMEOUT_MS = 35_000;
export const DIRECT_PORTMAP_LEASE_SECS = 3_600;
export const DIRECT_PORTMAP_RENEW_FRACTION = 0.5;
export const DIRECT_UDP_MAX_PACKET_BYTES = 1_200;
export const DIRECT_UDP_SYMMETRIC_SPRAY_RADIUS = 4;
export const DIRECT_UDP_REPLAY_WINDOW_SIZE = 64;
export const DIRECT_UDP_MAX_ENDPOINTS = 8;
/** Minimum reserved slots for VPN/mesh endpoints when total candidates exceed `maxEndpoints`. */
export const DIRECT_ENDPOINT_MIN_VPN_QUOTA = 2;
/** Minimum reserved slot for router-mapped public endpoints when total candidates exceed `maxEndpoints`. */
export const DIRECT_ENDPOINT_MIN_MAPPED_QUOTA = 1;
/** Maximum concurrent endpoints launched at t=0ms in the first direct race batch (LAN + VPN together). */
export const DIRECT_FIRST_BATCH_MAX_CONCURRENT = 4;
/** Maximum LAN endpoints placed in the t=0ms concurrent first batch before reserving VPN slots. */
export const DIRECT_FIRST_BATCH_LAN_QUOTA = 2;
/** Maximum VPN endpoints placed in the t=0ms concurrent first batch alongside LAN. */
export const DIRECT_FIRST_BATCH_VPN_QUOTA = 2;
/** Brief grace (ms) favoring an in-flight healthy LAN racer over a concurrently racing VPN winner in `auto` mode. */
export const DIRECT_LAN_PREFERENCE_GRACE_MS = 25;
/** Fast Happy-Eyeballs overflow stagger (ms) after the t=0ms concurrent first batch launches. */
export const DIRECT_OVERFLOW_DIAL_STAGGER_MS = 50;
/** Keepalive cadence (ms) for overlay mesh VPN direct links (NetBird/WireGuard NAT pinholes expire ~25-30s). */
export const DIRECT_VPN_KEEPALIVE_MS = 12_000;
/** Pong liveness deadline (ms) for overlay mesh VPN direct links. */
export const DIRECT_VPN_PONG_WAIT_MS = 6_000;
/** Multi-host concurrent direct dial pool width for fast LAN/NetBird fleets. */
export const DIRECT_MULTI_HOST_CONCURRENCY = 8;
/** Silent background Relay/WebRTC -> NetBird/LAN P2P upgrade check interval (ms). */
export const DIRECT_BACKGROUND_UPGRADE_INTERVAL_MS = 30_000;
/** Minimum per-host cooldown (ms) between silent background P2P upgrade attempts. */
export const DIRECT_BACKGROUND_UPGRADE_COOLDOWN_MS = 15_000;
/** Rapid-recovery retry ladder (ms) for transient NetBird peer handshakes / roaming jitter (capped at 60s). */
export const DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 60_000] as const;
/** Silent background upgrade failure backoff ladder (ms) for NetBird-known hosts (capped at 60s). */
export const DIRECT_SILENT_UPGRADE_NETBIRD_BACKOFF_MS = [30_000, 45_000, 60_000] as const;
/** Silent background upgrade exponential backoff ladder (ms) for non-NetBird hosts: 30s -> 60s -> 2m -> 5m -> 15m. */
export const DIRECT_SILENT_UPGRADE_GENERIC_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 900_000] as const;
/** Shared VPN/mesh interface name prefixes (NetBird `wt*`/`nb*`/`netbird*`, WireGuard `wg*`, Tailscale, ZeroTier, TUN/TAP/IPsec/PPP). */
export const DIRECT_VPN_INTERFACE_PREFIXES = ["wt", "nb", "netbird", "tailscale", "wg", "utun", "tun", "tap", "zt", "ipsec", "ppp"] as const;
export const DIRECT_NETBIRD_INTERFACE_RE = /^(?:wt\d*|nb\d+|netbird(?:\b|[\s_-].*|\d*))$/i;
export const DIRECT_TAILSCALE_INTERFACE_RE = /^(?:tailscale\d*|ts\d+)$/i;
export const DIRECT_VPN_INTERFACE_RE = /^(?:wt\d*|nb\d+|netbird(?:\b|[\s_-].*|\d*)|tailscale\d*|wg\d+|utun\d+|tun\d+|tap\d+|zt\S+|ipsec\d*|ppp\d*)$/i;
export const DIRECT_MESH_VPN_INTERFACE_RE = /^(?:wt\d*|nb\d+|netbird(?:\b|[\s_-].*|\d*)|tailscale\d*|wg\d*|zt\S*)$/i;
export const DIRECT_UDP_PUNCH_RPC_TIMEOUT_MS = 5_000;
export const DIRECT_UDP_WIRE_VERSION = 1;
export const DIRECT_UDP_CIPHER_CHACHA20 = 1;
export const DIRECT_UDP_CIPHER_AES256GCM = 2;
export const DIRECT_UDP_DNS_BYPASS_RESOLVERS = ["223.5.5.5", "119.29.29.29"] as const;
export const DIRECT_UDP_DNS_PORT = 53;

export type DirectEndpointKind = "lan" | "vpn" | "mapped_public" | "public";
export type DirectMeshProvider = "netbird" | "tailscale" | "wireguard" | "zerotier" | "vpn";
export interface DirectEndpoint {
  host: string;
  port: number;
  kind: DirectEndpointKind;
  /** Optional overlay mesh provider identified by hostd (e.g. `"netbird"` or `"tailscale"`). */
  meshProvider?: DirectMeshProvider;
  /** Optional host-side priority hint (lower is preferred within the same endpoint kind). */
  priority?: number;
}
export interface DirectUdpEndpoint { host: string; port: number; }
export interface DirectUdpPunchOffer {
  port: number;
  sessionToken: string;
  publicEndpoints?: DirectUdpEndpoint[];
  stunUrls?: string[];
}
export type DirectTransportRouteKind = "local" | "lan-p2p" | "vpn-p2p" | "mapped-tcp-p2p" | "native-udp-p2p" | "webrtc-p2p";
export type DirectUdpCipherSuite = typeof DIRECT_UDP_CIPHER_CHACHA20 | typeof DIRECT_UDP_CIPHER_AES256GCM;
export interface DirectUdpPunchParams {
  sessionToken: string;
  nonce: string;
  viewerEndpoints: DirectUdpEndpoint[];
  /** Negotiated AEAD cipher suite (1 = ChaCha20-Poly1305, 2 = AES-256-GCM). */
  cipherSuite?: DirectUdpCipherSuite;
}
export interface DirectUdpPunchResult {
  accepted: boolean;
  hostPort: number;
  hostEndpoints: DirectUdpEndpoint[];
  sessionToken: string;
  nonce: string;
}

export const DIRECT_TRANSPORT_ROUTE_PRIORITY: Record<DirectTransportRouteKind | "relay", number> = {
  local: 0, "lan-p2p": 1, "vpn-p2p": 2, "mapped-tcp-p2p": 3, "native-udp-p2p": 4, "webrtc-p2p": 5, relay: 6,
};

const IPV4_OCTET_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const VALID_ENDPOINT_KINDS: ReadonlySet<string> = new Set<DirectEndpointKind>(["lan", "vpn", "mapped_public", "public"]);
const VALID_MESH_PROVIDERS: ReadonlySet<string> = new Set<DirectMeshProvider>(["netbird", "tailscale", "wireguard", "zerotier", "vpn"]);
const MESH_PROVIDER_ORDER: Record<DirectMeshProvider, number> = { netbird: 0, tailscale: 1, wireguard: 2, zerotier: 3, vpn: 4 };
const UNSAFE_HOST_CHARS_RE = /[\s/\\?#%]/;
const ENDPOINT_KIND_ORDER: Record<DirectEndpointKind, number> = { lan: 0, vpn: 1, mapped_public: 2, public: 3 };

export function parseDirectIpv4Octets(raw: string): [number, number, number, number] | null {
  const m = IPV4_OCTET_RE.exec(raw.trim());
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]);
  return a <= 255 && b <= 255 && c <= 255 && d <= 255 ? [a, b, c, d] : null;
}

export function isValidDirectPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65_535;
}

export function isLoopbackDirectHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  const oct = parseDirectIpv4Octets(host);
  return oct !== null && oct[0] === 127;
}

/** Computes per-host silent background upgrade backoff (ms) after consecutive failed TCP upgrade probes. */
export function computeSilentUpgradeBackoffMs(failures: number, isNetBirdKnown: boolean): number {
  const ladder = isNetBirdKnown ? DIRECT_SILENT_UPGRADE_NETBIRD_BACKOFF_MS : DIRECT_SILENT_UPGRADE_GENERIC_BACKOFF_MS;
  const idx = Math.max(0, Math.min(ladder.length - 1, Math.floor(Math.max(1, failures)) - 1));
  return ladder[idx]!;
}

/** Returns true when a direct offer/dial error indicates the peer permanently rejects direct upgrades. */
export function isPermanentDirectUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "unsupported" || code === "forbidden";
}

export function isFakeIpDirectHost(raw: string): boolean {
  const oct = parseDirectIpv4Octets(raw.trim().replace(/^\[|\]$/g, ""));
  return oct !== null && oct[0] === 198 && (oct[1] === 18 || oct[1] === 19);
}

export function isLinkLocalDirectHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
  const oct = parseDirectIpv4Octets(host);
  return oct !== null && oct[0] === 169 && oct[1] === 254;
}

export function isRfc1918PrivateIpv4(raw: string): boolean {
  const oct = parseDirectIpv4Octets(raw.trim());
  if (!oct) return false;
  const [a, b] = oct;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function isCgnatVpnDirectHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host.startsWith("fd7a:115c:a1e0:")) return true;
  const oct = parseDirectIpv4Octets(host);
  return oct !== null && oct[0] === 100 && oct[1] >= 64 && oct[1] <= 127;
}

/** True for RFC 4193 IPv6 ULA (`fc00::/7`, used by NetBird and Tailscale overlay IPv6 tunnels). */
export function isIpv6UlaDirectHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  return /^f[cd][0-9a-f]{2}:/.test(host);
}

export function normalizeDirectMeshProvider(raw: unknown): DirectMeshProvider | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase();
  return VALID_MESH_PROVIDERS.has(clean) ? (clean as DirectMeshProvider) : undefined;
}

export function compareDirectMeshProviderPriority(
  a?: DirectMeshProvider | null,
  b?: DirectMeshProvider | null,
): number {
  const ra = a ? MESH_PROVIDER_ORDER[a] : 99;
  const rb = b ? MESH_PROVIDER_ORDER[b] : 99;
  return ra - rb;
}

export function isNetBirdInterfaceName(name: string): boolean {
  const clean = name.trim();
  return Boolean(clean && DIRECT_NETBIRD_INTERFACE_RE.test(clean));
}

export function isTailscaleInterfaceName(name: string): boolean {
  const clean = name.trim();
  return Boolean(clean && DIRECT_TAILSCALE_INTERFACE_RE.test(clean));
}

export function isPublicRoutableIpv4(raw: string): boolean {
  const oct = parseDirectIpv4Octets(raw.trim());
  if (!oct) return false;
  const [a, b] = oct;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  return !(a === 198 && (b === 18 || b === 19));
}

function normalizeDirectHost(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().replace(/^\[+|\]+$/g, "");
  if (!clean || clean.length > 253 || UNSAFE_HOST_CHARS_RE.test(clean) || clean === "0.0.0.0" || clean === "::") return null;
  if (isFakeIpDirectHost(clean) || isLinkLocalDirectHost(clean)) return null;
  return clean;
}

export function isVpnDirectInterfaceName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return Boolean(lower && (DIRECT_VPN_INTERFACE_RE.test(lower) || DIRECT_VPN_INTERFACE_PREFIXES.some((p) => lower.startsWith(p))));
}

export function isMeshVpnInterfaceName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return Boolean(lower && DIRECT_MESH_VPN_INTERFACE_RE.test(lower));
}

export function classifyDirectEndpointKind(host: string, explicitKind?: unknown): DirectEndpointKind {
  if (isCgnatVpnDirectHost(host)) return "vpn";
  if (typeof explicitKind === "string" && VALID_ENDPOINT_KINDS.has(explicitKind)) return explicitKind as DirectEndpointKind;
  if (isPublicRoutableIpv4(host)) return "public";
  return "lan";
}

function compareDirectEndpointOrder(a: DirectEndpoint, b: DirectEndpoint): number {
  const kindDiff = ENDPOINT_KIND_ORDER[a.kind] - ENDPOINT_KIND_ORDER[b.kind];
  if (kindDiff !== 0) return kindDiff;
  if (a.kind === "vpn") {
    const providerDiff = compareDirectMeshProviderPriority(a.meshProvider, b.meshProvider);
    if (providerDiff !== 0) return providerDiff;
  }
  const pa = typeof a.priority === "number" && Number.isFinite(a.priority) ? a.priority : Number.MAX_SAFE_INTEGER;
  const pb = typeof b.priority === "number" && Number.isFinite(b.priority) ? b.priority : Number.MAX_SAFE_INTEGER;
  return pa - pb;
}

/**
 * Selects up to `maxEndpoints` candidates while preserving VPN and router-mapped quotas so
 * hosts with 8+ LAN adapters never starve NetBird/WireGuard/CGNAT VPN endpoints.
 */
export function selectQuotaBalancedDirectEndpoints(
  sorted: readonly DirectEndpoint[],
  maxEndpoints = DIRECT_UDP_MAX_ENDPOINTS,
): DirectEndpoint[] {
  const cap = Math.max(1, Math.floor(maxEndpoints));
  if (sorted.length <= cap) return [...sorted];
  const vpn = sorted.filter((ep) => ep.kind === "vpn").sort(compareDirectEndpointOrder);
  const mapped = sorted.filter((ep) => ep.kind === "mapped_public");
  const picked = new Set<string>();
  const out: DirectEndpoint[] = [];
  const keyOf = (ep: DirectEndpoint) => `${ep.host.toLowerCase()}:${ep.port}`;
  const take = (ep: DirectEndpoint) => {
    const k = keyOf(ep);
    if (picked.has(k) || out.length >= cap) return false;
    picked.add(k);
    out.push(ep);
    return true;
  };
  const vpnReserve = Math.min(vpn.length, Math.min(DIRECT_ENDPOINT_MIN_VPN_QUOTA, cap > 1 ? cap - 1 : cap));
  const mappedReserve = cap - vpnReserve >= 3 ? Math.min(mapped.length, DIRECT_ENDPOINT_MIN_MAPPED_QUOTA) : 0;
  const nonReservedBudget = Math.max(0, cap - vpnReserve - mappedReserve);
  for (const ep of sorted) {
    if (out.length >= nonReservedBudget) break;
    if (ep.kind === "vpn" || ep.kind === "mapped_public") continue;
    take(ep);
  }
  for (let i = 0; i < vpnReserve; i += 1) take(vpn[i]!);
  for (let i = 0; i < mappedReserve; i += 1) take(mapped[i]!);
  for (const ep of sorted) {
    if (out.length >= cap) break;
    take(ep);
  }
  return out.sort(compareDirectEndpointOrder);
}

/** Merges modern `DirectOffer.endpoints` with legacy `addrs + port`, dropping invalid/Fake-IP/link-local entries while reserving VPN quota. */
export function sanitizeDirectEndpoints(
  endpoints: readonly Partial<DirectEndpoint>[] | undefined,
  fallbackAddrs?: readonly string[],
  fallbackPort?: number,
  maxEndpoints = DIRECT_UDP_MAX_ENDPOINTS,
): DirectEndpoint[] {
  const dedup = new Map<string, DirectEndpoint>();
  const add = (hostRaw: unknown, portRaw: unknown, kindRaw?: unknown, meshProviderRaw?: unknown, priorityRaw?: unknown) => {
    const host = normalizeDirectHost(hostRaw);
    if (!host || !isValidDirectPort(portRaw)) return;
    const kind = classifyDirectEndpointKind(host, kindRaw);
    const meshProvider = kind === "vpn" ? normalizeDirectMeshProvider(meshProviderRaw) : undefined;
    const priority = typeof priorityRaw === "number" && Number.isFinite(priorityRaw) ? Math.floor(priorityRaw) : undefined;
    const key = `${host.toLowerCase()}:${portRaw}`;
    const prev = dedup.get(key);
    const nextEp: DirectEndpoint = {
      host,
      port: portRaw,
      kind,
      ...(meshProvider ? { meshProvider } : {}),
      ...(priority !== undefined ? { priority } : {}),
    };
    if (!prev) {
      dedup.set(key, nextEp);
      return;
    }
    const upgradeKind =
      (prev.kind !== "vpn" && kind === "vpn") ||
      (prev.kind !== "vpn" && prev.kind !== "mapped_public" && kind === "mapped_public");
    if (upgradeKind) {
      dedup.set(key, nextEp);
      return;
    }
    if (prev.kind === kind) {
      const betterProvider =
        compareDirectMeshProviderPriority(meshProvider, prev.meshProvider) < 0 ? meshProvider : prev.meshProvider;
      const betterPriority =
        priority !== undefined && (prev.priority === undefined || priority < prev.priority) ? priority : prev.priority;
      dedup.set(key, {
        ...prev,
        ...(betterProvider ? { meshProvider: betterProvider } : {}),
        ...(betterPriority !== undefined ? { priority: betterPriority } : {}),
      });
    }
  };
  if (Array.isArray(endpoints)) {
    for (const ep of endpoints) {
      if (ep && typeof ep === "object") add(ep.host, ep.port, ep.kind, ep.meshProvider, ep.priority);
    }
  }
  if (Array.isArray(fallbackAddrs) && isValidDirectPort(fallbackPort)) for (const addr of fallbackAddrs) add(addr, fallbackPort);
  const sorted = [...dedup.values()].sort(compareDirectEndpointOrder);
  return selectQuotaBalancedDirectEndpoints(sorted, maxEndpoints);
}

export interface DirectRaceBatchPlan {
  firstBatch: DirectEndpoint[];
  overflow: DirectEndpoint[];
  hasLanInFirstBatch: boolean;
  hasVpnInFirstBatch: boolean;
}

/**
 * Splits ranked TCP direct candidates into a bounded `t=0ms` concurrent first batch (always racing
 * top LAN and top VPN together when both exist) plus staggered overflow candidates.
 */
export function planFirstBatchDirectRace(
  endpoints: readonly DirectEndpoint[],
  opts?: { preference?: string; maxFirstBatch?: number },
): DirectRaceBatchPlan {
  const pref = opts?.preference;
  if (pref === "relay_only" || endpoints.length === 0) {
    return { firstBatch: [], overflow: [], hasLanInFirstBatch: false, hasVpnInFirstBatch: false };
  }
  const isVpnEp = (ep: DirectEndpoint) => ep.kind === "vpn" || isCgnatVpnDirectHost(ep.host);
  const eligible = pref === "no_tailnet" ? endpoints.filter((ep) => !isVpnEp(ep)) : endpoints;
  if (eligible.length === 0) {
    return { firstBatch: [], overflow: [], hasLanInFirstBatch: false, hasVpnInFirstBatch: false };
  }
  const cap = Math.max(1, Math.floor(opts?.maxFirstBatch ?? DIRECT_FIRST_BATCH_MAX_CONCURRENT));
  const firstBatch: DirectEndpoint[] = [];
  const chosen = new Set<DirectEndpoint>();
  const pick = (ep: DirectEndpoint) => {
    if (chosen.has(ep) || firstBatch.length >= cap) return;
    chosen.add(ep);
    firstBatch.push(ep);
  };
  const vpnList = eligible
    .filter(isVpnEp)
    .sort((a, b) => compareDirectMeshProviderPriority(a.meshProvider, b.meshProvider));
  const lanList = eligible.filter((ep) => ep.kind === "lan" && !isVpnEp(ep));
  if (pref === "tailnet_only") {
    for (const ep of vpnList.slice(0, Math.min(DIRECT_FIRST_BATCH_VPN_QUOTA, cap))) pick(ep);
    for (const ep of lanList.slice(0, DIRECT_FIRST_BATCH_LAN_QUOTA)) pick(ep);
    for (const ep of vpnList) pick(ep);
    for (const ep of eligible) pick(ep);
  } else if (eligible.length <= cap) {
    for (const ep of eligible) pick(ep);
  } else {
    const vpnReserve = vpnList.length > 0 && cap >= 2 ? Math.min(vpnList.length, DIRECT_FIRST_BATCH_VPN_QUOTA) : 0;
    const lanBudget = Math.max(1, Math.min(DIRECT_FIRST_BATCH_LAN_QUOTA, cap - vpnReserve));
    for (const ep of lanList.slice(0, lanBudget)) pick(ep);
    for (const ep of vpnList.slice(0, vpnReserve)) pick(ep);
    for (const ep of eligible) pick(ep);
  }
  const overflow = eligible.filter((ep) => !chosen.has(ep));
  return {
    firstBatch,
    overflow,
    hasLanInFirstBatch: firstBatch.some((e) => e.kind === "lan" && !isVpnEp(e)),
    hasVpnInFirstBatch: firstBatch.some(isVpnEp),
  };
}

/** Validates and deduplicates UDP hole-punch endpoints (drops Fake-IP, link-local, invalid ports). */
export function sanitizeDirectUdpEndpoints(
  endpoints: readonly Partial<DirectUdpEndpoint>[] | undefined,
  maxEndpoints = DIRECT_UDP_MAX_ENDPOINTS,
): DirectUdpEndpoint[] {
  if (!Array.isArray(endpoints)) return [];
  const seen = new Set<string>(), out: DirectUdpEndpoint[] = [];
  for (const ep of endpoints) {
    if (!ep || typeof ep !== "object") continue;
    const host = normalizeDirectHost(ep.host);
    if (!host || !isValidDirectPort(ep.port)) continue;
    const key = `${host.toLowerCase()}:${ep.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host, port: ep.port });
    if (out.length >= maxEndpoints) break;
  }
  return out;
}

/** Classifies a live direct connection into its canonical `DirectTransportRouteKind`. */
export function classifyDirectRouteKind(
  host: string,
  opts?: { transportKind?: "ws" | "webrtc" | "udp"; endpointKind?: string | null },
): DirectTransportRouteKind {
  if (opts?.transportKind === "webrtc") return "webrtc-p2p";
  if (opts?.transportKind === "udp" || opts?.endpointKind === "native-udp-p2p") return "native-udp-p2p";
  if (isLoopbackDirectHost(host)) return "local";
  if (opts?.endpointKind === "mapped_public" || opts?.endpointKind === "public" || opts?.endpointKind === "mapped-tcp-p2p") return "mapped-tcp-p2p";
  if (opts?.endpointKind === "vpn" || isCgnatVpnDirectHost(host)) return "vpn-p2p";
  return "lan-p2p";
}

/** Human-readable Chinese route diagnostics labels shared across clients. */
export function formatDirectRouteLabel(kind: DirectTransportRouteKind | "relay"): { label: string; shortLabel: string } {
  switch (kind) {
    case "local": return { label: "本地直连", shortLabel: "本地" };
    case "lan-p2p": return { label: "局域网直连", shortLabel: "局域网" };
    case "vpn-p2p": return { label: "VPN 直连", shortLabel: "VPN" };
    case "mapped-tcp-p2p": return { label: "直连(路由器映射)", shortLabel: "映射直连" };
    case "native-udp-p2p": return { label: "直连(UDP穿透)", shortLabel: "UDP直连" };
    case "webrtc-p2p": return { label: "WebRTC 直连", shortLabel: "WebRTC" };
    default: return { label: "中继转发", shortLabel: "中继" };
  }
}

/** Provider-aware route label surfacing `NetBird P2P 直连` / `Tailscale 直连` while preserving default labels. */
export function formatDirectMeshRouteLabel(
  kind: DirectTransportRouteKind | "relay",
  meshProvider?: DirectMeshProvider | null,
): { label: string; shortLabel: string } {
  if (kind === "vpn-p2p") {
    if (meshProvider === "netbird") return { label: "NetBird P2P 直连", shortLabel: "NetBird" };
    if (meshProvider === "tailscale") return { label: "Tailscale 直连", shortLabel: "Tailscale" };
  }
  return formatDirectRouteLabel(kind);
}

/** Formats a single-line route status badge with optional RTT (e.g. `NetBird P2P 直连 · 12ms`). */
export function formatDirectRouteStatusPill(opts: {
  kind: DirectTransportRouteKind | "relay";
  meshProvider?: DirectMeshProvider | null;
  rttMs?: number | null;
}): string {
  const { label } = formatDirectMeshRouteLabel(opts.kind, opts.meshProvider);
  if (typeof opts.rttMs === "number" && Number.isFinite(opts.rttMs) && opts.rttMs > 0) {
    return `${label} · ${Math.round(opts.rttMs)}ms`;
  }
  return label;
}

/** Generates bounded symmetric-NAT port spray candidates `[base, base+1, base-1, ...]`. */
export function computeSymmetricNatSprayPorts(basePort: number, radius = DIRECT_UDP_SYMMETRIC_SPRAY_RADIUS): number[] {
  if (!isValidDirectPort(basePort)) return [];
  const safeRadius = Math.max(0, Math.min(16, Math.floor(radius)));
  const out = [basePort];
  for (let delta = 1; delta <= safeRadius; delta += 1) {
    if (basePort + delta <= 65_535) out.push(basePort + delta);
    if (basePort - delta >= 1) out.push(basePort - delta);
  }
  return out;
}

/** Computes the deterministic priority-ordered direct transport ladder for an offer and client capabilities. */
export function buildDirectTransportLadder(
  offer: { port?: number; addrs?: readonly string[]; endpoints?: readonly DirectEndpoint[]; udpPunch?: DirectUdpPunchOffer } | null,
  opts?: { preferLoopback?: boolean; hasNativeUdp?: boolean; hasWebRtc?: boolean; httpsBrowser?: boolean },
): Array<DirectTransportRouteKind | "relay"> {
  const ladder: Array<DirectTransportRouteKind | "relay"> = [];
  const push = (k: DirectTransportRouteKind | "relay") => { if (!ladder.includes(k)) ladder.push(k); };
  if (opts?.preferLoopback) { push("local"); push("relay"); return ladder; }
  if (!opts?.httpsBrowser && offer) {
    for (const ep of sanitizeDirectEndpoints(offer.endpoints, offer.addrs, offer.port)) {
      push(classifyDirectRouteKind(ep.host, { endpointKind: ep.kind }));
    }
    if (opts?.hasNativeUdp && offer.udpPunch && isValidDirectPort(offer.udpPunch.port) && offer.udpPunch.sessionToken) push("native-udp-p2p");
  }
  if (opts?.hasWebRtc) push("webrtc-p2p");
  push("relay");
  return ladder.sort((a, b) => DIRECT_TRANSPORT_ROUTE_PRIORITY[a] - DIRECT_TRANSPORT_ROUTE_PRIORITY[b]);
}
