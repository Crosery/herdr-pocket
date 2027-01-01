import type { Agent } from "@herdr-pocket/protocol";

export interface MobileLiveAgentsStoreLike {
  getState: () => { agents: Record<string, Agent[]> };
  setState: (
    updater:
      | { agents: Record<string, Agent[]> }
      | ((prev: { agents: Record<string, Agent[]> }) => { agents: Record<string, Agent[]> } | Record<string, never>),
  ) => void;
}

/**
 * Active in-flight `agent.seen` marks keyed by `agent.key` -> expected `turn` (or `null` when unturned).
 * Purely state-driven (added before RPC dispatch, removed in `.finally()`), preventing stale mid-flight
 * heartbeats from flickering `"idle"` back to `"done"` before hostd acknowledges `agent.seen`.
 */
const inFlightSeenByKey = new Map<string, number | null>();

function turnMatches(expectedTurn: number | undefined, currentTurn: number | undefined): boolean {
  if (typeof expectedTurn === "number" && typeof currentTurn === "number") {
    return currentTurn === expectedTurn;
  }
  return true;
}

/**
 * Returns an agent projected through any actively in-flight `agent.seen` RPC for the exact same turn
 * so mid-flight hostd heartbeats do not flicker an optimistically viewed `"idle"` row back to `"done"`.
 */
export function reconcileAgentWithInFlightSeen(agent: Agent): Agent {
  if (agent.status !== "done") return agent;
  if (!inFlightSeenByKey.has(agent.key)) return agent;
  const expected = inFlightSeenByKey.get(agent.key);
  if (expected !== null && typeof agent.turn === "number" && agent.turn !== expected) {
    return agent;
  }
  return { ...agent, status: "idle" };
}

/**
 * Optimistically flips a `"done"` agent to `"idle"` inside the live store so returning to the list
 * reflects viewed state in 0ms without waiting for hostd's next snapshot heartbeat.
 * Guarded by `expectedTurn` so a newer turn is never overwritten.
 */
export function optimisticallyMarkMobileAgentSeen(
  store: MobileLiveAgentsStoreLike,
  deviceId: string,
  agentKey: string,
  expectedTurn?: number,
): boolean {
  if (!store || typeof store.setState !== "function") return false;
  let flipped = false;
  store.setState((prev) => {
    const list = prev.agents[deviceId];
    if (!list || list.length === 0) return prev;
    let changed = false;
    const nextList = list.map((a) => {
      if (a.key !== agentKey || a.status !== "done") return a;
      if (!turnMatches(expectedTurn, a.turn)) return a;
      changed = true;
      return { ...a, status: "idle" as const };
    });
    if (!changed) return prev;
    flipped = true;
    return { agents: { ...prev.agents, [deviceId]: nextList } };
  });
  return flipped;
}

/**
 * Reverts an optimistically flipped `"idle"` agent back to `"done"` if the `agent.seen` RPC rejects,
 * guarded by `expectedTurn` and current `status === "idle"` so newer turns or `"working"`/`"blocked"`
 * transitions are never clobbered.
 */
export function revertOptimisticMobileAgentSeen(
  store: MobileLiveAgentsStoreLike,
  deviceId: string,
  agentKey: string,
  expectedTurn?: number,
): boolean {
  if (!store || typeof store.setState !== "function") return false;
  let reverted = false;
  store.setState((prev) => {
    const list = prev.agents[deviceId];
    if (!list || list.length === 0) return prev;
    let changed = false;
    const nextList = list.map((a) => {
      if (a.key !== agentKey || a.status !== "idle") return a;
      if (!turnMatches(expectedTurn, a.turn)) return a;
      changed = true;
      return { ...a, status: "done" as const };
    });
    if (!changed) return prev;
    reverted = true;
    return { agents: { ...prev.agents, [deviceId]: nextList } };
  });
  return reverted;
}

export interface MarkMobileAgentSeenOptions {
  store: MobileLiveAgentsStoreLike;
  deviceId: string;
  agentKey: string;
  turn?: number;
  seenSent: Set<string>;
  sendSeen: (deviceId: string, params: { agent: string; turn?: number }) => Promise<unknown>;
}

/**
 * End-to-end optimistic `agent.seen` dispatcher aligned with Desktop `agentSeenOptimistic.ts`:
 * 1. Deduplicates by `${agentKey}:${turn ?? ""}`.
 * 2. Immediately transitions `status: "done" -> "idle"` in `store` (0ms UI update).
 * 3. Protects the in-flight transition from mid-flight stale `"done"` heartbeats for the same turn.
 * 4. Reverts cleanly (turn-guarded) and clears dedupe mark if `sendSeen` rejects.
 */
export function markMobileAgentSeenOptimistic(opts: MarkMobileAgentSeenOptions): Promise<boolean> {
  const { store, deviceId, agentKey, turn, seenSent, sendSeen } = opts;
  const mark = `${agentKey}:${turn ?? ""}`;
  if (seenSent.has(mark)) return Promise.resolve(false);
  seenSent.add(mark);
  const expectedTurn = typeof turn === "number" ? turn : undefined;
  const didFlip = optimisticallyMarkMobileAgentSeen(store, deviceId, agentKey, expectedTurn);
  const guardToken = expectedTurn ?? null;
  inFlightSeenByKey.set(agentKey, guardToken);

  return sendSeen(deviceId, {
    agent: agentKey,
    ...(expectedTurn !== undefined ? { turn: expectedTurn } : {}),
  })
    .then(() => true)
    .catch(() => {
      seenSent.delete(mark);
      if (didFlip) {
        revertOptimisticMobileAgentSeen(store, deviceId, agentKey, expectedTurn);
      }
      return false;
    })
    .finally(() => {
      if (inFlightSeenByKey.get(agentKey) === guardToken) {
        inFlightSeenByKey.delete(agentKey);
      }
    });
}

/** Test-only reset for in-flight seen guard state. */
export function resetInFlightMobileSeenForTest(): void {
  inFlightSeenByKey.clear();
}
