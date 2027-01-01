import { randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { normalizeStunUrl } from "@herdr-pocket/protocol";
import {
  classifyHostNetworkInterfaces, isDisallowedStunServerIpv4, isFakeIpIpv4, isPublicGlobalIpv4, type HostInterfaceMap,
} from "./hostNetworkInterfaces.ts";
export {
  classifyHostNetworkInterfaces, isPublicGlobalIpv4, type ClassifiedNicEntry, type HostInterfaceMap, type HostInterfaceClassification,
} from "./hostNetworkInterfaces.ts";
import { resolveHostDirectUdpDns } from "./udpDirect.ts";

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
export const ANTI_TUN_DIRECT_DNS_MIN_TIMEOUT_MS = 100;

export interface PhysicalNicStunProbeResult { localAddress: string; interfaceName: string; stunUrl: string; reflexiveAddress: string; reflexivePort: number; rttMs: number; }
export interface ProbePhysicalNicOptions {
  stunUrls: readonly string[]; ifaces?: HostInterfaceMap; timeoutMs?: number; retryMs?: number; cacheTtlMs?: number;
  bypassCache?: boolean; now?: () => number; resolveHost?: (host: string) => Promise<string | null>;
  preferredInterfaceName?: string; directDnsResolvers?: readonly string[]; directDnsPort?: number;
}
export interface ResolveAntiTunIceOptions {
  ifaces?: HostInterfaceMap; stunPool: "cn" | "global"; stunUrls: readonly string[]; hasTunOrVpn: boolean;
  singlePhysicalFallback: { udp4: string } | undefined; probe?: (opts: ProbePhysicalNicOptions) => Promise<PhysicalNicStunProbeResult | null>;
  timeoutMs?: number; bypassCache?: boolean; now?: () => number;
}
export interface AntiTunIceResolution { iceInterfaceAddresses: { udp4: string } | undefined; source: "single_physical" | "anti_tun_physical" | "fallback_any"; probeResult?: PhysicalNicStunProbeResult; }

export function parseStunIpv4Endpoint(url: string): { url: string; host: string; port: number } | null {
  const norm = normalizeStunUrl(url);
  if (!norm) return null;
  const body = norm.slice(5);
  if (body.startsWith("[")) return null;
  const colonIdx = body.lastIndexOf(":");
  const host = colonIdx >= 0 ? body.slice(0, colonIdx) : body;
  const port = colonIdx >= 0 ? Number(body.slice(colonIdx + 1)) : ANTI_TUN_DEFAULT_STUN_PORT;
  return { url: norm, host, port };
}

export function decodeStunBindingIpv4Response(packet: Buffer, expectedTxId: Uint8Array, stunServerIp?: string): { address: string; port: number } | null {
  if (packet.length < STUN_HEADER_BYTES || packet.readUInt16BE(0) !== STUN_BINDING_SUCCESS) return null;
  const attrLen = packet.readUInt16BE(2);
  if ((attrLen & 0x03) !== 0 || STUN_HEADER_BYTES + attrLen > packet.length || packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  if (Buffer.compare(packet.subarray(STUN_TX_ID_OFFSET, STUN_HEADER_BYTES), expectedTxId) !== 0) return null;
  const requirePublic = Boolean(stunServerIp && isPublicGlobalIpv4(stunServerIp));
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
      const okAddr = requirePublic ? isPublicGlobalIpv4(address) : !isDisallowedStunServerIpv4(address);
      if (okAddr && port > 0) { if (isXor) return { address, port }; fallback = { address, port }; }
    }
    off = valStart + ((len + 3) & ~3);
  }
  return fallback;
}

const probeCache = new Map<string, { result: PhysicalNicStunProbeResult | null; storedAt: number; expiresAt: number }>();
const probeInFlight = new Map<string, Promise<PhysicalNicStunProbeResult | null>>();
export function clearAntiTunProbeCache(): void { probeCache.clear(); probeInFlight.clear(); }

/** Resolves an IPv4 STUN host, bypassing Fake-IP 198.18.0.0/15 system DNS via direct RFC 1035 UDP DNS when no custom resolver is injected. */
export async function resolveStunHostAntiTunIpv4(
  host: string,
  timeoutMs: number,
  opts?: { resolver?: (h: string) => Promise<string | null>; bindAddress?: string; directDnsResolvers?: readonly string[]; directDnsPort?: number },
): Promise<string | null> {
  if (isIPv4(host)) return isDisallowedStunServerIpv4(host) ? null : host;
  let timer: NodeJS.Timeout | undefined;
  try {
    const task = (async () => {
      if (opts?.resolver) {
        const ip = await opts.resolver(host);
        return ip && !isDisallowedStunServerIpv4(ip.trim()) ? ip.trim() : null;
      }
      const sysIp = await lookup(host, { family: 4 }).then((r) => r.address.trim()).catch(() => null);
      if (sysIp && !isDisallowedStunServerIpv4(sysIp)) return sysIp;
      if (sysIp === null || isFakeIpIpv4(sysIp)) {
        const directIp = await resolveHostDirectUdpDns(host, {
          bindAddress: opts?.bindAddress,
          resolvers: opts?.directDnsResolvers,
          port: opts?.directDnsPort,
          timeoutMs: Math.max(ANTI_TUN_DIRECT_DNS_MIN_TIMEOUT_MS, timeoutMs),
        });
        return directIp && !isDisallowedStunServerIpv4(directIp) ? directIp : null;
      }
      return null;
    })();
    return await Promise.race([task.catch(() => null), new Promise<null>((r) => { timer = setTimeout(() => r(null), Math.max(1, timeoutMs)); timer.unref?.(); })]);
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * Probes STUN Binding reachability by binding UDP sockets to each physical LAN IPv4 under a single
 * shared deadline with streaming per-endpoint DNS + cold-cache single-flight deduplication.
 */
export async function probePhysicalNicStunReflexive(opts: ProbePhysicalNicOptions): Promise<PhysicalNicStunProbeResult | null> {
  const nowFn = opts.now ?? Date.now;
  const timeoutMs = Math.max(50, opts.timeoutMs ?? ANTI_TUN_STUN_PROBE_TIMEOUT_MS);
  const retryMs = Math.max(25, Math.min(timeoutMs - 10, opts.retryMs ?? ANTI_TUN_STUN_PROBE_RETRY_MS));
  const physicalNics = classifyHostNetworkInterfaces(opts.ifaces, opts.preferredInterfaceName).physicalLan.slice(0, ANTI_TUN_MAX_PHYSICAL_NICS);
  const endpoints = opts.stunUrls.map(parseStunIpv4Endpoint).filter((e): e is NonNullable<typeof e> => e !== null).slice(0, ANTI_TUN_MAX_STUN_ENDPOINTS);
  if (physicalNics.length === 0 || endpoints.length === 0) return null;

  const cacheKey = `${physicalNics.map((n) => n.address).join(",")}::${endpoints.map((e) => e.url).join(",")}`;
  if (!opts.bypassCache) {
    const cached = probeCache.get(cacheKey);
    const now = nowFn();
    if (cached && now >= cached.storedAt && now < cached.expiresAt) return cached.result;
  }
  const canSingleFlight = !opts.bypassCache && !opts.resolveHost;
  if (canSingleFlight) {
    const inflight = probeInFlight.get(cacheKey);
    if (inflight) return inflight;
  }

  const runProbe = async (): Promise<PhysicalNicStunProbeResult | null> => {
    const startedAt = performance.now(), deadlineAt = startedAt + timeoutMs;
    const sockets: Socket[] = [], timers: NodeJS.Timeout[] = [];
    const winner = await new Promise<PhysicalNicStunProbeResult | null>((resolve) => {
      let settled = false, remainingNics = physicalNics.length, unresolvedEps = endpoints.length, resolvedCount = 0;
      const resolvedEps: Array<{ url: string; ip: string; port: number }> = [];
      const boundNics: Array<{ sendEndpoint: (ep: { url: string; ip: string; port: number }) => void; checkExhausted: () => void }> = [];
      const finish = (res: PhysicalNicStunProbeResult | null) => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        for (const s of sockets) { try { s.close(); } catch { /* ignore */ } }
        resolve(res);
      };
      const overall = setTimeout(() => finish(null), timeoutMs);
      overall.unref?.(); timers.push(overall);
      const asyncEndpoints: Array<{ url: string; host: string; port: number }> = [];
      for (const ep of endpoints) {
        if (isIPv4(ep.host)) {
          unresolvedEps -= 1;
          if (!isDisallowedStunServerIpv4(ep.host)) { resolvedEps.push({ url: ep.url, ip: ep.host, port: ep.port }); resolvedCount += 1; }
        } else asyncEndpoints.push(ep);
      }
      if (unresolvedEps === 0 && resolvedCount === 0) { finish(null); return; }

      for (const nic of physicalNics) {
        const sock = createSocket("udp4"); sockets.push(sock);
        const pending = new Map<string, { txId: Buffer; stunUrl: string; ip: string; port: number; packet: Buffer }>();
        let nicDone = false, sendErrors = 0, sentCount = 0;
        const failNic = () => { if (!nicDone) { nicDone = true; try { sock.close(); } catch { /* ignore */ } if (--remainingNics <= 0) finish(null); } };
        const checkExhausted = () => { if (!settled && !nicDone && unresolvedEps === 0 && sentCount > 0 && sendErrors >= sentCount) failNic(); };
        const sendOne = (item: { ip: string; port: number; packet: Buffer }, isRetry: boolean) => {
          if (settled || nicDone) return;
          const onSendErr = () => { if (!isRetry) { sendErrors += 1; checkExhausted(); } };
          try { sock.send(item.packet, item.port, item.ip, (err) => { if (err) onSendErr(); }); } catch { onSendErr(); }
        };
        const sendEndpoint = (ep: { url: string; ip: string; port: number }) => {
          if (settled || nicDone) return;
          const txId = randomBytes(STUN_TX_ID_BYTES), pkt = Buffer.alloc(STUN_HEADER_BYTES);
          pkt.writeUInt16BE(STUN_BINDING_REQUEST, 0); pkt.writeUInt32BE(STUN_MAGIC_COOKIE, 4); txId.copy(pkt, STUN_TX_ID_OFFSET);
          const item = { txId, stunUrl: ep.url, ip: ep.ip, port: ep.port, packet: pkt };
          pending.set(txId.toString("hex"), item); sentCount += 1; sendOne(item, false);
          if (deadlineAt - performance.now() > retryMs) { const rt = setTimeout(() => sendOne(item, true), retryMs); rt.unref?.(); timers.push(rt); }
        };
        sock.on("error", failNic);
        sock.on("message", (msg: Buffer) => {
          if (settled || msg.length < STUN_HEADER_BYTES) return;
          const match = pending.get(msg.subarray(STUN_TX_ID_OFFSET, STUN_HEADER_BYTES).toString("hex"));
          const mapped = match ? decodeStunBindingIpv4Response(msg, match.txId, match.ip) : null;
          if (!match || !mapped) return;
          finish({
            localAddress: nic.address, interfaceName: nic.name, stunUrl: match.stunUrl,
            reflexiveAddress: mapped.address, reflexivePort: mapped.port, rttMs: Math.max(1, Math.round(performance.now() - startedAt)),
          });
        });
        sock.bind(0, nic.address, () => {
          if (settled || nicDone) { failNic(); return; }
          boundNics.push({ sendEndpoint, checkExhausted });
          for (const ep of resolvedEps) sendEndpoint(ep);
        });
      }
      for (const ep of asyncEndpoints) {
        const rem = Math.max(1, Math.ceil(deadlineAt - performance.now()));
        void resolveStunHostAntiTunIpv4(ep.host, rem, {
          resolver: opts.resolveHost,
          bindAddress: physicalNics[0]?.address,
          directDnsResolvers: opts.directDnsResolvers,
          directDnsPort: opts.directDnsPort,
        }).then((ip) => {
          unresolvedEps -= 1;
          if (settled) return;
          if (ip) {
            const item = { url: ep.url, ip, port: ep.port };
            resolvedEps.push(item); resolvedCount += 1;
            for (const b of boundNics) b.sendEndpoint(item);
          } else if (unresolvedEps === 0) {
            if (resolvedCount === 0) finish(null);
            else for (const b of boundNics) b.checkExhausted();
          }
        });
      }
    });
    if (probeCache.size >= ANTI_TUN_PROBE_CACHE_MAX_ENTRIES) { const k = probeCache.keys().next().value; if (k !== undefined) probeCache.delete(k); }
    const storedAt = nowFn();
    probeCache.set(cacheKey, { result: winner, storedAt, expiresAt: storedAt + (winner ? (opts.cacheTtlMs ?? ANTI_TUN_PROBE_CACHE_TTL_MS) : ANTI_TUN_PROBE_NEGATIVE_TTL_MS) });
    return winner;
  };

  if (!canSingleFlight) return runProbe();
  const promise = runProbe();
  probeInFlight.set(cacheKey, promise);
  return promise.finally(() => { if (probeInFlight.get(cacheKey) === promise) probeInFlight.delete(cacheKey); });
}

/** Resolves `werift` `iceInterfaceAddresses`; binds verified physical NIC only when a proxy TUN is present on CN STUN. */
export async function resolveAntiTunIceInterfaceAddresses(opts: ResolveAntiTunIceOptions): Promise<AntiTunIceResolution> {
  if (!opts.hasTunOrVpn) {
    return { iceInterfaceAddresses: opts.singlePhysicalFallback, source: opts.singlePhysicalFallback ? "single_physical" : "fallback_any" };
  }
  if (opts.stunPool !== "cn" || opts.stunUrls.length === 0) return { iceInterfaceAddresses: undefined, source: "fallback_any" };
  const cls = classifyHostNetworkInterfaces(opts.ifaces);
  if (!cls.hasProxyTun || cls.physicalLan.length === 0) return { iceInterfaceAddresses: undefined, source: "fallback_any" };
  const probeFn = opts.probe ?? probePhysicalNicStunReflexive;
  const winner = await probeFn({ stunUrls: opts.stunUrls, ifaces: opts.ifaces, timeoutMs: opts.timeoutMs, bypassCache: opts.bypassCache, now: opts.now });
  return winner
    ? { iceInterfaceAddresses: { udp4: winner.localAddress }, source: "anti_tun_physical", probeResult: winner }
    : { iceInterfaceAddresses: undefined, source: "fallback_any" };
}
