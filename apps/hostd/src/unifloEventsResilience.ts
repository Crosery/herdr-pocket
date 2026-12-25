import type { ConvEvent } from "@herdr-pocket/protocol";

/** Hot-read TTL (ms) for cached `events()` head pages while live SSE invalidation is active. */
export const UNIFLO_EVENTS_CACHE_TTL_LIVE_MS = 15_000;
/** Hot-read TTL (ms) for cached `events()` head pages while polling without live SSE. */
export const UNIFLO_EVENTS_CACHE_TTL_POLL_MS = 2_000;
/** Maximum stale age (ms) during which a cached head page may serve as fallback on transient errors. */
export const UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS = 120_000;
/** Default delay (ms) before triggering a deduplicated background refresh after serving stale-if-error. */
export const UNIFLO_EVENTS_STALE_BG_REFRESH_DELAY_MS = 500;
/** Maximum cached head entries retained in `eventsCache` and the stale-if-error archive. */
export const UNIFLO_EVENTS_CACHE_MAX_ENTRIES = 32;

export interface EventsPageResult {
  events: ConvEvent[];
  more: boolean;
  nextBefore: string | null;
}

export interface CachedEventsPageEntry {
  at: number;
  limit: number;
  result: EventsPageResult;
  history?: { token: symbol; revision?: string };
}

const TRANSIENT_ERROR_RE =
  /\b(?:timed?\s*out|timeout|aborterror|econnreset|econnrefused|epipe|etimedout|eai_again|socket\s+hang\s+up|fetch\s+failed|und_err_|uniflo\s+events\s+cooldown)\b|(?::\s*5\d\d(?:\s|$)|\bHTTP\s+5\d\d\b)/i;

/**
 * Classifies transient upstream Uniflo failures (`TimeoutError`, `ECONNRESET`, socket drops,
 * HTTP 5xx, or active failure cooldown) eligible for `stale-if-error` fallback.
 * Client/terminal errors such as HTTP 404/401/400 return `false` and propagate directly.
 */
export function isTransientUnifloEventsError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "object") {
    const rec = err as { name?: unknown; code?: unknown; status?: unknown; cause?: unknown; message?: unknown };
    const name = typeof rec.name === "string" ? rec.name : "";
    if (name === "TimeoutError" || name === "AbortError") return true;
    const code = typeof rec.code === "string" ? rec.code.toUpperCase() : "";
    if (
      code === "ECONNRESET" ||
      code === "ECONNREFUSED" ||
      code === "ETIMEDOUT" ||
      code === "EPIPE" ||
      code === "EAI_AGAIN" ||
      code === "UND_ERR_SOCKET" ||
      code === "UND_ERR_CONNECT_TIMEOUT" ||
      code === "UND_ERR_HEADERS_TIMEOUT" ||
      code === "UND_ERR_BODY_TIMEOUT"
    ) {
      return true;
    }
    if (typeof rec.status === "number" && rec.status >= 500 && rec.status < 600) return true;
    if (typeof rec.message === "string" && TRANSIENT_ERROR_RE.test(rec.message)) return true;
    if (rec.cause && rec.cause !== err && isTransientUnifloEventsError(rec.cause)) return true;
    return false;
  }
  return typeof err === "string" && TRANSIENT_ERROR_RE.test(err);
}

/**
 * Slices a cached superset conversation page down to `targetLimit` without splitting events
 * that share an identical `pos` boundary.
 */
export function sliceCachedEventsPage(pageResult: EventsPageResult, targetLimit: number): EventsPageResult {
  const all = pageResult.events;
  if (all.length <= targetLimit) return pageResult;
  let start = all.length - targetLimit;
  const boundaryPos = typeof all[start]?.pos === "string" ? all[start]!.pos!.trim() : "";
  if (boundaryPos && typeof all[start - 1]?.pos === "string" && all[start - 1]!.pos!.trim() === boundaryPos) {
    let forward = start;
    while (forward < all.length && (all[forward]?.pos ?? "").trim() === boundaryPos) forward += 1;
    if (forward < all.length) {
      start = forward;
    } else {
      let backward = start;
      while (backward > 0 && (all[backward - 1]?.pos ?? "").trim() === boundaryPos) backward -= 1;
      start = backward;
    }
  }
  const sliced = all.slice(start);
  const firstPos = typeof sliced[0]?.pos === "string" && sliced[0]!.pos!.trim() ? sliced[0]!.pos!.trim() : null;
  return {
    events: sliced,
    more: start > 0 || pageResult.more,
    nextBefore: start > 0 ? (firstPos ?? pageResult.nextBefore) : pageResult.nextBefore,
  };
}

/**
 * Bounded per-session `stale-if-error` coordinator with single-flight background refresh scheduling.
 * Keeps `eventsCache` semantics intact while preserving a non-expired fallback page across transient
 * Uniflo timeouts / `ECONNRESET` / 5xx hiccups.
 */
export class UnifloEventsResilience {
  private readonly staleArchive = new Map<string, { at: number; limit: number; result: EventsPageResult }>();
  private readonly bgRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly bgRefreshInflight = new Map<string, Promise<void>>();

  recordSuccess(sessionKey: string, limit: number, result: EventsPageResult, at: number): void {
    const prev = this.staleArchive.get(sessionKey);
    // Keep the richer page when a narrower request lands immediately after a broader one.
    if (prev && prev.limit > limit && result.more && at - prev.at < UNIFLO_EVENTS_CACHE_TTL_POLL_MS) {
      return;
    }
    this.staleArchive.delete(sessionKey);
    this.staleArchive.set(sessionKey, { at, limit, result });
    while (this.staleArchive.size > UNIFLO_EVENTS_CACHE_MAX_ENTRIES) {
      const oldest = this.staleArchive.keys().next().value;
      if (oldest === undefined) break;
      this.staleArchive.delete(oldest);
    }
  }

  /**
   * Resolves a non-expired cached head page usable as `stale-if-error` fallback.
   * Authoritatively honors `eventsCache` timestamps whenever an entry exists in `eventsCache`
   * (so callers or tests expiring `eventsCache` entries are strictly respected), falling back
   * to `staleArchive` only when live invalidation cleared `eventsCache` within `maxAgeMs`.
   */
  findStaleFallback(
    sessionKey: string,
    clampedLimit: number,
    eventsCache: ReadonlyMap<string, CachedEventsPageEntry>,
    now: number,
    maxAgeMs: number,
  ): EventsPageResult | null {
    if (maxAgeMs <= 0) return null;
    const prefix = `${sessionKey}\0`;
    let sawLiveCacheEntry = false;
    let bestFromCache: CachedEventsPageEntry | null = null;

    for (const [k, entry] of eventsCache) {
      if (!k.startsWith(prefix)) continue;
      sawLiveCacheEntry = true;
      const age = now - entry.at;
      if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) continue;
      if (entry.limit < clampedLimit && entry.result.more) continue;
      if (!bestFromCache || entry.at > bestFromCache.at || (entry.at === bestFromCache.at && entry.limit > bestFromCache.limit)) {
        bestFromCache = entry;
      }
    }
    if (bestFromCache) {
      return sliceCachedEventsPage(bestFromCache.result, clampedLimit);
    }
    if (sawLiveCacheEntry) {
      // An entry exists in `eventsCache` for this session but is expired (> maxAgeMs) or insufficient.
      return null;
    }

    const archived = this.staleArchive.get(sessionKey);
    if (!archived) return null;
    const age = now - archived.at;
    if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) {
      this.staleArchive.delete(sessionKey);
      return null;
    }
    if (archived.limit < clampedLimit && archived.result.more) return null;
    return sliceCachedEventsPage(archived.result, clampedLimit);
  }

  /**
   * Schedules at most one deduplicated background refresh per `sessionKey` so stale-if-error
   * hits recover silently as soon as Uniflo responds again without fanning out duplicate requests.
   */
  scheduleBackgroundRefresh(
    sessionKey: string,
    delayMs: number,
    runRefresh: () => Promise<void>,
  ): void {
    if (this.bgRefreshTimers.has(sessionKey) || this.bgRefreshInflight.has(sessionKey)) return;
    const waitMs = Math.max(0, Math.floor(delayMs));
    const trigger = () => {
      this.bgRefreshTimers.delete(sessionKey);
      if (this.bgRefreshInflight.has(sessionKey)) return;
      const job = Promise.resolve()
        .then(() => runRefresh())
        .catch(() => undefined)
        .finally(() => {
          if (this.bgRefreshInflight.get(sessionKey) === job) {
            this.bgRefreshInflight.delete(sessionKey);
          }
        });
      this.bgRefreshInflight.set(sessionKey, job);
    };
    if (waitMs === 0) {
      queueMicrotask(trigger);
      return;
    }
    const timer = setTimeout(trigger, waitMs);
    timer.unref?.();
    this.bgRefreshTimers.set(sessionKey, timer);
  }

  clear(): void {
    for (const timer of this.bgRefreshTimers.values()) clearTimeout(timer);
    this.bgRefreshTimers.clear();
    this.bgRefreshInflight.clear();
    this.staleArchive.clear();
  }
}
