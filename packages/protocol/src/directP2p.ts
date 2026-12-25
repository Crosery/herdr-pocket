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
export const DIRECT_UDP_PUNCH_RPC_TIMEOUT_MS = 5_000;
export const DIRECT_UDP_WIRE_VERSION = 1;
export const DIRECT_UDP_CIPHER_CHACHA20 = 1;
export const DIRECT_UDP_CIPHER_AES256GCM = 2;
export const DIRECT_UDP_DNS_BYPASS_RESOLVERS = ["223.5.5.5", "119.29.29.29"] as const;
export const DIRECT_UDP_DNS_PORT = 53;

export type DirectEndpointKind = "lan" | "vpn" | "mapped_public" | "public";
export interface DirectEndpoint { host: string; port: number; kind: DirectEndpointKind; }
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

export function classifyDirectEndpointKind(host: string, explicitKind?: unknown): DirectEndpointKind {
  if (typeof explicitKind === "string" && VALID_ENDPOINT_KINDS.has(explicitKind)) return explicitKind as DirectEndpointKind;
  if (isCgnatVpnDirectHost(host)) return "vpn";
  if (isPublicRoutableIpv4(host)) return "public";
  return "lan";
}

/** Merges modern `DirectOffer.endpoints` with legacy `addrs + port`, dropping invalid/Fake-IP/link-local entries. */
export function sanitizeDirectEndpoints(
  endpoints: readonly Partial<DirectEndpoint>[] | undefined,
  fallbackAddrs?: readonly string[],
  fallbackPort?: number,
  maxEndpoints = DIRECT_UDP_MAX_ENDPOINTS,
): DirectEndpoint[] {
  const dedup = new Map<string, DirectEndpoint>();
  const add = (hostRaw: unknown, portRaw: unknown, kindRaw?: unknown) => {
    const host = normalizeDirectHost(hostRaw);
    if (!host || !isValidDirectPort(portRaw)) return;
    const kind = classifyDirectEndpointKind(host, kindRaw);
    const key = `${host.toLowerCase()}:${portRaw}`;
    const prev = dedup.get(key);
    if (!prev || (prev.kind !== "mapped_public" && kind === "mapped_public")) dedup.set(key, { host, port: portRaw, kind });
  };
  if (Array.isArray(endpoints)) for (const ep of endpoints) if (ep && typeof ep === "object") add(ep.host, ep.port, ep.kind);
  if (Array.isArray(fallbackAddrs) && isValidDirectPort(fallbackPort)) for (const addr of fallbackAddrs) add(addr, fallbackPort);
  return [...dedup.values()].sort((a, b) => ENDPOINT_KIND_ORDER[a.kind] - ENDPOINT_KIND_ORDER[b.kind]).slice(0, Math.max(1, maxEndpoints));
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
  if (isPublicRoutableIpv4(host)) return "mapped-tcp-p2p";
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
