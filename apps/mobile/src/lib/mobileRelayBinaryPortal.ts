/**
 * Zero-JSON / zero-Base64 Relay binary portal frame decoder (`PKB2` / `PKF1` / `PKV2`)
 * and single-tick latest-frame-wins coalescer for Mobile (`apps/mobile`).
 *
 * Eliminates the 16 MiB JSON backlog and multi-second Hermes `JSON.parse()` main-thread
 * stalls when viewing remote desktops over Relay by:
 * 1. Negotiating `binaryFrames: true, relayBinary: true` on Relay portal subscriptions;
 * 2. Decoding raw binary WebSocket `ArrayBuffer` packets directly into `rawBytes`;
 * 3. Coalescing bursts within the same tick / animation frame so superseded frames are
 *    dropped before touching React state or native Base64 encoding.
 */
import {
  PORTAL_BACKPRESSURE_CRITICAL_BYTES,
  PORTAL_BACKPRESSURE_HIGH_WATER_BYTES,
  decodeBinaryPortalBatch,
  decodeBinaryPortalStreamFrame,
  decodePortalVideoFrame,
  isPortalBatchPacket,
  isPortalVideoPacket,
  portalCodecToMime,
  type ServerFrame,
} from "@herdr-pocket/protocol";

export interface DecodeMobileBinaryPacketsOptions {
  /**
   * When `true`, `PKV2` `video/h264` and `video/hevc` packets are decoded zero-copy with
   * `streamFormat: "annexb" | "avcc" | "hvcc"` for hardware/WebView decoder pipelines.
   * Defaults to `false` so legacy `<Image>`-only consumers safely ignore raw NAL units.
   */
  acceptVideoFrames?: boolean;
}

export interface MobilePortalBackpressureEvent {
  streamId: string;
  pendingBytes: number;
  droppedCount: number;
  critical: boolean;
  requestKeyframe: boolean;
}

export interface MobileDecodedPortalStreamFrame {
  type: "stream_event";
  id: string;
  event: Record<string, unknown> & {
    kind: "portal_frame";
    portalId: string;
    seq?: number;
    data: string;
    rawBytes: Uint8Array;
    byteLength: number;
    transport: "relay";
  };
}

/**
 * Augments a `"portal"` stream subscription's params with transport metadata,
 * `relayBinary` negotiation (explicitly clearing stale binary flags on legacy Relays),
 * and optional `keyframe: true` on rehome/reconnect so first frames never stall.
 */
export function augmentMobilePortalStreamParams(
  rawParams: unknown,
  via: { kind: string } | undefined,
  relaySupportsBinary: boolean,
  forceKeyframe = false,
): unknown {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    return rawParams;
  }
  const base = rawParams as Record<string, unknown>;
  const keyframePatch = forceKeyframe ? { keyframe: true } : {};
  if (via) {
    const clearRelayBinary = "relayBinary" in base ? { relayBinary: false } : {};
    return {
      ...base,
      ...clearRelayBinary,
      ...keyframePatch,
      transport: via.kind === "local" ? "local" : "p2p",
    };
  }
  const hasPortalTarget = typeof base.portalId === "string" && base.portalId.trim().length > 0;
  const wantsBinary = relaySupportsBinary && (hasPortalTarget || base.binaryFrames === true);
  if (wantsBinary) {
    return {
      ...base,
      binaryFrames: true,
      relayBinary: true,
      ...keyframePatch,
      transport: "relay",
    };
  }
  const clearBinary = "binaryFrames" in base ? { binaryFrames: false } : {};
  const clearRelayBinary = "relayBinary" in base ? { relayBinary: false } : {};
  return {
    ...base,
    ...clearBinary,
    ...clearRelayBinary,
    ...keyframePatch,
    transport: "relay",
  };
}

/**
 * Decodes a single Relay binary WebSocket message (`PKB2` micro-batch, `PKF1`, or `PKV2`)
 * into normalized `stream_event` frames carrying zero-copy `rawBytes`.
 */
export function decodeMobileRelayBinaryPackets(
  bytes: Uint8Array,
  opts?: DecodeMobileBinaryPacketsOptions,
): MobileDecodedPortalStreamFrame[] {
  if (bytes.byteLength < 8) return [];
  const packets = isPortalBatchPacket(bytes) ? decodeBinaryPortalBatch(bytes) : [bytes];
  if (!packets || packets.length === 0) return [];
  const acceptVideo = opts?.acceptVideoFrames === true;

  const out: MobileDecodedPortalStreamFrame[] = [];
  for (const pkt of packets) {
    if (isPortalVideoPacket(pkt)) {
      const v = decodePortalVideoFrame(pkt);
      if (!v || v.payload.byteLength === 0) continue;
      const mime = portalCodecToMime(v.codec);
      const isVideo = mime === "video/h264" || mime === "video/hevc";
      if (isVideo && !acceptVideo) continue;
      const streamFormat = isVideo
        ? v.lengthPrefixed
          ? v.codec === "hevc"
            ? "hvcc"
            : "avcc"
          : "annexb"
        : "image";
      out.push({
        type: "stream_event",
        id: v.streamId,
        event: {
          kind: "portal_frame",
          portalId: v.portalId,
          seq: v.seq,
          mime,
          codec: v.codec,
          keyframe: v.keyframe,
          streamFormat,
          captureUs: v.timestampUs,
          qpHint: v.qpHint,
          refinementPass: v.refinement ? 1 : 0,
          data: "",
          rawBytes: v.payload,
          byteLength: v.payload.byteLength,
          transport: "relay",
          width: v.width,
          height: v.height,
          logicalWidth: v.logicalWidth,
          logicalHeight: v.logicalHeight,
          at: Date.now(),
        },
      });
      continue;
    }

    const legacy = decodeBinaryPortalStreamFrame(pkt);
    if (!legacy || legacy.bytes.byteLength === 0) continue;
    out.push({
      type: "stream_event",
      id: legacy.id,
      event: {
        ...legacy.meta,
        kind: "portal_frame",
        data: "",
        rawBytes: legacy.bytes,
        byteLength: legacy.bytes.byteLength,
        transport: "relay",
      },
    });
  }
  return out;
}

export interface MobilePortalCoalescerStats {
  receivedFrames: number;
  deliveredFrames: number;
  coalescedDrops: number;
  pressureDrops: number;
  pendingBytes: number;
}

export interface MobilePortalCoalescerOptions {
  onFrame: (frame: ServerFrame) => void;
  /** Optional custom flush scheduler for deterministic testing (defaults to rAF when present, else microtask). */
  scheduleFlush?: (cb: () => void) => () => void;
  /** Enables zero-copy decoding of `PKV2` `video/h264` & `video/hevc` packets for HW/WebView pipelines. */
  acceptVideoFrames?: boolean;
  /** Soft byte ceiling triggering adaptive degradation before any 16 MiB backlog accumulates. */
  maxPendingBytes?: number;
  /** Hard byte ceiling dropping stale delta frames & requesting a fresh keyframe. */
  criticalBytes?: number;
  /** Callback notified whenever backpressure drops or exceeds the soft/hard ceiling. */
  onBackpressure?: (info: MobilePortalBackpressureEvent) => void;
}

function defaultScheduleFlush(cb: () => void): () => void {
  const raf = (globalThis as { requestAnimationFrame?: (fn: () => void) => number; cancelAnimationFrame?: (id: number) => void })
    .requestAnimationFrame;
  const caf = (globalThis as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame;
  if (typeof raf === "function") {
    let cancelled = false;
    const id = raf(() => {
      if (!cancelled) cb();
    });
    return () => {
      cancelled = true;
      if (typeof caf === "function") caf(id);
    };
  }
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) cb();
  });
  return () => {
    cancelled = true;
  };
}

function isVideoEvent(ev: Record<string, unknown>): boolean {
  const mime = ev.mime;
  return mime === "video/h264" || mime === "video/hevc";
}

/**
 * Single-tick latest-frame-wins coalescer for Relay binary portal streams with strict byte
 * backpressure governance (never accumulates 16 MiB slow-network queues) and keyframe-safe
 * video dropping (`video/h264` & `video/hevc`).
 */
export class MobileRelayPortalFrameCoalescer {
  private readonly onFrame: (frame: ServerFrame) => void;
  private readonly scheduleFlush: (cb: () => void) => () => void;
  private readonly maxPendingBytes: number;
  private readonly criticalBytes: number;
  private readonly onBackpressure?: (info: MobilePortalBackpressureEvent) => void;
  private acceptVideoFrames: boolean;
  private readonly pendingByStream = new Map<string, MobileDecodedPortalStreamFrame>();
  private readonly pendingVideoQueueByStream = new Map<string, MobileDecodedPortalStreamFrame[]>();
  private cancelScheduled: (() => void) | null = null;
  private generation = 0;
  private pendingBytes = 0;
  private receivedFrames = 0;
  private deliveredFrames = 0;
  private coalescedDrops = 0;
  private pressureDrops = 0;

  constructor(opts: MobilePortalCoalescerOptions) {
    this.onFrame = opts.onFrame;
    this.scheduleFlush = opts.scheduleFlush ?? defaultScheduleFlush;
    this.acceptVideoFrames = opts.acceptVideoFrames === true;
    this.maxPendingBytes = Math.max(64 * 1024, Math.floor(opts.maxPendingBytes ?? PORTAL_BACKPRESSURE_HIGH_WATER_BYTES));
    this.criticalBytes = Math.max(this.maxPendingBytes, Math.floor(opts.criticalBytes ?? PORTAL_BACKPRESSURE_CRITICAL_BYTES));
    this.onBackpressure = opts.onBackpressure;
  }

  setAcceptVideoFrames(enabled: boolean): void {
    this.acceptVideoFrames = enabled;
  }

  /** Accepts a raw binary WebSocket `ev.data` payload (`ArrayBuffer`, typed array, or `Blob`). */
  ingestBinary(raw: unknown, onWireBytes?: (bytes: Uint8Array) => void): void {
    const gen = this.generation;
    const processBytes = (bytes: Uint8Array) => {
      if (this.generation !== gen) return;
      onWireBytes?.(bytes);
      const frames = decodeMobileRelayBinaryPackets(bytes, { acceptVideoFrames: this.acceptVideoFrames });
      if (frames.length === 0) return;
      for (const frame of frames) {
        this.enqueue(frame);
      }
    };

    if (raw instanceof ArrayBuffer) {
      processBytes(new Uint8Array(raw));
    } else if (ArrayBuffer.isView(raw)) {
      processBytes(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    } else if (typeof Blob !== "undefined" && raw instanceof Blob) {
      void raw
        .arrayBuffer()
        .then((ab) => processBytes(new Uint8Array(ab)))
        .catch(() => {});
    }
  }

  private scheduleIfNeeded(): void {
    if (!this.cancelScheduled) {
      this.cancelScheduled = this.scheduleFlush(() => {
        this.cancelScheduled = null;
        this.flushNow();
      });
    }
  }

  private enqueue(frame: MobileDecodedPortalStreamFrame): void {
    this.receivedFrames += 1;
    const frameBytes = Math.max(0, frame.event.byteLength || frame.event.rawBytes.byteLength);

    if (isVideoEvent(frame.event)) {
      const queue = this.pendingVideoQueueByStream.get(frame.id) ?? [];
      const isKey = frame.event.keyframe === true;
      if (isKey && queue.length > 0) {
        // A fresh IDR keyframe supersedes all older queued delta slices cleanly with zero decode artifact.
        let droppedBytes = 0;
        for (const old of queue) droppedBytes += old.event.byteLength;
        this.coalescedDrops += queue.length;
        this.pendingBytes = Math.max(0, this.pendingBytes - droppedBytes);
        queue.length = 0;
      }
      if (this.pendingBytes + frameBytes > this.criticalBytes) {
        // Critical backpressure: drop stale video delta frames rather than building a 16 MiB queue.
        let dropped = 0;
        let droppedBytes = 0;
        if (queue.length > 0) {
          for (const old of queue) droppedBytes += old.event.byteLength;
          dropped += queue.length;
          queue.length = 0;
          this.pendingBytes = Math.max(0, this.pendingBytes - droppedBytes);
        }
        if (!isKey) {
          dropped += 1;
          this.pressureDrops += dropped;
          this.onBackpressure?.({
            streamId: frame.id,
            pendingBytes: this.pendingBytes,
            droppedCount: dropped,
            critical: true,
            requestKeyframe: true,
          });
          return;
        }
        this.pressureDrops += dropped;
      }
      queue.push(frame);
      this.pendingVideoQueueByStream.set(frame.id, queue);
      this.pendingBytes += frameBytes;
      if (this.pendingBytes >= this.maxPendingBytes) {
        this.onBackpressure?.({
          streamId: frame.id,
          pendingBytes: this.pendingBytes,
          droppedCount: 0,
          critical: this.pendingBytes >= this.criticalBytes,
          requestKeyframe: false,
        });
      }
      this.scheduleIfNeeded();
      return;
    }

    // Raster image frames: strictly O(1) latest-frame-wins per stream.
    const existing = this.pendingByStream.get(frame.id);
    if (existing) {
      const oldSeq = typeof existing.event.seq === "number" ? existing.event.seq : -1;
      const newSeq = typeof frame.event.seq === "number" ? frame.event.seq : -1;
      this.coalescedDrops += 1;
      if (oldSeq >= 0 && newSeq >= 0 && newSeq < oldSeq) {
        return;
      }
      this.pendingBytes = Math.max(0, this.pendingBytes - existing.event.byteLength);
    }
    this.pendingByStream.set(frame.id, frame);
    this.pendingBytes += frameBytes;
    if (this.pendingBytes >= this.maxPendingBytes) {
      this.pressureDrops += existing ? 1 : 0;
      this.onBackpressure?.({
        streamId: frame.id,
        pendingBytes: this.pendingBytes,
        droppedCount: existing ? 1 : 0,
        critical: this.pendingBytes >= this.criticalBytes,
        requestKeyframe: false,
      });
    }
    this.scheduleIfNeeded();
  }

  /** Immediately delivers all currently held latest frames (one raster or ordered video slice batch per stream). */
  flushNow(): void {
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = null;
    }
    if (this.pendingByStream.size === 0 && this.pendingVideoQueueByStream.size === 0) return;
    const rasterBatch = [...this.pendingByStream.values()];
    const videoBatches = [...this.pendingVideoQueueByStream.values()];
    this.pendingByStream.clear();
    this.pendingVideoQueueByStream.clear();
    this.pendingBytes = 0;
    for (const frame of rasterBatch) {
      this.deliveredFrames += 1;
      this.onFrame(frame as unknown as ServerFrame);
    }
    for (const vQueue of videoBatches) {
      for (const frame of vQueue) {
        this.deliveredFrames += 1;
        this.onFrame(frame as unknown as ServerFrame);
      }
    }
  }

  /** Drops any queued frame for an unsubscribed or rehomed stream id. */
  dropStream(streamId: string): void {
    const r = this.pendingByStream.get(streamId);
    if (r) {
      this.pendingBytes = Math.max(0, this.pendingBytes - r.event.byteLength);
      this.pendingByStream.delete(streamId);
    }
    const v = this.pendingVideoQueueByStream.get(streamId);
    if (v) {
      let bytes = 0;
      for (const item of v) bytes += item.event.byteLength;
      this.pendingBytes = Math.max(0, this.pendingBytes - bytes);
      this.pendingVideoQueueByStream.delete(streamId);
    }
  }

  /** Resets all pending frames and invalidates any in-flight async Blob conversions. */
  reset(): void {
    this.generation += 1;
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = null;
    }
    this.pendingByStream.clear();
    this.pendingVideoQueueByStream.clear();
    this.pendingBytes = 0;
  }

  stats(): MobilePortalCoalescerStats {
    return {
      receivedFrames: this.receivedFrames,
      deliveredFrames: this.deliveredFrames,
      coalescedDrops: this.coalescedDrops,
      pressureDrops: this.pressureDrops,
      pendingBytes: this.pendingBytes,
    };
  }
}
