import type { Agent } from "@herdr-pocket/protocol";

export const OPTIMISTIC_AGENT_TTL_MS = 8_000;
const MAX_OPTIMISTIC_ENTRIES = 64;

interface OptimisticAgentEntry {
  agent: Agent;
  expiresAt: number;
}

const optimisticAgents = new Map<string, OptimisticAgentEntry>();
let optimisticVersion = 0;
const optimisticListeners = new Set<() => void>();

function notifyOptimisticChange(): void {
  optimisticVersion += 1;
  for (const listener of optimisticListeners) {
    listener();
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
 * Returns true while `agentKey` is still an unconfirmed optimistic agent (registered locally
 * before `hostd` has published it in an authoritative `agents`/`snapshot` frame) and unexpired.
 */
export function isOptimisticAgentKey(agentKey: string, now = Date.now()): boolean {
  if (!agentKey) return false;
  const entry = optimisticAgents.get(agentKey);
  if (!entry) return false;
  if (entry.expiresAt <= now) {
    optimisticAgents.delete(agentKey);
    return false;
  }
  return true;
}

/**
 * Registers a freshly created local/remote terminal or agent so an in-flight stale
 * `agents` or `snapshot` frame from `hostd` (captured before `hostd` observed the new
 * terminal) cannot temporarily erase it and flash the "Agent 已结束" empty pane.
 */
export function registerOptimisticAgent(
  agent: Agent,
  ttlMs = OPTIMISTIC_AGENT_TTL_MS,
  now = Date.now(),
): void {
  if (!agent?.key || !agent.deviceId) return;
  const clampedTtl = Math.max(500, Math.min(30_000, ttlMs));
  optimisticAgents.set(agent.key, {
    agent,
    expiresAt: now + clampedTtl,
  });
  if (optimisticAgents.size > MAX_OPTIMISTIC_ENTRIES) {
    for (const [k, entry] of optimisticAgents) {
      if (entry.expiresAt <= now) optimisticAgents.delete(k);
    }
    while (optimisticAgents.size > MAX_OPTIMISTIC_ENTRIES) {
      const oldest = optimisticAgents.keys().next().value;
      if (oldest === undefined) break;
      optimisticAgents.delete(oldest);
    }
  }
  notifyOptimisticChange();
}

/** Immediately removes an optimistic agent (e.g. when the user explicitly kills the terminal). */
export function clearOptimisticAgent(agentKey: string): void {
  if (!agentKey) return;
  if (optimisticAgents.delete(agentKey)) {
    notifyOptimisticChange();
  }
}

export function clearOptimisticAgentsForTest(): void {
  const hadAny = optimisticAgents.size > 0;
  optimisticAgents.clear();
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
    if (entry.expiresAt <= now) {
      optimisticAgents.delete(key);
      mutated = true;
      continue;
    }
    if (entry.agent.deviceId !== deviceId) continue;
    if (incomingKeys.has(key)) {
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
