import { sliceSessionEventsDelta, type Agent, type ConvEvent, type RpcError, type RpcMethods } from "@herdr-pocket/protocol";
import { isTerminalNotFoundUnifloError, isTransientUnifloEventsError, SessionRevisionMissing, type EventsPageResult } from "./unifloEventsResilience.ts";
import { sessionOwner, type LineageGrant } from "./sessionReadPolicy.ts";
import { measureHostStage } from "./hostStages.ts";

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
  read: (key: string, limit: number, before?: string) => Promise<EventsPageResult>;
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

/** Each read is pinned to one process, root and clear generation. Joined viewers
 * share both the HTTP request and expensive projection, but never a page cursor. */
export class SessionRpcReader {
  private readonly source: Source;
  private readonly heads = new Map<string, { revision: number; startedAt: number; result: Promise<Page>; lineage?: LineageGrant }>();
  private readonly reported = new WeakSet<object>();
  private readonly maxJoinAgeMs: number;
  private readonly now: () => number;

  constructor(source: Source, opts?: { maxJoinAgeMs?: number; now?: () => number }) {
    this.source = source;
    this.maxJoinAgeMs = opts?.maxJoinAgeMs ?? SESSION_READ_HEAD_MAX_JOIN_AGE_MS;
    this.now = opts?.now ?? Date.now;
  }

  async events(params: Params): Promise<Page> {
    const target = await this.source.target(params.agent, params.sub);
    if (!target) return { sessionKey: null, events: [], more: false, nextBefore: null };
    const limit = params.limit ?? 80;
    if (params.before) return this.fetch(params, target, limit);
    const id = JSON.stringify([target.owner, params.sub, target.key, limit]);
    const revision = this.source.revision(target.key);
    const joined = this.heads.get(id);
    const nowMs = this.now();
    if (
      joined &&
      joined.revision === revision &&
      nowMs - joined.startedAt < this.maxJoinAgeMs &&
      (!joined.lineage || joined.lineage())
    ) {
      const fullPage = await joined.result.catch((err) => {
        if (err instanceof SessionReadFailure) throw new SessionReadFailure(err, true);
        throw err;
      });
      return params.afterId ? sliceSessionEventsDelta(fullPage, params) : fullPage;
    }
    // A live invalidation alone must not starve a busy reader. Once another
    // read starts at the newer revision or supersedes a wedged flight, the old one may no longer project.
    const active = (): boolean => this.heads.get(id)?.result === flight;
    const flight: Promise<Page> = this.fetch(params, target, limit, active, revision).finally(() => {
      if (active()) this.heads.delete(id);
    });
    this.heads.set(id, { revision, startedAt: nowMs, result: flight, lineage: target.lineage });
    const fullPage = await flight;
    return params.afterId ? sliceSessionEventsDelta(fullPage, params) : fullPage;
  }

  private async fetch(params: Params, target: SessionTarget, limit: number, active?: () => boolean, revision?: number): Promise<Page> {
    const { key, agent } = target;
    const checkFlight = () => {
      if (active && !active()) throw new RpcFailure("conflict", "对话已更新，请重新读取");
    };
    let cursor = params.before;
    const visited = new Set<string>(cursor ? [cursor] : []);
    let page: EventsPageResult;
    try {
      page = await this.source.read(key, limit, cursor);
      for (let hops = 0; hops < MAX_EMPTY_FILTERED_PAGE_SKIPS; hops += 1) {
        if (page.events.length > 0 || !page.more) break;
        const next = typeof page.nextBefore === "string" && page.nextBefore.trim() ? page.nextBefore.trim() : undefined;
        if (!next || visited.has(next)) break;
        checkFlight();
        requireSessionOwner(target, this.source.current(agent));
        visited.add(next);
        cursor = next;
        page = await this.source.read(key, limit, cursor);
      }
    } catch (err) {
      checkFlight();
      requireSessionOwner(target, this.source.current(agent));
      if (err instanceof SessionRevisionMissing && !err.current()) throw new RpcFailure("conflict", "对话已更新，请重新读取");
      if (isTerminalNotFoundUnifloError(err)) {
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
        return this.replacement(rebound, limit, checkFlight);
      }
      if (isTransientUnifloEventsError(err)) {
        const obj = err && typeof err === "object" ? err : undefined;
        const duplicate = Boolean(obj && this.reported.has(obj)) || (err instanceof Error && /^uniflo events cooldown\b/.test(err.message));
        if (obj) this.reported.add(obj);
        throw new SessionReadFailure(err, duplicate);
      }
      throw err;
    }
    checkFlight();
    return this.finish(target, page, Boolean(params.sub), Boolean(cursor) || revision !== this.source.revision(key));
  }

  private async replacement(target: SessionTarget, limit: number, checkFlight: () => void): Promise<Page> {
    const revision = this.source.revision(target.key);
    try {
      const page = await this.source.read(target.key, limit);
      checkFlight();
      return this.finish(target, page, false, revision !== this.source.revision(target.key));
    } catch (err) {
      checkFlight();
      requireSessionOwner(target, this.source.current(target.agent));
      if (err instanceof SessionRevisionMissing && !err.current()) throw new RpcFailure("conflict", "对话已更新，请重新读取");
      if (isTerminalNotFoundUnifloError(err)) {
        this.source.missing(target);
        return { sessionKey: null, events: [], more: false, nextBefore: null };
      }
      if (isTransientUnifloEventsError(err)) throw new SessionReadFailure(err, false);
      throw err;
    }
  }

  private finish(target: SessionTarget, page: EventsPageResult, sub: boolean, skipObserve: boolean): Page {
    const current = this.source.current(target.agent);
    requireSessionOwner(target, current);
    const owner = sub ? undefined : current;
    if (owner && !skipObserve) this.source.observe(owner, page.events);
    const events = measureHostStage("pageProject", () => page.events.flatMap(e => this.source.project(e, owner)));
    return { ...page, sessionKey: target.key, events };
  }
}
