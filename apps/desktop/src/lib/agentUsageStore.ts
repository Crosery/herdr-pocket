import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  pickInlineQuotaSummary,
  type AgentUsageReport,
  type InlineQuotaSummary,
} from "@herdr-pocket/protocol";

/** Upper bound on cached per-agent usage snapshots (FIFO eviction prevents unbounded soak growth). */
export const MAX_CACHED_USAGE_AGENTS = 128;

const reportsByAgentKey = new Map<string, AgentUsageReport>();
const listenersByAgentKey = new Map<string, Set<() => void>>();

const NOOP_UNSUBSCRIBE = () => {};

function notifyAgentListeners(agentKey: string): void {
  const listeners = listenersByAgentKey.get(agentKey);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribeAgentUsageSnapshot(agentKey: string, listener: () => void): () => void {
  let listeners = listenersByAgentKey.get(agentKey);
  if (!listeners) {
    listeners = new Set();
    listenersByAgentKey.set(agentKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByAgentKey.get(agentKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByAgentKey.delete(agentKey);
    }
  };
}

/**
 * Stores or clears the latest `AgentUsageReport` for `agentKey` and notifies ONLY
 * subscribers bound to that exact key (zero cross-pane rerenders).
 */
export function setAgentUsageSnapshot(agentKey: string, report: AgentUsageReport | null): void {
  if (!agentKey) return;
  if (report === null) {
    if (!reportsByAgentKey.delete(agentKey)) return;
    notifyAgentListeners(agentKey);
    return;
  }

  const prev = reportsByAgentKey.get(agentKey);
  if (prev === report) return;

  if (!reportsByAgentKey.has(agentKey) && reportsByAgentKey.size >= MAX_CACHED_USAGE_AGENTS) {
    const oldestKey = reportsByAgentKey.keys().next().value;
    if (oldestKey !== undefined) {
      reportsByAgentKey.delete(oldestKey);
      notifyAgentListeners(oldestKey);
    }
  }

  reportsByAgentKey.set(agentKey, report);
  notifyAgentListeners(agentKey);
}

/** Reads the cached `AgentUsageReport` for `agentKey`, or `null` if unavailable. */
export function getAgentUsageSnapshot(agentKey: string): AgentUsageReport | null {
  if (!agentKey) return null;
  return reportsByAgentKey.get(agentKey) ?? null;
}

/**
 * Subscribes solely to `agentKey`'s usage snapshot via `useSyncExternalStore`.
 * Updates to other agents never trigger a rerender.
 */
export function useAgentUsageSnapshot(agentKey: string | undefined): AgentUsageReport | null {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      agentKey ? subscribeAgentUsageSnapshot(agentKey, onStoreChange) : NOOP_UNSUBSCRIBE,
    [agentKey],
  );
  const getSnapshot = useCallback(
    () => (agentKey ? getAgentUsageSnapshot(agentKey) : null),
    [agentKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Derives the inline OAuth quota summary for a single agent, subscribing ONLY to that
 * agent's usage snapshot and memoizing `pickInlineQuotaSummary(...)`.
 */
export function useAgentInlineQuota(
  agentKey: string | undefined,
  harness?: string,
  model?: string,
): InlineQuotaSummary | null {
  const report = useAgentUsageSnapshot(agentKey);
  const effectiveHarness = harness || report?.harness;
  const effectiveModel = model || report?.model;
  return useMemo(
    () => pickInlineQuotaSummary(report?.quotas, effectiveHarness, effectiveModel),
    [report?.quotas, effectiveHarness, effectiveModel],
  );
}

/** Resets all cached snapshots (intended for unit/regression tests). */
export function clearAgentUsageStoreForTest(): void {
  const affectedKeys = new Set<string>([
    ...reportsByAgentKey.keys(),
    ...listenersByAgentKey.keys(),
  ]);
  reportsByAgentKey.clear();
  for (const key of affectedKeys) {
    notifyAgentListeners(key);
  }
}
