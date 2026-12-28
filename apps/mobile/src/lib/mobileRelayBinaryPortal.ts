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
  decodeBinaryPortalBatch,
  decodeBinaryPortalStreamFrame,
  decodePortalVideoFrame,
  isPortalBatchPacket,
  isPortalVideoPacket,
  portalCodecToMime,
  type ServerFrame,
} from "@herdr-pocket/protocol";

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
 * Augments a `"portal"` stream subscription's params with transport metadata and
 * `relayBinary: true` when routed through a binary-capable Relay.
 */
export function augmentMobilePortalStreamParams(
  rawParams: unknown,
  via: { kind: string } | undefined,
  relaySupportsBinary: boolean,
): unknown {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    return rawParams;
  }
  const base = rawParams as Record<string, unknown>;
  if (via) {
    return {
      ...base,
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
      transport: "relay",
    };
  }
  return {
    ...base,
    transport: "relay",
  };
}

/**
 * Decodes a single Relay binary WebSocket message (`PKB2` micro-batch, `PKF1`, or raster `PKV2`)
 * into normalized `stream_event` frames carrying zero-copy `rawBytes`.
 */
export function decodeMobileRelayBinaryPackets(bytes: Uint8Array): MobileDecodedPortalStreamFrame[] {
  if (bytes.byteLength < 8) return [];
  const packets = isPortalBatchPacket(bytes) ? decodeBinaryPortalBatch(bytes) : [bytes];
  if (!packets || packets.length === 0) return [];

  const out: MobileDecodedPortalStreamFrame[] = [];
  for (const pkt of packets) {
    if (isPortalVideoPacket(pkt)) {
      const v = decodePortalVideoFrame(pkt);
      if (!v || v.payload.byteLength === 0) continue;
      const mime = portalCodecToMime(v.codec);
      // React Native <Image> renders raster image frames only; ignore raw H.264/HEVC NAL payloads.
      if (mime === "video/h264" || mime === "video/hevc") continue;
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
          streamFormat: "image",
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
}

export interface MobilePortalCoalescerOptions {
  onFrame: (frame: ServerFrame) => void;
  /** Optional custom flush scheduler for deterministic testing (defaults to rAF when present, else microtask). */
  scheduleFlush?: (cb: () => void) => () => void;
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

/**
 * Single-tick latest-frame-wins coalescer for Relay binary portal streams.
 * At most ONE newest frame per stream id is delivered per flush tick, guaranteeing O(1)
 * pending memory and zero redundant Base64/render work during network catch-up bursts.
 */
export class MobileRelayPortalFrameCoalescer {
  private readonly onFrame: (frame: ServerFrame) => void;
  private readonly scheduleFlush: (cb: () => void) => () => void;
  private readonly pendingByStream = new Map<string, MobileDecodedPortalStreamFrame>();
  private cancelScheduled: (() => void) | null = null;
  private generation = 0;
  private receivedFrames = 0;
  private deliveredFrames = 0;
  private coalescedDrops = 0;

  constructor(opts: MobilePortalCoalescerOptions) {
    this.onFrame = opts.onFrame;
    this.scheduleFlush = opts.scheduleFlush ?? defaultScheduleFlush;
  }

  /** Accepts a raw binary WebSocket `ev.data` payload (`ArrayBuffer`, typed array, or `Blob`). */
  ingestBinary(raw: unknown, onWireBytes?: (bytes: Uint8Array) => void): void {
    const gen = this.generation;
    const processBytes = (bytes: Uint8Array) => {
      if (this.generation !== gen) return;
      onWireBytes?.(bytes);
      const frames = decodeMobileRelayBinaryPackets(bytes);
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

  private enqueue(frame: MobileDecodedPortalStreamFrame): void {
    this.receivedFrames += 1;
    const existing = this.pendingByStream.get(frame.id);
    if (existing) {
      const oldSeq = typeof existing.event.seq === "number" ? existing.event.seq : -1;
      const newSeq = typeof frame.event.seq === "number" ? frame.event.seq : -1;
      this.coalescedDrops += 1;
      if (oldSeq >= 0 && newSeq >= 0 && newSeq < oldSeq) {
        return;
      }
    }
    this.pendingByStream.set(frame.id, frame);
    if (!this.cancelScheduled) {
      this.cancelScheduled = this.scheduleFlush(() => {
        this.cancelScheduled = null;
        this.flushNow();
      });
    }
  }

  /** Immediately delivers all currently held latest frames (one per stream). */
  flushNow(): void {
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = null;
    }
    if (this.pendingByStream.size === 0) return;
    const batch = [...this.pendingByStream.values()];
    this.pendingByStream.clear();
    for (const frame of batch) {
      this.deliveredFrames += 1;
      this.onFrame(frame as unknown as ServerFrame);
    }
  }

  /** Drops any queued frame for an unsubscribed or rehomed stream id. */
  dropStream(streamId: string): void {
    this.pendingByStream.delete(streamId);
  }

  /** Resets all pending frames and invalidates any in-flight async Blob conversions. */
  reset(): void {
    this.generation += 1;
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = null;
    }
    this.pendingByStream.clear();
  }

  stats(): MobilePortalCoalescerStats {
    return {
      receivedFrames: this.receivedFrames,
      deliveredFrames: this.deliveredFrames,
      coalescedDrops: this.coalescedDrops,
    };
  }
}
