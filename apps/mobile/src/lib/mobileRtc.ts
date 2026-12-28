/** Data-only WebRTC. Signaling is an authenticated relay RPC, never a raw endpoint. */
import {
  WEBRTC_BIN_CHUNK_BYTES,
  WEBRTC_CHUNK_CHARS,
  WEBRTC_GATHER_BUDGET_MS,
  WEBRTC_PORTAL_CHANNEL,
  WEBRTC_RPC_CHANNEL,
  decodeBinaryPortalStreamFrame,
  mergeWebRtcCandidates,
  payloadBytes,
  resolveDefaultWebRtcStunPool,
  selectWebRtcStunUrls,
  splitWebRtcRpcPayload,
  type TransportTraffic,
  type WebRtcAnswerResult,
  type WebRtcOfferParams,
  type WebRtcStunPool,
} from "@herdr-pocket/protocol";
import { bytesToBase64, decodeBase64ToBytes } from "./filePreview";
import {
  createNativeDynamicChannelRegistry,
  executeMobileRtcGetFile,
  executeMobileRtcPutFile,
  type MobileRtcDynamicChannel,
  type MobileRtcGetFileOptions,
  type MobileRtcGetFileRequest,
  type MobileRtcGetFileResult,
  type MobileRtcPutFileOptions,
  type MobileRtcPutFileSource,
} from "./mobileRtcFileTransfer";
import type { PocketRtcEvent } from "../../modules/pocket-native";

// Mirror hostd's incomplete RPC budget. Both lanes share it, including out-of-order images.
export const MOBILE_RTC_LIMITS = {
  entries: 16,
  bytes: 32 * 1024 * 1024,
  ttlMs: 30_000,
  parts: 2048,
  // hostd emits 12 hex characters per id. Leave room for future UUIDs.
  idChars: 64,
  // Same high water mark as the desktop sender. No unbounded JS send queue.
  highWater: 512 * 1024,
} as const;
// Match desktop's separate non-trickle gather, relay RPC and post-answer ICE budgets.
export const MOBILE_RTC_SIGNAL_MS = 12_000;
const ICE_DEADLINE_MS = 6_500;
const BINARY_PACKET = 0x504b4231; // PKB1
const BINARY_PART = 0x504b4331; // PKC1
const PART_HEADER = 12;

type Frame = { type: string; device?: string; id?: string; event?: unknown };
type PartialPacket = { parts: (string | Uint8Array)[]; received: number; bytes: number; expires: number };

function parseFrame(text: string): Frame | null {
  try {
    const frame = JSON.parse(text);
    return frame && typeof frame.type === "string" ? frame : null;
  } catch {
    return null;
  }
}

function encodePortalBytesBase64Fast(bytes: Uint8Array): string {
  const nativeFn = (
    globalThis as { expo?: { modules?: { PocketNative?: { bytesToBase64?: (b: Uint8Array) => string } } } }
  ).expo?.modules?.PocketNative?.bytesToBase64;
  if (typeof nativeFn === "function") {
    try {
      const out = nativeFn(bytes);
      if (typeof out === "string" && out.length > 0) return out;
    } catch {
      // fall back to pure JS encoder
    }
  }
  return bytesToBase64(bytes);
}

function portalFrame(packet: Uint8Array): Frame | null {
  const decoded = decodeBinaryPortalStreamFrame(packet);
  if (
    !decoded?.bytes.length ||
    (decoded.meta.byteLength !== undefined && decoded.meta.byteLength !== decoded.bytes.length)
  )
    return null;
  // Pass rawBytes zero-copy so MobilePortalModal can coalesce bursts and encode only the winning frame
  // via native Base64; keep a lazy cached `data` getter for backward-compatible callers and tests.
  let cachedBase64: string | undefined;
  const event: Record<string, unknown> = {
    ...decoded.meta,
    kind: "portal_frame",
    rawBytes: decoded.bytes,
    byteLength: decoded.bytes.byteLength,
    transport: "webrtc-p2p",
  };
  Object.defineProperty(event, "data", {
    enumerable: true,
    configurable: true,
    get() {
      if (cachedBase64 === undefined) cachedBase64 = encodePortalBytesBase64Fast(decoded.bytes);
      return cachedBase64;
    },
  });
  return {
    type: "stream_event",
    id: decoded.id,
    event,
  };
}

export class MobileRtcAssembler {
  private readonly partials = new Map<string, PartialPacket>();
  private readonly now: () => number;
  private bytes = 0;
  constructor(now = Date.now) {
    this.now = now;
  }
  get pending() {
    return this.partials.size;
  }
  get heldBytes() {
    return this.bytes;
  }
  clear() {
    this.partials.clear();
    this.bytes = 0;
  }

  private drop(key: string, entry: PartialPacket) {
    this.partials.delete(key);
    this.bytes -= entry.bytes;
  }

  private append(key: string, idx: number, total: number, part: string | Uint8Array, now: number): Frame | null {
    if (
      !Number.isInteger(idx) ||
      !Number.isInteger(total) ||
      total < 1 ||
      total > MOBILE_RTC_LIMITS.parts ||
      idx < 0 ||
      idx >= total
    )
      return null;
    let entry = this.partials.get(key);
    if (!entry) {
      if (this.pending >= MOBILE_RTC_LIMITS.entries) return null;
      entry = { parts: new Array(total), received: 0, bytes: 0, expires: now + MOBILE_RTC_LIMITS.ttlMs };
      this.partials.set(key, entry);
    }
    if (entry.parts.length !== total || entry.parts[idx] !== undefined) return null;
    const size = typeof part === "string" ? part.length * 2 : part.byteLength;
    if (this.bytes + size > MOBILE_RTC_LIMITS.bytes) {
      this.drop(key, entry);
      return null;
    }
    entry.parts[idx] = part;
    entry.bytes += size;
    this.bytes += size;
    if (++entry.received < total) return null;
    this.drop(key, entry);
    if (typeof part === "string") return parseFrame(entry.parts.join(""));
    const packet = new Uint8Array(entry.bytes);
    for (let i = 0; i < total; i++) packet.set(entry.parts[i] as Uint8Array, i * WEBRTC_BIN_CHUNK_BYTES);
    return portalFrame(packet);
  }

  accept(data: unknown): Frame | null {
    const now = this.now();
    for (const [key, entry] of this.partials) if (entry.expires <= now) this.drop(key, entry);
    if (typeof data === "string") {
      // Each character in a JSON-encoded chunk can expand to a six-byte escape.
      if (data.length > WEBRTC_CHUNK_CHARS * 6) return null;
      const frame = parseFrame(data);
      if (frame?.type !== "__chunk") return frame;
      const { id, idx, total, part } = frame as Frame & { idx: number; total: number; part: string };
      if (
        typeof id !== "string" ||
        !id ||
        id.length > MOBILE_RTC_LIMITS.idChars ||
        typeof part !== "string" ||
        !part ||
        part.length > WEBRTC_CHUNK_CHARS
      )
        return null;
      return this.append("j" + id, idx, total, part, now);
    }
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : null;
    if (!bytes || bytes.length < 4) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = view.getUint32(0);
    if (tag === BINARY_PACKET && bytes.length <= WEBRTC_BIN_CHUNK_BYTES + 4) return portalFrame(bytes.subarray(4));
    if (tag !== BINARY_PART || bytes.length <= PART_HEADER || bytes.length > PART_HEADER + WEBRTC_BIN_CHUNK_BYTES)
      return null;
    const idx = view.getUint16(8),
      total = view.getUint16(10);
    if (
      total > MOBILE_RTC_LIMITS.bytes / WEBRTC_BIN_CHUNK_BYTES ||
      (idx < total - 1 && bytes.length !== PART_HEADER + WEBRTC_BIN_CHUNK_BYTES)
    )
      return null;
    const part = bytes.buffer.byteLength === bytes.length ? bytes.subarray(PART_HEADER) : bytes.slice(PART_HEADER);
    return this.append("b" + view.getUint32(4), idx, total, part, now);
  }
}

// Only the data channel surface is needed. Do not register browser globals or request media access.
interface Channel {
  readyState: string;
  bufferedAmount: number;
  binaryType: string;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  /** Native sends are asynchronous. The browser sends synchronously. */
  onsent?: ((bytes: number) => void) | null;
  send(text: string): void;
  close(): void;
}
export interface MobileRtcIceStats {
  localCandidateType: string | null;
  remoteCandidateType: string | null;
  localIp: string | null;
  remoteIp: string | null;
  iceRttMs: number | null;
  udpLossRate: number | null;
}

interface Peer {
  connectionState: string;
  iceGatheringState: string;
  localDescription: { sdp: string } | null;
  onicecandidate: ((ev: { candidate: { candidate: string } | null }) => void) | null;
  onicegatheringstatechange: (() => void) | null;
  onconnectionstatechange: (() => void) | null;
  createDataChannel(label: string, options: { ordered: boolean }): Channel;
  /** Optional dynamic ordered binary DataChannel factory (`hp-get` / `hp-put`). Absent on older binaries. */
  createDynamicChannel?(label: string, options: { ordered: boolean }): MobileRtcDynamicChannel | null;
  createOffer(): Promise<{ type: "offer"; sdp: string }>;
  setLocalDescription(offer: { type: "offer"; sdp: string }): Promise<void>;
  setRemoteDescription(answer: { type: "answer"; sdp: string }): Promise<void>;
  getStats?(): Promise<{ forEach: (cb: (stat: unknown) => void) => void }>;
  /** Direct structured ICE stats from native `PocketRtc.stats` when available. */
  getNativeIceStats?(): Promise<MobileRtcIceStats | null>;
  close(): void;
}
type CreatePeer = (config: { iceServers: { urls: string }[] }) => Peer;
type Signaler = (params: WebRtcOfferParams) => Promise<WebRtcAnswerResult>;
type Options = {
  createPeer?: CreatePeer;
  iceServers?: readonly string[];
  relayStunUrls?: readonly string[];
  signal?: AbortSignal;
  traffic?: TransportTraffic;
};

// Native callback identity must survive reordering across multiple hosts, redials and cancellation.
let peerSerial = 0;
const nativePeers = new Map<string, (event: PocketRtcEvent) => void>();
let nativeListener: { remove(): void } | undefined;
const ACK_BATCH = 16; // Return credits in groups of 16 SCTP messages, not on every 32 KiB fragment.
async function loadPeerFactory(): Promise<CreatePeer> {
  const { PocketNative } = await import("../../modules/pocket-native");
  if (!PocketNative?.rtcOpen || !PocketNative.rtcSend || !PocketNative.rtcAnswer || !PocketNative.rtcClose) {
    throw Object.assign(new Error("WebRTC unavailable"), { code: "unsupported" });
  }
  return (config) => {
    const id = `p${++peerSerial}`;
    let closed = false,
      received = 0,
      rpcSctpBuffered = 0;
    let local: ((offer: { type: "offer"; sdp: string }) => void) | undefined;
    const dynRegistry =
      typeof PocketNative.rtcOpenChannel === "function" &&
      typeof PocketNative.rtcSendChannel === "function" &&
      typeof PocketNative.rtcCloseChannel === "function"
        ? createNativeDynamicChannelRegistry(
            id,
            {
              rtcOpenChannel: PocketNative.rtcOpenChannel.bind(PocketNative),
              rtcSendChannel: PocketNative.rtcSendChannel.bind(PocketNative),
              rtcCloseChannel: PocketNative.rtcCloseChannel.bind(PocketNative),
              rtcChannelConsumed: PocketNative.rtcChannelConsumed?.bind(PocketNative),
            },
            encodePortalBytesBase64Fast,
            ACK_BATCH,
            () => closed,
          )
        : null;
    let rpcPendingNative = 0;
    const makeChannel = (isRpc: boolean): Channel => ({
      readyState: "connecting",
      get bufferedAmount() {
        return isRpc ? rpcPendingNative + rpcSctpBuffered : 0;
      },
      set bufferedAmount(v: number) {
        if (isRpc) rpcPendingNative = Math.max(0, v);
      },
      binaryType: "arraybuffer",
      onmessage: null,
      onerror: null,
      onclose: null,
      onsent: null,
      send(text) {
        const bytes = payloadBytes(text);
        rpcPendingNative += bytes;
        try {
          PocketNative.rtcSend!(id, text);
        } catch (error) {
          rpcPendingNative = Math.max(0, rpcPendingNative - bytes);
          throw error;
        }
      },
      close() {
        this.readyState = "closed";
      },
    });
    const rpc = makeChannel(true),
      portal = makeChannel(false);
    const getNativeIceStats: (() => Promise<MobileRtcIceStats | null>) | undefined =
      typeof PocketNative.rtcStats === "function"
        ? async () => {
            if (closed) return null;
            try {
              const s = await PocketNative.rtcStats!(id);
              if (!s) return null;
              return {
                localCandidateType: typeof s.localCandidateType === "string" ? s.localCandidateType : null,
                remoteCandidateType: typeof s.remoteCandidateType === "string" ? s.remoteCandidateType : null,
                localIp: typeof s.localIp === "string" ? s.localIp : null,
                remoteIp: typeof s.remoteIp === "string" ? s.remoteIp : null,
                iceRttMs: typeof s.iceRttMs === "number" && Number.isFinite(s.iceRttMs) ? s.iceRttMs : null,
                udpLossRate: typeof s.udpLossRate === "number" && Number.isFinite(s.udpLossRate) ? s.udpLossRate : null,
              };
            } catch {
              return null;
            }
          }
        : undefined;
    const peer: Peer = {
      connectionState: "new",
      iceGatheringState: "new",
      localDescription: null,
      onicecandidate: null,
      onconnectionstatechange: null,
      onicegatheringstatechange: null,
      createDataChannel: (label) => (label === WEBRTC_RPC_CHANNEL ? rpc : portal),
      ...(dynRegistry ? { createDynamicChannel: (label, opts) => dynRegistry.open(label, opts.ordered) } : {}),
      ...(getNativeIceStats ? { getNativeIceStats } : {}),
      createOffer: () =>
        new Promise((resolve) => {
          local = resolve;
          PocketNative.rtcOpen!(
            id,
            config.iceServers.map((s) => s.urls),
            WEBRTC_RPC_CHANNEL,
            WEBRTC_PORTAL_CHANNEL,
          );
        }),
      // The native worker commits the offer before emitting local so no ICE callback is missed.
      async setLocalDescription(offer) {
        peer.localDescription = offer;
      },
      async setRemoteDescription(answer) {
        PocketNative.rtcAnswer!(id, answer.sdp);
      },
      close() {
        if (closed) return;
        closed = true;
        dynRegistry?.closeAll();
        nativePeers.delete(id);
        if (!nativePeers.size) {
          nativeListener?.remove();
          nativeListener = undefined;
        }
        PocketNative.rtcClose!(id);
      },
    };
    // One native event per fragment regardless of how many computers are connected.
    nativeListener ??= PocketNative.addListener("onRtc", (event) => nativePeers.get(event.id)?.(event));
    nativePeers.set(id, (event) => {
      if (closed) return;
      if (dynRegistry?.handleEvent(event)) return;
      const { kind, data, buffered } = event;
      switch (kind) {
        case "local":
          local?.({ type: "offer", sdp: data });
          local = undefined;
          break;
        case "candidate":
          peer.onicecandidate?.({ candidate: { candidate: data } });
          break;
        case "complete":
          peer.iceGatheringState = "complete";
          peer.onicegatheringstatechange?.();
          break;
        case "closed":
          dynRegistry?.closeAll();
          peer.connectionState = "closed";
          peer.onconnectionstatechange?.();
          break;
        case "sent": {
          const bytes = Number(data);
          if (Number.isSafeInteger(bytes) && bytes > 0 && bytes <= rpcPendingNative) {
            rpcPendingNative -= bytes;
            rpc.onsent?.(bytes);
          }
          if (typeof buffered === "number" && Number.isFinite(buffered) && buffered >= 0) rpcSctpBuffered = buffered;
          break;
        }
        case "buffered": {
          const nextBuf = typeof buffered === "number" && Number.isFinite(buffered) ? buffered : Number(data);
          if (Number.isFinite(nextBuf) && nextBuf >= 0) rpcSctpBuffered = nextBuf;
          break;
        }
        case "text":
        case "binary": {
          if (++received === ACK_BATCH) {
            PocketNative.rtcConsumed?.(id, received);
            received = 0;
          }
          if (kind === "text") {
            rpc.readyState = "open";
            rpc.onmessage?.({ data });
          } else portal.onmessage?.({ data: decodeBase64ToBytes(data) });
          break;
        }
      }
    });
    return peer;
  };
}

export class MobileRtc {
  private readonly pc: Peer;
  private readonly rpc: Channel;
  private readonly portal: Channel;
  private readonly traffic?: TransportTraffic;
  private readonly assembler = new MobileRtcAssembler();
  private closed = false;
  private seq = 0;
  onFrame?: (frame: Frame) => void;
  onClose?: () => void;

  constructor(pc: Peer, traffic?: TransportTraffic) {
    this.pc = pc;
    this.traffic = traffic;
    this.rpc = pc.createDataChannel(WEBRTC_RPC_CHANNEL, { ordered: true });
    if ("onsent" in this.rpc) this.rpc.onsent = (bytes) => traffic?.addBytes("webrtc-p2p", "tx", bytes);
    // Unordered, but reliable: a missing fragment must not freeze a static portal's final frame.
    this.portal = pc.createDataChannel(WEBRTC_PORTAL_CHANNEL, { ordered: false });
    for (const channel of [this.rpc, this.portal]) {
      channel.binaryType = "arraybuffer";
      channel.onmessage = ({ data }) => {
        if (this.closed) return;
        traffic?.add("webrtc-p2p", "rx", data);
        if (channel === this.portal && typeof data === "string") return;
        const frame = this.assembler.accept(data);
        if (frame) this.onFrame?.(frame);
      };
      channel.onclose = channel.onerror = () => this.close();
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") this.close();
    };
  }

  get open() {
    return !this.closed && this.rpc.readyState === "open";
  }

  /** True when the underlying Peer exposes dynamic ordered DataChannels (`hp-get` / `hp-put`). */
  get supportsFileTransfer(): boolean {
    return this.open && typeof this.pc.createDynamicChannel === "function";
  }

  /** Downloads a file or byte range directly over a dedicated `hp-get` DataChannel. */
  async getFile(
    req: MobileRtcGetFileRequest,
    opts: MobileRtcGetFileOptions = {},
  ): Promise<MobileRtcGetFileResult | null> {
    if (!this.supportsFileTransfer) return null;
    return executeMobileRtcGetFile(
      (label, ordered) => (this.open ? this.pc.createDynamicChannel?.(label, { ordered }) ?? null : null),
      req,
      { ...opts, traffic: opts.traffic ?? this.traffic },
    );
  }

  /** Uploads a file directly over a dedicated `hp-put` DataChannel. */
  async putFile(
    token: string,
    source: MobileRtcPutFileSource,
    opts: MobileRtcPutFileOptions = {},
  ): Promise<boolean> {
    if (!this.supportsFileTransfer) return false;
    return executeMobileRtcPutFile(
      (label, ordered) => (this.open ? this.pc.createDynamicChannel?.(label, { ordered }) ?? null : null),
      token,
      source,
      { ...opts, traffic: opts.traffic ?? this.traffic },
    );
  }

  /** Samples selected candidate-pair IP/type/RTT/loss stats when supported by the underlying Peer. */
  async sampleIceStats(): Promise<MobileRtcIceStats | null> {
    if (this.closed) return null;
    if (typeof this.pc.getNativeIceStats === "function") {
      try {
        const nativeStats = await this.pc.getNativeIceStats();
        if (nativeStats) return nativeStats;
      } catch {
        // fall through to getStats if provided
      }
    }
    if (typeof this.pc.getStats !== "function") return null;
    try {
      const report = await this.pc.getStats();
      let selected: Record<string, unknown> | null = null;
      const locals = new Map<string, Record<string, unknown>>();
      const remotes = new Map<string, Record<string, unknown>>();
      report.forEach((raw) => {
        const s = raw as Record<string, unknown>;
        if (s.type === "local-candidate" && typeof s.id === "string") locals.set(s.id, s);
        else if (s.type === "remote-candidate" && typeof s.id === "string") remotes.set(s.id, s);
        else if (s.type === "candidate-pair") {
          if (s.nominated || s.selected) selected = s;
          else if (!selected && s.state === "succeeded") selected = s;
        }
      });
      if (!selected) return null;
      const pair = selected as Record<string, unknown>;
      const loc = typeof pair.localCandidateId === "string" ? locals.get(pair.localCandidateId) : undefined;
      const rem = typeof pair.remoteCandidateId === "string" ? remotes.get(pair.remoteCandidateId) : undefined;
      const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
      const rttSec = typeof pair.currentRoundTripTime === "number" ? pair.currentRoundTripTime : null;
      const iceRttMs = rttSec !== null && Number.isFinite(rttSec) && rttSec >= 0 ? Math.round(rttSec * 1000) : null;
      const reqSent = typeof pair.requestsSent === "number" ? pair.requestsSent : undefined;
      const resRecv = typeof pair.responsesReceived === "number" ? pair.responsesReceived : undefined;
      const pktsSent = typeof pair.packetsSent === "number" ? pair.packetsSent : undefined;
      const pktsLost = typeof pair.packetsLost === "number" ? pair.packetsLost : undefined;
      let udpLossRate: number | null = null;
      if (reqSent !== undefined && resRecv !== undefined && reqSent >= 4) {
        const lost = Math.max(0, reqSent - resRecv);
        udpLossRate = lost >= 2 ? Math.min(1, lost / reqSent) : 0;
      } else if (pktsSent !== undefined && pktsLost !== undefined && pktsSent >= 4) {
        udpLossRate = pktsLost >= 2 ? Math.min(1, pktsLost / pktsSent) : 0;
      }
      return {
        localCandidateType: str(loc?.candidateType),
        remoteCandidateType: str(rem?.candidateType),
        localIp: str(loc?.address ?? loc?.ip),
        remoteIp: str(rem?.address ?? rem?.ip),
        iceRttMs,
        udpLossRate,
      };
    } catch {
      return null;
    }
  }

  send(json: string): "sent" | "not_open" | "send_error" | "partial" | "busy" {
    if (!this.open) return "not_open";
    // Reserve the complete encoded batch before the first send. Native acknowledgements are
    // asynchronous. Overflow is still safe to send once over the relay, never half on each route.
    const room = MOBILE_RTC_LIMITS.highWater - this.rpc.bufferedAmount;
    if (json.length > room) return "busy";
    const parts = splitWebRtcRpcPayload(json);
    const id = (++this.seq).toString(36);
    let totalBytes = 0;
    for (let idx = 0; idx < parts.length; idx++) {
      if (parts.length > 1)
        parts[idx] = JSON.stringify({ type: "__chunk", id, idx, total: parts.length, part: parts[idx] });
      totalBytes += payloadBytes(parts[idx]);
      if (totalBytes > room) return "busy";
    }
    for (let idx = 0; idx < parts.length; idx++) {
      try {
        if (!this.open) return idx ? "partial" : "send_error";
        this.rpc.send(parts[idx]!);
        if (!("onsent" in this.rpc)) this.traffic?.add("webrtc-p2p", "tx", parts[idx]);
      } catch {
        return idx ? "partial" : "send_error";
      }
    }
    return "sent";
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pc.onicecandidate = this.pc.onicegatheringstatechange = this.pc.onconnectionstatechange = null;
    for (const channel of [this.rpc, this.portal]) {
      channel.onmessage = channel.onclose = channel.onerror = null;
      if ("onsent" in channel) channel.onsent = null;
      try {
        channel.close();
      } catch {
        /* closed by native */
      }
    }
    try {
      this.pc.close();
    } catch {
      /* closed by native */
    }
    this.assembler.clear();
    this.onFrame = undefined;
    const notify = this.onClose;
    this.onClose = undefined;
    notify?.();
  }
}

async function dialOnce(
  to: string,
  signalWebRtc: Signaler,
  options: Options,
  createPeer: CreatePeer,
  pool?: WebRtcStunPool,
  includeRelayStun = true,
): Promise<MobileRtc> {
  const { signal } = options;
  const urls =
    options.iceServers ??
    selectWebRtcStunUrls({
      ...(pool && (!includeRelayStun || pool === "cn") ? { pool } : {}),
      ...(includeRelayStun && options.relayStunUrls?.length ? { relayStunUrls: options.relayStunUrls } : {}),
    });
  const pc = createPeer({ iceServers: urls.map((url) => ({ urls: url })) });
  let rtc: MobileRtc;
  try {
    rtc = new MobileRtc(pc, options.traffic);
  } catch (error) {
    pc.close();
    throw error;
  }
  let stage: "gather" | "signal" | "ice" = "gather";
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let gatherTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectDial!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => {
    rejectDial = reject;
  });
  const abort = () => rejectDial(new Error("cancelled"));
  const arm = (ms: number) => {
    clearTimeout(deadline);
    deadline = setTimeout(() => rejectDial(new Error(`WebRTC ${stage} timeout`)), ms);
  };
  signal?.addEventListener("abort", abort, { once: true });
  rtc.onClose = () => rejectDial(new Error("WebRTC closed"));
  try {
    arm(ICE_DEADLINE_MS);
    const gathered: string[] = [];
    let finish!: () => void;
    const complete = new Promise<void>((resolve) => {
      finish = resolve;
    });
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) finish();
      else if (candidate.candidate) gathered.push(candidate.candidate);
    };
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const offer = await Promise.race([pc.createOffer(), failed]);
    await Promise.race([pc.setLocalDescription(offer), failed]);
    if (pc.iceGatheringState !== "complete") {
      gatherTimer = setTimeout(finish, WEBRTC_GATHER_BUDGET_MS);
      await Promise.race([complete, failed]);
      clearTimeout(gatherTimer);
    }
    pc.onicecandidate = pc.onicegatheringstatechange = null;
    const sdp = mergeWebRtcCandidates(pc.localDescription?.sdp ?? offer.sdp, gathered);
    stage = "signal";
    arm(MOBILE_RTC_SIGNAL_MS);
    const answer = await Promise.race([
      signalWebRtc({ type: "offer", sdp, ...(pool ? { stunPool: pool } : {}) }),
      failed,
    ]);
    if (!answer || answer.type !== "answer" || !answer.sdp || !answer.peerId) throw new Error("invalid WebRTC answer");
    stage = "ice";
    arm(ICE_DEADLINE_MS);
    const welcome = new Promise<void>((resolve, reject) => {
      rtc.onFrame = (frame) => {
        if (frame.type !== "welcome") return;
        if (frame.device !== to) reject(Object.assign(new Error("Unexpected WebRTC host"), { code: "forbidden" }));
        else resolve();
      };
    });
    await Promise.race([Promise.all([welcome, pc.setRemoteDescription({ type: "answer", sdp: answer.sdp })]), failed]);
    if (!rtc.open || signal?.aborted) throw new Error("WebRTC closed");
    rtc.onClose = rtc.onFrame = undefined;
    return rtc;
  } catch (error) {
    rtc.close();
    // Only the gather/ICE phases benefit from changing STUN. Never retry an authorization failure.
    if (stage !== "signal" && error instanceof Error && !("code" in error))
      throw Object.assign(error, { retryPool: true });
    throw error;
  } finally {
    clearTimeout(deadline);
    clearTimeout(gatherTimer);
    signal?.removeEventListener("abort", abort);
  }
}

export async function dialMobileRtc(to: string, signalWebRtc: Signaler, options: Options = {}): Promise<MobileRtc> {
  if (options.signal?.aborted) throw new Error("cancelled");
  const createPeer = options.createPeer ?? (await loadPeerFactory());
  if (options.signal?.aborted) throw new Error("cancelled");
  const primary = resolveDefaultWebRtcStunPool();
  try {
    return await dialOnce(
      to,
      signalWebRtc,
      options,
      createPeer,
      options.iceServers === undefined ? primary : undefined,
      true,
    );
  } catch (error) {
    if (options.signal?.aborted || options.iceServers !== undefined || !(error as { retryPool?: boolean })?.retryPool)
      throw error;
    return dialOnce(to, signalWebRtc, options, createPeer, primary === "cn" ? "global" : "cn", false);
  }
}
