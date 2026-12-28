/**
 * Low-water drop-oldest / GOP-safe backpressure queue for legacy JSON `portal_frame`
 * stream events and shared socket-drain / hysteresis wiring for Relay portal streams.
 *
 * Ensures EVERY `portal_frame` (binary `PKV2`/`PKF1`/`PKB2` OR JSON `stream_event`)
 * is bounded strictly at low water (`<= 192 KiB`, default `128 KiB`), preventing remote
 * desktop video bursts from filling the 16 MiB socket buffer and starving control-plane
 * frames (`portal.input`, `direct.offer`, `webrtc.offer`, `session.events`, `ping`).
 */
import type { WebSocket } from "ws";
import {
  RELAY_BINARY_BACKPRESSURE_HIGH_WATER_BYTES,
  RELAY_BINARY_CLOSE_FACTOR,
  RELAY_BINARY_DRAIN_RETRY_MS,
  RELAY_BINARY_MIN_HIGH_WATER_BYTES,
  RelayBinaryPortalQueue,
} from "./binaryPortalQueue.ts";

/** Hard upper ceiling (192 KiB) for any portal frame low-water backpressure threshold. */
export const RELAY_PORTAL_MAX_HIGH_WATER_BYTES = 192 * 1024;
/** Default low-water threshold (128 KiB, strictly <= 192 KiB) for JSON `portal_frame` shedding. */
export const RELAY_JSON_PORTAL_HIGH_WATER_BYTES = RELAY_BINARY_BACKPRESSURE_HIGH_WATER_BYTES;

export type RelayJsonPortalEnqueueOutcome =
  | "sent"
  | "queued_latest_keyframe"
  | "dropped_delta"
  | "dropped_awaiting_keyframe"
  | "close";

export interface RelayJsonPortalQueueTarget {
  isOpen(): boolean;
  bufferedAmount(): number;
  sendText(payload: string): void;
  terminate(): void;
  /** Optional fast wakeup when the underlying TCP socket emits `drain`. */
  onDrain?(cb: () => void): (() => void) | void;
}

export interface RelayJsonPortalQueueStats {
  enqueuedFrames: number;
  sentFrames: number;
  droppedFrames: number;
  hasHeldKeyframe: boolean;
  awaitingKeyframe: boolean;
  highWaterBytes: number;
}

/**
 * Classifies whether a JSON `portal_frame` event is an independent keyframe (JPEG/WebP/PNG
 * image or H.264/HEVC IDR with `keyframe === true`) vs an inter-frame delta P-frame.
 */
export function isJsonPortalFrameKeyframe(event: unknown): boolean {
  if (!event || typeof event !== "object") return true;
  const ev = event as { mime?: unknown; codec?: unknown; keyframe?: unknown };
  const mime = typeof ev.mime === "string" ? ev.mime.toLowerCase() : "";
  const codec = typeof ev.codec === "string" ? ev.codec.toLowerCase() : "";
  const isInterFrameVideo =
    mime === "video/h264" || mime === "video/hevc" || codec === "h264" || codec === "hevc";
  if (isInterFrameVideo) return ev.keyframe === true;
  return true;
}

/** Computes the clamped per-stream portal low-water ceiling (always `<= 192 KiB`). */
export function resolvePortalHighWaterBytes(connBufferLimitBytes: number): number {
  return Math.min(
    RELAY_PORTAL_MAX_HIGH_WATER_BYTES,
    RELAY_JSON_PORTAL_HIGH_WATER_BYTES,
    Math.max(RELAY_BINARY_MIN_HIGH_WATER_BYTES, Math.floor(connBufferLimitBytes / 2)),
  );
}

/**
 * Attaches a one-shot `drain` listener to the underlying Node `net.Socket` of a `ws`
 * connection when present, returning an idempotent unsubscribe handle.
 */
export function attachSocketDrainListener(ws: WebSocket, cb: () => void): (() => void) | undefined {
  const sock = (ws as unknown as {
    _socket?: {
      once?: (ev: string, fn: () => void) => void;
      removeListener?: (ev: string, fn: () => void) => void;
    };
  })._socket;
  if (!sock || typeof sock.once !== "function" || typeof sock.removeListener !== "function") {
    return undefined;
  }
  let active = true;
  const onDrain = () => {
    if (!active) return;
    active = false;
    cb();
  };
  sock.once("drain", onDrain);
  return () => {
    if (!active) return;
    active = false;
    sock.removeListener!("drain", onDrain);
  };
}

/**
 * Per-stream `O(1)` drop-oldest / GOP-safe backpressure queue for legacy JSON `portal_frame`
 * stream events.
 *
 * - On an idle socket (`buffered === 0`), passes frames straight through with zero re-serialization
 *   and zero compression so healthy loopback / LAN bursts never drop even for ~200 KiB frames.
 * - As soon as `buffered > highWaterBytes` or (`buffered > 0 && buffered + frameBytes > highWaterBytes`),
 *   sheds stale frames immediately, retains at most 1 latest intact keyframe/image, protects
 *   H.264/HEVC GOP decode continuity (`awaitingKeyframe`), and flushes as soon as the socket drains.
 */
export class RelayJsonPortalQueue {
  private readonly target: RelayJsonPortalQueueTarget;
  private readonly highWaterBytes: number;
  private readonly closeLimitBytes: number;
  private readonly onDrop?: (droppedDelta: number, buffered: number) => void;

  private heldLatestKeyframe: { wire: string; bytes: number } | null = null;
  private awaitingKeyframe = false;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private detachDrain: (() => void) | null = null;
  private disposed = false;

  private enqueuedFrames = 0;
  private sentFrames = 0;
  private droppedFrames = 0;

  constructor(
    target: RelayJsonPortalQueueTarget,
    connBufferLimitBytes: number,
    onDrop?: (droppedDelta: number, buffered: number) => void,
  ) {
    this.target = target;
    this.highWaterBytes = resolvePortalHighWaterBytes(connBufferLimitBytes);
    this.closeLimitBytes = connBufferLimitBytes * RELAY_BINARY_CLOSE_FACTOR;
    this.onDrop = onDrop;
  }

  highWater(): number {
    return this.highWaterBytes;
  }

  enqueue(
    wireOrBuild: string | (() => string),
    isKeyframe: boolean,
    estimatedBytes?: number,
  ): RelayJsonPortalEnqueueOutcome {
    if (this.disposed || !this.target.isOpen()) return "dropped_delta";
    this.enqueuedFrames += 1;
    const buffered = this.target.bufferedAmount();

    // Fast path for non-keyframes under congestion: avoid even materializing rewritten JSON string.
    if (!isKeyframe && buffered > this.highWaterBytes) {
      if (estimatedBytes !== undefined && buffered + estimatedBytes > this.closeLimitBytes) {
        this.dispose();
        this.target.terminate();
        return "close";
      }
      this.awaitingKeyframe = true;
      this.recordDrop(1, buffered);
      return "dropped_delta";
    }

    const wire = typeof wireOrBuild === "string" ? wireOrBuild : wireOrBuild();
    const frameBytes =
      estimatedBytes !== undefined
        ? estimatedBytes
        : buffered + wire.length * 3 > this.highWaterBytes
          ? Buffer.byteLength(wire)
          : wire.length;

    if (buffered + frameBytes > this.closeLimitBytes) {
      this.dispose();
      this.target.terminate();
      return "close";
    }

    // Healthy idle socket (`buffered === 0`) is never treated as congested so a single large
    // (~200 KiB) keyframe or loopback burst passes straight through without false drops.
    const congested =
      buffered > this.highWaterBytes ||
      (buffered > 0 && buffered + frameBytes > this.highWaterBytes);

    if (congested) {
      if (isKeyframe) {
        const droppedNow = this.heldLatestKeyframe !== null ? 1 : 0;
        this.heldLatestKeyframe = { wire, bytes: frameBytes };
        this.awaitingKeyframe = false;
        if (droppedNow > 0) this.recordDrop(droppedNow, buffered);
        this.scheduleDrainRetry();
        return "queued_latest_keyframe";
      }
      this.awaitingKeyframe = true;
      this.recordDrop(1, buffered);
      return "dropped_delta";
    }

    // Socket is below low water: handle any held keyframe from an earlier congestion burst.
    if (this.heldLatestKeyframe !== null) {
      if (isKeyframe) {
        // Newer keyframe supersedes the older held keyframe.
        this.heldLatestKeyframe = null;
        this.recordDrop(1, buffered);
      } else {
        const held = this.heldLatestKeyframe;
        this.heldLatestKeyframe = null;
        this.target.sendText(held.wire);
        this.sentFrames += 1;
        if (this.awaitingKeyframe) {
          this.recordDrop(1, buffered);
          return "dropped_awaiting_keyframe";
        }
        const afterHeld = this.target.bufferedAmount();
        if (
          afterHeld > this.highWaterBytes ||
          (afterHeld > 0 && afterHeld + frameBytes > this.highWaterBytes)
        ) {
          this.awaitingKeyframe = true;
          this.recordDrop(1, afterHeld);
          return "dropped_delta";
        }
      }
    }

    if (this.awaitingKeyframe && !isKeyframe) {
      this.recordDrop(1, buffered);
      return "dropped_awaiting_keyframe";
    }

    if (isKeyframe) this.awaitingKeyframe = false;
    this.target.sendText(wire);
    this.sentFrames += 1;
    return "sent";
  }

  /** Flushes a held latest keyframe once the viewer socket drains below low water. */
  flushNow(): void {
    this.cancelDrainWait();
    if (this.disposed || !this.target.isOpen() || this.heldLatestKeyframe === null) return;
    const buffered = this.target.bufferedAmount();
    const held = this.heldLatestKeyframe;
    if (buffered + held.bytes > this.closeLimitBytes) {
      this.dispose();
      this.target.terminate();
      return;
    }
    if (
      buffered > this.highWaterBytes ||
      (buffered > 0 && buffered + held.bytes > this.highWaterBytes)
    ) {
      this.scheduleDrainRetry();
      return;
    }
    this.heldLatestKeyframe = null;
    this.target.sendText(held.wire);
    this.sentFrames += 1;
  }

  stats(): RelayJsonPortalQueueStats {
    return {
      enqueuedFrames: this.enqueuedFrames,
      sentFrames: this.sentFrames,
      droppedFrames: this.droppedFrames,
      hasHeldKeyframe: this.heldLatestKeyframe !== null,
      awaitingKeyframe: this.awaitingKeyframe,
      highWaterBytes: this.highWaterBytes,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.cancelDrainWait();
    this.heldLatestKeyframe = null;
  }

  private recordDrop(count: number, buffered: number): void {
    this.droppedFrames += count;
    this.onDrop?.(count, buffered);
  }

  private scheduleDrainRetry(): void {
    if (this.disposed) return;
    if (this.detachDrain === null && this.target.onDrain) {
      const detach = this.target.onDrain(() => {
        this.detachDrain = null;
        this.flushNow();
      });
      if (typeof detach === "function") this.detachDrain = detach;
    }
    if (this.drainTimer !== null) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.flushNow();
    }, RELAY_BINARY_DRAIN_RETRY_MS);
    this.drainTimer.unref?.();
  }

  private cancelDrainWait(): void {
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    if (this.detachDrain !== null) {
      const fn = this.detachDrain;
      this.detachDrain = null;
      fn();
    }
  }
}

export interface RelayPortalConnLike {
  ws: WebSocket;
  device: { id: string; name: string };
  portalDropped?: number;
}

export interface RelayPortalStreamQueues {
  binaryQueue?: RelayBinaryPortalQueue;
  jsonPortalQueue?: RelayJsonPortalQueue;
}

/** Disposes both binary and JSON portal backpressure queues attached to a stream. */
export function disposeStreamPortalQueues(stream: RelayPortalStreamQueues): void {
  stream.binaryQueue?.dispose();
  stream.jsonPortalQueue?.dispose();
}

function logPortalCaughtUpIfDrained(
  conn: RelayPortalConnLike,
  highWaterBytes: number,
  log: (msg: string) => void,
): void {
  if (!conn.portalDropped) return;
  // Hysteresis: wait until socket drains below 50% of low-water mark to avoid edge sawtooth log spam.
  if (conn.ws.bufferedAmount <= Math.floor(highWaterBytes / 2)) {
    log(
      `${conn.device.name} (${conn.device.id}) caught up; ${conn.portalDropped} portal frames were shed while it was behind`,
    );
    conn.portalDropped = 0;
  }
}

function recordPortalDropWithLog(
  conn: RelayPortalConnLike,
  droppedDelta: number,
  buffered: number,
  mode: "binary" | "json",
  log: (msg: string) => void,
): void {
  const wasZero = !conn.portalDropped;
  conn.portalDropped = (conn.portalDropped ?? 0) + droppedDelta;
  if (wasZero) {
    log(
      `${conn.device.name} (${conn.device.id}) is ${Math.round(buffered / 1024)} KB behind; applying latest-frame/GOP backpressure on ${mode} portal stream`,
    );
  }
}

/** Lazily creates the per-stream binary portal backpressure queue wired with drain wakeup and hysteresis logging. */
export function ensureStreamBinaryPortalQueue(
  stream: RelayPortalStreamQueues,
  callerConn: RelayPortalConnLike,
  connBufferLimitBytes: number,
  log: (msg: string) => void,
): RelayBinaryPortalQueue {
  if (stream.binaryQueue) return stream.binaryQueue;
  const highWaterBytes = resolvePortalHighWaterBytes(connBufferLimitBytes);
  const q = new RelayBinaryPortalQueue(
    {
      isOpen: () => callerConn.ws.readyState === 1,
      bufferedAmount: () => callerConn.ws.bufferedAmount,
      onDrain: (cb) => attachSocketDrainListener(callerConn.ws, cb),
      sendBinary: (payload) => {
        if (callerConn.ws.readyState !== 1) return;
        logPortalCaughtUpIfDrained(callerConn, highWaterBytes, log);
        callerConn.ws.send(payload, { binary: true, compress: false });
      },
      terminate: () => {
        log(
          `${callerConn.device.name} (${callerConn.device.id}) is too far behind on binary portal stream; closing its socket to free relay memory`,
        );
        callerConn.ws.terminate();
      },
    },
    connBufferLimitBytes,
    (droppedDelta, buffered) => recordPortalDropWithLog(callerConn, droppedDelta, buffered, "binary", log),
  );
  stream.binaryQueue = q;
  return q;
}

/** Lazily creates the per-stream JSON `portal_frame` backpressure queue wired with drain wakeup and hysteresis logging. */
export function ensureStreamJsonPortalQueue(
  stream: RelayPortalStreamQueues,
  callerConn: RelayPortalConnLike,
  connBufferLimitBytes: number,
  log: (msg: string) => void,
): RelayJsonPortalQueue {
  if (stream.jsonPortalQueue) return stream.jsonPortalQueue;
  const highWaterBytes = resolvePortalHighWaterBytes(connBufferLimitBytes);
  const q = new RelayJsonPortalQueue(
    {
      isOpen: () => callerConn.ws.readyState === 1,
      bufferedAmount: () => callerConn.ws.bufferedAmount,
      onDrain: (cb) => attachSocketDrainListener(callerConn.ws, cb),
      sendText: (payload) => {
        if (callerConn.ws.readyState !== 1) return;
        logPortalCaughtUpIfDrained(callerConn, highWaterBytes, log);
        callerConn.ws.send(payload, { compress: false });
      },
      terminate: () => {
        log(
          `${callerConn.device.name} (${callerConn.device.id}) is too far behind on json portal stream; closing its socket to free relay memory`,
        );
        callerConn.ws.terminate();
      },
    },
    connBufferLimitBytes,
    (droppedDelta, buffered) => recordPortalDropWithLog(callerConn, droppedDelta, buffered, "json", log),
  );
  stream.jsonPortalQueue = q;
  return q;
}
