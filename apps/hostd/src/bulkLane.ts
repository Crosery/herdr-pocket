// A quantum permits at most a small burst before the Node loop can process another ping.
const PACKETS_PER_TURN = 8;
const yieldToIO = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Ordered single consumer. Only bulk responses use the lane; a heartbeat never enters its queue. */
export class BulkLane {
  bytes = 0;
  private running = false;
  private queue: {
    packets: Iterable<string>;
    size: number;
    send: (s: string) => void;
    ready: () => Promise<boolean>;
  }[] = [];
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
  push(packets: Iterable<string>, size: number, send: (s: string) => void, ready: () => Promise<boolean>) {
    if (this.closed) return;
    if (size > this.cap - this.bytes) {
      this.close();
      this.failure();
      return;
    }
    this.bytes += size;
    this.queue.push({ packets, size, send, ready });
    if (!this.running) void this.drain();
  }
  private async drain() {
    this.running = true;
    try {
      let burst = 0;
      while (!this.closed && this.queue.length) {
        const head = this.queue[0]!;
        for (const packet of head.packets) {
          if (this.closed) return;
          if (!(await head.ready())) throw new Error("bulk channel stalled");
          if (this.closed) return;
          head.send(packet);
          if (++burst >= PACKETS_PER_TURN) {
            burst = 0;
            await yieldToIO();
          }
        }
        if (this.closed) return;
        this.queue.shift();
        this.bytes -= head.size;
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
