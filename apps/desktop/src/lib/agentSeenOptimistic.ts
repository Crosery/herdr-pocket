import { liveStore } from "./store";

/** Short settle delay before dispatching `agent.seen` when a finished ("done") session is actively viewed. */
export const AGENT_SEEN_ACK_DELAY_MS = 120;

/**
 * Optimistically transitions a `"done"` agent to `"idle"` in `liveStore` on `agent.seen` dispatch
 * so the sidebar updates instantaneously without waiting for the hostd round-trip.
 * Returns `true` only when a matching `"done"` entry was flipped.
 */
export function optimisticallyMarkAgentSeenInLiveStore(
  deviceId: string,
  agentKey: string,
  expectedTurn?: number,
): boolean {
  let flipped = false;
  liveStore.set((prev) => {
    const list = prev.agents[deviceId];
    if (!list || list.length === 0) return prev;
    let changed = false;
    const nextList = list.map((a) => {
      if (a.key !== agentKey || a.status !== "done") return a;
      if (typeof expectedTurn === "number" && typeof a.turn === "number" && a.turn !== expectedTurn) {
        return a;
      }
      changed = true;
      return { ...a, status: "idle" as const };
    });
    if (!changed) return prev;
    flipped = true;
    return {
      ...prev,
      agents: { ...prev.agents, [deviceId]: nextList },
      rev: prev.rev + 1,
    };
  });
  return flipped;
}

/**
 * Restores an optimistically flipped `"idle"` agent back to `"done"` if the `agent.seen` RPC
 * rejects, without clobbering any newer status or turn that arrived in the meantime.
 */
export function revertOptimisticAgentSeenInLiveStore(
  deviceId: string,
  agentKey: string,
  expectedTurn?: number,
): boolean {
  let reverted = false;
  liveStore.set((prev) => {
    const list = prev.agents[deviceId];
    if (!list || list.length === 0) return prev;
    let changed = false;
    const nextList = list.map((a) => {
      if (a.key !== agentKey || a.status !== "idle") return a;
      if (typeof expectedTurn === "number" && typeof a.turn === "number" && a.turn !== expectedTurn) {
        return a;
      }
      changed = true;
      return { ...a, status: "done" as const };
    });
    if (!changed) return prev;
    reverted = true;
    return {
      ...prev,
      agents: { ...prev.agents, [deviceId]: nextList },
      rev: prev.rev + 1,
    };
  });
  return reverted;
}
