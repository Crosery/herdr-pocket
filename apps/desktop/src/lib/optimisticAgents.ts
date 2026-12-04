import type { Agent } from "@herdr-pocket/protocol";

export const OPTIMISTIC_AGENT_TTL_MS = 8_000;
const MAX_OPTIMISTIC_ENTRIES = 64;

interface OptimisticAgentEntry {
  agent: Agent;
  expiresAt: number;
}

const optimisticAgents = new Map<string, OptimisticAgentEntry>();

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
}

/** Immediately removes an optimistic agent (e.g. when the user explicitly kills the terminal). */
export function clearOptimisticAgent(agentKey: string): void {
  if (!agentKey) return;
  optimisticAgents.delete(agentKey);
}

export function clearOptimisticAgentsForTest(): void {
  optimisticAgents.clear();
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
  for (const [key, entry] of optimisticAgents) {
    if (entry.expiresAt <= now) {
      optimisticAgents.delete(key);
      continue;
    }
    if (entry.agent.deviceId !== deviceId) continue;
    if (incomingKeys.has(key)) {
      optimisticAgents.delete(key);
      continue;
    }
    preserved.push(entry.agent);
  }
  if (preserved.length === 0) return incoming as Agent[];
  return [...preserved, ...incoming];
}
