/**
 * Direct links: a client on the same LAN (or mesh VPN such as NetBird/WireGuard/Tailscale) talks to
 * this computer without the relay, so calls, streams and files go as fast as the network between them.
 *
 * Nobody can open one without the relay's help: the phone asks the relay (which has authenticated it)
 * for `direct.offer`, gets a single-use ticket and a fresh 32-byte key, and must connect within a
 * minute. Every frame is sealed with that key (ChaCha20-Poly1305, counted nonces), so the network
 * between them sees neither content nor anything it could replay. A request without a live ticket is
 * refused before the WebSocket opens.
 *
 * The desktop app on THIS computer has a second, relay-free way in: hostd writes a random 32-byte
 * token to `hostd-direct.json` (0600, same model as `hostd-browser.json`) and accepts an HMAC proof
 * of it, with a fresh single-use nonce, only from a loopback TCP peer. A public relay flap then never
 * stops the desktop from reaching its own computer.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import {
  DIRECT_FROM_HOST,
  DIRECT_LOCAL_AUTH_LABEL,
  DIRECT_LOCAL_KEY_LABEL,
  DIRECT_PATH,
  DIRECT_PING_PATH,
  DirectCipher,
  sanitizeDirectEndpoints,
  type DirectAead,
  type DirectEndpoint,
  type DirectLocalBootstrapFile,
  type DirectOffer,
  type DirectUdpPunchOffer,
} from "@herdr-pocket/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { buildIpv6DirectEndpoints, diagnoseOsFirewall, type FirewallDiagnosticResult } from "./directIpv6.ts";

/** Maximum unredeemed single-use direct-link tickets retained in memory under reconnect storms. */
export const MAX_PENDING_TICKETS = 256;

/** RFC 8439 ChaCha20-Poly1305 from Node's crypto. */
export const nodeAead: DirectAead = {
  seal(key, nonce, plain) {
    const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  },
  open(key, nonce, sealed) {
    if (sealed.length < 16) return null;
    try {
      const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
      d.setAuthTag(sealed.subarray(sealed.length - 16));
      const plain = d.update(sealed.subarray(0, sealed.length - 16));
      // Authenticate before publishing any bytes. A stream cipher normally
      // has no buffered output to append after verification.
      const tail = d.final();
      return tail.length ? Buffer.concat([plain, tail]) : plain;
    } catch {
      return null;
    }
  },
};

export const DIRECT_PORT = 7421;
const TICKET_MS = 60_000;
const LOCAL_NONCE_RE = /^[0-9a-f]{32}$/;
const LOCAL_PROOF_RE = /^[0-9a-f]{64}$/;
const LOCAL_DEVICE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
/**
 * Maximum unique loopback nonces accepted under a single bootstrap token before rotating
 * `localToken` (and atomically republishing `hostd-direct.json`). Rotating instead of evicting
 * prevents FIFO replay windows at any scale while keeping memory strictly bounded.
 */
export const LOCAL_NONCE_ROTATE_THRESHOLD = 16_384;

/** True only for a loopback TCP peer (`127.0.0.0/8`, `::1`, IPv4-mapped loopback). */
export function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  const a = addr.trim().toLowerCase();
  if (a === "::1") return true;
  const bare = a.startsWith("::ffff:") ? a.slice(7) : a;
  return isIPv4(bare) && bare.startsWith("127.");
}

/** hex HMAC-SHA256(token, AUTH_LABEL + nonce): what a local client sends instead of the token. */
export function localDirectProof(tokenHex: string, nonceHex: string): string {
  return createHmac("sha256", Buffer.from(tokenHex, "hex")).update(`${DIRECT_LOCAL_AUTH_LABEL}${nonceHex}`).digest("hex");
}

/** The 32-byte ChaCha20-Poly1305 key of one local link: HMAC-SHA256(token, KEY_LABEL + nonce). */
export function localDirectKey(tokenHex: string, nonceHex: string): Buffer {
  return createHmac("sha256", Buffer.from(tokenHex, "hex")).update(`${DIRECT_LOCAL_KEY_LABEL}${nonceHex}`).digest();
}

/** Writes `file` atomically (temp + rename) with mode 0600. */
export function writeLocalBootstrapFile(path: string, file: DirectLocalBootstrapFile): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Host-side outbound queue depth telemetry returned in direct `pong` frames. */
export interface DirectQueueStats {
  /** Interactive control-channel buffered bytes (`hp-fast` / `hp-rpc`), excluding bulk queues. */
  bufferedBytes: number;
  /** Separate bulk-lane / bulk-channel queue depth so file transfers never trip interactive congestion gates. */
  bulkQueueBytes?: number;
  sctpOutboundChunks?: number;
  sctpSentChunks?: number;
  sctpFlightBytes?: number;
  dcQueueLen?: number;
  pendingPortalFrames?: number;
  droppedPortalFrames?: number;
  sentPortalFrames?: number;
}

/** One phone connected directly. */
export interface DirectPeer {
  /** Unique per link, so stream ids of two links (or of a link and the relay) never meet. */
  tag: string;
  deviceId: string;
  transportKind?: "ws" | "webrtc";
  send(frame: object): void;
  sendBinary?(bytes: Uint8Array): void;
  close(): void;
  bufferedBytes?(): number;
  queueStats?(): DirectQueueStats;
}

export interface DirectServerOptions {
  /** 0: any free port. Busy: any free port. */
  port?: number;
  /** This computer's device id (sent to the phone once the link opens). */
  hostId: () => string;
  onOpen?: (peer: DirectPeer) => void;
  onFrame: (peer: DirectPeer, frame: Record<string, unknown>) => void;
  onClose: (peer: DirectPeer) => void;
  onHttpRequest?: (req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>;
  log?: (msg: string) => void;
  /**
   * Where to publish the loopback bootstrap (`~/.config/herdr-pocket/hostd-direct.json` for the
   * daemon). Unset: the local token stays in memory only (tests, embedded hosts).
   */
  localBootstrapPath?: string | null;
  /** Optional extra direct TCP endpoints (e.g. router-mapped public ports). */
  extraEndpoints?: () => DirectEndpoint[];
  /** Optional native encrypted UDP hole-punch offer builder bound to this ticket/key. */
  udpOffer?: (deviceId: string, ticket: string, key: Buffer, expiresAt: number) => DirectUdpPunchOffer | undefined;
  /** Optional loopback UDP-bridge backlog reporter keyed by the bridge's local TCP source port. */
  bridgeBufferedBytes?: (remotePort: number) => number | undefined;
}

const MAX_DIRECT_ADDRS = 8;

const VIRTUAL_BRIDGE_INTERFACE_PREFIXES = [
  "bridge",
  "vmenet",
  "vmnet",
  "vboxnet",
  "docker",
  "br-",
  "virbr",
  "cni",
  "flannel",
  "podman",
  "kube",
  "awdl",
  "llw",
  "anpi",
  "veth",
] as const;

/** Apple SoftAP / Continuity AP virtual interfaces (e.g. `ap1`), without matching unrelated `app*` names. */
const APPLE_SOFTAP_INTERFACE_RE = /^ap\d+$/;

const PHYSICAL_NIC_INTERFACE_PREFIXES = [
  "en",
  "eth",
  "wlan",
  "wlp",
  "wlo",
  "wi-fi",
  "wifi",
  "ethernet",
] as const;

const VPN_INTERFACE_PREFIXES = [
  "wt",
  "netbird",
  "tailscale",
  "wg",
  "utun",
  "tun",
  "tap",
  "zt",
  "ipsec",
  "ppp",
] as const;

const DIRECT_VPN_MIN_QUOTA = 2;

const DIRECT_PRIORITY_PHYSICAL_LAN = 0;
const DIRECT_PRIORITY_GENERIC_LAN = 1;
const DIRECT_PRIORITY_VPN_PRIVATE = 2;
const DIRECT_PRIORITY_VPN_CGNAT = 3;
const DIRECT_PRIORITY_PHYSICAL_PUBLIC = 4;
const DIRECT_PRIORITY_OTHER = 5;
const DIRECT_PRIORITY_VIRTUAL_BRIDGE = 100;

const isPrivate = (a: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
const isVpn = (a: string) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a);

/**
 * True for virtual VM/container/Apple-peer bridge interfaces (`bridge100..103`, `vmenet*`,
 * `vmnet*`, `vboxnet*`, `docker*`, `br-*`, `virbr*`, `cni*`, `flannel*`, `podman*`, `kube*`,
 * `awdl*`, `llw*`, `anpi*`, `ap1`, `veth*`) that must never pollute direct LAN/WebRTC offers.
 * Physical NICs (`en*`, `eth*`, `wlan*`, `wi-fi*`) and real VPNs (`utun*`, `tailscale*`, `wg*`,
 * `tun*`, `tap*`) return `false`.
 */
export function isVirtualBridgeInterface(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  if (APPLE_SOFTAP_INTERFACE_RE.test(lower)) return true;
  return VIRTUAL_BRIDGE_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** True for physical Ethernet / Wi-Fi NIC names (`en*`, `eth*`, `wlan*`, `wlp*`, `wi-fi*`, etc.). */
export function isPhysicalLanInterface(name: string): boolean {
  if (isVirtualBridgeInterface(name)) return false;
  const lower = name.trim().toLowerCase();
  return PHYSICAL_NIC_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** True for loopback, unspecified, link-local (`169.254/16`, `fe80::/10`), or RFC 2544 fake-IP TUN (`198.18.0.0/15`). */
export function isNonRoutableDirectAddress(address: string): boolean {
  const raw = address.trim().toLowerCase();
  if (!raw) return true;
  const bare = raw.includes("%") ? raw.slice(0, raw.indexOf("%")) : raw;
  if (bare === "0.0.0.0" || bare === "::" || bare === "::0") return true;
  if (isLoopbackAddress(bare)) return true;
  if (bare.startsWith("169.254.") || bare.startsWith("198.18.") || bare.startsWith("198.19.")) return true;
  if (/^fe[89ab][0-9a-f]:/.test(bare)) return true;
  return false;
}

/**
 * Deterministic priority for direct-link and WebRTC ICE interface selection (lower is preferred):
 * physical LAN (`en0`/`eth0`/`wlan0`) < generic LAN < VPN private (`wt*`/`netbird*`/`utun*`/`wg*`) <
 * CGNAT VPN (`100.64.0.0/10`, NetBird/WireGuard/Tailscale) < physical public < other < virtual bridges.
 */
export function rankDirectInterfacePriority(name: string, address: string): number {
  if (isVirtualBridgeInterface(name)) return DIRECT_PRIORITY_VIRTUAL_BRIDGE;
  const lower = name.trim().toLowerCase();
  const physical = PHYSICAL_NIC_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
  const vpnIface = VPN_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
  if (isPrivate(address)) {
    if (physical) return DIRECT_PRIORITY_PHYSICAL_LAN;
    if (vpnIface) return DIRECT_PRIORITY_VPN_PRIVATE;
    return DIRECT_PRIORITY_GENERIC_LAN;
  }
  if (isVpn(address)) return DIRECT_PRIORITY_VPN_CGNAT;
  if (physical) return DIRECT_PRIORITY_PHYSICAL_PUBLIC;
  return DIRECT_PRIORITY_OTHER;
}

/**
 * Collects IP addresses assigned exclusively to virtual/VM/container bridge interfaces so
 * WebRTC ICE gathering and SDP sanitization can drop leaked virtual-bridge candidates without
 * affecting physical NIC or VPN addresses.
 */
export function collectVirtualBridgeAddresses(
  nets: NodeJS.Dict<Array<{ address: string; internal?: boolean }>> = networkInterfaces(),
): Set<string> {
  const nonVirtual = new Set<string>();
  const virtual = new Set<string>();
  for (const [name, entries] of Object.entries(nets)) {
    if (!entries) continue;
    const isVirt = isVirtualBridgeInterface(name);
    for (const entry of entries) {
      if (!entry?.address) continue;
      const bare = entry.address.trim().toLowerCase().split("%")[0] ?? "";
      if (!bare) continue;
      if (isVirt) virtual.add(bare);
      else if (!entry.internal) nonVirtual.add(bare);
    }
  }
  for (const ip of nonVirtual) virtual.delete(ip);
  return virtual;
}

function compareInterfaceNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function collectRankedDirectCandidates(
  nets = networkInterfaces(),
): Array<{ name: string; address: string; rank: number; isVpnEntry: boolean }> {
  const candidates: Array<{ name: string; address: string; rank: number; isVpnEntry: boolean }> = [];
  for (const [name, entries] of Object.entries(nets)) {
    if (!entries || isVirtualBridgeInterface(name)) continue;
    const lower = name.trim().toLowerCase();
    const vpnIface = VPN_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
    for (const n of entries) {
      if (
        !n ||
        !(n.family === "IPv4" || (n.family as unknown) === 4) ||
        n.internal ||
        isNonRoutableDirectAddress(n.address)
      ) {
        continue;
      }
      candidates.push({
        name,
        address: n.address,
        rank: rankDirectInterfacePriority(name, n.address),
        isVpnEntry: vpnIface || isVpn(n.address),
      });
    }
  }
  candidates.sort(
    (a, b) => a.rank - b.rank || compareInterfaceNames(a.name, b.name) || a.address.localeCompare(b.address),
  );
  const seen = new Set<string>();
  const unique: Array<{ name: string; address: string; rank: number; isVpnEntry: boolean }> = [];
  for (const c of candidates) {
    if (seen.has(c.address)) continue;
    seen.add(c.address);
    unique.push(c);
  }
  if (unique.length <= MAX_DIRECT_ADDRS) return unique;
  // Reserve VPN quota so hosts with 8+ LAN adapters never starve NetBird/WireGuard/CGNAT VPN endpoints.
  const vpnEntries = unique.filter((c) => c.isVpnEntry);
  const vpnReserve = Math.min(vpnEntries.length, Math.min(DIRECT_VPN_MIN_QUOTA, MAX_DIRECT_ADDRS - 1));
  const nonVpnBudget = MAX_DIRECT_ADDRS - vpnReserve;
  const picked = new Set<string>();
  const out: Array<{ name: string; address: string; rank: number; isVpnEntry: boolean }> = [];
  for (const c of unique) {
    if (out.length >= nonVpnBudget) break;
    if (c.isVpnEntry) continue;
    picked.add(c.address);
    out.push(c);
  }
  for (let i = 0; i < vpnReserve; i += 1) {
    const v = vpnEntries[i]!;
    if (!picked.has(v.address) && out.length < MAX_DIRECT_ADDRS) {
      picked.add(v.address);
      out.push(v);
    }
  }
  for (const c of unique) {
    if (out.length >= MAX_DIRECT_ADDRS) break;
    if (picked.has(c.address)) continue;
    picked.add(c.address);
    out.push(c);
  }
  out.sort((a, b) => a.rank - b.rank || compareInterfaceNames(a.name, b.name) || a.address.localeCompare(b.address));
  return out;
}

/** IPv4 addresses a client could reach this computer at: physical LAN first, with reserved VPN quota. */
export function directAddrs(nets = networkInterfaces()): string[] {
  return collectRankedDirectCandidates(nets).map((c) => c.address);
}

/** Typed direct endpoints preserving VPN interface classification even on RFC1918 mesh VPN subnets. */
export function directTypedEndpoints(port: number, nets = networkInterfaces()): DirectEndpoint[] {
  return collectRankedDirectCandidates(nets).map((c) => ({
    host: c.address,
    port,
    kind: c.isVpnEntry ? "vpn" : isPrivate(c.address) ? "lan" : "public",
  }));
}

export class DirectServer {
  port: number | null = null;
  private opts: DirectServerOptions;
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;
  private tickets = new Map<string, { deviceId: string; key: Buffer; expiresAt: number }>();
  private peers = new Map<WebSocket, DirectPeer>();
  private seq = 0;
  private beat: NodeJS.Timeout | null = null;
  private localToken: string | null = null;
  private usedLocalNonces = new Set<string>();

  constructor(opts: DirectServerOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
    const http = createServer((req, res) => {
      const reqPath = (() => {
        try {
          return new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        } catch {
          return "/";
        }
      })();
      if (reqPath === DIRECT_PING_PATH && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(200, {
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
          "Content-Type": "text/plain; charset=utf-8",
          "X-Pocket-Host": this.opts.hostId(),
        });
        res.end(req.method === "HEAD" ? undefined : "ok");
        return;
      }
      if (this.opts.onHttpRequest) {
        void Promise.resolve(this.opts.onHttpRequest(req, res))
          .then((handled) => {
            if (!handled && !res.writableEnded) {
              res.statusCode = 404;
              res.end();
            }
          })
          .catch(() => {
            if (!res.writableEnded) {
              res.statusCode = 500;
              res.end();
            }
          });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    http.on("upgrade", (req, socket, head) => this.upgrade(wss, req, socket, head));
    const listenOn = (port: number, host: string) =>
      new Promise<number>((resolve, reject) => {
        const onError = (e: Error) => {
          http.off("listening", onListening);
          reject(e);
        };
        const onListening = () => {
          http.off("error", onError);
          resolve((http.address() as { port: number }).port);
        };
        http.once("error", onError);
        http.once("listening", onListening);
        http.listen(port, host);
      });
    const listen = async (port: number) => {
      try {
        return await listenOn(port, "::");
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EADDRINUSE") throw e;
        return await listenOn(port, "0.0.0.0");
      }
    };
    const wanted = this.opts.port ?? DIRECT_PORT;
    try {
      this.port = await listen(wanted);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || wanted === 0) throw e;
      this.port = await listen(0);
    }
    http.on("error", (e) => this.opts.log?.(`direct links: ${(e as Error).message}`));
    this.http = http;
    this.wss = wss;
    // A phone that went away without closing (out of range, asleep) is dropped within a minute.
    const alive = new WeakSet<WebSocket>();
    this.beat = setInterval(() => {
      for (const ws of this.peers.keys()) {
        if (!alive.has(ws)) {
          ws.terminate();
          continue;
        }
        alive.delete(ws);
        ws.ping();
      }
      const now = Date.now();
      for (const [t, x] of this.tickets) if (x.expiresAt < now) this.tickets.delete(t);
    }, 45_000);
    this.beat.unref?.();
    wss.on("connection", (ws: WebSocket) => {
      alive.add(ws);
      ws.on("pong", () => alive.add(ws));
      ws.on("message", () => alive.add(ws));
    });
    this.localToken = randomBytes(32).toString("hex");
    this.usedLocalNonces.clear();
    this.publishLocalBootstrap();
    if (this.opts.log) {
      void this.diagnoseFirewall().then((diag) => {
        if (diag.blockingInbound || diag.stealthMode) {
          this.opts.log?.(`direct links: ${diag.summaryZh}；${diag.adviceZh}`);
        }
      }).catch(() => {});
    }
  }

  /** Runs non-destructive OS firewall diagnostics to surface inbound direct-connection blocks. */
  async diagnoseFirewall(): Promise<FirewallDiagnosticResult> {
    return await diagnoseOsFirewall();
  }

  /** The loopback token (tests only; production clients read the 0600 bootstrap file). */
  get localBootstrapToken(): string | null {
    return this.localToken;
  }

  /** (Re)writes `hostd-direct.json`, e.g. after the relay assigned this computer its device id. */
  publishLocalBootstrap(): void {
    const path = this.opts.localBootstrapPath;
    if (!path || !this.port || !this.localToken) return;
    const hostId = this.opts.hostId();
    if (!hostId) return;
    try {
      writeLocalBootstrapFile(path, { hostId, port: this.port, token: this.localToken, pid: process.pid, updatedAt: Date.now() });
    } catch (e) {
      this.opts.log?.(`direct links: cannot write local bootstrap: ${(e as Error).message}`);
    }
  }

  /** Removes the bootstrap file, but only if it is still ours (another hostd may have replaced it). */
  private removeLocalBootstrap(): void {
    const path = this.opts.localBootstrapPath;
    if (!path || !this.localToken) return;
    try {
      const cur = JSON.parse(readFileSync(path, "utf8")) as Partial<DirectLocalBootstrapFile>;
      if (cur.token === this.localToken) rmSync(path, { force: true });
    } catch {
      // already gone or unreadable
    }
  }

  /**
   * Rotates the per-process loopback bootstrap token once `usedLocalNonces` reaches capacity and
   * atomically republishes `hostd-direct.json`. Existing links keep their derived per-link AEAD
   * keys; all historical `(nonce, proof)` handshakes under the retired token become permanently
   * invalid without unbounded nonce memory growth.
   */
  private rotateLocalToken(): boolean {
    const prev = this.localToken;
    let next = randomBytes(32).toString("hex");
    while (next === prev) next = randomBytes(32).toString("hex");
    const path = this.opts.localBootstrapPath;
    if (path && this.port) {
      const hostId = this.opts.hostId();
      if (hostId) {
        try {
          writeLocalBootstrapFile(path, {
            hostId,
            port: this.port,
            token: next,
            pid: process.pid,
            updatedAt: Date.now(),
          });
        } catch (e) {
          this.opts.log?.(`direct links: cannot rotate local bootstrap: ${(e as Error).message}`);
          return false;
        }
      }
    }
    this.localToken = next;
    this.usedLocalNonces.clear();
    return true;
  }

  /**
   * Checks a loopback bootstrap handshake. Returns the link key and caller id, or null.
   * Never accepts a non-loopback peer, a reused nonce, or a malformed / wrong proof.
   */
  private verifyLocal(url: URL, remoteAddress: string | undefined): { deviceId: string; key: Buffer } | null {
    if (!this.localToken || !isLoopbackAddress(remoteAddress)) return null;
    if (this.usedLocalNonces.size >= LOCAL_NONCE_ROTATE_THRESHOLD && !this.rotateLocalToken()) {
      return null;
    }
    const nonce = (url.searchParams.get("nonce") ?? "").toLowerCase();
    const proof = (url.searchParams.get("proof") ?? "").toLowerCase();
    const deviceId = url.searchParams.get("device") ?? "";
    if (!LOCAL_NONCE_RE.test(nonce) || !LOCAL_PROOF_RE.test(proof) || !LOCAL_DEVICE_RE.test(deviceId)) return null;
    if (this.usedLocalNonces.has(nonce)) return null;
    const activeToken = this.localToken;
    const want = Buffer.from(localDirectProof(activeToken, nonce), "hex");
    const got = Buffer.from(proof, "hex");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    const key = localDirectKey(activeToken, nonce);
    this.usedLocalNonces.add(nonce);
    if (this.usedLocalNonces.size >= LOCAL_NONCE_ROTATE_THRESHOLD) {
      this.rotateLocalToken();
    }
    return { deviceId, key };
  }

  /** A ticket for `deviceId` (the caller the relay authenticated). */
  offer(deviceId: string, nets = networkInterfaces()): DirectOffer {
    if (!this.port) throw new Error("direct links are off");
    const now = Date.now();
    for (const [k, v] of this.tickets) {
      if (v.expiresAt <= now) this.tickets.delete(k);
    }
    while (this.tickets.size >= MAX_PENDING_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest === undefined) break;
      this.tickets.delete(oldest);
    }
    const ticket = randomBytes(16).toString("hex");
    const key = randomBytes(32);
    const expiresAt = now + TICKET_MS;
    this.tickets.set(ticket, { deviceId, key, expiresAt });
    const addrs = directAddrs(nets);
    const rawExtra = [
      ...directTypedEndpoints(this.port, nets),
      ...(this.opts.extraEndpoints?.() ?? []),
      ...buildIpv6DirectEndpoints(this.port, nets),
    ];
    const endpoints = sanitizeDirectEndpoints(rawExtra, addrs, this.port);
    const udpPunch = this.opts.udpOffer?.(deviceId, ticket, key, expiresAt);
    return {
      port: this.port,
      addrs,
      ticket,
      key: key.toString("base64"),
      expiresAt,
      ...(endpoints.length > 0 ? { endpoints } : {}),
      ...(udpPunch ? { udpPunch } : {}),
    };
  }

  /** Phones connected now (device ids). */
  connected(): string[] {
    return [...this.peers.values()].map((p) => p.deviceId);
  }

  private upgrade(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // A peer that resets mid-handshake must not take the daemon down (an unhandled socket error would).
    socket.on("error", () => socket.destroy());
    const tcp = socket as import("node:net").Socket;
    if (typeof tcp.setNoDelay === "function") tcp.setNoDelay(true);
    if (typeof tcp.setKeepAlive === "function") tcp.setKeepAlive(true, 15_000);
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://x");
    } catch {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const loopbackRemotePort = isLoopbackAddress(req.socket.remoteAddress) ? req.socket.remotePort : undefined;
    if (url.pathname === DIRECT_PATH && url.searchParams.get("local") === "1") {
      const local = this.verifyLocal(url, req.socket.remoteAddress);
      if (!local) {
        this.opts.log?.(`direct links: refused local bootstrap from ${isLoopbackAddress(req.socket.remoteAddress) ? "loopback" : "non-loopback"} peer`);
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
        this.accept(ws, local.deviceId, local.key, loopbackRemotePort);
      });
      return;
    }
    const ticket = url.searchParams.get("ticket") ?? "";
    const t = url.pathname === DIRECT_PATH ? this.tickets.get(ticket) : undefined;
    if (!t || t.expiresAt < Date.now()) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    this.tickets.delete(ticket);
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
      this.accept(ws, t.deviceId, t.key, loopbackRemotePort);
    });
  }

  private accept(ws: WebSocket, deviceId: string, key: Buffer, loopbackRemotePort?: number): void {
    const cipher = new DirectCipher(nodeAead, key, DIRECT_FROM_HOST);
    const readTotalBuffered = () => {
      const wsBuf = ws.readyState === WebSocket.OPEN ? ws.bufferedAmount : 0;
      const udpBuf =
        loopbackRemotePort !== undefined ? (this.opts.bridgeBufferedBytes?.(loopbackRemotePort) ?? 0) : 0;
      return wsBuf + udpBuf;
    };
    const peer: DirectPeer = {
      tag: `direct${++this.seq}:`,
      deviceId,
      transportKind: "ws",
      send: (frame) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(cipher.seal(JSON.stringify(frame)), { binary: true });
      },
      sendBinary: (bytes) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(cipher.sealBytes(bytes), { binary: true });
      },
      close: () => ws.close(),
      bufferedBytes: readTotalBuffered,
      queueStats: () => ({ bufferedBytes: readTotalBuffered() }),
    };
    // Allow concurrent direct sockets from multiple tabs/windows on the same viewer (cap 8).
    const sameDevicePeers: WebSocket[] = [];
    for (const [other, p] of this.peers) {
      if (p.deviceId === deviceId) sameDevicePeers.push(other);
    }
    while (sameDevicePeers.length >= 8) {
      const oldest = sameDevicePeers.shift();
      oldest?.close(4000, "replaced");
    }
    this.peers.set(ws, peer);
    this.opts.onOpen?.(peer);
    ws.on("message", (data, isBinary) => {
      // ws supplies a Buffer by default. The cipher consumes its exact view synchronously.
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      const text = isBinary && bytes instanceof Uint8Array ? cipher.open(bytes) : null;
      if (text === null) {
        // Not sealed with this link's key, or out of order: nothing more from this socket is trusted.
        ws.close(4003, "bad frame");
        return;
      }
      let frame: Record<string, unknown>;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        frame = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      this.opts.onFrame(peer, frame);
    });
    ws.on("close", () => {
      if (this.peers.get(ws) !== peer) return;
      this.peers.delete(ws);
      this.opts.onClose(peer);
    });
    ws.on("error", () => {
      /* close follows */
    });
    peer.send({ type: "welcome", device: this.opts.hostId() });
  }

  stop(): void {
    this.removeLocalBootstrap();
    this.localToken = null;
    this.usedLocalNonces.clear();
    if (this.beat) clearInterval(this.beat);
    for (const ws of this.peers.keys()) ws.terminate();
    this.peers.clear();
    this.tickets.clear();
    this.wss?.close();
    this.http?.closeIdleConnections?.();
    this.http?.closeAllConnections?.();
    this.http?.close();
    this.http = null;
    this.port = null;
  }
}
