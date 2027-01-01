/**
 * Hostd Encrypted UDP Hole-Punch Bridge & RFC 1035 Anti-TUN Direct DNS Bypass.
 *
 * - Authenticated encrypted UDP framing (ChaCha20-Poly1305 default + AES-256-GCM native interop)
 *   with 24B AAD header, directional nonces, 64-packet sliding replay window, and zero plaintext payloads.
 * - 10-wave bidirectional UDP hole punching + symmetric NAT +/- port spray + authenticated `prflx` latching.
 * - Bridges reliable ordered streams into `DirectServer` enforcing exact per-session single-use `?ticket=`
 *   handshake (zero auth bypass, never allows `?local=1`).
 * - Pure RFC 1035 UDP DNS A-record bypass to 223.5.5.5 / 119.29.29.29 when system DNS returns Fake-IP 198.18/15.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket as DgramSocket } from "node:dgram";
import { connect as tcpConnect, type Socket as TcpSocket } from "node:net";
import {
  DIRECT_PATH, DIRECT_UDP_DNS_BYPASS_RESOLVERS, DIRECT_UDP_DNS_PORT, DIRECT_UDP_IDLE_TIMEOUT_MS,
  DIRECT_UDP_KEEPALIVE_MS, DIRECT_UDP_MAX_PACKET_BYTES, DIRECT_UDP_PUNCH_TOTAL_TIMEOUT_MS,
  DIRECT_UDP_PUNCH_WAVE_INTERVAL_MS, DIRECT_UDP_PUNCH_WAVES, DIRECT_UDP_REPLAY_WINDOW_SIZE,
  DIRECT_UDP_WIRE_VERSION, computeSymmetricNatSprayPorts, isFakeIpDirectHost, isLinkLocalDirectHost,
  isPublicRoutableIpv4, isValidDirectPort, normalizeStunUrlList, sanitizeDirectUdpEndpoints, selectWebRtcStunUrls,
  type DirectEndpoint, type DirectUdpEndpoint, type DirectUdpPunchOffer,
  type DirectUdpPunchParams, type DirectUdpPunchResult,
} from "@herdr-pocket/protocol";
import { RouterPortMapper, collectPhysicalLanSubnets, detectDefaultLanGateway } from "./portMap.ts";
import { classifyHostNetworkInterfaces } from "./hostNetworkInterfaces.ts";

export const UDP_P2P_MAGIC_0 = 0x48, UDP_P2P_MAGIC_1 = 0x50, UDP_P2P_HEADER_BYTES = 24, UDP_P2P_TAG_BYTES = 16;
export const UDP_CIPHER_CHACHA20 = 1, UDP_CIPHER_AES256GCM = 2;
export const UDP_PKT_PUNCH = 1, UDP_PKT_PUNCH_ACK = 2, UDP_PKT_DATA = 3, UDP_PKT_ACK = 4, UDP_PKT_KEEPALIVE = 5, UDP_PKT_CLOSE = 6;
export const UDP_DIR_VIEWER_TO_HOST = 1, UDP_DIR_HOST_TO_VIEWER = 2;
export const UDP_DATA_SUBHEADER_BYTES = 8, UDP_MAX_CHUNK_BYTES = 1_024, UDP_DNS_BYPASS_TIMEOUT_MS = 1_200;
export const UDP_DNS_MIN_TIMEOUT_MS = 50, STUN_DNS_BYPASS_TIMEOUT_MS = 600, STUN_DEFAULT_PORT = 3_478;
export const UDP_MAX_INFLIGHT_WINDOW = 32, UDP_MAX_REORDER_CHUNKS = 64, UDP_MAX_PENDING_QUEUE_BYTES = 2 * 1024 * 1024;
export const UDP_STALL_UNACKED_TIMEOUT_MS = 15_000;
export const UDP_RTO_INITIAL_MS = 240, UDP_RTO_MIN_MS = 160, UDP_RTO_MAX_MS = 2_000;
const UDP_FAST_RTX_DUP_ACKS = 2, UDP_FAST_RTX_MIN_COOLDOWN_MS = 40, UDP_MAX_RTX_PER_TICK = 4;
const UDP_TICK_MS = 25, UDP_MAX_SESSIONS = 128;
const UDP_KEY_DOMAIN = "herdr-pocket/udp-key/v1:", UDP_SID_DOMAIN = "herdr-pocket/udp-sid/v1:";
const DNS_HEADER_BYTES = 12, DNS_TYPE_A = 1, DNS_CLASS_IN = 1, DNS_MAX_POINTER_JUMPS = 16;
const STUN_MAGIC_COOKIE = 0x2112a442, STUN_BINDING_REQ = 0x0001, STUN_BINDING_OK = 0x0101, STUN_HEADER_BYTES = 20;
const STUN_ATTR_XOR_MAPPED = 0x0020, STUN_PROBE_TIMEOUT_MS = 900, STUN_CACHE_TTL_MS = 30_000;
const NONCE_HEX_RE = /^[0-9a-f]{16,64}$/i;

export type UdpCipherSuite = typeof UDP_CIPHER_CHACHA20 | typeof UDP_CIPHER_AES256GCM;
export type UdpPacketType = typeof UDP_PKT_PUNCH | typeof UDP_PKT_PUNCH_ACK | typeof UDP_PKT_DATA | typeof UDP_PKT_ACK | typeof UDP_PKT_KEEPALIVE | typeof UDP_PKT_CLOSE;
export interface OpenedUdpPacket { suite: UdpCipherSuite; type: UdpPacketType; sessionIdHex: string; direction: number; counter: bigint; payload: Buffer; }
export interface UdpDirectServerOptions {
  port?: number; host?: string; tcpBridgePort?: () => number | null; getPublicEndpoints?: () => DirectUdpEndpoint[];
  getStunUrls?: () => string[]; onAuthenticatedData?: (sessionToken: string, data: Buffer, peer: DirectUdpEndpoint) => void;
  log?: (msg: string) => void;
}
export interface HostDirectP2pStack {
  start(directTcpPort: number): Promise<void>; stop(): Promise<void>;
  setRelayStunUrls(urls: readonly string[] | undefined): void; getExtraEndpoints(): DirectEndpoint[];
  issueUdpOffer(deviceId: string, ticket: string, key: Buffer, expiresAt: number): DirectUdpPunchOffer | undefined;
  handleUdpPunch(deviceId: string, params: DirectUdpPunchParams): Promise<DirectUdpPunchResult>;
  getBridgeBufferedBytes(localTcpPort: number): number | undefined;
  revokeDevice(deviceId: string): number;
}
interface UdpInflightEntry {
  chunk: Buffer;
  sentAt: number;
  firstSentAt: number;
  rtxCount: number;
  lastFastRtxAt: number;
}
interface UdpSessionState {
  sessionToken: string; sessionId: Buffer; sessionIdHex: string; deviceId: string; ticket: string; key: Buffer;
  expiresAt: number; suite: UdpCipherSuite; nonce: string; sendCounter: bigint; replay: UdpReplayWindow;
  peer: DirectUdpEndpoint | null; lastRxAt: number; lastKeepaliveAt: number; nextSendSeq: number; nextRecvSeq: number;
  inflight: Map<number, UdpInflightEntry>;
  srttMs: number; rttvarMs: number; rtoMs: number;
  lastAckSeq: number; dupAckCount: number;
  pendingQueue: Buffer[]; pendingBytes: number; bridgePaused: boolean;
  reorder: Map<number, Buffer>;
  punchTimers: NodeJS.Timeout[]; tcpBridge: TcpSocket | null; bridgeAuthChecked: boolean; bridgeLeadBuf: Buffer; closed: boolean;
}
export function seqLt32(a: number, b: number): boolean { return ((a - b) | 0) < 0; }
export function seqDiff32(a: number, b: number): number { return (a - b) | 0; }

export function encodeDnsAQuery(host: string, txId = randomBytes(2).readUInt16BE(0)): { packet: Buffer; txId: number } | null {
  const clean = host.trim().replace(/\.$/, "");
  if (!clean || clean.length > 253 || !/^[a-z0-9.-]+$/i.test(clean)) return null;
  const labels = clean.split(".");
  if (labels.some((l) => l.length === 0 || l.length > 63)) return null;
  const qnameBytes = labels.reduce((sum, l) => sum + 1 + l.length, 1);
  const pkt = Buffer.alloc(DNS_HEADER_BYTES + qnameBytes + 4);
  pkt.writeUInt16BE(txId & 0xffff, 0); pkt.writeUInt16BE(0x0100, 2); pkt.writeUInt16BE(1, 4);
  let off = DNS_HEADER_BYTES;
  for (const label of labels) { pkt[off++] = label.length; pkt.write(label, off, "ascii"); off += label.length; }
  pkt[off++] = 0; pkt.writeUInt16BE(DNS_TYPE_A, off); pkt.writeUInt16BE(DNS_CLASS_IN, off + 2);
  return { packet: pkt, txId: txId & 0xffff };
}

function skipDnsName(pkt: Buffer, start: number): number {
  let off = start, jumps = 0;
  while (off < pkt.length) {
    const len = pkt[off]!;
    if (len === 0) return off + 1;
    if ((len & 0xc0) === 0xc0) return (off + 1 >= pkt.length || ++jumps > DNS_MAX_POINTER_JUMPS) ? -1 : off + 2;
    if ((len & 0xc0) !== 0) return -1;
    off += 1 + len;
  }
  return -1;
}

export function parseDnsAResponse(pkt: Buffer, expectedTxId: number): string | null {
  if (pkt.length < DNS_HEADER_BYTES || pkt.readUInt16BE(0) !== (expectedTxId & 0xffff)) return null;
  const flags = pkt.readUInt16BE(2);
  if ((flags & 0x8000) === 0 || (flags & 0x000f) !== 0) return null;
  const qdCount = pkt.readUInt16BE(4), anCount = pkt.readUInt16BE(6);
  if (anCount === 0) return null;
  let off = DNS_HEADER_BYTES;
  for (let q = 0; q < qdCount; q += 1) { off = skipDnsName(pkt, off); if (off < 0 || off + 4 > pkt.length) return null; off += 4; }
  for (let a = 0; a < anCount; a += 1) {
    off = skipDnsName(pkt, off);
    if (off < 0 || off + 10 > pkt.length) return null;
    const type = pkt.readUInt16BE(off), cls = pkt.readUInt16BE(off + 2), rdLen = pkt.readUInt16BE(off + 8);
    off += 10;
    if (off + rdLen > pkt.length) return null;
    if (type === DNS_TYPE_A && cls === DNS_CLASS_IN && rdLen === 4) {
      const ip = `${pkt[off]}.${pkt[off + 1]}.${pkt[off + 2]}.${pkt[off + 3]}`;
      if (ip !== "0.0.0.0" && !isFakeIpDirectHost(ip) && !isLinkLocalDirectHost(ip)) return ip;
    }
    off += rdLen;
  }
  return null;
}

/** Queries RFC 1035 UDP DNS A-records directly (bypasses Fake-IP 198.18.0.0/15 TUN DNS pollution). */
export async function resolveHostDirectUdpDns(
  host: string,
  opts?: { resolvers?: readonly string[]; port?: number; bindAddress?: string; timeoutMs?: number },
): Promise<string | null> {
  const query = encodeDnsAQuery(host);
  if (!query) return null;
  const resolvers = opts?.resolvers?.length ? opts.resolvers : DIRECT_UDP_DNS_BYPASS_RESOLVERS;
  const port = opts?.port ?? DIRECT_UDP_DNS_PORT, timeoutMs = Math.max(UDP_DNS_MIN_TIMEOUT_MS, opts?.timeoutMs ?? UDP_DNS_BYPASS_TIMEOUT_MS);
  const sock = createSocket("udp4");
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (ip: string | null) => { if (settled) return; settled = true; clearTimeout(timer); try { sock.close(); } catch { /* ignore */ } resolve(ip); };
    const timer = setTimeout(() => finish(null), timeoutMs); timer.unref?.();
    sock.on("error", () => finish(null));
    sock.on("message", (msg) => { const ip = parseDnsAResponse(msg, query.txId); if (ip) finish(ip); });
    sock.bind(0, opts?.bindAddress, () => { for (const r of resolvers) sock.send(query.packet, port, r, () => {}); });
  });
}

export function deriveUdpSessionKey(offerKey: Uint8Array, sessionToken: string): Buffer {
  return createHash("sha256").update(UDP_KEY_DOMAIN, "utf8").update(offerKey).update(sessionToken, "utf8").digest();
}
export function deriveUdpSessionId(sessionToken: string): Buffer {
  return createHash("sha256").update(UDP_SID_DOMAIN, "utf8").update(sessionToken, "utf8").digest().subarray(0, 8);
}

export class UdpReplayWindow {
  private highest = 0n;
  private bitmap = 0n;
  private readonly width = BigInt(DIRECT_UDP_REPLAY_WINDOW_SIZE);
  check(counter: bigint): boolean {
    if (counter <= 0n) return false;
    if (counter > this.highest) return true;
    const diff = this.highest - counter;
    return diff < this.width && ((this.bitmap >> diff) & 1n) === 0n;
  }
  accept(counter: bigint): void {
    if (counter <= 0n) return;
    if (counter > this.highest) {
      const shift = counter - this.highest;
      this.bitmap = shift >= this.width ? 1n : ((this.bitmap << shift) | 1n) & ((1n << this.width) - 1n);
      this.highest = counter;
    } else {
      const diff = this.highest - counter;
      if (diff < this.width) this.bitmap |= 1n << diff;
    }
  }
}

function buildUdpNonce(direction: number, counter: bigint): Buffer {
  const n = Buffer.alloc(12); n[0] = direction & 0xff; n.writeBigUInt64BE(counter, 4); return n;
}

export function sealUdpPacket(args: {
  key: Uint8Array; sessionId: Uint8Array; suite: UdpCipherSuite; type: UdpPacketType;
  direction: number; counter: bigint; payload: Uint8Array;
}): Buffer {
  const header = Buffer.alloc(UDP_P2P_HEADER_BYTES);
  header[0] = UDP_P2P_MAGIC_0; header[1] = UDP_P2P_MAGIC_1; header[2] = DIRECT_UDP_WIRE_VERSION;
  header[3] = ((args.suite & 0x0f) << 4) | (args.type & 0x0f);
  Buffer.from(args.sessionId.subarray(0, 8)).copy(header, 4);
  header[12] = args.direction & 0xff; header.writeBigUInt64BE(args.counter, 16);
  const nonce = buildUdpNonce(args.direction, args.counter);
  const cipher = args.suite === UDP_CIPHER_AES256GCM
    ? createCipheriv("aes-256-gcm", args.key, nonce, { authTagLength: UDP_P2P_TAG_BYTES })
    : createCipheriv("chacha20-poly1305", args.key, nonce, { authTagLength: UDP_P2P_TAG_BYTES });
  cipher.setAAD(header, { plaintextLength: args.payload.byteLength });
  return Buffer.concat([header, cipher.update(args.payload), cipher.final(), cipher.getAuthTag()]);
}

export function openUdpPacket(
  packet: Buffer, key: Uint8Array, expectedSessionId: Uint8Array, expectedDirection: number, replay?: UdpReplayWindow,
): OpenedUdpPacket | null {
  if (packet.length < UDP_P2P_HEADER_BYTES + UDP_P2P_TAG_BYTES || packet.length > DIRECT_UDP_MAX_PACKET_BYTES) return null;
  if (packet[0] !== UDP_P2P_MAGIC_0 || packet[1] !== UDP_P2P_MAGIC_1 || packet[2] !== DIRECT_UDP_WIRE_VERSION) return null;
  const suite = (packet[3]! >>> 4) as UdpCipherSuite, type = (packet[3]! & 0x0f) as UdpPacketType;
  if ((suite !== UDP_CIPHER_CHACHA20 && suite !== UDP_CIPHER_AES256GCM) || packet[12] !== (expectedDirection & 0xff)) return null;
  const sid = packet.subarray(4, 12);
  if (Buffer.compare(sid, expectedSessionId.subarray(0, 8)) !== 0) return null;
  const counter = packet.readBigUInt64BE(16);
  if (counter <= 0n || (replay && !replay.check(counter))) return null;
  try {
    const nonce = buildUdpNonce(expectedDirection, counter);
    const ct = packet.subarray(UDP_P2P_HEADER_BYTES, packet.length - UDP_P2P_TAG_BYTES);
    const decipher = suite === UDP_CIPHER_AES256GCM
      ? createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: UDP_P2P_TAG_BYTES })
      : createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: UDP_P2P_TAG_BYTES });
    decipher.setAAD(packet.subarray(0, UDP_P2P_HEADER_BYTES), { plaintextLength: ct.byteLength });
    decipher.setAuthTag(packet.subarray(packet.length - UDP_P2P_TAG_BYTES));
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    replay?.accept(counter);
    return { suite, type, sessionIdHex: sid.toString("hex"), direction: expectedDirection, counter, payload: plain };
  } catch { return null; }
}

export class UdpDirectServer {
  port: number | null = null;
  boundHost: string | null = null;
  private readonly opts: UdpDirectServerOptions;
  private sock: DgramSocket | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private startSeq = 0;
  private stopped = false;
  private byToken = new Map<string, UdpSessionState>();
  private bySid = new Map<string, UdpSessionState>();
  private pendingStun = new Map<string, (ep: DirectUdpEndpoint) => void>();
  private cachedStunEp: { ep: DirectUdpEndpoint; expiresAt: number } | null = null;

  constructor(opts: UdpDirectServerOptions = {}) { this.opts = opts; }

  async start(): Promise<number> {
    if (this.sock && this.port !== null && !this.stopped) return this.port;
    this.stopped = false;
    const seq = ++this.startSeq;
    const preferredHost = this.opts.host ?? (await detectDefaultLanGateway(collectPhysicalLanSubnets()))?.localIp ?? "0.0.0.0";
    if (this.stopped || this.startSeq !== seq) return 0;
    const bindOn = async (host: string): Promise<{ sock: DgramSocket; port: number; host: string }> => {
      const sock = createSocket("udp4");
      sock.on("message", (msg, rinfo) => this.onDatagram(msg, rinfo));
      const boundPort = await new Promise<number>((resolve, reject) => {
        const onErr = (err: Error) => { try { sock.close(); } catch { /* ignore */ } reject(err); };
        sock.once("error", onErr);
        sock.bind(this.opts.port ?? 0, host, () => { sock.off("error", onErr); resolve(sock.address().port); });
      });
      sock.on("error", (err) => this.opts.log?.(`udp direct error: ${err.message}`));
      return { sock, port: boundPort, host };
    };
    let bound: { sock: DgramSocket; port: number; host: string };
    try { bound = await bindOn(preferredHost); } catch (err) {
      if (this.stopped || this.startSeq !== seq) return 0;
      if (preferredHost === "0.0.0.0" || this.opts.host) throw err;
      bound = await bindOn("0.0.0.0");
    }
    if (this.stopped || this.startSeq !== seq) {
      await new Promise<void>((resolve) => { try { bound.sock.close(() => resolve()); } catch { resolve(); } });
      return 0;
    }
    this.sock = bound.sock; this.port = bound.port; this.boundHost = bound.host;
    this.tickTimer = setInterval(() => this.tick(), UDP_TICK_MS);
    this.tickTimer.unref?.();
    return bound.port;
  }

  getDiagnostics(): { port: number | null; boundHost: string | null; proxyTunActive: boolean; mappedExternalIp: string | null; reflexiveEndpoint: DirectUdpEndpoint | null; proxyExitSuspected: boolean; diagnosticNote: string | null } {
    const cls = classifyHostNetworkInterfaces();
    const mappedExternalIp = sanitizeDirectUdpEndpoints(this.opts.getPublicEndpoints?.())[0]?.host ?? null;
    const reflexive = this.cachedStunEp?.ep ?? null;
    const mismatch = Boolean(mappedExternalIp && reflexive && reflexive.host !== mappedExternalIp);
    const proxyExitSuspected = Boolean(mismatch || (cls.hasProxyTun && (!mappedExternalIp || !reflexive)));
    const diagnosticNote = mismatch ? "STUN 反射公网 IP 与路由器出口不一致，可能经过系统代理或海外出口"
      : cls.hasProxyTun ? "检测到本机存在代理/TUN 虚拟网卡，已优先绑定物理局域网网卡发起探测" : null;
    return { port: this.port, boundHost: this.boundHost, proxyTunActive: cls.hasProxyTun, mappedExternalIp, reflexiveEndpoint: reflexive, proxyExitSuspected, diagnosticNote };
  }

  issueOffer(deviceId: string, ticket: string, offerKey: Buffer, expiresAt: number): DirectUdpPunchOffer | undefined {
    if (!this.port) return undefined;
    const now = Date.now();
    for (const s of [...this.byToken.values()]) if (!s.peer && s.expiresAt <= now) this.destroySession(s);
    while (this.byToken.size >= UDP_MAX_SESSIONS) { const oldest = this.byToken.values().next().value; if (!oldest) break; this.destroySession(oldest); }
    const sessionToken = randomBytes(16).toString("hex"), sessionId = deriveUdpSessionId(sessionToken);
    const state: UdpSessionState = {
      sessionToken, sessionId, sessionIdHex: sessionId.toString("hex"), deviceId, ticket, key: deriveUdpSessionKey(offerKey, sessionToken),
      expiresAt, suite: UDP_CIPHER_CHACHA20, nonce: "", sendCounter: 1n, replay: new UdpReplayWindow(), peer: null,
      lastRxAt: now, lastKeepaliveAt: now, nextSendSeq: 0, nextRecvSeq: 0, inflight: new Map(),
      srttMs: 0, rttvarMs: 0, rtoMs: UDP_RTO_INITIAL_MS, lastAckSeq: 0, dupAckCount: 0,
      pendingQueue: [], pendingBytes: 0, bridgePaused: false, reorder: new Map(),
      punchTimers: [], tcpBridge: null, bridgeAuthChecked: false, bridgeLeadBuf: Buffer.alloc(0), closed: false,
    };
    this.byToken.set(sessionToken, state); this.bySid.set(state.sessionIdHex, state);
    const publicEndpoints = sanitizeDirectUdpEndpoints(this.opts.getPublicEndpoints?.());
    const stunUrls = normalizeStunUrlList(this.opts.getStunUrls?.());
    return { port: this.port, sessionToken, ...(publicEndpoints.length > 0 ? { publicEndpoints } : {}), ...(stunUrls.length > 0 ? { stunUrls } : {}) };
  }

  async handlePunchRpc(deviceId: string, params: DirectUdpPunchParams): Promise<DirectUdpPunchResult> {
    if (!this.port) throw new Error("udp direct transport is not running");
    const token = typeof params?.sessionToken === "string" ? params.sessionToken.trim() : "";
    const nonce = typeof params?.nonce === "string" ? params.nonce.trim() : "";
    const state = this.byToken.get(token);
    if (!state || state.closed || state.deviceId !== deviceId || state.expiresAt < Date.now()) throw new Error("invalid or expired UDP punch session");
    if (!NONCE_HEX_RE.test(nonce)) throw new Error("invalid UDP punch nonce");
    state.nonce = nonce;
    if (params.cipherSuite === UDP_CIPHER_AES256GCM || params.cipherSuite === UDP_CIPHER_CHACHA20) state.suite = params.cipherSuite;
    this.startPunchWaves(state, sanitizeDirectUdpEndpoints(params.viewerEndpoints), nonce);
    const known = sanitizeDirectUdpEndpoints(this.opts.getPublicEndpoints?.());
    if (known.length === 0) {
      const reflexive = await this.probeSelfStun();
      if (reflexive) known.push(reflexive);
    }
    return { accepted: true, hostPort: this.port, hostEndpoints: known, sessionToken: token, nonce };
  }

  private async probeSelfStun(): Promise<DirectUdpEndpoint | null> {
    if (!this.sock) return null;
    if (this.cachedStunEp && Date.now() < this.cachedStunEp.expiresAt) return this.cachedStunEp.ep;
    const urls = normalizeStunUrlList(this.opts.getStunUrls?.());
    if (urls.length === 0) return null;
    const txId = randomBytes(12), txHex = txId.toString("hex");
    const req = Buffer.alloc(STUN_HEADER_BYTES);
    req.writeUInt16BE(STUN_BINDING_REQ, 0); req.writeUInt32BE(STUN_MAGIC_COOKIE, 4); txId.copy(req, 8);
    return await new Promise<DirectUdpEndpoint | null>((resolve) => {
      let settled = false;
      const finish = (ep: DirectUdpEndpoint | null) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.pendingStun.delete(txHex);
        if (ep) this.cachedStunEp = { ep, expiresAt: Date.now() + STUN_CACHE_TTL_MS };
        resolve(ep);
      };
      const timer = setTimeout(() => finish(null), STUN_PROBE_TIMEOUT_MS); timer.unref?.();
      this.pendingStun.set(txHex, (ep) => finish(ep));
      for (const u of urls.slice(0, 3)) {
        const body = u.slice(5); if (body.startsWith("[")) continue;
        const idx = body.lastIndexOf(":"), host = idx >= 0 ? body.slice(0, idx) : body, port = idx >= 0 ? Number(body.slice(idx + 1)) : STUN_DEFAULT_PORT;
        if (!isValidDirectPort(port)) continue;
        const bindAddress = this.boundHost && this.boundHost !== "0.0.0.0" && this.boundHost !== "127.0.0.1" ? this.boundHost : undefined;
        void (/^\d+\.\d+\.\d+\.\d+$/.test(host) ? Promise.resolve(host) : resolveHostDirectUdpDns(host, { bindAddress, timeoutMs: STUN_DNS_BYPASS_TIMEOUT_MS })).then((ip) => {
          if (!settled && ip && this.sock) this.sock.send(req, port, ip, () => {});
        });
      }
    });
  }

  getLatchedPeer(sessionToken: string): DirectUdpEndpoint | null {
    const p = this.byToken.get(sessionToken)?.peer;
    return p ? { ...p } : null;
  }

  /** Returns total UDP queued + inflight bytes for the loopback `tcpBridge` connected from `localTcpPort`. */
  getBridgeBufferedBytes(localTcpPort: number): number | undefined {
    if (!Number.isInteger(localTcpPort) || localTcpPort <= 0) return undefined;
    for (const s of this.byToken.values()) {
      if (s.closed || !s.tcpBridge || s.tcpBridge.localPort !== localTcpPort) continue;
      let inflightBytes = 0;
      for (const e of s.inflight.values()) {
        inflightBytes += Math.max(0, e.chunk.length - UDP_DATA_SUBHEADER_BYTES);
      }
      return s.pendingBytes + inflightBytes;
    }
    return undefined;
  }

  sendData(sessionToken: string, bytes: Uint8Array): boolean {
    const s = this.byToken.get(sessionToken);
    if (!s || s.closed || !s.peer) return false;
    this.enqueueReliableData(s, Buffer.from(bytes));
    return true;
  }

  private startPunchWaves(state: UdpSessionState, targets: DirectUdpEndpoint[], nonce: string): void {
    for (const t of state.punchTimers) clearTimeout(t);
    state.punchTimers = [];
    if (targets.length === 0) return;
    const expanded: DirectUdpEndpoint[] = [], seen = new Set<string>();
    for (const ep of targets) {
      for (const p of isPublicRoutableIpv4(ep.host) ? computeSymmetricNatSprayPorts(ep.port) : [ep.port]) {
        const k = `${ep.host}:${p}`; if (!seen.has(k)) { seen.add(k); expanded.push({ host: ep.host, port: p }); }
      }
    }
    const payload = Buffer.from(nonce, "utf8"), deadlineAt = Date.now() + DIRECT_UDP_PUNCH_TOTAL_TIMEOUT_MS;
    const sendWave = () => {
      if (state.closed || state.peer || Date.now() > deadlineAt) return;
      for (const ep of expanded) this.sendPacket(state, ep, UDP_PKT_PUNCH, payload);
    };
    sendWave();
    for (let w = 1; w < DIRECT_UDP_PUNCH_WAVES; w += 1) {
      const delay = w * DIRECT_UDP_PUNCH_WAVE_INTERVAL_MS;
      if (delay >= DIRECT_UDP_PUNCH_TOTAL_TIMEOUT_MS) break;
      const t = setTimeout(sendWave, delay); t.unref?.(); state.punchTimers.push(t);
    }
  }

  private sendPacket(state: UdpSessionState, target: DirectUdpEndpoint, type: UdpPacketType, payload: Uint8Array): void {
    if (!this.sock || state.closed) return;
    const pkt = sealUdpPacket({ key: state.key, sessionId: state.sessionId, suite: state.suite, type, direction: UDP_DIR_HOST_TO_VIEWER, counter: state.sendCounter++, payload });
    this.sock.send(pkt, target.port, target.host, () => {});
  }

  private onDatagram(msg: Buffer, rinfo: RemoteInfo): void {
    if (this.pendingStun.size > 0 && msg.length >= 32 && msg.readUInt16BE(0) === STUN_BINDING_OK && msg.readUInt32BE(4) === STUN_MAGIC_COOKIE) {
      const cb = this.pendingStun.get(msg.subarray(8, 20).toString("hex"));
      if (cb) {
        const end = Math.min(msg.length, STUN_HEADER_BYTES + msg.readUInt16BE(2));
        for (let off = STUN_HEADER_BYTES; off + 4 <= end; ) {
          const type = msg.readUInt16BE(off), len = msg.readUInt16BE(off + 2), v = off + 4;
          if (type === STUN_ATTR_XOR_MAPPED && len === 8 && v + 8 <= end && msg[v + 1] === 1) {
            const port = (msg.readUInt16BE(v + 2) ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff;
            const ipInt = (msg.readUInt32BE(v + 4) ^ STUN_MAGIC_COOKIE) >>> 0;
            const host = `${ipInt >>> 24}.${(ipInt >>> 16) & 0xff}.${(ipInt >>> 8) & 0xff}.${ipInt & 0xff}`;
            if (isValidDirectPort(port) && !isFakeIpDirectHost(host) && !isLinkLocalDirectHost(host)) cb({ host, port });
            return;
          }
          off = v + ((len + 3) & ~3);
        }
      }
      return;
    }
    if (msg.length < UDP_P2P_HEADER_BYTES + UDP_P2P_TAG_BYTES) return;
    const state = this.bySid.get(msg.subarray(4, 12).toString("hex"));
    if (!state || state.closed) return;
    const opened = openUdpPacket(msg, state.key, state.sessionId, UDP_DIR_VIEWER_TO_HOST, state.replay);
    if (!opened) return; // tamper/replay/wrong-dir dropped silently before latching
    state.lastRxAt = Date.now(); state.suite = opened.suite;
    const latched: DirectUdpEndpoint = { host: rinfo.address, port: rinfo.port };
    state.peer = latched;
    for (const t of state.punchTimers) clearTimeout(t);
    state.punchTimers = [];

    if (opened.type === UDP_PKT_PUNCH) { this.sendPacket(state, latched, UDP_PKT_PUNCH_ACK, opened.payload); return; }
    if (opened.type === UDP_PKT_PUNCH_ACK) return;
    if (opened.type === UDP_PKT_KEEPALIVE) { this.sendPacket(state, latched, UDP_PKT_KEEPALIVE, opened.payload); return; }
    if (opened.type === UDP_PKT_CLOSE) { this.destroySession(state); return; }
    if (opened.type === UDP_PKT_ACK && opened.payload.length >= 4) { this.processAck(state, opened.payload.readUInt32BE(0)); return; }
    if (opened.type === UDP_PKT_DATA && opened.payload.length >= UDP_DATA_SUBHEADER_BYTES) {
      const seq = opened.payload.readUInt32BE(0), ackSeq = opened.payload.readUInt32BE(4);
      this.processAck(state, ackSeq);
      const chunk = opened.payload.subarray(UDP_DATA_SUBHEADER_BYTES);
      const delta = seqDiff32(seq, state.nextRecvSeq);
      if (delta >= 0 && delta < UDP_MAX_REORDER_CHUNKS && !state.reorder.has(seq)) state.reorder.set(seq, Buffer.from(chunk));
      while (state.reorder.has(state.nextRecvSeq)) {
        const nextChunk = state.reorder.get(state.nextRecvSeq)!;
        state.reorder.delete(state.nextRecvSeq);
        state.nextRecvSeq = (state.nextRecvSeq + 1) >>> 0;
        this.deliverOrderedData(state, nextChunk, latched);
      }
      const ackBuf = Buffer.alloc(4); ackBuf.writeUInt32BE(state.nextRecvSeq, 0);
      this.sendPacket(state, latched, UDP_PKT_ACK, ackBuf);
    }
  }

  private updateRto(state: UdpSessionState, sampleMs: number): void {
    const sample = Math.max(1, Math.min(UDP_RTO_MAX_MS, sampleMs));
    if (state.srttMs <= 0) {
      state.srttMs = sample;
      state.rttvarMs = sample / 2;
    } else {
      state.rttvarMs = 0.75 * state.rttvarMs + 0.25 * Math.abs(state.srttMs - sample);
      state.srttMs = 0.875 * state.srttMs + 0.125 * sample;
    }
    state.rtoMs = Math.max(UDP_RTO_MIN_MS, Math.min(UDP_RTO_MAX_MS, Math.round(state.srttMs + 4 * state.rttvarMs)));
  }

  private processAck(state: UdpSessionState, ackSeq: number): void {
    const now = Date.now();
    let ackedAny = false;
    let rttSampleMs: number | null = null;
    for (const [seq, entry] of [...state.inflight.entries()]) {
      if (seqLt32(seq, ackSeq)) {
        if (entry.rtxCount === 0) rttSampleMs = Math.max(1, now - entry.firstSentAt);
        state.inflight.delete(seq);
        ackedAny = true;
      }
    }
    if (ackedAny) {
      if (rttSampleMs !== null) this.updateRto(state, rttSampleMs);
      state.lastAckSeq = ackSeq;
      state.dupAckCount = 0;
    } else if (state.peer && state.inflight.has(ackSeq)) {
      if (ackSeq === state.lastAckSeq) state.dupAckCount += 1;
      else { state.lastAckSeq = ackSeq; state.dupAckCount = 1; }
      if (state.dupAckCount >= UDP_FAST_RTX_DUP_ACKS) {
        const missing = state.inflight.get(ackSeq);
        const cooldown = Math.max(UDP_FAST_RTX_MIN_COOLDOWN_MS, Math.round((state.srttMs || 80) * 0.75));
        if (missing && now - missing.lastFastRtxAt >= cooldown) {
          missing.lastFastRtxAt = now;
          missing.sentAt = now;
          missing.rtxCount += 1;
          state.dupAckCount = 0;
          this.sendPacket(state, state.peer, UDP_PKT_DATA, missing.chunk);
        }
      }
    }
    this.flushSendWindow(state);
    if (state.bridgePaused && state.inflight.size < UDP_MAX_INFLIGHT_WINDOW && state.pendingBytes === 0) {
      state.bridgePaused = false;
      state.tcpBridge?.resume();
    }
  }

  private flushSendWindow(state: UdpSessionState): void {
    if (!state.peer || state.closed) return;
    while (state.inflight.size < UDP_MAX_INFLIGHT_WINDOW && state.pendingQueue.length > 0) {
      const slice = state.pendingQueue.shift()!;
      state.pendingBytes = Math.max(0, state.pendingBytes - slice.length);
      const seq = state.nextSendSeq; state.nextSendSeq = (state.nextSendSeq + 1) >>> 0;
      const body = Buffer.alloc(UDP_DATA_SUBHEADER_BYTES + slice.length);
      body.writeUInt32BE(seq, 0); body.writeUInt32BE(state.nextRecvSeq, 4); slice.copy(body, UDP_DATA_SUBHEADER_BYTES);
      const now = Date.now();
      state.inflight.set(seq, { chunk: body, sentAt: now, firstSentAt: now, rtxCount: 0, lastFastRtxAt: 0 });
      this.sendPacket(state, state.peer, UDP_PKT_DATA, body);
    }
  }

  private enqueueReliableData(state: UdpSessionState, data: Buffer): void {
    if (!state.peer || state.closed) return;
    for (let off = 0; off < data.length; off += UDP_MAX_CHUNK_BYTES) {
      const slice = Buffer.from(data.subarray(off, Math.min(data.length, off + UDP_MAX_CHUNK_BYTES)));
      state.pendingQueue.push(slice);
      state.pendingBytes += slice.length;
    }
    if (state.pendingBytes > UDP_MAX_PENDING_QUEUE_BYTES) { this.destroySession(state); return; }
    this.flushSendWindow(state);
    if (state.tcpBridge && !state.bridgePaused && (state.inflight.size >= UDP_MAX_INFLIGHT_WINDOW || state.pendingBytes > 0)) {
      state.bridgePaused = true;
      state.tcpBridge.pause();
    }
  }

  private deliverOrderedData(state: UdpSessionState, chunk: Buffer, peer: DirectUdpEndpoint): void {
    if (this.opts.onAuthenticatedData) this.opts.onAuthenticatedData(state.sessionToken, chunk, peer);
    const bridgePort = this.opts.tcpBridgePort?.() ?? null;
    if (!bridgePort || !isValidDirectPort(bridgePort)) return;
    if (!state.bridgeAuthChecked) {
      state.bridgeLeadBuf = Buffer.concat([state.bridgeLeadBuf, chunk]);
      const expectedPrefix = `GET ${DIRECT_PATH}?ticket=${encodeURIComponent(state.ticket)} `;
      const leadText = state.bridgeLeadBuf.toString("latin1");
      if (leadText.length < expectedPrefix.length) { if (!expectedPrefix.startsWith(leadText)) this.destroySession(state); return; }
      if (!leadText.startsWith(expectedPrefix) || /[?&]local=1\b/i.test(leadText.split("\r\n")[0] ?? "")) { this.destroySession(state); return; }
      state.bridgeAuthChecked = true;
      const sock = tcpConnect({ host: "127.0.0.1", port: bridgePort });
      sock.setNoDelay(true); state.tcpBridge = sock;
      sock.on("data", (d: Buffer) => this.enqueueReliableData(state, d));
      sock.on("error", () => this.destroySession(state));
      sock.on("close", () => this.destroySession(state));
      const initial = state.bridgeLeadBuf; state.bridgeLeadBuf = Buffer.alloc(0);
      sock.write(initial);
      return;
    }
    state.tcpBridge?.write(chunk);
  }

  private tick(): void {
    const now = Date.now();
    for (const s of [...this.byToken.values()]) {
      if (s.closed) continue;
      if (!s.peer && s.expiresAt < now) { this.destroySession(s); continue; }
      if (s.peer && now - s.lastRxAt > DIRECT_UDP_IDLE_TIMEOUT_MS) { this.destroySession(s); continue; }
      if (s.peer) {
        let stalled = false;
        let rtxSent = 0;
        for (const e of s.inflight.values()) {
          if (now - e.firstSentAt >= UDP_STALL_UNACKED_TIMEOUT_MS) { stalled = true; break; }
          const effRto = Math.min(UDP_RTO_MAX_MS, s.rtoMs * (1 << Math.min(3, e.rtxCount)));
          if (now - e.sentAt >= effRto) {
            e.sentAt = now;
            e.rtxCount += 1;
            this.sendPacket(s, s.peer, UDP_PKT_DATA, e.chunk);
            if (++rtxSent >= UDP_MAX_RTX_PER_TICK) break;
          }
        }
        if (stalled) { this.destroySession(s); continue; }
        if (now - s.lastKeepaliveAt >= DIRECT_UDP_KEEPALIVE_MS) {
          s.lastKeepaliveAt = now;
          const ts = Buffer.alloc(8); ts.writeBigUInt64BE(BigInt(now), 0);
          this.sendPacket(s, s.peer, UDP_PKT_KEEPALIVE, ts);
        }
      }
    }
  }

  private destroySession(state: UdpSessionState): void {
    if (state.closed) return;
    state.closed = true;
    for (const t of state.punchTimers) clearTimeout(t);
    state.punchTimers = [];
    if (state.peer && this.sock) this.sendPacket(state, state.peer, UDP_PKT_CLOSE, Buffer.alloc(0));
    state.tcpBridge?.destroy(); state.tcpBridge = null;
    this.byToken.delete(state.sessionToken); this.bySid.delete(state.sessionIdHex);
  }

  /** Immediately tears down all active and pending UDP direct sessions owned by `deviceId`. */
  revokeDevice(deviceId: string): number {
    if (!deviceId) return 0;
    let count = 0;
    for (const s of [...this.byToken.values()]) {
      if (s.deviceId !== deviceId) continue;
      this.destroySession(s);
      count += 1;
    }
    return count;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.startSeq += 1;
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
    this.pendingStun.clear(); this.cachedStunEp = null;
    for (const s of [...this.byToken.values()]) this.destroySession(s);
    const sock = this.sock; this.sock = null; this.port = null; this.boundHost = null;
    if (!sock) return;
    await new Promise<void>((resolve) => { try { sock.close(() => resolve()); } catch { resolve(); } });
  }
}

/** Composes `RouterPortMapper` + `UdpDirectServer` cleanly for `Host` while keeping `host.ts` compact. */
export function createHostDirectP2pStack(opts: { getDirectTcpPort: () => number | null; log?: (msg: string) => void }): HostDirectP2pStack {
  let relayStunUrls: string[] = [];
  let portMap: RouterPortMapper | null = null;
  let stackSeq = 0;
  let stopped = false;
  const udp = new UdpDirectServer({
    tcpBridgePort: opts.getDirectTcpPort,
    getPublicEndpoints: () => { const m = portMap?.getMappedUdpEndpoint(); return m ? [m] : []; },
    getStunUrls: () => [...selectWebRtcStunUrls({ pool: "cn", ...(relayStunUrls.length > 0 ? { relayStunUrls } : {}) })],
    log: opts.log,
  });
  return {
    async start(directTcpPort: number): Promise<void> {
      stopped = false;
      const seq = ++stackSeq;
      let udpPort: number | undefined;
      try { const p = await udp.start(); if (p > 0) udpPort = p; } catch (e) { opts.log?.(`udp direct disabled: ${(e as Error).message}`); }
      if (stopped || stackSeq !== seq) { await udp.stop(); return; }
      const pm = new RouterPortMapper({ tcpPort: directTcpPort, udpPort, log: opts.log });
      portMap = pm;
      try { await pm.start(); } catch (e) { opts.log?.(`port-map skipped: ${(e as Error).message}`); }
      if (stopped || stackSeq !== seq) {
        if (portMap === pm) portMap = null;
        await Promise.allSettled([udp.stop(), pm.stop()]);
      }
    },
    async stop(): Promise<void> {
      stopped = true;
      stackSeq += 1;
      const pm = portMap;
      portMap = null;
      await Promise.allSettled([udp.stop(), pm?.stop() ?? Promise.resolve()]);
    },
    setRelayStunUrls(urls: readonly string[] | undefined): void { relayStunUrls = normalizeStunUrlList(urls); },
    getExtraEndpoints(): DirectEndpoint[] { return portMap?.getMappedEndpoints() ?? []; },
    issueUdpOffer(deviceId, ticket, key, expiresAt) { return udp.issueOffer(deviceId, ticket, key, expiresAt); },
    handleUdpPunch(deviceId, params) { return udp.handlePunchRpc(deviceId, params); },
    getBridgeBufferedBytes(localTcpPort: number) { return udp.getBridgeBufferedBytes(localTcpPort); },
    revokeDevice(deviceId: string) { return udp.revokeDevice(deviceId); },
  };
}
