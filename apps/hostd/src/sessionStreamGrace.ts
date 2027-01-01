/**
 * Bounded grace tracker for live non-shell agent session streams whose `sessionKey`
 * transiently drops without a `/clear` (`sessionClearedAt`).
 *
 * During Uniflo restarts or transient health hiccups, killing every live stream immediately
 * with `not_found` triggers a desktop teardown/resubscribe storm. Keeping the stream open for
 * `UNBOUND_LIVE_STREAM_GRACE_MS` (emitting a single `stale` notice) allows seamless in-place
 * rebinding when Uniflo recovers, while still failing closed if the session stays unbound.
 */
export const UNBOUND_LIVE_STREAM_GRACE_MS = 12_000;

export type SessionDropGraceDecision =
  | { action: "grace"; first: boolean; elapsedMs: number }
  | { action: "expire"; elapsedMs: number };

export class SessionDropGraceTracker {
  private readonly pending = new Map<string, { since: number }>();
  private readonly graceMs: number;

  constructor(graceMs = UNBOUND_LIVE_STREAM_GRACE_MS) {
    this.graceMs = Math.max(0, graceMs);
  }

  has(streamId: string): boolean {
    return this.pending.has(streamId);
  }

  check(streamId: string, nowMs = Date.now()): SessionDropGraceDecision {
    const existing = this.pending.get(streamId);
    if (!existing) {
      if (this.graceMs === 0) return { action: "expire", elapsedMs: 0 };
      this.pending.set(streamId, { since: nowMs });
      return { action: "grace", first: true, elapsedMs: 0 };
    }
    const elapsedMs = Math.max(0, nowMs - existing.since);
    if (elapsedMs >= this.graceMs) {
      this.pending.delete(streamId);
      return { action: "expire", elapsedMs };
    }
    return { action: "grace", first: false, elapsedMs };
  }

  clear(streamId: string): boolean {
    return this.pending.delete(streamId);
  }

  reset(): void {
    this.pending.clear();
  }
}
