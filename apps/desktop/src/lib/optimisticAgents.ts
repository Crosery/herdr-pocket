import type { Agent } from "@herdr-pocket/protocol";

/** Legacy explicit TTL default (ms) preserved for direct callers & existing unit tests. */
export const OPTIMISTIC_AGENT_TTL_MS = 8_000;
/**
 * Safety backstop (ms) for unattached `awaiting_sync` entries registered without an explicit TTL,
 * covering busy `hostd` event-loop stalls while still preventing unbounded retention if a remote
 * host permanently drops before confirming. Entries in `"spawning"` phase or pinned by a live
 * local PTY attachment (`markLocalTerminalAttached`) never expire by clock.
 */
export const OPTIMISTIC_SYNC_BACKSTOP_MS = 30_000;
const MAX_OPTIMISTIC_ENTRIES = 64;
const MIN_EXPLICIT_TTL_MS = 500;
const MAX_EXPLICIT_TTL_MS = 60_000;

export type OptimisticAgentPhase = "spawning" | "awaiting_sync";

interface OptimisticAgentEntry {
  agent: Agent;
  phase: OptimisticAgentPhase;
  createdAt: number;
  /** `null` while actively `"spawning"` (bound deterministically to the in-flight RPC lifecycle). */
  expiresAt: number | null;
}

const optimisticAgents = new Map<string, OptimisticAgentEntry>();
const localAttachedCounts = new Map<string, number>();
let optimisticVersion = 0;
const optimisticListeners = new Set<() => void>();

function notifyOptimisticChange(): void {
  optimisticVersion += 1;
  for (const listener of optimisticListeners) {
    listener();
  }
}

function isPinnedEntry(key: string, entry: OptimisticAgentEntry): boolean {
  return entry.phase === "spawning" || (localAttachedCounts.get(key) ?? 0) > 0;
}

function isEntryExpired(key: string, entry: OptimisticAgentEntry, now: number): boolean {
  if (isPinnedEntry(key, entry)) return false;
  return entry.expiresAt !== null && entry.expiresAt <= now;
}

function pruneOverflowEntries(now: number): void {
  if (optimisticAgents.size <= MAX_OPTIMISTIC_ENTRIES) return;
  for (const [k, entry] of optimisticAgents) {
    if (isEntryExpired(k, entry, now)) optimisticAgents.delete(k);
  }
  while (optimisticAgents.size > MAX_OPTIMISTIC_ENTRIES) {
    let victim: string | undefined;
    for (const [k, entry] of optimisticAgents) {
      if (!isPinnedEntry(k, entry)) {
        victim = k;
        break;
      }
    }
    if (victim === undefined) victim = optimisticAgents.keys().next().value;
    if (victim === undefined) break;
    optimisticAgents.delete(victim);
  }
}

/** Monotonic revision bumped whenever an optimistic agent is registered, cleared, or reconciled. */
export function getOptimisticAgentsVersion(): number {
  return optimisticVersion;
}

/** Subscribes to optimistic-agent registry mutations (compatible with `useSyncExternalStore`). */
export function subscribeOptimisticAgents(listener: () => void): () => void {
  optimisticListeners.add(listener);
  return () => {
    optimisticListeners.delete(listener);
  };
}

/**
 * Returns the active optimistic lifecycle phase (`"spawning"` or `"awaiting_sync"`) for `agentKey`,
 * or `null` if confirmed/absent/expired.
 */
export function getOptimisticAgentPhase(
  agentKey: string | null | undefined,
  now = Date.now(),
): OptimisticAgentPhase | null {
  if (!agentKey) return null;
  const entry = optimisticAgents.get(agentKey);
  if (!entry) return null;
  if (isEntryExpired(agentKey, entry, now)) {
    optimisticAgents.delete(agentKey);
    return null;
  }
  return entry.phase;
}

/**
 * Returns true while `agentKey` is still an unconfirmed optimistic agent (registered locally
 * before `hostd` has published it in an authoritative `agents`/`snapshot` frame) and unexpired.
 */
export function isOptimisticAgentKey(agentKey: string, now = Date.now()): boolean {
  return getOptimisticAgentPhase(agentKey, now) !== null;
}

/** True while `agentKey` represents an in-flight spawn (`pending:...`) awaiting host creation reply. */
export function isPendingSpawnAgentKey(agentKey: string | null | undefined): boolean {
  if (!agentKey) return false;
  return optimisticAgents.get(agentKey)?.phase === "spawning";
}

/** True while `agentKey` is actively spawning or awaiting its first authoritative host snapshot. */
export function isAgentStartingOrSyncing(
  agentKey: string | null | undefined,
  now = Date.now(),
): boolean {
  return getOptimisticAgentPhase(agentKey, now) !== null;
}

/** True while at least one local Rust PTY view is actively attached to `agentKey`. */
export function isLocalTerminalAttached(agentKey: string | null | undefined): boolean {
  if (!agentKey) return false;
  return (localAttachedCounts.get(agentKey) ?? 0) > 0;
}

/**
 * Registers an in-flight spawn placeholder (`${hostId}/pending:...`) bound deterministically
 * to the spawn RPC lifecycle. Never expires via wall-clock TTL while the RPC is still running;
 * call `completePendingSpawn()` or `failPendingSpawn()` when the RPC settles.
 */
export function beginPendingSpawn(agent: Agent, now = Date.now()): void {
  if (!agent?.key || !agent.deviceId) return;
  optimisticAgents.set(agent.key, {
    agent,
    phase: "spawning",
    createdAt: now,
    expiresAt: null,
  });
  pruneOverflowEntries(now);
  notifyOptimisticChange();
}

/**
 * Atomically transitions an in-flight pending spawn to the real created `Agent` in `"awaiting_sync"`
 * phase, clearing `pendingKey` so stale frames can never resurrect the placeholder as a ghost.
 */
export function completePendingSpawn(
  pendingKey: string | null | undefined,
  realAgent: Agent,
  now = Date.now(),
): void {
  if (pendingKey) optimisticAgents.delete(pendingKey);
  if (!realAgent?.key || !realAgent.deviceId) {
    if (pendingKey) notifyOptimisticChange();
    return;
  }
  optimisticAgents.set(realAgent.key, {
    agent: realAgent,
    phase: "awaiting_sync",
    createdAt: now,
    expiresAt: now + OPTIMISTIC_SYNC_BACKSTOP_MS,
  });
  pruneOverflowEntries(now);
  notifyOptimisticChange();
}

/** Clears a failed or cancelled in-flight pending spawn placeholder immediately. */
export function failPendingSpawn(pendingKey: string | null | undefined): void {
  if (!pendingKey) return;
  if (optimisticAgents.delete(pendingKey)) {
    notifyOptimisticChange();
  }
}

/**
 * Registers a freshly created local/remote terminal or agent so an in-flight stale
 * `agents` or `snapshot` frame from `hostd` (captured before `hostd` observed the new
 * terminal) cannot temporarily erase it and flash the "Agent 已结束" empty pane.
 */
export function registerOptimisticAgent(
  agent: Agent,
  ttlMs?: number,
  now = Date.now(),
): void {
  if (!agent?.key || !agent.deviceId) return;
  const effectiveTtl =
    typeof ttlMs === "number" && Number.isFinite(ttlMs)
      ? Math.max(MIN_EXPLICIT_TTL_MS, Math.min(MAX_EXPLICIT_TTL_MS, ttlMs))
      : OPTIMISTIC_SYNC_BACKSTOP_MS;
  optimisticAgents.set(agent.key, {
    agent,
    phase: "awaiting_sync",
    createdAt: now,
    expiresAt: now + effectiveTtl,
  });
  pruneOverflowEntries(now);
  notifyOptimisticChange();
}

/**
 * Records deterministic live local PTY ownership for `agentKey` (`localTermAttach` succeeded).
 * While attached, an unconfirmed local terminal is never dropped by clock expiry even if `hostd`
 * is stalled under heavy load.
 */
export function markLocalTerminalAttached(agentKey: string): void {
  if (!agentKey) return;
  const prev = localAttachedCounts.get(agentKey) ?? 0;
  localAttachedCounts.set(agentKey, prev + 1);
  if (prev === 0 && optimisticAgents.has(agentKey)) {
    notifyOptimisticChange();
  }
}

/** Releases one local PTY view attachment on normal unmount/detach (does not treat the PTY as exited). */
export function markLocalTerminalDetached(agentKey: string): void {
  if (!agentKey) return;
  const prev = localAttachedCounts.get(agentKey) ?? 0;
  if (prev <= 1) {
    localAttachedCounts.delete(agentKey);
  } else {
    localAttachedCounts.set(agentKey, prev - 1);
  }
}

/**
 * Records deterministic local PTY close/EOF (`local-term://close`). Unpins local attachment and
 * clears any unconfirmed optimistic entry immediately so genuine quick shell exits surface accurately.
 */
export function markLocalTerminalClosed(agentKey: string): void {
  if (!agentKey) return;
  const hadAttach = localAttachedCounts.delete(agentKey);
  const hadOpt = optimisticAgents.delete(agentKey);
  if (hadAttach || hadOpt) {
    notifyOptimisticChange();
  }
}

/** Immediately removes an optimistic agent (e.g. when the user explicitly kills the terminal). */
export function clearOptimisticAgent(agentKey: string): void {
  if (!agentKey) return;
  const hadOpt = optimisticAgents.delete(agentKey);
  const hadAttach = localAttachedCounts.delete(agentKey);
  if (hadOpt || hadAttach) {
    notifyOptimisticChange();
  }
}

export function clearOptimisticAgentsForTest(): void {
  const hadAny = optimisticAgents.size > 0 || localAttachedCounts.size > 0;
  optimisticAgents.clear();
  localAttachedCounts.clear();
  if (hadAny) notifyOptimisticChange();
}

/**
 * Merges still-fresh optimistic agents for `deviceId` into an authoritative `incoming` list.
 * Any optimistic agent that now appears in `incoming` is reconciled and cleared immediately
 * so subsequent genuine exits remove it cleanly.
 */
export function mergeOptimisticAgents(
  deviceId: string,
  incoming: readonly Agent[],
  now = Date.now(),
): Agent[] {
  if (optimisticAgents.size === 0) return incoming as Agent[];
  const incomingKeys = new Set<string>();
  for (let i = 0; i < incoming.length; i += 1) {
    incomingKeys.add(incoming[i]!.key);
  }
  const preserved: Agent[] = [];
  let mutated = false;
  for (const [key, entry] of optimisticAgents) {
    if (entry.agent.deviceId !== deviceId) {
      if (isEntryExpired(key, entry, now)) {
        optimisticAgents.delete(key);
        mutated = true;
      }
      continue;
    }
    if (incomingKeys.has(key)) {
      optimisticAgents.delete(key);
      mutated = true;
      continue;
    }
    if (isEntryExpired(key, entry, now)) {
      optimisticAgents.delete(key);
      mutated = true;
      continue;
    }
    preserved.push(entry.agent);
  }
  if (mutated) notifyOptimisticChange();
  if (preserved.length === 0) return incoming as Agent[];
  return [...preserved, ...incoming];
}
