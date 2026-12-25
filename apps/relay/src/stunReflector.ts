import { randomBytes } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { isIPv4, isIPv6 } from "node:net";
import { normalizeStunUrl, normalizeStunUrlList } from "@herdr-pocket/protocol";

/** RFC 5389 STUN wire framing and reflector safety constants. */
export const STUN_MAGIC_COOKIE = 0x2112a442;
export const STUN_BINDING_REQUEST = 0x0001;
export const STUN_BINDING_SUCCESS = 0x0101;
export const STUN_HEADER_BYTES = 20;
export const STUN_TX_ID_OFFSET = 8;
export const STUN_TX_ID_BYTES = 12;
export const STUN_ATTR_HEADER_BYTES = 4;
export const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
export const STUN_FAMILY_IPV4 = 0x01;
export const STUN_FAMILY_IPV6 = 0x02;
export const STUN_IPV4_XOR_VALUE_BYTES = 8;
export const STUN_IPV6_XOR_VALUE_BYTES = 20;
export const STUN_IPV4_RESPONSE_BYTES = STUN_HEADER_BYTES + STUN_ATTR_HEADER_BYTES + STUN_IPV4_XOR_VALUE_BYTES;
export const STUN_IPV6_RESPONSE_BYTES = STUN_HEADER_BYTES + STUN_ATTR_HEADER_BYTES + STUN_IPV6_XOR_VALUE_BYTES;
export const STUN_MAX_REQUEST_BYTES = 1280;
export const STUN_DEFAULT_PORT = 3478;
export const STUN_DEFAULT_BIND_HOST = "0.0.0.0";
export const STUN_REFLECTOR_MAX_PPS_PER_IP = 30;
export const STUN_REFLECTOR_BURST_PER_IP = 30;
export const STUN_REFLECTOR_MAX_TRACKED_IPS = 4096;
/** Target UDP receive socket buffer (1 MiB) so bursty STUN/fuzz traffic never overflows small container defaults. */
export const STUN_REFLECTOR_RECV_BUFFER_BYTES = 1024 * 1024;
const STUN_RECV_BUFFER_FALLBACKS = [STUN_REFLECTOR_RECV_BUFFER_BYTES, 512 * 1024, 256 * 1024] as const;
export function normalizeStunRemoteAddress(raw: string): string {
  const bare = raw.trim().toLowerCase().split("%")[0] ?? "";
  return bare.startsWith("::ffff:") && isIPv4(bare.slice(7)) ? bare.slice(7) : bare;
}
function parseIpv4Bytes(ip: string): Uint8Array | null { return isIPv4(ip) ? Uint8Array.from(ip.split("."), Number) : null; }
function parseIpv6Bytes(ip: string): Uint8Array | null {
  if (!isIPv6(ip)) return null;
  const lower = ip.toLowerCase(), dc = lower.indexOf("::");
  if (dc !== -1 && lower.indexOf("::", dc + 2) !== -1) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [], tokens = part.split(":");
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        const v4 = i === tokens.length - 1 ? parseIpv4Bytes(tok) : null;
        if (!v4) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else if (/^[0-9a-f]{1,4}$/.test(tok)) out.push(Number.parseInt(tok, 16));
      else return null;
    }
    return out;
  };
  const l = parsePart(dc >= 0 ? lower.slice(0, dc) : lower), r = dc >= 0 ? parsePart(lower.slice(dc + 2)) : [];
  if (!l || !r || (dc >= 0 ? l.length + r.length >= 8 : l.length !== 8)) return null;
  const groups = dc >= 0 ? [...l, ...new Array<number>(8 - l.length - r.length).fill(0), ...r] : l;
  return Uint8Array.from({ length: 16 }, (_, idx) => ((groups[idx >> 1]! >>> ((1 - (idx & 1)) * 8)) & 0xff));
}
function formatIpv6Bytes(bytes: Uint8Array): string {
  const groups = Array.from({ length: 8 }, (_, i) => (bytes[i * 2]! << 8) | bytes[i * 2 + 1]!);
  let bestStart = -1, bestLen = 0, runStart = -1, runLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) { if (runStart < 0) runStart = i; if (++runLen > bestLen) { bestStart = runStart; bestLen = runLen; } }
    else { runStart = -1; runLen = 0; }
  }
  const hex = (g: number) => g.toString(16);
  return bestLen < 2 ? groups.map(hex).join(":") : `${groups.slice(0, bestStart).map(hex).join(":")}::${groups.slice(bestStart + bestLen).map(hex).join(":")}`;
}
export function buildStunBindingRequest(txId?: Uint8Array): { packet: Buffer; txId: Buffer } {
  const id = txId ? Buffer.from(txId) : randomBytes(STUN_TX_ID_BYTES);
  if (id.length !== STUN_TX_ID_BYTES) throw new RangeError("STUN transaction ID must be 12 bytes");
  const packet = Buffer.alloc(STUN_HEADER_BYTES);
  packet.writeUInt16BE(STUN_BINDING_REQUEST, 0); packet.writeUInt32BE(STUN_MAGIC_COOKIE, 4); id.copy(packet, STUN_TX_ID_OFFSET);
  return { packet, txId: id };
}
/** Validates an inbound RFC 5389 Binding Request and returns its 12-byte Transaction ID or null. */
export function validateStunBindingRequest(packet: Buffer): Buffer | null {
  if (packet.length < STUN_HEADER_BYTES || packet.length > STUN_MAX_REQUEST_BYTES) return null;
  if ((packet[0]! & 0xc0) !== 0 || packet.readUInt16BE(0) !== STUN_BINDING_REQUEST) return null;
  const attrLen = packet.readUInt16BE(2);
  if ((attrLen & 0x03) !== 0 || STUN_HEADER_BYTES + attrLen !== packet.length || packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  for (let off = STUN_HEADER_BYTES; off < packet.length; ) {
    if (off + STUN_ATTR_HEADER_BYTES > packet.length) return null;
    const padded = (packet.readUInt16BE(off + 2) + 3) & ~3;
    if (off + STUN_ATTR_HEADER_BYTES + padded > packet.length) return null;
    off += STUN_ATTR_HEADER_BYTES + padded;
  }
  return packet.subarray(STUN_TX_ID_OFFSET, STUN_HEADER_BYTES);
}
/** Builds a minimal 32B (IPv4) or 44B (IPv6) RFC 5389 Binding Success Response with XOR-MAPPED-ADDRESS. */
export function buildStunBindingSuccessResponse(request: Buffer, remoteAddress: string, remotePort: number): Buffer | null {
  const txId = validateStunBindingRequest(request);
  if (!txId || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) return null;
  const addr = normalizeStunRemoteAddress(remoteAddress), v4 = parseIpv4Bytes(addr), v6 = v4 ? null : parseIpv6Bytes(addr);
  if (!v4 && !v6) return null;
  const valBytes = v4 ? STUN_IPV4_XOR_VALUE_BYTES : STUN_IPV6_XOR_VALUE_BYTES;
  const res = Buffer.alloc(v4 ? STUN_IPV4_RESPONSE_BYTES : STUN_IPV6_RESPONSE_BYTES);
  res.writeUInt16BE(STUN_BINDING_SUCCESS, 0); res.writeUInt16BE(STUN_ATTR_HEADER_BYTES + valBytes, 2);
  res.writeUInt32BE(STUN_MAGIC_COOKIE, 4); txId.copy(res, STUN_TX_ID_OFFSET);
  res.writeUInt16BE(STUN_ATTR_XOR_MAPPED_ADDRESS, STUN_HEADER_BYTES); res.writeUInt16BE(valBytes, STUN_HEADER_BYTES + 2);
  res[STUN_HEADER_BYTES + 5] = v4 ? STUN_FAMILY_IPV4 : STUN_FAMILY_IPV6;
  res.writeUInt16BE((remotePort ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff, STUN_HEADER_BYTES + 6);
  if (v4) res.writeUInt32BE((((v4[0]! << 24) | (v4[1]! << 16) | (v4[2]! << 8) | v4[3]!) ^ STUN_MAGIC_COOKIE) >>> 0, STUN_HEADER_BYTES + 8);
  else for (let i = 0; i < 16; i++) res[STUN_HEADER_BYTES + 8 + i] = v6![i]! ^ res[4 + i]!;
  return res;
}
export function decodeStunXorMappedAddress(packet: Buffer, expectedTxId?: Uint8Array): { family: 4 | 6; address: string; port: number; txId: Buffer } | null {
  if (packet.length < STUN_HEADER_BYTES || packet.readUInt16BE(0) !== STUN_BINDING_SUCCESS) return null;
  const attrLen = packet.readUInt16BE(2);
  if ((attrLen & 0x03) !== 0 || STUN_HEADER_BYTES + attrLen > packet.length || packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  const txId = Buffer.from(packet.subarray(STUN_TX_ID_OFFSET, STUN_HEADER_BYTES));
  if (expectedTxId && (expectedTxId.length !== STUN_TX_ID_BYTES || Buffer.compare(txId, expectedTxId) !== 0)) return null;
  const end = STUN_HEADER_BYTES + attrLen;
  for (let off = STUN_HEADER_BYTES; off + STUN_ATTR_HEADER_BYTES <= end; ) {
    const type = packet.readUInt16BE(off), len = packet.readUInt16BE(off + 2), valStart = off + STUN_ATTR_HEADER_BYTES;
    if (valStart + len > end) return null;
    if (type === STUN_ATTR_XOR_MAPPED_ADDRESS) {
      const family = packet[valStart + 1], port = (packet.readUInt16BE(valStart + 2) ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff;
      if (family === STUN_FAMILY_IPV4 && len === STUN_IPV4_XOR_VALUE_BYTES) {
        const ip = (packet.readUInt32BE(valStart + 4) ^ STUN_MAGIC_COOKIE) >>> 0;
        return { family: 4, address: `${ip >>> 24}.${(ip >>> 16) & 0xff}.${(ip >>> 8) & 0xff}.${ip & 0xff}`, port, txId };
      }
      if (family === STUN_FAMILY_IPV6 && len === STUN_IPV6_XOR_VALUE_BYTES) {
        return { family: 6, address: formatIpv6Bytes(Uint8Array.from({ length: 16 }, (_, i) => packet[valStart + 4 + i]! ^ packet[4 + i]!)), port, txId };
      }
    }
    off = valStart + ((len + 3) & ~3);
  }
  return null;
}
/** O(1) bounded LRU token-bucket limiter per source IP (eliminates O(N) scan spikes under spoofed floods). */
export class StunIpRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastMs: number }>();
  private readonly maxPps: number;
  private readonly burst: number;
  private readonly maxTrackedIps: number;
  private readonly now: () => number;
  constructor(opts?: { maxPpsPerIp?: number; burstPerIp?: number; maxTrackedIps?: number; now?: () => number }) {
    this.maxPps = Math.max(1, opts?.maxPpsPerIp ?? STUN_REFLECTOR_MAX_PPS_PER_IP);
    this.burst = Math.max(1, opts?.burstPerIp ?? Math.max(this.maxPps, STUN_REFLECTOR_BURST_PER_IP));
    this.maxTrackedIps = Math.max(1, opts?.maxTrackedIps ?? STUN_REFLECTOR_MAX_TRACKED_IPS);
    this.now = opts?.now ?? Date.now;
  }
  allow(ip: string): boolean {
    const t = this.now(), existing = this.buckets.get(ip);
    if (existing) {
      const refilled = Math.min(this.burst, existing.tokens + (Math.max(0, t - existing.lastMs) / 1000) * this.maxPps);
      this.buckets.delete(ip);
      if (refilled < 1) { this.buckets.set(ip, { tokens: refilled, lastMs: t }); return false; }
      this.buckets.set(ip, { tokens: refilled - 1, lastMs: t });
      return true;
    }
    if (this.buckets.size >= this.maxTrackedIps) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    this.buckets.set(ip, { tokens: this.burst - 1, lastMs: t });
    return true;
  }
  get size(): number { return this.buckets.size; }
  clear(): void { this.buckets.clear(); }
}
export interface StunReflectorOptions {
  port: number; host?: string; ipv6?: boolean;
  maxPpsPerIp?: number; burstPerIp?: number; maxTrackedIps?: number;
  now?: () => number; onError?: (err: Error) => void;
}
export class StunReflector {
  private socket: Socket | null = null;
  private boundPort: number | null = null;
  private boundHost: string | null = null;
  private readonly opts: StunReflectorOptions;
  private readonly limiter: StunIpRateLimiter;
  private counters = { received: 0, replied: 0, droppedMalformed: 0, droppedRateLimited: 0 };
  constructor(opts: StunReflectorOptions) { this.opts = opts; this.limiter = new StunIpRateLimiter(opts); }
  async start(): Promise<number> {
    if (this.socket && this.boundPort !== null) return this.boundPort;
    const host = this.opts.host?.trim() || STUN_DEFAULT_BIND_HOST;
    const sock = createSocket(this.opts.ipv6 || host.includes(":") ? { type: "udp6", ipv6Only: host === "::1" } : { type: "udp4" });
    this.socket = sock;
    sock.on("message", (msg: Buffer, rinfo: RemoteInfo) => {
      this.counters.received += 1;
      const response = buildStunBindingSuccessResponse(msg, rinfo.address, rinfo.port);
      if (!response) { this.counters.droppedMalformed += 1; return; }
      if (!this.limiter.allow(normalizeStunRemoteAddress(rinfo.address))) { this.counters.droppedRateLimited += 1; return; }
      this.counters.replied += 1;
      try { sock.send(response, rinfo.port, rinfo.address, () => {}); } catch { /* ignore close race */ }
    });
    return await new Promise<number>((resolve, reject) => {
      const onErr = (err: Error) => { this.socket = null; try { sock.close(); } catch { /* ignore */ } reject(err); };
      sock.once("error", onErr);
      sock.bind(this.opts.port, host, () => {
        sock.off("error", onErr);
        for (const sz of STUN_RECV_BUFFER_FALLBACKS) {
          try { sock.setRecvBufferSize(sz); break; } catch { /* kernel cap or unsupported */ }
        }
        sock.on("error", (err) => this.opts.onError?.(err));
        const addr = sock.address();
        this.boundHost = typeof addr === "object" ? addr.address : host;
        resolve((this.boundPort = typeof addr === "object" ? addr.port : this.opts.port));
      });
    });
  }
  get port(): number | null { return this.boundPort; }
  get host(): string | null { return this.boundHost; }
  stats() { return { ...this.counters, trackedIps: this.limiter.size }; }
  async close(): Promise<void> {
    const sock = this.socket; this.socket = null; this.boundPort = null; this.boundHost = null; this.limiter.clear();
    if (!sock) return;
    sock.removeAllListeners("message");
    await new Promise<void>((resolve) => { try { sock.close(() => resolve()); } catch { resolve(); } });
  }
}
export function parseStunPortEnv(raw: string | undefined): number | undefined {
  const s = raw?.trim();
  if (!s || !/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : undefined;
}
export function parseStunPublicUrlsEnv(raw: string | undefined): string[] { return raw?.trim() ? normalizeStunUrlList(raw.split(/[\s,]+/)) : []; }
export function resolveRelayAdvertisedStunUrls(opts: { explicitUrls?: readonly string[]; publicUrl?: string; boundPort?: number | null }): string[] {
  const explicit = normalizeStunUrlList(opts.explicitUrls);
  if (explicit.length > 0) return explicit;
  if (opts.boundPort == null || opts.boundPort <= 0 || !opts.publicUrl?.trim()) return [];
  try {
    const host = new URL(opts.publicUrl.trim()).hostname;
    const norm = host ? normalizeStunUrl(`stun:${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${opts.boundPort}`) : null;
    return norm ? [norm] : [];
  } catch { return []; }
}
export interface RelayStunHealthSummary {
  enabled: boolean;
  port?: number;
}
export interface RelayStunController {
  start(): Promise<number | null>;
  advertisedUrls(publicUrl?: string): string[];
  healthSummary(): RelayStunHealthSummary;
  close(): Promise<void>;
  readonly boundPort: number | null;
  readonly boundHost: string | null;
}
export function createRelayStunController(opts: { stunPort?: number | null; stunHost?: string; stunPublicUrls?: readonly string[]; log?: (msg: string) => void; env?: NodeJS.ProcessEnv }): RelayStunController {
  const env = opts.env ?? process.env;
  const port = opts.stunPort === null ? undefined : (opts.stunPort ?? parseStunPortEnv(env.POCKET_STUN_PORT));
  const explicitUrls = opts.stunPublicUrls !== undefined ? normalizeStunUrlList(opts.stunPublicUrls) : parseStunPublicUrlsEnv(env.POCKET_STUN_PUBLIC_URLS);
  const bindHost = opts.stunHost?.trim() || env.POCKET_STUN_HOST?.trim() || STUN_DEFAULT_BIND_HOST;
  let reflector: StunReflector | null = null;
  return {
    get boundPort() { return reflector?.port ?? null; },
    get boundHost() { return reflector?.host ?? null; },
    async start() {
      if (port === undefined) return null;
      reflector = new StunReflector({ port, host: bindHost, onError: (e) => opts.log?.(`stun error: ${e.message}`) });
      try { const actual = await reflector.start(); opts.log?.(`stun reflector listening on udp://${bindHost}:${actual}`); return actual; }
      catch (err) { opts.log?.(`stun reflector disabled: ${(err as Error).message}`); await reflector.close(); reflector = null; return null; }
    },
    advertisedUrls(publicUrl?: string) { return resolveRelayAdvertisedStunUrls({ explicitUrls, publicUrl, boundPort: reflector?.port ?? null }); },
    healthSummary(): RelayStunHealthSummary {
      const activePort = reflector?.port ?? null;
      return activePort !== null && activePort > 0 ? { enabled: true, port: activePort } : { enabled: false };
    },
    async close() { const r = reflector; reflector = null; if (r) await r.close(); },
  };
}
