/** DataChannel packet layout and traffic accounting shared by browser and native viewers. */
export const WEBRTC_CHUNK_CHARS = 32_000;
const RPC_MAX_UTF8_BYTES = 44 * 1024;

type Route = "local" | "lan-p2p" | "vpn-p2p" | "mapped-tcp-p2p" | "native-udp-p2p" | "webrtc-p2p" | "relay";
type Bytes = { rx: number; tx: number };

/** Count UTF-8 payloads without allocating another copy of a base64 or JSON frame. */
export function payloadBytes(data: unknown): number {
  if (typeof data === "string") {
    if (!/[^\x00-\x7f]/.test(data)) return data.length;
    let n = 0;
    for (let i = 0; i < data.length; i++) {
      const code = data.codePointAt(i)!;
      if (code > 0xffff) {
        i++;
        n += 4;
      } else n += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    }
    return n;
  }
  if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return data.byteLength;
  return typeof Blob !== "undefined" && data instanceof Blob ? data.size : 0;
}

/** Cumulative application payload bytes since launch. No frame retention, polling,
 * React subscriptions, estimated bandwidth, or assumptions based on an open link. */
export class TransportTraffic {
  private readonly routes: Record<Route, Bytes> = {
    local: { rx: 0, tx: 0 },
    "lan-p2p": { rx: 0, tx: 0 },
    "vpn-p2p": { rx: 0, tx: 0 },
    "mapped-tcp-p2p": { rx: 0, tx: 0 },
    "native-udp-p2p": { rx: 0, tx: 0 },
    "webrtc-p2p": { rx: 0, tx: 0 },
    relay: { rx: 0, tx: 0 },
  };

  add(route: Route, direction: keyof Bytes, data: unknown) {
    this.addBytes(route, direction, payloadBytes(data));
  }

  /** Native sends report the accepted packet length after leaving the JS queue. */
  addBytes(route: Route, direction: keyof Bytes, count: number) {
    if (Number.isSafeInteger(count) && count > 0) this.routes[route][direction] += count;
  }

  snapshot() {
    const routes = { ...this.routes };
    for (const route of Object.keys(routes) as Route[]) routes[route] = { ...routes[route] };
    const relayBytes = routes.relay.tx + routes.relay.rx;
    const total = Object.values(routes).reduce((sum, bytes) => sum + bytes.tx + bytes.rx, 0);
    return { routes, relayBytes, offRelayBytes: total - relayBytes };
  }
}
export type TransportTrafficSnapshot = ReturnType<TransportTraffic["snapshot"]>;

/** Splits an outbound JSON string into SCTP-safe chunks bounded by both chars and UTF-8 bytes. */
export function splitWebRtcRpcPayload(
  json: string,
  maxChars = WEBRTC_CHUNK_CHARS,
  maxBytes = RPC_MAX_UTF8_BYTES,
): string[] {
  const charCap = Math.max(1, Math.floor(maxChars));
  const byteCap = Math.max(1, Math.floor(maxBytes));
  if (json.length <= charCap && payloadBytes(json) <= byteCap) {
    return [json];
  }
  const parts: string[] = [];
  let start = 0;
  while (start < json.length) {
    const limit = Math.min(json.length, start + charCap);
    let end = start;
    let bytes = 0;
    while (end < limit) {
      const code = json.charCodeAt(end);
      let step = 1;
      let charBytes: number;
      if (code < 0x80) {
        charBytes = 1;
      } else if (code < 0x800) {
        charBytes = 2;
      } else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        end + 1 < json.length &&
        json.charCodeAt(end + 1) >= 0xdc00 &&
        json.charCodeAt(end + 1) <= 0xdfff
      ) {
        if (end + 2 > limit && end > start) break;
        step = 2;
        charBytes = 4;
      } else {
        charBytes = 3;
      }
      if (bytes + charBytes > byteCap && end > start) break;
      bytes += charBytes;
      end += step;
    }
    parts.push(json.slice(start, end));
    start = end;
  }
  return parts;
}

/** Merges gathered `a=candidate:...` lines into SDP (critical on iOS/macOS WebKit) and filters virtual/TUN IPs. */
export function mergeWebRtcCandidates(sdp: string, gathered: string[]): string {
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);
  const seen = new Set<string>();
  const kept: string[] = [];
  let eocIndex = -1;

  const isVirtualCand = (line: string) => {
    const m = /^a=candidate:\S+\s+\d+\s+\S+\s+\d+\s+(\S+)\s+\d+/.exec(line);
    const ip = m?.[1] ?? "";
    return ip.startsWith("198.18.") || ip.startsWith("198.19.") || ip.startsWith("169.254.");
  };

  for (const line of lines) {
    if (line.startsWith("a=candidate:")) {
      if (isVirtualCand(line)) continue;
      seen.add(line);
    }
    if (line === "a=end-of-candidates" && eocIndex < 0) {
      eocIndex = kept.length;
    }
    kept.push(line);
  }

  const additions: string[] = [];
  for (const raw of gathered) {
    const line = raw.startsWith("a=") ? raw : `a=${raw}`;
    if (!line.startsWith("a=candidate:") || isVirtualCand(line) || seen.has(line)) continue;
    seen.add(line);
    additions.push(line);
  }

  if (additions.length > 0) {
    if (eocIndex >= 0) {
      kept.splice(eocIndex, 0, ...additions);
    } else {
      const trailingEmpty = kept.length > 0 && kept[kept.length - 1] === "";
      if (trailingEmpty) kept.splice(kept.length - 1, 0, ...additions);
      else kept.push(...additions);
    }
  }
  return kept.join(eol);
}

export type DirectDialPriority = "high" | "normal";
export interface DirectDialAcquireOptions {
  priority?: DirectDialPriority;
  signal?: AbortSignal;
}

interface DialWaiter {
  priority: DirectDialPriority;
  wake: (granted: boolean) => void;
}

/** Limit simultaneous remote ICE agents and native socket probes. Local bootstrap
 * never queues behind them. High-priority dials (active host switch / subscribed stream / manual retry)
 * jump ahead of background sweeps so multi-device NetBird switching never stalls behind cold hosts. */
export class DirectDialPool {
  private active = 0;
  private readonly limit: number;
  private readonly capacity: number;
  private readonly queue: DialWaiter[] = [];
  constructor(limit: number, capacity: number) {
    this.limit = limit;
    this.capacity = capacity;
  }
  get activeCount(): number { return this.active; }
  get pendingCount(): number { return this.queue.length; }
  async acquire(opts?: DirectDialPriority | DirectDialAcquireOptions): Promise<(() => void) | null> {
    const priority: DirectDialPriority =
      typeof opts === "string" ? opts : (opts?.priority ?? "normal");
    const signal = typeof opts === "object" && opts !== null ? opts.signal : undefined;
    if (signal?.aborted) return null;
    if (this.active < this.limit) {
      this.active++;
    } else {
      if (this.queue.length >= this.capacity) {
        if (priority === "high") {
          let dropIdx = -1;
          for (let i = this.queue.length - 1; i >= 0; i -= 1) {
            if (this.queue[i]?.priority === "normal") {
              dropIdx = i;
              break;
            }
          }
          if (dropIdx >= 0) {
            const dropped = this.queue.splice(dropIdx, 1)[0];
            dropped?.wake(false);
          } else {
            return null;
          }
        } else {
          return null;
        }
      }
      const granted = await new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(ok);
        };
        const waiter: DialWaiter = { priority, wake: done };
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) this.queue.splice(idx, 1);
          done(false);
        };
        if (priority === "high") {
          const firstNormal = this.queue.findIndex((w) => w.priority !== "high");
          if (firstNormal >= 0) this.queue.splice(firstNormal, 0, waiter);
          else this.queue.push(waiter);
        } else {
          this.queue.push(waiter);
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (!granted) return null;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next.wake(true);
      else this.active--;
    };
  }
}

/**
 * Acquires a `DirectDialPool` slot and guarantees release via `try/finally` across every exit path
 * (early returns, disconnects, aborts, or thrown errors), making dial-slot leaks structurally impossible.
 */
export async function withDirectDialSlot<T>(
  pool: DirectDialPool,
  opts: DirectDialAcquireOptions | DirectDialPriority | undefined,
  fn: () => Promise<T>,
): Promise<T | null> {
  const release = await pool.acquire(opts);
  if (!release) return null;
  try {
    return await fn();
  } finally {
    release();
  }
}
