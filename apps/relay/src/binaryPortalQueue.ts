/**
 * Per-stream binary portal frame queue with micro-batching (`<= 3` frames / `<= 48 KiB`)
 * and drop-oldest latest-frame / GOP-safe backpressure for Relay WebSocket forwarding.
 *
 * Keeps memory strictly `O(1)` per viewer under arbitrary slow-consumer stalls while
 * preserving H.264/HEVC GOP integrity (never forwarding orphan P-frames after a drop).
 */
import {
  encodeBinaryPortalBatch,
  RELAY_BINARY_BATCH_MAX_BYTES,
  RELAY_BINARY_BATCH_MAX_FRAMES,
} from "@herdr-pocket/protocol";

/** Default per-viewer socket backpressure high-water mark (128 KiB) before drop-oldest activates. */
export const RELAY_BINARY_BACKPRESSURE_HIGH_WATER_BYTES = 128 * 1024;
/** Minimum backpressure threshold even when a caller configures a tiny test `connBufferBytes`. */
export const RELAY_BINARY_MIN_HIGH_WATER_BYTES = 4 * 1024;
/** Multiplier matching Relay's hard socket termination ceiling when a viewer completely stops reading. */
export const RELAY_BINARY_CLOSE_FACTOR = 4;
/** Bounded drain retry interval (ms) to flush a held latest keyframe once socket buffer drains. */
export const RELAY_BINARY_DRAIN_RETRY_MS = 16;

export type RelayBinaryEnqueueOutcome =
  | "flushed"
  | "batched"
  | "queued_latest_keyframe"
  | "dropped_delta"
  | "dropped_awaiting_keyframe"
  | "close";

export interface RelayBinaryQueueTarget {
  isOpen(): boolean;
  bufferedAmount(): number;
  sendBinary(payload: Uint8Array): void;
  terminate(): void;
  /** Optional fast wakeup when the underlying TCP socket emits `drain`. */
  onDrain?(cb: () => void): (() => void) | void;
}

export interface RelayBinaryQueueStats {
  enqueuedFrames: number;
  sentFrames: number;
  sentBatches: number;
  droppedFrames: number;
  pendingFrames: number;
  hasHeldKeyframe: boolean;
  awaitingKeyframe: boolean;
}

export class RelayBinaryPortalQueue {
  private readonly target: RelayBinaryQueueTarget;
  private readonly highWaterBytes: number;
  private readonly closeLimitBytes: number;
  private readonly onDrop?: (droppedDelta: number, buffered: number) => void;

  private pendingFrames: Uint8Array[] = [];
  private pendingBytes = 0;
  private heldLatestKeyframe: Uint8Array | null = null;
  private awaitingKeyframe = false;
  private immediateHandle: ReturnType<typeof setImmediate> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private detachDrain: (() => void) | null = null;
  private disposed = false;

  private enqueuedFrames = 0;
  private sentFrames = 0;
  private sentBatches = 0;
  private droppedFrames = 0;

  constructor(
    target: RelayBinaryQueueTarget,
    connBufferLimitBytes: number,
    onDrop?: (droppedDelta: number, buffered: number) => void,
  ) {
    this.target = target;
    this.highWaterBytes = Math.min(
      RELAY_BINARY_BACKPRESSURE_HIGH_WATER_BYTES,
      Math.max(RELAY_BINARY_MIN_HIGH_WATER_BYTES, Math.floor(connBufferLimitBytes / 2)),
    );
    this.closeLimitBytes = connBufferLimitBytes * RELAY_BINARY_CLOSE_FACTOR;
    this.onDrop = onDrop;
  }

  highWater(): number {
    return this.highWaterBytes;
  }

  enqueue(frame: Uint8Array, isKeyframe: boolean): RelayBinaryEnqueueOutcome {
    if (this.disposed || !this.target.isOpen()) return "dropped_delta";
    this.enqueuedFrames += 1;
    const buffered = this.target.bufferedAmount();

    if (buffered + frame.byteLength > this.closeLimitBytes) {
      this.dispose();
      this.target.terminate();
      return "close";
    }

    // Slow-consumer backpressure: NEVER accumulate a multi-second FIFO queue.
    // An idle socket (`buffered === 0`) is always allowed to push a fresh keyframe/frame
    // even if a single IDR exceeds `highWaterBytes`, whereas any non-zero queued backlog
    // immediately engages drop-oldest / GOP-safe backpressure once it would breach low water.
    const congested =
      buffered > this.highWaterBytes ||
      (buffered > 0 && buffered + this.pendingBytes + frame.byteLength > this.highWaterBytes);
    if (congested) {
      let droppedNow = 0;
      if (this.pendingFrames.length > 0) {
        droppedNow += this.pendingFrames.length;
        this.pendingFrames.length = 0;
        this.pendingBytes = 0;
      }
      if (isKeyframe) {
        if (this.heldLatestKeyframe !== null) droppedNow += 1;
        // Drop-oldest latest-keyframe replacement keeps at most 1 fresh IDR resident.
        this.heldLatestKeyframe = frame;
        this.awaitingKeyframe = false;
        if (droppedNow > 0) this.recordDrop(droppedNow, buffered);
        this.scheduleDrainRetry();
        return "queued_latest_keyframe";
      }
      // Dropping a delta P-frame requires waiting for the next IDR to keep GOP decode clean.
      droppedNow += 1;
      this.awaitingKeyframe = true;
      this.recordDrop(droppedNow, buffered);
      return "dropped_delta";
    }

    // Socket is clear: first handle any held keyframe from an earlier congestion burst.
    if (this.heldLatestKeyframe !== null) {
      if (isKeyframe) {
        // Newer IDR supersedes the older held IDR.
        this.heldLatestKeyframe = null;
        this.recordDrop(1, buffered);
      } else {
        const held = this.heldLatestKeyframe;
        this.heldLatestKeyframe = null;
        this.target.sendBinary(held);
        this.sentFrames += 1;
        this.sentBatches += 1;
        if (!this.awaitingKeyframe) {
          const afterHeld = this.target.bufferedAmount();
          if (
            afterHeld > this.highWaterBytes ||
            (afterHeld > 0 && afterHeld + this.pendingBytes + frame.byteLength > this.highWaterBytes)
          ) {
            this.awaitingKeyframe = true;
            this.recordDrop(1, afterHeld);
            return "dropped_delta";
          }
        }
      }
    }

    if (this.awaitingKeyframe && !isKeyframe) {
      this.recordDrop(1, buffered);
      return "dropped_awaiting_keyframe";
    }

    if (isKeyframe) {
      this.awaitingKeyframe = false;
      if (
        this.pendingFrames.length > 0 &&
        (this.pendingFrames.length >= RELAY_BINARY_BATCH_MAX_FRAMES ||
          this.pendingBytes + frame.byteLength > RELAY_BINARY_BATCH_MAX_BYTES)
      ) {
        this.flushNow();
      }
      this.pendingFrames.push(frame);
      this.pendingBytes += frame.byteLength;
      // Flush keyframes immediately for minimal TTFF / recovery latency.
      this.flushNow();
      return "flushed";
    }

    // Delta P-frame on a healthy viewer: micro-batch <= 3 frames / <= 48 KiB.
    if (
      this.pendingFrames.length > 0 &&
      (this.pendingFrames.length >= RELAY_BINARY_BATCH_MAX_FRAMES ||
        this.pendingBytes + frame.byteLength > RELAY_BINARY_BATCH_MAX_BYTES)
    ) {
      this.flushNow();
    }

    this.pendingFrames.push(frame);
    this.pendingBytes += frame.byteLength;

    if (
      this.pendingFrames.length >= RELAY_BINARY_BATCH_MAX_FRAMES ||
      this.pendingBytes >= RELAY_BINARY_BATCH_MAX_BYTES
    ) {
      this.flushNow();
      return "flushed";
    }

    this.scheduleImmediateFlush();
    return "batched";
  }

  /** Flushes any queued frames immediately when the viewer socket is open and below high-water. */
  flushNow(): void {
    this.cancelTimers();
    if (this.disposed || !this.target.isOpen()) return;
    const buffered = this.target.bufferedAmount();
    if (buffered > this.highWaterBytes) {
      if (this.pendingFrames.length > 0) {
        const stale = this.pendingFrames.length;
        this.pendingFrames.length = 0;
        this.pendingBytes = 0;
        this.awaitingKeyframe = true;
        this.recordDrop(stale, buffered);
      }
      if (this.heldLatestKeyframe !== null) this.scheduleDrainRetry();
      return;
    }

    if (this.heldLatestKeyframe !== null) {
      if (buffered > 0 && buffered + this.heldLatestKeyframe.byteLength > this.highWaterBytes) {
        this.scheduleDrainRetry();
        return;
      }
      const held = this.heldLatestKeyframe;
      this.heldLatestKeyframe = null;
      this.target.sendBinary(held);
      this.sentFrames += 1;
      this.sentBatches += 1;
    }

    const count = this.pendingFrames.length;
    if (count === 0) return;

    // Re-check socket backlog AFTER flushing any held keyframe before pushing pending delta frames.
    const afterBuffered = this.target.bufferedAmount();
    if (
      afterBuffered > this.highWaterBytes ||
      (afterBuffered > 0 && afterBuffered + this.pendingBytes > this.highWaterBytes)
    ) {
      this.pendingFrames.length = 0;
      this.pendingBytes = 0;
      this.awaitingKeyframe = true;
      this.recordDrop(count, afterBuffered);
      return;
    }

    if (count === 1) {
      // Zero-copy single-frame pass-through.
      const single = this.pendingFrames[0]!;
      this.pendingFrames.length = 0;
      this.pendingBytes = 0;
      this.target.sendBinary(single);
      this.sentFrames += 1;
      this.sentBatches += 1;
      return;
    }

    const batch = encodeBinaryPortalBatch(this.pendingFrames);
    this.pendingFrames.length = 0;
    this.pendingBytes = 0;
    this.target.sendBinary(batch);
    this.sentFrames += count;
    this.sentBatches += 1;
  }

  stats(): RelayBinaryQueueStats {
    return {
      enqueuedFrames: this.enqueuedFrames,
      sentFrames: this.sentFrames,
      sentBatches: this.sentBatches,
      droppedFrames: this.droppedFrames,
      pendingFrames: this.pendingFrames.length,
      hasHeldKeyframe: this.heldLatestKeyframe !== null,
      awaitingKeyframe: this.awaitingKeyframe,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimers();
    this.pendingFrames.length = 0;
    this.pendingBytes = 0;
    this.heldLatestKeyframe = null;
  }

  private recordDrop(count: number, buffered: number): void {
    this.droppedFrames += count;
    this.onDrop?.(count, buffered);
  }

  private scheduleImmediateFlush(): void {
    if (this.immediateHandle !== null || this.disposed) return;
    this.immediateHandle = setImmediate(() => {
      this.immediateHandle = null;
      this.flushNow();
    });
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

  private cancelTimers(): void {
    if (this.immediateHandle !== null) {
      clearImmediate(this.immediateHandle);
      this.immediateHandle = null;
    }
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
