import { useMemo } from "react";
import type { HostUsageResult, HostUsageWindow, UsageRow } from "@herdr-pocket/protocol";
import { createStore } from "./store";
import { rpcCall } from "./relay";
import type { HostQuotaTarget } from "./hostQuotasStore";

/** Client-side polling interval (ms) for host-wide API spend snapshots. */
export const HOST_USAGE_POLL_MS = 90_000;
/** Timeout (ms) for `host.usage` RPC reads. */
const HOST_USAGE_RPC_TIMEOUT_MS = 10_000;
/** Maximum concurrent `host.usage` RPCs during multi-host aggregation fan-out. */
const MAX_CONCURRENT_USAGE_RPCS = 4;
/** Maximum rows retained per dimension after merging across hosts. */
const MAX_MERGED_GROUP_ROWS = 10;
const MAX_MERGED_DAY_ROWS = 35;

export interface HostUsageEntry {
  result: HostUsageResult | null;
  loading: boolean;
  loaded: boolean;
  unsupported: boolean;
  updatedAt: number;
}

interface HostUsageStoreState {
  /** Keyed by `${hostId}::${window}` */
  byKey: Record<string, HostUsageEntry>;
}

const EMPTY_ENTRY: HostUsageEntry = {
  result: null,
  loading: false,
  loaded: false,
  unsupported: false,
  updatedAt: 0,
};

const EMPTY_TOTAL: UsageRow = {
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

export const hostUsageStore = createStore<HostUsageStoreState>({ byKey: {} });

const inflightMap = new Map<string, Promise<HostUsageEntry>>();

function entryKey(hostId: string, window: HostUsageWindow): string {
  return `${hostId}::${window}`;
}

export function getHostUsageSnapshot(hostId: string, window: HostUsageWindow): HostUsageEntry {
  return hostUsageStore.get().byKey[entryKey(hostId, window)] ?? EMPTY_ENTRY;
}

export async function fetchHostUsage(
  hostId: string,
  window: HostUsageWindow,
  opts?: { forceRefresh?: boolean },
): Promise<HostUsageEntry> {
  const key = entryKey(hostId, window);
  const existing = inflightMap.get(key);
  if (existing) return existing;

  const prev = getHostUsageSnapshot(hostId, window);
  if (prev.unsupported && !opts?.forceRefresh) return prev;

  hostUsageStore.set((st) => ({
    byKey: {
      ...st.byKey,
      [key]: { ...prev, loading: true },
    },
  }));

  const task = (async (): Promise<HostUsageEntry> => {
    try {
      const res = await rpcCall(
        hostId,
        "host.usage",
        { window, ...(opts?.forceRefresh ? { forceRefresh: true } : {}) },
        HOST_USAGE_RPC_TIMEOUT_MS,
      );
      const next: HostUsageEntry = {
        result: res,
        loading: false,
        loaded: true,
        unsupported: false,
        updatedAt: res.fetchedAt || Date.now(),
      };
      hostUsageStore.set((st) => ({
        byKey: { ...st.byKey, [key]: next },
      }));
      return next;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      const unsupported = code === "unsupported" || code === "method_not_found";
      const next: HostUsageEntry = {
        ...prev,
        loading: false,
        loaded: true,
        unsupported: prev.unsupported || unsupported,
      };
      hostUsageStore.set((st) => ({
        byKey: { ...st.byKey, [key]: next },
      }));
      return next;
    } finally {
      inflightMap.delete(key);
    }
  })();

  inflightMap.set(key, task);
  return task;
}

export async function fetchMultiHostUsage(
  hosts: readonly HostQuotaTarget[],
  window: HostUsageWindow,
  opts?: { forceRefresh?: boolean },
): Promise<void> {
  const uniqueIds = [...new Set(hosts.map((h) => h.id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return;

  let cursor = 0;
  const workerCount = Math.min(MAX_CONCURRENT_USAGE_RPCS, uniqueIds.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < uniqueIds.length) {
        const idx = cursor;
        cursor += 1;
        await fetchHostUsage(uniqueIds[idx]!, window, opts);
      }
    }),
  );
}

function mergeUsageRows(lists: readonly (readonly UsageRow[])[], mode: "cost" | "day"): UsageRow[] {
  const map = new Map<string, UsageRow>();
  for (const list of lists) {
    for (const row of list) {
      const mergeKey = mode === "day" ? row.key : (row.label || row.key).trim().toLowerCase();
      if (!mergeKey) continue;
      const cur = map.get(mergeKey);
      if (!cur) {
        map.set(mergeKey, { ...row });
      } else {
        cur.sessions += row.sessions;
        cur.steps += row.steps;
        cur.prompts += row.prompts;
        cur.input += row.input;
        cur.output += row.output;
        cur.cacheRead += row.cacheRead;
        cur.cacheWrite += row.cacheWrite;
        cur.costUsd = Number((cur.costUsd + row.costUsd).toFixed(4));
      }
    }
  }
  const merged = [...map.values()];
  if (mode === "day") {
    return merged.sort((a, b) => a.key.localeCompare(b.key)).slice(-MAX_MERGED_DAY_ROWS);
  }
  return merged
    .sort((a, b) => {
      if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
      if (a.costUsd === 0 && b.costUsd === 0) {
        return b.input + b.output + b.cacheRead + b.cacheWrite - (a.input + a.output + a.cacheRead + a.cacheWrite);
      }
      return 0;
    })
    .slice(0, MAX_MERGED_GROUP_ROWS);
}

export interface AggregatedHostUsage {
  window: HostUsageWindow;
  available: boolean;
  loading: boolean;
  anyLoaded: boolean;
  updatedAt: number;
  total: UsageRow;
  byHarness: UsageRow[];
  byProject: UsageRow[];
  byModel: UsageRow[];
  byDay: UsageRow[];
}

export function aggregateMultiHostUsage(
  hosts: readonly HostQuotaTarget[],
  window: HostUsageWindow,
  byKey: Record<string, HostUsageEntry>,
): AggregatedHostUsage {
  let available = false;
  let loading = false;
  let anyLoaded = false;
  let updatedAt = 0;
  const total: UsageRow = { ...EMPTY_TOTAL };
  const harnessLists: UsageRow[][] = [];
  const projectLists: UsageRow[][] = [];
  const modelLists: UsageRow[][] = [];
  const dayLists: UsageRow[][] = [];

  for (const h of hosts) {
    const entry = byKey[entryKey(h.id, window)];
    if (!entry) continue;
    if (entry.loading) loading = true;
    if (entry.loaded) anyLoaded = true;
    if (entry.updatedAt > updatedAt) updatedAt = entry.updatedAt;
    const res = entry.result;
    if (!res || !res.available) continue;
    available = true;
    total.sessions += res.total.sessions;
    total.steps += res.total.steps;
    total.prompts += res.total.prompts;
    total.input += res.total.input;
    total.output += res.total.output;
    total.cacheRead += res.total.cacheRead;
    total.cacheWrite += res.total.cacheWrite;
    total.costUsd = Number((total.costUsd + res.total.costUsd).toFixed(4));
    harnessLists.push(res.byHarness);
    projectLists.push(res.byProject);
    modelLists.push(res.byModel);
    dayLists.push(res.byDay);
  }

  return {
    window,
    available,
    loading,
    anyLoaded,
    updatedAt,
    total,
    byHarness: mergeUsageRows(harnessLists, "cost"),
    byProject: mergeUsageRows(projectLists, "cost"),
    byModel: mergeUsageRows(modelLists, "cost"),
    byDay: mergeUsageRows(dayLists, "day"),
  };
}

export function useMultiHostUsage(
  hosts: readonly HostQuotaTarget[],
  window: HostUsageWindow,
): AggregatedHostUsage {
  const byKey = hostUsageStore.use((s) => s.byKey);
  return useMemo(() => aggregateMultiHostUsage(hosts, window, byKey), [byKey, hosts, window]);
}
