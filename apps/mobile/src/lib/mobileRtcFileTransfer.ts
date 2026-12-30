/**
 * Mobile WebRTC P2P bidirectional file transfer (`hp-get` / `hp-put`) and jitter-tolerant
 * burst health probe helpers.
 *
 * Wire-compatible with `apps/hostd/src/webrtc.ts` (`attachGetChannel` / `attachPutChannel`)
 * and Desktop `apps/desktop/src/lib/direct.ts` (`getFile` / `putFile`).
 */
import {
  WEBRTC_BIN_CHUNK_BYTES,
  WEBRTC_GET_CHANNEL,
  WEBRTC_PUT_CHANNEL,
  payloadBytes,
  type TransportTraffic,
  type WebRtcProxyHairpinReason,
  type WebRtcProxyHairpinVerdict,
} from "@herdr-pocket/protocol";
import { decodeBase64ToBytes } from "./filePreview.ts";

/** Max wait (ms) for a WebRTC `hp-get` DataChannel to open and receive its initial `meta` header. */
export const MOBILE_WEBRTC_GET_OPEN_TIMEOUT_MS = 6_000;
/** Max silence (ms) between consecutive `hp-get` chunks before aborting cleanly. */
export const MOBILE_WEBRTC_GET_IDLE_TIMEOUT_MS = 15_000;
/** Max wait (ms) for a WebRTC `hp-put` DataChannel to open and receive `ready`. */
export const MOBILE_WEBRTC_PUT_OPEN_TIMEOUT_MS = 6_000;
/** Max silence (ms) between `hp-put` flow-control drains or final `done` acknowledgement. */
export const MOBILE_WEBRTC_PUT_IDLE_TIMEOUT_MS = 20_000;
/** Default in-memory safety cap for buffered `hp-get` preview fetches (16 MiB). */
export const MOBILE_WEBRTC_GET_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
/** SCTP bufferedAmount high-water mark before `hp-put` pauses to let the wire drain. */
export const MOBILE_WEBRTC_DC_HIGH_WATER = 512 * 1024;
/** SCTP bufferedAmount low-water mark where `hp-put` resumes chunk writes. */
export const MOBILE_WEBRTC_DC_LOW_WATER = 256 * 1024;
/** Max consecutive silence (ms) with zero `bufferedAmount` decrease before declaring `hp-put` stalled. */
export const MOBILE_WEBRTC_DC_PROGRESS_STALL_MS = 10_000;
/** Poll safety interval (ms) while waiting for `hp-put` SCTP buffer drain. */
const MOBILE_WEBRTC_DRAIN_POLL_MS = 25;
/** Per-ping jitter grace deadline (ms) so a single 350-580ms jitter spike is measured instead of counted as packet loss. */
export const MOBILE_WEBRTC_BURST_JITTER_GRACE_MS = 600;
/** Maximum isolated misses before early-aborting remaining burst probes. */
export const MOBILE_WEBRTC_BURST_MAX_TRANSIENT_MISSES = 1;

export interface MobileRtcDynamicMessage {
  data: string | Uint8Array;
  /** Original single-line Base64 payload when delivered from native bridge (avoids re-encoding). */
  rawBase64?: string;
}

export interface MobileRtcDynamicChannel {
  readonly label: string;
  readyState: "connecting" | "open" | "closing" | "closed";
  bufferedAmount: number;
  onopen: (() => void) | null;
  onmessage: ((ev: MobileRtcDynamicMessage) => void) | null;
  onbufferedamountlow?: (() => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  sendText(text: string): void;
  sendBinary(bytesOrBase64: Uint8Array | string, byteLength?: number): void;
  close(): void;
}

export interface MobileRtcGetFileRequest {
  token: string;
  path?: string;
  start?: number;
  end?: number;
}

export interface MobileRtcGetFileOptions {
  signal?: AbortSignal;
  openTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxBufferBytes?: number;
  onProgress?: (loaded: number, total: number) => void;
  /**
   * Optional streaming sink (e.g. `MediaCache.writeMediaCacheChunk`). When provided, chunks are
   * flushed sequentially without retaining the whole file in JS RAM (`bytes` in result is empty).
   */
  onChunk?: (offset: number, bytes: Uint8Array, rawBase64?: string) => Promise<void> | void;
  traffic?: TransportTraffic;
}

export interface MobileRtcGetFileResult {
  bytes: Uint8Array;
  mime: string;
  size: number;
  loadedBytes: number;
}

export interface MobileRtcPutFileSource {
  bytes: number;
  /** Reads `[offset, offset + length)` as single-line Base64 (zero JS decode/re-encode on native). */
  readChunkBase64: (offset: number, length: number) => Promise<string>;
}

export interface MobileRtcPutFileOptions {
  signal?: AbortSignal;
  openTimeoutMs?: number;
  idleTimeoutMs?: number;
  drainStallMs?: number;
  onProgress?: (sent: number, total: number) => void;
  traffic?: TransportTraffic;
}

function waitChannelBufferedBelow(
  dc: MobileRtcDynamicChannel,
  lowWater: number,
  maxWaitMs: number,
  signal?: AbortSignal,
  opts?: { progressStallMs?: number; onDrainProgress?: (buffered: number) => void },
): Promise<boolean> {
  if (dc.readyState !== "open" || signal?.aborted) return Promise.resolve(false);
  if (dc.bufferedAmount <= lowWater) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const startedAt = Date.now();
    let lastProgressAt = startedAt;
    let minSeenBuffered = dc.bufferedAmount;
    const hardWaitMs = Math.max(100, maxWaitMs);
    const stallMs = Math.max(MOBILE_WEBRTC_DRAIN_POLL_MS, Math.min(hardWaitMs, opts?.progressStallMs ?? MOBILE_WEBRTC_DC_PROGRESS_STALL_MS));
    const prevOnLow = dc.onbufferedamountlow ?? null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      signal?.removeEventListener("abort", onAbort);
      if (dc.onbufferedamountlow === onLow) dc.onbufferedamountlow = prevOnLow;
      resolve(ok);
    };
    const check = () => {
      if (dc.readyState !== "open" || signal?.aborted) return finish(false);
      const cur = dc.bufferedAmount;
      if (cur <= lowWater) {
        opts?.onDrainProgress?.(cur);
        return finish(true);
      }
      const now = Date.now();
      if (cur < minSeenBuffered) {
        minSeenBuffered = cur;
        lastProgressAt = now;
        opts?.onDrainProgress?.(cur);
      }
      if (now - lastProgressAt >= stallMs || now - startedAt >= hardWaitMs) {
        finish(false);
      }
    };
    const onLow = () => { prevOnLow?.(); check(); };
    const onAbort = () => finish(false);
    dc.onbufferedamountlow = onLow;
    signal?.addEventListener("abort", onAbort, { once: true });
    const poll = setInterval(check, MOBILE_WEBRTC_DRAIN_POLL_MS);
  });
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0 || totalBytes <= 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0]!.byteLength === totalBytes) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Downloads a full file or byte range over a dedicated ordered WebRTC DataChannel (`hp-get`).
 * Returns `null` on any transport failure, timeout, abort, or size mismatch so callers fall back cleanly.
 */
export async function executeMobileRtcGetFile(
  openChannel: (label: string, ordered: boolean) => MobileRtcDynamicChannel | null,
  req: MobileRtcGetFileRequest,
  opts: MobileRtcGetFileOptions = {},
): Promise<MobileRtcGetFileResult | null> {
  if (!req.token || opts.signal?.aborted) return null;
  const dc = openChannel(WEBRTC_GET_CHANNEL, true);
  if (!dc) return null;

  const openTimeoutMs = opts.openTimeoutMs ?? MOBILE_WEBRTC_GET_OPEN_TIMEOUT_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? MOBILE_WEBRTC_GET_IDLE_TIMEOUT_MS;
  const maxBufferBytes = opts.maxBufferBytes ?? MOBILE_WEBRTC_GET_MAX_BUFFER_BYTES;

  return new Promise<MobileRtcGetFileResult | null>((resolve) => {
    let settled = false;
    let cmdSent = false;
    let gotMeta = false;
    let mime = "application/octet-stream";
    let fileSize = 0;
    let expectedBytes: number | null = null;
    let loaded = 0;
    const chunks: Uint8Array[] = [];
    let writeChain = Promise.resolve();
    let stallTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: MobileRtcGetFileResult | null) => {
      if (settled) return;
      settled = true;
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      opts.signal?.removeEventListener("abort", onAbort);
      dc.onopen = dc.onmessage = dc.onclose = dc.onerror = null;
      try {
        dc.close();
      } catch {
        // ignore close failure
      }
      resolve(result);
    };

    const bumpTimer = (ms: number) => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => finish(null), Math.max(50, ms));
    };

    const onAbort = () => finish(null);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    bumpTimer(openTimeoutMs);

    const sendGetRequest = () => {
      if (cmdSent || settled || dc.readyState !== "open") return;
      cmdSent = true;
      bumpTimer(openTimeoutMs);
      try {
        const command = JSON.stringify({
          type: "get",
          token: req.token,
          ...(req.path ? { path: req.path } : {}),
          ...(typeof req.start === "number" ? { start: req.start } : {}),
          ...(typeof req.end === "number" ? { end: req.end } : {}),
        });
        dc.sendText(command);
        opts.traffic?.addBytes("webrtc-p2p", "tx", payloadBytes(command));
      } catch {
        finish(null);
      }
    };

    dc.onopen = sendGetRequest;
    dc.onerror = () => finish(null);
    dc.onclose = () => {
      if (!settled) finish(null);
    };
    dc.onmessage = (ev) => {
      if (settled) return;
      if (typeof ev.data === "string") {
        opts.traffic?.addBytes("webrtc-p2p", "rx", payloadBytes(ev.data));
        let msg: { type?: string; mime?: string; size?: number; start?: number; end?: number; bytes?: number };
        try {
          msg = JSON.parse(ev.data) as typeof msg;
        } catch {
          finish(null);
          return;
        }
        if (msg.type === "meta") {
          gotMeta = true;
          mime = typeof msg.mime === "string" && msg.mime ? msg.mime : mime;
          fileSize = typeof msg.size === "number" && Number.isFinite(msg.size) ? Math.max(0, Math.floor(msg.size)) : 0;
          if (typeof msg.start === "number" && typeof msg.end === "number" && msg.end >= msg.start) {
            expectedBytes = msg.end - msg.start + 1;
          } else {
            expectedBytes = fileSize;
          }
          if (!opts.onChunk && expectedBytes > maxBufferBytes) {
            finish(null);
            return;
          }
          bumpTimer(idleTimeoutMs);
          return;
        }
        if (msg.type === "eof") {
          const reportedBytes = typeof msg.bytes === "number" && Number.isFinite(msg.bytes) ? msg.bytes : null;
          void writeChain.then(() => {
            if (settled) return;
            if (!gotMeta) {
              finish(null);
              return;
            }
            if (expectedBytes !== null && expectedBytes > 0 && loaded !== expectedBytes) {
              finish(null);
              return;
            }
            if (reportedBytes !== null && reportedBytes !== loaded) {
              finish(null);
              return;
            }
            const bytes = opts.onChunk ? new Uint8Array(0) : concatChunks(chunks, loaded);
            finish({ bytes, mime, size: fileSize || loaded, loadedBytes: loaded });
          });
          return;
        }
        if (msg.type === "error") {
          finish(null);
        }
        return;
      }

      const chunkBytes = ev.data;
      if (!(chunkBytes instanceof Uint8Array)) return;
      opts.traffic?.addBytes("webrtc-p2p", "rx", chunkBytes.byteLength);
      if (!gotMeta) {
        finish(null);
        return;
      }
      bumpTimer(idleTimeoutMs);
      const offset = loaded;
      loaded += chunkBytes.byteLength;
      if (!opts.onChunk) {
        if (loaded > maxBufferBytes) {
          finish(null);
          return;
        }
        chunks.push(chunkBytes);
        opts.onProgress?.(loaded, expectedBytes ?? fileSize);
        return;
      }
      const sink = opts.onChunk;
      const rawB64 = ev.rawBase64;
      writeChain = writeChain
        .then(async () => {
          if (settled) return;
          await sink(offset, chunkBytes, rawB64);
          if (!settled) {
            bumpTimer(idleTimeoutMs);
            opts.onProgress?.(loaded, expectedBytes ?? fileSize);
          }
        })
        .catch(() => finish(null));
    };

    if (dc.readyState === "open") {
      sendGetRequest();
    }
  });
}

/**
 * Streams a file over a dedicated ordered binary WebRTC DataChannel (`hp-put`).
 * Returns `true` strictly when hostd confirms `done` with `receivedBytes === source.bytes`.
 */
export async function executeMobileRtcPutFile(
  openChannel: (label: string, ordered: boolean) => MobileRtcDynamicChannel | null,
  token: string,
  source: MobileRtcPutFileSource,
  opts: MobileRtcPutFileOptions = {},
): Promise<boolean> {
  if (!token || !Number.isFinite(source.bytes) || source.bytes <= 0 || opts.signal?.aborted) {
    return false;
  }
  const dc = openChannel(WEBRTC_PUT_CHANNEL, true);
  if (!dc) return false;

  const openTimeoutMs = opts.openTimeoutMs ?? MOBILE_WEBRTC_PUT_OPEN_TIMEOUT_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? MOBILE_WEBRTC_PUT_IDLE_TIMEOUT_MS;
  const totalBytes = Math.floor(source.bytes);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let initSent = false;
    let uploadStarted = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      opts.signal?.removeEventListener("abort", onAbort);
      dc.onopen = dc.onmessage = dc.onclose = dc.onerror = null;
      if ("onbufferedamountlow" in dc) dc.onbufferedamountlow = null;
      try {
        dc.close();
      } catch {
        // ignore close failure
      }
      resolve(ok);
    };

    const bumpTimer = (ms: number) => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => finish(false), Math.max(50, ms));
    };

    const onAbort = () => finish(false);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    bumpTimer(openTimeoutMs);

    const waitDrain = (threshold: number) =>
      waitChannelBufferedBelow(dc, threshold, Math.max(idleTimeoutMs, MOBILE_WEBRTC_DC_PROGRESS_STALL_MS * 2), opts.signal, {
        progressStallMs: opts.drainStallMs ?? Math.min(idleTimeoutMs, MOBILE_WEBRTC_DC_PROGRESS_STALL_MS),
        onDrainProgress: () => bumpTimer(idleTimeoutMs),
      });

    const streamChunks = async () => {
      if (uploadStarted || settled) return;
      uploadStarted = true;
      try {
        let sent = 0;
        for (let off = 0; off < totalBytes; off += WEBRTC_BIN_CHUNK_BYTES) {
          if (settled || dc.readyState !== "open" || opts.signal?.aborted) return finish(false);
          const length = Math.min(WEBRTC_BIN_CHUNK_BYTES, totalBytes - off);
          const b64 = await source.readChunkBase64(off, length);
          if (settled || dc.readyState !== "open" || opts.signal?.aborted) return finish(false);
          while (!settled && dc.readyState === "open" && dc.bufferedAmount > MOBILE_WEBRTC_DC_HIGH_WATER) {
            if (!(await waitDrain(MOBILE_WEBRTC_DC_LOW_WATER))) return finish(false);
          }
          if (settled || dc.readyState !== "open" || opts.signal?.aborted) return finish(false);
          dc.sendBinary(b64, length);
          opts.traffic?.addBytes("webrtc-p2p", "tx", length);
          bumpTimer(idleTimeoutMs);
          sent += length;
          opts.onProgress?.(sent, totalBytes);
        }
        // Drain queued SCTP chunks before sending `eof` so slow WAN/cellular uploads never time out at 100%.
        while (!settled && dc.readyState === "open" && dc.bufferedAmount > MOBILE_WEBRTC_DC_LOW_WATER) {
          if (!(await waitDrain(MOBILE_WEBRTC_DC_LOW_WATER))) return finish(false);
        }
        if (settled || dc.readyState !== "open" || opts.signal?.aborted) return finish(false);
        const eofCmd = JSON.stringify({ type: "eof" });
        dc.sendText(eofCmd);
        opts.traffic?.addBytes("webrtc-p2p", "tx", payloadBytes(eofCmd));
        bumpTimer(idleTimeoutMs);
      } catch {
        finish(false);
      }
    };

    const sendPutHeader = () => {
      if (initSent || settled || dc.readyState !== "open") return;
      initSent = true;
      bumpTimer(openTimeoutMs);
      try {
        const command = JSON.stringify({ type: "put", token });
        dc.sendText(command);
        opts.traffic?.addBytes("webrtc-p2p", "tx", payloadBytes(command));
      } catch {
        finish(false);
      }
    };

    dc.onopen = sendPutHeader;
    dc.onerror = () => finish(false);
    dc.onclose = () => {
      if (!settled) finish(false);
    };
    dc.onmessage = (ev) => {
      if (settled || typeof ev.data !== "string") return;
      opts.traffic?.addBytes("webrtc-p2p", "rx", payloadBytes(ev.data));
      bumpTimer(idleTimeoutMs);
      let msg: { type?: string; receivedBytes?: number };
      try {
        msg = JSON.parse(ev.data) as typeof msg;
      } catch {
        finish(false);
        return;
      }
      if (msg.type === "ready") {
        void streamChunks();
      } else if (msg.type === "done") {
        finish(msg.receivedBytes === totalBytes);
      } else if (msg.type === "error") {
        finish(false);
      }
    };

    if (dc.readyState === "open") {
      sendPutHeader();
    }
  });
}

export interface MobileBurstProbeContext {
  count: number;
  probeTimeoutMs: number;
  relayRttMs?: number | null;
  thresholdMs: number;
  lossDegradeThreshold: number;
  percentile: number;
  isOpen: () => boolean;
  measureRtt: (timeoutMs: number) => Promise<number | null>;
  sampleWebRtcStats: () => Promise<void>;
  getUdpLossRate: () => number;
  getProxyHairpinVerdict: () => WebRtcProxyHairpinVerdict;
  canHostPortal: () => boolean;
  isDegradedForInteractive: () => boolean;
  onTransientSpikeNormalized?: (medianMs: number) => void;
}

export interface MobileBurstProbeOutcome {
  ok: boolean;
  lossRate: number;
  p95Ms: number | null;
  transportFailed: boolean;
  portalEligible: boolean;
  proxyHairpin?: boolean;
  hairpinReason?: WebRtcProxyHairpinReason;
  samples: number[];
  /** True when a single isolated timeout recovered cleanly via a follow-up confirmation ping. */
  transientJitterRecovered?: boolean;
}

/**
 * Runs a jitter-tolerant WebRTC burst probe:
 * - Never aborts the burst on a single 350ms ping jitter spike: gives each ping up to
 *   `max(probeTimeoutMs, 600ms)` so a delayed reliable SCTP pong is measured rather than miscounted as 33.3% loss;
 * - Continues measuring remaining pings after a single miss instead of breaking immediately;
 * - When all pings reply (0% loss) with N-1 fast samples (<= thresholdMs) and only 1 isolated jitter spike,
 *   normalizes the outlier to the clean median so a single GC/cellular hiccup does not ban WebRTC for 60s -> 300s;
 * - Strictly rejects persistent packet loss (> 2%), persistent high RTT, and proxy hairpins.
 */
export async function runMobileWebRtcBurstProbe(ctx: MobileBurstProbeContext): Promise<MobileBurstProbeOutcome> {
  const perPingTimeoutMs = Math.max(ctx.probeTimeoutMs, MOBILE_WEBRTC_BURST_JITTER_GRACE_MS);
  const samples: number[] = [];
  let failed = 0;
  let sent = 0;

  for (let i = 0; i < ctx.count; i += 1) {
    if (!ctx.isOpen()) {
      failed += ctx.count - i;
      sent += ctx.count - i;
      break;
    }
    sent += 1;
    const rtt = await ctx.measureRtt(perPingTimeoutMs);
    if (rtt === null) {
      failed += 1;
      // 2+ misses already prove real packet loss; bail early instead of burning another timeout.
      if (failed > MOBILE_WEBRTC_BURST_MAX_TRANSIENT_MISSES) break;
    } else {
      samples.push(rtt);
    }
  }

  await ctx.sampleWebRtcStats();

  const sorted = [...samples].sort((a, b) => a - b);
  const rawP95Ms =
    sorted.length > 0
      ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ctx.percentile) - 1)]!
      : null;
  const medianMs = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)]! : null;
  const secondHighestMs = sorted.length >= 2 ? sorted[sorted.length - 2]! : rawP95Ms;

  // Single isolated jitter spike with 0% packet loss and >=2 clean fast replies (<= thresholdMs):
  // normalize to clean median so transient cellular/GC jitter never triggers a 60s -> 300s WebRTC ban.
  const transientJitterRecovered =
    failed === 0 &&
    sorted.length >= 3 &&
    rawP95Ms !== null &&
    rawP95Ms > ctx.thresholdMs &&
    secondHighestMs !== null &&
    secondHighestMs <= ctx.thresholdMs &&
    medianMs !== null;
  if (transientJitterRecovered && medianMs !== null) {
    ctx.onTransientSpikeNormalized?.(medianMs);
  }
  const p95Ms = transientJitterRecovered ? medianMs : rawP95Ms;

  const pingLoss = sent > 0 ? failed / sent : 1;
  const lossRate = Math.max(ctx.getUdpLossRate(), pingLoss);

  const hairpin = ctx.getProxyHairpinVerdict();
  if (hairpin.isHairpin) {
    return {
      ok: false,
      lossRate,
      p95Ms,
      transportFailed: true,
      portalEligible: false,
      proxyHairpin: true,
      hairpinReason: hairpin.reason ?? "far_slower_than_relay",
      samples,
    };
  }

  const transportFailed =
    !ctx.isOpen() || failed > 0 || p95Ms === null || lossRate > ctx.lossDegradeThreshold;
  const highRtt = p95Ms !== null && p95Ms > ctx.thresholdMs;
  const portalEligible = !transportFailed && ctx.canHostPortal();
  const ok = !transportFailed && !highRtt && !ctx.isDegradedForInteractive();
  return {
    ok,
    lossRate,
    p95Ms,
    transportFailed,
    portalEligible,
    samples,
    ...(transientJitterRecovered ? { transientJitterRecovered: true } : {}),
  };
}

/** Decodes a `Uint8Array` or Base64 string chunk into raw bytes for mock/test channels. */
export function normalizeRtcBinaryPayload(payload: Uint8Array | string): Uint8Array {
  return typeof payload === "string" ? decodeBase64ToBytes(payload) : payload;
}

export interface NativeDynamicChannelBridge {
  rtcOpenChannel(id: string, chId: string, label: string, ordered: boolean): void;
  rtcSendChannel(id: string, chId: string, data: string, binary: boolean): void;
  rtcCloseChannel(id: string, chId: string): void;
  rtcChannelConsumed?(id: string, chId: string, count: number): void;
}

export interface NativeDynamicChannelRegistry {
  open(label: string, ordered: boolean): MobileRtcDynamicChannel | null;
  handleEvent(event: { kind: string; data: string; ch?: string; buffered?: number }): boolean;
  closeAll(): void;
}

/**
 * Manages per-peer native dynamic DataChannels (`hp-get` / `hp-put`) with accurate
 * in-flight + SCTP `bufferedAmount` tracking and batched inbound credit release.
 */
export function createNativeDynamicChannelRegistry(
  peerId: string,
  bridge: NativeDynamicChannelBridge,
  encodeBinaryBase64: (bytes: Uint8Array) => string,
  ackBatch: number,
  isPeerClosed: () => boolean,
): NativeDynamicChannelRegistry {
  type Entry = { ch: MobileRtcDynamicChannel; pendingNative: number; sctpBuffered: number; rxCount: number };
  const map = new Map<string, Entry>();
  let serial = 0;

  return {
    open(label: string, ordered: boolean): MobileRtcDynamicChannel | null {
      if (isPeerClosed()) return null;
      const chId = `c${++serial}`;
      const entry: Entry = {
        pendingNative: 0,
        sctpBuffered: 0,
        rxCount: 0,
        ch: {
          label,
          readyState: "connecting",
          get bufferedAmount() {
            return entry.pendingNative + entry.sctpBuffered;
          },
          set bufferedAmount(v: number) {
            entry.sctpBuffered = Math.max(0, v);
          },
          onopen: null,
          onmessage: null,
          onbufferedamountlow: null,
          onclose: null,
          onerror: null,
          sendText(text: string) {
            if (this.readyState !== "open" || isPeerClosed()) throw new Error("channel not open");
            const bytes = payloadBytes(text);
            entry.pendingNative += bytes;
            try {
              bridge.rtcSendChannel(peerId, chId, text, false);
            } catch (err) {
              entry.pendingNative = Math.max(0, entry.pendingNative - bytes);
              throw err;
            }
          },
          sendBinary(bytesOrBase64: Uint8Array | string, byteLength?: number) {
            if (this.readyState !== "open" || isPeerClosed()) throw new Error("channel not open");
            const b64 = typeof bytesOrBase64 === "string" ? bytesOrBase64 : encodeBinaryBase64(bytesOrBase64);
            const bytes =
              typeof byteLength === "number" && byteLength >= 0
                ? byteLength
                : typeof bytesOrBase64 === "string"
                  ? Math.floor((bytesOrBase64.length * 3) / 4)
                  : bytesOrBase64.byteLength;
            entry.pendingNative += bytes;
            try {
              bridge.rtcSendChannel(peerId, chId, b64, true);
            } catch (err) {
              entry.pendingNative = Math.max(0, entry.pendingNative - bytes);
              throw err;
            }
          },
          close() {
            if (this.readyState === "closed") return;
            this.readyState = "closed";
            map.delete(chId);
            try {
              bridge.rtcCloseChannel(peerId, chId);
            } catch {
              // ignore native close error
            }
          },
        },
      };
      map.set(chId, entry);
      bridge.rtcOpenChannel(peerId, chId, label, ordered);
      return entry.ch;
    },
    handleEvent(event): boolean {
      const chId = event.ch;
      if (!chId) return false;
      const entry = map.get(chId);
      switch (event.kind) {
        case "ch_open":
          if (entry && entry.ch.readyState !== "closed") {
            entry.ch.readyState = "open";
            entry.ch.onopen?.();
          }
          return true;
        case "ch_text":
        case "ch_binary":
          if (entry && entry.ch.readyState !== "closed") {
            if (++entry.rxCount >= ackBatch) {
              bridge.rtcChannelConsumed?.(peerId, chId, entry.rxCount);
              entry.rxCount = 0;
            }
            if (event.kind === "ch_text") entry.ch.onmessage?.({ data: event.data });
            else entry.ch.onmessage?.({ data: decodeBase64ToBytes(event.data), rawBase64: event.data });
          }
          return true;
        case "ch_sent":
          if (entry) {
            const bytes = Number(event.data);
            if (Number.isSafeInteger(bytes) && bytes > 0) entry.pendingNative = Math.max(0, entry.pendingNative - bytes);
            if (typeof event.buffered === "number" && Number.isFinite(event.buffered) && event.buffered >= 0) {
              entry.sctpBuffered = event.buffered;
            }
            if (entry.ch.bufferedAmount <= MOBILE_WEBRTC_DC_LOW_WATER) entry.ch.onbufferedamountlow?.();
          }
          return true;
        case "ch_buffered":
          if (entry) {
            const nextBuf =
              typeof event.buffered === "number" && Number.isFinite(event.buffered) ? event.buffered : Number(event.data);
            if (Number.isFinite(nextBuf) && nextBuf >= 0) entry.sctpBuffered = nextBuf;
            if (entry.ch.bufferedAmount <= MOBILE_WEBRTC_DC_LOW_WATER) entry.ch.onbufferedamountlow?.();
          }
          return true;
        case "ch_closed":
          if (entry) {
            map.delete(chId);
            if (entry.ch.readyState !== "closed") {
              entry.ch.readyState = "closed";
              entry.ch.onclose?.();
            }
          }
          return true;
        default:
          return false;
      }
    },
    closeAll() {
      for (const [chId, entry] of [...map.entries()]) {
        map.delete(chId);
        if (entry.ch.readyState !== "closed") {
          entry.ch.readyState = "closed";
          entry.ch.onclose?.();
        }
      }
    },
  };
}
