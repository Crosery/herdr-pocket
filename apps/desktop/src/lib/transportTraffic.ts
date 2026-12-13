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
export type TransportTrafficSnapshot = ReturnType<TransportTraffic['snapshot']>;

const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = 1024 ** 2;
const BYTES_PER_GIB = 1024 ** 3;
const DIRECT_OFFLOAD_GOOD_PCT = 50;

export function formatTrafficBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= BYTES_PER_GIB) return `${(bytes / BYTES_PER_GIB).toFixed(2)} GB`;
  if (bytes >= BYTES_PER_MIB) return `${(bytes / BYTES_PER_MIB).toFixed(1)} MB`;
  if (bytes >= BYTES_PER_KIB) return `${(bytes / BYTES_PER_KIB).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatTransportTrafficSummary(snap: TransportTrafficSnapshot): {
  badgeLabel: string;
  badgeTone: 'mint' | 'lav' | 'warn' | 'neutral';
  detailLine: string;
} {
  const total = snap.offRelayBytes + snap.relayBytes;
  const routeParts: string[] = [];
  const routeLabels: Array<[keyof TransportTrafficSnapshot['routes'], string]> = [
    ['local', '本机'],
    ['lan-p2p', '局域网'],
    ['vpn-p2p', 'VPN'],
    ['webrtc-p2p', 'WebRTC'],
  ];
  for (const [key, label] of routeLabels) {
    const r = snap.routes[key];
    const sum = (r?.rx ?? 0) + (r?.tx ?? 0);
    if (sum > 0) routeParts.push(`${label} ${formatTrafficBytes(sum)}`);
  }
  if (total <= 0) {
    return {
      badgeLabel: '暂无流量',
      badgeTone: 'neutral',
      detailLine: '启动后按实际 WebSocket / DataChannel 应用字节统计，不依赖假定链路状态。',
    };
  }
  const pct = Math.round((snap.offRelayBytes / total) * 100);
  const badgeTone: 'mint' | 'lav' | 'warn' =
    pct >= DIRECT_OFFLOAD_GOOD_PCT ? 'mint' : pct > 0 ? 'lav' : 'warn';
  const badgeLabel = snap.offRelayBytes > 0 ? `直连 ${pct}%` : '全部走中继';
  const baseLine = `直连/P2P ${formatTrafficBytes(snap.offRelayBytes)} · 中继 ${formatTrafficBytes(snap.relayBytes)}`;
  return {
    badgeLabel,
    badgeTone,
    detailLine: routeParts.length > 0 ? `${baseLine}（${routeParts.join(' / ')}）` : baseLine,
  };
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
