import type { DirectLinkKind } from './direct';

type Route = DirectLinkKind | 'relay';
type Bytes = { rx: number; tx: number };

/** Count UTF-8 payloads without allocating another copy of a base64 or JSON frame. */
function payloadBytes(data: unknown): number {
  if (typeof data === 'string') {
    if (!/[^\x00-\x7f]/.test(data)) return data.length;
    let n = 0;
    for (let i = 0; i < data.length; i++) {
      const code = data.codePointAt(i)!;
      if (code > 0xffff) { i++; n += 4; }
      else n += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    }
    return n;
  }
  if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return data.byteLength;
  return typeof Blob !== 'undefined' && data instanceof Blob ? data.size : 0;
}

/** Cumulative application payload bytes since launch. No frame retention, polling,
 * React subscriptions, estimated bandwidth, or assumptions based on an open link. */
export class TransportTraffic {
  private readonly routes: Record<Route, Bytes> = {
    local: { rx: 0, tx: 0 }, 'lan-p2p': { rx: 0, tx: 0 }, 'vpn-p2p': { rx: 0, tx: 0 },
    'webrtc-p2p': { rx: 0, tx: 0 }, relay: { rx: 0, tx: 0 },
  };

  add(route: Route, direction: keyof Bytes, data: unknown) {
    this.routes[route][direction] += payloadBytes(data);
  }

  snapshot() {
    const routes = structuredClone(this.routes);
    const relayBytes = routes.relay.tx + routes.relay.rx;
    const total = Object.values(routes).reduce((sum, bytes) => sum + bytes.tx + bytes.rx, 0);
    return { routes, relayBytes, offRelayBytes: total - relayBytes };
  }
}
export const transportTraffic = new TransportTraffic();

/** Limit simultaneous remote ICE agents and native socket probes. Local bootstrap
 * never queues behind them. Overflow stays on the relay until the next normal nudge. */
export class DirectDialPool {
  private active = 0;
  private readonly limit: number;
  private readonly capacity: number;
  private readonly queue: (() => void)[] = [];
  constructor(limit: number, capacity: number) {
    this.limit = limit;
    this.capacity = capacity;
  }
  async acquire(): Promise<(() => void) | null> {
    if (this.active < this.limit) this.active++;
    else {
      if (this.queue.length >= this.capacity) return null;
      await new Promise<void>(resolve => this.queue.push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    };
  }
}
