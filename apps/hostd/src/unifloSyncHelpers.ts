/**
 * Cohesive sync & flight-isolation helpers for `UnifloAdapter`.
 *
 * 1. `UnifloEventsFlightCoordinator` structurally separates foreground `"interactive"` head
 *    flights from `"background"` stale-refresh flights so a foreground user request can NEVER
 *    join a slower background-lane flight and inherit its failure/timeout.
 * 2. `computeChildrenRevision` derives a live subsession-scoped cache revision so busy parent
 *    chat streams (e.g., Swarm coordinators emitting dozens of tool/text tokens per second) do
 *    not thrash `session.children` caches when zero child sessions changed.
 * 3. `collectLiveDescendantsFromIndex` gathers descendant sub-sessions directly from the live
 *    in-memory index during `sessionUsage` (zero extra `/v1/sessions?q=parent:` HTTP hops).
 * 4. `isSubagentLifecycleToolName` scopes live SSE `childrenCache` invalidation strictly to
 *    subagent/swarm lifecycle tools rather than unrelated file/shell tool calls.
 */

export type UnifloEventsPriority = "interactive" | "background";

export interface EventsInflightEntry<R> {
  limit: number;
  dispatched: boolean;
  servedStale: boolean;
  promise: Promise<R>;
}

/**
 * Priority-isolated single-flight coordinator for head `session.events` reads.
 *
 * Invariant:
 * - `"interactive"` callers ONLY join `"interactive"` flights (never a `"background"` lane flight).
 * - `"background"` callers may free-ride on an active `"interactive"` flight, or coalesce onto an
 *   existing `"background"` flight, and never overwrite the `"interactive"` slot.
 */
export class UnifloEventsFlightCoordinator<R> {
  private readonly interactive = new Map<string, EventsInflightEntry<R>>();
  private readonly background = new Map<string, EventsInflightEntry<R>>();

  getJoinable(sessionKey: string, priority: UnifloEventsPriority): EventsInflightEntry<R> | undefined {
    const fg = this.interactive.get(sessionKey);
    if (fg) return fg;
    return priority === "background" ? this.background.get(sessionKey) : undefined;
  }

  getActive(sessionKey: string, priority: UnifloEventsPriority): EventsInflightEntry<R> | undefined {
    return (priority === "interactive" ? this.interactive : this.background).get(sessionKey);
  }

  set(sessionKey: string, priority: UnifloEventsPriority, entry: EventsInflightEntry<R>): void {
    (priority === "interactive" ? this.interactive : this.background).set(sessionKey, entry);
  }

  deleteIf(sessionKey: string, priority: UnifloEventsPriority, entry: EventsInflightEntry<R>): void {
    const map = priority === "interactive" ? this.interactive : this.background;
    if (map.get(sessionKey) === entry) map.delete(sessionKey);
  }

  deleteSession(sessionKey: string): void {
    this.interactive.delete(sessionKey);
    this.background.delete(sessionKey);
  }

  clear(): void {
    this.interactive.clear();
    this.background.clear();
  }
}

const SUBAGENT_LIFECYCLE_TOOL_RE =
  /^(?:invoke_subagent|manage_subagents|swarm|agent|task|spawn_agent|close_agent|send_input|wait|subagent[_-].*)$/i;

/** True only for tool calls that can create, rename, assign, or stop subagent/swarm sessions. */
export function isSubagentLifecycleToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const clean = name.trim();
  return clean.length > 0 && SUBAGENT_LIFECYCLE_TOOL_RE.test(clean);
}

export interface LiveChildRevisionRecord {
  status?: string;
  status_reason?: string;
  updated_at?: number;
  parent_call?: string;
  role?: string;
  agent_role?: string;
  title?: string;
}

/**
 * Computes a deterministic cache revision for `session.children` reads.
 * When the live SSE subsession index is complete, revision depends solely on the parent's direct
 * children and subagent-lifecycle tool epoch — completely decoupled from parent chat token churn.
 */
export function computeChildrenRevision(
  parentKey: string,
  opts: {
    live: boolean;
    subSessionsLoaded: boolean;
    subSessionsTruncated: boolean;
    lastSubRefreshAt: number;
    childByParent: ReadonlyMap<string, ReadonlyMap<string, "idle" | "work">>;
    subSessionsByKey: ReadonlyMap<string, LiveChildRevisionRecord>;
    childrenToolEpoch: number;
    fallbackRevision: number;
  },
): string {
  if (!opts.live || !opts.subSessionsLoaded || opts.subSessionsTruncated || opts.lastSubRefreshAt <= 0) {
    return `poll:${opts.fallbackRevision}`;
  }
  const direct = opts.childByParent.get(parentKey);
  if (!direct || direct.size === 0) {
    return `live:${opts.childrenToolEpoch}:0`;
  }
  const parts: string[] = [];
  for (const [childKey, liveState] of direct.entries()) {
    const sub = opts.subSessionsByKey.get(childKey);
    const updated = typeof sub?.updated_at === "number" ? sub.updated_at : 0;
    const role = sub?.role || sub?.agent_role || "";
    const reason = sub?.status_reason || "";
    const call = sub?.parent_call || "";
    parts.push(`${childKey}=${liveState}:${updated}:${call}:${role}:${reason}`);
  }
  parts.sort();
  return `live:${opts.childrenToolEpoch}:${parts.join("|")}`;
}

/**
 * Collects up to `maxDescendants` descendant sub-sessions via bounded BFS over an async child-page fetcher.
 */
export async function fetchDescendantsBfs<T extends { key: string }>(
  rootKey: string,
  fetchChildren: (parentKey: string) => Promise<T[]>,
  hasKnownChildren: (key: string) => boolean,
  maxDepth = 3,
  maxDescendants = 80,
): Promise<T[]> {
  const descendants: T[] = [];
  const visited = new Set<string>([rootKey]);
  let frontier = [rootKey];
  for (let depth = 0; depth < maxDepth && frontier.length > 0 && descendants.length < maxDescendants; depth += 1) {
    const lists = await Promise.all(frontier.slice(0, 10).map(fetchChildren));
    frontier = [];
    for (const list of lists) {
      for (const child of Array.isArray(list) ? list : []) {
        if (!child?.key || visited.has(child.key)) continue;
        visited.add(child.key);
        descendants.push(child);
        if (hasKnownChildren(child.key) && descendants.length < maxDescendants) frontier.push(child.key);
      }
    }
  }
  return descendants;
}

/**
 * Collects up to `maxDescendants` descendant sub-sessions within `maxDepth` hops directly from
 * the in-memory live index (0 HTTP calls), preserving cycle safety and breadth-first ordering.
 */
export function collectLiveDescendantsFromIndex<T extends { key: string }>(
  rootKey: string,
  childByParent: ReadonlyMap<string, ReadonlyMap<string, "idle" | "work">>,
  subSessionsByKey: ReadonlyMap<string, T>,
  maxDepth = 3,
  maxDescendants = 80,
): T[] {
  const descendants: T[] = [];
  const visited = new Set<string>([rootKey]);
  let frontier: string[] = [rootKey];
  for (let depth = 0; depth < maxDepth && frontier.length > 0 && descendants.length < maxDescendants; depth += 1) {
    const nextFrontier: string[] = [];
    for (const parentKey of frontier) {
      const direct = childByParent.get(parentKey);
      if (!direct || direct.size === 0) continue;
      for (const childKey of direct.keys()) {
        if (visited.has(childKey)) continue;
        visited.add(childKey);
        const child = subSessionsByKey.get(childKey);
        if (!child) continue;
        descendants.push(child);
        if (descendants.length >= maxDescendants) break;
        if ((childByParent.get(childKey)?.size ?? 0) > 0) {
          nextFrontier.push(childKey);
        }
      }
      if (descendants.length >= maxDescendants) break;
    }
    frontier = nextFrontier;
  }
  return descendants;
}
