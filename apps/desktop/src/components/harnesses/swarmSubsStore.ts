import { useCallback, useSyncExternalStore } from "react";
import type { SubSession } from "@herdr-pocket/protocol";
import { rpcCall } from "../../lib/relay";
export {
  clearSwarmMessageSignalsForTest,
  extractSwarmMessageSignals,
  getSwarmMessageSignals,
  setSwarmMessageSignals,
  SWARM_QUEEN_KEY,
  useSwarmMessageSignals,
  type SwarmMessageSignal,
  type SwarmMessageSourceKind,
} from "../../lib/swarmMessageSignals";

const MAX_CACHED_AGENTS = 64;
const SWARM_SUBS_RPC_TIMEOUT_MS = 10_000;

export interface SwarmSubsEntry {
  items: SubSession[];
  loading: boolean;
  fetchedAt: number;
}

const EMPTY_ENTRY: SwarmSubsEntry = Object.freeze({
  items: [],
  loading: false,
  fetchedAt: 0,
});

const entries = new Map<string, SwarmSubsEntry>();
const listeners = new Map<string, Set<() => void>>();
const inFlight = new Map<string, Promise<SubSession[]>>();

const NOOP = () => {};

function emit(agentKey: string): void {
  const set = listeners.get(agentKey);
  if (!set || set.size === 0) return;
  for (const fn of [...set]) fn();
}

function writeEntry(agentKey: string, next: SwarmSubsEntry): void {
  if (!entries.has(agentKey) && entries.size >= MAX_CACHED_AGENTS) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) {
      entries.delete(oldest);
      emit(oldest);
    }
  }
  entries.set(agentKey, next);
  emit(agentKey);
}

/** Hydrates the shared subagent roster cache from AgentsView or InstanceRuntimePopover. */
export function setSwarmSubsSnapshot(agentKey: string, items: SubSession[]): void {
  if (!agentKey) return;
  const prev = entries.get(agentKey);
  if (prev && !prev.loading && prev.items === items) return;
  writeEntry(agentKey, { items, loading: false, fetchedAt: Date.now() });
}

/** Single-flight SWR fetch of `subagents.list` for sidebar Swarm tree expansion. */
export function fetchSwarmSubs(deviceId: string, agentKey: string): Promise<SubSession[]> {
  if (!deviceId || !agentKey) return Promise.resolve([]);
  const existing = inFlight.get(agentKey);
  if (existing) return existing;

  const prev = entries.get(agentKey);
  writeEntry(agentKey, {
    items: prev?.items ?? [],
    loading: true,
    fetchedAt: prev?.fetchedAt ?? 0,
  });

  const promise = rpcCall(deviceId, "session.children", { agent: agentKey }, SWARM_SUBS_RPC_TIMEOUT_MS)
    .then((res) => {
      const items = Array.isArray(res?.sessions) ? res.sessions : [];
      writeEntry(agentKey, { items, loading: false, fetchedAt: Date.now() });
      return items;
    })
    .catch(() => {
      const cur = entries.get(agentKey);
      writeEntry(agentKey, {
        items: cur?.items ?? [],
        loading: false,
        fetchedAt: cur?.fetchedAt ?? 0,
      });
      return cur?.items ?? [];
    })
    .finally(() => {
      inFlight.delete(agentKey);
    });

  inFlight.set(agentKey, promise);
  return promise;
}

export function useSwarmSubs(agentKey: string | undefined): SwarmSubsEntry {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!agentKey) return NOOP;
      let set = listeners.get(agentKey);
      if (!set) {
        set = new Set();
        listeners.set(agentKey, set);
      }
      set.add(onStoreChange);
      return () => {
        const cur = listeners.get(agentKey);
        if (!cur) return;
        cur.delete(onStoreChange);
        if (cur.size === 0) listeners.delete(agentKey);
      };
    },
    [agentKey],
  );
  const getSnapshot = useCallback(
    () => (agentKey ? (entries.get(agentKey) ?? EMPTY_ENTRY) : EMPTY_ENTRY),
    [agentKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Custom event dispatched when a user selects a specific Swarm worker from the Sidebar Agent list. */
export const POCKET_SELECT_SUBAGENT_EVENT = "pocket:select-subagent";

export interface PocketSelectSubagentDetail {
  agentKey: string;
  sub: SubSession;
  aside?: boolean;
}
