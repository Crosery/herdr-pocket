/**
 * Bounded LRU Stale-While-Revalidate (SWR) cache & hover prefetcher for Agent ChatUI `session.events`.
 *
 * Eliminates the blank loading wait when clicking an Agent's ChatUI tab or sidebar item:
 * - Hydrates `AgentDetailPanel` synchronously on Frame 0 (0ms blank spinner) while live stream + RPC revalidate.
 * - Bounds both session count and payload size; never splits a step to meet the byte budget.
 * - Hover-intent prefetcher deduplicates concurrent requests and caps background concurrency to <= 2.
 */

import type { ConvEvent } from "@herdr-pocket/protocol";

export const MAX_CACHED_SESSIONS = 48;
export const MAX_CACHED_EVENTS_PER_SESSION = 160;
export const MAX_BACKGROUND_CACHED_SESSIONS = 12;
export const PREFETCH_CONCURRENCY = 2;
export const PREFETCH_TTL_MS = 20_000;
export const INITIAL_EVENTS_FETCH_LIMIT = 200;
export const INITIAL_LOADING_REVEAL_DELAY_MS = 180;
const SWR_REVALIDATE_MIN_LIMIT = 80;

/**
 * Picks the initial `session.events` RPC window and replace policy on mount / session switch:
 * - On an SWR cache hit for the same session (`hydratedFromSwr && !sessionSwitched`), matches the
 *   hydrated tail length (clamped to `[80, MAX_CACHED_EVENTS_PER_SESSION]`) and merges instead of
 *   forcing a 200-event full replacement so unchanged sessions perform zero re-folds and zero scroll jumps.
 * - On cold loads or genuine session switches, fetches the full `INITIAL_EVENTS_FETCH_LIMIT` (200) window.
 */
export function resolveInitialSessionFetchOptions(input: {
  sessionSwitched: boolean;
  hydratedFromSwr: boolean;
  cachedEventCount: number;
}): { limit: number; forceReplace: boolean } {
  if (input.hydratedFromSwr && !input.sessionSwitched && input.cachedEventCount > 0) {
    return {
      limit: Math.min(MAX_CACHED_EVENTS_PER_SESSION, Math.max(SWR_REVALIDATE_MIN_LIMIT, input.cachedEventCount)),
      forceReplace: false,
    };
  }
  return {
    limit: INITIAL_EVENTS_FETCH_LIMIT,
    forceReplace: input.sessionSwitched,
  };
}

export interface CachedSessionEntry {
  agentKey: string;
  sessionKey: string;
  events: ConvEvent[];
  olderCursor: string | null;
  updatedAt: number;
}

// Allow up to 1/8 of the smallest configurable 512 MiB warning level for warm history.
// Estimate UTF-16 payloads directly; serializing tool results here would duplicate them.
const HISTORY_BYTES = 64 * 1024 ** 2;
const BACKGROUND_HISTORY_BYTES = HISTORY_BYTES * MAX_BACKGROUND_CACHED_SESSIONS / MAX_CACHED_SESSIONS;
const cache = new Map<string, CachedSessionEntry>();
const weights = new WeakMap<CachedSessionEntry, number>();

function payloadBytes(value: unknown, remaining: number, depth = 0): number {
  if (typeof value === "string") return value.length * 2;
  if (value === null || typeof value !== "object") return 8;
  // Inputs are decoded JSON. Do not cache pathological depth or circular inputs.
  if (depth >= 32) return HISTORY_BYTES + 1;
  let bytes = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    bytes += key.length * 2 + payloadBytes((value as Record<string, unknown>)[key], remaining - bytes, depth + 1);
    if (bytes > remaining) break;
  }
  return bytes;
}
const sessionEpochs = new Map<string, number>();
const agentEpochs = new Map<string, number>();
let globalEpoch = 0;
let epochSeq = 0;
let keyEvictedFloor = 0;
let agentEvictedFloor = 0;

function getKeyEpoch(key: string): number {
  return sessionEpochs.get(key) ?? keyEvictedFloor;
}

function bumpKeyEpoch(key: string): void {
  sessionEpochs.delete(key);
  sessionEpochs.set(key, ++epochSeq);
  if (sessionEpochs.size > 256) {
    const oldest = sessionEpochs.entries().next().value;
    if (oldest !== undefined) {
      sessionEpochs.delete(oldest[0]);
      if (oldest[1] > keyEvictedFloor) keyEvictedFloor = oldest[1];
    }
  }
}

function getAgentEpoch(agentKey: string): number {
  return agentEpochs.get(agentKey) ?? agentEvictedFloor;
}

function bumpAgentEpoch(agentKey: string): void {
  agentEpochs.delete(agentKey);
  agentEpochs.set(agentKey, ++epochSeq);
  if (agentEpochs.size > 256) {
    const oldest = agentEpochs.entries().next().value;
    if (oldest !== undefined) {
      agentEpochs.delete(oldest[0]);
      if (oldest[1] > agentEvictedFloor) agentEvictedFloor = oldest[1];
    }
  }
}

function cacheKey(agentKey: string, sessionKey: string | null | undefined): string | null {
  const ak = agentKey.trim();
  const sk = typeof sessionKey === "string" ? sessionKey.trim() : "";
  if (!ak || !sk) return null;
  return `${ak}\u0000${sk}`;
}

function eventPosKey(ev: ConvEvent | undefined): string {
  return typeof ev?.pos === "string" ? ev.pos.trim() : "";
}

/**
 * Slices the tail of `events` to at most `maxCount` items (unless a single shared-`pos` Uniflo step
 * fills the entire suffix) WITHOUT cutting inside a multi-event step sharing the same `pos`.
 *
 * Uniflo `/events?before=<pos>` uses strict `<`, so cutting mid-step and setting
 * `olderCursor = clamped[0].pos` permanently loses trimmed siblings sharing that `pos`.
 */
export function sliceTailAtPosBoundary(events: readonly ConvEvent[], maxCount: number): ConvEvent[] {
  const limit = Math.max(1, Math.floor(maxCount));
  if (events.length <= limit) {
    return events.slice();
  }
  let start = events.length - limit;
  const boundaryPos = eventPosKey(events[start]);
  if (boundaryPos && eventPosKey(events[start - 1]) === boundaryPos) {
    // Prefer advancing past the partial shared-`pos` step so all its siblings stay on the
    // dropped side and remain strictly `< newFirst.pos` when scrolling up.
    let forward = start;
    while (forward < events.length && eventPosKey(events[forward]) === boundaryPos) {
      forward += 1;
    }
    if (forward < events.length) {
      start = forward;
    } else {
      // Entire suffix shares one `pos` — step backward to include the full step without loss.
      let backward = start;
      while (backward > 0 && eventPosKey(events[backward - 1]) === boundaryPos) {
        backward -= 1;
      }
      start = backward;
    }
  }
  return events.slice(start);
}

function clampEvents(events: readonly ConvEvent[]): ConvEvent[] {
  return sliceTailAtPosBoundary(events, MAX_CACHED_EVENTS_PER_SESSION);
}

function enforceCap(limit: number, budget = HISTORY_BYTES): void {
  // At most 48 entries. Derive totals from live entries so invalidation and replacement cannot drift.
  let bytes = 0;
  for (const entry of cache.values()) bytes += weights.get(entry) ?? 0;
  while (cache.size > limit || bytes > budget) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    bytes -= weights.get(cache.get(oldest)!) ?? 0;
    cache.delete(oldest);
  }
}

/** Synchronously reads cached events for `(agentKey, sessionKey)` and refreshes its LRU position. */
export function getCachedSessionEvents(
  agentKey: string,
  sessionKey: string | null | undefined,
): CachedSessionEntry | null {
  const key = cacheKey(agentKey, sessionKey);
  if (!key) return null;
  const hit = cache.get(key);
  if (!hit) return null;
  // Touch LRU recency in O(1)
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

const agentSessionKeys = new Map<string, string>();
const MAX_KNOWN_AGENT_SESSIONS = 256;

export function recordAgentSessionKey(agentKey: string, sessionKey: string | null | undefined): void {
  const ak = agentKey.trim();
  const sk = typeof sessionKey === "string" ? sessionKey.trim() : "";
  if (!ak || !sk) return;
  agentSessionKeys.delete(ak);
  agentSessionKeys.set(ak, sk);
  while (agentSessionKeys.size > MAX_KNOWN_AGENT_SESSIONS) {
    const oldest = agentSessionKeys.keys().next().value;
    if (oldest === undefined) break;
    agentSessionKeys.delete(oldest);
  }
}

export function getKnownAgentSessionKey(agentKey: string): string | null {
  const ak = agentKey.trim();
  return ak ? (agentSessionKeys.get(ak) ?? null) : null;
}

/** Writes or updates cached events for `(agentKey, sessionKey)`, capping tail size and LRU capacity. */
export function setCachedSessionEvents(
  agentKey: string,
  sessionKey: string | null | undefined,
  events: readonly ConvEvent[],
  olderCursor?: string | null,
  now = Date.now(),
): void {
  const key = cacheKey(agentKey, sessionKey);
  if (!key) return;
  recordAgentSessionKey(agentKey, sessionKey);
  const prev = cache.get(key);
  const clamped = clampEvents(events);
  let resolvedCursor: string | null = olderCursor !== undefined ? olderCursor : (prev?.olderCursor ?? null);
  if (events.length > clamped.length) {
    // When tail-clamping drops the oldest events, advance olderCursor to the oldest retained
    // event's `pos` so SWR hydration never loses the trimmed prefix or stays stuck at `null`.
    const firstPos = typeof clamped[0]?.pos === "string" ? clamped[0].pos.trim() : "";
    if (firstPos) {
      resolvedCursor = firstPos;
    }
  }
  const entry: CachedSessionEntry = {
    agentKey: agentKey.trim(),
    sessionKey: (sessionKey ?? "").trim(),
    events: clamped,
    olderCursor: resolvedCursor,
    updatedAt: now,
  };
  cache.delete(key);
  bumpKeyEpoch(key);
  const bytes = payloadBytes(clamped, HISTORY_BYTES);
  if (bytes > HISTORY_BYTES) return;
  weights.set(entry, bytes);
  cache.set(key, entry);
  enforceCap(MAX_CACHED_SESSIONS);
}

/** Removes one session entry (or all entries for `agentKey` when `sessionKey` is omitted). */
export function invalidateCachedSession(agentKey: string, sessionKey?: string | null): void {
  const ak = agentKey.trim();
  if (!ak) return;
  if (sessionKey) {
    const key = cacheKey(ak, sessionKey);
    if (key) {
      cache.delete(key);
      bumpKeyEpoch(key);
    }
    if (agentSessionKeys.get(ak) === sessionKey.trim()) agentSessionKeys.delete(ak);
    invalidateCachedOlderPages(sessionKey);
    return;
  }
  agentSessionKeys.delete(ak);
  // Always bump per-agent epoch even on cold cache so in-flight prefetches for `ak` are invalidated.
  bumpAgentEpoch(ak);
  const prefix = `${ak}\u0000`;
  for (const k of [...cache.keys()]) {
    if (k.startsWith(prefix)) {
      cache.delete(k);
      bumpKeyEpoch(k);
    }
  }
  for (const k of [...sessionEpochs.keys()]) {
    if (k.startsWith(prefix)) bumpKeyEpoch(k);
  }
}

/** Trims older LRU entries when the desktop window is hidden/minimized to minimize RAM footprint. */
export function trimSessionEventsCacheForBackground(maxKeep = MAX_BACKGROUND_CACHED_SESSIONS): number {
  const before = cache.size;
  enforceCap(Math.max(0, maxKeep), BACKGROUND_HISTORY_BYTES);
  return Math.max(0, before - cache.size);
}

export function clearSessionEventsCache(): void {
  cache.clear();
  sessionEpochs.clear();
  agentEpochs.clear();
  keyEvictedFloor = 0;
  agentEvictedFloor = 0;
  globalEpoch += 1;
  agentSessionKeys.clear();
  olderPageCache.clear();
  olderPageInflight.clear();
  olderPageQueue.length = 0;
  olderPageActive = 0;
}

export function getSessionEventsCacheStats(): { sessions: number; totalEvents: number } {
  let totalEvents = 0;
  for (const entry of cache.values()) {
    totalEvents += entry.events.length;
  }
  return { sessions: cache.size, totalEvents };
}

/** Snapshot of all cached session event arrays for synchronous in-memory Palette content search. */
export function listCachedSessionEvents(): CachedSessionEntry[] {
  return Array.from(cache.values());
}

export interface TermToChatPrewarmInput {
  activeMode: "chat" | "term";
  visible: boolean;
  isShell: boolean;
  exitedToShell: boolean;
  sessionKey: string | null | undefined;
  hostSources?: readonly string[];
  hasCached: boolean;
}

/** True when viewing a non-shell agent in Terminal mode should silently pre-warm `session.events` for 0ms `term -> chat`. */
export function shouldPrewarmTermToChat(input: TermToChatPrewarmInput): boolean {
  if (!input.visible || input.activeMode !== "term") return false;
  if (input.isShell || input.exitedToShell) return false;
  if (!input.sessionKey || !input.sessionKey.trim()) return false;
  if (input.hostSources && input.hostSources.length > 0 && !input.hostSources.includes("uniflo")) {
    return false;
  }
  return !input.hasCached;
}

export interface ChatLoadPlanInput {
  sessionStreamPaused: boolean;
  isShell: boolean;
  exitedToShell: boolean;
  sessionKey: string | null | undefined;
  hostSources?: readonly string[];
  hasCachedEvents: boolean;
  currentEventsLen: number;
}

export interface ChatLoadPlan {
  hydrateFromCache: boolean;
  triggerOnDemandBind: boolean;
  unifloOffline: boolean;
}

/**
 * Computes the ChatUI load strategy when entering or refreshing Chat mode:
 * - Always hydrates synchronously from SWR cache whenever `currentEventsLen === 0` (including first `term -> chat` flip!).
 * - When `sessionKey` is missing on a non-shell agent:
 *   - If host explicitly reports `sources` without `"uniflo"`, surfaces `unifloOffline` immediately instead of hanging 20s.
 *   - Otherwise triggers immediate on-demand `session.events` RPC (which drives hostd's `sessionOf()` bind).
 */
export function resolveChatLoadPlan(input: ChatLoadPlanInput): ChatLoadPlan {
  if (input.sessionStreamPaused) {
    return { hydrateFromCache: false, triggerOnDemandBind: false, unifloOffline: false };
  }
  const hasSessionKey = Boolean(input.sessionKey && input.sessionKey.trim());
  const unifloExplicitlyOffline = Boolean(
    !input.isShell &&
      !input.exitedToShell &&
      input.hostSources &&
      input.hostSources.length > 0 &&
      !input.hostSources.includes("uniflo"),
  );
  const hydrateFromCache = hasSessionKey && input.hasCachedEvents && input.currentEventsLen === 0;
  const triggerOnDemandBind =
    !hasSessionKey && !input.isShell && !input.exitedToShell && !unifloExplicitlyOffline;
  return {
    hydrateFromCache,
    triggerOnDemandBind,
    unifloOffline: unifloExplicitlyOffline && !hasSessionKey,
  };
}

export type ChatEmptyNoticeKind =
  | "none"
  | "uniflo_offline"
  | "loading_history"
  | "binding_session"
  | "session_unbound"
  | "session_ended"
  | "empty";

export interface ChatEmptyNoticeInput {
  hasAnyRenderedRows: boolean;
  isPlainShellChat: boolean;
  activeSub: boolean;
  sessionEnded: boolean;
  exitedToShell: boolean;
  isShell?: boolean;
  sessionKey: string | null | undefined;
  hostSources?: readonly string[];
  isInitialLoading: boolean;
  isBindingSession: boolean;
  agentStatus: string | undefined;
  awaitingReply: boolean;
  hasSending: boolean;
  /** A prompt or turn on the host, never a local draft. Unknown for legacy callers. */
  hasHistory?: boolean;
  bindFailed?: boolean;
}

/**
 * True when an agent TUI is actively running (`working` or `blocked`) and has NOT
 * crashed or exited to a bare shell — crash/ended notices must never be shown for it.
 */
export function isLiveBusyAgent(input: {
  exitedToShell: boolean;
  isShell: boolean;
  agentStatus: string | undefined;
}): boolean {
  return (
    !input.exitedToShell &&
    !input.isShell &&
    (input.agentStatus === "working" || input.agentStatus === "blocked")
  );
}

export interface SessionNotFoundVerdict {
  shouldWipeSession: boolean;
  setSessionEnded: boolean;
  showBindingHint: boolean;
}

/**
 * Determines how ChatUI handles a `not_found` error on the live `session` stream.
 * Only truly exited/shell terminals (`exitedToShell || isShell`) wipe rendered history and
 * enter crash/ended recovery; live non-shell TUIs preserve rendered history and rebind/poll.
 */
export function resolveSessionNotFoundVerdict(input: {
  exitedToShell: boolean;
  isShell: boolean;
  renderedEventsCount: number;
  recentClear: boolean;
}): SessionNotFoundVerdict {
  if (!input.exitedToShell && !input.isShell) {
    return {
      shouldWipeSession: false,
      setSessionEnded: false,
      showBindingHint: input.renderedEventsCount === 0,
    };
  }
  return {
    shouldWipeSession: true,
    setSessionEnded: !input.recentClear,
    showBindingHint: false,
  };
}

/**
 * Classifies what notice should appear when the ChatUI timeline has zero rendered rows,
 * eliminating the silent 21s blank white canvas when switching `Terminal -> ChatUI` on a working agent.
 */
export function classifyChatEmptyNotice(input: ChatEmptyNoticeInput): ChatEmptyNoticeKind {
  if (input.hasAnyRenderedRows) return "none";
  if (input.activeSub) {
    return input.isInitialLoading ? "loading_history" : "empty";
  }
  const isShell = input.isShell ?? input.isPlainShellChat;
  const liveBusy = isLiveBusyAgent({
    exitedToShell: input.exitedToShell,
    isShell,
    agentStatus: input.agentStatus,
  });
  if ((input.sessionEnded && !liveBusy) || (input.exitedToShell && !input.sessionKey)) {
    return "session_ended";
  }
  const unbound = !input.isPlainShellChat && !isShell && !input.sessionKey;
  if (unbound && input.hostSources?.length && !input.hostSources.includes("uniflo")) return "uniflo_offline";
  if (unbound && input.bindFailed) return "session_unbound";
  // A new session may not exist until the first send. Progress already has its own live row.
  if (input.hasHistory === false || input.awaitingReply || input.hasSending) return "none";
  if (liveBusy && input.hasHistory !== undefined) return "none";
  if (unbound) {
    return input.isBindingSession || input.isInitialLoading || liveBusy ? "binding_session" : "session_unbound";
  }
  if (input.isInitialLoading) {
    return "loading_history";
  }
  if (input.agentStatus === "working") {
    return "none";
  }
  return "empty";
}

export type SessionEventsFetcher = (
  deviceId: string,
  agentKey: string,
  limit: number,
) => Promise<{
  sessionKey?: string | null;
  events: ConvEvent[];
  more?: boolean;
  nextBefore?: string | null;
}>;

export interface SessionPrefetcher {
  prefetch: (deviceId: string, agentKey: string, sessionKey: string | null | undefined) => Promise<void>;
  scheduleHover: (deviceId: string, agentKey: string, sessionKey: string | null | undefined, delayMs?: number) => void;
  cancelHover: () => void;
}

/**
 * Creates a bounded, deduplicated session prefetcher (`max 2` concurrent requests, 20s freshness TTL).
 */
export function createSessionPrefetcher(
  fetcher: SessionEventsFetcher,
  opts?: {
    concurrency?: number;
    ttlMs?: number;
    limit?: number;
    now?: () => number;
  },
): SessionPrefetcher {
  const concurrency = Math.max(1, opts?.concurrency ?? PREFETCH_CONCURRENCY);
  const ttlMs = Math.max(1_000, opts?.ttlMs ?? PREFETCH_TTL_MS);
  const limit = Math.max(20, opts?.limit ?? 120);
  const nowFn = opts?.now ?? Date.now;

  const inflight = new Map<string, Promise<void>>();
  const queue: Array<() => void> = [];
  let active = 0;
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;

  const drain = () => {
    while (active < concurrency && queue.length > 0) {
      const next = queue.shift();
      next?.();
    }
  };

  const isFresh = (key: string) => {
    const entry = cache.get(key);
    return entry && entry.events.length > 0 && nowFn() - entry.updatedAt < ttlMs;
  };

  const prefetch = (
    deviceId: string,
    agentKey: string,
    sessionKey: string | null | undefined,
  ): Promise<void> => {
    const key = cacheKey(agentKey, sessionKey);
    if (!deviceId || !key) return Promise.resolve();
    if (isFresh(key)) return Promise.resolve();
    const pending = inflight.get(key);
    if (pending) return pending;

    const ak = agentKey.trim();
    const startGlobalEpoch = globalEpoch;
    const startAgentEpoch = getAgentEpoch(ak);
    const startKeyEpoch = getKeyEpoch(key);
    const startSeq = epochSeq;

    const task = new Promise<void>((resolve) => {
      const run = () => {
        active += 1;
        void fetcher(deviceId, agentKey, limit)
          .then((res) => {
            if (
              globalEpoch !== startGlobalEpoch ||
              getAgentEpoch(ak) !== startAgentEpoch ||
              getKeyEpoch(key) !== startKeyEpoch
            ) {
              // Live stream updated, invalidated, or cleared this session while prefetch was in-flight: never clobber!
              return;
            }
            if (!res || !Array.isArray(res.events)) return;
            const resolvedSession =
              typeof res.sessionKey === "string" && res.sessionKey.trim()
                ? res.sessionKey.trim()
                : (sessionKey ?? "").trim();
            if (!resolvedSession) return;
            const resolvedKey = cacheKey(agentKey, resolvedSession);
            if (
              resolvedKey &&
              resolvedKey !== key &&
              (cache.has(resolvedKey) || sessionEpochs.has(resolvedKey) || getKeyEpoch(resolvedKey) > startSeq)
            ) {
              // Never compare another session's epoch against `startKeyEpoch` of `key`:
              // refuse to clobber any already-cached, previously-touched, or in-flight-updated `resolvedKey`.
              return;
            }
            const olderCursor =
              res.more && typeof res.nextBefore === "string" && res.nextBefore.trim()
                ? res.nextBefore.trim()
                : null;
            setCachedSessionEvents(agentKey, resolvedSession, res.events, olderCursor, nowFn());
          })
          .catch(() => {
            // Best-effort speculative prefetch: failures are silently ignored.
          })
          .finally(() => {
            active = Math.max(0, active - 1);
            if (inflight.get(key) === task) inflight.delete(key);
            resolve();
            drain();
          });
      };
      if (active < concurrency) {
        run();
      } else {
        queue.push(() => {
          // Live data may have arrived while waiting. The drain loop owns the next slot.
          if (isFresh(key)) {
            inflight.delete(key);
            resolve();
            return;
          }
          run();
        });
      }
    });

    inflight.set(key, task);
    return task;
  };

  const cancelHover = () => {
    if (hoverTimer !== null) {
      clearTimeout(hoverTimer);
      hoverTimer = null;
    }
  };

  const scheduleHover = (
    deviceId: string,
    agentKey: string,
    sessionKey: string | null | undefined,
    delayMs = 65,
  ) => {
    cancelHover();
    if (!deviceId || !sessionKey) return;
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      void prefetch(deviceId, agentKey, sessionKey);
    }, delayMs);
  };

  return { prefetch, scheduleHover, cancelHover };
}

/** Bounded LRU cache & single-flight low-priority prefetcher for immutable paginated older pages (`(sessionKey, beforeCursor)`). */
export const MAX_PREFETCHED_OLDER_PAGES = 32;
const OLDER_PAGE_PREFETCH_CONCURRENCY = 1;

export interface CachedOlderSessionPage {
  sessionKey: string;
  beforeCursor: string;
  events: ConvEvent[];
  more: boolean;
  nextBefore: string | null;
  cachedAt: number;
}

export type OlderPageFetcher = () => Promise<{ sessionKey?: string | null; events: ConvEvent[]; more?: boolean; nextBefore?: string | null }>;

const olderPageCache = new Map<string, CachedOlderSessionPage>();
const olderPageInflight = new Map<string, Promise<CachedOlderSessionPage | null>>();
const olderPageQueue: Array<() => void> = [];
let olderPageActive = 0;

function olderPageKey(sessionKey: string | null | undefined, beforeCursor: string | null | undefined): string | null {
  const sk = typeof sessionKey === "string" ? sessionKey.trim() : "";
  const cur = typeof beforeCursor === "string" ? beforeCursor.trim() : "";
  return sk && cur ? `${sk}\u0000${cur}` : null;
}

function drainOlderPagePrefetchQueue(): void {
  while (olderPageActive < OLDER_PAGE_PREFETCH_CONCURRENCY && olderPageQueue.length > 0) olderPageQueue.shift()?.();
}

export function getCachedOlderSessionPage(sessionKey: string | null | undefined, beforeCursor: string | null | undefined): CachedOlderSessionPage | null {
  const key = olderPageKey(sessionKey, beforeCursor);
  if (!key) return null;
  const hit = olderPageCache.get(key);
  if (!hit) return null;
  olderPageCache.delete(key);
  olderPageCache.set(key, hit);
  return hit;
}

export function setCachedOlderSessionPage(
  sessionKey: string | null | undefined,
  beforeCursor: string | null | undefined,
  page: { events: readonly ConvEvent[]; more: boolean; nextBefore: string | null },
  now = Date.now(),
): CachedOlderSessionPage | null {
  const key = olderPageKey(sessionKey, beforeCursor);
  if (!key) return null;
  const sk = sessionKey!.trim(), cur = beforeCursor!.trim();
  const nextBefore = page.more && typeof page.nextBefore === "string" && page.nextBefore.trim() && page.nextBefore.trim() !== cur ? page.nextBefore.trim() : null;
  const entry: CachedOlderSessionPage = { sessionKey: sk, beforeCursor: cur, events: page.events.slice(), more: Boolean(page.more && nextBefore), nextBefore, cachedAt: now };
  olderPageCache.delete(key);
  olderPageCache.set(key, entry);
  while (olderPageCache.size > MAX_PREFETCHED_OLDER_PAGES) {
    const oldest = olderPageCache.keys().next().value;
    if (oldest === undefined) break;
    olderPageCache.delete(oldest);
  }
  return entry;
}

export function invalidateCachedOlderPages(sessionKey?: string | null): void {
  const sk = typeof sessionKey === "string" ? sessionKey.trim() : "";
  if (!sk) { olderPageCache.clear(); return; }
  const prefix = `${sk}\u0000`;
  for (const k of [...olderPageCache.keys()]) if (k.startsWith(prefix)) olderPageCache.delete(k);
}

/** Low-priority, single-flight speculative prefetcher for the adjacent older page (`nextBefore`). */
export function prefetchAdjacentOlderPage(
  sessionKey: string | null | undefined,
  beforeCursor: string | null | undefined,
  fetcher: OlderPageFetcher,
  now = Date.now,
): Promise<CachedOlderSessionPage | null> {
  const key = olderPageKey(sessionKey, beforeCursor);
  if (!key) return Promise.resolve(null);
  const existing = getCachedOlderSessionPage(sessionKey, beforeCursor);
  if (existing) return Promise.resolve(existing);
  const pending = olderPageInflight.get(key);
  if (pending) return pending;
  const startGlobalEpoch = globalEpoch;
  const task = new Promise<CachedOlderSessionPage | null>((resolve) => {
    const run = () => {
      if (globalEpoch !== startGlobalEpoch) {
        if (olderPageInflight.get(key) === task) olderPageInflight.delete(key);
        resolve(null);
        return;
      }
      olderPageActive += 1;
      void fetcher()
        .then((res) => {
          if (globalEpoch !== startGlobalEpoch || !res || !Array.isArray(res.events)) { resolve(null); return; }
          const resolvedSk = typeof res.sessionKey === "string" && res.sessionKey.trim() ? res.sessionKey.trim() : sessionKey!.trim();
          resolve(setCachedOlderSessionPage(resolvedSk, beforeCursor, { events: res.events, more: Boolean(res.more), nextBefore: res.nextBefore ?? null }, now()));
        })
        .catch(() => resolve(null))
        .finally(() => {
          olderPageActive = Math.max(0, olderPageActive - 1);
          if (olderPageInflight.get(key) === task) olderPageInflight.delete(key);
          drainOlderPagePrefetchQueue();
        });
    };
    if (olderPageActive < OLDER_PAGE_PREFETCH_CONCURRENCY) run();
    else olderPageQueue.push(() => {
      const hit = getCachedOlderSessionPage(sessionKey, beforeCursor);
      if (hit) { if (olderPageInflight.get(key) === task) olderPageInflight.delete(key); resolve(hit); return; }
      run();
    });
  });
  olderPageInflight.set(key, task);
  return task;
}

/** Returns a cached older page immediately (0ms), or awaits an in-flight adjacent prefetch for `(sessionKey, beforeCursor)`. */
export async function consumeOrAwaitPrefetchedOlderPage(
  sessionKey: string | null | undefined,
  beforeCursor: string | null | undefined,
): Promise<CachedOlderSessionPage | null> {
  const cached = getCachedOlderSessionPage(sessionKey, beforeCursor);
  if (cached) return cached;
  const key = olderPageKey(sessionKey, beforeCursor);
  return key ? (olderPageInflight.get(key) ?? null) : null;
}
