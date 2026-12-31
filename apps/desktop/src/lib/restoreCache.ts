import type { RestorableSession, RestoreListParams } from "@herdr-pocket/protocol";
import type { RestoreCacheState } from "./recoveryFilter.ts";
import { rpcCall } from "./relay.ts";
import { createStore } from "./store.ts";

export const restoreCacheStore = createStore<RestoreCacheState>({
  byHost: {},
  updatedAt: 0,
});

const restorePollInFlight = new Map<string, Promise<void>>();

/**
 * Fetches `restore.list` across online hosts (single-flight deduplicated, zero background timers).
 * Pass `includeUnifloRecent: false` for lightweight connect-time badge checks.
 */
export async function pollRestoreHosts(
  hostIds: readonly string[],
  opts?: RestoreListParams,
): Promise<void> {
  if (!hostIds.length) return;
  const includeUnifloRecent = opts?.includeUnifloRecent !== false;
  const includeLive = opts?.includeLive === true;
  const qNorm = (opts?.query ?? "").trim();
  const cwdNorm = (opts?.cwd ?? "").trim();
  const harnessNorm = (opts?.harness ?? "").trim();
  const key = `${includeUnifloRecent ? "1" : "0"}:${includeLive ? "1" : "0"}:${qNorm}:${cwdNorm}:${harnessNorm}:${[...hostIds].sort().join(",")}`;
  const existing = restorePollInFlight.get(key);
  if (existing) return existing;

  const run = (async () => {
    const results = await Promise.all(
      hostIds.map(async (hostId) => {
        try {
          const res = await rpcCall(
            hostId,
            "restore.list",
            {
              includeUnifloRecent,
              ...(includeLive ? { includeLive: true } : {}),
              ...(qNorm ? { query: qNorm } : {}),
              ...(cwdNorm ? { cwd: cwdNorm } : {}),
              ...(harnessNorm ? { harness: harnessNorm } : {}),
              ...(opts?.maxAgeHours ? { maxAgeHours: opts.maxAgeHours } : {}),
              ...(opts?.limit ? { limit: opts.limit } : {}),
            },
            8_000,
          );
          return {
            hostId,
            ok: true as const,
            snap: {
              autoResume: Boolean(res?.autoResume),
              ...(typeof res?.autoResumeAfterCrash === "boolean" ? { autoResumeAfterCrash: res.autoResumeAfterCrash } : {}),
              autoResuming: Boolean(res?.autoResuming),
              autoResumedCount: typeof res?.autoResumedCount === "number" ? res.autoResumedCount : 0,
              unifloReady: Boolean(res?.unifloReady),
              trackedLostCount: typeof res?.trackedLostCount === "number" ? res.trackedLostCount : 0,
              ...(typeof res?.interruptedWorkingCount === "number" ? { interruptedWorkingCount: res.interruptedWorkingCount } : {}),
              ...(res?.crashRecovery ? { crashRecovery: res.crashRecovery } : {}),
              items: Array.isArray(res?.items) ? res.items : [],
            },
          };
        } catch {
          return { hostId, ok: false as const, snap: null };
        }
      }),
    );

    restoreCacheStore.set((prev) => {
      const byHost = { ...prev.byHost };
      for (const r of results) {
        if (!r.ok || !r.snap) continue;
        byHost[r.hostId] = r.snap;
      }
      return { byHost, updatedAt: Date.now() };
    });
  })().finally(() => {
    if (restorePollInFlight.get(key) === run) restorePollInFlight.delete(key);
  });

  restorePollInFlight.set(key, run);
  return run;
}

export function mergeByIdPreserveOrder(lists: ReadonlyArray<readonly RestorableSession[]>): RestorableSession[] {
  const map = new Map<string, RestorableSession>();
  for (const list of lists) {
    for (const item of list) {
      if (!map.has(item.id)) map.set(item.id, item);
    }
  }
  return [...map.values()];
}
