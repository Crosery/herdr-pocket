/**
 * A direct link to one computer: the same calls and streams as through the relay, but straight to the
 * computer on the same network, via a VPN, or via a WebRTC DataChannel. LAN sockets use
 * a one-use direct.offer key and DirectCipher. WebRTC uses relay-authenticated SDP and DTLS.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import {
  DIRECT_FROM_PHONE,
  DIRECT_PATH,
  DirectCipher,
  decodeBinaryPortalStreamFrame,
  portalFrameAckBudgetMs,
  utf8Decode,
  type DirectAead,
  type DirectOffer,
  type RpcError,
  type RpcMethod,
  type StreamKind,
  type TransportTraffic,
} from "@herdr-pocket/protocol";

import type { MobileRtc } from "./mobileRtc";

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
      if (
        bridge &&
        bridge.supportsNativeChaCha20Poly1305 !== false &&
        typeof bridge.chacha20Poly1305Seal === "function"
      ) {
        try {
          const out = normalizeUint8Array(bridge.chacha20Poly1305Seal(key, nonce, plain));
          if (out && out.byteLength === plain.byteLength + DIRECT_AEAD_TAG_BYTES) {
            return out;
          }
        } catch {
          if (bridgeOverride === undefined) nativeAeadDisabled = true;
        }
      }
      return chacha20poly1305(key, nonce).encrypt(plain);
    },
    open: (key, nonce, sealed) => {
      if (
        key.byteLength !== DIRECT_AEAD_KEY_BYTES ||
        nonce.byteLength !== DIRECT_AEAD_NONCE_BYTES ||
        sealed.byteLength < DIRECT_AEAD_TAG_BYTES
      ) {
        return null;
      }
      const bridge = getBridge();
      if (
        bridge &&
        bridge.supportsNativeChaCha20Poly1305 !== false &&
        typeof bridge.chacha20Poly1305Open === "function"
      ) {
        try {
          const raw = bridge.chacha20Poly1305Open(key, nonce, sealed);
          if (raw === null || raw === undefined) {
            // Native AEAD rejected authentication tag — fail closed immediately.
            return null;
          }
          const out = normalizeUint8Array(raw);
          if (!out || out.byteLength !== sealed.byteLength - DIRECT_AEAD_TAG_BYTES) {
            return null;
          }
          return out;
        } catch {
          // Only fall back to verified JS AEAD if the native provider itself is unavailable/threw.
          if (bridgeOverride === undefined) nativeAeadDisabled = true;
        }
      }
      try {
        return chacha20poly1305(key, nonce).decrypt(sealed);
      } catch {
        return null;
      }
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
/** Wall-clock timer overrun threshold indicating OS lockscreen/background timer suspension (matches Desktop direct.ts). */
export const WAKE_TIMER_GAP_MS = 6_000;
/** Single-shot wake grace granted when an RPC timeout fires late after lockscreen/background timer suspension. */
export const WAKE_RPC_GRACE_MS = 6_000;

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

export function classifyDirectAddr(addr: string): { kind: "local" | "lan-p2p" | "vpn-p2p"; label: string } {
  const host = addr.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "127.0.0.1" || host === "::1" || host === "localhost") {
    return { kind: "local", label: "本机直连" };
  }
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(host);
  if (m) {
    const oct2 = Number(m[1]);
    if (oct2 >= 64 && oct2 <= 127) return { kind: "vpn-p2p", label: "Tailscale 直连" };
  }
  if (host.startsWith("fd7a:115c:a1e0:")) return { kind: "vpn-p2p", label: "Tailscale 直连" };
  return { kind: "lan-p2p", label: "局域网直连" };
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
}

export class DirectLink {
  readonly to: string;
  /** The address that answered first. */
  readonly addr: string;
  readonly port: number;
  private readonly ws?: WebSocket;
  private readonly cipher?: DirectCipher;
  private readonly rtc?: MobileRtc;
  readonly kind: ReturnType<typeof classifyDirectAddr>["kind"] | "webrtc-p2p";
  private handlers: DirectHandlers;
  private pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; wakeExtended?: boolean }
  >();
  private seq = 0;
  private pingTimer?: ReturnType<typeof setInterval>;
  private readonly rtcStreams = new Map<string, number>();
  private suspended = false;
  private initPingTimer: ReturnType<typeof setTimeout> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBidirectionalRxAt = Date.now();
  private lastPingSentAt = 0;
  private rttMs: number | null = null;
  private missedPongs = 0;
  private consecutiveTimeouts = 0;
  private closed = false;

  private constructor(to: string, handlers: DirectHandlers, transport: {addr: string; port: number; ws: WebSocket; cipher: DirectCipher} | {rtc: MobileRtc}) {
    this.to = to;
    this.handlers = handlers;
    this.restartPing();
    this.initPingTimer = setTimeout(() => {
      this.initPingTimer = null;
      this.ping();
    }, 60);
    if ("rtc" in transport) {
      this.kind = "webrtc-p2p";
      this.addr = "WebRTC";
      this.port = 0;
      this.rtc = transport.rtc;
      this.rtc.onFrame = frame => this.onFrame(frame);
      this.rtc.onClose = () => this.close();
      return;
    }
    const {addr, port, ws, cipher} = transport;
    this.kind = classifyDirectAddr(addr).kind;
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
        plain[2] === 0x46 &&
        plain[3] === 0x31
      ) {
        const decoded = decodeBinaryPortalStreamFrame(plain);
        if (decoded && decoded.bytes.byteLength > 0) {
          this.onFrame({
            type: "stream_event",
            id: decoded.id,
            event: {
              ...decoded.meta,
              kind: "portal_frame",
              data: "",
              rawBytes: decoded.bytes,
              byteLength: decoded.bytes.byteLength,
              transport: this.kind,
            },
          });
          return;
        }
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

  getRttMs(): number | null {
    return this.rttMs;
  }

  pingNow(): void {
    this.ping();
  }

  /**
   * Tries every offered address at once; the first that opens and proves it holds the key wins. Rejects
   * when none does in time (the phone is on another network, a firewall is in the way).
   */
  static open(to: string, offer: DirectOffer, handlers: DirectHandlers, signal?: AbortSignal): Promise<DirectLink> {
    if (
      !offer ||
      typeof offer.key !== "string" ||
      !offer.key ||
      typeof offer.ticket !== "string" ||
      !offer.ticket ||
      !Number.isInteger(offer.port) ||
      offer.port < 1 ||
      offer.port > 65535 ||
      !Array.isArray(offer.addrs) ||
      offer.addrs.length === 0
    ) {
      return Promise.reject(new DirectError("offline", "这台电脑没有可用的直连参数"));
    }
    let key: Uint8Array;
    try {
      key = fromBase64(offer.key);
      if (key.byteLength !== 32) {
        return Promise.reject(new DirectError("offline", "直连密钥无效"));
      }
    } catch {
      return Promise.reject(new DirectError("offline", "直连密钥无效"));
    }
    return new Promise((resolve, reject) => {
      let left = offer.addrs.length;
      let done = false;
      const tries: WebSocket[] = [];
      const closeSilently = (w: WebSocket) => {
        w.onopen = w.onmessage = w.onerror = w.onclose = null;
        try {
          w.close();
        } catch {
          /* ignore */
        }
      };
      if (!left) return reject(new DirectError("offline", "这台电脑没有可用的地址"));
      const finish = () => {
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const cancel = () => {
        if (done) return;
        finish();
        for (const w of tries) closeSilently(w);
        reject(new DirectError("timeout", "直连没有接通"));
      };
      const timer = setTimeout(cancel, DIAL_MS);
      if (signal?.aborted) return cancel();
      signal?.addEventListener("abort", cancel, {once: true});
      const give = (why: string) => {
        if (--left > 0 || done) return;
        finish();
        reject(new DirectError("offline", why));
      };
      for (const addr of offer.addrs) {
        const host = typeof addr === "string" ? formatDirectWsHost(addr) : "";
        const wsUrl = `ws://${host}:${offer.port}${DIRECT_PATH}?ticket=${encodeURIComponent(offer.ticket)}`;
        let ws: WebSocket;
        try {
          // Validate URL synchronously in JS before calling React Native's native WebSocketModule.connect,
          // where OkHttp throws an uncaught IllegalArgumentException on mqt_v_native and crashes Android.
          if (!host || /[\s/\\?#%]/.test(host)) throw new Error("invalid direct host");
          const parsed = new URL(wsUrl);
          const effectivePort = parsed.port ? Number(parsed.port) : 80;
          if (parsed.protocol !== "ws:" || effectivePort !== offer.port) throw new Error("invalid direct url");
          ws = new WebSocket(wsUrl);
        } catch {
          // Guard invalid/scoped IPv6 addresses so remaining valid IPs still dial (CLI-P2-01).
          give("直连地址无效");
          continue;
        }
        ws.binaryType = "arraybuffer";
        tries.push(ws);
        const cipher = new DirectCipher(aead, key, DIRECT_FROM_PHONE);
        let failed = false;
        const fail = (why: string) => {
          if (failed) return;
          failed = true;
          closeSilently(ws);
          give(why);
        };
        ws.onmessage = (ev) => {
          if (done || failed) return;
          handlers.traffic?.add(classifyDirectAddr(addr).kind, "rx", ev.data);
          let f: Frame | null = null;
          try {
            const text =
              typeof ev.data === "string" || !ev.data ? null : cipher.open(new Uint8Array(ev.data as ArrayBuffer));
            f = text === null ? null : (JSON.parse(text) as Frame);
          } catch {
            f = null;
          }
          // Only the key holder can seal this greeting. A proven identity mismatch must
          // stop the entire dial, even if another address or ICE would otherwise succeed.
          if (f?.type === "welcome" && f.device !== to) {
            finish();
            for (const w of tries) closeSilently(w);
            return reject(new DirectError("forbidden", "对方不是这台电脑"));
          }
          if (f?.type !== "welcome") return fail("对方不是这台电脑");
          finish();
          for (const w of tries) if (w !== ws) closeSilently(w);
          resolve(new DirectLink(to, handlers, {addr, port: offer.port, ws, cipher}));
        };
        ws.onerror = () => fail("连不上");
        ws.onclose = () => fail("连不上");
      }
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
      if (f.error) p.reject(new DirectError(f.error.code, f.error.message));
      else p.resolve(f.result);
    } else if (f.type === "pong") {
      this.lastBidirectionalRxAt = now;
      this.missedPongs = 0;
      this.consecutiveTimeouts = 0;
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      const echoedT = typeof f.t === "number" ? f.t : this.lastPingSentAt;
      if (echoedT > 0) {
        this.rttMs = Math.max(1, Math.min(9999, now - echoedT));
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
    this.pingTimer = setInterval(() => this.ping(), this.rtcStreams.size ? ACTIVE_RTC_PROBE_MS : PING_EVERY_MS);
  }

  setSuspended(value: boolean) {
    if (this.suspended === value || this.closed) return;
    this.suspended = value;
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
    const wait = this.rtcStreams.size ? ACTIVE_RTC_PROBE_MS : PONG_WAIT_MS;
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
        this.consecutiveTimeouts += 1;
        const staleBidirectional =
          !timerThrottled && firedAt - this.lastBidirectionalRxAt > PING_EVERY_MS + PONG_WAIT_MS;
        reject(new DirectError("timeout", "电脑那边没有及时回应", true, timerThrottled || undefined));
        if (this.consecutiveTimeouts >= TIMEOUT_EVICT_LIMIT || staleBidirectional) {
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
    clearInterval(this.pingTimer);
    if (this.initPingTimer) {
      clearTimeout(this.initPingTimer);
      this.initPingTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new DirectError("offline", "直连断开了", true));
    }
    this.pending.clear();
    this.rtcStreams.clear();
    this.rtc?.close();
    if (this.ws) {
      this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null;
      try { this.ws.close(); } catch { /* already closed */ }
    }
    this.handlers.onClose(this);
  }
}
