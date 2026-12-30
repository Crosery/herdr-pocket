/**
 * Bounded LRU Stale-While-Revalidate (SWR) cache, press-in prefetcher, and interaction-deferred
 * scheduler for Mobile ChatUI `session.events`.
 *
 * Pure TypeScript module (zero React Native runtime imports) so both Hermes/Expo and Node unit
 * tests run it directly.
 */
import type { ConvEvent } from "@herdr-pocket/protocol";

export const MOBILE_SESSION_CACHE_MAX_SESSIONS = 24;
export const MOBILE_SESSION_CACHE_MAX_EVENTS = 120;
export const MOBILE_SESSION_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const MOBILE_SESSION_PREFETCH_CONCURRENCY = 2;
export const MOBILE_SESSION_PREFETCH_TTL_MS = 20_000;
export const MOBILE_FAST_INITIAL_EVENTS_LIMIT = 20;
export const MOBILE_BACKFILL_EVENTS_LIMIT = 60;
export const MOBILE_INITIAL_SSE_BUFFER_WAIT_MS = 200;
export const MOBILE_INITIAL_LOADING_REVEAL_MS = 120;
export const MOBILE_DEFERRED_MOUNT_FALLBACK_MS = 180;
export const MOBILE_DEFERRED_MAX_WAIT_MS = 450;
export const MOBILE_CHAT_FLASHLIST_DRAW_DISTANCE = 320;

const MOBILE_EPOCH_TABLE_MAX_KEYS = 256;
const MOBILE_PAYLOAD_MAX_DEPTH = 32;
const MOBILE_PRIMITIVE_WEIGHT_BYTES = 8;

export interface CachedMobileSessionEntry {
  agentKey: string;
  sub: string | null;
  sessionKey: string | null;
  events: ConvEvent[];
  olderCursor: string | null;
  more: boolean;
  updatedAt: number;
}

export interface MobileInitialFetchPlan {
  initialLimit: number;
  backfillLimit: number;
  forceReplace: boolean;
  shouldBackgroundBackfill: boolean;
}

export interface MobileSessionEventsPage {
  events: ConvEvent[];
  more?: boolean;
  nextBefore?: string | null;
  sessionKey?: string | null;
}

export type MobileSessionEventsFetcher = (
  deviceId: string,
  params: { agent: string; sub?: string; limit: number },
) => Promise<MobileSessionEventsPage>;

export type MobileInteractionRunner = (task: () => void) => { cancel?: () => void } | void;

/**
 * Decides the 2-stage progressive `session.events` fetch strategy on mount / session switch:
 * - Cold miss or session switch: fetch a lean 20-event first page (`MOBILE_FAST_INITIAL_EVENTS_LIMIT`)
 *   so decrypt / JSON.parse / first-paint stays ~3x faster, then silently backfill 60 older events
 *   after interactions settle.
 * - Warm SWR hit for the same session: revalidate with a matching window without replacing or flashing,
 *   and still backfill silently if fewer than 60 events were cached (e.g. from a lean 20-event press-in prefetch).
 */
export function resolveMobileInitialFetchPlan(input: {
  hydratedFromSwr: boolean;
  cachedCount: number;
  sessionSwitched: boolean;
}): MobileInitialFetchPlan {
  if (input.hydratedFromSwr && !input.sessionSwitched && input.cachedCount > 0) {
    const initialLimit = Math.min(
      MOBILE_SESSION_CACHE_MAX_EVENTS,
      Math.max(MOBILE_FAST_INITIAL_EVENTS_LIMIT, input.cachedCount),
    );
    return {
      initialLimit,
      backfillLimit: MOBILE_BACKFILL_EVENTS_LIMIT,
      forceReplace: false,
      shouldBackgroundBackfill: input.cachedCount < MOBILE_BACKFILL_EVENTS_LIMIT,
    };
  }
  return {
    initialLimit: MOBILE_FAST_INITIAL_EVENTS_LIMIT,
    backfillLimit: MOBILE_BACKFILL_EVENTS_LIMIT,
    forceReplace: input.sessionSwitched,
    shouldBackgroundBackfill: true,
  };
}

/**
 * Runs a non-critical background task after screen-transition interactions settle, falling back
 * to a bounded timer when `InteractionManager` is unavailable or held open by continuous gestures.
 */
export function scheduleAfterMobileInteractions(
  runAfterInteractions: MobileInteractionRunner | null | undefined,
  task: () => void,
  fallbackDelayMs: number = MOBILE_DEFERRED_MOUNT_FALLBACK_MS,
): () => void {
  let done = false;
  let cancelled = false;
  let handle: { cancel?: () => void } | void;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const runOnce = () => {
    if (done || cancelled) return;
    done = true;
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    task();
  };

  if (typeof runAfterInteractions === "function") {
    try {
      handle = runAfterInteractions(runOnce);
      const maxWait = Math.max(fallbackDelayMs, MOBILE_DEFERRED_MAX_WAIT_MS);
      fallbackTimer = setTimeout(runOnce, maxWait);
    } catch {
      fallbackTimer = setTimeout(runOnce, fallbackDelayMs);
    }
  } else {
    fallbackTimer = setTimeout(runOnce, fallbackDelayMs);
  }

  return () => {
    cancelled = true;
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    try {
      handle?.cancel?.();
    } catch {
      /* ignore */
    }
  };
}

const cache = new Map<string, CachedMobileSessionEntry>();
const entryBytes = new WeakMap<CachedMobileSessionEntry, number>();
const keyEpochs = new Map<string, number>();
const agentEpochs = new Map<string, number>();
const inflightPrefetches = new Map<string, Promise<boolean>>();
const recentPrefetchAt = new Map<string, number>();
let activePrefetchCount = 0;
let globalEpoch = 0;
let epochSeq = 0;
let keyEpochFloor = 0;
let agentEpochFloor = 0;
let activeServerScope = "";
let customFetcher: MobileSessionEventsFetcher | null = null;

function normPart(v: string | null | undefined): string {
  return typeof v === "string" ? v.trim() : "";
}

function normServerScope(serverUrl?: string | null): string {
  const raw = normPart(serverUrl).toLowerCase().replace(/\/+$/, "");
  return raw;
}

/** Isolates cached session history by normalized server URL so account/server switches never collide. */
export function setMobileSessionEventsCacheScope(serverUrl: string | null | undefined): void {
  activeServerScope = normServerScope(serverUrl);
}

export function getMobileSessionEventsCacheScope(): string {
  return activeServerScope;
}

function resolveScope(serverUrl?: string | null): string {
  return serverUrl !== undefined ? normServerScope(serverUrl) : activeServerScope;
}

function makeCacheKey(
  agentKey: string,
  sub?: string | null,
  sessionKey?: string | null,
  serverUrl?: string | null,
): string | null {
  const ak = normPart(agentKey);
  if (!ak) return null;
  return `${resolveScope(serverUrl)}\u0000${ak}\u0000${normPart(sub)}\u0000${normPart(sessionKey)}`;
}

function makeAgentPrefix(agentKey: string, sub?: string | null, serverUrl?: string | null): string | null {
  const ak = normPart(agentKey);
  if (!ak) return null;
  return `${resolveScope(serverUrl)}\u0000${ak}\u0000${normPart(sub)}\u0000`;
}

function getKeyEpoch(key: string): number {
  return keyEpochs.get(key) ?? keyEpochFloor;
}

function bumpKeyEpoch(key: string): void {
  keyEpochs.delete(key);
  keyEpochs.set(key, ++epochSeq);
  if (keyEpochs.size > MOBILE_EPOCH_TABLE_MAX_KEYS) {
    const oldest = keyEpochs.entries().next().value;
    if (oldest !== undefined) {
      keyEpochs.delete(oldest[0]);
      if (oldest[1] > keyEpochFloor) keyEpochFloor = oldest[1];
    }
  }
}

function getAgentEpoch(agentKey: string): number {
  return agentEpochs.get(agentKey) ?? agentEpochFloor;
}

function bumpAgentEpoch(agentKey: string): void {
  agentEpochs.delete(agentKey);
  agentEpochs.set(agentKey, ++epochSeq);
  if (agentEpochs.size > MOBILE_EPOCH_TABLE_MAX_KEYS) {
    const oldest = agentEpochs.entries().next().value;
    if (oldest !== undefined) {
      agentEpochs.delete(oldest[0]);
      if (oldest[1] > agentEpochFloor) agentEpochFloor = oldest[1];
    }
  }
}

function estimatePayloadBytes(value: unknown, remaining: number, depth = 0): number {
  if (typeof value === "string") return value.length * 2;
  if (value === null || typeof value !== "object") return MOBILE_PRIMITIVE_WEIGHT_BYTES;
  if (depth >= MOBILE_PAYLOAD_MAX_DEPTH) return MOBILE_SESSION_CACHE_MAX_BYTES + 1;
  let bytes = 0;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      bytes += estimatePayloadBytes(value[i], remaining - bytes, depth + 1);
      if (bytes > remaining) break;
    }
    return bytes;
  }
  const obj = value as Record<string, unknown>;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    bytes += key.length * 2 + estimatePayloadBytes(obj[key], remaining - bytes, depth + 1);
    if (bytes > remaining) break;
  }
  return bytes;
}

function eventPosKey(ev: ConvEvent | undefined): string {
  return typeof ev?.pos === "string" ? ev.pos.trim() : "";
}

/**
 * Slices the tail of `events` to at most `maxCount` items (unless a single shared-`pos` step
 * spans the entire suffix) WITHOUT splitting multi-event steps sharing the same `pos`.
 */
export function sliceTailAtPosBoundary(events: readonly ConvEvent[], maxCount: number): ConvEvent[] {
  const limit = Math.max(1, Math.floor(maxCount));
  if (events.length <= limit) return events.slice();
  let start = events.length - limit;
  const boundaryPos = eventPosKey(events[start]);
  if (boundaryPos && eventPosKey(events[start - 1]) === boundaryPos) {
    let forward = start;
    while (forward < events.length && eventPosKey(events[forward]) === boundaryPos) {
      forward += 1;
    }
    if (forward < events.length) {
      start = forward;
    } else {
      let backward = start;
      while (backward > 0 && eventPosKey(events[backward - 1]) === boundaryPos) {
        backward -= 1;
      }
      start = backward;
    }
  }
  return events.slice(start);
}

function enforceBudget(): void {
  let totalBytes = 0;
  for (const entry of cache.values()) totalBytes += entryBytes.get(entry) ?? 0;
  while (cache.size > MOBILE_SESSION_CACHE_MAX_SESSIONS || totalBytes > MOBILE_SESSION_CACHE_MAX_BYTES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestEntry = cache.get(oldestKey);
    if (oldestEntry) totalBytes -= entryBytes.get(oldestEntry) ?? 0;
    cache.delete(oldestKey);
  }
}

/**
 * Synchronously reads cached events for `(agentKey, sub, sessionKey)` and refreshes LRU recency.
 * When `sessionKey` is omitted/empty for main chat (`!sub`), also returns the newest non-invalidated
 * entry for `agentKey` so press-in prefetches hydrate immediately even before `agent.sessionKey` arrives.
 */
export function getCachedMobileSessionEvents(
  agentKey: string,
  sub?: string | null,
  sessionKey?: string | null,
  serverUrl?: string | null,
): CachedMobileSessionEntry | null {
  const ak = normPart(agentKey);
  if (!ak) return null;
  const scope = resolveScope(serverUrl);
  const subNorm = normPart(sub);
  const skNorm = normPart(sessionKey);
  const exactKey = `${scope}\u0000${ak}\u0000${subNorm}\u0000${skNorm}`;
  const exact = cache.get(exactKey);
  if (exact) {
    cache.delete(exactKey);
    cache.set(exactKey, exact);
    return exact;
  }
  if (!skNorm && !subNorm) {
    const prefix = `${scope}\u0000${ak}\u0000\u0000`;
    let bestKey: string | null = null;
    let bestEntry: CachedMobileSessionEntry | null = null;
    for (const [k, entry] of cache) {
      if (k.startsWith(prefix) && (!bestEntry || entry.updatedAt >= bestEntry.updatedAt)) {
        bestKey = k;
        bestEntry = entry;
      }
    }
    if (bestKey && bestEntry) {
      cache.delete(bestKey);
      cache.set(bestKey, bestEntry);
      return bestEntry;
    }
  }
  return null;
}

/** Writes or updates cached session events, preserving `pos` boundaries and bounding LRU count & bytes. */
export function setCachedMobileSessionEvents(
  agentKey: string,
  sub: string | null | undefined,
  sessionKey: string | null | undefined,
  events: readonly ConvEvent[],
  olderCursor?: string | null,
  opts?: { more?: boolean; nowMs?: number; serverUrl?: string | null },
): void {
  const key = makeCacheKey(agentKey, sub, sessionKey, opts?.serverUrl);
  if (!key) return;
  const prev = cache.get(key);
  const clamped = sliceTailAtPosBoundary(events, MOBILE_SESSION_CACHE_MAX_EVENTS);
  let resolvedCursor: string | null = olderCursor !== undefined ? olderCursor : (prev?.olderCursor ?? null);
  let resolvedMore = opts?.more ?? prev?.more ?? Boolean(resolvedCursor);
  if (events.length > clamped.length) {
    const firstPos = eventPosKey(clamped[0]);
    if (firstPos) {
      resolvedCursor = firstPos;
      resolvedMore = true;
    }
  }
  const bytes = estimatePayloadBytes(clamped, MOBILE_SESSION_CACHE_MAX_BYTES);
  cache.delete(key);
  bumpKeyEpoch(key);
  if (bytes > MOBILE_SESSION_CACHE_MAX_BYTES) {
    enforceBudget();
    return;
  }
  const entry: CachedMobileSessionEntry = {
    agentKey: normPart(agentKey),
    sub: normPart(sub) || null,
    sessionKey: normPart(sessionKey) || null,
    events: clamped,
    olderCursor: resolvedCursor,
    more: resolvedMore,
    updatedAt: opts?.nowMs ?? Date.now(),
  };
  entryBytes.set(entry, bytes);
  cache.set(key, entry);
  enforceBudget();
}

/**
 * Invalidates cached entries and bumps generation epochs so any in-flight prefetch started before
 * `/clear`, `session_replace`, or `not_found` wipe is discarded instead of resurrecting stale history.
 */
export function invalidateMobileSessionCache(
  agentKey: string,
  sub?: string | null,
  sessionKey?: string | null,
  serverUrl?: string | null,
): void {
  const ak = normPart(agentKey);
  if (!ak) return;
  const scope = resolveScope(serverUrl);
  const skNorm = normPart(sessionKey);
  if (skNorm) {
    const key = makeCacheKey(ak, sub, skNorm, scope);
    if (key) {
      cache.delete(key);
      recentPrefetchAt.delete(key);
      bumpKeyEpoch(key);
    }
    return;
  }
  bumpAgentEpoch(`${scope}\u0000${ak}`);
  const prefix = sub !== undefined ? makeAgentPrefix(ak, sub, scope) : `${scope}\u0000${ak}\u0000`;
  if (!prefix) return;
  for (const k of [...cache.keys()]) {
    if (k.startsWith(prefix)) {
      cache.delete(k);
      bumpKeyEpoch(k);
    }
  }
  for (const k of [...keyEpochs.keys()]) {
    if (k.startsWith(prefix)) bumpKeyEpoch(k);
  }
  for (const k of [...recentPrefetchAt.keys()]) {
    if (k.startsWith(prefix)) recentPrefetchAt.delete(k);
  }
}

export function clearMobileSessionEventsCache(): void {
  cache.clear();
  keyEpochs.clear();
  agentEpochs.clear();
  inflightPrefetches.clear();
  recentPrefetchAt.clear();
  activePrefetchCount = 0;
  keyEpochFloor = 0;
  agentEpochFloor = 0;
  globalEpoch += 1;
}

export function getMobileSessionEventsCacheStats(): {
  sessions: number;
  totalEvents: number;
  totalBytes: number;
  activePrefetches: number;
} {
  let totalEvents = 0;
  let totalBytes = 0;
  for (const entry of cache.values()) {
    totalEvents += entry.events.length;
    totalBytes += entryBytes.get(entry) ?? 0;
  }
  return {
    sessions: cache.size,
    totalEvents,
    totalBytes,
    activePrefetches: activePrefetchCount,
  };
}

export function setMobileSessionEventsFetcherForTest(fetcher: MobileSessionEventsFetcher | null): void {
  customFetcher = fetcher;
}

async function defaultFetchSessionEvents(
  deviceId: string,
  params: { agent: string; sub?: string; limit: number },
): Promise<MobileSessionEventsPage> {
  if (customFetcher) return customFetcher(deviceId, params);
  const relay = await import("./relay");
  return relay.call(deviceId, "session.events", params);
}

/**
 * Speculative press-in prefetcher (`onPressIn` on `AgentRow`).
 * Deduplicates concurrent requests per key, enforces `MOBILE_SESSION_PREFETCH_CONCURRENCY <= 2`,
 * honors `MOBILE_SESSION_PREFETCH_TTL_MS = 20_000`, and fences writes with invalidation epochs.
 */
export function prefetchMobileSessionEvents(
  deviceId: string,
  agentKey: string,
  sessionKey?: string | null,
  opts?: {
    sub?: string;
    fetcher?: MobileSessionEventsFetcher;
    nowMs?: () => number;
  },
): Promise<boolean> {
  const ak = normPart(agentKey);
  const did = normPart(deviceId);
  const subNorm = normPart(opts?.sub);
  const skNorm = normPart(sessionKey);
  if (!ak || !did) return Promise.resolve(false);
  const scope = resolveScope();
  const key = `${scope}\u0000${ak}\u0000${subNorm}\u0000${skNorm}`;
  const agentEpochKey = `${scope}\u0000${ak}`;
  const nowFn = opts?.nowMs ?? Date.now;
  const now = nowFn();

  const existingInflight = inflightPrefetches.get(key);
  if (existingInflight) return existingInflight;

  const cached = getCachedMobileSessionEvents(ak, subNorm || null, skNorm || null, scope);
  if (cached && now - cached.updatedAt < MOBILE_SESSION_PREFETCH_TTL_MS) {
    return Promise.resolve(false);
  }
  const lastTry = recentPrefetchAt.get(key);
  if (lastTry !== undefined && now - lastTry < MOBILE_SESSION_PREFETCH_TTL_MS) {
    return Promise.resolve(false);
  }
  if (activePrefetchCount >= MOBILE_SESSION_PREFETCH_CONCURRENCY) {
    return Promise.resolve(false);
  }

  const startGlobalEpoch = globalEpoch;
  const startAgentEpoch = getAgentEpoch(agentEpochKey);
  const startKeyEpoch = getKeyEpoch(key);
  recentPrefetchAt.set(key, now);
  activePrefetchCount += 1;

  const fetchImpl = opts?.fetcher ?? defaultFetchSessionEvents;
  const task = fetchImpl(did, {
    agent: ak,
    ...(subNorm ? { sub: subNorm } : {}),
    limit: MOBILE_FAST_INITIAL_EVENTS_LIMIT,
  })
    .then((res) => {
      if (
        globalEpoch !== startGlobalEpoch ||
        getAgentEpoch(agentEpochKey) !== startAgentEpoch ||
        getKeyEpoch(key) !== startKeyEpoch
      ) {
        return false;
      }
      const resEvents = Array.isArray(res?.events) ? res.events : [];
      if (resEvents.length === 0) return false;
      const resSk = normPart(res.sessionKey) || skNorm || null;
      const nextCursor =
        res.more === true
          ? normPart(res.nextBefore) || eventPosKey(resEvents[0]) || null
          : null;
      const completedAt = nowFn();
      setCachedMobileSessionEvents(ak, subNorm || null, resSk, resEvents, nextCursor, {
        more: Boolean(res.more),
        nowMs: completedAt,
        serverUrl: scope,
      });
      if (resSk && !skNorm) {
        recentPrefetchAt.set(`${scope}\u0000${ak}\u0000${subNorm}\u0000${resSk}`, completedAt);
      }
      return true;
    })
    .catch(() => false)
    .finally(() => {
      activePrefetchCount = Math.max(0, activePrefetchCount - 1);
      if (inflightPrefetches.get(key) === task) {
        inflightPrefetches.delete(key);
      }
    });

  inflightPrefetches.set(key, task);
  return task;
}
