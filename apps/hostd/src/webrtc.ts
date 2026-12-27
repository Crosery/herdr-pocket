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
import type { ChunkedPutManager, DirectUploadWriter } from "./put.ts";
import type { PortalFileTicketStore } from "./portal/p2pFiles.ts";

/** Optional high-priority interactive DataChannel (ping/pong, terminal.input/resize, interactive stream). */
export const WEBRTC_FAST_CHANNEL = "hp-fast";
/** Optional bulk DataChannel for large RPCs/streams (backwards-compatible with single `hp-rpc`). */
export const WEBRTC_BULK_CHANNEL = "hp-bulk";

let weriftMod: Promise<typeof import("werift")> | null = null;
function loadWerift(): Promise<typeof import("werift")> {
  return (weriftMod ??= import("werift"));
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
/** Poll cadence (ms) for checking WebRTC DataChannel `bufferedAmount` drain progress. */
export const WEBRTC_DC_DRAIN_POLL_MS = 15;
/**
 * Maximum consecutive silence (ms) with zero `bufferedAmount` decrease before declaring a DataChannel
 * genuinely stalled (replaces the old 2s hard timer that falsely killed healthy 38ms WAN bulk transfers).
 */
export const WEBRTC_DC_PROGRESS_STALL_MS = 10_000;
/** Hard upper wall-clock bound (ms) for a single `waitBufferedAmountBelow` drain wait even under slow drip. */
export const WEBRTC_DC_MAX_WAIT_MS = 45_000;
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
  iceServers?: Array<{ urls: string }>;
  relayStunUrls?: readonly string[];
  log?: (level: "info" | "warn", kind: string, msg: string, data?: Record<string, unknown>) => void;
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
  if (/^fe[89ab][0-9a-f]:/.test(bare)) return true;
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

interface WeriftSctpChunk {
  tsn?: number;
  streamId?: number;
  streamSeqNum?: number;
  flags?: number;
  maxRetransmits?: number;
  expiry?: number;
  retransmit?: boolean;
  acked?: boolean;
  abandoned?: boolean;
  misses?: number;
  sentCount: number;
  sentTime?: number;
  bookSize?: number;
  __hpLastFastRtxAt?: number;
}

interface WeriftSctpInternals {
  __hpPipelined?: boolean;
  __hpFastStreamIds?: Set<number>;
  __hpOnBulkResume?: () => void;
  associationState?: number;
  timer3Handle?: ReturnType<typeof setTimeout>;
  timer3Expired?: () => void;
  timer3Start?: () => void;
  timer3Restart?: () => void;
  timer3Cancel?: () => void;
  rto?: number;
  srtt?: number;
  rttvar?: number;
  ssthresh?: number;
  partialBytesAcked?: number;
  updateRto?: (R: number) => void;
  maybeAbandon?: (chunk: WeriftSctpChunk) => boolean;
  updateAdvancedPeerAckPoint?: () => void;
  lastReceivedTsn?: number;
  sackNeeded?: boolean;
  sackMisOrdered?: Set<number>;
  sackDuplicates?: number[];
  advertisedRwnd?: number;
  inboundStreams?: Record<string, { streamSequenceNumber: number; popMessages: () => Array<[number, number, Buffer]>; pruneChunks: (tsn: number) => number }>;
  getInboundStream?: (streamId: number) => { streamSequenceNumber: number; popMessages: () => Array<[number, number, Buffer]>; pruneChunks: (tsn: number) => number };
  receive?: (streamId: number, ppId: number, data: Buffer) => void;
  markReceived?: (tsn: number) => boolean;
  receiveForwardTsnChunk?: (chunk: { cumulativeTsn: number; streams: Array<[number, number]> }) => void;
  outboundQueue?: WeriftSctpChunk[];
  sentQueue?: WeriftSctpChunk[];
  forwardTsnChunk?: unknown;
  fastRecoveryExit?: unknown;
  fastRecoveryTransmit?: boolean;
  flightSize?: number;
  cwnd?: number;
  flush?: { execute: () => void; subscribe?: (fn: () => void) => unknown };
  flightSizeIncrease?: (chunk: WeriftSctpChunk) => void;
  flightSizeDecrease?: (chunk: WeriftSctpChunk) => void;
  onSackReceived?: () => Promise<void>;
  receiveSackChunk?: (chunk: { cumulativeTsn: number; gaps?: Array<[number, number]> }) => Promise<void>;
  sendChunk?: (chunk: unknown) => Promise<void>;
  transmit?: () => Promise<void>;
  send?: (...args: unknown[]) => Promise<void>;
}

interface WeriftSctpTransportInternals {
  __hpFlushPatched?: boolean;
  sctp?: WeriftSctpInternals;
  dataChannelId?: number;
  dataChannels?: Record<number, RTCDataChannel & { setId?: (id: number) => void; addBufferedAmount?: (delta: number) => void }>;
  dataChannelQueue?: Array<[RTCDataChannel & { id?: number; label?: string; ordered?: boolean; maxRetransmits?: number; maxPacketLifeTime?: number; setId?: (id: number) => void; addBufferedAmount?: (delta: number) => void }, number, Buffer]>;
  dataChannelFlush?: () => Promise<void>;
}

const WERIFT_USERDATA_MAX_LENGTH = 1200;
const HP_SCTP_RTO_INITIAL_S = 0.16; // 160ms (<= 300ms)
const HP_SCTP_RTO_MIN_S = 0.08;     // 80ms (<= 150ms)
const HP_SCTP_RTO_MAX_S = 10;       // 10s cap
const HP_SCTP_RTO_ALPHA = 1 / 8;
const HP_SCTP_RTO_BETA = 1 / 4;
const HP_SCTP_MIN_CWND = 4 * WERIFT_USERDATA_MAX_LENGTH; // 4.8KB floor on timeout
/** Initial congestion window (38.4 KB) so 38ms WAN paths ramp bulk transfers smoothly without slow-start stalls. */
export const HP_SCTP_INIT_CWND = 32 * WERIFT_USERDATA_MAX_LENGTH;
/** Max normal-state burst chunks (38.4 KB) emitted per transmit turn; fast-recovery remains bounded at 4 chunks. */
export const HP_SCTP_NORMAL_BURST_CHUNKS = 32;
const HP_SCTP_FAST_RECOVERY_BURST_CHUNKS = 4;
const HP_SCTP_SACK_PIGGYBACK_COUNT = 4; // RFC 9260 §6.10 SACK+DATA bundling redundancy on lossy links
const HP_SCTP_FAST_RTX_MIN_COOLDOWN_MS = 80; // minimum interval before re-triggering batched-SACK fast-retransmit on the same TSN
const HP_SCTP_FAST_RTX_RTO_RATIO = 0.75;
const HP_SCTP_DATA_LAST_FRAG = 0x01;
const HP_SCTP_DATA_FIRST_FRAG = 0x02;
/** High-water chunk depth at which `safeFlush` pauses dequeuing bulk frames so interactive frames keep headroom. */
export const HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS = 96;
/** Low-water resume chunk depth (half of pause threshold) that immediately wakes `safeFlush` to keep the SCTP pipe full. */
export const HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS = 48;
const WEBRTC_DCEP_PPID = 50;
const SCTP_ESTABLISHED_STATE = 4; // werift SCTP_STATE.ESTABLISHED
let loggedWeriftFieldMismatch = false;

const tsnCompare = (a: number, b: number): number => (a - b) | 0;
const tsnGt = (a: number, b: number): boolean => ((a - b) | 0) > 0;
const tsnGte = (a: number, b: number): boolean => ((a - b) | 0) >= 0;
const tsnPlusOne = (tsn: number): number => (tsn + 1) >>> 0;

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

/**
 * Fixes three interacting bugs in werift@0.22.2's bundled SCTP layer (`sctp.js`):
 * 1. `send()` skips `transmit()` whenever `timer3Handle` is active (stop-and-wait stall behind
 *    Chrome/WebKit's 200ms delayed-SACK timer).
 * 2. `transmit()` drains `outboundQueue` without checking `flightSize >= cwnd` and unconditionally
 *    clears `outboundQueue = []`, bypassing congestion control.
 * 3. `timer3Restart()` passes `this.rto` (in seconds!) directly to `setTimeout(..., ms)`, firing
 *    T3-rtx after ~1ms on partial SACKs and triggering retransmit storms on lossy TUN paths.
 *
 * Exported for unit testing. Verifies all expected internal fields before patching.
 */
export function patchWeriftSctpInternals(
  sctp: WeriftSctpInternals | undefined,
  log?: (msg: string) => void,
): boolean {
  if (!sctp) return false;
  if (sctp.__hpPipelined) return true;
  const hasRequired =
    typeof sctp.transmit === "function" &&
    typeof sctp.send === "function" &&
    typeof sctp.timer3Start === "function" &&
    typeof sctp.timer3Cancel === "function" &&
    typeof sctp.timer3Expired === "function" &&
    typeof sctp.sendChunk === "function" &&
    typeof sctp.flightSizeIncrease === "function" &&
    Array.isArray(sctp.outboundQueue) &&
    Array.isArray(sctp.sentQueue) &&
    typeof sctp.flush?.execute === "function";
  if (!hasRequired) {
    if (!loggedWeriftFieldMismatch) {
      loggedWeriftFieldMismatch = true;
      log?.("werift SCTP internals changed; skipping SCTP pipelining/T3 fix");
    }
    return false;
  }

  sctp.__hpPipelined = true;
  const fastStreamIds = (sctp.__hpFastStreamIds ??= new Set<number>());
  const isRealWeriftSctp =
    typeof sctp.updateRto === "function" && typeof sctp.maybeAbandon === "function";

  const rtoDelayMs = (): number => {
    if (isRealWeriftSctp) {
      const sec =
        typeof sctp.rto === "number" && Number.isFinite(sctp.rto) && sctp.rto > 0
          ? sctp.rto
          : HP_SCTP_RTO_INITIAL_S;
      return Math.max(
        Math.round(HP_SCTP_RTO_MIN_S * 1000),
        Math.min(Math.round(sec * 1000), HP_SCTP_RTO_MAX_S * 1000),
      );
    }
    return Math.max(50, Math.round((typeof sctp.rto === "number" && sctp.rto > 0 ? sctp.rto : 1) * 1000));
  };

  if (isRealWeriftSctp) {
    // Fix #4: Clamp SCTP_RTO_INITIAL (3s -> 160ms) and SCTP_RTO_MIN (1s -> 80ms) across
    // initial state, timer3Start, timer3Restart, and updateRto.
    if (typeof sctp.srtt === "number" && Number.isFinite(sctp.srtt) && sctp.srtt > 0) {
      const rv = typeof sctp.rttvar === "number" && Number.isFinite(sctp.rttvar) ? sctp.rttvar : sctp.srtt / 2;
      sctp.rto = Math.max(HP_SCTP_RTO_MIN_S, Math.min(sctp.srtt + 4 * rv, HP_SCTP_RTO_MAX_S));
    } else if (typeof sctp.rto !== "number" || sctp.rto > HP_SCTP_RTO_INITIAL_S) {
      sctp.rto = HP_SCTP_RTO_INITIAL_S;
    }
    if (!sctp.srtt && typeof sctp.cwnd === "number" && sctp.cwnd < HP_SCTP_INIT_CWND) {
      sctp.cwnd = HP_SCTP_INIT_CWND;
    }
    sctp.updateRto = (R: number) => {
      if (!Number.isFinite(R) || R < 0) return;
      if (!sctp.srtt) {
        sctp.rttvar = R / 2;
        sctp.srtt = R;
      } else {
        sctp.rttvar = (1 - HP_SCTP_RTO_BETA) * (sctp.rttvar ?? 0) + HP_SCTP_RTO_BETA * Math.abs(sctp.srtt - R);
        sctp.srtt = (1 - HP_SCTP_RTO_ALPHA) * sctp.srtt + HP_SCTP_RTO_ALPHA * R;
      }
      sctp.rto = Math.max(HP_SCTP_RTO_MIN_S, Math.min(sctp.srtt + 4 * (sctp.rttvar ?? 0), HP_SCTP_RTO_MAX_S));
    };

    sctp.timer3Start = () => {
      if (sctp.timer3Handle) return;
      sctp.timer3Handle = setTimeout(() => sctp.timer3Expired!(), rtoDelayMs());
      sctp.timer3Handle.unref?.();
    };

    // Fix #9: werift-sctp@0.0.11 `maybeAbandon` uses `sentQueue.findIndex(v => v.type === chunk.type)`
    // (every DataChunk has type === 0, so abandoning an unreliable `hp-portal` chunk ALWAYS abandons
    // `sentQueue[0]` — corrupting ordered `hp-rpc`/`hp-fast`/`hp-bulk` streams!) and ignores `maxRetransmits === 0`.
    sctp.maybeAbandon = (chunk: WeriftSctpChunk) => {
      if (chunk.abandoned) return true;
      const exceededRetransmits =
        typeof chunk.maxRetransmits === "number" &&
        Number.isFinite(chunk.maxRetransmits) &&
        chunk.maxRetransmits < chunk.sentCount;
      const expired =
        typeof chunk.expiry === "number" &&
        Number.isFinite(chunk.expiry) &&
        chunk.expiry > 0 &&
        chunk.expiry < Date.now() / 1000;
      if (!exceededRetransmits && !expired) return false;

      const sq = sctp.sentQueue!;
      const chunkPos = sq.indexOf(chunk);
      if (chunkPos < 0) {
        chunk.abandoned = true;
        chunk.retransmit = false;
        return true;
      }
      const sameMessage = (candidate: WeriftSctpChunk): boolean =>
        candidate === chunk ||
        (candidate.streamId === chunk.streamId &&
          chunk.streamSeqNum !== undefined &&
          candidate.streamSeqNum === chunk.streamSeqNum);

      for (let pos = chunkPos; pos >= 0; pos--) {
        const oChunk = sq[pos]!;
        if (!sameMessage(oChunk)) break;
        oChunk.abandoned = true;
        oChunk.retransmit = false;
        if (typeof oChunk.flags === "number" && (oChunk.flags & HP_SCTP_DATA_FIRST_FRAG) !== 0) {
          break;
        }
      }
      for (let pos = chunkPos; pos < sq.length; pos++) {
        const oChunk = sq[pos]!;
        if (!sameMessage(oChunk)) break;
        oChunk.abandoned = true;
        oChunk.retransmit = false;
        if (typeof oChunk.flags === "number" && (oChunk.flags & HP_SCTP_DATA_LAST_FRAG) !== 0) {
          break;
        }
      }
      return true;
    };

    // Fix #5: timer3Expired preserves already-SACKed chunks and keeps cwnd >= 4*MTU (4.8KB+)
    // instead of collapsing to 1 packet (1.2KB) and re-transmitting SACKed data.
    sctp.timer3Expired = () => {
      sctp.timer3Handle = undefined;
      for (const chunk of sctp.sentQueue!) {
        if (chunk.acked || chunk.abandoned) continue;
        if (!sctp.maybeAbandon!(chunk)) {
          chunk.retransmit = true;
        }
      }
      sctp.updateAdvancedPeerAckPoint?.();
      sctp.fastRecoveryExit = undefined;
      sctp.flightSize = 0;
      sctp.partialBytesAcked = 0;
      const curCwnd =
        typeof sctp.cwnd === "number" && sctp.cwnd > 0 ? sctp.cwnd : HP_SCTP_MIN_CWND;
      sctp.ssthresh = Math.max(Math.floor(curCwnd / 2), HP_SCTP_MIN_CWND);
      sctp.cwnd = Math.max(HP_SCTP_MIN_CWND, sctp.ssthresh);
      const curRto =
        typeof sctp.rto === "number" && Number.isFinite(sctp.rto) && sctp.rto > 0
          ? sctp.rto
          : HP_SCTP_RTO_INITIAL_S;
      sctp.rto = Math.max(HP_SCTP_RTO_MIN_S, Math.min(curRto * 1.5, 2.0));
      void sctp.transmit!().catch(() => {});
    };

    // Fix #6b: Batched SACK fast-retransmit. Peer SCTP implementations (including werift's
    // setImmediate SACK coalescing) combine multiple out-of-order DATA chunks into a single SACK
    // gap block, so werift's `misses++` only increments by 1 instead of counting how many higher
    // TSNs were already SACKed. Trigger fast retransmit immediately once >= 2 later chunks are
    // SACKed past an unacked chunk so mid-burst losses recover in 1 RTT instead of waiting for T3.
    if (typeof sctp.receiveSackChunk === "function") {
      const origReceiveSack = sctp.receiveSackChunk.bind(sctp);
      sctp.receiveSackChunk = async (chunk) => {
        await origReceiveSack(chunk);
        const sq = sctp.sentQueue;
        if (!chunk?.gaps?.length || !sq || sq.length < 3) return;
        const now = Date.now();
        const cooldownMs = Math.max(
          HP_SCTP_FAST_RTX_MIN_COOLDOWN_MS,
          Math.round(rtoDelayMs() * HP_SCTP_FAST_RTX_RTO_RATIO),
        );
        let ackedAhead = 0;
        let triggered = false;
        for (let i = sq.length - 1; i >= 0; i--) {
          const item = sq[i]!;
          if (item.acked) {
            ackedAhead += 1;
          } else if (ackedAhead >= 2 && !item.abandoned && !item.retransmit) {
            if (item.__hpLastFastRtxAt !== undefined && now - item.__hpLastFastRtxAt < cooldownMs) {
              continue;
            }
            if (!sctp.maybeAbandon!(item)) {
              item.misses = 0;
              item.retransmit = true;
              item.__hpLastFastRtxAt = now;
              sctp.flightSizeDecrease?.(item);
              triggered = true;
            }
          }
        }
        if (triggered) {
          sctp.fastRecoveryTransmit = true;
          await sctp.transmit!().catch(() => {});
        }
      };
    }

    // Fix #6 & #8: Replace werift's lexicographic `sackMisOrdered.sort()` with RFC 1982 numeric TSN order
    // across markReceived, receiveForwardTsnChunk, and outgoing SACK gap blocks, AND bundle a compact
    // RFC 9260 §6.10 cumulative SACK ahead of outgoing DATA chunks after inbound DATA arrives.
    // Without SACK+DATA bundling, werift sends only one standalone SACK packet via setImmediate; dropping
    // that single packet on a lossy link strands remote peers (usrsctp/werift) behind their 1,000ms RTO.Min.
    if (sctp.sackMisOrdered instanceof Set && typeof sctp.lastReceivedTsn === "number") {
      let piggybackSackRemaining = sctp.sackNeeded ? HP_SCTP_SACK_PIGGYBACK_COUNT : 0;

      sctp.markReceived = (tsn: number) => {
        piggybackSackRemaining = HP_SCTP_SACK_PIGGYBACK_COUNT;
        if (tsnGte(sctp.lastReceivedTsn!, tsn) || sctp.sackMisOrdered!.has(tsn)) {
          sctp.sackDuplicates?.push(tsn);
          return true;
        }
        sctp.sackMisOrdered!.add(tsn);
        for (const orderedTsn of [...sctp.sackMisOrdered!].sort(tsnCompare)) {
          if (orderedTsn === tsnPlusOne(sctp.lastReceivedTsn!)) {
            sctp.lastReceivedTsn = orderedTsn;
          } else {
            break;
          }
        }
        const isObsolete = (x: number) => tsnGt(x, sctp.lastReceivedTsn!);
        if (Array.isArray(sctp.sackDuplicates)) {
          sctp.sackDuplicates = sctp.sackDuplicates.filter(isObsolete);
        }
        sctp.sackMisOrdered = new Set([...sctp.sackMisOrdered!].filter(isObsolete));
        return false;
      };

      if (typeof sctp.getInboundStream === "function" && typeof sctp.receive === "function") {
        sctp.receiveForwardTsnChunk = (chunk) => {
          sctp.sackNeeded = true;
          piggybackSackRemaining = HP_SCTP_SACK_PIGGYBACK_COUNT;
          if (tsnGte(sctp.lastReceivedTsn!, chunk.cumulativeTsn)) return;
          const isObsolete = (x: number) => tsnGt(x, sctp.lastReceivedTsn!);
          sctp.lastReceivedTsn = chunk.cumulativeTsn;
          sctp.sackMisOrdered = new Set([...sctp.sackMisOrdered!].filter(isObsolete));
          for (const orderedTsn of [...sctp.sackMisOrdered!].sort(tsnCompare)) {
            if (orderedTsn === tsnPlusOne(sctp.lastReceivedTsn!)) {
              sctp.lastReceivedTsn = orderedTsn;
            } else {
              break;
            }
          }
          if (Array.isArray(sctp.sackDuplicates)) {
            sctp.sackDuplicates = sctp.sackDuplicates.filter(isObsolete);
          }
          sctp.sackMisOrdered = new Set([...sctp.sackMisOrdered!].filter(isObsolete));
          for (const [streamId, streamSeqNum] of chunk.streams) {
            const inboundStream = sctp.getInboundStream!(streamId);
            inboundStream.streamSequenceNumber = (streamSeqNum + 1) & 0xffff;
            for (const message of inboundStream.popMessages()) {
              if (typeof sctp.advertisedRwnd === "number") sctp.advertisedRwnd += message[2].length;
              sctp.receive!(...message);
            }
          }
          if (sctp.inboundStreams) {
            for (const inboundStream of Object.values(sctp.inboundStreams)) {
              const freed = inboundStream.pruneChunks(sctp.lastReceivedTsn!);
              if (typeof sctp.advertisedRwnd === "number") sctp.advertisedRwnd += freed;
            }
          }
        };
      }

      const rawSendChunk = sctp.sendChunk!.bind(sctp);
      sctp.sendChunk = (chunk: unknown) => {
        if (
          chunk &&
          typeof chunk === "object" &&
          Array.isArray((chunk as { gaps?: unknown }).gaps) &&
          typeof (chunk as { cumulativeTsn?: unknown }).cumulativeTsn === "number" &&
          sctp.sackMisOrdered instanceof Set
        ) {
          const sack = chunk as { cumulativeTsn: number; gaps: Array<[number, number]> };
          const gaps: Array<[number, number]> = [];
          let gapNext = -1;
          for (const tsn of [...sctp.sackMisOrdered].sort(tsnCompare)) {
            const pos = (tsn - sack.cumulativeTsn) >>> 0;
            if (pos === 0 || pos > 0xffff) continue;
            if (gaps.length > 0 && tsn === gapNext) {
              gaps[gaps.length - 1]![1] = pos;
            } else {
              gaps.push([pos, pos]);
            }
            gapNext = tsnPlusOne(tsn);
          }
          sack.gaps = gaps;
        } else if (
          piggybackSackRemaining > 0 &&
          sctp.associationState === SCTP_ESTABLISHED_STATE &&
          typeof sctp.lastReceivedTsn === "number" &&
          sctp.sackMisOrdered instanceof Set &&
          sctp.sackMisOrdered.size === 0 &&
          chunk &&
          typeof chunk === "object" &&
          (chunk as { type?: unknown }).type === 0 &&
          typeof (chunk as { tsn?: unknown }).tsn === "number" &&
          Buffer.isBuffer((chunk as { userData?: unknown }).userData)
        ) {
          const dataBytes = (chunk as { bytes?: unknown }).bytes;
          if (Buffer.isBuffer(dataBytes) && dataBytes.length <= WERIFT_USERDATA_MAX_LENGTH + 32) {
            piggybackSackRemaining -= 1;
            const sackBuf = Buffer.allocUnsafe(16);
            sackBuf.writeUInt8(3, 0); // SCTP SACK chunk type
            sackBuf.writeUInt8(0, 1); // flags
            sackBuf.writeUInt16BE(16, 2); // chunk length (header only, 0 gaps, 0 duplicates)
            sackBuf.writeUInt32BE(sctp.lastReceivedTsn >>> 0, 4);
            const rwnd =
              typeof sctp.advertisedRwnd === "number" && Number.isFinite(sctp.advertisedRwnd)
                ? Math.max(0, Math.floor(sctp.advertisedRwnd)) >>> 0
                : 1024 * 1024;
            sackBuf.writeUInt32BE(rwnd, 8);
            sackBuf.writeUInt16BE(0, 12);
            sackBuf.writeUInt16BE(0, 14);
            return rawSendChunk({ bytes: Buffer.concat([sackBuf, dataBytes]) });
          }
        }
        return rawSendChunk(chunk);
      };
    }
  }

  // Fix #3: werift@0.22.2 `timer3Restart` passes `this.rto` (seconds) instead of `this.rto * 1000` (ms).
  sctp.timer3Restart = () => {
    sctp.timer3Cancel!();
    sctp.timer3Handle = setTimeout(() => sctp.timer3Expired!(), rtoDelayMs());
    sctp.timer3Handle.unref?.();
  };

  let transmitting = false;
  let transmitAgain = false;
  let stashedSendTimer: ReturnType<typeof setTimeout> | undefined;
  let bulkResumeScheduled = false;

  const maybeScheduleBulkResume = (): void => {
    if (
      bulkResumeScheduled ||
      sctp.outboundQueue!.length > HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS ||
      typeof sctp.__hpOnBulkResume !== "function"
    ) {
      return;
    }
    bulkResumeScheduled = true;
    queueMicrotask(() => {
      bulkResumeScheduled = false;
      if ((sctp.outboundQueue?.length ?? 0) <= HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS) {
        sctp.__hpOnBulkResume?.();
      }
    });
  };

  const dequeueNextOutbound = (): WeriftSctpChunk | undefined => {
    const q = sctp.outboundQueue!;
    if (q.length === 0) return undefined;
    if (fastStreamIds.size > 0) {
      for (let i = 0; i < q.length; i++) {
        const sid = q[i]?.streamId;
        if (typeof sid === "number" && fastStreamIds.has(sid)) {
          return q.splice(i, 1)[0];
        }
      }
    }
    return q.shift();
  };

  // Fix #2: serialized `transmit()` with strict RFC 9260 `cwnd` enforcement that preserves
  // remaining `outboundQueue` chunks when `flightSize >= cwnd` instead of clearing the queue,
  // preempts bulk chunks for registered interactive `hp-fast` stream chunks, and wakes
  // `safeFlush` as soon as `outboundQueue` drains to `<= HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS`
  // (eliminating sawtooth wait-until-zero pipeline stalls on WAN links).
  const runTransmit = async () => {
    if (sctp.forwardTsnChunk) {
      await sctp.sendChunk!(sctp.forwardTsnChunk).catch(() => {});
      sctp.forwardTsnChunk = undefined;
      if (!sctp.timer3Handle) {
        sctp.timer3Start!();
      }
    }
    const burstSize = isRealWeriftSctp
      ? sctp.fastRecoveryExit !== undefined
        ? HP_SCTP_FAST_RECOVERY_BURST_CHUNKS * WERIFT_USERDATA_MAX_LENGTH
        : HP_SCTP_NORMAL_BURST_CHUNKS * WERIFT_USERDATA_MAX_LENGTH
      : sctp.fastRecoveryExit !== undefined
        ? 2 * WERIFT_USERDATA_MAX_LENGTH
        : 4 * WERIFT_USERDATA_MAX_LENGTH;
    const baseCwnd = typeof sctp.cwnd === "number" && sctp.cwnd > 0 ? sctp.cwnd : 3 * WERIFT_USERDATA_MAX_LENGTH;
    const cwnd = Math.min((sctp.flightSize ?? 0) + burstSize, baseCwnd);
    let retransmitEarliest = true;
    for (const dataChunk of sctp.sentQueue!) {
      if (dataChunk.retransmit) {
        if (sctp.fastRecoveryTransmit) {
          sctp.fastRecoveryTransmit = false;
        } else if ((sctp.flightSize ?? 0) >= cwnd) {
          if (!sctp.timer3Handle) sctp.timer3Start!();
          maybeScheduleBulkResume();
          return;
        }
        sctp.flightSizeIncrease!(dataChunk);
        dataChunk.misses = 0;
        dataChunk.retransmit = false;
        dataChunk.sentCount += 1;
        if (isRealWeriftSctp) {
          void sctp.sendChunk!(dataChunk).catch(() => {});
        } else {
          await sctp.sendChunk!(dataChunk).catch(() => {});
        }
        if (retransmitEarliest) {
          retransmitEarliest = false;
          sctp.timer3Restart!();
        }
      }
    }

    while (sctp.outboundQueue!.length > 0) {
      const inFlight = sctp.flightSize ?? 0;
      if (inFlight >= cwnd && inFlight > 0) {
        if (!sctp.timer3Handle && sctp.sentQueue!.length > 0) sctp.timer3Start!();
        maybeScheduleBulkResume();
        return;
      }
      const chunk = dequeueNextOutbound();
      if (!chunk) {
        maybeScheduleBulkResume();
        return;
      }
      sctp.sentQueue!.push(chunk);
      sctp.flightSizeIncrease!(chunk);
      chunk.sentCount += 1;
      chunk.sentTime = Date.now() / 1000;
      if (isRealWeriftSctp) {
        void sctp.sendChunk!(chunk).catch(() => {});
      } else {
        await sctp.sendChunk!(chunk).catch(() => {});
      }
      if (!sctp.timer3Handle) {
        sctp.timer3Start!();
      }
    }
    if (!sctp.timer3Handle && sctp.sentQueue!.length > 0) {
      sctp.timer3Start!();
    }
    maybeScheduleBulkResume();
    sctp.flush!.execute();
    if (isRealWeriftSctp && typeof sctp.onSackReceived === "function") {
      queueMicrotask(() => {
        if (sctp.outboundQueue!.length === 0) {
          void sctp.onSackReceived?.().catch(() => {});
        }
      });
    }
  };

  const safeTransmit = async () => {
    const calledFromNonBlockingSend = stashedSendTimer !== undefined;
    if (calledFromNonBlockingSend) {
      sctp.timer3Handle = stashedSendTimer;
      stashedSendTimer = undefined;
      const curCwnd =
        typeof sctp.cwnd === "number" && sctp.cwnd > 0 ? sctp.cwnd : 3 * WERIFT_USERDATA_MAX_LENGTH;
      if (
        sctp.outboundQueue!.length === 0 ||
        (sctp.flightSize ?? 0) >= curCwnd ||
        sctp.sentQueue!.some((c) => Boolean(c.retransmit))
      ) {
        return;
      }
    }
    if (transmitting) {
      transmitAgain = true;
      return;
    }
    transmitting = true;
    try {
      do {
        transmitAgain = false;
        await runTransmit();
      } while (transmitAgain);
    } finally {
      transmitting = false;
    }
  };
  sctp.transmit = safeTransmit;

  // Fix #1 & #7: pipeline `send()` whenever `flightSize < cwnd` and no chunk is pending
  // retransmission, and prevent werift's `send()` from blocking `dataChannelFlush()` on
  // `await this.flush.asPromise()` when `outboundQueue` exceeds one `cwnd` window.
  const origSend = sctp.send!.bind(sctp);
  sctp.send = (...args: unknown[]) => {
    if (isRealWeriftSctp && sctp.timer3Handle) {
      stashedSendTimer = sctp.timer3Handle;
      sctp.timer3Handle = undefined;
      try {
        return origSend(...args);
      } finally {
        if (stashedSendTimer !== undefined) {
          if (!sctp.timer3Handle) sctp.timer3Handle = stashedSendTimer;
          stashedSendTimer = undefined;
        }
      }
    }
    const p = origSend(...args);
    const curCwnd = typeof sctp.cwnd === "number" && sctp.cwnd > 0 ? sctp.cwnd : 3 * WERIFT_USERDATA_MAX_LENGTH;
    if (
      sctp.timer3Handle &&
      sctp.outboundQueue!.length > 0 &&
      (sctp.flightSize ?? 0) < curCwnd &&
      !sctp.sentQueue!.some((c) => Boolean(c.retransmit))
    ) {
      void safeTransmit().catch(() => {});
    }
    return p;
  };
  return true;
}

/**
 * Patches `werift`'s `RTCSctpTransport.dataChannelFlush()` to eliminate its re-entrancy race
 * (unconditionally resetting `dataChannelQueue = []`), unblock interactive sends behind bulk
 * `outboundQueue` backpressure, and prioritize DCEP / `hp-fast` frames ahead of bulk channels.
 */
export function patchWeriftSctpTransport(sctpTransport: WeriftSctpTransportInternals | undefined): void {
  if (!sctpTransport || sctpTransport.__hpFlushPatched) return;
  if (
    typeof sctpTransport.dataChannelFlush !== "function" ||
    !Array.isArray(sctpTransport.dataChannelQueue) ||
    !sctpTransport.sctp
  ) {
    return;
  }
  sctpTransport.__hpFlushPatched = true;
  const sctp = sctpTransport.sctp;
  const isRealWeriftSctp =
    typeof sctp.updateRto === "function" && typeof sctp.maybeAbandon === "function";
  let flushing = false;
  let flushAgain = false;

  /** Max byte size of a JSON heartbeat frame (`ping`/`pong`/`welcome`) granted high-priority bypass on `hp-rpc`. */
  const MAX_HEARTBEAT_BYPASS_BYTES = 4096;
  const isControlHeartbeatPayload = (userData: Buffer | undefined): boolean => {
    if (!userData || userData.length === 0 || userData.length > MAX_HEARTBEAT_BYPASS_BYTES) return false;
    const prefix = userData.subarray(0, Math.min(userData.length, 32)).toString("utf8");
    return (
      prefix.startsWith('{"type":"pong"') ||
      prefix.startsWith('{"type":"ping"') ||
      prefix.startsWith('{"type":"welcome"')
    );
  };

  const isHighPriority = (
    entry: NonNullable<WeriftSctpTransportInternals["dataChannelQueue"]>[number],
  ): boolean =>
    entry[1] === WEBRTC_DCEP_PPID ||
    entry[0]?.label === WEBRTC_FAST_CHANNEL ||
    (entry[0]?.label === WEBRTC_RPC_CHANNEL && isControlHeartbeatPayload(entry[2]));

  const pickNextIndex = (
    queue: NonNullable<WeriftSctpTransportInternals["dataChannelQueue"]>,
    bulkPaused: boolean,
  ): number => {
    for (let i = 0; i < queue.length; i++) {
      if (isHighPriority(queue[i]!)) return i;
    }
    return bulkPaused ? -1 : 0;
  };

  const safeFlush = async (): Promise<void> => {
    if (flushing) {
      flushAgain = true;
      return;
    }
    flushing = true;
    try {
      do {
        flushAgain = false;
        if (sctp.associationState !== SCTP_ESTABLISHED_STATE) return;
        const queue = sctpTransport.dataChannelQueue!;
        while (queue.length > 0) {
          const outboundLen = sctp.outboundQueue?.length ?? 0;
          const bulkPaused = outboundLen >= HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS;
          const idx = pickNextIndex(queue, bulkPaused);
          if (idx < 0) break;
          const [channel, protocol, userData] = queue.splice(idx, 1)[0]!;
          let streamId = channel.id;
          if (streamId === undefined) {
            streamId = sctpTransport.dataChannelId ?? 0;
            const map = sctpTransport.dataChannels ?? {};
            while (Object.hasOwn(map, String(streamId))) {
              streamId += 2;
            }
            map[streamId] = channel;
            channel.setId?.(streamId);
          }
          if (channel.label === WEBRTC_FAST_CHANNEL && typeof streamId === "number") {
            (sctp.__hpFastStreamIds ??= new Set<number>()).add(streamId);
          }
          if (protocol === WEBRTC_DCEP_PPID) {
            const p = sctp.send!(streamId, protocol, userData, { ordered: true });
            if (isRealWeriftSctp) {
              void p?.catch(() => {});
            } else {
              await p;
            }
          } else {
            // werift-sctp compares `chunk.expiry < Date.now() / 1000` (epoch seconds).
            const expiry = channel.maxPacketLifeTime
              ? Date.now() / 1000 + channel.maxPacketLifeTime / 1000
              : undefined;
            const p = sctp.send!(streamId, protocol, userData, {
              expiry,
              maxRetransmits: channel.maxRetransmits,
              ordered: channel.ordered,
            });
            // Fix #11: werift-sctp's `send()` enqueues DataChunks + increments `outboundStreamSeq`
            // synchronously, then blocks on `while (outboundQueue.length) await flush.asPromise()`.
            // Never await that blocking tail inside `safeFlush`, or `flushing = true` starves
            // `hp-fast` pongs and `terminal.input` behind any bulk frame exceeding `cwnd`.
            if (isRealWeriftSctp) {
              void p?.catch(() => {});
            } else {
              await p;
            }
            channel.addBufferedAmount?.(-userData.length);
          }
        }
      } while (flushAgain);
    } finally {
      flushing = false;
    }
  };

  sctpTransport.dataChannelFlush = safeFlush;
  sctp.__hpOnBulkResume = () => {
    if ((sctpTransport.dataChannelQueue?.length ?? 0) > 0) {
      void safeFlush().catch(() => {});
    }
  };
  sctp.flush?.subscribe?.(() => {
    if ((sctpTransport.dataChannelQueue?.length ?? 0) > 0) {
      void safeFlush().catch(() => {});
    }
  });
}

function enableWeriftSctpPipelining(pc: RTCPeerConnection, log?: (msg: string) => void): void {
  const sctpTransport = (pc as unknown as { sctpTransport?: WeriftSctpTransportInternals }).sctpTransport;
  patchWeriftSctpInternals(sctpTransport?.sctp, log);
  patchWeriftSctpTransport(sctpTransport);
}

export interface WaitBufferedAmountOptions {
  pollMs?: number;
  progressStallMs?: number;
  maxWaitMs?: number;
  now?: () => number;
}

/**
 * Progress-aware stall watchdog waiting for `dc.bufferedAmount <= threshold`.
 * Resets its stall clock whenever `bufferedAmount` drops below `minSeenBuffered`, so steady WAN
 * transfers that take >2s to drain 512 KiB continue cleanly without falsely triggering stall eviction.
 * Returns `true` when drained (`<= threshold`), or `false` if the channel closes, makes zero drain
 * progress for `progressStallMs`, or exceeds `maxWaitMs`.
 */
export interface BufferedAmountWatchChannel {
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold?: number;
  readonly bufferedAmountLow?: {
    subscribe: (cb: () => void) => { unSubscribe: () => void };
  };
}

export async function waitBufferedAmountBelow(
  dc: BufferedAmountWatchChannel,
  threshold: number,
  opts?: WaitBufferedAmountOptions,
): Promise<boolean> {
  if (dc.readyState !== "open") return false;
  if (dc.bufferedAmount <= threshold) return true;
  const pollMs = Math.max(1, opts?.pollMs ?? WEBRTC_DC_DRAIN_POLL_MS);
  const progressStallMs = Math.max(pollMs, opts?.progressStallMs ?? WEBRTC_DC_PROGRESS_STALL_MS);
  const maxWaitMs = Math.max(progressStallMs, opts?.maxWaitMs ?? WEBRTC_DC_MAX_WAIT_MS);
  const nowFn = opts?.now ?? Date.now;
  try {
    dc.bufferedAmountLowThreshold = threshold;
  } catch {
    // ignore in minimal mock DataChannel shims
  }
  return await new Promise<boolean>((resolve) => {
    let done = false;
    const startedAt = nowFn();
    let lastProgressAt = startedAt;
    let minSeenBuffered = dc.bufferedAmount;

    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      sub?.unSubscribe?.();
      resolve(ok);
    };

    const check = () => {
      if (dc.readyState !== "open") {
        finish(false);
        return;
      }
      const cur = dc.bufferedAmount;
      if (cur <= threshold) {
        finish(true);
        return;
      }
      const now = nowFn();
      if (cur < minSeenBuffered) {
        minSeenBuffered = cur;
        lastProgressAt = now;
      }
      if (now - lastProgressAt >= progressStallMs || now - startedAt >= maxWaitMs) {
        finish(false);
      }
    };

    const sub = dc.bufferedAmountLow?.subscribe?.(() => check());
    const poll = setInterval(check, pollMs);
    poll.unref?.();
  });
}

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
  private opts: WebRtcDirectServerOptions;
  private relayStunUrls: string[] = [];
  private peers = new Map<string, ActivePeer>();
  private seq = 0;
  private sweeper: NodeJS.Timeout;
  private stopped = false;

  constructor(opts: WebRtcDirectServerOptions) {
    this.opts = opts;
    this.setRelayStunUrls(opts.relayStunUrls);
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

    const { RTCPeerConnection: PeerConnection, parseIceServers, serverReflexiveCandidate } = await loadWerift();
    if (this.stopped) throw new Error("direct links are off");
    const stunEndpoints = stunUrlList.flatMap((urls) => {
      const addr = parseIceServers([{ urls }]).stunServer;
      return addr && Number.isInteger(addr[1]) ? [addr] : [];
    });
    const pc = new PeerConnection({
      iceServers: iceServers.map((s) => ({ ...s, urls: normalizeStunUrl(s.urls) ?? s.urls })),
      iceInterfaceAddresses: antiTun.iceInterfaceAddresses,
      iceAdditionalHostAddresses: hostAddrs.length > 0 ? hostAddrs : undefined,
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
      iceUseIpv6: false,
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
        this.attachPutChannel(dc, touch);
      } else if (dc.label === WEBRTC_GET_CHANNEL) {
        this.attachGetChannel(dc, touch);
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
      patchIceConnections();
      const answer = await pc.createAnswer();
      patchIceConnections();
      const setLocalPromise = pc.setLocalDescription(answer);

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
      try {
        if (bytes.byteLength <= WEBRTC_BIN_CHUNK_BYTES) {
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
        const total = Math.ceil(bytes.byteLength / WEBRTC_BIN_CHUNK_BYTES);
        if (total > 65535) return false;
        const msgSeq = (++binSeq) >>> 0;
        const src = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let idx = 0; idx < total; idx++) {
          const start = idx * WEBRTC_BIN_CHUNK_BYTES;
          const end = Math.min(bytes.byteLength, start + WEBRTC_BIN_CHUNK_BYTES);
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

    if (dc.readyState === "open") {
      emitWelcome();
    } else {
      dc.stateChanged.subscribe((state) => {
        if (state === "open") emitWelcome();
        else if (state === "closed" || state === "closing") handleClosed();
      });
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

  private attachPutChannel(dc: RTCDataChannel, touch: () => void): void {
    let writer: DirectUploadWriter | null = null;
    let chain: Promise<void> = Promise.resolve();
    let failed = false;

    const fail = (message: string) => {
      if (failed) return;
      failed = true;
      writer?.abort(message);
      writer = null;
      sendJson(dc, { type: "error", message });
      try {
        dc.close();
      } catch {
        // ignore
      }
    };

    dc.stateChanged.subscribe((st) => {
      if (st === "closed" || st === "closing") {
        if (writer) {
          writer.abort("datachannel closed");
          writer = null;
        }
      }
    });

    dc.onMessage.subscribe((raw) => {
      touch();
      if (failed) return;
      chain = chain.then(async () => {
        if (failed) return;
        try {
          if (typeof raw === "string") {
            const parsed = JSON.parse(raw) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
            const msg = parsed as { type?: string; token?: string };
            if (msg.type === "put") {
              if (writer) throw new Error("upload already initialized");
              const w = this.opts.chunkedPut.openDirectStream(typeof msg.token === "string" ? msg.token : "");
              if (!w) {
                fail("upload session not found");
                return;
              }
              writer = w;
              sendJson(dc, { type: "ready" });
              return;
            }
            if (msg.type === "eof") {
              if (!writer) {
                fail("upload not initialized");
                return;
              }
              const current = writer;
              writer = null;
              const receivedBytes = await current.finish();
              this.opts.log?.("info", "files", `direct-put (webrtc) received ${receivedBytes} bytes`, {
                name: current.name,
                total: current.totalBytes,
              });
              sendJson(dc, { type: "done", receivedBytes });
              return;
            }
            return;
          }
          if (!writer) {
            fail("upload not initialized before binary chunk");
            return;
          }
          await writer.write(raw);
        } catch (err) {
          fail((err as Error)?.message || "webrtc upload failed");
        }
      });
    });
  }

  private attachGetChannel(dc: RTCDataChannel, touch: () => void): void {
    let started = false;

    dc.onMessage.subscribe((raw) => {
      touch();
      if (started || typeof raw !== "string") return;
      let msg: { type?: string; token?: string; path?: string; start?: number; end?: number };
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        msg = parsed as typeof msg;
      } catch {
        return;
      }
      if (msg.type !== "get" || typeof msg.token !== "string") return;
      started = true;

      void (async () => {
        let stream: import("node:fs").ReadStream | null = null;
        let closed = false;
        const closeSub = dc.stateChanged.subscribe((st) => {
          if (st === "closed" || st === "closing") {
            closed = true;
            stream?.destroy();
          }
        });
        try {
          const opened = await this.opts.portalTickets.openDirectRead({
            token: msg.token!,
            relPath: typeof msg.path === "string" ? msg.path : "",
            start: typeof msg.start === "number" ? msg.start : undefined,
            end: typeof msg.end === "number" ? msg.end : undefined,
            chunkBytes: WEBRTC_BIN_CHUNK_BYTES,
          });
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
              for (let off = 0; off < buf.length; off += WEBRTC_BIN_CHUNK_BYTES) {
                if (closed || dc.readyState !== "open") break;
                const slice = buf.subarray(off, Math.min(buf.length, off + WEBRTC_BIN_CHUNK_BYTES));
                if (dc.bufferedAmount > DC_HIGH_WATER) {
                  const drained = await waitBufferedAmountBelow(dc, DC_LOW_WATER);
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
                dc.send(slice);
                totalSent += slice.length;
              }
            }
          }
          if (!closed && dc.readyState === "open") {
            sendJson(dc, { type: "eof", bytes: totalSent });
          }
        } catch (err) {
          stream?.destroy();
          sendJson(dc, { type: "error", message: (err as Error)?.message || "direct read failed" });
        } finally {
          closeSub.unSubscribe();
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
