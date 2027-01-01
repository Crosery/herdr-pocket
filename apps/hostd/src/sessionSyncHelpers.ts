import { canonicalUnifloHarnessId, isInteractiveQuestionToolName, isUserVisibleMessageToolName, parseConvPos, type Agent, type ConvEvent, type HostUsageResult, type HostUsageWindow, type SubSession, type UsageRow } from "@herdr-pocket/protocol";
import type { DarwinFdProbeTarget } from "./sessionhint.ts";
import type { UnifloSession } from "./unifloSession.ts";

/** Fast exponential backoff steps (ms) for retrying newly hinted/unindexed Uniflo named sessions (capped at 10s; replaces 60s blind spot). */
export const NAMED_SESSION_BACKOFF_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 10_000] as const;
/** Fast exponential backoff steps (ms) for proactively re-probing newly opened unbound agents (`1s -> 2s -> 4s -> 8s`). */
export const UNBOUND_AGENT_BIND_BACKOFF_STEPS_MS = [1_000, 2_000, 4_000, 8_000] as const;
/** Steady-state background re-probe interval (ms) after the initial fast backoff ladder while an agent stays live & unbound. */
export const UNBOUND_AGENT_BIND_STEADY_MS = 15_000;
/** Maximum cached named-session backoff entries retained (bounded O(1) memory). */
export const MAX_NAMED_BACKOFF_ENTRIES = 256;
/** Roster-keyed SWR cache TTL (ms) for `UnifloAdapter.children()` while live SSE invalidation is active. */
export const CHILDREN_ROSTER_CACHE_TTL_LIVE_MS = 15_000;
/** Roster-keyed SWR cache TTL (ms) for `UnifloAdapter.children()` when polling without live SSE or truncated global sub list. */
export const CHILDREN_ROSTER_CACHE_TTL_FALLBACK_MS = 5_000;
/** Maximum parent sessions retained in `ChildrenRosterCache`. */
export const MAX_CHILDREN_ROSTER_CACHE_ENTRIES = 64;
/** Maximum stale/cached runtime views retained per daemon. */
export const RUNTIME_VIEW_HOT_READ_TTL_MS = 4_000;

const isShellOrExited = (a: Agent): boolean =>
  Boolean(a.isShell || (a as Agent & { exitedToShell?: boolean }).exitedToShell);

/**
 * Bounded per-key exponential backoff for Uniflo named-session lookups (`1s -> 2s -> 4s -> 8s -> 15s -> 30s -> 60s`),
 * replacing the legacy flat 60s negative cache that left brand-new windows stranded when `lsof` fired before Uniflo indexed turn 1.
 * Cleared instantaneously when SSE delivers an `event` or `session` frame for that key.
 */
export class NamedSessionBackoff {
  private readonly entries = new Map<string, { nextAt: number; failures: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  shouldWait(key: string): boolean {
    const entry = this.entries.get(key);
    return entry !== undefined && entry.nextAt > this.now();
  }

  markAttempt(key: string): number {
    const prev = this.entries.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    const stepIdx = Math.min(NAMED_SESSION_BACKOFF_STEPS_MS.length - 1, Math.max(0, failures - 1));
    const delayMs = NAMED_SESSION_BACKOFF_STEPS_MS[stepIdx]!;
    this.entries.delete(key);
    while (this.entries.size >= MAX_NAMED_BACKOFF_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { nextAt: this.now() + delayMs, failures });
    return delayMs;
  }

  clear(key?: string): void {
    if (key) this.entries.delete(key);
    else this.entries.clear();
  }
}

export interface UnboundBindCandidate {
  agentKey: string;
  pid?: number;
  clearedAt?: number;
}

/**
 * Schedules fast exponential re-probes (`1s -> 2s -> 4s -> 8s`, then `15s` steady-state)
 * while any live non-shell agent remains unbound, and stops immediately once every live
 * agent is bound or exited. Resets the fast ladder when a new agent appears, its foreground
 * PID changes, or `/clear` advances `sessionClearedAt`.
 */
/** Minimum burst spacing (ms) between consecutive SSE-triggered bind probes to avoid storming hostd. */
export const UNBOUND_BIND_TRIGGER_COOLDOWN_MS = 400;
/** Per-session cooldown (ms) coalescing rapid streaming partial SSE frames for one unknown session. */
export const SESSION_DISCOVERY_NOTIFY_COOLDOWN_MS = 3_000;
const MAX_DISCOVERY_COOLDOWN_ENTRIES = 128;

/** Deduplicates repeated SSE frames for the same newly-appeared session key before triggering bind probes. */
export class SessionDiscoveryCoalescer {
  private readonly seenAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  shouldNotify(sessionKey: string, cooldownMs = SESSION_DISCOVERY_NOTIFY_COOLDOWN_MS): boolean {
    const clean = sessionKey.trim();
    if (!clean) return false;
    const t = this.now();
    const prev = this.seenAt.get(clean);
    if (prev !== undefined && t - prev < cooldownMs) return false;
    this.seenAt.delete(clean);
    while (this.seenAt.size >= MAX_DISCOVERY_COOLDOWN_ENTRIES) {
      const oldest = this.seenAt.keys().next().value;
      if (oldest === undefined) break;
      this.seenAt.delete(oldest);
    }
    this.seenAt.set(clean, t);
    return true;
  }

  clear(sessionKey?: string): void {
    if (!sessionKey) this.seenAt.clear();
    else this.seenAt.delete(sessionKey.trim());
  }
}

/** Merges SSE-discovered root sessions newer than `fetchStartSeq` back into an older HTTP root list snapshot. */
export function mergeLiveRootsIntoFetchedRoots(
  fetchedRoots: readonly UnifloSession[],
  liveRoots: ReadonlyMap<string, { session: UnifloSession; seq: number }>,
  fetchStartSeq: number,
  maxRoots = 300,
): UnifloSession[] {
  if (liveRoots.size === 0) return fetchedRoots.slice(0, maxRoots);
  const byKey = new Map<string, UnifloSession>();
  for (const s of fetchedRoots) byKey.set(s.key, s);
  let mergedAny = false;
  for (const { session, seq } of liveRoots.values()) {
    if (seq <= fetchStartSeq || session.parent) continue;
    const existing = byKey.get(session.key);
    if (!existing || session.updated_at >= existing.updated_at) {
      byKey.set(session.key, session);
      mergedAny = true;
    }
  }
  if (!mergedAny) return fetchedRoots.slice(0, maxRoots);
  return [...byKey.values()].sort((a, b) => b.updated_at - a.updated_at).slice(0, maxRoots);
}

export class UnboundAgentBindEscalator {
  private readonly states = new Map<string, { sig: string; attempt: number; nextAt: number }>();
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;
  private lastTriggeredAt = 0;
  private readonly now: () => number;
  private readonly onProbe: () => void;

  constructor(onProbe: () => void, now: () => number = Date.now) {
    this.onProbe = onProbe;
    this.now = now;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  sync(candidates: readonly UnboundBindCandidate[]): void {
    if (this.disposed) return;
    const activeKeys = new Set<string>();
    const currentNow = this.now();
    for (const c of candidates) {
      activeKeys.add(c.agentKey);
      const sig = `${c.pid ?? ""}|${c.clearedAt ?? ""}`;
      const existing = this.states.get(c.agentKey);
      if (!existing || existing.sig !== sig) {
        this.states.set(c.agentKey, {
          sig,
          attempt: 0,
          nextAt: currentNow + UNBOUND_AGENT_BIND_BACKOFF_STEPS_MS[0],
        });
      }
    }
    for (const key of [...this.states.keys()]) {
      if (!activeKeys.has(key)) this.states.delete(key);
    }
    if (this.states.size === 0) {
      this.clearTimer();
      return;
    }
    this.scheduleNext();
  }

  /** Resets backoff immediately on live SSE discovery (coalesced across rapid bursts so hostd is never hammered). */
  triggerNow(): void {
    if (this.disposed || this.states.size === 0) return;
    const currentNow = this.now();
    if (this.lastTriggeredAt > 0 && currentNow - this.lastTriggeredAt < UNBOUND_BIND_TRIGGER_COOLDOWN_MS) {
      return;
    }
    this.lastTriggeredAt = currentNow;
    for (const st of this.states.values()) {
      st.attempt = 0;
      st.nextAt = currentNow + UNBOUND_AGENT_BIND_BACKOFF_STEPS_MS[0];
    }
    this.clearTimer();
    this.onProbe();
    this.scheduleNext();
  }

  private scheduleNext(): void {
    if (this.disposed || this.states.size === 0) {
      this.clearTimer();
      return;
    }
    const currentNow = this.now();
    let earliest = Number.POSITIVE_INFINITY;
    for (const st of this.states.values()) {
      if (st.nextAt < earliest) earliest = st.nextAt;
    }
    const delayMs = Math.max(50, earliest - currentNow);
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed || this.states.size === 0) return;
      const fireNow = this.now();
      let anyDue = false;
      for (const st of this.states.values()) {
        if (st.nextAt <= fireNow + 25) {
          anyDue = true;
          const nextAttempt = st.attempt + 1;
          const nextDelay =
            nextAttempt < UNBOUND_AGENT_BIND_BACKOFF_STEPS_MS.length
              ? UNBOUND_AGENT_BIND_BACKOFF_STEPS_MS[nextAttempt]!
              : UNBOUND_AGENT_BIND_STEADY_MS;
          st.attempt = nextAttempt;
          st.nextAt = fireNow + nextDelay;
        }
      }
      if (anyDue) this.onProbe();
      this.scheduleNext();
    }, delayMs);
    this.timer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.states.clear();
  }
}

/** True when a pending macOS `lsof` scan must run after the current in-flight pass (forced OR covers new PIDs). */
export function shouldRunFollowupDarwinFdProbe(
  prevTargets: ReadonlyArray<DarwinFdProbeTarget>,
  nextTargets: ReadonlyArray<DarwinFdProbeTarget>,
  pendingForce: boolean,
): boolean {
  if (!nextTargets.length) return false;
  if (pendingForce) return true;
  const covered = new Set<string>(prevTargets.map((t) => `${t.pid}:${t.harness ?? ""}`));
  return nextTargets.some((t) => !covered.has(`${t.pid}:${t.harness ?? ""}`));
}

/**
 * Single-flight + roster-signature SWR cache for `UnifloAdapter.children(parentKey)`.
 * Eliminates repeated 4x256 parent `/events` rescans when an Antigravity child lacks a discoverable
 * `role` while still invalidating instantaneously whenever SSE reports a child session change.
 */
export class ChildrenRosterCache {
  private readonly cache = new Map<string, { sig: string; at: number; sessions: SubSession[] }>();
  private readonly inflight = new Map<string, { sig: string; promise: Promise<SubSession[]> }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  invalidateParent(parentKey: string): void {
    this.cache.delete(parentKey);
  }

  clear(): void {
    this.cache.clear();
    this.inflight.clear();
  }

  static rosterSignature(rows: readonly UnifloSession[] | null): string {
    if (!rows) return "__remote__";
    if (!rows.length) return "__empty__";
    return rows
      .map((r) => `${r.key}:${r.status}:${r.updated_at}:${r.title ?? ""}:${r.role ?? ""}:${r.agent_role ?? ""}:${r.parent_call ?? ""}`)
      .sort()
      .join("|");
  }

  async getOrLoad(
    parentKey: string,
    sig: string,
    ttlMs: number,
    load: () => Promise<SubSession[]>,
    shouldCache?: (sessions: SubSession[]) => boolean,
  ): Promise<SubSession[]> {
    const currentNow = this.now();
    const cached = this.cache.get(parentKey);
    if (cached && cached.sig === sig && currentNow - cached.at < ttlMs) {
      this.cache.delete(parentKey);
      this.cache.set(parentKey, cached);
      return cached.sessions;
    }
    const existing = this.inflight.get(parentKey);
    if (existing && existing.sig === sig) {
      return existing.promise;
    }
    const promise = Promise.resolve()
      .then(load)
      .then((sessions) => {
        if (!shouldCache || shouldCache(sessions)) {
          const doneAt = this.now();
          this.cache.delete(parentKey);
          this.cache.set(parentKey, { sig, at: doneAt, sessions });
          while (this.cache.size > MAX_CHILDREN_ROSTER_CACHE_ENTRIES) {
            const oldest = this.cache.keys().next().value;
            if (oldest === undefined) break;
            this.cache.delete(oldest);
          }
        }
        return sessions;
      })
      .finally(() => {
        if (this.inflight.get(parentKey)?.promise === promise) {
          this.inflight.delete(parentKey);
        }
      });
    this.inflight.set(parentKey, { sig, promise });
    return promise;
  }
}

export interface SessionEnrichOwnership {
  /** Live non-shell PID -> set of live agent keys running that PID. */
  livePidOwners: Map<number, Set<string>>;
  /** Explicitly hinted session key -> set of live agent keys naming it. */
  hintedSessionOwners: Map<string, Set<string>>;
  /** `(canonicalHarness\0cwd)` -> total live non-shell agents sharing that pair. */
  totalSameCwdPeers: Map<string, number>;
}

/** Precomputes cross-window ownership invariants to prevent same-cwd session swaps and guessing. */
export function computeSessionEnrichOwnership(
  agents: readonly Agent[],
  pids: ReadonlyMap<string, number | undefined>,
  hints: ReadonlyMap<string, string>,
): SessionEnrichOwnership {
  const livePidOwners = new Map<number, Set<string>>();
  const hintedSessionOwners = new Map<string, Set<string>>();
  const totalSameCwdPeers = new Map<string, number>();

  for (const a of agents) {
    if (isShellOrExited(a)) continue;
    const pid = pids.get(a.key);
    if (pid !== undefined && pid > 0) {
      let set = livePidOwners.get(pid);
      if (!set) {
        set = new Set();
        livePidOwners.set(pid, set);
      }
      set.add(a.key);
    }
    const hint = hints.get(a.key);
    if (hint) {
      let set = hintedSessionOwners.get(hint);
      if (!set) {
        set = new Set();
        hintedSessionOwners.set(hint, set);
      }
      set.add(a.key);
    }
    const h = canonicalUnifloHarnessId(a.harness);
    if (h && a.cwd) {
      const k = `${h}\u0000${a.cwd}`;
      totalSameCwdPeers.set(k, (totalSameCwdPeers.get(k) ?? 0) + 1);
    }
  }
  return { livePidOwners, hintedSessionOwners, totalSameCwdPeers };
}

/**
 * True when `session` is demonstrably owned by another live agent (via exact live PID ownership
 * or another agent's explicit `--conversation` / FD lock hint) and MUST NOT be guessed onto `agentKey`.
 */
export function isSessionClaimedByOtherAgent(
  session: UnifloSession,
  agentKey: string,
  agentPid: number | undefined,
  ownership: SessionEnrichOwnership,
): boolean {
  const hintOwners = ownership.hintedSessionOwners.get(session.key);
  if (hintOwners && (hintOwners.size > 1 || !hintOwners.has(agentKey))) {
    return true;
  }
  if (session.pid && session.pid !== agentPid) {
    const pidOwners = ownership.livePidOwners.get(session.pid);
    if (pidOwners && (pidOwners.size > 1 || !pidOwners.has(agentKey))) {
      return true;
    }
  }
  return false;
}

/**
 * Pass-0 guard: decides whether a Uniflo PID session (`validPid`) may override an explicit hint `hintSession`.
 * Antigravity shares backend workers whose Uniflo PID attribution can drift across same-cwd tabs, so its
 * explicit `--conversation` / `lsof` presence-lock hint is strictly authoritative over `validPid.updated_at`.
 */
export function canPidOverrideExplicitHint(
  harness: string | undefined,
  hintSession: UnifloSession,
  validPid: UnifloSession | undefined,
  agentKey: string,
  ownership: SessionEnrichOwnership,
): boolean {
  if (!validPid || validPid.key === hintSession.key) return false;
  if (harness === "antigravity") return false;
  if (validPid.updated_at <= hintSession.updated_at) return false;
  const owners = ownership.hintedSessionOwners.get(validPid.key);
  if (owners && !owners.has(agentKey)) return false;
  return true;
}

/**
 * Step-2 guard: forbids pure `(harness, cwd)` / recent-activity (`updated_at > born`) window guessing
 * whenever multiple live same-`(harness, cwd)` peers exist and the target window has a live PID,
 * runs Antigravity, or the candidate session predates the window's birth.
 */
export function canUseCwdFallbackForAgent(
  agent: Agent,
  harness: string,
  agentPid: number | undefined,
  session: UnifloSession,
  born: number | undefined,
  bornSlackMs: number,
  ownership: SessionEnrichOwnership,
): boolean {
  if (isSessionClaimedByOtherAgent(session, agent.key, agentPid, ownership)) return false;
  const peers = ownership.totalSameCwdPeers.get(`${harness}\u0000${agent.cwd ?? ""}`) ?? 1;
  if (peers > 1) {
    if (harness === "antigravity" || agentPid !== undefined) return false;
    if (born !== undefined && (session.started_at ?? 0) < born - bornSlackMs) return false;
  }
  return true;
}

/**
 * Step-1.5b creation-time window guard: permits matching a genuinely post-birth unclaimed session
 * (`st >= born - bornSlackMs`) even when the window sat idle for >180s before its first prompt,
 * PROVIDED no younger unmatched sibling in the same `(harness, cwd)` group was born between
 * `born` and `st`. Never admits sessions that predate `born - bornSlackMs`.
 */
export function isSessionInAgentBirthWindow(
  agent: Agent,
  session: UnifloSession,
  born: number,
  bornSlackMs: number,
  unmatchedSiblings: readonly Agent[],
  effectiveBornOf: (a: Agent) => number | undefined,
): boolean {
  const st = session.started_at;
  if (typeof st !== "number" || st <= 0) return false;
  if (st < born - bornSlackMs) return false;
  if (st <= born + 180_000) return true;
  // Beyond 180s idle: only match when no younger unmatched sibling in the same (harness, cwd) was born before `st`.
  for (const sib of unmatchedSiblings) {
    if (sib === agent) continue;
    const sibBorn = effectiveBornOf(sib);
    if (sibBorn !== undefined && sibBorn > born && sibBorn <= st + bornSlackMs) return false;
  }
  return true;
}

export interface SessionStreamCatchupCursor {
  afterPos?: string;
  afterId?: string;
  resync?: boolean;
  pendingPartialIds?: string[];
}

export function parseSessionStreamCatchupParams(params: unknown): SessionStreamCatchupCursor | null {
  if (!params || typeof params !== "object") return null;
  const raw = params as { afterPos?: unknown; afterId?: unknown; resync?: unknown; pendingPartialIds?: unknown };
  const afterPos = typeof raw.afterPos === "string" && raw.afterPos.trim() ? raw.afterPos.trim() : undefined;
  const afterId = typeof raw.afterId === "string" && raw.afterId.trim() ? raw.afterId.trim() : undefined;
  const resync = raw.resync === true;
  const pendingPartialIds = Array.isArray(raw.pendingPartialIds)
    ? raw.pendingPartialIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim()).slice(0, 32)
    : undefined;
  if (!afterPos && !afterId && !resync && !pendingPartialIds?.length) return null;
  return { afterPos, afterId, resync, ...(pendingPartialIds?.length ? { pendingPartialIds } : {}) };
}

export function buildEmptyHostUsageResult(
  window: HostUsageWindow,
  fetchedAt: number,
  hostId?: string,
  hostName?: string,
): HostUsageResult {
  const total: UsageRow = {
    key: "total",
    label: "total",
    sessions: 0,
    steps: 0,
    prompts: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
  };
  return { window, fetchedAt, available: false, hostId, hostName, total, byHarness: [], byProject: [], byModel: [], byDay: [] };
}

export type StreamCatchupDecision =
  | { mode: "normal" }
  | { mode: "delta"; events: ConvEvent[] }
  | { mode: "replace" };

/**
 * Cursor catch-up decision for `session` stream re-subscribes carrying `afterPos`/`afterId`:
 * - If the cursor lies inside the fetched tail page, returns only the strictly newer delta events.
 * - If the cursor was pushed off the window (`more === true`), requests an in-place `session_replace` snapshot.
 * - Never leaves a reconnecting viewer silently stuck on stale frames.
 */
export function computeStreamCatchupDelivery(
  events: readonly ConvEvent[],
  cursor: { afterPos?: string | null; afterId?: string | null; resync?: boolean; pendingPartialIds?: readonly string[] | null },
  more: boolean,
): StreamCatchupDecision {
  const afterId = typeof cursor.afterId === "string" && cursor.afterId.trim() ? cursor.afterId.trim() : null;
  const afterPosRaw = typeof cursor.afterPos === "string" && cursor.afterPos.trim() ? cursor.afterPos.trim() : null;
  const pendingSet = new Set(
    (cursor.pendingPartialIds ?? []).filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim()),
  );
  if (!afterId && !afterPosRaw && !cursor.resync && !pendingSet.size) return { mode: "normal" };
  if (!afterId && !afterPosRaw) return { mode: "replace" };
  // Client held a prior cursor (`afterId` or `afterPos`) while the session is now empty -> cleared/replaced.
  if (!events.length) return { mode: "replace" };
  const withPending = (slice: ConvEvent[]): StreamCatchupDecision => {
    if (!pendingSet.size) return { mode: "delta", events: slice };
    const inSlice = new Set(slice.map((e) => e.id));
    const allIds = new Set(events.map((e) => e.id));
    if (more && [...pendingSet].some((id) => !allIds.has(id))) return { mode: "replace" };
    const prior = events.filter((e) => pendingSet.has(e.id) && !inSlice.has(e.id));
    return { mode: "delta", events: prior.length ? [...prior, ...slice] : slice };
  };

  if (afterId) {
    const idx = events.findIndex((e) => e.id === afterId);
    if (idx >= 0) return withPending(events.slice(idx));
  }
  if (afterPosRaw) {
    const targetNum = parseConvPos(afterPosRaw);
    const firstNum = parseConvPos(events[0]?.pos);
    const lastNum = parseConvPos(events[events.length - 1]?.pos);
    if (targetNum !== null && firstNum !== null) {
      // Gap exceeded window OR session rewound/rotated past client head OR same pos now belongs to a different event ID.
      if (targetNum < firstNum && more) return { mode: "replace" };
      if (lastNum !== null && targetNum > lastNum) return { mode: "replace" };
      if (afterId && events.some((e) => e.pos === afterPosRaw && e.id !== afterId)) return { mode: "replace" };
      const delta = events.filter((e) => {
        const p = parseConvPos(e.pos);
        return p !== null ? p >= targetNum : true;
      });
      return withPending(delta);
    }
    const exactIdx = events.findIndex((e) => e.pos === afterPosRaw);
    if (exactIdx >= 0) {
      if (afterId && events[exactIdx]!.id !== afterId) return { mode: "replace" };
      return withPending(events.slice(exactIdx));
    }
    return { mode: "replace" };
  }
  return { mode: "replace" };
}

/** Prefix carrying the upstream window cursor alongside an intra-window `ev:`/`msg:` cursor across pages. */
export const THREAD_WINDOW_CURSOR_PREFIX = "win:";
/** Bounded number of upstream pages walked backward when relocating a shifted `ev:`/`msg:` anchor. */
export const MAX_THREAD_ANCHOR_SEEK_PAGES = 6;

/** Encodes an intra-window `ev:`/`msg:` cursor together with its upstream window cursor when non-HEAD. */
export function encodeThreadWindowCursor(upstreamBefore: string | undefined, innerCursor: string): string {
  const cleanUpstream = typeof upstreamBefore === "string" ? upstreamBefore.trim() : "";
  if (!cleanUpstream) return innerCursor;
  return `${THREAD_WINDOW_CURSOR_PREFIX}${encodeURIComponent(cleanUpstream)}|${innerCursor}`;
}

/** Splits an optional `win:<encoded>|` upstream window anchor from an intra-window `ev:`/`msg:` cursor. */
export function unwrapThreadWindowCursor(trimmed: string): { upstreamBefore?: string; inner: string } {
  if (!trimmed.startsWith(THREAD_WINDOW_CURSOR_PREFIX)) return { inner: trimmed };
  const sep = trimmed.indexOf("|");
  if (sep <= THREAD_WINDOW_CURSOR_PREFIX.length) return { inner: trimmed };
  const encoded = trimmed.slice(THREAD_WINDOW_CURSOR_PREFIX.length, sep);
  const inner = trimmed.slice(sep + 1);
  if (!inner) return { inner: trimmed };
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded ? { upstreamBefore: decoded, inner } : { inner };
  } catch {
    return { inner: trimmed };
  }
}

/**
 * Fetches an upstream thread page and, when an `ev:`/`msg:` anchor was shifted off the initial
 * window by newer writes, walks backward up to `MAX_THREAD_ANCHOR_SEEK_PAGES` windows (with
 * cycle guard) so paging never silently loops back to HEAD.
 */
export async function fetchThreadPageWithAnchorSeek<T extends { events: ConvEvent[]; more: boolean; nextBefore?: string | null }>(opts: {
  initialBefore?: string;
  anchorEventId?: string;
  fetchPage: (before?: string) => Promise<T>;
  hasAnchor: (page: T, eventId: string) => boolean;
}): Promise<{ page: T; effectiveBefore?: string }> {
  let cursor = opts.initialBefore;
  let page = await opts.fetchPage(cursor);
  if (!opts.anchorEventId || opts.hasAnchor(page, opts.anchorEventId)) {
    return { page, effectiveBefore: cursor };
  }
  const visited = new Set<string>([cursor ?? "__HEAD__"]);
  for (let step = 0; step < MAX_THREAD_ANCHOR_SEEK_PAGES; step += 1) {
    const next = typeof page.nextBefore === "string" && page.nextBefore.trim() ? page.nextBefore.trim() : undefined;
    if (!page.more || !next || visited.has(next)) break;
    visited.add(next);
    cursor = next;
    page = await opts.fetchPage(cursor);
    if (opts.hasAnchor(page, opts.anchorEventId)) {
      return { page, effectiveBefore: cursor };
    }
  }
  return { page, effectiveBefore: cursor };
}

export type StaleBlockedResumePhase = "working" | "finished";

export interface StaleBlockedResumeEntry {
  rawSig: string;
  sessionKey: string;
  phase: StaleBlockedResumePhase;
}

export function canResumeStaleBlocked(opts: {
  status: Agent["status"];
  statusKind?: Agent["statusKind"];
  errored?: boolean;
  isShell?: boolean;
  isFalseBlockedCand: boolean;
}): boolean {
  // Permission / auth / errored gates must remain fail-closed unless an explicit idle screen or raw HC transition clears them.
  return opts.isFalseBlockedCand && opts.status === "blocked" && !opts.errored && !opts.isShell && opts.statusKind !== "permission" && opts.statusKind !== "auth";
}

const USER_FACING_MESSAGE_FIELD_KEYS = new Set(["message", "question", "prompt", "text"]);

/** Single-source check via `@herdr-pocket/protocol` for explicit user-visible message/question tools (never widens ordinary tools). */
export function isUserFacingMessageToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  return isUserVisibleMessageToolName(name) || isInteractiveQuestionToolName(name);
}

function clipUserFacingValue(
  value: unknown,
  fieldCap: number,
  unrelatedCap: number,
  inUserField: boolean,
  clipStr: (s: string, max: number) => { text: string; truncated: boolean },
): { value: unknown; truncated: boolean } {
  if (typeof value === "string") {
    const cap = inUserField ? fieldCap : unrelatedCap;
    if (value.length <= cap) return { value, truncated: false };
    const clipped = clipStr(value, cap);
    return { value: clipped.text, truncated: clipped.truncated };
  }
  if (Array.isArray(value)) {
    let truncated = false;
    let copy: unknown[] | null = null;
    for (let i = 0; i < value.length; i += 1) {
      const res = clipUserFacingValue(value[i], fieldCap, unrelatedCap, inUserField, clipStr);
      if (res.truncated) {
        copy ??= value.slice();
        copy[i] = res.value;
        truncated = true;
      }
    }
    return { value: copy ?? value, truncated };
  }
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    let truncated = false;
    let copy: Record<string, unknown> | null = null;
    for (const [k, v] of Object.entries(src)) {
      const childUserField = inUserField || USER_FACING_MESSAGE_FIELD_KEYS.has(k) || k === "questions";
      const res = clipUserFacingValue(v, fieldCap, unrelatedCap, childUserField, clipStr);
      if (res.truncated) {
        copy ??= { ...src };
        copy[k] = res.value;
        truncated = true;
      }
    }
    return { value: copy ?? value, truncated };
  }
  return { value, truncated: false };
}

/**
 * Clips `tool_call.input` while preserving explicit user-facing message/question text up to
 * `messageMax` (both in structured objects and serialized custom JSON strings), while keeping
 * unrelated payload fields and all non-user-facing tools strictly capped at `defaultMax` (or `todoMax`).
 */
export function clipToolInputForEvent(opts: {
  name: unknown;
  input: unknown;
  defaultMax: number;
  todoMax: number;
  messageMax: number;
  isTodoTool: (name: unknown) => boolean;
  clipStr: (s: string, max: number) => { text: string; truncated: boolean };
  clipDefault: (input: unknown, max: number) => { value: unknown; truncated: boolean };
}): { value: unknown; truncated: boolean } {
  if (!isUserFacingMessageToolName(opts.name)) {
    return opts.clipDefault(opts.input, opts.isTodoTool(opts.name) ? opts.todoMax : opts.defaultMax);
  }
  if (typeof opts.input === "string") {
    if (opts.input.length <= opts.defaultMax) return { value: opts.input, truncated: false };
    try {
      const parsed: unknown = JSON.parse(opts.input);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const hasUserPayload = typeof rec.message === "string" || Array.isArray(rec.questions) || typeof rec.question === "string" || typeof rec.prompt === "string";
        if (hasUserPayload) {
          const clipped = clipUserFacingValue(rec, opts.messageMax, opts.defaultMax, false, opts.clipStr);
          if (!clipped.truncated) return { value: opts.input, truncated: false };
          return { value: JSON.stringify(clipped.value), truncated: true };
        }
      }
    } catch {
      // Malformed JSON or plain string falls back to default cap.
    }
    return opts.clipDefault(opts.input, opts.defaultMax);
  }
  if (opts.input && typeof opts.input === "object" && !Array.isArray(opts.input)) {
    return clipUserFacingValue(opts.input, opts.messageMax, opts.defaultMax, false, opts.clipStr);
  }
  return opts.clipDefault(opts.input, opts.defaultMax);
}

/**
 * CAS-fenced tracker for stale `hc` non-error/non-auth `"blocked"` states superseded by a
 * real post-block user reply (or settled structured question) in the live session transcript.
 *
 * Invariants:
 * - Never activates before a post-block non-synthetic user reply or settled question occurs.
 * - Immediately invalidates whenever `hc` changes `rawSig`, whenever a real screen interaction
 *   (`menu`/`approval`/`auth`) or new `LiveQuestion` appears, or whenever an error fires.
 * - Tracks strict turn lifecycle (`working` -> `finished` on `turn_end`) with zero prose heuristics.
 */
export class StaleBlockedResumeTracker {
  private readonly entries = new Map<string, StaleBlockedResumeEntry>();

  get size(): number { return this.entries.size; }
  has(agentKey: string): boolean { return this.entries.has(agentKey); }
  delete(agentKey: string): boolean { return this.entries.delete(agentKey); }

  prune(liveKeys: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) if (!liveKeys.has(key)) this.entries.delete(key);
  }

  markResumed(agentKey: string, rawSig: string, sessionKey: string): boolean {
    const prev = this.entries.get(agentKey);
    if (prev && prev.rawSig === rawSig && prev.sessionKey === sessionKey && prev.phase === "working") return false;
    this.entries.set(agentKey, { rawSig, sessionKey, phase: "working" });
    return true;
  }

  markFinished(agentKey: string, rawSig: string, sessionKey: string): boolean {
    const prev = this.entries.get(agentKey);
    if (!prev || prev.rawSig !== rawSig || prev.sessionKey !== sessionKey || prev.phase === "finished") return false;
    this.entries.set(agentKey, { rawSig, sessionKey, phase: "finished" });
    return true;
  }

  resolve(agentKey: string, rawSig: string, sessionKey: string | undefined): StaleBlockedResumePhase | null {
    const entry = this.entries.get(agentKey);
    if (!entry) return null;
    if (!sessionKey || entry.rawSig !== rawSig || entry.sessionKey !== sessionKey) {
      this.entries.delete(agentKey);
      return null;
    }
    return entry.phase;
  }
}
