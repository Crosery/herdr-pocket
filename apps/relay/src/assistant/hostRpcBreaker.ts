/**
 * Host `session.events` RPC timeout circuit breaker for Relay Assistant.
 *
 * When a host's event loop stalls, serial/concurrent Assistant wake & read polls hammering
 * `session.events` amplify recovery load into a thundering herd. After 2 consecutive timeouts
 * on the same host, the breaker opens for 30s so background polls short-circuit cleanly while
 * the host recovers.
 */

export const HOST_EVENTS_BREAKER_THRESHOLD = 2;
export const HOST_EVENTS_BREAKER_COOLDOWN_MS = 30_000;

interface HostBreakerEntry {
  consecutiveTimeouts: number;
  openUntil: number;
  lastReason: string;
}

export function isHostRpcTimeoutError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (code === "timeout" || code === "offline") return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:timeout|timed?\s*out|aborted|offline)\b|超时|没有及时回应|不在线/i.test(msg);
}

export class HostEventsCircuitBreaker {
  private readonly hosts = new Map<string, HostBreakerEntry>();
  private readonly threshold: number;
  private readonly cooldownMs: number;

  constructor(threshold = HOST_EVENTS_BREAKER_THRESHOLD, cooldownMs = HOST_EVENTS_BREAKER_COOLDOWN_MS) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
  }

  check(deviceId: string, now = Date.now()): { open: boolean; remainingMs: number; consecutiveTimeouts: number } {
    const entry = this.hosts.get(deviceId);
    if (!entry) return { open: false, remainingMs: 0, consecutiveTimeouts: 0 };
    if (entry.openUntil > now) {
      return { open: true, remainingMs: entry.openUntil - now, consecutiveTimeouts: entry.consecutiveTimeouts };
    }
    if (entry.openUntil > 0 && entry.openUntil <= now) {
      // Half-open probe allowed: reset streak so next timeout doesn't instantly re-open without threshold unless it fails twice again, or keep 1.
      entry.openUntil = 0;
      entry.consecutiveTimeouts = Math.max(0, this.threshold - 1);
    }
    return { open: false, remainingMs: 0, consecutiveTimeouts: entry.consecutiveTimeouts };
  }

  recordSuccess(deviceId: string): void {
    this.hosts.delete(deviceId);
  }

  recordError(
    deviceId: string,
    err: unknown,
    now = Date.now(),
  ): { opened: boolean; openUntil: number; consecutiveTimeouts: number } {
    if (!isHostRpcTimeoutError(err)) {
      return { opened: false, openUntil: 0, consecutiveTimeouts: this.hosts.get(deviceId)?.consecutiveTimeouts ?? 0 };
    }
    const prev = this.hosts.get(deviceId) ?? { consecutiveTimeouts: 0, openUntil: 0, lastReason: "" };
    const nextCount = prev.consecutiveTimeouts + 1;
    const wasOpen = prev.openUntil > now;
    const shouldOpen = nextCount >= this.threshold;
    const openUntil = shouldOpen ? now + this.cooldownMs : prev.openUntil;
    this.hosts.set(deviceId, {
      consecutiveTimeouts: nextCount,
      openUntil,
      lastReason: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
    });
    return { opened: shouldOpen && !wasOpen, openUntil, consecutiveTimeouts: nextCount };
  }

  clear(deviceId?: string): void {
    if (deviceId) this.hosts.delete(deviceId);
    else this.hosts.clear();
  }
}
