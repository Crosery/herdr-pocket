import { sliceSessionEventsDelta, type Agent, type ConvEvent, type RpcError, type RpcMethods } from "@herdr-pocket/protocol";
import { isTerminalNotFoundUnifloError, isTransientUnifloEventsError, sliceCachedEventsPage, SessionRevisionMissing, type EventsPageResult } from "./unifloEventsResilience.ts";
import { sessionOwner, type LineageGrant } from "./sessionReadPolicy.ts";
import { measureHostStage } from "./hostStages.ts";
import { SessionProjectedCache, type HotCacheStats } from "./hotReadCache.ts";
import { clampClientTimeoutMs, clampMinVisibleTurns, collectMinVisibleTurnPages } from "./unifloHistoryCoalesce.ts";

export class RpcFailure extends Error {
  code: RpcError["code"];
  constructor(code: RpcError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export type SessionTarget = { agent: Agent; owner: string; key: string; lineage?: LineageGrant };
type Params = RpcMethods["session.events"]["params"];
type Page = RpcMethods["session.events"]["result"];
type Source = {
  target: (agent: string, sub?: string) => Promise<SessionTarget | null>;
  current: (agent: Agent) => Agent;
  revision: (key: string) => number;
  isLive?: () => boolean;
  projectionRevision?: () => number;
  read: (key: string, limit: number, before?: string, opts?: { clientTimeoutMs?: number }) => Promise<EventsPageResult>;
  observe: (owner: Agent, events: ConvEvent[]) => void;
  project: (event: ConvEvent, owner?: Agent) => ConvEvent[];
  missing: (target: SessionTarget) => void;
};

/** A shared upstream failure should be reported once, not once per viewer/poll.
 * The caller still receives a typed failure; never replace a timeout with a blank page. */
export class SessionReadFailure extends RpcFailure {
  duplicate: boolean;
  constructor(cause: unknown, duplicate: boolean) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(/tim(?:ed?\s*out|eout)|abort/i.test(message) ? "timeout" : "offline", message);
    this.duplicate = duplicate;
  }
}

export function requireSessionOwner(target: SessionTarget, current: Agent): void {
  if (target.lineage && !target.lineage()) throw new RpcFailure("conflict", "子会话归属已更改，请重新选择");
  if (sessionOwner(current) !== target.owner) throw new RpcFailure("conflict", "会话已切换，请重新读取");
}

/** Filter before projection (including replace pages). Never turn an entirely
 * misrouted page into a clear, or attach an unverified sibling to this stream. */
export function scopedSessionPage(page: EventsPageResult, belongs: (event: ConvEvent) => boolean): EventsPageResult {
  if (page.events.every(belongs)) return page;
  const events = page.events.filter(belongs);
  if (!events.length) throw new RpcFailure("conflict", "对话内容与会话不一致，请重新读取");
  return { ...page, events };
}

/** Maximum age (ms) an in-flight head read may be joined before a retry supersedes it with a fresh fetch. */
export const SESSION_READ_HEAD_MAX_JOIN_AGE_MS = 8_000;
/** Bounded upstream hops when an entire page is stripped by event cleaning (usage/empty stdout noise) while `more: true`. */
const MAX_EMPTY_FILTERED_PAGE_SKIPS = 8;
/** Maximum revision-advance handoff awaits an older in-flight viewer may follow before surfacing a conflict. */
const MAX_REVISION_SUPERSEDE_HOPS = 8;
/** Cycle-safe pointer-walk limit when skipping directly to the newest linked revision head. */
const MAX_SUPERSEDE_CHAIN_WALK = 64;

interface HeadFlightEntry {
  revision: number;
  projectionRev: number;
  limit: number;
  startedAt: number;
  result: Promise<Page>;
  lineage?: LineageGrant;
  /** Set ONLY when superseded by a newer revision for the exact same owner/session (never on wedged-timeout eviction). */
  supersededBy?: HeadFlightEntry;
  /** Set when a same-revision flight is evicted solely because it exceeded `maxJoinAgeMs`. */
  sameRevEvicted?: boolean;
}

/** Each read is pinned to one process, root and clear generation. Joined viewers
 * share both the HTTP request and expensive projection, but never a page cursor. */
export class SessionRpcReader {
  private readonly source: Source;
  private readonly heads = new Map<string, HeadFlightEntry>();
  private readonly projectedCache: SessionProjectedCache;
  private readonly reported = new WeakSet<object>();
  private readonly maxJoinAgeMs: number;
  private readonly now: () => number;

  constructor(source: Source, opts?: { maxJoinAgeMs?: number; projectedHeadTtlMs?: number; now?: () => number }) {
    this.source = source;
    this.maxJoinAgeMs = opts?.maxJoinAgeMs ?? SESSION_READ_HEAD_MAX_JOIN_AGE_MS;
    this.now = opts?.now ?? Date.now;
    this.projectedCache = new SessionProjectedCache({ now: this.now, liveTtlMs: opts?.projectedHeadTtlMs });
  }

  invalidateProjections(sessionKey?: string): void {
    if (sessionKey) this.projectedCache.invalidateSession(sessionKey);
    else this.projectedCache.clear();
  }

  getHotCacheStats(): HotCacheStats {
    return this.projectedCache.stats();
  }

  private slicePageToLimit(fullPage: Page, limit: number): Page {
    if (fullPage.events.length <= limit) return fullPage;
    const sliced = sliceCachedEventsPage(
      { events: fullPage.events, more: fullPage.more, nextBefore: fullPage.nextBefore ?? null },
      limit,
    );
    return { sessionKey: fullPage.sessionKey, events: sliced.events, more: sliced.more, nextBefore: sliced.nextBefore };
  }

  private async resolveSupersededHead(
    entry: HeadFlightEntry,
    target: SessionTarget,
    limit: number,
  ): Promise<Page | null> {
    let hops = 0;
    let cursor = entry.supersededBy;
    const seen = new Set<HeadFlightEntry>([entry]);
    while (cursor && hops < MAX_REVISION_SUPERSEDE_HOPS) {
      let walk = 0;
      while (cursor.supersededBy && !seen.has(cursor.supersededBy) && walk < MAX_SUPERSEDE_CHAIN_WALK) {
        seen.add(cursor);
        cursor = cursor.supersededBy;
        walk += 1;
      }
      seen.add(cursor);
      hops += 1;
      requireSessionOwner(target, this.source.current(target.agent));
      const nextPage = await cursor.result.catch((err) => {
        if (err instanceof SessionReadFailure) throw new SessionReadFailure(err, true);
        throw err;
      });
      requireSessionOwner(target, this.source.current(target.agent));
      return cursor.limit > limit ? this.slicePageToLimit(nextPage, limit) : nextPage;
    }
    return null;
  }

  async events(params: Params): Promise<Page> {
    const target = await this.source.target(params.agent, params.sub);
    if (!target) return { sessionKey: null, events: [], more: false, nextBefore: null };
    const limit = params.limit ?? 80;
    const minVisibleTurns = clampMinVisibleTurns(params.minVisibleTurns);
    const projectionRev = this.source.projectionRevision?.() ?? 0;
    if (params.before || minVisibleTurns > 0) return this.fetch(params, target, limit, undefined, undefined, projectionRev);
    const id = JSON.stringify([target.owner, params.sub, target.key, limit]);
    const revision = this.source.revision(target.key);
    if (this.source.isLive?.() === true) {
      const cached = this.projectedCache.getLiveHead({
        owner: target.owner,
        sub: params.sub,
        sessionKey: target.key,
        limit,
        revision,
        projectionRev,
      });
      if (cached) {
        requireSessionOwner(target, this.source.current(target.agent));
        return params.afterId ? sliceSessionEventsDelta(cached, params) : cached;
      }
    }
    const nowMs = this.now();
    const exactPrior = this.heads.get(id);
    const joined = exactPrior;
    if (
      joined &&
      joined.revision === revision &&
      joined.projectionRev === projectionRev &&
      nowMs - joined.startedAt < this.maxJoinAgeMs &&
      (!joined.lineage || joined.lineage())
    ) {
      const fullPage = await joined.result.catch((err) => {
        if (err instanceof SessionReadFailure) throw new SessionReadFailure(err, true);
        throw err;
      });
      return params.afterId ? sliceSessionEventsDelta(fullPage, params) : fullPage;
    }
    // A live invalidation alone must not starve a busy reader. Once another read starts at a newer
    // revision for the exact same owner/session (and not a wedged-timeout eviction), link it so
    // concurrent viewers receive the fresh latest page instead of triggering a conflict storm.
    const entry: HeadFlightEntry = {
      revision,
      projectionRev,
      limit,
      startedAt: nowMs,
      result: undefined as unknown as Promise<Page>,
      lineage: target.lineage,
    };
    const active = (): boolean => this.heads.get(id) === entry;
    const flight: Promise<Page> = this.fetch(params, target, limit, active, revision, projectionRev, entry).finally(() => {
      if (active()) this.heads.delete(id);
    });
    entry.result = flight;
    // Link revision advances for the exact same owner/session even when the prior read queued
    // beyond `maxJoinAgeMs` under high host latency, while keeping same-revision wedged-flight
    // timeout evictions unlinked so stale stuck reads still fail closed.
    const isRevisionAdvance =
      Boolean(exactPrior) &&
      (exactPrior!.revision !== revision || exactPrior!.projectionRev !== projectionRev) &&
      (!exactPrior!.lineage || exactPrior!.lineage());
    if (isRevisionAdvance) {
      exactPrior!.supersededBy = entry;
    } else if (exactPrior && exactPrior.revision === revision && exactPrior.projectionRev === projectionRev && (!exactPrior.lineage || exactPrior.lineage())) {
      exactPrior.sameRevEvicted = true;
    }
    this.heads.set(id, entry);
    const fullPage = await flight;
    return params.afterId ? sliceSessionEventsDelta(fullPage, params) : fullPage;
  }

  private async fetch(
    params: Params,
    target: SessionTarget,
    limit: number,
    active?: () => boolean,
    revision?: number,
    projectionRev = 0,
    headEntry?: HeadFlightEntry,
  ): Promise<Page> {
    const { key, agent } = target;
    const checkFlight = () => {
      if (active && !active()) throw new RpcFailure("conflict", "对话已更新，请重新读取");
    };
    const handoffIfSuperseded = async (): Promise<Page | null> => {
      if (!headEntry?.supersededBy || (active && active())) return null;
      return this.resolveSupersededHead(headEntry, target, limit);
    };
    let cursor = params.before;
    const visited = new Set<string>(cursor ? [cursor] : []);
    const clientTimeoutMs = clampClientTimeoutMs(params.clientTimeoutMs);
    const readOpts = clientTimeoutMs !== undefined ? { clientTimeoutMs } : undefined;
    const minVisibleTurns = clampMinVisibleTurns(params.minVisibleTurns);
    let page: EventsPageResult;
    try {
      page = await this.source.read(key, limit, cursor, readOpts);
      for (let hops = 0; hops < MAX_EMPTY_FILTERED_PAGE_SKIPS; hops += 1) {
        if (page.events.length > 0 || !page.more) break;
        const next = typeof page.nextBefore === "string" && page.nextBefore.trim() ? page.nextBefore.trim() : undefined;
        if (!next || visited.has(next)) break;
        const handed = await handoffIfSuperseded();
        if (handed) return handed;
        checkFlight();
        requireSessionOwner(target, this.source.current(agent));
        visited.add(next);
        cursor = next;
        page = await this.source.read(key, limit, cursor, readOpts);
      }
      if (minVisibleTurns > 0) {
        page = await collectMinVisibleTurnPages({
          initial: page,
          minVisibleTurns,
          pageLimit: limit,
          initialCursor: cursor,
          beforeHop: async () => {
            checkFlight();
            requireSessionOwner(target, this.source.current(agent));
          },
          readOlder: (nextBefore, nextLimit) => this.source.read(key, nextLimit, nextBefore, readOpts),
        });
      }
    } catch (err) {
      const handed = await handoffIfSuperseded();
      if (handed) return handed;
      checkFlight();
      requireSessionOwner(target, this.source.current(agent));
      if (err instanceof SessionRevisionMissing && !err.current()) {
        throw new RpcFailure("conflict", "对话已更新，请重新读取");
      }
      if (isTerminalNotFoundUnifloError(err)) {
        this.projectedCache.invalidateSession(key);
        if (params.sub) throw new RpcFailure("not_found", "子会话已不存在");
        this.source.missing(target);
        // A cursor belongs to the missing session. A fresh lookup is for the next
        // read; never use that cursor or fill this response with the new thread.
        if (params.before) throw new RpcFailure("not_found", "原会话已不存在");
        const rebound = await this.source.target(agent.key);
        checkFlight();
        if (rebound && sessionOwner({ ...rebound.agent, sessionKey: key }) !== target.owner)
          throw new RpcFailure("conflict", "会话已切换，请重新读取");
        if (!rebound || rebound.key === key) {
          return { sessionKey: null, events: [], more: false, nextBefore: null };
        }
        // Do not recursively retry: even if this new session also disappears,
        // the next user read must perform its own validated lookup.
        return this.replacement(rebound, limit, checkFlight, projectionRev);
      }
      if (isTransientUnifloEventsError(err)) {
        const obj = err && typeof err === "object" ? err : undefined;
        const duplicate = Boolean(obj && this.reported.has(obj)) || (err instanceof Error && /^uniflo events cooldown\b/.test(err.message));
        if (obj) this.reported.add(obj);
        throw new SessionReadFailure(err, duplicate);
      }
      throw err;
    }
    const handed = await handoffIfSuperseded();
    if (handed) return handed;
    if (headEntry?.sameRevEvicted) {
      if (
        page.events.length === 0 ||
        this.source.revision(key) !== revision ||
        (this.source.projectionRevision?.() ?? 0) !== projectionRev
      ) {
        throw new RpcFailure("conflict", "对话已更新，请重新读取");
      }
    } else {
      checkFlight();
    }
    return this.finish(target, page, params.sub, Boolean(cursor) || Boolean(headEntry?.sameRevEvicted) || revision !== this.source.revision(key), limit, revision, projectionRev);
  }

  private async replacement(target: SessionTarget, limit: number, checkFlight: () => void, projectionRev: number): Promise<Page> {
    const revision = this.source.revision(target.key);
    try {
      const page = await this.source.read(target.key, limit);
      checkFlight();
      return this.finish(target, page, undefined, revision !== this.source.revision(target.key), limit, revision, projectionRev);
    } catch (err) {
      checkFlight();
      requireSessionOwner(target, this.source.current(target.agent));
      if (err instanceof SessionRevisionMissing && !err.current()) {
        throw new RpcFailure("conflict", "对话已更新，请重新读取");
      }
      if (isTerminalNotFoundUnifloError(err)) {
        this.projectedCache.invalidateSession(target.key);
        this.source.missing(target);
        return { sessionKey: null, events: [], more: false, nextBefore: null };
      }
      if (isTransientUnifloEventsError(err)) throw new SessionReadFailure(err, false);
      throw err;
    }
  }

  private finish(
    target: SessionTarget,
    page: EventsPageResult,
    sub: string | undefined,
    skipObserve: boolean,
    limit: number,
    revision: number | undefined,
    projectionRev: number,
  ): Page {
    const current = this.source.current(target.agent);
    requireSessionOwner(target, current);
    const owner = sub ? undefined : current;
    const ownerScope = sub ? "sub" : target.owner;
    const memoEvents = this.projectedCache.getProjectedByRef(page.events, ownerScope, projectionRev);
    let events: ConvEvent[];
    if (memoEvents) {
      events = memoEvents;
    } else {
      if (owner && !skipObserve) this.source.observe(owner, page.events);
      events = measureHostStage("pageProject", () => page.events.flatMap(e => this.source.project(e, owner)));
      this.projectedCache.setProjectedByRef(page.events, ownerScope, projectionRev, events);
    }
    const out: Page = { ...page, sessionKey: target.key, events };
    if (
      !skipObserve &&
      revision !== undefined &&
      this.source.isLive?.() === true &&
      revision === this.source.revision(target.key) &&
      projectionRev === (this.source.projectionRevision?.() ?? 0)
    ) {
      this.projectedCache.setLiveHead({
        owner: target.owner,
        sub,
        sessionKey: target.key,
        limit,
        revision,
        projectionRev,
        page: out,
        lineage: target.lineage,
      });
    }
    return out;
  }
}

export async function readSessionChildrenWithFallback<S>(p: {
  cacheKey: string;
  revision: string;
  ttlMs: number;
  staleFallbackMs: number;
  staleWhileRevalidateMs?: number;
  swrWaitMs?: number;
  sessionKey: string;
  cache: {
    getOrLoad(
      key: string,
      opts: { revision: string; ttlMs: number; tags?: readonly string[]; staleWhileRevalidateMs?: number; swrWaitMs?: number },
      loader: () => Promise<{ sessions: S[] }>,
    ): Promise<{ sessions: S[] }>;
    getStale(key: string, maxStaleMs: number): { sessions: S[] } | undefined;
  };
  load: () => Promise<S[]>;
  allow: (session: S) => boolean;
  verifyOwner: () => void;
}): Promise<{ sessions: S[] }> {
  try {
    const result = await p.cache.getOrLoad(
      p.cacheKey,
      {
        revision: p.revision,
        ttlMs: p.ttlMs,
        tags: [p.sessionKey],
        ...(p.staleWhileRevalidateMs !== undefined ? { staleWhileRevalidateMs: p.staleWhileRevalidateMs } : {}),
        ...(p.swrWaitMs !== undefined ? { swrWaitMs: p.swrWaitMs } : {}),
      },
      async () => ({ sessions: (await p.load()).filter(p.allow) }),
    );
    p.verifyOwner();
    return result;
  } catch (err) {
    if (err instanceof RpcFailure) throw err;
    const isTransient = isTransientUnifloEventsError(err) || (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
    if (isTransient) {
      p.verifyOwner();
      const stale = p.cache.getStale(p.cacheKey, p.staleFallbackMs);
      if (stale) return { sessions: stale.sessions.filter(p.allow) };
      throw new SessionReadFailure(err, false);
    }
    throw err;
  }
}
