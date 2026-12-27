// A quantum permits at most a small burst before the Node loop can process another ping.
const PACKETS_PER_TURN = 8;
const yieldToIO = () => new Promise<void>((resolve) => setImmediate(resolve));

interface BulkLaneItem {
  packets: Iterable<string>;
  size: number;
  send: (s: string) => void;
  ready: () => Promise<boolean>;
  streamId?: string;
  aborted?: boolean;
}

/** Ordered single consumer. Only bulk responses use the lane; a heartbeat never enters its queue. */
export class BulkLane {
  bytes = 0;
  private running = false;
  private queue: BulkLaneItem[] = [];
  private streamCounts = new Map<string, number>();
  private closed = false;
  private cap: number;
  private failure: () => void;
  constructor(cap: number, failure: () => void) {
    this.cap = cap;
    this.failure = failure;
  }
  private decStream(streamId?: string) {
    if (!streamId) return;
    const next = (this.streamCounts.get(streamId) ?? 0) - 1;
    if (next <= 0) this.streamCounts.delete(streamId);
    else this.streamCounts.set(streamId, next);
  }
  close() {
    this.closed = true;
    this.bytes = 0;
    for (const item of this.queue) item.aborted = true;
    this.queue = [];
    this.streamCounts.clear();
  }
  hasStream(streamId: string): boolean {
    return (this.streamCounts.get(streamId) ?? 0) > 0;
  }
  dropStream(streamId: string): number {
    if (!streamId || this.closed || !this.queue.length) return 0;
    let dropped = 0;
    const startIdx = this.running ? 1 : 0;
    if (this.running) {
      const head = this.queue[0];
      if (head && head.streamId === streamId && !head.aborted) {
        head.aborted = true;
        this.bytes -= head.size;
        this.decStream(streamId);
        dropped += 1;
      }
    }
    if (startIdx < this.queue.length) {
      let write = startIdx;
      for (let i = startIdx; i < this.queue.length; i++) {
        const item = this.queue[i]!;
        if (item.streamId === streamId) {
          this.bytes -= item.size;
          this.decStream(streamId);
          dropped += 1;
        } else {
          this.queue[write++] = item;
        }
      }
      this.queue.length = write;
    }
    return dropped;
  }
  push(
    packets: Iterable<string>,
    size: number,
    send: (s: string) => void,
    ready: () => Promise<boolean>,
    streamId?: string,
  ) {
    if (this.closed) return;
    if (size > this.cap - this.bytes) {
      this.close();
      this.failure();
      return;
    }
    this.bytes += size;
    if (streamId) this.streamCounts.set(streamId, (this.streamCounts.get(streamId) ?? 0) + 1);
    this.queue.push({ packets, size, send, ready, streamId });
    if (!this.running) void this.drain();
  }
  private async drain() {
    this.running = true;
    try {
      let burst = 0;
      while (!this.closed && this.queue.length) {
        const head = this.queue[0]!;
        if (!head.aborted) {
          for (const packet of head.packets) {
            if (this.closed || head.aborted) break;
            if (!(await head.ready())) {
              if (this.closed || head.aborted) break;
              throw new Error("bulk channel stalled");
            }
            if (this.closed || head.aborted) break;
            head.send(packet);
            if (++burst >= PACKETS_PER_TURN) {
              burst = 0;
              await yieldToIO();
            }
          }
        }
        if (this.closed) return;
        this.queue.shift();
        if (!head.aborted) {
          this.bytes -= head.size;
          this.decStream(head.streamId);
        }
      }
    } catch {
      if (!this.closed) {
        this.close();
        this.failure();
      }
    } finally {
      this.running = false;
    }
  }
}

export interface StreamChannelLike {
  id?: number;
  readyState?: string;
  bufferedAmount?: number;
}

interface SctpTransportLike {
  dataChannelQueue?: Array<[unknown, ...unknown[]]>;
  sctp?: {
    outboundQueue?: Array<{ streamId?: number }>;
    sentQueue?: Array<{ streamId?: number; acked?: boolean; abandoned?: boolean }>;
  };
}

/** Extracts the stream identifier from a WebRTC control frame (`id` on protocol frames, with `stream` fallback). */
export function extractWebRtcStreamId(frame: Record<string, unknown>): string | undefined {
  if (typeof frame.id === "string" && frame.id.length > 0) return frame.id;
  if (typeof frame.stream === "string" && frame.stream.length > 0) return frame.stream;
  return undefined;
}

/** Returns true when `dc` still has queued or unacked SCTP data in flight that a fast channel could overtake. */
export function isDataChannelStreamInFlight(dc: StreamChannelLike, sctpTransport?: SctpTransportLike): boolean {
  if ((dc.bufferedAmount ?? 0) > 0) return true;
  if (!sctpTransport) return false;
  if (sctpTransport.dataChannelQueue?.some((entry) => entry[0] === dc)) return true;
  if (typeof dc.id === "number") {
    const sctp = sctpTransport.sctp;
    if (sctp?.outboundQueue?.some((c) => c.streamId === dc.id)) return true;
    if (sctp?.sentQueue?.some((c) => c.streamId === dc.id && !c.acked && !c.abandoned)) return true;
  }
  return false;
}

const MAX_TRACKED_BULK_STREAMS = 512;

/** Records the bulk DataChannel last used by `streamId` (bounded LRU-style map). */
export function trackBulkStreamDc<T extends StreamChannelLike>(map: Map<string, T>, streamId: string, dc: T): void {
  map.delete(streamId);
  map.set(streamId, dc);
  while (map.size > MAX_TRACKED_BULK_STREAMS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Preserves strict per-stream FIFO ordering across WebRTC channels:
 * keep a `stream_event` on `bulkLane` whenever an earlier frame for the same
 * stream is still queued/draining in `bulkLane` or still in flight on a
 * different SCTP DataChannel than `targetFastDc`.
 */
export function shouldPinStreamToBulk<T extends StreamChannelLike>(
  streamId: string | undefined,
  bulkLane: BulkLane,
  bulkStreamDcs: Map<string, T>,
  targetFastDc: T | null,
  sctpTransport?: SctpTransportLike,
): boolean {
  if (!streamId) return false;
  if (bulkLane.hasStream(streamId)) return true;
  const prevDc = bulkStreamDcs.get(streamId);
  if (!prevDc) return false;
  if (prevDc.readyState !== "open") {
    bulkStreamDcs.delete(streamId);
    return false;
  }
  if (prevDc !== targetFastDc && isDataChannelStreamInFlight(prevDc, sctpTransport)) {
    return true;
  }
  bulkStreamDcs.delete(streamId);
  return false;
}
