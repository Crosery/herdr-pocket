/**
 * A direct link to one computer: the same calls and streams as through the relay, but straight to the
 * computer on the same network, via a VPN, or via a WebRTC DataChannel. LAN sockets use
 * a one-use direct.offer key and DirectCipher. WebRTC uses relay-authenticated SDP and DTLS.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import {
  DIRECT_FROM_PHONE, DIRECT_PATH, DirectCipher, classifyDirectRouteKind, computeInteractiveRttThresholdMs,
  decodeBinaryPortalStreamFrame, detectWebRtcProxyHairpin, evaluatePortalWebRtcEligibility, formatDirectMeshRouteLabel,
  formatDirectRouteLabel, isProxyHairpinEvictReason, portalFrameAckBudgetMs, sanitizeDirectEndpoints, utf8Decode,
  type DirectAead, type DirectEndpoint, type DirectMeshProvider, type DirectOffer, type DirectTransportRouteKind,
  type RpcError, type RpcMethod, type StreamKind, type TransportTraffic,
  type WebRtcProxyHairpinReason, type WebRtcProxyHairpinVerdict,
} from "@herdr-pocket/protocol";
import type { MobileRtc, MobileRtcIceStats } from "./mobileRtc";
import { runMobileWebRtcBurstProbe, type MobileRtcGetFileOptions, type MobileRtcGetFileRequest, type MobileRtcGetFileResult, type MobileRtcPutFileOptions, type MobileRtcPutFileSource } from "./mobileRtcFileTransfer.ts";
import { decodeMobileRelayBinaryPackets } from "./mobileRelayBinaryPortal.ts";
import { shouldDeferMobileWsLongRpcEviction } from "./mobilePortalFastStart.ts";
import { resolveMobileDirectKeepaliveConfig, resolveMobileMeshProviderFromOffer } from "./mobileNetbirdP2p.ts";
const fmtMsOrNa = (v: number | null | undefined): string => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? `${Math.round(v)}ms` : "n/a");
import { buildMobileDirectDialQueue, computeMobileNetworkFingerprint, createMobileLanGraceLatch, detectMobileNetworkTopology, enforceMobileRoutePreferenceOnActiveLink, evictMobileDirectLinkForBypass, mobileRouteKey, mobileRouteMemory, registerActiveMobileDirectLink, unregisterActiveMobileDirectLink } from "./routeMemory.ts";
export { enforceMobileRoutePreferenceOnActiveLink, evictMobileDirectLinkForBypass };

export const DIRECT_AEAD_KEY_BYTES = 32;
export const DIRECT_AEAD_NONCE_BYTES = 12;
export const DIRECT_AEAD_TAG_BYTES = 16;

export interface NativeDirectCryptoBridge {
  readonly supportsNativeChaCha20Poly1305?: boolean;
  chacha20Poly1305Seal?(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array): Uint8Array;
  chacha20Poly1305Open?(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Uint8Array | null;
  bytesToBase64?(bytes: Uint8Array): string;
}

type ExpoNativeGlobal = {
  expo?: {
    modules?: {
      PocketNative?: NativeDirectCryptoBridge;
    };
  };
};

let nativeBridgeOverride: NativeDirectCryptoBridge | null | undefined = undefined;
let nativeAeadDisabled = false;

/** Test-only hook for injecting or disabling the native crypto/base64 bridge deterministically. */
export function setNativeDirectCryptoForTest(bridge: NativeDirectCryptoBridge | null | undefined): void {
  nativeBridgeOverride = bridge;
  nativeAeadDisabled = false;
}

export function resolveNativeDirectCrypto(): NativeDirectCryptoBridge | null {
  if (nativeBridgeOverride !== undefined) return nativeBridgeOverride;
  return (globalThis as unknown as ExpoNativeGlobal).expo?.modules?.PocketNative ?? null;
}

function normalizeUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return null;
}

/**
 * Creates a verified RFC 8439 ChaCha20-Poly1305 AEAD implementation.
 * Uses native Android BoringSSL / iOS CryptoKit when available (~50x faster on Hermes) and
 * seamlessly falls back to verified `@noble/ciphers/chacha.js` in Node tests or older runtimes.
 * Authentication failures ALWAYS fail closed (`null`) and never bypass tag verification.
 */
export function createDirectAead(bridgeOverride?: NativeDirectCryptoBridge | null): DirectAead {
  const getBridge = (): NativeDirectCryptoBridge | null => {
    if (bridgeOverride !== undefined) return bridgeOverride;
    if (nativeAeadDisabled) return null;
    return resolveNativeDirectCrypto();
  };

  return {
    seal: (key, nonce, plain) => {
  if (key.byteLength !== DIRECT_AEAD_KEY_BYTES || nonce.byteLength !== DIRECT_AEAD_NONCE_BYTES) {
    throw new RangeError("invalid ChaCha20-Poly1305 key or nonce length");
  }
  const bridge = getBridge();
  if (bridge && bridge.supportsNativeChaCha20Poly1305 !== false && typeof bridge.chacha20Poly1305Seal === "function") {
    try {
      const out = normalizeUint8Array(bridge.chacha20Poly1305Seal(key, nonce, plain));
      if (out && out.byteLength === plain.byteLength + DIRECT_AEAD_TAG_BYTES) return out;
    } catch {
      if (bridgeOverride === undefined) nativeAeadDisabled = true;
    }
  }
  return chacha20poly1305(key, nonce).encrypt(plain);
    },
    open: (key, nonce, sealed) => {
      if (key.byteLength !== DIRECT_AEAD_KEY_BYTES || nonce.byteLength !== DIRECT_AEAD_NONCE_BYTES || sealed.byteLength < DIRECT_AEAD_TAG_BYTES) return null;
      const bridge = getBridge();
      if (bridge && bridge.supportsNativeChaCha20Poly1305 !== false && typeof bridge.chacha20Poly1305Open === "function") {
        try {
          const raw = bridge.chacha20Poly1305Open(key, nonce, sealed);
          if (raw === null || raw === undefined) return null;
          const out = normalizeUint8Array(raw);
          if (!out || out.byteLength !== sealed.byteLength - DIRECT_AEAD_TAG_BYTES) return null;
          return out;
        } catch {
          if (bridgeOverride === undefined) nativeAeadDisabled = true;
        }
      }
      try { return chacha20poly1305(key, nonce).decrypt(sealed); } catch { return null; }
    },
  };
}

/**
 * Encodes bytes to single-line standard Base64 via native Android/iOS bridge when available.
 * Returns `null` when no native encoder is present so callers can use the JS fallback.
 */
export function encodeBytesToBase64Native(
  bytes: Uint8Array,
  bridgeOverride?: NativeDirectCryptoBridge | null,
): string | null {
  if (bytes.byteLength === 0) return "";
  const bridge = bridgeOverride !== undefined ? bridgeOverride : resolveNativeDirectCrypto();
  if (!bridge || typeof bridge.bytesToBase64 !== "function") return null;
  try {
    const out = bridge.bytesToBase64(bytes);
    return typeof out === "string" && out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

const aead: DirectAead = createDirectAead();

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function fromBase64(s: string): Uint8Array {
  const clean = s.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let acc = 0;
  let o = 0;
  for (const ch of clean) {
    acc = (acc << 6) | B64.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 255;
    }
  }
  return out.subarray(0, o);
}

/** Formats an IPv4/IPv6 host for a WebSocket URL without double-bracketing IPv6 literals (CLI-P2-01). */
export function formatDirectWsHost(addr: string): string {
  const trimmed = addr.trim();
  const unbracketed = trimmed.replace(/^\[+|\]+$/g, "");
  return unbracketed.includes(":") ? `[${unbracketed}]` : unbracketed;
}

/** How long one address may take to open and greet. */
const DIAL_MS = 2500;
/** Pings keep a link honest: 2 missed checks drop a dead link cleanly without background-wake false drops. */
const PING_EVERY_MS = 20_000;
const PONG_WAIT_MS = 10_000;
// Match desktop's WebRTC response budget. While a stream is visible, also probe once per
// budget so a silent UDP loss cannot strand a terminal until native ICE times out.
const ACTIVE_RTC_PROBE_MS = 2_500;
const MISSED_PONG_LIMIT = 2;
const TIMEOUT_EVICT_LIMIT = 2;
/** Initial post-open delay (ms) before background direct ping/burst-probe warmup. */
export const MOBILE_DIRECT_INIT_PING_DELAY_MS = 60;
/** Upper bound (ms) clamped for reported direct link RTT. */
const DIRECT_RTT_MAX_MS = 9_999;
/** EWMA smoothing weight for previous rolling direct RTT (matches Desktop direct.ts). */
const ROLLING_RTT_PREV_WEIGHT = 0.65;
/** EWMA smoothing weight for latest direct RTT sample (matches Desktop direct.ts). */
const ROLLING_RTT_SAMPLE_WEIGHT = 0.35;

/** Sample count for the pre-enable/pre-rehome WebRTC burst health probe (matches Desktop). */
export const MOBILE_WEBRTC_BURST_PROBE_COUNT = 3;
/** UDP/ping loss rate threshold (>2%) above which WebRTC is deemed degraded for interactive traffic. */
export const MOBILE_WEBRTC_LOSS_DEGRADE_THRESHOLD = 0.02;
/** Floor RTT threshold (ms) for interactive WebRTC quality gate (matches Desktop 250ms). */
export const MOBILE_WEBRTC_INTERACTIVE_RTT_MIN_MS = 250;
/** Relay RTT multiplier for interactive WebRTC quality gate (`max(250ms, 2 * relayRtt)`). */
export const MOBILE_WEBRTC_INTERACTIVE_RTT_RELAY_MULT = 2;
/** Fallback Relay RTT (ms) used when Relay RTT has not been measured yet. */
export const MOBILE_WEBRTC_FALLBACK_RELAY_RTT_MS = 120;
/** Completed or in-flight RPC duration (ms) above which a WebRTC link marks slow-RPC degradation. */
export const MOBILE_WEBRTC_SLOW_RPC_MS = 600;
/** Decay window (ms) for slow-RPC and high-loss degradation counters (30s, matches Desktop). */
export const MOBILE_WEBRTC_SLOW_DECAY_MS = 30_000;
/** Fast failover deadline (ms) for all SAFE_AGAIN read-only RPCs routed over WebRTC when Relay is open. */
export const MOBILE_DIRECT_READ_FAILOVER_MS = 2_500;
/** Tight failover deadline (ms) for idempotent interactive terminal.input RPCs when Relay is open. */
export const MOBILE_DIRECT_INTERACTIVE_FAILOVER_MS = 1_800;
/** Exponential cooldown steps (ms) after WebRTC burst-probe failure or stall eviction: 60s -> 5m -> 30m. */
export const MOBILE_DIRECT_STALL_BACKOFF_MS = [60_000, 300_000, 1_800_000] as const;
/** Minimum sustained healthy connection duration (ms) before resetting direct failure/stall counters. */
export const MOBILE_DIRECT_HEALTHY_RESET_MS = 30_000;
/** Minimum remaining RPC timeout budget (ms) required before issuing a transient retry (eliminates 100ms doomed retries). */
export const MOBILE_RPC_MIN_RETRY_BUDGET_MS = 1_500;
/** Default per-ping timeout (ms) for WebRTC burst probe when Relay RTT is unavailable. */
export const MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS = 600;
/** Floor/ceiling & Relay RTT multiplier for per-ping burst probe deadline (`350ms` floor prevents 260–340ms proxy hairpins from timing out before hairpin detection). */
export const MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS = 350;
export const MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_MAX_MS = 700;
export const MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_RELAY_MULT = 2;
/** Percentile rank used to evaluate burst probe RTT latency. */
export const MOBILE_WEBRTC_BURST_PROBE_PERCENTILE = 0.95;

/**
 * Heavy host-side backend read/scan RPCs whose latency reflects disk/SQLite/Uniflo work
 * rather than WebRTC transport congestion (matches Desktop `WEBRTC_LONG_SERVER_METHODS`).
 */
export const MOBILE_WEBRTC_LONG_SERVER_METHODS: ReadonlySet<RpcMethod> = new Set<RpcMethod>([
  "agent.create", "tools.update", "sessions.resume", "cu.act", "cu.install", "cu.setup", "cu.doctor",
  "session.events", "session.children", "sessions.list", "sessions.search", "sessions.read", "sessions.usage",
  "agent.usage", "agent.runtime", "host.metrics", "host.quotas", "host.usage", "agent.models", "agent.commands",
  "spaces.list", "browser.status", "browser.act", "browser.run", "browser.net", "portal.frame", "files.read", "files.readChunk", "git.status", "git.diff", "git.log",
]);

/** Wall-clock timer overrun threshold indicating OS lockscreen/background timer suspension (matches Desktop direct.ts). */
export const WAKE_TIMER_GAP_MS = 6_000;
/** Single-shot wake grace granted when an RPC timeout fires late after lockscreen/background timer suspension. */
export const WAKE_RPC_GRACE_MS = 6_000;
/** Foreground-resume grace (ms) preventing first wake-up pong jitter from evicting WebRTC for 30min backoff. */
export const MOBILE_RESUME_RTT_GRACE_MS = 3_000;

/** Computes the interactive RTT degradation threshold from Relay RTT via shared protocol SSOT. */
export function computeMobileInteractiveRttThresholdMs(relayRttMs?: number | null): number {
  return computeInteractiveRttThresholdMs(relayRttMs);
}

/** Computes exponential stall backoff (60s -> 300s -> 1800s) for evicted or burst-failed WebRTC peers. */
export function computeMobileDirectStallBackoffMs(evictions: number): number {
  const idx = Math.max(0, Math.min(MOBILE_DIRECT_STALL_BACKOFF_MS.length - 1, Math.floor(evictions) - 1));
  return MOBILE_DIRECT_STALL_BACKOFF_MS[idx]!;
}

/** Computes per-ping burst-probe deadline bounded to `[250ms, 700ms]` from Relay RTT. */
export function computeMobileBurstProbeTimeoutMs(relayRttMs?: number | null): number {
  if (relayRttMs && Number.isFinite(relayRttMs) && relayRttMs > 0) {
    return Math.max(MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS, Math.min(MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_MAX_MS, Math.round(relayRttMs * MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_RELAY_MULT)));
  }
  return MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS;
}

export interface MobileWebRtcBurstProbeResult {
  ok: boolean;
  lossRate: number;
  p95Ms: number | null;
  transportFailed: boolean;
  portalEligible?: boolean;
  proxyHairpin?: boolean;
  hairpinReason?: WebRtcProxyHairpinReason;
  samples: number[];
  transientJitterRecovered?: boolean;
}

export interface DirectRpcTimeoutInput {
  firedAt: number;
  dueAt: number;
  wakeExtended: boolean;
  timerGapMs?: number;
}

/**
 * Classifies whether a fired RPC timeout timer represents a real timeout or an OS lockscreen/background
 * timer suspension that warrants a single wake-grace extension before evicting a healthy direct link.
 */
export function directRpcTimeoutVerdict(i: DirectRpcTimeoutInput): "extend_wake_grace" | "timeout" {
  const gapMs = i.timerGapMs ?? WAKE_TIMER_GAP_MS;
  if (!i.wakeExtended && i.firedAt - i.dueAt > gapMs) {
    return "extend_wake_grace";
  }
  return "timeout";
}

export function classifyDirectAddr(
  addr: string,
  endpointKind?: string | null,
  meshProvider?: DirectMeshProvider | null,
): { kind: DirectTransportRouteKind; label: string } {
  const kind = classifyDirectRouteKind(addr, { endpointKind });
  if (kind === "local") return { kind, label: "本机直连" };
  if (kind === "vpn-p2p") return { kind, label: meshProvider === "netbird" ? formatDirectMeshRouteLabel("vpn-p2p", "netbird").label : "Tailscale 直连" };
  if (kind === "lan-p2p") return { kind, label: "局域网直连" };
  return { kind, label: formatDirectRouteLabel(kind).label };
}

export class DirectError extends Error {
  code: RpcError["code"];
  readonly uncertain: boolean;
  /** True when the timeout timer fired late due to OS lockscreen/background timer suspension. */
  readonly timerThrottled?: boolean;
  constructor(code: RpcError["code"], message: string, uncertain = false, timerThrottled?: boolean) {
    super(message);
    this.code = code;
    this.uncertain = uncertain;
    if (timerThrottled) this.timerThrottled = true;
  }
}

type Frame = { type: string; id?: string; result?: unknown; error?: RpcError; device?: string; t?: number; event?: unknown };

export interface DirectHandlers {
  traffic?: TransportTraffic;
  /** A stream frame (`stream_open` / `stream_event`) for a stream this link carries. */
  onStream: (frame: Frame) => void;
  /** The link is gone (closed, dead, replaced). Called once. */
  onClose: (link: DirectLink) => void;
  /** Fired once when a WebRTC link fails quality gating (loss, slow RPC, timeout, or high RTT). */
  onDegraded?: (link: DirectLink, reason: string) => void;
  /** Optional provider for the latest Relay RTT (ms) for runtime quality comparisons. */
  getRelayRttMs?: () => number | null | undefined;
  /** Optional structured WebRTC telemetry sink (keeps direct.ts free of React Native imports). */
  onWebRtcTelemetry?: (ev: { phase: "probe_ok" | "probe_fail" | "ice_stats"; to: string; rttMs?: number | null; iceRttMs?: number | null; p95Ms?: number | null; lossRate?: number | null; localCandidateType?: string | null; remoteCandidateType?: string | null; hairpinReason?: string | null; reason?: string | null }) => void;
}

export class DirectLink {
  readonly to: string;
  /** The address that answered first. */
  readonly addr: string;
  readonly port: number;
  private readonly ws?: WebSocket;
  private readonly cipher?: DirectCipher;
  private readonly rtc?: MobileRtc;
  readonly kind: DirectTransportRouteKind;
  readonly meshProvider?: DirectMeshProvider;
  private handlers: DirectHandlers;
  private pending = new Map<
    string,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      startedAt: number;
      method: RpcMethod;
      wakeExtended?: boolean;
    }
  >();
  private seq = 0;
  private pingTimer?: ReturnType<typeof setInterval>;
  private readonly rtcStreams = new Map<string, number>();
  private suspended = false;
  private suspendedAt = 0;
  private resumedAt = 0;
  private initPingTimer: ReturnType<typeof setTimeout> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBidirectionalRxAt = Date.now();
  private lastPingSentAt = 0;
  private readonly openedAt = Date.now();
  private rttMs: number | null = null;
  private rollingAppRttMs: number | null = null;
  private iceRttMs: number | null = null;
  private icePair: MobileRtcIceStats | null = null;
  private proxyHairpinReason: WebRtcProxyHairpinReason | null = null;
  private udpLossRate = 0;
  private lastHighLossAt = 0;
  private slowRpcCount = 0;
  private lastSlowRpcAt = 0;
  private burstProbeFailed = false;
  private burstProbeInFlight = false;
  private degradedNotified = false;
  private evictedForStall = false;
  private evictedReason: string | null = null;
  private pongWaiters: Array<(rttMs: number | null) => void> = [];
  private missedPongs = 0;
  private consecutiveTimeouts = 0;
  private closed = false;

  private constructor(to: string, handlers: DirectHandlers, transport: {addr: string; port: number; endpointKind?: string; meshProvider?: DirectMeshProvider; ws: WebSocket; cipher: DirectCipher} | {rtc: MobileRtc}) {
    this.to = to;
    this.handlers = handlers;
    this.kind = "rtc" in transport ? "webrtc-p2p" : classifyDirectAddr(transport.addr, transport.endpointKind, transport.meshProvider).kind;
    if (!("rtc" in transport)) this.meshProvider = transport.meshProvider;
    registerActiveMobileDirectLink(to, this);
    this.restartPing();
    this.initPingTimer = setTimeout(() => {
      this.initPingTimer = null;
      this.ping();
    }, MOBILE_DIRECT_INIT_PING_DELAY_MS);
    if ("rtc" in transport) {
      this.addr = "WebRTC";
      this.port = 0;
      this.rtc = transport.rtc;
      this.rtc.onFrame = frame => this.onFrame(frame);
      this.rtc.onClose = () => this.close();
      return;
    }
    const {addr, port, ws, cipher} = transport;
    this.addr = addr;
    this.port = port;
    this.ws = ws;
    this.cipher = cipher;
    ws.onmessage = (ev) => {
      if (!this.cipher || this.closed) return;
      handlers.traffic?.add(this.kind, "rx", ev.data);
      if (typeof ev.data === "string" || !ev.data) return this.close();
      const bytes =
        ev.data instanceof Uint8Array
          ? ev.data
          : ArrayBuffer.isView(ev.data)
            ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
            : new Uint8Array(ev.data as ArrayBuffer);
      let plain: Uint8Array | null;
      try {
        plain = this.cipher.openBytes(bytes);
      } catch {
        return this.close();
      }
      if (plain === null) return this.close();
      if (
        plain.byteLength >= 4 &&
        plain[0] === 0x50 &&
        plain[1] === 0x4b &&
        ((plain[2] === 0x46 && plain[3] === 0x31) ||
          (plain[2] === 0x56 && plain[3] === 0x32) ||
          (plain[2] === 0x42 && plain[3] === 0x32))
      ) {
        const decodedList = decodeMobileRelayBinaryPackets(plain);
        if (decodedList.length > 0) {
          for (const item of decodedList) {
            this.onFrame({ ...item, event: { ...item.event, transport: this.kind } } as Frame);
          }
          return;
        }
        return;
      }
      let f: Frame;
      try {
        const parsed = JSON.parse(utf8Decode(plain)) as unknown;
        if (!parsed || typeof parsed !== "object") return;
        f = parsed as Frame;
      } catch {
        return;
      }
      this.onFrame(f);
    };
    ws.onclose = () => this.close();
    ws.onerror = () => this.close();
  }

  static fromRtc(to: string, rtc: MobileRtc, handlers: DirectHandlers) {
    if (!rtc.open) {
      rtc.close();
      throw new DirectError("offline", "WebRTC 已断开");
    }
    return new DirectLink(to, handlers, {rtc});
  }

  getRttMs(): number | null { return this.rttMs; }
  get connectedDurationMs(): number { return Math.max(0, Date.now() - this.openedAt); }
  get wasEvictedForStall(): boolean { return this.evictedForStall; }
  get lastEvictReason(): string | null { return this.evictedReason; }
  get wasEvictedForHairpin(): boolean { return isProxyHairpinEvictReason(this.evictedReason) || this.proxyHairpinReason !== null; }
  pingNow(): void { this.ping(); }

  /** Evaluates proxy-hairpin status from candidate-pair stats and measured RTT vs Relay. */
  getProxyHairpinVerdict(relayRttMs?: number | null): WebRtcProxyHairpinVerdict {
    if (this.kind !== "webrtc-p2p") return { isHairpin: false, effectiveRttMs: this.rttMs };
    const resolvedRelayRtt = relayRttMs !== undefined ? relayRttMs : this.handlers.getRelayRttMs?.();
    const verdict = detectWebRtcProxyHairpin({
      localCandidateType: this.icePair?.localCandidateType,
      remoteCandidateType: this.icePair?.remoteCandidateType,
      localIp: this.icePair?.localIp,
      remoteIp: this.icePair?.remoteIp,
      iceRttMs: this.iceRttMs,
      appRttMs: this.rttMs,
      relayRttMs: resolvedRelayRtt,
    });
    if (verdict.isHairpin) return verdict;
    return this.proxyHairpinReason !== null ? { isHairpin: true, reason: this.proxyHairpinReason, effectiveRttMs: verdict.effectiveRttMs } : verdict;
  }

  /** Samples WebRTC selected candidate-pair stats when exposed by the underlying Peer. */
  async sampleWebRtcStats(): Promise<void> {
    if (this.kind !== "webrtc-p2p" || !this.rtc) return;
    const stats = await this.rtc.sampleIceStats();
    if (!stats) return;
    this.icePair = stats;
    if (stats.iceRttMs !== null) this.iceRttMs = stats.iceRttMs;
    if (stats.udpLossRate !== null) this.reportUdpLoss(stats.udpLossRate);
    const hairpin = this.getProxyHairpinVerdict();
    if (hairpin.isHairpin) {
      this.proxyHairpinReason = hairpin.reason ?? "far_slower_than_relay";
      this.burstProbeFailed = true;
      this.notifyDegradedOnce(`proxy-hairpin:${this.proxyHairpinReason}`);
    }
  }

  /** Reports measured UDP loss rate (0..1) and trips interactive degradation when >2%. */
  reportUdpLoss(lossRate: number): void {
    if (!Number.isFinite(lossRate) || lossRate < 0) return;
    this.udpLossRate = Math.min(1, lossRate);
    if (this.kind === "webrtc-p2p" && this.udpLossRate > MOBILE_WEBRTC_LOSS_DEGRADE_THRESHOLD) {
      this.lastHighLossAt = Date.now();
      this.notifyDegradedOnce(`udp-loss-${Math.round(this.udpLossRate * 100)}pct`);
    }
  }

  private hasSlowInFlightRpc(now = Date.now()): boolean {
    for (const p of this.pending.values()) {
      if (!MOBILE_WEBRTC_LONG_SERVER_METHODS.has(p.method) && now - p.startedAt >= MOBILE_WEBRTC_SLOW_RPC_MS) {
        return true;
      }
    }
    return false;
  }

  private notifyDegradedOnce(reason: string): void {
    if (this.degradedNotified || this.closed) return;
    this.degradedNotified = true;
    this.handlers.onDegraded?.(this, reason);
  }

  /**
   * Runtime interactive quality gate aligned with Desktop `DirectLink.isDegradedForInteractive`:
   * returns true when a WebRTC link has active timeouts, burst-probe failure, >2% loss,
   * slow RPCs (>=600ms within 30s decay window), or RTT exceeding `max(250ms, 2 * relayRtt)`.
   */
  isDegradedForInteractive(relayRttMs?: number | null): boolean {
    if (!this.open) return true;
    if (this.kind !== "webrtc-p2p") return this.consecutiveTimeouts > 0;
    const now = Date.now();
    const resolvedRelayRtt = relayRttMs !== undefined ? relayRttMs : this.handlers.getRelayRttMs?.();
    if (this.consecutiveTimeouts > 0 || this.burstProbeFailed || this.getProxyHairpinVerdict(resolvedRelayRtt).isHairpin) return true;
    if (this.udpLossRate > MOBILE_WEBRTC_LOSS_DEGRADE_THRESHOLD && (this.lastHighLossAt === 0 || now - this.lastHighLossAt < MOBILE_WEBRTC_SLOW_DECAY_MS)) return true;
    if (this.slowRpcCount > 0 && now - this.lastSlowRpcAt < MOBILE_WEBRTC_SLOW_DECAY_MS) return true;
    if (this.hasSlowInFlightRpc(now)) return true;
    const effectiveRtt = this.rollingAppRttMs !== null && this.rttMs !== null ? Math.max(this.rollingAppRttMs, this.rttMs) : (this.rollingAppRttMs ?? this.rttMs);
    return effectiveRtt !== null && effectiveRtt > computeMobileInteractiveRttThresholdMs(resolvedRelayRtt);
  }

  /**
   * Returns true when this link should carry the given stream kind.
   * Portal streams block proxy hairpins, `>=2%` loss, and slow-vs-Relay routes while keeping healthy domestic P2P off Relay.
   */
  canHostStream(stream: StreamKind, relayRttMs?: number | null): boolean {
    if (!this.open) return false;
    if (this.kind !== "webrtc-p2p") return true;
    const resolvedRelayRtt = relayRttMs !== undefined ? relayRttMs : this.handlers.getRelayRttMs?.();
    const hairpin = this.getProxyHairpinVerdict(resolvedRelayRtt);
    if (hairpin.isHairpin || this.burstProbeFailed || this.consecutiveTimeouts > 0) return false;
    if (this.udpLossRate >= MOBILE_WEBRTC_LOSS_DEGRADE_THRESHOLD) return false;
    if (stream === "portal") {
      const measuredRtt = this.rttMs ?? this.iceRttMs;
      if (measuredRtt === null) return true;
      return evaluatePortalWebRtcEligibility({ open: this.open, burstProbeTimedOut: this.burstProbeFailed, udpLossRate: this.udpLossRate, rttMs: measuredRtt, relayRttMs: resolvedRelayRtt, consecutiveTimeouts: this.consecutiveTimeouts, hairpin }).eligible;
    }
    return !this.isDegradedForInteractive(resolvedRelayRtt);
  }

  /** Actively measures direct RTT via one ping/pong round trip (resolves `null` on timeout or close). */
  measureRtt(timeoutMs = MOBILE_WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS): Promise<number | null> {
    if (!this.open) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const done = (val: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        const idx = this.pongWaiters.indexOf(done);
        if (idx >= 0) this.pongWaiters.splice(idx, 1);
        done(null);
      }, timeoutMs);
      this.pongWaiters.push(done);
      const sentAt = Date.now();
      this.lastPingSentAt = sentAt;
      if (!this.send({ type: "ping", t: sentAt })) {
        const idx = this.pongWaiters.indexOf(done);
        if (idx >= 0) this.pongWaiters.splice(idx, 1);
        done(null);
      }
    });
  }

  /** True when this WebRTC link supports dynamic ordered file channels (`hp-get` / `hp-put`). */
  get supportsRtcFileTransfer(): boolean {
    return this.open && this.kind === "webrtc-p2p" && Boolean(this.rtc?.supportsFileTransfer);
  }

  /**
   * File-transfer degradation gate: blocks proxy hairpins, burst-probe failure, active timeouts,
   * and >2% loss, while keeping healthy domestic P2P eligible even when Relay RTT is very low.
   */
  isDegradedForFileTransfer(relayRttMs?: number | null): boolean {
    if (!this.open) return true;
    if (this.kind !== "webrtc-p2p") return this.consecutiveTimeouts > 0;
    const now = Date.now();
    const resolvedRelayRtt = relayRttMs !== undefined ? relayRttMs : this.handlers.getRelayRttMs?.();
    if (this.consecutiveTimeouts > 0 || this.burstProbeFailed || this.getProxyHairpinVerdict(resolvedRelayRtt).isHairpin) return true;
    return this.udpLossRate > MOBILE_WEBRTC_LOSS_DEGRADE_THRESHOLD && (this.lastHighLossAt === 0 || now - this.lastHighLossAt < MOBILE_WEBRTC_SLOW_DECAY_MS);
  }

  /** Downloads a file or byte range directly over WebRTC (`hp-get`); returns `null` when unavailable. */
  async getFile(req: MobileRtcGetFileRequest, opts?: MobileRtcGetFileOptions): Promise<MobileRtcGetFileResult | null> {
    if (!this.supportsRtcFileTransfer || !this.rtc || this.isDegradedForFileTransfer()) return null;
    return this.rtc.getFile(req, opts);
  }

  /** Uploads a file directly over WebRTC (`hp-put`); returns `false` when unavailable or failed. */
  async putFile(token: string, source: MobileRtcPutFileSource, opts?: MobileRtcPutFileOptions): Promise<boolean> {
    if (!this.supportsRtcFileTransfer || !this.rtc || this.isDegradedForFileTransfer()) return false;
    return this.rtc.putFile(token, source, opts);
  }

  /**
   * Runs a jitter-tolerant burst ping probe before enabling/rehoming onto a WebRTC link.
   * Forgives a single isolated jitter miss when confirmed by a clean follow-up ping, while
   * rejecting persistent loss (> 2%), proxy hairpins, or degraded p95 RTT vs `relayRttMs`.
   */
  async runBurstHealthProbe(relayRttMs?: number | null, count = MOBILE_WEBRTC_BURST_PROBE_COUNT): Promise<MobileWebRtcBurstProbeResult> {
    if (this.kind !== "webrtc-p2p") return { ok: this.open, lossRate: 0, p95Ms: this.rttMs, transportFailed: !this.open, samples: [] };
    if (!this.open) { this.burstProbeFailed = true; return { ok: false, lossRate: 1, p95Ms: null, transportFailed: true, samples: [] }; }
    if (this.initPingTimer) { clearTimeout(this.initPingTimer); this.initPingTimer = null; }
    const probeTimeoutMs = computeMobileBurstProbeTimeoutMs(relayRttMs);
    const thresholdMs = computeMobileInteractiveRttThresholdMs(relayRttMs);
    this.burstProbeInFlight = true;
    let outcome: MobileWebRtcBurstProbeResult;
    try {
      outcome = await runMobileWebRtcBurstProbe({
        count, probeTimeoutMs, relayRttMs, thresholdMs,
        lossDegradeThreshold: MOBILE_WEBRTC_LOSS_DEGRADE_THRESHOLD, percentile: MOBILE_WEBRTC_BURST_PROBE_PERCENTILE,
        isOpen: () => this.open, measureRtt: (ms) => this.measureRtt(ms), sampleWebRtcStats: () => this.sampleWebRtcStats(),
        getUdpLossRate: () => this.udpLossRate, getProxyHairpinVerdict: () => this.getProxyHairpinVerdict(relayRttMs),
        canHostPortal: () => this.canHostStream("portal", relayRttMs), isDegradedForInteractive: () => this.isDegradedForInteractive(relayRttMs),
        onTransientSpikeNormalized: (medianMs) => { this.rttMs = medianMs; this.rollingAppRttMs = medianMs; },
      });
    } finally { this.burstProbeInFlight = false; }
    if (outcome.proxyHairpin) {
      const reason = outcome.hairpinReason ?? "far_slower_than_relay";
      this.proxyHairpinReason = reason; this.burstProbeFailed = true;
      this.notifyDegradedOnce(`proxy-hairpin:${reason}`);
      return outcome;
    }
    if (!outcome.ok && (outcome.transportFailed || !outcome.portalEligible)) {
      this.burstProbeFailed = true;
      if (outcome.lossRate > MOBILE_WEBRTC_LOSS_DEGRADE_THRESHOLD) { this.udpLossRate = outcome.lossRate; this.lastHighLossAt = Date.now(); }
      this.handlers.onWebRtcTelemetry?.({ phase: "probe_fail", to: this.to, p95Ms: outcome.p95Ms, lossRate: outcome.lossRate, reason: "burst_probe_failed" });
      this.notifyDegradedOnce(`burst-probe-failed(loss=${(outcome.lossRate * 100).toFixed(1)}%,p95=${fmtMsOrNa(outcome.p95Ms)},threshold=${thresholdMs}ms)`);
      return { ...outcome, ok: false, transportFailed: true, portalEligible: false };
    }
    this.handlers.onWebRtcTelemetry?.({ phase: "probe_ok", to: this.to, p95Ms: outcome.p95Ms, lossRate: outcome.lossRate, rttMs: this.rttMs, iceRttMs: this.iceRttMs });
    return outcome;
  }

  /** Marks this direct link as stall-evicted and tears it down so SocketLink applies stall backoff. */
  evictForStall(reason = "stall"): void {
    if (this.closed) return;
    this.evictedForStall = true;
    this.evictedReason = reason;
    this.close();
  }

  /**
   * Tries every offered address at once; the first that opens and proves it holds the key wins. Rejects
   * when none does in time (the phone is on another network, a firewall is in the way).
   */
  static open(to: string, offer: DirectOffer, handlers: DirectHandlers, signal?: AbortSignal): Promise<DirectLink> {
    const routePref = mobileRouteMemory.getRoutePreference();
    if (routePref === "relay_only") {
      return Promise.reject(new DirectError("offline", "当前链路策略为「仅中继」，已跳过直连探测"));
    }
    const rawEndpoints = offer ? sanitizeDirectEndpoints(offer.endpoints, offer.addrs, offer.port) : [];
    const fingerprint = computeMobileNetworkFingerprint(offer?.addrs);
    const topology = detectMobileNetworkTopology({ localAddrs: offer?.addrs });
    const endpoints = mobileRouteMemory.rankEndpoints(to, fingerprint, rawEndpoints, { preference: routePref, topology });
    if (
      !offer || typeof offer.key !== "string" || !offer.key || typeof offer.ticket !== "string" || !offer.ticket ||
      ((!Number.isInteger(offer.port) || offer.port < 1 || offer.port > 65535) && endpoints.length === 0) || endpoints.length === 0
    ) {
      return Promise.reject(new DirectError("offline", "这台电脑没有可用的直连参数"));
    }
    let key: Uint8Array;
    try { key = fromBase64(offer.key); if (key.byteLength !== 32) return Promise.reject(new DirectError("offline", "直连密钥无效")); } catch { return Promise.reject(new DirectError("offline", "直连密钥无效")); }
    const { queue: dialQueue, firstBatchLanCount } = buildMobileDirectDialQueue(endpoints, routePref);
    const dialStartedAt = Date.now();
    return new Promise((resolve, reject) => {
      type MobileDialWin = { addr: string; port: number; endpointKind: DirectEndpoint["kind"]; meshProvider?: DirectMeshProvider; ws: WebSocket; cipher: DirectCipher };
      let left = dialQueue.length, done = false;
      const tries: WebSocket[] = [], staggerTimers: Array<ReturnType<typeof setTimeout>> = [];
      const closeSilently = (w: WebSocket) => { w.onopen = w.onmessage = w.onerror = w.onclose = null; try { w.close(); } catch { /* ignore */ } };
      if (!left) return reject(new DirectError("offline", "这台电脑没有可用的地址"));
      const latch = createMobileLanGraceLatch<MobileDialWin>(firstBatchLanCount, routePref === "auto", undefined, (w) => w.ws.readyState === (WebSocket.OPEN ?? 1));
      const finish = () => { done = true; clearTimeout(timer); for (const st of staggerTimers) clearTimeout(st); staggerTimers.length = 0; latch.cancel((w) => closeSilently(w.ws)); signal?.removeEventListener("abort", cancel); };
      const cancel = () => { if (done) return; finish(); for (const w of tries) closeSilently(w); reject(new DirectError("timeout", "直连没有接通")); };
      const timer = setTimeout(cancel, DIAL_MS);
      if (signal?.aborted) return cancel();
      signal?.addEventListener("abort", cancel, {once: true});
      const commitWin = (w: MobileDialWin) => {
        if (done) { closeSilently(w.ws); return; }
        finish(); w.ws.onerror = w.ws.onclose = null; for (const sock of tries) if (sock !== w.ws) closeSilently(sock);
        mobileRouteMemory.recordSuccess(to, fingerprint, mobileRouteKey({ host: w.addr, port: w.port, kind: w.endpointKind }), Math.max(1, Date.now() - dialStartedAt));
        resolve(new DirectLink(to, handlers, w));
      };
      const give = (why: string) => { if (--left > 0 || done) return; if (latch.flushIfAllDone(commitWin, (l) => closeSilently(l.ws))) return; finish(); reject(new DirectError("offline", why)); };
      const dialOne = (item: (typeof dialQueue)[number]) => {
        if (done) return;
        const { ep, inFirst, lane } = item, addr = ep.host, epPort = ep.port, host = formatDirectWsHost(addr), wsUrl = `ws://${host}:${epPort}${DIRECT_PATH}?ticket=${encodeURIComponent(offer.ticket)}`;
        let ws: WebSocket;
        try {
          if (!host || /[\s/\\?#%]/.test(host)) throw new Error("invalid direct host");
          const parsed = new URL(wsUrl);
          if (parsed.protocol !== "ws:" || (parsed.port ? Number(parsed.port) : 80) !== epPort) throw new Error("invalid direct url");
          ws = new WebSocket(wsUrl);
        } catch { if (lane === "lan" && inFirst) latch.onLanSettled(commitWin, (l) => closeSilently(l.ws)); give("直连地址无效"); return; }
        ws.binaryType = "arraybuffer"; tries.push(ws);
        const cipher = new DirectCipher(aead, key, DIRECT_FROM_PHONE);
        let settledOne = false;
        const fail = (why: string) => { if (settledOne) return; settledOne = true; mobileRouteMemory.recordFailure(to, fingerprint, mobileRouteKey(ep)); closeSilently(ws); if (lane === "lan" && inFirst) latch.onLanSettled(commitWin, (l) => closeSilently(l.ws)); give(why); };
        ws.onmessage = (ev) => {
          if (done || settledOne) return;
          handlers.traffic?.add(classifyDirectAddr(addr, ep.kind).kind, "rx", ev.data);
          let f: Frame | null = null;
          try { const text = typeof ev.data === "string" || !ev.data ? null : cipher.open(new Uint8Array(ev.data as ArrayBuffer)); f = text === null ? null : (JSON.parse(text) as Frame); } catch { f = null; }
          if (f?.type === "welcome" && f.device !== to) { finish(); for (const w of tries) closeSilently(w); return reject(new DirectError("forbidden", "对方不是这台电脑")); }
          if (f?.type !== "welcome") return fail("对方不是这台电脑");
          settledOne = true; ws.onopen = ws.onmessage = null;
          const cand: MobileDialWin = { addr, port: epPort, endpointKind: ep.kind, meshProvider: ep.meshProvider ?? resolveMobileMeshProviderFromOffer(offer, addr, ep.kind), ws, cipher };
          const onDrop = () => { if (!done && latch.onDeferredDropped(cand, commitWin, (l) => closeSilently(l.ws))) { mobileRouteMemory.recordFailure(to, fingerprint, mobileRouteKey(ep)); give("连不上"); } };
          ws.onerror = onDrop; ws.onclose = onDrop;
          const outcome = latch.onCandidateWon(lane, cand, commitWin, (l) => closeSilently(l.ws));
          if (outcome === "closed") give("连不上");
        };
        ws.onerror = () => fail("连不上"); ws.onclose = () => fail("连不上");
      };
      for (const item of dialQueue) { if (item.delayMs <= 0) dialOne(item); else staggerTimers.push(setTimeout(() => dialOne(item), item.delayMs)); }
    });
  }

  get open(): boolean {
    return !this.closed && (this.rtc ? this.rtc.open : this.ws?.readyState === WebSocket.OPEN);
  }

  private sendFrame(frame: object, closeOnThrow = true): "sent" | "not_open" | "encode_error" | "send_error" | "partial" | "busy" {
    if (!this.open) return "not_open";
    if (this.rtc) {
      let json: string;
      try { json = JSON.stringify(frame); } catch { return "encode_error"; }
      const status = this.rtc.send(json);
      if (status !== "sent" && status !== "busy" && closeOnThrow) this.close();
      return status;
    }
    if (!this.ws || !this.cipher) return "not_open";
    let payload: ArrayBuffer;
    try {
      const sealed = this.cipher.seal(JSON.stringify(frame));
      payload = sealed.buffer.slice(sealed.byteOffset, sealed.byteOffset + sealed.byteLength) as ArrayBuffer;
    } catch {
      return "encode_error";
    }
    try {
      this.ws.send(payload);
      this.handlers.traffic?.add(this.kind, "tx", payload);
      return "sent";
    } catch {
      if (closeOnThrow) this.close();
      return "send_error";
    }
  }

  private send(frame: object): boolean {
    return this.sendFrame(frame, true) === "sent";
  }

  private onFrame(f: Frame) {
    if (!f || typeof f !== "object") return;
    const now = Date.now();
    if (f.type === "rpc_result" && f.id) {
      this.lastBidirectionalRxAt = now;
      this.missedPongs = 0;
      this.consecutiveTimeouts = 0;
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      const p = this.pending.get(f.id);
      if (!p) return;
      this.pending.delete(f.id);
      clearTimeout(p.timer);
      const rpcElapsedMs = Math.max(0, now - p.startedAt);
      if (
        this.kind === "webrtc-p2p" &&
        !MOBILE_WEBRTC_LONG_SERVER_METHODS.has(p.method) &&
        rpcElapsedMs >= MOBILE_WEBRTC_SLOW_RPC_MS
      ) {
        if (this.lastSlowRpcAt > 0 && now - this.lastSlowRpcAt >= MOBILE_WEBRTC_SLOW_DECAY_MS) {
          this.slowRpcCount = 0;
        }
        this.slowRpcCount += 1;
        this.lastSlowRpcAt = now;
        this.notifyDegradedOnce(`slow-rpc-${p.method}-${rpcElapsedMs}ms`);
      }
      if (f.error) p.reject(new DirectError(f.error.code, f.error.message));
      else p.resolve(f.result);
    } else if (f.type === "pong") {
      this.lastBidirectionalRxAt = now;
      this.missedPongs = 0;
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      const echoedT = typeof f.t === "number" ? f.t : this.lastPingSentAt;
      let sampleMs: number | null = null;
      if (echoedT > 0) {
        sampleMs = Math.max(1, Math.min(DIRECT_RTT_MAX_MS, now - echoedT));
        this.rttMs = sampleMs;
        this.rollingAppRttMs =
          this.rollingAppRttMs === null
            ? sampleMs
            : Math.round(this.rollingAppRttMs * ROLLING_RTT_PREV_WEIGHT + sampleMs * ROLLING_RTT_SAMPLE_WEIGHT);
      }
      if (this.pongWaiters.length > 0) {
        const waiters = this.pongWaiters.splice(0);
        for (const w of waiters) w(sampleMs);
      }
      const stalePreSuspendPong = this.suspendedAt > 0 && echoedT > 0 && echoedT < this.suspendedAt;
      const inResumeGrace = this.resumedAt > 0 && now - this.resumedAt < MOBILE_RESUME_RTT_GRACE_MS;
      if (this.kind === "webrtc-p2p" && sampleMs !== null && !this.burstProbeInFlight && !stalePreSuspendPong && !inResumeGrace) {
        const relayRtt = this.handlers.getRelayRttMs?.();
        const hairpin = this.getProxyHairpinVerdict(relayRtt);
        if (hairpin.isHairpin) {
          this.proxyHairpinReason = hairpin.reason ?? "far_slower_than_relay";
          this.notifyDegradedOnce(`proxy-hairpin:${this.proxyHairpinReason}`);
        } else if (this.isDegradedForInteractive(relayRtt) && !this.canHostStream("portal", relayRtt)) {
          this.notifyDegradedOnce(`high-rtt-${sampleMs}ms`);
        }
      }
    } else if (f.type === "stream_open" || f.type === "stream_event") {
      if (this.rtc) {
        if (!f.id || !this.rtcStreams.has(f.id)) return;
        const event = f.event as {kind?:string;seq?:number} | undefined;
        if (event?.kind === "portal_frame" && typeof event.seq === "number") {
          if (event.seq <= this.rtcStreams.get(f.id)!) return;
          this.rtcStreams.set(f.id, event.seq);
        }
        if (f.type === "stream_open" && f.error) this.forgetStream(f.id);
      }
      this.handlers.onStream(f);
    }
  }

  private restartPing() {
    clearInterval(this.pingTimer);
    if (this.suspended || this.closed) return;
    const { pingIntervalMs } = resolveMobileDirectKeepaliveConfig(this.kind, this.rtcStreams.size > 0);
    this.pingTimer = setInterval(() => this.ping(), pingIntervalMs);
  }

  setSuspended(value: boolean) {
    if (this.suspended === value || this.closed) return;
    this.suspended = value;
    if (value) this.suspendedAt = Date.now();
    else this.resumedAt = Date.now();
    if (value && this.initPingTimer) {
      clearTimeout(this.initPingTimer);
      this.initPingTimer = null;
    }
    this.clearPongWait();
    this.restartPing();
    if (!value) this.ping();
  }

  clearPongWait() {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    this.missedPongs = 0;
  }

  ping() {
    if (this.suspended || this.closed || this.pongTimer) return;
    const now = Date.now();
    this.lastPingSentAt = now;
    const { pongWaitMs: wait } = resolveMobileDirectKeepaliveConfig(this.kind, this.rtcStreams.size > 0);
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (this.closed) return;
      if (Date.now() - this.lastBidirectionalRxAt < wait) {
        this.missedPongs = 0;
        return;
      }
      this.missedPongs += 1;
      if (this.missedPongs < MISSED_PONG_LIMIT) {
        this.ping();
        return;
      }
      this.evictedForStall = true;
      this.close();
    }, wait);
    if (!this.send({ type: "ping", t: now })) this.clearPongWait();
  }

  call(method: RpcMethod, params: unknown, timeoutMs: number): Promise<unknown> {
    if (!this.open) {
      return Promise.reject(new DirectError("offline", "直连断开了", false));
    }
    const id = `d${Date.now().toString(36)}${(this.seq++).toString(36)}`;
    const startedAt = Date.now();
    const ackBudget = portalFrameAckBudgetMs(method, params, this.kind);
    if (ackBudget !== null) timeoutMs = Math.min(timeoutMs, ackBudget);
    return new Promise((resolve, reject) => {
      let dueAt = startedAt + timeoutMs;
      let wakeExtended = false;
      const entry = {
        resolve,
        reject,
        timer: 0 as unknown as ReturnType<typeof setTimeout>,
        startedAt,
        method,
        wakeExtended: false,
      };
      const onTimeout = () => {
        if (this.pending.get(id) !== entry) return;
        // A frame receipt can expire before a normal round trip. Leave link
        // health to pings and ordinary RPCs, even when resuming from background.
        if (ackBudget !== null) {
          this.pending.delete(id);
          reject(new DirectError("timeout", "画面确认超时", true));
          return;
        }
        const firedAt = Date.now();
        if (directRpcTimeoutVerdict({ firedAt, dueAt, wakeExtended }) === "extend_wake_grace") {
          wakeExtended = true;
          entry.wakeExtended = true;
          dueAt = firedAt + WAKE_RPC_GRACE_MS;
          this.ping();
          if (this.closed || this.pending.get(id) !== entry) return;
          entry.timer = setTimeout(onTimeout, WAKE_RPC_GRACE_MS);
          return;
        }
        this.pending.delete(id);
        const timerThrottled = wakeExtended;
        const staleBidirectional = !timerThrottled && firedAt - this.lastBidirectionalRxAt > PING_EVERY_MS + PONG_WAIT_MS;
        if (shouldDeferMobileWsLongRpcEviction({ kind: this.kind, method, wsOpen: this.open, missedPongs: this.missedPongs, missedPongLimit: MISSED_PONG_LIMIT, staleBidirectional, isLongServerMethod: MOBILE_WEBRTC_LONG_SERVER_METHODS.has(method) })) {
          reject(new DirectError("timeout", "电脑那边没有及时回应", true, timerThrottled || undefined));
          this.ping();
          return;
        }
        this.consecutiveTimeouts += 1;
        if (this.kind === "webrtc-p2p" && !timerThrottled) {
          this.slowRpcCount += 1; this.lastSlowRpcAt = firedAt; this.notifyDegradedOnce(`rpc-timeout-${method}`);
        }
        reject(new DirectError("timeout", "电脑那边没有及时回应", true, timerThrottled || undefined));
        if (this.consecutiveTimeouts >= TIMEOUT_EVICT_LIMIT || staleBidirectional) {
          if (!timerThrottled) this.evictedForStall = true;
          this.close();
        } else {
          this.ping();
        }
      };
      entry.timer = setTimeout(onTimeout, timeoutMs);
      this.pending.set(id, entry);
      const status = this.sendFrame({ type: "rpc", id, to: this.to, method, params }, false);
      if (status !== "sent") {
        if (this.pending.get(id) === entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
        }
        const msg = status === "encode_error" ? "直连消息编码失败" : "直连断开了";
        reject(new DirectError("offline", msg, status === "partial"));
        if (status === "send_error" || status === "partial") {
          this.close();
        }
      }
    });
  }

  subscribe(id: string, stream: StreamKind, params: unknown): boolean {
    if (stream === "portal" && params && typeof params === "object") {
      params = { ...params, binaryFrames: true };
    }
    if (this.rtc) {
      this.rtcStreams.set(id, -1);
      if (this.rtcStreams.size === 1) {
        this.clearPongWait();
        this.restartPing();
      }
    }
    const sent = this.send({ type: "stream_subscribe", id, to: this.to, stream, params });
    if (!sent) this.forgetStream(id);
    return sent;
  }

  private forgetStream(id: string) {
    if (this.rtcStreams.delete(id) && !this.rtcStreams.size) this.restartPing();
  }

  unsubscribe(id: string): void {
    this.forgetStream(id);
    // If the host cannot be told to release the stream, tear it down with its peer.
    if (this.sendFrame({ type: "stream_unsubscribe", id, to: this.to }) === "busy") this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    unregisterActiveMobileDirectLink(this.to, this);
    clearInterval(this.pingTimer);
    if (this.initPingTimer) { clearTimeout(this.initPingTimer); this.initPingTimer = null; }
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
    if (this.pongWaiters.length > 0) for (const w of this.pongWaiters.splice(0)) w(null);
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new DirectError("offline", "直连断开了", true)); }
    this.pending.clear(); this.rtcStreams.clear(); this.rtc?.close();
    if (this.ws) { this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null; try { this.ws.close(); } catch { /* already closed */ } }
    this.handlers.onClose(this);
  }
}
