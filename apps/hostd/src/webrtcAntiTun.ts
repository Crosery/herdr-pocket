import { randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { isPhysicalLanInterface, isVirtualBridgeInterface, rankDirectInterfacePriority } from "./direct.ts";

/** RFC 5389 framing and anti-TUN physical-NIC STUN probe budget constants. */
const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_SUCCESS = 0x0101;
const STUN_HEADER_BYTES = 20;
const STUN_TX_ID_OFFSET = 8;
const STUN_TX_ID_BYTES = 12;
const STUN_ATTR_HEADER_BYTES = 4;
const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const STUN_FAMILY_IPV4 = 0x01;
const STUN_IPV4_ATTR_VALUE_BYTES = 8;

export const ANTI_TUN_STUN_PROBE_TIMEOUT_MS = 900;
export const ANTI_TUN_STUN_PROBE_RETRY_MS = 300;
export const ANTI_TUN_PROBE_CACHE_TTL_MS = 45_000;
export const ANTI_TUN_PROBE_NEGATIVE_TTL_MS = 10_000;
export const ANTI_TUN_PROBE_CACHE_MAX_ENTRIES = 64;
export const ANTI_TUN_MAX_PHYSICAL_NICS = 4;
export const ANTI_TUN_MAX_STUN_ENDPOINTS = 4;
export const ANTI_TUN_DEFAULT_STUN_PORT = 3478;

const TUN_ONLY_IFACE_RE = /^(?:utun|tun)/i;
const MESH_VPN_IFACE_RE = /^(?:tailscale|wg|zt)/i;

export type HostInterfaceMap = NodeJS.Dict<Array<{ address: string; family: string | number; internal: boolean }>>;
export interface ClassifiedNicEntry { name: string; address: string; isPrivate: boolean; }
export interface HostInterfaceClassification {
  physicalLan: ClassifiedNicEntry[];
  meshVpn: ClassifiedNicEntry[];
  proxyTun: Array<{ name: string; address?: string; reason: "fake_ip" | "tunnel_only" }>;
  virtualBridge: ClassifiedNicEntry[];
  hasProxyTun: boolean;
  hasMeshVpn: boolean;
}
export interface PhysicalNicStunProbeResult {
  localAddress: string; interfaceName: string; stunUrl: string;
  reflexiveAddress: string; reflexivePort: number; rttMs: number;
}
export interface ProbePhysicalNicOptions {
  stunUrls: readonly string[]; ifaces?: HostInterfaceMap;
  timeoutMs?: number; retryMs?: number; cacheTtlMs?: number;
  bypassCache?: boolean; now?: () => number;
  resolveHost?: (host: string) => Promise<string | null>;
}
export interface ResolveAntiTunIceOptions {
  ifaces?: HostInterfaceMap; stunPool: "cn" | "global"; stunUrls: readonly string[];
  hasTunOrVpn: boolean; singlePhysicalFallback: { udp4: string } | undefined;
  probe?: (opts: ProbePhysicalNicOptions) => Promise<PhysicalNicStunProbeResult | null>;
  timeoutMs?: number; bypassCache?: boolean; now?: () => number;
}
export interface AntiTunIceResolution {
  iceInterfaceAddresses: { udp4: string } | undefined;
  source: "single_physical" | "anti_tun_physical" | "fallback_any";
  probeResult?: PhysicalNicStunProbeResult;
}

const isIpv4Entry = (e: { family: string | number }): boolean => e.family === "IPv4" || e.family === 4;
const isFakeIpIpv4 = (ip: string): boolean => /^198\.(?:18|19)\./.test(ip);
const isMeshCgnatIpv4 = (ip: string): boolean => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
const isLinkLocalIpv4 = (ip: string): boolean => ip.startsWith("169.254.");
const isPrivateRfc1918Ipv4 = (ip: string): boolean => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
const isBlockedReflexiveIpv4 = (ip: string): boolean => ip === "0.0.0.0" || isFakeIpIpv4(ip) || isLinkLocalIpv4(ip);

/** Classifies NICs into physical LAN, mesh VPN (100.64.0.0/10), proxy TUN (198.18.0.0/15 or tunnel-only), and virtual bridges. */
export function classifyHostNetworkInterfaces(ifaces: HostInterfaceMap = networkInterfaces()): HostInterfaceClassification {
  const physicalLan: ClassifiedNicEntry[] = [], meshVpn: ClassifiedNicEntry[] = [];
  const proxyTun: Array<{ name: string; address?: string; reason: "fake_ip" | "tunnel_only" }> = [];
  const virtualBridge: ClassifiedNicEntry[] = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || entries.length === 0) continue;
    const isVirt = isVirtualBridgeInterface(name), isTunOnly = TUN_ONLY_IFACE_RE.test(name);
    const isMeshName = MESH_VPN_IFACE_RE.test(name), isPhys = isPhysicalLanInterface(name);
    let sawTunMeshOrFake = false;
    for (const entry of entries) {
      if (!entry || entry.internal || !isIpv4Entry(entry)) continue;
      const addr = entry.address.trim();
      if (!isIPv4(addr) || addr === "0.0.0.0" || addr.startsWith("127.") || isLinkLocalIpv4(addr)) continue;
      if (isFakeIpIpv4(addr)) { proxyTun.push({ name, address: addr, reason: "fake_ip" }); sawTunMeshOrFake = true; continue; }
      if (isVirt) { virtualBridge.push({ name, address: addr, isPrivate: isPrivateRfc1918Ipv4(addr) }); continue; }
      if (isMeshCgnatIpv4(addr)) { meshVpn.push({ name, address: addr, isPrivate: false }); sawTunMeshOrFake = true; continue; }
      if (isPhys && !isTunOnly && !isMeshName) physicalLan.push({ name, address: addr, isPrivate: isPrivateRfc1918Ipv4(addr) });
    }
    if (isTunOnly && !sawTunMeshOrFake) proxyTun.push({ name, reason: "tunnel_only" });
  }
  physicalLan.sort(
    (a, b) =>
      rankDirectInterfacePriority(a.name, a.address) - rankDirectInterfacePriority(b.name, b.address) ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) ||
      a.address.localeCompare(b.address),
  );
  const seen = new Set<string>();
  return {
    physicalLan: physicalLan.filter((item) => (seen.has(item.address) ? false : (seen.add(item.address), true))),
    meshVpn, proxyTun, virtualBridge,
    hasProxyTun: proxyTun.length > 0, hasMeshVpn: meshVpn.length > 0,
  };
}

export function parseStunIpv4Endpoint(url: string): { url: string; host: string; port: number } | null {
  const trimmed = url.trim();
  if (!/^stun:/i.test(trimmed)) return null;
  const body = trimmed.slice(5).split("?")[0]?.trim() ?? "";
  if (!body || body.startsWith("[")) return null;
  const colonIdx = body.lastIndexOf(":");
  const host = (colonIdx >= 0 ? body.slice(0, colonIdx) : body).trim();
  const port = colonIdx >= 0 ? Number(body.slice(colonIdx + 1)) : ANTI_TUN_DEFAULT_STUN_PORT;
  return host && Number.isInteger(port) && port >= 1 && port <= 65535 ? { url: trimmed, host, port } : null;
}

export function decodeStunBindingIpv4Response(packet: Buffer, expectedTxId: Uint8Array): { address: string; port: number } | null {
  if (packet.length < STUN_HEADER_BYTES || packet.readUInt16BE(0) !== STUN_BINDING_SUCCESS) return null;
  const attrLen = packet.readUInt16BE(2);
  if ((attrLen & 0x03) !== 0 || STUN_HEADER_BYTES + attrLen > packet.length || packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  if (Buffer.compare(packet.subarray(STUN_TX_ID_OFFSET, STUN_HEADER_BYTES), expectedTxId) !== 0) return null;
  const end = STUN_HEADER_BYTES + attrLen;
  let fallback: { address: string; port: number } | null = null;
  for (let off = STUN_HEADER_BYTES; off + STUN_ATTR_HEADER_BYTES <= end; ) {
    const type = packet.readUInt16BE(off), len = packet.readUInt16BE(off + 2), valStart = off + STUN_ATTR_HEADER_BYTES;
    if (valStart + len > end) return null;
    if ((type === STUN_ATTR_XOR_MAPPED_ADDRESS || type === STUN_ATTR_MAPPED_ADDRESS) && len === STUN_IPV4_ATTR_VALUE_BYTES && packet[valStart + 1] === STUN_FAMILY_IPV4) {
      const isXor = type === STUN_ATTR_XOR_MAPPED_ADDRESS;
      const port = isXor ? (packet.readUInt16BE(valStart + 2) ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff : packet.readUInt16BE(valStart + 2);
      const ipInt = isXor ? (packet.readUInt32BE(valStart + 4) ^ STUN_MAGIC_COOKIE) >>> 0 : packet.readUInt32BE(valStart + 4);
      const address = `${ipInt >>> 24}.${(ipInt >>> 16) & 0xff}.${(ipInt >>> 8) & 0xff}.${ipInt & 0xff}`;
      if (!isBlockedReflexiveIpv4(address) && port > 0) {
        if (isXor) return { address, port };
        fallback = { address, port };
      }
    }
    off = valStart + ((len + 3) & ~3);
  }
  return fallback;
}

const probeCache = new Map<string, { result: PhysicalNicStunProbeResult | null; storedAt: number; expiresAt: number }>();
export function clearAntiTunProbeCache(): void { probeCache.clear(); }

async function resolveIpv4WithTimeout(host: string, timeoutMs: number, resolver?: (h: string) => Promise<string | null>): Promise<string | null> {
  if (isIPv4(host)) return host;
  let timer: NodeJS.Timeout | undefined;
  try {
    const task = resolver ? resolver(host) : lookup(host, { family: 4 }).then((r) => (isIPv4(r.address) ? r.address : null));
    return await Promise.race([task.catch(() => null), new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); timer.unref?.(); })]);
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * Concurrently probes STUN Binding reachability by binding UDP sockets to each physical LAN IPv4
 * (bypassing Fake-IP TUN default routes) and returns the fastest reachable physical NIC + reflexive IPv4.
 */
export async function probePhysicalNicStunReflexive(opts: ProbePhysicalNicOptions): Promise<PhysicalNicStunProbeResult | null> {
  const nowFn = opts.now ?? Date.now;
  const timeoutMs = Math.max(50, opts.timeoutMs ?? ANTI_TUN_STUN_PROBE_TIMEOUT_MS);
  const retryMs = Math.max(25, Math.min(timeoutMs - 10, opts.retryMs ?? ANTI_TUN_STUN_PROBE_RETRY_MS));
  const physicalNics = classifyHostNetworkInterfaces(opts.ifaces).physicalLan.slice(0, ANTI_TUN_MAX_PHYSICAL_NICS);
  const endpoints = opts.stunUrls.map(parseStunIpv4Endpoint).filter((e): e is NonNullable<typeof e> => e !== null).slice(0, ANTI_TUN_MAX_STUN_ENDPOINTS);
  if (physicalNics.length === 0 || endpoints.length === 0) return null;

  const cacheKey = `${physicalNics.map((n) => n.address).join(",")}::${endpoints.map((e) => e.url).join(",")}`;
  if (!opts.bypassCache) {
    const cached = probeCache.get(cacheKey);
    const now = nowFn();
    if (cached && now >= cached.storedAt && now < cached.expiresAt) return cached.result;
  }
  const resolved = (await Promise.all(endpoints.map(async (ep) => {
    const ip = await resolveIpv4WithTimeout(ep.host, timeoutMs, opts.resolveHost);
    return ip ? { ...ep, ip } : null;
  }))).filter((e): e is NonNullable<typeof e> => e !== null);

  const storeCache = (res: PhysicalNicStunProbeResult | null): PhysicalNicStunProbeResult | null => {
    if (probeCache.size >= ANTI_TUN_PROBE_CACHE_MAX_ENTRIES) {
      const oldest = probeCache.keys().next().value;
      if (oldest !== undefined) probeCache.delete(oldest);
    }
    const storedAt = nowFn();
    probeCache.set(cacheKey, { result: res, storedAt, expiresAt: storedAt + (res ? (opts.cacheTtlMs ?? ANTI_TUN_PROBE_CACHE_TTL_MS) : ANTI_TUN_PROBE_NEGATIVE_TTL_MS) });
    return res;
  };
  if (resolved.length === 0) return storeCache(null);

  const sockets: Socket[] = [], timers: NodeJS.Timeout[] = [];
  const startedAt = performance.now();
  const winner = await new Promise<PhysicalNicStunProbeResult | null>((resolve) => {
    let settled = false, remainingNics = physicalNics.length;
    const finish = (res: PhysicalNicStunProbeResult | null) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      for (const s of sockets) { try { s.close(); } catch { /* ignore */ } }
      resolve(res);
    };
    const overall = setTimeout(() => finish(null), timeoutMs);
    overall.unref?.();
    timers.push(overall);

    for (const nic of physicalNics) {
      const sock = createSocket("udp4");
      sockets.push(sock);
      const pending = new Map<string, { txId: Buffer; stunUrl: string; ip: string; port: number; packet: Buffer }>();
      let nicDone = false;
      const failNic = () => {
        if (nicDone) return;
        nicDone = true;
        try { sock.close(); } catch { /* ignore */ }
        if (--remainingNics <= 0) finish(null);
      };
      sock.on("error", failNic);
      sock.on("message", (msg: Buffer) => {
        if (settled || msg.length < STUN_HEADER_BYTES) return;
        const match = pending.get(msg.subarray(STUN_TX_ID_OFFSET, STUN_HEADER_BYTES).toString("hex"));
        const mapped = match ? decodeStunBindingIpv4Response(msg, match.txId) : null;
        if (!match || !mapped) return;
        finish({
          localAddress: nic.address, interfaceName: nic.name, stunUrl: match.stunUrl,
          reflexiveAddress: mapped.address, reflexivePort: mapped.port, rttMs: Math.max(1, Math.round(performance.now() - startedAt)),
        });
      });
      const sendBatch = () => {
        if (settled || nicDone) return;
        let sendErrors = 0;
        for (const item of pending.values()) {
          try { sock.send(item.packet, item.port, item.ip, (err) => { if (err && ++sendErrors >= pending.size) failNic(); }); }
          catch { if (++sendErrors >= pending.size) failNic(); }
        }
      };
      sock.bind(0, nic.address, () => {
        if (settled || nicDone) { failNic(); return; }
        for (const ep of resolved) {
          const txId = randomBytes(STUN_TX_ID_BYTES), pkt = Buffer.alloc(STUN_HEADER_BYTES);
          pkt.writeUInt16BE(STUN_BINDING_REQUEST, 0);
          pkt.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
          txId.copy(pkt, STUN_TX_ID_OFFSET);
          pending.set(txId.toString("hex"), { txId, stunUrl: ep.url, ip: ep.ip, port: ep.port, packet: pkt });
        }
        sendBatch();
        const retryTimer = setTimeout(sendBatch, retryMs);
        retryTimer.unref?.();
        timers.push(retryTimer);
      });
    }
  });
  return storeCache(winner);
}

/** Resolves `werift` `iceInterfaceAddresses`, bypassing Fake-IP TUN on CN STUN via verified physical NICs. */
export async function resolveAntiTunIceInterfaceAddresses(opts: ResolveAntiTunIceOptions): Promise<AntiTunIceResolution> {
  if (!opts.hasTunOrVpn) {
    return { iceInterfaceAddresses: opts.singlePhysicalFallback, source: opts.singlePhysicalFallback ? "single_physical" : "fallback_any" };
  }
  if (opts.stunPool !== "cn" || opts.stunUrls.length === 0) return { iceInterfaceAddresses: undefined, source: "fallback_any" };
  const probeFn = opts.probe ?? probePhysicalNicStunReflexive;
  const winner = await probeFn({ stunUrls: opts.stunUrls, ifaces: opts.ifaces, timeoutMs: opts.timeoutMs, bypassCache: opts.bypassCache, now: opts.now });
  return winner
    ? { iceInterfaceAddresses: { udp4: winner.localAddress }, source: "anti_tun_physical", probeResult: winner }
    : { iceInterfaceAddresses: undefined, source: "fallback_any" };
}
