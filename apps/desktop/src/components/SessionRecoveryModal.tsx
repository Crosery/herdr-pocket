import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  ExternalLink,
  Folder,
  Laptop,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { type RestorableSession, type RestoreListParams } from "@herdr-pocket/protocol";
import { useLocalHostDeviceId } from "../lib/fonts";
import {
  RESTORE_SETTLE_FOLLOWUP_DELAYS_MS,
  canonicalHarnessKey,
  countTrackedLostFromKey,
  countTrackedLostSessions,
  hasAutoResumingHostFromKey,
  hasAutoResumingHosts,
  mergeHostRestorableItems,
  recoveryDisplayItem,
  selectAutoResumingKey,
  selectInterruptedWorkingKey,
  selectRecoveryRows,
  selectTrackedLostKey,
  type RecoveryRowEntry,
  type RestoreCacheState,
  type RestoreHostSnapshot,
} from "../lib/recoveryFilter";
import { autoResumeStore } from "../lib/autoResume";
import { rpcCall } from "../lib/relay";
import { createStore, liveStore } from "../lib/store";
import {
  closeRecoveryModal,
  openAgentTab,
  replaceAgentTabInPlace,
  shellStore,
} from "../shell/shellStore";
import {
  PocketBadge,
  PocketButton,
  PocketIconButton,
  PocketInput,
  PocketModal,
  PocketSelect,
  useToast,
} from "./PocketUI";
import "../styles/session-recovery.css";

export {
  RESTORE_SETTLE_FOLLOWUP_DELAYS_MS,
  countTrackedLostFromKey,
  countTrackedLostSessions,
  hasAutoResumingHostFromKey,
  hasAutoResumingHosts,
  selectAutoResumingKey,
  selectInterruptedWorkingKey,
  selectTrackedLostKey,
  type RestoreCacheState,
  type RestoreHostSnapshot,
};

export const restoreCacheStore = createStore<RestoreCacheState>({
  byHost: {},
  updatedAt: 0,
});

const restorePollInFlight = new Map<string, Promise<void>>();
const SLASH_RESUME_MAX_AGE_HOURS = 90 * 24;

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
              autoResuming: Boolean(res?.autoResuming),
              autoResumedCount: typeof res?.autoResumedCount === "number" ? res.autoResumedCount : 0,
              unifloReady: Boolean(res?.unifloReady),
              trackedLostCount: typeof res?.trackedLostCount === "number" ? res.trackedLostCount : 0,
              ...(typeof (res as unknown as { interruptedWorkingCount?: unknown })?.interruptedWorkingCount === "number"
                ? { interruptedWorkingCount: (res as unknown as { interruptedWorkingCount: number }).interruptedWorkingCount }
                : {}),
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

function shortTimeAgo(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  return `${day} 天前`;
}

function shortPathLabel(raw?: string): string {
  if (!raw) return "";
  const clean = raw.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return clean;
  return `…/${parts.slice(-2).join("/")}`;
}

function reasonBadge(reason: RestorableSession["reason"]): { label: string; tone: "pink" | "lav" | "neutral" } {
  if (reason === "live_running") return { label: "运行中", tone: "pink" };
  if (reason === "shell_reset") return { label: "重启回退终端", tone: "pink" };
  if (reason === "crash_lost") return { label: "异常中断", tone: "pink" };
  return { label: "历史会话", tone: "lav" };
}

function mergeByIdPreserveOrder(lists: ReadonlyArray<readonly RestorableSession[]>): RestorableSession[] {
  const map = new Map<string, RestorableSession>();
  for (const list of lists) {
    for (const item of list) {
      if (!map.has(item.id)) map.set(item.id, item);
    }
  }
  return [...map.values()];
}

export function SessionRecoveryModal() {
  const toast = useToast();
  const open = shellStore.use((s) => s.recoveryOpen);
  const spaces = liveStore.use((s) => open ? s.spaces : null);
  const autoWake = autoResumeStore.use((s) => s.autoWakeSleepingOnOpen);
  const seed = shellStore.use((s) => s.recoverySeed);
  const localHostId = useLocalHostDeviceId();
  const cache = restoreCacheStore.use((s) => s);

  // Primitive selector for online hosts so WebSocket heartbeats / telemetry on `liveStore.devices`
  // NEVER recreate arrays or reset user filters/search while the modal is open.
  const onlineHostsSig = liveStore.use((s) =>
    Object.values(s.devices)
      .filter((d) => d.kind === "host" && d.online)
      .sort(
        (a, b) =>
          Number(b.id === localHostId) - Number(a.id === localHostId) ||
          a.name.localeCompare(b.name),
      )
      .map((d) => `${d.id}\u0002${d.name}`)
      .join("\u0001"),
  );

  const onlineHosts = useMemo(() => {
    if (!onlineHostsSig) return [] as Array<{ id: string; name: string }>;
    return onlineHostsSig.split("\u0001").map((entry) => {
      const sep = entry.indexOf("\u0002");
      return { id: entry.slice(0, sep), name: entry.slice(sep + 1) };
    });
  }, [onlineHostsSig]);

  const onlineHostIdsKey = useMemo(() => onlineHosts.map((h) => h.id).join(","), [onlineHosts]);

  // Snapshot live agents lazily (only re-read when modal opens or live count changes) for older remote hostd fallback.
  const liveAgentsSnapshotKey = liveStore.use((s) => {
    if (!open) return "";
    return Object.values(s.agents)
      .flat()
      .filter((a) => !a.isShell)
      .map((a) => `${a.key}\u0002${a.status}\u0002${a.sessionKey ?? ""}`)
      .sort()
      .join("\u0001");
  });
  const liveAgentsList = useMemo(() => {
    if (!open) return [];
    void liveAgentsSnapshotKey;
    return Object.values(liveStore.get().agents).flat();
  }, [open, liveAgentsSnapshotKey]);

  const isSlashResume = seed?.source === "slash_resume";
  const activeSeedCwd = seed?.cwd?.trim() || "";
  const canonicalSeedHarness = canonicalHarnessKey(seed?.harness);
  const canReplaceInPlace = Boolean(isSlashResume && seed?.localId && seed?.agentStatus !== "working" && seed?.agentStatus !== "blocked");

  const [hostFilter, setHostFilter] = useState<string>("__all__");
  const [cwdScope, setCwdScope] = useState<"cwd" | "all">("all");
  const [harnessFilter, setHarnessFilter] = useState<string>("__all__");
  const [userTouchedFilter, setUserTouchedFilter] = useState(false);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [hasFetchedOnce, setHasFetchedOnce] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [poolItemsByHost, setPoolItemsByHost] = useState<Record<string, RestorableSession[]>>({});
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());
  const reqSeqRef = useRef(0);
  const initializedRef = useRef<{ open: boolean; seed: typeof seed }>({ open: false, seed: null });

  // Apply seed pre-scoping STRICTLY ONCE when the modal opens or `seed` explicitly changes.
  // NEVER depend on `onlineHosts` / `devices` so heartbeats never wipe search text or flicker the UI!
  useEffect(() => {
    if (!open) {
      initializedRef.current = { open: false, seed: null };
      setHasFetchedOnce(false);
      return;
    }
    if (initializedRef.current.open && initializedRef.current.seed === seed) {
      return;
    }
    initializedRef.current = { open: true, seed };
    const seededHost = seed?.hostId?.trim() || "";
    setHostFilter(seededHost || "__all__");
    setCwdScope(seed?.cwd?.trim() ? "cwd" : "all");
    const seedH = canonicalHarnessKey(seed?.harness);
    setHarnessFilter(seed?.source === "slash_resume" && seedH ? seedH : "__all__");
    setUserTouchedFilter(false);
    setQuery(seed?.initialQuery ?? "");
    setSelectedIndex(0);
    setHasFetchedOnce(false);
    requestAnimationFrame(() => {
      const input = searchWrapRef.current?.querySelector("input");
      input?.focus();
      if (seed?.initialQuery) input?.select();
    });
  }, [open, seed]);

  // Fetch host pool (both scoped deep query for this cwd+harness AND broad 90d host pool on open),
  // merging cleanly without ever wiping existing rows during background refresh (zero flicker!).
  const fetchHostPool = useCallback(
    async (opts?: { searchQuery?: string; isManualRefresh?: boolean }) => {
      const allIds = onlineHostIdsKey ? onlineHostIdsKey.split(",") : [];
      const targetHostId =
        isSlashResume && seed?.hostId
          ? seed.hostId
          : hostFilter !== "__all__"
            ? hostFilter
            : "";
      const ids = targetHostId ? [targetHostId] : allIds;
      if (!ids.length) {
        setHasFetchedOnce(true);
        return;
      }

      const seq = ++reqSeqRef.current;
      setLoading(true);
      try {
        const qTrim = (opts?.searchQuery ?? "").trim();
        const maxAgeHours = isSlashResume || qTrim ? SLASH_RESUME_MAX_AGE_HOURS : undefined;

        const results = await Promise.all(
          ids.map(async (hostId) => {
            try {
              if (qTrim) {
                const res = await rpcCall(
                  hostId,
                  "restore.list",
                  {
                    includeUnifloRecent: true,
                    includeLive: true,
                    query: qTrim,
                    maxAgeHours: SLASH_RESUME_MAX_AGE_HOURS,
                    limit: 60,
                  },
                  8_000,
                );
                return {
                  hostId,
                  ok: true as const,
                  items: Array.isArray(res?.items) ? res.items : [],
                  broadRes: null as typeof res | null,
                };
              }

              // On initial open / refresh: fetch scoped (cwd + harness) deep 90d history AND broad host pool
              // in parallel so switching `本目录/全部目录` or harness pills is 0ms instant with zero flicker!
              const calls: Array<Promise<{ items: RestorableSession[]; raw: Awaited<ReturnType<typeof rpcCall<"restore.list">>> } | null>> = [];
              if (activeSeedCwd || canonicalSeedHarness) {
                calls.push(
                  rpcCall(
                    hostId,
                    "restore.list",
                    {
                      includeUnifloRecent: true,
                      includeLive: true,
                      ...(activeSeedCwd ? { cwd: activeSeedCwd } : {}),
                      ...(canonicalSeedHarness ? { harness: canonicalSeedHarness } : {}),
                      ...(maxAgeHours ? { maxAgeHours } : {}),
                      limit: 60,
                    },
                    8_000,
                  )
                    .then((raw) => ({ items: Array.isArray(raw?.items) ? raw.items : [], raw }))
                    .catch(() => null),
                );
              }
              calls.push(
                rpcCall(
                  hostId,
                  "restore.list",
                  {
                    includeUnifloRecent: true,
                    includeLive: true,
                    ...(maxAgeHours ? { maxAgeHours } : {}),
                    limit: 80,
                  },
                  8_000,
                )
                  .then((raw) => ({ items: Array.isArray(raw?.items) ? raw.items : [], raw }))
                  .catch(() => null),
              );

              const settled = await Promise.all(calls);
              const valid = settled.filter((x): x is NonNullable<typeof x> => x !== null);
              if (valid.length === 0) {
                return { hostId, ok: false as const, items: [] as RestorableSession[], broadRes: null };
              }
              const merged = mergeByIdPreserveOrder(valid.map((v) => v.items));
              const broadRes = valid[valid.length - 1]!.raw;
              return { hostId, ok: true as const, items: merged, broadRes };
            } catch {
              return { hostId, ok: false as const, items: [] as RestorableSession[], broadRes: null };
            }
          }),
        );

        if (seq !== reqSeqRef.current) return;

        setPoolItemsByHost((prev) => {
          const next = { ...prev };
          for (const r of results) {
            if (!r.ok) continue;
            next[r.hostId] = qTrim
              ? mergeByIdPreserveOrder([r.items, prev[r.hostId] ?? []])
              : r.items;
          }
          return next;
        });

        // Update global topbar badge cache on broad (non-search) refresh.
        if (!qTrim) {
          restoreCacheStore.set((prev) => {
            const byHost = { ...prev.byHost };
            let changed = false;
            for (const r of results) {
              if (!r.ok || !r.broadRes) continue;
              byHost[r.hostId] = {
                autoResume: Boolean(r.broadRes.autoResume),
                autoResuming: Boolean(r.broadRes.autoResuming),
                autoResumedCount: typeof r.broadRes.autoResumedCount === "number" ? r.broadRes.autoResumedCount : 0,
                unifloReady: Boolean(r.broadRes.unifloReady),
                trackedLostCount: typeof r.broadRes.trackedLostCount === "number" ? r.broadRes.trackedLostCount : 0,
                items: Array.isArray(r.broadRes.items) ? r.broadRes.items : [],
              };
              changed = true;
            }
            return changed ? { byHost, updatedAt: Date.now() } : prev;
          });
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
          setHasFetchedOnce(true);
        }
      }
    },
    [activeSeedCwd, canonicalSeedHarness, hostFilter, isSlashResume, onlineHostIdsKey, seed?.hostId],
  );

  // Trigger initial fetch on open / host switch, and debounced server search only when query is non-empty.
  useEffect(() => {
    if (!open) return;
    const qTrim = query.trim();
    if (!qTrim) {
      void fetchHostPool();
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchHostPool({ searchQuery: qTrim });
    }, 240);
    return () => window.clearTimeout(timer);
  }, [open, query, fetchHostPool]);

  const targetHosts = useMemo(() => {
    if (isSlashResume && seed?.hostId) {
      const matched = onlineHosts.find((h) => h.id === seed.hostId);
      return [
        {
          id: seed.hostId,
          name: matched?.name || seed.hostName || seed.hostId,
        },
      ];
    }
    if (hostFilter !== "__all__") {
      return onlineHosts.filter((h) => h.id === hostFilter);
    }
    return onlineHosts;
  }, [hostFilter, isSlashResume, onlineHosts, seed?.hostId, seed?.hostName]);

  const allHostRows = useMemo<RecoveryRowEntry[]>(() => {
    const out: RecoveryRowEntry[] = [];
    for (const host of targetHosts) {
      const serverItems = poolItemsByHost[host.id] ?? cache.byHost[host.id]?.items ?? [];
      const merged = mergeHostRestorableItems(host.id, serverItems, liveAgentsList);
      const names = new Map(spaces?.[host.id]?.map((space) => [space.id, space.name]));
      for (const item of merged) {
        out.push({ hostId: host.id, hostName: host.name, item: recoveryDisplayItem(item, names) });
      }
    }
    return out;
  }, [cache.byHost, liveAgentsList, poolItemsByHost, spaces, targetHosts]);

  const selection = useMemo(
    () =>
      selectRecoveryRows({
        allRows: allHostRows,
        query,
        cwdScope,
        activeSeedCwd,
        harnessFilter,
        currentAgentKey: seed?.agentKey,
        currentSessionKey: seed?.currentSessionKey,
        isSlashResume,
        allowAutoFallback: isSlashResume && !userTouchedFilter,
      }),
    [
      activeSeedCwd,
      allHostRows,
      cwdScope,
      harnessFilter,
      isSlashResume,
      query,
      seed?.agentKey,
      seed?.currentSessionKey,
      userTouchedFilter,
    ],
  );

  const rows = selection.rows;
  const fallbackNotice = selection.fallbackNotice;
  const trackedRows = useMemo(() => rows.filter((r) => r.item.source === "tracked_lost"), [rows]);
  const liveRows = useMemo(() => rows.filter((r) => r.item.source === "live"), [rows]);
  const unifloRows = useMemo(() => rows.filter((r) => r.item.source === "uniflo_recent"), [rows]);
  // In `/resume`, show recoverable stopped history first (matches `sortRecoveryRows`), then other live sessions.
  const flatOrderedRows = useMemo(
    () =>
      isSlashResume
        ? [...trackedRows, ...unifloRows, ...liveRows]
        : [...trackedRows, ...liveRows, ...unifloRows],
    [isSlashResume, liveRows, trackedRows, unifloRows],
  );
  const multiHost = !isSlashResume && onlineHosts.length > 1;

  const availableHarnesses = useMemo(() => {
    const set = new Set<string>();
    if (canonicalSeedHarness) set.add(canonicalSeedHarness);
    for (const row of allHostRows) {
      const h = canonicalHarnessKey(row.item.harness);
      if (h) set.add(h);
    }
    return [...set].sort();
  }, [allHostRows, canonicalSeedHarness]);

  useEffect(() => {
    setSelectedIndex((prev) => {
      if (flatOrderedRows.length === 0) return 0;
      return Math.max(0, Math.min(prev, flatOrderedRows.length - 1));
    });
  }, [flatOrderedRows.length]);

  useEffect(() => {
    const active = flatOrderedRows[selectedIndex];
    if (!active) return;
    const key = `${active.hostId}:${active.item.id}`;
    rowRefs.current.get(key)?.scrollIntoView({ block: "nearest" });
  }, [flatOrderedRows, selectedIndex]);

  const hostOptions = useMemo(
    () => [
      { value: "__all__", label: "全部电脑" },
      ...onlineHosts.map((h) => ({
        value: h.id,
        label: h.id === localHostId ? `${h.name} (本机)` : h.name,
      })),
    ],
    [localHostId, onlineHosts],
  );

  const handleResumeOne = useCallback(
    async (row: RecoveryRowEntry, opts?: { openInNewTab?: boolean }) => {
      // A live session already has a process. Open the conversation directly.
      if (row.item.source === "live" && row.item.liveAgentKey) {
        openAgentTab(row.item.liveAgentKey, "chat");
        closeRecoveryModal();
        return;
      }
      const key = `${row.hostId}:${row.item.id}`;
      setBusyKey(key);
      const space = isSlashResume ? seed?.space : row.item.spaceId;
      const wantReplace = !opts?.openInNewTab && canReplaceInPlace && row.hostId === seed?.hostId;
      try {
        const res = await rpcCall(
          row.hostId,
          "restore.resume",
          {
            id: row.item.id,
            ...(row.item.address ? { address: row.item.address } : {}),
            ...(row.item.sessionKey ? { sessionKey: row.item.sessionKey } : {}),
            ...(space ? { space } : {}),
            ...(wantReplace && seed?.localId ? { targetAddress: seed.localId, replaceTarget: true, ...(seed.currentSessionKey ? { expectedTargetSessionKey: seed.currentSessionKey } : {}) } : {}),
          },
          30_000,
        );
        if (res.resumed.length > 0) {
          const first = res.resumed[0]!;
          const label = row.item.title ? ` · ${row.item.title}` : "";
          toast(
            res.replacedAddress || first.inPlace
              ? `已在当前实例切换到 ${first.harness}${label}`
              : `已恢复 ${first.harness}${label}`,
          );
          if (first.agent) {
            if (wantReplace && seed?.agentKey && (res.replacedAddress || first.inPlace)) {
              replaceAgentTabInPlace(seed.agentKey, first.agent, "chat");
            } else {
              openAgentTab(first.agent, "chat");
            }
          }
          closeRecoveryModal();
        } else if (res.existingAgent) {
          toast("该会话已在运行中，已直达对应页面");
          openAgentTab(res.existingAgent, "chat");
          closeRecoveryModal();
        } else if (res.skipped > 0) {
          toast("该会话已在运行中，无需重复启动");
          void fetchHostPool({ isManualRefresh: true });
        } else {
          toast(res.errors[0] || "恢复会话失败", true);
        }
      } catch (err) {
        toast((err as Error)?.message || "恢复会话失败", true);
      } finally {
        setBusyKey(null);
      }
    },
    [canReplaceInPlace, fetchHostPool, isSlashResume, seed?.agentKey, seed?.currentSessionKey, seed?.hostId, seed?.localId, seed?.space, toast],
  );

  const handleResumeAllTracked = async () => {
    const hostIds = [...new Set(trackedRows.map((r) => r.hostId))];
    if (!hostIds.length) return;
    setBusyKey("__all__");
    try {
      let resumedCount = 0;
      let firstAgent: string | null = null;
      const errors: string[] = [];
      for (const hid of hostIds) {
        try {
          const res = await rpcCall(hid, "restore.resume", { all: true }, 60_000);
          resumedCount += res.resumed.length;
          if (!firstAgent && res.resumed[0]?.agent) firstAgent = res.resumed[0].agent;
          if (!firstAgent && res.existingAgent) firstAgent = res.existingAgent;
          errors.push(...res.errors);
        } catch (err) {
          errors.push((err as Error)?.message || `主机 ${hid} 恢复失败`);
        }
      }
      if (resumedCount > 0) {
        toast(
          errors.length > 0
            ? `已恢复 ${resumedCount} 个会话，另有 ${errors.length} 项失败`
            : `已一键恢复 ${resumedCount} 个中断的 Agent 会话`,
        );
        if (firstAgent) openAgentTab(firstAgent, "chat");
        if (errors.length === 0) closeRecoveryModal();
      } else if (errors.length > 0) {
        toast(errors[0]!, true);
      } else if (firstAgent) {
        toast("会话已在运行中，已跳转到对应页面");
        openAgentTab(firstAgent, "chat");
        closeRecoveryModal();
      } else {
        toast("所有待恢复会话已在运行中");
      }
      void fetchHostPool({ isManualRefresh: true });
    } catch (err) {
      toast((err as Error)?.message || "批量恢复失败", true);
    } finally {
      setBusyKey(null);
    }
  };

  const handleDismissOne = async (row: RecoveryRowEntry) => {
    const key = `dismiss:${row.hostId}:${row.item.id}`;
    setBusyKey(key);
    try {
      await rpcCall(
        row.hostId,
        "restore.dismiss",
        {
          id: row.item.id,
          ...(row.item.address ? { address: row.item.address } : {}),
          ...(row.item.sessionKey ? { sessionKey: row.item.sessionKey } : {}),
        },
        8_000,
      );
      await fetchHostPool({ isManualRefresh: true });
    } catch (err) {
      toast((err as Error)?.message || "忽略记录失败", true);
    } finally {
      setBusyKey(null);
    }
  };

  const handleDismissAllTracked = async () => {
    if (trackedRows.length === 0) return;
    setBusyKey("__dismiss_all__");
    try {
      const byHost = new Map<string, RecoveryRowEntry[]>();
      for (const row of trackedRows) {
        const list = byHost.get(row.hostId) ?? [];
        list.push(row);
        byHost.set(row.hostId, list);
      }
      await Promise.all(
        [...byHost.entries()].map(async ([hostId, list]) => {
          const ids = list.map((r) => r.item.id);
          try {
            await rpcCall(hostId, "restore.dismiss", { ids, all: true } as never, 8_000);
          } catch {
            // Backwards-compatible fallback for older hostd builds accepting single id only.
            for (const row of list) {
              await rpcCall(
                hostId,
                "restore.dismiss",
                {
                  id: row.item.id,
                  ...(row.item.address ? { address: row.item.address } : {}),
                  ...(row.item.sessionKey ? { sessionKey: row.item.sessionKey } : {}),
                },
                8_000,
              ).catch(() => {});
            }
          }
        }),
      );
      toast(`已忽略 ${trackedRows.length} 条历史记录`);
      await fetchHostPool({ isManualRefresh: true });
    } catch (err) {
      toast((err as Error)?.message || "批量忽略失败", true);
    } finally {
      setBusyKey(null);
    }
  };

  const handleNativeTerminalResume = useCallback(async () => {
    const targetAgentKey = seed?.agentKey;
    const targetHostId = seed?.hostId;
    if (!targetAgentKey || !targetHostId) return;
    closeRecoveryModal();
    openAgentTab(targetAgentKey, "term");
    try {
      await rpcCall(targetHostId, "terminal.send", {
        agent: targetAgentKey,
        text: "/resume",
        enter: true,
      });
    } catch (err) {
      toast((err as Error)?.message || "向终端发送 /resume 失败", true);
    }
  }, [seed?.agentKey, seed?.hostId, toast]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") {
      if (flatOrderedRows.length === 0) return;
      e.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % flatOrderedRows.length);
    } else if (e.key === "ArrowUp") {
      if (flatOrderedRows.length === 0) return;
      e.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + flatOrderedRows.length) % flatOrderedRows.length);
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      const target = flatOrderedRows[selectedIndex];
      if (!target || busyKey !== null || !target.item.canResume) return;
      e.preventDefault();
      void handleResumeOne(target, { openInNewTab: e.metaKey || e.ctrlKey });
    } else if (e.key === "Escape") {
      if (busyKey === null) {
        e.preventDefault();
        closeRecoveryModal();
      }
    }
  };

  const renderRow = (row: RecoveryRowEntry) => {
    const { item, hostName } = row;
    const rowKey = `${row.hostId}:${item.id}`;
    const idx = flatOrderedRows.findIndex((r) => `${r.hostId}:${r.item.id}` === rowKey);
    const isSelected = idx === selectedIndex;
    const isResuming = busyKey === rowKey || busyKey === "__all__";
    const isLive = item.source === "live";
    const badge = reasonBadge(item.reason);
    const title = item.title || item.preview || item.where || shortPathLabel(item.cwd) || item.harness;
    const primaryLabel = isLive
      ? "直达页面"
      : isResuming
        ? "切换中…"
        : canReplaceInPlace && row.hostId === seed?.hostId
          ? "原位切换"
          : "恢复";

    return (
      <article
        key={rowKey}
        ref={(el) => {
          if (el) rowRefs.current.set(rowKey, el);
          else rowRefs.current.delete(rowKey);
        }}
        className={`srec-row${isSelected ? " is-selected" : ""}`}
        onMouseEnter={() => {
          if (idx >= 0) setSelectedIndex(idx);
        }}
        onDoubleClick={(event) => {
          if ((isLive || autoWake) && busyKey === null && item.canResume && !(event.target as Element).closest("button")) void handleResumeOne(row);
        }}
      >
        <div className="srec-row-main">
          <div className="srec-row-head">
            {isLive ? <span className="srec-live-dot" aria-hidden="true" /> : null}
            <PocketBadge tone="neutral" className="srec-harness-badge mono">
              {item.harness}
            </PocketBadge>
            <PocketBadge tone={badge.tone} className="srec-reason-badge">
              {badge.label}
            </PocketBadge>
            {multiHost ? (
              <span className="srec-meta-chip" title={hostName}>
                <Laptop size={11} />
                <span className="truncate">{hostName}</span>
              </span>
            ) : null}
            <span className="srec-time mono">{shortTimeAgo(item.lastSeenAt)}</span>
          </div>
          <div className="srec-row-title truncate" title={title}>
            {title}
          </div>
          <div className="srec-row-sub">
            {item.where ? <span className="srec-where truncate">{item.where}</span> : null}
            {item.cwd ? (
              <span className="srec-cwd mono" title={item.cwd}>
                <Folder size={11} />
                <span className="truncate">{shortPathLabel(item.cwd)}</span>
              </span>
            ) : null}
            {item.model ? <span className="srec-model mono truncate">{item.model}</span> : null}
          </div>
        </div>

        <div className="srec-row-actions">
          <PocketButton
            size="sm"
            variant={isLive || item.source === "tracked_lost" || isSelected ? "primary" : "soft"}
            disabled={busyKey !== null || !item.canResume}
            onClick={() => void handleResumeOne(row)}
          >
            {isLive ? <ArrowUpRight size={12} /> : <Play size={12} />}
            <span>{primaryLabel}</span>
          </PocketButton>
          {!isLive && canReplaceInPlace && row.hostId === seed?.hostId ? (
            <PocketIconButton
              size="sm"
              tooltip="在新标签恢复，保留当前实例"
              aria-label={`在新标签恢复 ${title}`}
              disabled={busyKey !== null || !item.canResume}
              onClick={() => void handleResumeOne(row, { openInNewTab: true })}
            >
              <ExternalLink size={13} />
            </PocketIconButton>
          ) : !isLive ? (
            <PocketIconButton
              size="sm"
              tooltip="从恢复列表中忽略"
              aria-label={`忽略 ${title}`}
              disabled={busyKey !== null}
              onClick={() => void handleDismissOne(row)}
            >
              <X size={13} />
            </PocketIconButton>
          ) : null}
        </div>
      </article>
    );
  };

  const currentHostLabel = useMemo(() => {
    if (!seed?.hostId) return "";
    const found = onlineHosts.find((h) => h.id === seed.hostId);
    const name = found?.name || seed.hostName || seed.hostId;
    return seed.hostId === localHostId ? `${name} (本机)` : name;
  }, [localHostId, onlineHosts, seed?.hostId, seed?.hostName]);

  const sectionsOrder = isSlashResume
    ? (["tracked", "uniflo", "live"] as const)
    : (["tracked", "live", "uniflo"] as const);

  const anyHostAutoResuming = useMemo(() => {
    const onlineSet = new Set(onlineHosts.map((h) => h.id));
    return hasAutoResumingHosts(cache, onlineSet);
  }, [cache, onlineHosts]);

  return (
    <PocketModal
      open={open}
      onOpenChange={(next) => {
        if (!next && busyKey === null) closeRecoveryModal();
      }}
      title={isSlashResume ? "切换或恢复当前会话" : "恢复历史会话"}
      subtitle={
        isSlashResume
          ? canReplaceInPlace
            ? "在当前标签里接着聊。选中还在运行的会话可以直接打开。"
            : "当前实例正在运行，选中历史会话将在同空间新标签恢复，不影响当前任务。"
          : anyHostAutoResuming
            ? "电脑正在恢复中断的会话。你也可以从这里接着聊。"
            : "选择一个会话继续。还在运行的会话会直接打开。"
      }
      width={680}
    >
      <div className="srec-root" data-testid="session-recovery-modal" onKeyDown={handleKeyDown}>
        {isSlashResume ? (
          <div className="srec-instance-bar" data-testid="srec-instance-context">
            {canonicalSeedHarness ? (
              <PocketBadge tone="pink" className="srec-harness-badge mono">
                {canonicalSeedHarness}
              </PocketBadge>
            ) : null}
            {currentHostLabel ? (
              <span className="srec-instance-item">
                <Laptop size={12} />
                <span className="truncate">{currentHostLabel}</span>
              </span>
            ) : null}
            {activeSeedCwd ? (
              <span className="srec-instance-item mono" title={activeSeedCwd}>
                <Folder size={12} />
                <span className="truncate">{shortPathLabel(activeSeedCwd)}</span>
              </span>
            ) : null}
            <span className="srec-instance-mode">
              {canReplaceInPlace ? "空闲 · Enter 原位切换" : seed?.agentStatus === "blocked" ? "等待确认 · Enter 同空间新开" : "运行中 · Enter 同空间新开"}
            </span>
          </div>
        ) : null}

        <div className="srec-toolbar">
          {!isSlashResume && onlineHosts.length > 0 ? (
            <PocketSelect
              size="sm"
              className="srec-host-select"
              prefixIcon={<Laptop size={13} />}
              value={hostFilter}
              onValueChange={setHostFilter}
              options={hostOptions}
              ariaLabel="按电脑筛选可恢复会话"
            />
          ) : null}

          <div ref={searchWrapRef} className="srec-search-wrap">
            <span className="srec-search-icon" aria-hidden="true">
              <Search size={13} />
            </span>
            <PocketInput
              className="srec-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                isSlashResume
                  ? "搜索历史会话标题、内容、目录或模型（支持检索 90 天内历史）…"
                  : "搜索标题、目录、模型或关键词（支持检索历史会话）…"
              }
              aria-label="搜索可恢复会话"
            />
          </div>

          {!isSlashResume && trackedRows.length > 0 ? (
            <>
              <PocketButton
                size="sm"
                variant="primary"
                className="srec-toolbar-btn"
                disabled={busyKey !== null}
                onClick={() => void handleResumeAllTracked()}
              >
                <RotateCcw size={13} />
                <span>{busyKey === "__all__" ? "恢复中…" : `恢复全部 (${trackedRows.length})`}</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                className="srec-toolbar-btn"
                data-testid="srec-dismiss-all-btn"
                disabled={busyKey !== null}
                onClick={() => void handleDismissAllTracked()}
              >
                <span>{busyKey === "__dismiss_all__" ? "清理中…" : "全部忽略"}</span>
              </PocketButton>
            </>
          ) : null}

          <PocketIconButton
            size="sm"
            className="srec-toolbar-icon"
            tooltip="刷新可恢复会话"
            aria-label="刷新可恢复会话"
            disabled={busyKey !== null}
            onClick={() => void fetchHostPool({ searchQuery: query.trim() || undefined, isManualRefresh: true })}
          >
            <RefreshCw size={14} className={loading ? "pk-spin" : undefined} />
          </PocketIconButton>
        </div>

        {(activeSeedCwd || availableHarnesses.length > 1) ? (
          <div className="srec-filter-bar">
            {activeSeedCwd ? (
              <div className="srec-scope-group" role="group" aria-label="目录范围筛选">
                <button
                  type="button"
                  className={`srec-scope-btn${cwdScope === "cwd" ? " active" : ""}`}
                  title={activeSeedCwd}
                  onClick={() => {
                    setUserTouchedFilter(true);
                    setCwdScope("cwd");
                  }}
                >
                  <Folder size={11} />
                  <span className="truncate">本目录</span>
                </button>
                <button
                  type="button"
                  className={`srec-scope-btn${cwdScope === "all" ? " active" : ""}`}
                  onClick={() => {
                    setUserTouchedFilter(true);
                    setCwdScope("all");
                  }}
                >
                  <span>全部目录</span>
                </button>
              </div>
            ) : null}

            {availableHarnesses.length > 0 ? (
              <div className="srec-harness-pills" role="group" aria-label="按程序筛选">
                <button
                  type="button"
                  className={`srec-pill${harnessFilter === "__all__" ? " active" : ""}`}
                  onClick={() => {
                    setUserTouchedFilter(true);
                    setHarnessFilter("__all__");
                  }}
                >
                  全部程序
                </button>
                {availableHarnesses.slice(0, 8).map((h) => (
                  <button
                    key={h}
                    type="button"
                    className={`srec-pill mono${harnessFilter === h ? " active" : ""}`}
                    onClick={() => {
                      setUserTouchedFilter(true);
                      setHarnessFilter(h);
                    }}
                  >
                    {h}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="srec-list-shell">
          <div className={`srec-progress-bar${loading ? " is-active" : ""}`} aria-hidden="true" />
          <div className="srec-list" data-testid="srec-list">
            {fallbackNotice ? (
              <div className="srec-fallback-note" data-testid="srec-fallback-note">
                <span>{fallbackNotice}</span>
                <button
                  type="button"
                  className="srec-fallback-reset"
                  onClick={() => {
                    setUserTouchedFilter(true);
                    setCwdScope("all");
                    setHarnessFilter("__all__");
                  }}
                >
                  显示全部
                </button>
              </div>
            ) : null}

            {sectionsOrder.map((sec) => {
              if (sec === "tracked" && trackedRows.length > 0) {
                return (
                  <section key="tracked" className="srec-section">
                    <div className="srec-section-head">
                      <span>异常中断待恢复</span>
                      <span className="mono">{trackedRows.length}</span>
                    </div>
                    <div className="srec-cards">{trackedRows.map(renderRow)}</div>
                  </section>
                );
              }
              if (sec === "uniflo" && unifloRows.length > 0) {
                return (
                  <section key="uniflo" className="srec-section">
                    <div className="srec-section-head">
                      <span className="srec-section-title-ic">
                        <Sparkles size={12} />
                        <span>{query.trim() ? "历史匹配结果" : "可续接历史会话"}</span>
                      </span>
                      <span className="mono">{unifloRows.length}</span>
                    </div>
                    <div className="srec-cards">{unifloRows.map(renderRow)}</div>
                  </section>
                );
              }
              if (sec === "live" && liveRows.length > 0) {
                return (
                  <section key="live" className="srec-section">
                    <div className="srec-section-head">
                      <span className="srec-section-title-ic">
                        <span className="srec-live-dot" aria-hidden="true" />
                        <span>运行中会话（点击直达页面）</span>
                      </span>
                      <span className="mono">{liveRows.length}</span>
                    </div>
                    <div className="srec-cards">{liveRows.map(renderRow)}</div>
                  </section>
                );
              }
              return null;
            })}

            {flatOrderedRows.length === 0 ? (
              <div className="srec-empty" data-testid="srec-empty">
                {!hasFetchedOnce && loading ? (
                  "正在加载当前主机的历史会话…"
                ) : onlineHosts.length === 0 && !isSlashResume ? (
                  "当前没有在线的宿主机，连接主机后可查看可恢复会话。"
                ) : (
                  <div className="srec-empty-body">
                    <span>
                      {query.trim()
                        ? `未找到匹配「${query.trim()}」的会话，可更换关键词或放宽筛选范围。`
                        : "当前筛选条件下没有其他可恢复会话。"}
                    </span>
                    {(cwdScope === "cwd" || harnessFilter !== "__all__" || query.trim()) ? (
                      <div className="srec-empty-actions">
                        <PocketButton
                          size="sm"
                          variant="soft"
                          onClick={() => {
                            setUserTouchedFilter(true);
                            setCwdScope("all");
                            setHarnessFilter("__all__");
                            setQuery("");
                          }}
                        >
                          查看本机全部会话
                        </PocketButton>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>

        <div className="srec-footer">
          <div className="srec-footer-hints mono">
            <span>↑/↓ 选择</span>
            <span>{canReplaceInPlace ? "Enter 原位切换 · ⌘/Ctrl+Enter 新标签" : "Enter 跳转或恢复"}</span>
            <span>Esc 关闭</span>
          </div>
          {seed?.agentKey && seed?.hostId ? (
            <button
              type="button"
              className="srec-footer-fallback"
              onClick={() => void handleNativeTerminalResume()}
            >
              <Terminal size={12} />
              <span>在终端执行原生 /resume</span>
            </button>
          ) : null}
        </div>
      </div>
    </PocketModal>
  );
}
