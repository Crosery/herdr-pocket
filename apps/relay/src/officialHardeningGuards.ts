/**
 * Bounded Anti-Abuse Guards for Official Server Hardening (`T-048` / `B-32`).
 *
 * Keeps memory bounded on 4C4G hosts while enforcing:
 * 1. Sliding-window per-IP rate limiting (e.g. `POST /v1/telemetry/events`).
 * 2. Optional per-IP concurrent WebSocket connection capping (`RELAY_MAX_CONNECTIONS_PER_IP`).
 */

/** Default sliding-window cap for `POST /v1/telemetry/events` per client IP per minute. */
export const DEFAULT_TELEMETRY_RATE_LIMIT_PER_MIN = 60;
/** Default rate-limit window duration (60 seconds). */
export const DEFAULT_TELEMETRY_RATE_WINDOW_MS = 60_000;
/** Hard cap on tracked IP keys in memory to prevent unbounded Map growth under DDoS. */
export const MAX_TRACKED_GUARD_IPS = 4_096;

export type IpRateDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSec: number };

/** Bounded sliding-window per-IP rate limiter. */
export class SlidingWindowIpRateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly hits = new Map<string, number[]>();

  constructor(opts?: {
    readonly limit?: number;
    readonly windowMs?: number;
    readonly maxKeys?: number;
  }) {
    const rawLimit = opts?.limit ?? DEFAULT_TELEMETRY_RATE_LIMIT_PER_MIN;
    this.limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : DEFAULT_TELEMETRY_RATE_LIMIT_PER_MIN;
    const rawWin = opts?.windowMs ?? DEFAULT_TELEMETRY_RATE_WINDOW_MS;
    this.windowMs = Number.isFinite(rawWin) && rawWin >= 1_000 ? Math.floor(rawWin) : DEFAULT_TELEMETRY_RATE_WINDOW_MS;
    const rawCap = opts?.maxKeys ?? MAX_TRACKED_GUARD_IPS;
    this.maxKeys = Number.isFinite(rawCap) && rawCap >= 16 ? Math.floor(rawCap) : MAX_TRACKED_GUARD_IPS;
  }

  get trackedIpCount(): number {
    return this.hits.size;
  }

  consume(ip: string, nowMs = Date.now()): IpRateDecision {
    const key = ip.trim() || "?";
    const cutoff = nowMs - this.windowMs;
    const prev = this.hits.get(key);
    const active = prev ? prev.filter((ts) => ts > cutoff) : [];
    if (active.length >= this.limit) {
      this.hits.set(key, active);
      const retryAfterSec = Math.max(1, Math.ceil((active[0]! + this.windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    if (!this.hits.has(key) && this.hits.size >= this.maxKeys) {
      this.evictStaleOrOldest(cutoff);
    }
    active.push(nowMs);
    this.hits.set(key, active);
    return { allowed: true };
  }

  private evictStaleOrOldest(cutoff: number): void {
    for (const [k, list] of this.hits) {
      if (list.length === 0 || list[list.length - 1]! <= cutoff) {
        this.hits.delete(k);
      }
    }
    while (this.hits.size >= this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
  }
}

/**
 * Optional per-IP active WebSocket connection cap (`RELAY_MAX_CONNECTIONS_PER_IP`).
 * When `maxPerIp <= 0`, enforcement is disabled (self-hosted default).
 */
export class PerIpConnectionTracker {
  readonly maxPerIp: number;
  private readonly active = new Map<string, number>();

  constructor(maxPerIp = 0) {
    this.maxPerIp = Number.isFinite(maxPerIp) && maxPerIp > 0 ? Math.floor(maxPerIp) : 0;
  }

  tryAcquire(ip: string): boolean {
    if (this.maxPerIp <= 0) return true;
    const key = ip.trim() || "?";
    const cur = this.active.get(key) ?? 0;
    if (cur >= this.maxPerIp) return false;
    this.active.set(key, cur + 1);
    return true;
  }

  release(ip: string): void {
    if (this.maxPerIp <= 0) return;
    const key = ip.trim() || "?";
    const cur = this.active.get(key) ?? 0;
    if (cur <= 1) this.active.delete(key);
    else this.active.set(key, cur - 1);
  }

  activeCount(ip: string): number {
    return this.active.get(ip.trim() || "?") ?? 0;
  }
}
