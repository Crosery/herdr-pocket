/**
 * Cursor-indexed `(sessionKey, before)` history-page coalescing, client-deadline clamping,
 * and single-round-trip `minVisibleTurns` page aggregation for local/remote `session.events`.
 *
 * Eliminates the `300 -> 120 -> 60` fallback-limit cache-bypass avalanche where narrower retries
 * split into separate concurrent upstream fetches and saturated Uniflo's 6-slot semaphore.
 */
import type { ConvEvent } from "@herdr-pocket/protocol";
import { sliceCachedEventsPage, type EventsPageResult } from "./unifloEventsResilience.ts";

/** Hard clamp bounds (ms) for caller-supplied `clientTimeoutMs` on `session.events`. */
export const SESSION_EVENTS_CLIENT_TIMEOUT_MIN_MS = 500;
export const SESSION_EVENTS_CLIENT_TIMEOUT_MAX_MS = 60_000;
/** Hard clamp bounds for caller-supplied `minVisibleTurns` aggregation. */
export const SESSION_EVENTS_MIN_VISIBLE_TURNS_MAX = 20;
/** Bounded upstream page fetches per single `session.events` RPC when satisfying `minVisibleTurns`. */
export const SESSION_EVENTS_MAX_VISIBLE_TURN_PAGES = 3;
/** Bounded raw event accumulation cap per single `session.events` RPC when satisfying `minVisibleTurns`. */
export const SESSION_EVENTS_MAX_VISIBLE_TURN_RAW_EVENTS = 400;

export function clampClientTimeoutMs(raw?: number): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.max(
    SESSION_EVENTS_CLIENT_TIMEOUT_MIN_MS,
    Math.min(SESSION_EVENTS_CLIENT_TIMEOUT_MAX_MS, Math.round(raw)),
  );
}

export function clampMinVisibleTurns(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.max(1, Math.min(SESSION_EVENTS_MIN_VISIBLE_TURNS_MAX, Math.floor(raw)));
}

export function countVisibleTurnEvents(events: readonly ConvEvent[]): number {
  let count = 0;
  for (let i = 0; i < events.length; i += 1) {
    const kind = events[i]!.kind;
    if (kind === "user_message" || kind === "assistant_message") count += 1;
  }
  return count;
}

export function historyCursorKey(sessionKey: string, before: string): string {
  return `${sessionKey}\0${before}`;
}

interface CachedHistoryEntry {
  readonly limit: number;
  readonly result: EventsPageResult;
}

interface InflightHistoryEntry {
  readonly limit: number;
  readonly promise: Promise<EventsPageResult>;
}

/**
 * Indexes immutable history pages strictly by `(sessionKey, before)` instead of
 * `(sessionKey, limit, before)`. Whenever a cached or in-flight page already covers
 * `limit >= requested` (or reached the beginning of history with `more === false`),
 * narrower retries coalesce directly and return a boundary-safe tail slice.
 */
export class HistoryPageCoalescer {
  private readonly cache = new Map<string, CachedHistoryEntry>();
  private readonly inflight = new Map<string, InflightHistoryEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  getCached(sessionKey: string, before: string, requestedLimit: number): EventsPageResult | null {
    const key = historyCursorKey(sessionKey, before);
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.limit < requestedLimit && entry.result.more) return null;
    // Refresh LRU recency.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return sliceCachedEventsPage(entry.result, requestedLimit);
  }

  getInflight(sessionKey: string, before: string, requestedLimit: number): Promise<EventsPageResult> | null {
    const key = historyCursorKey(sessionKey, before);
    const flight = this.inflight.get(key);
    if (!flight || flight.limit < requestedLimit) return null;
    return flight.promise.then((res) => sliceCachedEventsPage(res, requestedLimit));
  }

  setInflight(sessionKey: string, before: string, limit: number, promise: Promise<EventsPageResult>): void {
    const key = historyCursorKey(sessionKey, before);
    const prev = this.inflight.get(key);
    if (!prev || limit >= prev.limit) {
      this.inflight.set(key, { limit, promise });
    }
  }

  isCurrentInflight(sessionKey: string, before: string, promise: Promise<EventsPageResult> | undefined): boolean {
    if (!promise) return false;
    return this.inflight.get(historyCursorKey(sessionKey, before))?.promise === promise;
  }

  clearInflight(sessionKey: string, before: string, promise: Promise<EventsPageResult>): void {
    const key = historyCursorKey(sessionKey, before);
    if (this.inflight.get(key)?.promise === promise) {
      this.inflight.delete(key);
    }
  }

  putCached(sessionKey: string, before: string, limit: number, result: EventsPageResult): void {
    const key = historyCursorKey(sessionKey, before);
    const prev = this.cache.get(key);
    if (prev && prev.limit > limit && result.more) return;
    this.cache.delete(key);
    this.cache.set(key, { limit, result });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  deleteForSession(sessionKey: string): void {
    const prefix = `${sessionKey}\0`;
    for (const k of this.cache.keys()) if (k.startsWith(prefix)) this.cache.delete(k);
    for (const k of this.inflight.keys()) if (k.startsWith(prefix)) this.inflight.delete(k);
  }

  clear(): void {
    this.cache.clear();
    this.inflight.clear();
  }
}

/**
 * Aggregates up to `SESSION_EVENTS_MAX_VISIBLE_TURN_PAGES` (3) older pages /
 * `SESSION_EVENTS_MAX_VISIBLE_TURN_RAW_EVENTS` (400) raw events in one server round-trip
 * when tool-heavy history causes the first page to hold fewer than `minVisibleTurns`
 * visible `user_message`/`assistant_message` events.
 */
export async function collectMinVisibleTurnPages(input: {
  readonly initial: EventsPageResult;
  readonly minVisibleTurns: number;
  readonly pageLimit: number;
  readonly initialCursor?: string;
  readonly readOlder: (nextBefore: string, limit: number) => Promise<EventsPageResult>;
  readonly beforeHop?: () => Promise<void> | void;
}): Promise<EventsPageResult> {
  const targetTurns = clampMinVisibleTurns(input.minVisibleTurns);
  if (targetTurns <= 0) return input.initial;
  let merged: EventsPageResult = input.initial;
  let pagesFetched = 1;
  const visited = new Set<string>(input.initialCursor ? [input.initialCursor] : []);

  while (
    pagesFetched < SESSION_EVENTS_MAX_VISIBLE_TURN_PAGES &&
    merged.more &&
    merged.events.length < SESSION_EVENTS_MAX_VISIBLE_TURN_RAW_EVENTS &&
    countVisibleTurnEvents(merged.events) < targetTurns
  ) {
    const nextCursor = typeof merged.nextBefore === "string" && merged.nextBefore.trim()
      ? merged.nextBefore.trim()
      : undefined;
    if (!nextCursor || visited.has(nextCursor)) break;
    visited.add(nextCursor);
    await input.beforeHop?.();
    const remainingBudget = SESSION_EVENTS_MAX_VISIBLE_TURN_RAW_EVENTS - merged.events.length;
    const nextLimit = Math.max(1, Math.min(input.pageLimit, remainingBudget));
    const older = await input.readOlder(nextCursor, nextLimit);
    pagesFetched += 1;
    if (!older.events.length) {
      merged = { ...merged, more: older.more, nextBefore: older.nextBefore };
      if (!older.more || !older.nextBefore || visited.has(older.nextBefore)) break;
      continue;
    }
    const existingIds = new Set(merged.events.map((e) => e.id).filter(Boolean));
    const dedupedOlder = older.events.filter((e) => !e.id || !existingIds.has(e.id));
    merged = {
      events: [...dedupedOlder, ...merged.events],
      more: older.more,
      nextBefore: older.nextBefore,
    };
  }
  return merged;
}
