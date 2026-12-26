// A quantum permits at most a small burst before the Node loop can process another ping.
const PACKETS_PER_TURN = 8;
const yieldToIO = () => new Promise<void>((resolve) => setImmediate(resolve));

interface BulkLaneItem {
  packets: Iterable<string>;
  size: number;
  send: (s: string) => void;
  ready: () => Promise<boolean>;
  streamKey?: string;
  started: boolean;
  cancelled: boolean;
}

/** Ordered single consumer. Bulk responses and ordered streams use the lane; heartbeats never enter its queue. */
export class BulkLane {
  bytes = 0;
  private running = false;
  private queue: BulkLaneItem[] = [];
  private closed = false;
  private cap: number;
  private failure: () => void;
  constructor(cap: number, failure: () => void) {
    this.cap = cap;
    this.failure = failure;
  }
  close() {
    this.closed = true;
    this.bytes = 0;
    this.queue = [];
  }
  push(
    packets: Iterable<string>,
    size: number,
    send: (s: string) => void,
    ready: () => Promise<boolean>,
    streamKey?: string,
  ) {
    if (this.closed) return;
    if (size > this.cap - this.bytes) {
      this.close();
      this.failure();
      return;
    }
    this.bytes += size;
    this.queue.push({ packets, size, send, ready, streamKey, started: false, cancelled: false });
    if (!this.running) void this.drain();
  }
  /**
   * Cancels all unstarted queued frames belonging to `streamKey`, releasing their byte budget immediately.
   * Already-started multi-chunk frames finish cleanly so receivers never observe orphan `__chunk` fragments.
   */
  cancelStream(streamKey: string): number {
    if (this.closed || !streamKey || !this.queue.length) return 0;
    let removed = 0;
    const kept: BulkLaneItem[] = [];
    for (const item of this.queue) {
      if (!item.started && item.streamKey === streamKey) {
        item.cancelled = true;
        this.bytes = Math.max(0, this.bytes - item.size);
        removed += 1;
      } else {
        kept.push(item);
      }
    }
    if (removed > 0) this.queue = kept;
    return removed;
  }
  private async drain() {
    this.running = true;
    try {
      let burst = 0;
      while (!this.closed && this.queue.length) {
        const head = this.queue[0]!;
        for (const packet of head.packets) {
          if (this.closed) return;
          if (head.cancelled) break;
          const ok = await head.ready();
          if (this.closed) return;
          if (head.cancelled) break;
          if (!ok) throw new Error("bulk channel stalled");
          head.started = true;
          head.send(packet);
          if (++burst >= PACKETS_PER_TURN) {
            burst = 0;
            await yieldToIO();
          }
        }
        if (this.closed) return;
        if (!head.cancelled) {
          if (this.queue[0] === head) this.queue.shift();
          else {
            const idx = this.queue.indexOf(head);
            if (idx >= 0) this.queue.splice(idx, 1);
          }
          this.bytes = Math.max(0, this.bytes - head.size);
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
