import { BulkLane, extractWebRtcStreamId, shouldPinStreamToBulk, trackBulkStreamDc } from "./bulkLane.ts";
import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import {
  DIRECT_FROM_HOST,
  decodeBinaryPortalStreamFrame,
  WEBRTC_BIN_CHUNK_BYTES,
  WEBRTC_CHUNK_CHARS,
  WEBRTC_GET_CHANNEL,
  WEBRTC_GATHER_BUDGET_MS,
  WEBRTC_PORTAL_CHANNEL,
  WEBRTC_PUT_CHANNEL,
  WEBRTC_RPC_CHANNEL,
  WEBRTC_STUN_URLS_CN,
  normalizeStunUrl,
  normalizeStunUrlList,
  resolveDefaultWebRtcStunPool, selectWebRtcStunUrls,
  type WebRtcAnswerResult,
  type WebRtcOfferParams,
} from "@herdr-pocket/protocol";
import type { RTCDataChannel, RTCPeerConnection } from "werift";
import {
  collectVirtualBridgeAddresses,
  directAddrs,
  isNonRoutableDirectAddress,
  isPhysicalLanInterface,
  isVirtualBridgeInterface,
  rankDirectInterfacePriority,
  type DirectPeer,
  type DirectQueueStats,
} from "./direct.ts";
import { resolveAntiTunIceInterfaceAddresses } from "./webrtcAntiTun.ts";
import {
  HP_SCTP_INIT_CWND,
  HP_SCTP_NORMAL_BURST_CHUNKS,
  HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS,
  HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS,
  HP_SCTP_RTO_INITIAL_S,
  WEBRTC_BULK_CHANNEL,
  WEBRTC_FAST_CHANNEL,
  patchWeriftSctpInternals,
  type WeriftSctpInternals,
  type WeriftSctpTransportInternals,
} from "./webrtcSctpPatch.ts";
import {
  WEBRTC_DC_DRAIN_POLL_MS,
  WEBRTC_DC_MAX_WAIT_MS,
  WEBRTC_DC_PROGRESS_STALL_MS,
  WEBRTC_FILE_CHANNEL_IDLE_TIMEOUT_MS,
  WEBRTC_FILE_CHANNEL_OPEN_TIMEOUT_MS,
  createResettableChannelTimer,
  enableWeriftSctpPipelining,
  patchWeriftSctpTransport,
  resolveRemoteWebRtcChunkBytes,
  waitBufferedAmountBelow,
  type BufferedAmountWatchChannel,
  type WaitBufferedAmountOptions,
} from "./webrtcTransportPatch.ts";
import type { ChunkedPutManager, DirectUploadWriter } from "./put.ts";
import type { PortalFileTicketStore } from "./portal/p2pFiles.ts";

export {
  HP_SCTP_INIT_CWND,
  HP_SCTP_NORMAL_BURST_CHUNKS,
  HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS,
  HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS,
  WEBRTC_BULK_CHANNEL,
  WEBRTC_DC_DRAIN_POLL_MS,
  WEBRTC_DC_MAX_WAIT_MS,
  WEBRTC_DC_PROGRESS_STALL_MS,
  WEBRTC_FAST_CHANNEL,
  patchWeriftSctpInternals,
  patchWeriftSctpTransport,
  resolveRemoteWebRtcChunkBytes,
  waitBufferedAmountBelow,
  type BufferedAmountWatchChannel,
  type WaitBufferedAmountOptions,
};

let weriftMod: Promise<typeof import("werift")> | null = null;
function loadWerift(): Promise<typeof import("werift")> {
  return (weriftMod ??= import("werift"));
}

const DTLS_CERT_CACHE_TTL_MS = 12 * 60 * 60_000;
const DTLS_ECDSA_SIG = 3;
const DTLS_SHA256_HASH = 4;
let cachedDtlsKeysPromise: Promise<{ keys: unknown; expiresAt: number } | null> | null = null;

async function resolveCachedDtlsKeys(mod: typeof import("werift")): Promise<unknown | undefined> {
  const createCert = (mod as unknown as {
    createSelfSignedCertificate?: (sig: { signature: number; hash: number }) => Promise<unknown>;
  }).createSelfSignedCertificate;
  if (typeof createCert !== "function") return undefined;
  const now = Date.now();
  if (cachedDtlsKeysPromise) {
    const existing = await cachedDtlsKeysPromise.catch(() => null);
    if (existing && existing.expiresAt > now) return existing.keys;
  }
  const p = createCert({ signature: DTLS_ECDSA_SIG, hash: DTLS_SHA256_HASH })
    .then((keys) => ({ keys, expiresAt: Date.now() + DTLS_CERT_CACHE_TTL_MS }))
    .catch(() => null);
  cachedDtlsKeysPromise = p;
  const res = await p;
  if (!res && cachedDtlsKeysPromise === p) cachedDtlsKeysPromise = null;
  return res?.keys;
}

/** Max JSON reply length (128 KiB) eligible to reply over `hp-fast` ahead of `hp-bulk` media (e.g. 150+ entry `files.list`). */
export const WEBRTC_FAST_RPC_MAX_REPLY_CHARS = 128 * 1024;
/** Max JSON length (16 KiB) for terminal stream events routed on `hp-fast`. */
const WEBRTC_FAST_STREAM_EVENT_MAX_CHARS = 16 * 1024;
// Retain only stream IDs. An evicted ID merely gets another reliable image.
const MAX_RECENT_PORTAL_STREAMS = 128;
/** Hard WebRTC portal frame send-queue ceiling (< 128 KiB) preventing 500 KiB+ backlog from starving control RPCs. */
export const WEBRTC_PORTAL_QUEUE_BUDGET_BYTES = 128 * 1024;
/** High-water threshold (96 KiB) above which new motion frames coalesce in the latest-frame-wins slot instead of queuing onto SCTP. */
export const WEBRTC_PORTAL_MOTION_HIGH_WATER_BYTES = 96 * 1024;
/** High-water threshold (96 KiB) for reliable portal keyframes/PNGs when a channel is already saturated. */
export const WEBRTC_PORTAL_RELIABLE_HIGH_WATER_BYTES = 96 * 1024;
/** Low-water threshold (32 KiB) below which a coalesced latest-frame-wins portal frame flushes onto the DataChannel. */
export const WEBRTC_PORTAL_LOW_WATER_BYTES = 32 * 1024;
/** Poll cadence (ms, unref'd) to drain a single coalesced latest-frame-wins portal frame once SCTP drains. */
const WEBRTC_PORTAL_DRAIN_POLL_MS = 16;
/** Control-plane RPC methods always prioritized on `hp-fast` so heavy media streams never starve health/quota/session/ACK control traffic. */
export const WEBRTC_CONTROL_RPC_METHODS = new Set<string>([
  "host.info",
  "host.metrics",
  "host.quotas",
  "host.usage",
  "session.events",
  "portal.input",
  "terminal.input",
  "terminal.resize",
]);
const RPC_MAX_UTF8_BYTES = 44 * 1024;
const RPC_MAX_PARTIAL_BYTES = 32 * 1024 * 1024;
const RPC_MAX_TOTAL_PARTIAL_BYTES = 32 * 1024 * 1024;
const RPC_MAX_PARTIAL_ENTRIES = 16;
const RPC_PARTIAL_TTL_MS = 30_000;
const PEER_IDLE_TIMEOUT_MS = 90_000;
// The CN pool plus an optional relay-advertised STUN spans up to four active endpoints.
const MAX_STUN_PER_INTERFACE = 4;
const MAX_STUN_INTERFACES = 4;
// werift 0.22 starts at 50ms; four retransmissions span the full gather budget.
const STUN_RETRANSMISSIONS = 4;
const ICE_SRFLX_GRACE_MS = 120;
/** RFC 5245 §4.1.2.1 local-preference step (`1 << 8`) used to rank physical NICs ahead of VPNs. */
const ICE_LOCAL_PREF_STEP = 256;
const DC_HIGH_WATER = 512 * 1024;
const DC_LOW_WATER = 256 * 1024;

interface PartialRpcChunk {
  total: number;
  parts: Array<string | undefined>;
  received: number;
  bytes: number;
  expiresAt: number;
}

export interface WebRtcDirectServerOptions {
  hostId: () => string;
  onOpen?: (peer: DirectPeer) => void;
  onFrame: (peer: DirectPeer, frame: Record<string, unknown>) => void;
  onClose: (peer: DirectPeer) => void;
  chunkedPut: ChunkedPutManager;
  portalTickets: PortalFileTicketStore;
  iceServers?: Array<{ urls: string }>; relayStunUrls?: readonly string[]; iceUseIpv6?: boolean;
  log?: (level: "info" | "warn", kind: string, msg: string, data?: Record<string, unknown>) => void;
}
/** Native IPv6 ICE switch (defaults to `true` for zero-NAT direct savings; disable via option or `HERDR_WEBRTC_IPV6=0|false|off`). */
export function resolveWebRtcUseIpv6(explicit?: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof explicit === "boolean") return explicit;
  const raw = env.HERDR_WEBRTC_IPV6?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
}

/** Splits an outbound JSON string into SCTP-safe chunks when large or multibyte-dense. */
export function splitWebRtcRpcPayload(
  json: string,
  maxChars = WEBRTC_CHUNK_CHARS,
  maxBytes = RPC_MAX_UTF8_BYTES,
): string[] {
  const charLimit = Math.max(1, Math.floor(maxChars));
  const byteLimit = Math.max(1, Math.floor(maxBytes));
  if (json.length <= charLimit && Buffer.byteLength(json, "utf8") <= byteLimit) {
    return [json];
  }
  const parts: string[] = [];
  let start = 0;
  while (start < json.length) {
    const firstCode = json.charCodeAt(start);
    const minStep = firstCode >= 0xd800 && firstCode <= 0xdbff && start + 1 < json.length ? 2 : 1;
    let end = Math.min(json.length, start + Math.max(minStep, charLimit));
    // Avoid splitting inside a UTF-16 surrogate pair.
    if (end < json.length && end > start + minStep) {
      const code = json.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end > start + minStep && Buffer.byteLength(json.slice(start, end), "utf8") > byteLimit) {
      let lo = start + minStep;
      let hi = end;
      while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (Buffer.byteLength(json.slice(start, mid), "utf8") <= byteLimit) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      end = lo;
      if (end < json.length && end > start + minStep) {
        const code = json.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1;
      }
    }
    parts.push(json.slice(start, end));
    start = end;
  }
  return parts;
}

const SDP_CANDIDATE_LINE_RE = /^a=candidate:\S+\s+\d+\s+\S+\s+\d+\s+(\S+)\s+\d+(?:.*\styp\s+(\S+))?/;

function normalizeIceIp(ip: string): string {
  const trimmed = ip.trim().toLowerCase();
  const zoneIdx = trimmed.indexOf("%");
  return zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed;
}

function isAlwaysBlockedSdpCandidateIp(ip: string): boolean {
  const bare = normalizeIceIp(ip);
  if (!bare) return true;
  if (bare === "0.0.0.0" || bare === "::" || bare === "::0") return true;
  if (bare.startsWith("198.18.") || bare.startsWith("198.19.") || bare.startsWith("169.254.")) return true;
  if (/^f(?:e[89ab]|[cd][0-9a-f])[0-9a-f]:/.test(bare)) return true;
  return false;
}

/**
 * True when `(ip, ifaceName)` is a routable host address eligible for WebRTC ICE gathering
 * (not a virtual VM/container bridge, loopback, link-local, unspecified, or RFC 2544 fake-IP TUN).
 */
export function shouldAllowWebRtcIceAddress(ip: string, ifaceName?: string): boolean {
  if (ifaceName && isVirtualBridgeInterface(ifaceName)) return false;
  return !isNonRoutableDirectAddress(ip);
}

const TUN_VPN_IFACE_RE = /^(?:utun|tun|wg|tailscale)/i;

/**
 * True when the host currently exposes any TUN/VPN interface (`utun*`, `tun*`, `wg*`, `tailscale*`)
 * or RFC 2544 Fake-IP TUN address (`198.18.0.0/15`). On macOS/Linux hosts with active TUN/VPN
 * routing, pinning `werift`'s UDP socket to a single physical LAN IP (`en0`) can blackhole STUN
 * packets instead of letting the OS route them through the active tunnel via `0.0.0.0`.
 */
export function hasTunOrVpnInterface(
  ifaces: NodeJS.Dict<Array<{ address: string; family: string | number; internal: boolean }>> = networkInterfaces(),
): boolean {
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || entries.length === 0) continue;
    if (TUN_VPN_IFACE_RE.test(name)) return true;
    if (entries.some((entry) => entry && /^198\.(?:18|19)\./.test(entry.address.trim()))) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves `werift`'s `iceInterfaceAddresses` bind address. Returns `undefined` (`0.0.0.0`)
 * whenever a TUN/VPN interface is present or multiple routable addresses exist, so macOS/Linux
 * routes STUN cleanly through the active tunnel without blackholing on `en0`.
 */
export function selectSinglePhysicalIceInterfaceAddresses(
  ifaces: NodeJS.Dict<Array<{ address: string; family: string | number; internal: boolean }>> = networkInterfaces(),
): { udp4: string } | undefined {
  if (hasTunOrVpnInterface(ifaces)) return undefined;
  const hostAddrs = directAddrs(ifaces as ReturnType<typeof networkInterfaces>);
  const primaryUdp4 = selectWebRtcIceInterfaceAddresses(ifaces)?.udp4;
  if (
    hostAddrs.length === 1 &&
    primaryUdp4 !== undefined &&
    primaryUdp4 === hostAddrs[0] &&
    Object.entries(ifaces).some(
      ([name, entries]) =>
        isPhysicalLanInterface(name) &&
        entries?.some((entry) => !entry.internal && entry.address === primaryUdp4),
    )
  ) {
    return { udp4: primaryUdp4 };
  }
  return undefined;
}

/**
 * Selects the highest-priority physical/VPN IPv4 & IPv6 interface addresses compatible with
 * `werift`'s `iceInterfaceAddresses` (`{ udp4?: string; udp6?: string }`), excluding VM/container
 * virtual bridges (`bridge100..103`, `vmnet*`, `docker*`, etc.), loopback, link-local, and
 * RFC 2544 fake-IP TUN (`198.18.0.0/15`). Returns `undefined` when no usable non-virtual address
 * exists so callers fall back gracefully instead of passing `{}` to `werift`.
 */
export function selectWebRtcIceInterfaceAddresses(
  ifaces: NodeJS.Dict<Array<{ address: string; family: string | number; internal: boolean }>> = networkInterfaces(),
): { udp4?: string; udp6?: string } | undefined {
  const ipv4Candidates: Array<{ name: string; address: string; rank: number }> = [];
  const ipv6Candidates: Array<{ name: string; address: string; rank: number }> = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || isVirtualBridgeInterface(name)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal || !shouldAllowWebRtcIceAddress(entry.address, name)) continue;
      const addr = entry.address.trim().split("%")[0] ?? "";
      if (!addr) continue;
      const rank = rankDirectInterfacePriority(name, addr);
      if (entry.family === "IPv4" || entry.family === 4) {
        ipv4Candidates.push({ name, address: addr, rank });
      } else if (entry.family === "IPv6" || entry.family === 6) {
        ipv6Candidates.push({ name, address: addr, rank });
      }
    }
  }
  const byPriority = (
    a: { name: string; address: string; rank: number },
    b: { name: string; address: string; rank: number },
  ) =>
    a.rank - b.rank ||
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) ||
    a.address.localeCompare(b.address);
  ipv4Candidates.sort(byPriority);
  ipv6Candidates.sort(byPriority);
  const udp4 = ipv4Candidates[0]?.address;
  const udp6 = ipv6Candidates[0]?.address;
  if (!udp4 && !udp6) return undefined;
  return {
    ...(udp4 ? { udp4 } : {}),
    ...(udp6 ? { udp6 } : {}),
  };
}

/**
 * True when an SDP `a=candidate:` line should be retained: drops RFC 2544 fake-IP TUN, link-local,
 * unspecified, and (when `blockedHostIps` is provided) `typ host` candidates belonging to virtual
 * bridge interfaces, while always preserving `srflx` / `relay` / physical / VPN candidates.
 */
export function isAllowedWebRtcCandidateLine(
  line: string,
  blockedHostIps?: ReadonlySet<string>,
): boolean {
  const match = SDP_CANDIDATE_LINE_RE.exec(line);
  if (!match) return true;
  const ip = normalizeIceIp(match[1] ?? "");
  const candType = (match[2] ?? "").toLowerCase();
  if (isAlwaysBlockedSdpCandidateIp(ip)) return false;
  if (blockedHostIps && blockedHostIps.size > 0 && (candType === "host" || candType === "")) {
    if (blockedHostIps.has(ip)) return false;
  }
  return true;
}

/** Filters virtual/TUN/link-local candidate lines from an SDP blob and appends missing gathered lines. */
export function sanitizeWebRtcSdp(
  sdp: string,
  extraCandidates: string[] = [],
  blockedHostIps?: ReadonlySet<string>,
): string {
  const lines = sdp.split("\r\n");
  const seen = new Set<string>();
  const kept: string[] = [];
  let eocIndex = -1;

  for (const line of lines) {
    if (line.startsWith("a=candidate:")) {
      if (!isAllowedWebRtcCandidateLine(line, blockedHostIps)) {
        continue;
      }
      seen.add(line);
    }
    if (line === "a=end-of-candidates" && eocIndex < 0) {
      eocIndex = kept.length;
    }
    kept.push(line);
  }

  const additions = extraCandidates.filter((line) => {
    if (seen.has(line)) return false;
    if (!isAllowedWebRtcCandidateLine(line, blockedHostIps)) {
      return false;
    }
    seen.add(line);
    return true;
  });

  if (additions.length > 0) {
    if (eocIndex >= 0) kept.splice(eocIndex, 0, ...additions);
    else {
      const trailingEmpty = kept.length > 0 && kept[kept.length - 1] === "";
      if (trailingEmpty) kept.splice(kept.length - 1, 0, ...additions);
      else kept.push(...additions);
    }
  }
  return kept.join("\r\n");
}

function sendJson(dc: RTCDataChannel, payload: unknown): boolean {
  if (dc.readyState !== "open") return false;
  try {
    dc.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function maskIpForLog(host?: string): string | undefined {
  if (!host) return undefined;
  const h = host.trim();
  if (!h) return undefined;
  if (
    h === "127.0.0.1" ||
    h === "::1" ||
    h.startsWith("10.") ||
    h.startsWith("192.168.") ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(h) ||
    /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) ||
    /^198\.18\./.test(h)
  ) {
    return h;
  }
  const v4 = /^(\d+\.\d+)\.\d+\.\d+$/.exec(h);
  if (v4) return `${v4[1]}.x.x`;
  if (h.includes(":")) {
    const parts = h.split(":").slice(0, 2).join(":");
    return `${parts}:xxxx`;
  }
  return h;
}

/** High-water pending disk-write bytes (2 MiB) for `hp-put` before withholding SCTP `advertisedRwnd`. */
const PUT_RWND_PAUSE_BYTES = 2 * 1024 * 1024;

interface ActivePeer {
  peerId: string;
  deviceId: string;
  pc: RTCPeerConnection;
  rpcDc: RTCDataChannel | null;
  fastDc: RTCDataChannel | null;
  bulkDc: RTCDataChannel | null;
  portalDc: RTCDataChannel | null;
  peer: DirectPeer | null;
  fastRpcIds: Set<string>;
  remoteChunkBytes?: number;
  fileDisposers?: Set<() => void>;
  bulkLane?: BulkLane;
  dropBulkStream?: (streamId: string) => void;
  disposePortalBackpressure?: () => void;
  lastActiveAt: number;
  closed: boolean;
  cleanup: (reason?: string, graceful?: boolean) => void;
}

// Match the existing per-viewer limit and allow a reset exchange plus one
// retransmission. A lost reset must not pin a closed peer indefinitely.
const MAX_WEBRTC_PEERS_PER_DEVICE = 8;
const CHANNEL_CLOSE_BUDGET_MS = HP_SCTP_RTO_INITIAL_S * 1_000 * 3;

export class WebRtcDirectServer {
  private draining = new Set<() => void>();
  private opts: WebRtcDirectServerOptions; private iceUseIpv6: boolean; private relayStunUrls: string[] = [];
  private peers = new Map<string, ActivePeer>();
  private seq = 0;
  private sweeper: NodeJS.Timeout;
  private stopped = false;

  constructor(opts: WebRtcDirectServerOptions) {
    this.opts = opts; this.iceUseIpv6 = resolveWebRtcUseIpv6(opts.iceUseIpv6); this.setRelayStunUrls(opts.relayStunUrls);
    this.sweeper = setInterval(() => {
      const cutoff = Date.now() - PEER_IDLE_TIMEOUT_MS;
      for (const p of [...this.peers.values()]) if (p.lastActiveAt < cutoff) p.cleanup("idle timeout");
    }, 30_000);
    this.sweeper.unref?.();
  }

  setRelayStunUrls(urls?: readonly string[]): void { this.relayStunUrls = normalizeStunUrlList(urls); }

  resolveIceServers(reqPool?: "cn" | "global"): Array<{ urls: string }> {
    return this.opts.iceServers ?? selectWebRtcStunUrls({
      ...(reqPool ? { pool: reqPool } : {}),
      ...(this.relayStunUrls.length > 0 ? { relayStunUrls: this.relayStunUrls } : {}),
    }).map((urls) => ({ urls }));
  }

  connected(): string[] { return [...this.peers.values()].filter((p) => !p.closed).map((p) => p.deviceId); }

  /** Preloads `werift` and warms an ECDSA DTLS certificate so first `webrtc.offer` never blocks the event loop. */
  async prewarm(): Promise<void> {
    if (this.stopped) return;
    const mod = await loadWerift();
    if (this.stopped) return;
    await resolveCachedDtlsKeys(mod);
  }

  async acceptOffer(deviceId: string, params: WebRtcOfferParams): Promise<WebRtcAnswerResult> {
    if (this.stopped) throw new Error("direct links are off");
    if (!params || params.type !== "offer" || typeof params.sdp !== "string" || !params.sdp.includes("v=0")) {
      throw new Error("无效的 WebRTC SDP offer");
    }

    const peerId = `rtc-${randomBytes(8).toString("hex")}`;
    const reqPool = params.stunPool === "cn" || params.stunPool === "global" ? params.stunPool : undefined;
    const effectivePool: "cn" | "global" = reqPool ?? resolveDefaultWebRtcStunPool();
    const iceServers = this.resolveIceServers(reqPool);

    const nets = networkInterfaces();
    let hostAddrs = directAddrs(nets);
    const virtualBridgeIps = collectVirtualBridgeAddresses(nets);
    const enforcedVirtualBridgeIps = hostAddrs.length > 0 ? virtualBridgeIps : new Set<string>();
    const stunUrlList = [...new Set(iceServers.map((s) => normalizeStunUrl(s.urls)).filter((u): u is string => u !== null))].slice(0, MAX_STUN_PER_INTERFACE);
    const antiTun = await resolveAntiTunIceInterfaceAddresses({
      ifaces: nets, stunPool: effectivePool, stunUrls: stunUrlList,
      hasTunOrVpn: hasTunOrVpnInterface(nets), singlePhysicalFallback: selectSinglePhysicalIceInterfaceAddresses(nets),
    });
    if (this.stopped) throw new Error("direct links are off");
    if (antiTun.source === "anti_tun_physical" && antiTun.iceInterfaceAddresses?.udp4) {
      const boundIp = antiTun.iceInterfaceAddresses.udp4;
      hostAddrs = [boundIp, ...hostAddrs.filter((ip) => ip !== boundIp)];
    }

    const werift = await loadWerift();
    const { RTCPeerConnection: PeerConnection, parseIceServers, serverReflexiveCandidate } = werift;
    if (this.stopped) throw new Error("direct links are off");
    const dtlsKeys = await resolveCachedDtlsKeys(werift);
    if (this.stopped) throw new Error("direct links are off");
    const stunEndpoints = stunUrlList.flatMap((urls) => {
      const addr = parseIceServers([{ urls }]).stunServer;
      return addr && Number.isInteger(addr[1]) ? [addr] : [];
    });
    const pc = new PeerConnection({
      iceServers: iceServers.map((s) => ({ ...s, urls: normalizeStunUrl(s.urls) ?? s.urls })),
      iceInterfaceAddresses: antiTun.iceInterfaceAddresses,
      iceAdditionalHostAddresses: hostAddrs.length > 0 ? hostAddrs : undefined,
      ...(dtlsKeys ? { dtls: { keys: dtlsKeys as never } } : {}),
      iceFilterCandidatePair: (pair) => {
        const localCand = pair.localCandidate;
        if (localCand) {
          const localIp = normalizeIceIp(localCand.host);
          if (isAlwaysBlockedSdpCandidateIp(localIp)) return false;
          if (enforcedVirtualBridgeIps.size > 0) {
            if (localCand.type === "host" && enforcedVirtualBridgeIps.has(localIp)) return false;
            if (localCand.relatedAddress && enforcedVirtualBridgeIps.has(normalizeIceIp(localCand.relatedAddress))) {
              return false;
            }
          }
        }
        const remoteCand = pair.remoteCandidate;
        if (remoteCand && isAlwaysBlockedSdpCandidateIp(remoteCand.host)) {
          return false;
        }
        return true;
      },
      iceUseIpv4: true,
      iceUseIpv6: this.iceUseIpv6,
    });

    const summarizeSelectedPair = (): Record<string, unknown> | undefined => {
      try {
        const iceConn = (pc as unknown as {
          sctpTransport?: { dtlsTransport?: { iceTransport?: { connection?: { nominated?: { localCandidate?: { type?: string; host?: string; port?: number }; remoteCandidate?: { type?: string; host?: string; port?: number } } } } } };
        }).sctpTransport?.dtlsTransport?.iceTransport?.connection;
        const pair = iceConn?.nominated;
        if (!pair) return undefined;
        const localMasked = maskIpForLog(pair.localCandidate?.host);
        const remoteMasked = maskIpForLog(pair.remoteCandidate?.host);
        return {
          localType: pair.localCandidate?.type,
          localAddr: localMasked ? `${localMasked}:${pair.localCandidate?.port ?? 0}` : undefined,
          remoteType: pair.remoteCandidate?.type,
          remoteAddr: remoteMasked ? `${remoteMasked}:${pair.remoteCandidate?.port ?? 0}` : undefined,
        };
      } catch {
        return undefined;
      }
    };

    const active: ActivePeer = {
      peerId,
      deviceId,
      pc,
      rpcDc: null,
      fastDc: null,
      bulkDc: null,
      portalDc: null,
      peer: null,
      fastRpcIds: new Set<string>(),
      remoteChunkBytes: resolveRemoteWebRtcChunkBytes(params.sdp, WEBRTC_BIN_CHUNK_BYTES),
      fileDisposers: new Set<() => void>(),
      lastActiveAt: Date.now(),
      closed: false,
      cleanup: () => {},
    };
    const touch = () => {
      active.lastActiveAt = Date.now();
    };

    let rpcPeer: DirectPeer | null = null;
    let openedEmitted = false;
    let closedEmitted = false;

    const cleanup = (reason?: string, graceful = false) => {
      if (active.closed) return;
      active.closed = true;
      const sctp = (pc as unknown as { sctpTransport?: { sctp?: WeriftSctpInternals } }).sctpTransport?.sctp;
      if (sctp) sctp.__hpOnBulkResume = undefined;
      for (const dispose of [...(active.fileDisposers ?? [])]) {
        try { dispose(); } catch { /* ignore */ }
      }
      active.fileDisposers?.clear();
      active.disposePortalBackpressure?.();
      active.bulkLane?.close();
      this.peers.delete(peerId);
      if (openedEmitted && !closedEmitted && rpcPeer) {
        closedEmitted = true;
        this.opts.onClose(rpcPeer);
      }
      if (reason) {
        const pair = summarizeSelectedPair();
        this.opts.log?.("info", "direct", `webrtc peer closed ${deviceId} (${peerId}): ${reason}`, pair);
      }
      if (graceful && !this.stopped && active.rpcDc?.readyState === "open") {
        this.drainControlChannel(pc, active.rpcDc);
      } else {
        void pc.close().catch(() => {});
      }
    };
    active.cleanup = cleanup;

    // Limit total concurrent WebRTC peers per device (cap 8).
    const sameDev = [...this.peers.values()].filter((p) => p.deviceId === deviceId && !p.closed);
    while (sameDev.length >= MAX_WEBRTC_PEERS_PER_DEVICE) {
      const oldest = sameDev.shift();
      oldest?.cleanup("replaced");
    }
    this.peers.set(peerId, active);

    pc.connectionStateChange.subscribe((state) => {
      touch();
      if (state === "closed" || state === "failed") {
        cleanup(`connection ${state}`);
      }
    });

    pc.iceConnectionStateChange.subscribe((state) => {
      if (state === "failed" || state === "closed") {
        cleanup(`ice ${state}`);
      }
    });

    pc.onDataChannel.subscribe((dc) => {
      if (active.closed) return;
      touch();
      enableWeriftSctpPipelining(pc, (msg) => this.opts.log?.("warn", "webrtc", msg));
      if (
        dc.label === WEBRTC_RPC_CHANNEL ||
        dc.label === WEBRTC_FAST_CHANNEL ||
        dc.label === WEBRTC_BULK_CHANNEL
      ) {
        const lane =
          dc.label === WEBRTC_FAST_CHANNEL
            ? "fast"
            : dc.label === WEBRTC_BULK_CHANNEL
              ? "bulk"
              : "rpc";
        if (lane === "fast" && typeof dc.id === "number") {
          const sctp = (pc as unknown as { sctpTransport?: { sctp?: WeriftSctpInternals } }).sctpTransport?.sctp;
          if (sctp) (sctp.__hpFastStreamIds ??= new Set<number>()).add(dc.id);
        }
        this.attachControlChannel(active, dc, lane, touch, (peer) => {
          rpcPeer = peer;
          if (!openedEmitted) {
            openedEmitted = true;
            const pair = summarizeSelectedPair();
            this.opts.log?.("info", "direct", `webrtc rpc opened ${deviceId} (${peerId})`, pair);
            this.opts.onOpen?.(peer);
          }
        }, () => {
          cleanup("rpc channel closed");
        });
      } else if (dc.label === WEBRTC_PORTAL_CHANNEL) {
        active.portalDc = dc;
        dc.stateChanged.subscribe((state) => {
          if (state === "closed" || state === "closing") {
            if (active.portalDc === dc) active.portalDc = null;
          }
        });
        dc.onMessage.subscribe(() => {
          touch();
        });
      } else if (dc.label === WEBRTC_PUT_CHANNEL) {
        this.attachPutChannel(dc, touch, active);
      } else if (dc.label === WEBRTC_GET_CHANNEL) {
        this.attachGetChannel(dc, touch, active);
      }
    });

    const gatheredCandidates: string[] = [];
    let resolvedSrflx = false;
    let resolveWait: (() => void) | null = null;
    const waitDone = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    let srflxTimer: NodeJS.Timeout | null = null;

    pc.onIceCandidate.subscribe((cand) => {
      if (!cand) {
        resolveWait?.();
        return;
      }
      const line = cand.candidate.startsWith("a=") ? cand.candidate : `a=${cand.candidate}`;
      if (!isAllowedWebRtcCandidateLine(line, enforcedVirtualBridgeIps)) {
        return;
      }
      gatheredCandidates.push(line);
      if (!resolvedSrflx && /\styp\s+srflx\b/.test(line)) {
        resolvedSrflx = true;
        srflxTimer = setTimeout(() => resolveWait?.(), ICE_SRFLX_GRACE_MS);
        srflxTimer.unref?.();
      }
    });

    interface WeriftIceCandidateInternals {
      host?: string;
      type?: string;
      priority?: number;
      relatedAddress?: string;
    }
    type StunProtocol = Parameters<typeof serverReflexiveCandidate>[0];
    interface WeriftIceConnectionInternals {
      protocols?: StunProtocol[];
      __hpIceFiltered?: boolean;
      stunServer?: unknown;
      getCandidatePromises?: (addresses: string[], timeout?: number) => unknown[];
      appendLocalCandidate?: (candidate: WeriftIceCandidateInternals) => void;
    }

    const hostOrder = new Map(hostAddrs.map((ip, idx) => [normalizeIceIp(ip), idx]));
    const clearDefaultStun = stunUrlList.length === 0;
    const patchIceConnections = (): void => {
      const pcInternal = pc as unknown as {
        iceTransports?: Array<{ connection?: WeriftIceConnectionInternals }>;
        sctpTransport?: { dtlsTransport?: { iceTransport?: { connection?: WeriftIceConnectionInternals } } };
      };
      const conns = new Set<WeriftIceConnectionInternals>();
      for (const tr of pcInternal.iceTransports ?? []) {
        if (tr?.connection) conns.add(tr.connection);
      }
      const sctpIce = pcInternal.sctpTransport?.dtlsTransport?.iceTransport?.connection;
      if (sctpIce) conns.add(sctpIce);

      for (const conn of conns) {
        // werift's ICE Connection falls back to `["stun.l.google.com", 19302]` whenever `iceServers`
        // has no `stun:` entry (including explicit `iceServers: []`). Clear it before gathering so
        // host-only / non-STUN peers never leak overseas Google STUN traffic or stall ICE gathering.
        if (clearDefaultStun) {
          conn.stunServer = undefined;
        }
        if (conn.__hpIceFiltered) continue;
        conn.__hpIceFiltered = true;

        // werift's `getHostAddresses()` only ignores `ipsec/tun/utun/tap/vmnet/veth` and still
        // enumerates macOS/Linux VM/container bridges (`bridge100..103`, `vmenet*`, `docker*`, etc.)
        // alphabetically ahead of `en0`. Filter and rank addresses before UDP bind & STUN queries.
        if (typeof conn.getCandidatePromises === "function") {
          const origGetCandidates = conn.getCandidatePromises.bind(conn);
          conn.getCandidatePromises = (addresses: string[], timeout?: number) => {
            const clean = addresses.filter((ip) => {
              const norm = normalizeIceIp(ip);
              if (!shouldAllowWebRtcIceAddress(norm)) return false;
              if (enforcedVirtualBridgeIps.has(norm)) return false;
              return true;
            });
            const selected = clean.length > 0 ? [...new Set(clean)] : addresses;
            if (clean.length > 0 && hostOrder.size > 0) {
              const fallbackRank = hostOrder.size + 1;
              selected.sort(
                (a, b) =>
                  (hostOrder.get(normalizeIceIp(a)) ?? fallbackRank) -
                  (hostOrder.get(normalizeIceIp(b)) ?? fallbackRank),
              );
            }
            // werift 0.22 parses only the FIRST STUN URL and defers ICE checks
            // until every gathering promise settles. Run the configured pool
            // on the same bound sockets, accepting the first valid mapping per
            // interface. Do not alter TURN or the explicit host-only path.
            if (!stunEndpoints.length || !conn.protocols || !conn.appendLocalCandidate) {
              return origGetCandidates(selected, timeout);
            }
            const savedStun = conn.stunServer;
            conn.stunServer = undefined;
            let local: unknown[];
            try {
              local = origGetCandidates(selected, timeout);
            } finally {
              conn.stunServer = savedStun;
            }
            const mapped = local.slice(0, MAX_STUN_INTERFACES).map(async pending => {
              const host = await pending as WeriftIceCandidateInternals | undefined;
              if (!host || host.type !== "host" || active.closed) return;
              const socket = conn.protocols?.find(p => p.localCandidate === host);
              if (!socket) return;
              const txIds = new Set<string>();
              const cancelPendingStun = (): void => {
                const txMap = (socket as unknown as { transactions?: Record<string, { cancel?: () => void }> }).transactions;
                if (txMap) {
                  for (const id of txIds) {
                    try { txMap[id]?.cancel?.(); } catch { /* ignore */ }
                    delete txMap[id];
                  }
                }
                txIds.clear();
              };
              const bounded: StunProtocol = Object.create(socket);
              bounded.request = (request, addr, key) => {
                const txId = (request as { transactionIdHex?: string })?.transactionIdHex;
                if (txId) txIds.add(txId);
                return socket.request(request, addr, key, STUN_RETRANSMISSIONS).finally(() => {
                  if (txId) txIds.delete(txId);
                });
              };
              const candidates = stunEndpoints.map(async addr => {
                const mapped = await serverReflexiveCandidate(bounded, addr);
                if (!mapped || isAlwaysBlockedSdpCandidateIp(mapped.host)) throw new Error("no STUN mapping");
                return mapped;
              });
              const anyWinner = Promise.any(candidates).catch(() => undefined);
              void waitDone.then(cancelPendingStun);
              let winner: WeriftIceCandidateInternals | undefined;
              try {
                winner = await Promise.race([anyWinner, waitDone.then(() => undefined)]);
              } finally {
                cancelPendingStun();
              }
              if (!winner || active.closed) return;
              conn.appendLocalCandidate?.(winner);
              return winner;
            });
            // Avoid blocking DTLS/SCTP on an unreachable secondary NIC once
            // the answer has enough candidates to send. Empty ICE never enters.
            return [...local, Promise.race([Promise.allSettled(mapped), waitDone])];
          };
        }

        if (typeof conn.appendLocalCandidate === "function") {
          const origAppend = conn.appendLocalCandidate.bind(conn);
          conn.appendLocalCandidate = (candidate: WeriftIceCandidateInternals) => {
            if (candidate) {
              const candHost = normalizeIceIp(candidate.host ?? "");
              const candType = (candidate.type ?? "").toLowerCase();
              if (isAlwaysBlockedSdpCandidateIp(candHost)) return;
              if (candType === "host" && enforcedVirtualBridgeIps.has(candHost)) return;
              const baseIp =
                candType === "srflx" && candidate.relatedAddress
                  ? normalizeIceIp(candidate.relatedAddress)
                  : candHost;
              const rankIdx = hostOrder.get(baseIp);
              if (rankIdx !== undefined && rankIdx > 0 && typeof candidate.priority === "number") {
                candidate.priority = Math.max(1, candidate.priority - rankIdx * ICE_LOCAL_PREF_STEP);
              }
            }
            origAppend(candidate);
          };
        }
      }
    };

    try {
      const gatherStarted = performance.now();
      const sanitizedOfferSdp = sanitizeWebRtcSdp(params.sdp);
      await pc.setRemoteDescription({ type: "offer", sdp: sanitizedOfferSdp });
      enableWeriftSctpPipelining(pc, (msg) => this.opts.log?.("warn", "webrtc", msg));
      patchIceConnections();
      const answer = await pc.createAnswer();
      patchIceConnections();
      const setLocalPromise = pc.setLocalDescription(answer);
      enableWeriftSctpPipelining(pc, (msg) => this.opts.log?.("warn", "webrtc", msg));

      let timeoutTimer: NodeJS.Timeout | null = null;
      await Promise.race([
        setLocalPromise,
        waitDone,
        new Promise<void>((resolve) => {
          timeoutTimer = setTimeout(() => { resolveWait?.(); resolve(); }, WEBRTC_GATHER_BUDGET_MS);
          timeoutTimer.unref?.();
        }),
      ]);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (srflxTimer) clearTimeout(srflxTimer);
      (resolveWait as (() => void) | null)?.();

      const rawSdp = pc.localDescription?.sdp ?? answer.sdp;
      const finalSdp = sanitizeWebRtcSdp(rawSdp, gatheredCandidates, enforcedVirtualBridgeIps);
      this.opts.log?.("info", "direct", `webrtc offer accepted for ${deviceId} (${peerId})`, {
        fromFlag: DIRECT_FROM_HOST,
        candidates: gatheredCandidates.length,
        hasSrflx: resolvedSrflx,
        remoteCandidates: sanitizedOfferSdp.match(/^a=candidate:/gm)?.length ?? 0,
        remoteHasSrflx: /\styp\s+srflx\b/.test(sanitizedOfferSdp),
        gatherMs: Math.round(performance.now() - gatherStarted),
        stunCount: stunEndpoints.length,
        iceBindSource: antiTun.source,
        pool: this.opts.iceServers ? "configured" : reqPool ?? "auto",
      });
      return { peerId, type: "answer", sdp: finalSdp };
    } catch (err) {
      cleanup(`offer error: ${(err as Error).message}`);
      throw err;
    }
  }

  private ensureControlPeer(active: ActivePeer, onDone: () => void): DirectPeer {
    if (active.peer) return active.peer;
    const tag = `webrtc${++this.seq}:`;
    let binSeq = 0;
    const seenPortals = new Set<string>();
    const pendingPortalFrames = new Map<string, { bytes: Uint8Array; reliable: boolean; seq: number }>();
    let droppedPortalFrames = 0;
    let sentPortalFrames = 0;
    let portalDrainTimer: NodeJS.Timeout | null = null;
    const portalLowSubs = new WeakSet<RTCDataChannel>();
    const bulkLane = new BulkLane(RPC_MAX_TOTAL_PARTIAL_BYTES, () =>
      active.cleanup("bulk send budget exceeded or stalled", true),
    );
    const bulkStreamDcs = new Map<string, RTCDataChannel>();
    active.bulkLane = bulkLane;
    active.dropBulkStream = (streamId: string) => {
      bulkStreamDcs.delete(streamId);
      bulkLane.dropStream(streamId);
    };

    const clearPortalBackpressure = () => {
      pendingPortalFrames.clear();
      bulkStreamDcs.clear();
      const sctp = (active.pc as unknown as { sctpTransport?: { sctp?: WeriftSctpInternals } }).sctpTransport?.sctp;
      if (sctp) sctp.__hpOnBulkResume = undefined;
      if (portalDrainTimer) { clearInterval(portalDrainTimer); portalDrainTimer = null; }
    };
    active.disposePortalBackpressure = clearPortalBackpressure;

    const pickOpen = (...dcs: Array<RTCDataChannel | null>): RTCDataChannel | null =>
      dcs.find((candidate): candidate is RTCDataChannel => Boolean(candidate && candidate.readyState === "open")) ?? null;

    const resolvePortalTargetDc = (reliable: boolean): RTCDataChannel | null => {
      const portal = active.portalDc;
      const reliableMedia =
        portal?.readyState === "open" &&
        portal.ordered === false &&
        portal.maxRetransmits == null &&
        portal.maxPacketLifeTime == null;
      return reliable && !reliableMedia
        ? pickOpen(active.bulkDc, active.rpcDc)
        : pickOpen(portal, active.bulkDc, active.rpcDc);
    };

    const writeBinaryToDc = (targetDc: RTCDataChannel, bytes: Uint8Array, streamId?: string, reliable?: boolean): boolean => {
      if (reliable && streamId) {
        seenPortals.add(streamId);
        if (seenPortals.size > MAX_RECENT_PORTAL_STREAMS) seenPortals.delete(seenPortals.values().next().value!);
      }
      const chunkCap = Math.max(4096, Math.min(WEBRTC_BIN_CHUNK_BYTES, (active.remoteChunkBytes ?? WEBRTC_BIN_CHUNK_BYTES) - 16));
      try {
        if (bytes.byteLength <= chunkCap) {
          const pkt = Buffer.allocUnsafe(4 + bytes.byteLength);
          pkt[0] = 0x50;
          pkt[1] = 0x4b;
          pkt[2] = 0x42;
          pkt[3] = 0x31; // "PKB1"
          Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).copy(pkt, 4);
          targetDc.send(pkt);
          sentPortalFrames += 1;
          return true;
        }
        const total = Math.ceil(bytes.byteLength / chunkCap);
        if (total > 65535) return false;
        const msgSeq = (++binSeq) >>> 0;
        const src = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let idx = 0; idx < total; idx++) {
          const start = idx * chunkCap;
          const end = Math.min(bytes.byteLength, start + chunkCap);
          const sliceLen = end - start;
          const pkt = Buffer.allocUnsafe(12 + sliceLen);
          pkt[0] = 0x50;
          pkt[1] = 0x4b;
          pkt[2] = 0x43;
          pkt[3] = 0x31; // "PKC1"
          pkt.writeUInt32BE(msgSeq, 4);
          pkt.writeUInt16BE(idx, 8);
          pkt.writeUInt16BE(total, 10);
          src.copy(pkt, 12, start, end);
          targetDc.send(pkt);
        }
        sentPortalFrames += 1;
        return true;
      } catch {
        if (targetDc === active.rpcDc) onDone();
        return false;
      }
    };

    const drainPendingPortalFrames = () => {
      if (active.closed) {
        clearPortalBackpressure();
        return;
      }
      for (const [streamKey, entry] of [...pendingPortalFrames.entries()]) {
        const targetDc = resolvePortalTargetDc(entry.reliable);
        if (!targetDc) continue;
        const buffered = targetDc.bufferedAmount ?? 0;
        if (buffered > WEBRTC_PORTAL_LOW_WATER_BYTES) continue;
        if (buffered > 0 && buffered + entry.bytes.byteLength > WEBRTC_PORTAL_QUEUE_BUDGET_BYTES) continue;
        pendingPortalFrames.delete(streamKey);
        writeBinaryToDc(targetDc, entry.bytes, streamKey === "__raw__" ? undefined : streamKey, entry.reliable);
      }
      if (pendingPortalFrames.size === 0 && portalDrainTimer) {
        clearInterval(portalDrainTimer);
        portalDrainTimer = null;
      }
    };

    const schedulePortalDrain = (dc: RTCDataChannel) => {
      if (active.closed) return;
      if (dc.bufferedAmountLow && typeof dc.bufferedAmountLow.subscribe === "function" && !portalLowSubs.has(dc)) {
        portalLowSubs.add(dc);
        try {
          dc.bufferedAmountLowThreshold = WEBRTC_PORTAL_LOW_WATER_BYTES;
          dc.bufferedAmountLow.subscribe(() => drainPendingPortalFrames());
        } catch {
          // ignore mock channels without mutable bufferedAmountLowThreshold
        }
      }
      if (!portalDrainTimer) {
        portalDrainTimer = setInterval(drainPendingPortalFrames, WEBRTC_PORTAL_DRAIN_POLL_MS);
        portalDrainTimer.unref?.();
      }
    };

    const isInteractiveFrame = (frame: Record<string, unknown>, jsonLen: number): boolean => {
      const t = frame.type;
      if (t === "pong" || t === "welcome" || t === "ping") return true;
      if (t === "rpc_result" && typeof frame.id === "string" && active.fastRpcIds.has(frame.id)) {
        active.fastRpcIds.delete(frame.id);
        return jsonLen <= WEBRTC_FAST_RPC_MAX_REPLY_CHARS;
      }
      if (t === "stream_event" && jsonLen <= WEBRTC_FAST_STREAM_EVENT_MAX_CHARS) {
        const ev = frame.event as { kind?: string } | undefined;
        if (ev?.kind === "terminal_data" || ev?.kind === "terminal_rows") return true;
      }
      return false;
    };

    const readQueueStats = (): DirectQueueStats => {
      // Interactive queue telemetry strictly measures control channels (`hp-fast` / `hp-rpc`), excluding bulk/portal.
      const interactiveChannels = [active.fastDc, active.rpcDc].filter((c): c is RTCDataChannel => Boolean(c && c.readyState === "open"));
      const bufferedBytes = interactiveChannels.reduce((acc, c) => acc + (c.bufferedAmount ?? 0), 0);
      const bulkChannels = [active.bulkDc, active.portalDc].filter((c): c is RTCDataChannel => Boolean(c && c.readyState === "open"));
      const bulkQueueBytes = bulkChannels.reduce((acc, c) => acc + (c.bufferedAmount ?? 0), bulkLane.bytes);
      const sctpTransport = (active.pc as unknown as { sctpTransport?: WeriftSctpTransportInternals }).sctpTransport;
      const sctp = sctpTransport?.sctp;
      return {
        bufferedBytes,
        bulkQueueBytes,
        ...(sctp?.outboundQueue ? { sctpOutboundChunks: sctp.outboundQueue.length } : {}),
        ...(sctp?.sentQueue ? { sctpSentChunks: sctp.sentQueue.length } : {}),
        ...(typeof sctp?.flightSize === "number" ? { sctpFlightBytes: sctp.flightSize } : {}),
        ...(sctpTransport?.dataChannelQueue ? { dcQueueLen: sctpTransport.dataChannelQueue.length } : {}),
      };
    };

    const peer: DirectPeer = {
      tag,
      deviceId: active.deviceId,
      transportKind: "webrtc",
      send: (frame) => {
        if (active.closed) return;
        const json = JSON.stringify(frame);
        const rec = frame as Record<string, unknown>;
        const streamId = rec.type === "stream_event" || rec.type === "stream_open" ? extractWebRtcStreamId(rec) : undefined;
        if (rec.type === "stream_open" && rec.error !== undefined && streamId) {
          bulkStreamDcs.delete(streamId);
          bulkLane.dropStream(streamId);
        }
        const fastDcCandidate = pickOpen(active.fastDc, active.rpcDc, active.bulkDc);
        const sctpTransport = (active.pc as unknown as { sctpTransport?: WeriftSctpTransportInternals }).sctpTransport;
        const fast =
          isInteractiveFrame(rec, json.length) &&
          !shouldPinStreamToBulk(streamId, bulkLane, bulkStreamDcs, fastDcCandidate, sctpTransport);
        const targetDc =
          rec.type === "pong" && typeof rec.ch === "string"
            ? rec.ch === WEBRTC_BULK_CHANNEL
              ? pickOpen(active.bulkDc, active.rpcDc, active.fastDc)
              : rec.ch === WEBRTC_RPC_CHANNEL
                ? pickOpen(active.rpcDc, active.fastDc, active.bulkDc)
                : fastDcCandidate
            : fast
              ? fastDcCandidate
              : pickOpen(active.bulkDc, active.rpcDc, active.fastDc);
        if (!targetDc) return;
        if (!fast) {
          const dc = targetDc;
          if (streamId) trackBulkStreamDc(bulkStreamDcs, streamId, dc);
          function* packets() {
            const parts = splitWebRtcRpcPayload(json);
            if (parts.length === 1) { yield parts[0]!; return; }
            const id = randomBytes(6).toString("hex");
            for (let idx = 0; idx < parts.length; idx++) yield JSON.stringify({ type: "__chunk", id, idx, total: parts.length, part: parts[idx] });
          }
          bulkLane.push(packets(), Buffer.byteLength(json), packet => dc.send(packet), async () => {
            while (dc.readyState === "open" && dc.bufferedAmount > DC_HIGH_WATER) {
              if (!(await waitBufferedAmountBelow(dc, DC_LOW_WATER))) return false;
            }
            return dc.readyState === "open" && dc.bufferedAmount <= DC_HIGH_WATER;
          }, streamId);
          return;
        }
        const parts = splitWebRtcRpcPayload(json);
        try {
          if (parts.length === 1) { targetDc.send(parts[0]!); return; }
          const id = randomBytes(6).toString("hex");
          for (let idx = 0; idx < parts.length; idx++) targetDc.send(JSON.stringify({ type: "__chunk", id, idx, total: parts.length, part: parts[idx] }));
        } catch {
          if (targetDc === active.rpcDc) onDone();
        }
      },
      sendBinary: (bytes) => {
        if (active.closed) return;
        // hp-portal can abandon one fragment of an otherwise complete image.
        // Bootstrap every new subscription, including promotions with seq > 1,
        // and send the final lossless still over a reliable channel. Subsequent
        // motion frames remain independently droppable on hp-portal.
        const frame = decodeBinaryPortalStreamFrame(bytes);
        const reliable = Boolean(frame && (!seenPortals.has(frame.id) || frame.meta.mime === "image/png"));
        const targetDc = resolvePortalTargetDc(reliable);
        if (!targetDc) return;
        const streamKey = frame?.id ?? "__raw__";
        const buffered = targetDc.bufferedAmount ?? 0;
        const highWater = reliable ? WEBRTC_PORTAL_RELIABLE_HIGH_WATER_BYTES : WEBRTC_PORTAL_MOTION_HIGH_WATER_BYTES;
        // Single-frame-in-flight latest-frame-wins backpressure: never stack >128 KiB of stale frames
        // into SCTP (which previously caused 530 KiB backlog and starved control RPCs).
        const congested =
          buffered > highWater ||
          (buffered > 0 && buffered + bytes.byteLength > WEBRTC_PORTAL_QUEUE_BUDGET_BYTES);
        if (congested) {
          const prev = pendingPortalFrames.get(streamKey);
          const incomingSeq = frame?.meta.seq ?? 0;
          if (prev && incomingSeq > 0 && prev.seq > incomingSeq) {
            droppedPortalFrames += 1;
            return;
          }
          if (prev) droppedPortalFrames += 1;
          pendingPortalFrames.set(streamKey, {
            bytes: Uint8Array.from(bytes),
            reliable: Boolean(reliable || prev?.reliable),
            seq: incomingSeq,
          });
          while (pendingPortalFrames.size > MAX_RECENT_PORTAL_STREAMS) {
            const oldestKey = pendingPortalFrames.keys().next().value;
            if (oldestKey === undefined) break;
            pendingPortalFrames.delete(oldestKey);
          }
          schedulePortalDrain(targetDc);
          return;
        }
        // Channel is clear: discard any older pending frame for this stream and transmit the latest immediately.
        if (pendingPortalFrames.delete(streamKey)) droppedPortalFrames += 1;
        writeBinaryToDc(targetDc, bytes, frame?.id, reliable);
      },
      close: () => {
        clearPortalBackpressure();
        active.cleanup("peer requested close", true);
      },
      bufferedBytes: () =>
        bulkLane.bytes + Math.max(
          active.rpcDc && active.rpcDc.readyState === "open" ? active.rpcDc.bufferedAmount : 0,
          active.fastDc && active.fastDc.readyState === "open" ? active.fastDc.bufferedAmount : 0,
          active.bulkDc && active.bulkDc.readyState === "open" ? active.bulkDc.bufferedAmount : 0,
          active.portalDc && active.portalDc.readyState === "open" ? active.portalDc.bufferedAmount : 0,
        ),
      queueStats: () => ({
        ...readQueueStats(),
        ...(pendingPortalFrames.size > 0 ? { pendingPortalFrames: pendingPortalFrames.size } : {}),
        ...(droppedPortalFrames > 0 ? { droppedPortalFrames } : {}),
        ...(sentPortalFrames > 0 ? { sentPortalFrames } : {}),
      }),
    };

    // Expose a non-enumerable drain helper for deterministic stress tests without altering public DirectPeer shape.
    Object.defineProperty(peer, "flushPendingPortalFrames", {
      enumerable: false,
      value: drainPendingPortalFrames,
    });

    active.peer = peer;
    return peer;
  }

  private attachControlChannel(
    active: ActivePeer,
    dc: RTCDataChannel,
    lane: "rpc" | "fast" | "bulk",
    touch: () => void,
    onReady: (peer: DirectPeer) => void,
    onDone: () => void,
  ): void {
    const partials = new Map<string, PartialRpcChunk>();
    let partialsTotalBytes = 0;
    const dropPartial = (key: string) => {
      const old = partials.get(key);
      if (old) {
        partialsTotalBytes = Math.max(0, partialsTotalBytes - old.bytes);
        partials.delete(key);
      }
    };
    const peer = this.ensureControlPeer(active, onDone);
    if (lane === "rpc") active.rpcDc = dc;
    else if (lane === "fast") active.fastDc = dc;
    else active.bulkDc = dc;

    let welcomeSentOnThisDc = false;
    const emitWelcome = () => {
      if (active.closed || dc.readyState !== "open") return;
      if (lane === "fast" && typeof dc.id === "number") {
        const sctp = (active.pc as unknown as { sctpTransport?: { sctp?: WeriftSctpInternals } }).sctpTransport?.sctp;
        if (sctp) (sctp.__hpFastStreamIds ??= new Set<number>()).add(dc.id);
      }
      if (lane === "rpc" || (!active.rpcDc && lane === "fast")) {
        onReady(peer);
      }
      if (!welcomeSentOnThisDc && (lane === "rpc" || (!active.rpcDc && lane === "fast"))) {
        welcomeSentOnThisDc = true;
        sendJson(dc, {
          type: "welcome",
          device: this.opts.hostId(),
          channels: [WEBRTC_RPC_CHANNEL, WEBRTC_FAST_CHANNEL, WEBRTC_BULK_CHANNEL],
        });
      }
    };

    const handleClosed = () => {
      partials.clear();
      partialsTotalBytes = 0;
      if (lane === "rpc" && active.rpcDc === dc) {
        active.rpcDc = null;
        onDone();
        return;
      }
      if (lane === "fast" && active.fastDc === dc) active.fastDc = null;
      if (lane === "bulk" && active.bulkDc === dc) active.bulkDc = null;
      if (!active.rpcDc && !active.fastDc && !active.bulkDc) onDone();
    };

    let welcomed = false;
    let closedHandled = false;
    const emitWelcomeOnce = () => {
      if (welcomed) return;
      welcomed = true;
      emitWelcome();
    };
    const handleClosedOnce = () => {
      if (closedHandled) return;
      closedHandled = true;
      handleClosed();
    };

    dc.stateChanged.subscribe((state) => {
      if (state === "open") emitWelcomeOnce();
      else if (state === "closed" || state === "closing") handleClosedOnce();
    });
    if (dc.readyState === "open") {
      emitWelcomeOnce();
    } else if (dc.readyState === "closed" || dc.readyState === "closing") {
      handleClosedOnce();
    }

    dc.onMessage.subscribe((msg) => {
      if (active.closed) return;
      touch();
      const raw = typeof msg === "string" ? msg : msg.toString("utf8");
      let frame: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        frame = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame.type === "__chunk") {
        const now = Date.now();
        for (const [k, v] of [...partials.entries()]) {
          if (v.expiresAt < now) dropPartial(k);
        }
        const id = typeof frame.id === "string" ? frame.id : "";
        const idx = typeof frame.idx === "number" ? frame.idx : -1;
        const total = typeof frame.total === "number" ? frame.total : -1;
        const part = typeof frame.part === "string" ? frame.part : null;
        if (!id || !Number.isInteger(idx) || !Number.isInteger(total) || total <= 0 || total > 2048 || idx < 0 || idx >= total || part === null) {
          return;
        }
        let entry = partials.get(id);
        if (!entry) {
          // EB-19: cap concurrent partial chunk streams to bound memory under flood.
          if (partials.size >= RPC_MAX_PARTIAL_ENTRIES) return;
          entry = { total, parts: new Array(total), received: 0, bytes: 0, expiresAt: now + RPC_PARTIAL_TTL_MS };
          partials.set(id, entry);
        }
        if (entry.total !== total) return;
        if (entry.parts[idx] === undefined) {
          const partBytes = part.length * 2;
          if (entry.bytes + partBytes > RPC_MAX_PARTIAL_BYTES || partialsTotalBytes + partBytes > RPC_MAX_TOTAL_PARTIAL_BYTES) {
            dropPartial(id);
            return;
          }
          entry.bytes += partBytes;
          partialsTotalBytes += partBytes;
          entry.parts[idx] = part;
          entry.received += 1;
        }
        entry.expiresAt = now + RPC_PARTIAL_TTL_MS;
        if (entry.received < entry.total) return;
        dropPartial(id);
        try {
          const reassembled = JSON.parse(entry.parts.join("")) as unknown;
          if (!reassembled || typeof reassembled !== "object" || Array.isArray(reassembled)) return;
          frame = reassembled as Record<string, unknown>;
        } catch {
          return;
        }
      }
      if (frame.type === "ping" && typeof frame.ch !== "string" && lane === "bulk") {
        frame = { ...frame, ch: WEBRTC_BULK_CHANNEL };
      }
      if (
        frame.type === "rpc" &&
        typeof frame.id === "string" &&
        (lane === "fast" || (typeof frame.method === "string" && WEBRTC_CONTROL_RPC_METHODS.has(frame.method)))
      ) {
        if (active.fastRpcIds.size > 512) active.fastRpcIds.clear();
        active.fastRpcIds.add(frame.id);
      }
      if (frame.type === "stream_unsubscribe") {
        const sid = extractWebRtcStreamId(frame);
        if (sid) active.dropBulkStream?.(sid);
      }
      this.opts.onFrame(peer, frame);
    });
  }

  private attachPutChannel(dc: RTCDataChannel, touch: () => void, active?: ActivePeer): void {
    let writer: DirectUploadWriter | null = null;
    let chain: Promise<void> = Promise.resolve();
    let failed = false, channelClosed = false, pendingWriteBytes = 0, withheldRwnd = 0, disposed = false;
    const sctp = active ? (active.pc as unknown as { sctpTransport?: { sctp?: WeriftSctpInternals } }).sctpTransport?.sctp : undefined;

    const adjustRwndBackpressure = () => {
      if (!sctp || typeof sctp.advertisedRwnd !== "number") return;
      if (pendingWriteBytes > PUT_RWND_PAUSE_BYTES) {
        const wantHold = Math.min(pendingWriteBytes - PUT_RWND_PAUSE_BYTES, sctp.advertisedRwnd + withheldRwnd);
        const delta = wantHold - withheldRwnd;
        if (delta > 0) {
          const take = Math.min(delta, Math.max(0, sctp.advertisedRwnd));
          sctp.advertisedRwnd -= take;
          withheldRwnd += take;
        } else if (delta < 0 && withheldRwnd > 0) {
          const give = Math.min(withheldRwnd, -delta);
          sctp.advertisedRwnd += give;
          withheldRwnd -= give;
        }
      } else if (withheldRwnd > 0) {
        sctp.advertisedRwnd += withheldRwnd;
        withheldRwnd = 0;
      }
    };

    const releaseAllRwnd = () => {
      pendingWriteBytes = 0;
      if (withheldRwnd > 0 && sctp && typeof sctp.advertisedRwnd === "number") {
        sctp.advertisedRwnd += withheldRwnd;
        withheldRwnd = 0;
      }
    };

    const watchdog = createResettableChannelTimer(() => fail(writer ? "upload idle timeout" : "upload init timeout"));
    const dispose = (abortReason?: string) => {
      if (disposed) return;
      disposed = true;
      watchdog.clear();
      active?.fileDisposers?.delete(disposeRef);
      stateSub.unSubscribe();
      msgSub.unSubscribe();
      releaseAllRwnd();
      if (writer) { writer.abort(abortReason || "peer closed"); writer = null; }
    };
    const disposeRef = () => dispose("peer closed");
    active?.fileDisposers?.add(disposeRef);

    const fail = (message: string) => {
      if (failed) return;
      failed = true;
      watchdog.clear();
      releaseAllRwnd();
      writer?.abort(message);
      writer = null;
      sendJson(dc, { type: "error", message });
      try { dc.close(); } catch { /* ignore */ }
      dispose(message);
    };

    const stateSub = dc.stateChanged.subscribe((st) => {
      if (st === "closed" || st === "closing") {
        channelClosed = true;
        watchdog.clear();
        // Let any already-received queued chunks + `eof` drain before aborting an incomplete upload.
        void chain.finally(() => {
          if (writer && channelClosed) { writer.abort("datachannel closed"); writer = null; }
          dispose("datachannel closed");
        });
      }
    });

    watchdog.arm(WEBRTC_FILE_CHANNEL_OPEN_TIMEOUT_MS);
    const msgSub = dc.onMessage.subscribe((raw) => {
      touch();
      if (failed || disposed) return;
      watchdog.arm(WEBRTC_FILE_CHANNEL_IDLE_TIMEOUT_MS);
      const chunkBytes = typeof raw === "string" ? 0 : raw.byteLength;
      if (chunkBytes > 0) { pendingWriteBytes += chunkBytes; adjustRwndBackpressure(); }
      chain = chain.then(async () => {
        if (failed) {
          if (chunkBytes > 0) { pendingWriteBytes = Math.max(0, pendingWriteBytes - chunkBytes); adjustRwndBackpressure(); }
          return;
        }
        try {
          if (typeof raw === "string") {
            const parsed = JSON.parse(raw) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
            const msg = parsed as { type?: string; token?: string };
            if (msg.type === "put") {
              if (writer) throw new Error("upload already initialized");
              const w = this.opts.chunkedPut.openDirectStream(typeof msg.token === "string" ? msg.token : "");
              if (!w) { fail("upload session not found"); return; }
              writer = w;
              watchdog.arm(WEBRTC_FILE_CHANNEL_IDLE_TIMEOUT_MS);
              sendJson(dc, { type: "ready" });
              return;
            }
            if (msg.type === "eof") {
              if (!writer) { fail("upload not initialized"); return; }
              const current = writer; writer = null;
              const receivedBytes = await current.finish();
              watchdog.clear();
              releaseAllRwnd();
              this.opts.log?.("info", "files", `direct-put (webrtc) received ${receivedBytes} bytes`, { name: current.name, total: current.totalBytes });
              sendJson(dc, { type: "done", receivedBytes });
              return;
            }
            return;
          }
          if (!writer) { fail("upload not initialized before binary chunk"); return; }
          await writer.write(raw);
          if (!failed && !disposed) watchdog.arm(WEBRTC_FILE_CHANNEL_IDLE_TIMEOUT_MS);
        } catch (err) {
          fail((err as Error)?.message || "webrtc upload failed");
        } finally {
          if (chunkBytes > 0) { pendingWriteBytes = Math.max(0, pendingWriteBytes - chunkBytes); adjustRwndBackpressure(); }
        }
      });
    });
  }

  private attachGetChannel(dc: RTCDataChannel, touch: () => void, active?: ActivePeer): void {
    let started = false, closed = false, disposed = false;
    let stream: import("node:fs").ReadStream | null = null;
    const chunkBytes = Math.max(4096, Math.min(WEBRTC_BIN_CHUNK_BYTES, active?.remoteChunkBytes ?? WEBRTC_BIN_CHUNK_BYTES));
    const openWatchdog = createResettableChannelTimer(() => {
      if (started || disposed) return;
      try { dc.close(); } catch { /* ignore */ }
      dispose();
    });

    const dispose = () => {
      if (disposed) return;
      disposed = true; closed = true;
      openWatchdog.clear();
      active?.fileDisposers?.delete(dispose);
      msgSub.unSubscribe();
      closeSub.unSubscribe();
      stream?.destroy();
      stream = null;
    };
    active?.fileDisposers?.add(dispose);

    const closeSub = dc.stateChanged.subscribe((st) => {
      if (st === "closed" || st === "closing") { closed = true; stream?.destroy(); dispose(); }
    });

    openWatchdog.arm(WEBRTC_FILE_CHANNEL_OPEN_TIMEOUT_MS);
    const msgSub = dc.onMessage.subscribe((raw) => {
      touch();
      if (started || closed || typeof raw !== "string") return;
      let msg: { type?: string; token?: string; path?: string; start?: number; end?: number };
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        msg = parsed as typeof msg;
      } catch { return; }
      if (msg.type !== "get" || typeof msg.token !== "string") return;
      started = true;
      openWatchdog.clear();

      void (async () => {
        try {
          const opened = await this.opts.portalTickets.openDirectRead({
            token: msg.token!,
            relPath: typeof msg.path === "string" ? msg.path : "",
            start: typeof msg.start === "number" ? msg.start : undefined,
            end: typeof msg.end === "number" ? msg.end : undefined,
            chunkBytes,
          });
          if (closed || dc.readyState !== "open") {
            opened.stream?.destroy();
            return;
          }
          stream = opened.stream;
          if (!sendJson(dc, {
            type: "meta",
            ok: true,
            size: opened.size,
            mime: opened.mime,
            start: opened.start,
            end: opened.end,
          })) {
            stream?.destroy();
            return;
          }
          let totalSent = 0;
          if (stream) {
            for await (const chunk of stream) {
              touch();
              if (closed || dc.readyState !== "open") break;
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              for (let off = 0; off < buf.length; off += chunkBytes) {
                if (closed || dc.readyState !== "open") break;
                const slice = buf.subarray(off, Math.min(buf.length, off + chunkBytes));
                if (dc.bufferedAmount > DC_HIGH_WATER) {
                  const drained = await waitBufferedAmountBelow(dc, DC_LOW_WATER, {
                    onProgress: touch,
                  });
                  if (!drained) {
                    closed = true;
                    stream?.destroy();
                    try {
                      dc.close();
                    } catch {
                      // ignore
                    }
                    break;
                  }
                }
                if (closed || dc.readyState !== "open") break;
                try {
                  dc.send(slice);
                } catch {
                  closed = true;
                  stream?.destroy();
                  break;
                }
                totalSent += slice.length;
              }
            }
          }
          if (!closed && dc.readyState === "open") {
            touch();
            sendJson(dc, { type: "eof", bytes: totalSent });
          }
        } catch (err) {
          stream?.destroy();
          if (!closed && dc.readyState === "open") {
            sendJson(dc, { type: "error", message: (err as Error)?.message || "direct read failed" });
          }
        } finally {
          dispose();
        }
      })();
    });
  }

  /** werift emits `closing` before sending the SCTP reset. Closing the PC in
   * that callback leaves the browser with a silent stall instead of onclose. */
  private drainControlChannel(pc: RTCPeerConnection, dc: RTCDataChannel): void {
    if (this.draining.size >= MAX_WEBRTC_PEERS_PER_DEVICE) this.draining.values().next().value?.();
    const finish = () => {
      if (!this.draining.delete(finish)) return;
      clearTimeout(timer);
      sub.unSubscribe();
      void pc.close().catch(() => {});
    };
    const sub = dc.stateChanged.subscribe(state => { if (state === "closed") finish(); });
    const timer = setTimeout(finish, CHANNEL_CLOSE_BUDGET_MS);
    timer.unref?.();
    this.draining.add(finish);
    try { dc.close(); } catch { finish(); }
  }

  revokeDevice(deviceId: string): number {
    if (!deviceId) return 0;
    let closed = 0;
    for (const p of [...this.peers.values()]) { if (p.deviceId === deviceId) { p.cleanup("device revoked"); closed += 1; } }
    return closed;
  }
  stop(): void {
    this.stopped = true;
    for (const finish of this.draining) finish();
    clearInterval(this.sweeper);
    for (const p of [...this.peers.values()]) {
      p.cleanup("server stopped");
    }
    this.peers.clear();
  }
}
