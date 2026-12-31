import type { Agent } from "@herdr-pocket/protocol";
import { agentSpace, liveStore } from "./store";

/** Short settle delay before dispatching `agent.seen` when a finished ("done") session is actively viewed. */
export const AGENT_SEEN_ACK_DELAY_MS = 120;

export interface AgentSeenVisibilityGuardInput {
  visible: boolean;
  /** Current top-level workbench mode; when `"assistant"` or `"tasks"`, a hidden/mounted workbench MUST NOT dispatch `agent.seen`. */
  workbenchMode?: "work" | "assistant" | "tasks";
  overlayOpenCount: number;
  settingsOpen: boolean;
  paletteOpen: boolean;
  winFocused: boolean;
}

/**
 * Pure gate ensuring `agent.seen` (and incident attention acks) only fire when the workbench pane
 * is genuinely visible to the user — never while hidden behind `"assistant"` mode or overlays.
 */
export function canMarkAgentSeenWhenActive(input: AgentSeenVisibilityGuardInput): boolean {
  return Boolean(
    input.visible &&
      input.workbenchMode !== "assistant" &&
      input.workbenchMode !== "tasks" &&
      input.overlayOpenCount === 0 &&
      !input.settingsOpen &&
      !input.paletteOpen &&
      input.winFocused,
  );
}

/**
 * Pure visibility predicate for the topbar workbench tool drawer portal:
 * switching into `"assistant"` mode (whether by mouse or keyboard) MUST hide/close the drawer.
 */
export function shouldShowWorkbenchToolboxDrawer(opts: {
  toolboxOpen: boolean;
  workbenchMode?: "work" | "assistant" | "tasks";
}): boolean {
  return Boolean(opts.toolboxOpen && opts.workbenchMode !== "assistant" && opts.workbenchMode !== "tasks");
}

export interface DoneAckCandidate {
  deviceId: string;
  key: string;
  turn?: number;
}

/**
 * Collects the target `"done"` agent plus any sibling `"done"` non-shell agents in the exact same
 * space (`deviceId` + space name). Keeps `"done"` notifications in OTHER spaces untouched so opening
 * or acknowledging one finished instance clears sibling finished badges in that space together.
 */
export function collectSameSpaceDoneTargets(
  byHost: Record<string, Agent[]>,
  target: Pick<Agent, "deviceId" | "key" | "where" | "turn">,
): DoneAckCandidate[] {
  const list = byHost[target.deviceId] ?? [];
  const space = agentSpace(target);
  const out: DoneAckCandidate[] = [
    { deviceId: target.deviceId, key: target.key, turn: target.turn },
  ];
  if (!space) return out;
  for (const a of list) {
    if (a.key === target.key || a.isShell || a.status !== "done") continue;
    if (agentSpace(a) === space) {
      out.push({ deviceId: a.deviceId, key: a.key, turn: a.turn });
    }
  }
  return out;
}

const sharedInFlightSeenMarks = new Set<string>();

/**
 * Optimistically transitions `target` and all same-space `"done"` siblings to `"idle"` and sends
 * deduplicated `agent.seen` RPCs with per-agent turn-guarded rollback on failure.
 */
export function acknowledgeAgentAndSpaceSiblings(
  target: Pick<Agent, "deviceId" | "key" | "where" | "turn">,
  sendSeen: (deviceId: string, params: { agent: string; turn?: number }) => Promise<unknown>,
): DoneAckCandidate[] {
  const candidates = collectSameSpaceDoneTargets(liveStore.get().agents, target);
  const dispatched: DoneAckCandidate[] = [];
  for (const item of candidates) {
    const mark = `${item.key}:${item.turn ?? ""}`;
    if (sharedInFlightSeenMarks.has(mark)) continue;
    sharedInFlightSeenMarks.add(mark);
    dispatched.push(item);
    const didOptimisticFlip = optimisticallyMarkAgentSeenInLiveStore(
      item.deviceId,
      item.key,
      item.turn,
    );
    void sendSeen(item.deviceId, {
      agent: item.key,
      ...(typeof item.turn === "number" ? { turn: item.turn } : {}),
    })
      .catch(() => {
        if (didOptimisticFlip) {
          revertOptimisticAgentSeenInLiveStore(item.deviceId, item.key, item.turn);
        }
      })
      .finally(() => {
        sharedInFlightSeenMarks.delete(mark);
      });
  }
  return dispatched;
}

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
