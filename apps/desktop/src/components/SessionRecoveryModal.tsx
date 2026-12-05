import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Folder, Laptop, Play, RefreshCw, RotateCcw, Search, Sparkles, Terminal, X } from "lucide-react";
import { canonicalUnifloHarnessId, type RestorableSession, type RestoreListParams } from "@herdr-pocket/protocol";
import { useLocalHostDeviceId } from "../lib/fonts";
import { rpcCall } from "../lib/relay";
import { createStore, liveStore } from "../lib/store";
import { closeRecoveryModal, openAgentTab, shellStore } from "../shell/shellStore";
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

export interface RestoreHostSnapshot {
  autoResume: boolean;
  unifloReady: boolean;
  trackedLostCount: number;
  items: RestorableSession[];
}

export interface RestoreCacheState {
  byHost: Record<string, RestoreHostSnapshot>;
  updatedAt: number;
}

export const restoreCacheStore = createStore<RestoreCacheState>({
  byHost: {},
  updatedAt: 0,
});

const restorePollInFlight = new Map<string, Promise<void>>();

/** Stable primitive selector for topbar restore badge so background polls don't re-render the tab bar. */
export function selectTrackedLostKey(cache: RestoreCacheState): string {
  const parts: string[] = [];
  for (const [hostId, snap] of Object.entries(cache.byHost)) {
    if (snap.trackedLostCount > 0) parts.push(`${hostId}\u0002${snap.trackedLostCount}`);
  }
  parts.sort();
  return parts.join("\u0001");
}

/** Sums tracked lost sessions for currently online hosts from a pre-selected primitive key. */
export function countTrackedLostFromKey(
  trackedLostKey: string,
  onlineHostIds?: ReadonlySet<string>,
): number {
  if (!trackedLostKey) return 0;
  let total = 0;
  for (const part of trackedLostKey.split("\u0001")) {
    const sep = part.indexOf("\u0002");
    if (sep <= 0) continue;
    const hostId = part.slice(0, sep);
    if (onlineHostIds && !onlineHostIds.has(hostId)) continue;
    total += Number(part.slice(sep + 1)) || 0;
  }
  return total;
}

/** Counts tracked crash-interrupted sessions awaiting recovery across all online hosts. */
export function countTrackedLostSessions(
  cache: RestoreCacheState,
  onlineHostIds?: ReadonlySet<string>,
): number {
  return countTrackedLostFromKey(selectTrackedLostKey(cache), onlineHostIds);
}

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
              unifloReady: Boolean(res?.unifloReady),
              trackedLostCount: typeof res?.trackedLostCount === "number" ? res.trackedLostCount : 0,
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

function normalizeCwdCompare(raw?: string): string {
  if (!raw) return "";
  return raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function reasonBadge(reason: RestorableSession["reason"]): { label: string; tone: "pink" | "lav" | "neutral" } {
  if (reason === "live_running") return { label: "运行中", tone: "pink" };
  if (reason === "shell_reset") return { label: "重启回退终端", tone: "pink" };
  if (reason === "crash_lost") return { label: "异常中断", tone: "pink" };
  return { label: "Uniflo 历史", tone: "lav" };
}

interface RecoveryRowEntry {
  hostId: string;
  hostName: string;
  item: RestorableSession;
}

export function SessionRecoveryModal() {
  const toast = useToast();
  const open = shellStore.use((s) => s.recoveryOpen);
  const seed = shellStore.use((s) => s.recoverySeed);
  const devices = liveStore.use((s) => s.devices);
  const localHostId = useLocalHostDeviceId();
  const cache = restoreCacheStore.use((s) => s);

  const [hostFilter, setHostFilter] = useState<string>("__all__");
  const [cwdScope, setCwdScope] = useState<"cwd" | "all">("all");
  const [harnessFilter, setHarnessFilter] = useState<string>("__all__");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [scopedItemsByHost, setScopedItemsByHost] = useState<Record<string, RestorableSession[]>>({});
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());

  const onlineHosts = useMemo(
    () =>
      Object.values(devices)
        .filter((d) => d.kind === "host" && d.online)
        .sort(
          (a, b) =>
            Number(b.id === localHostId) - Number(a.id === localHostId) ||
            a.name.localeCompare(b.name),
        ),
    [devices, localHostId],
  );
  const onlineHostIdsKey = useMemo(() => onlineHosts.map((h) => h.id).join(","), [onlineHosts]);

  // Apply seed pre-scoping whenever the modal opens (from `/resume [query]` or topbar).
  useEffect(() => {
    if (!open) return;
    setHostFilter(seed?.hostId && onlineHosts.some((h) => h.id === seed.hostId) ? seed.hostId : "__all__");
    setCwdScope(seed?.cwd ? "cwd" : "all");
    const canonicalSeedHarness = seed?.harness ? (canonicalUnifloHarnessId(seed.harness) ?? seed.harness.toLowerCase()) : "__all__";
    setHarnessFilter(seed?.source === "slash_resume" && canonicalSeedHarness ? canonicalSeedHarness : "__all__");
    setQuery(seed?.initialQuery ?? "");
    setSelectedIndex(0);
    requestAnimationFrame(() => {
      const input = searchWrapRef.current?.querySelector("input");
      input?.focus();
      input?.select();
    });
  }, [open, seed, onlineHosts]);

  const activeSeedCwd = seed?.cwd?.trim() || "";

  const refresh = useCallback(async () => {
    const allIds = onlineHostIdsKey ? onlineHostIdsKey.split(",") : [];
    const ids = hostFilter !== "__all__" ? allIds.filter((id) => id === hostFilter) : allIds;
    if (!ids.length) return;
    setLoading(true);
    try {
      const qTrim = query.trim();
      const params: RestoreListParams = {
        includeUnifloRecent: true,
        includeLive: true,
        ...(qTrim ? { query: qTrim } : {}),
        ...(cwdScope === "cwd" && activeSeedCwd ? { cwd: activeSeedCwd } : {}),
        ...(harnessFilter !== "__all__" ? { harness: harnessFilter } : {}),
        limit: 60,
      };
      const results = await Promise.all(
        ids.map(async (hostId) => {
          try {
            const res = await rpcCall(hostId, "restore.list", params, 8_000);
            return { hostId, ok: true as const, res };
          } catch {
            return { hostId, ok: false as const, res: null };
          }
        }),
      );
      setScopedItemsByHost((prev) => {
        const next = { ...prev };
        for (const r of results) {
          if (r.ok && r.res) {
            next[r.hostId] = Array.isArray(r.res.items) ? r.res.items : [];
          }
        }
        return next;
      });
      // Also update global restoreCacheStore when unfiltered so topbar badge stays fresh.
      if (!qTrim && cwdScope === "all" && harnessFilter === "__all__") {
        restoreCacheStore.set((prev) => {
          const byHost = { ...prev.byHost };
          for (const r of results) {
            if (!r.ok || !r.res) continue;
            byHost[r.hostId] = {
              autoResume: Boolean(r.res.autoResume),
              unifloReady: Boolean(r.res.unifloReady),
              trackedLostCount: typeof r.res.trackedLostCount === "number" ? r.res.trackedLostCount : 0,
              items: Array.isArray(r.res.items) ? r.res.items : [],
            };
          }
          return { byHost, updatedAt: Date.now() };
        });
      }
    } finally {
      setLoading(false);
    }
  }, [activeSeedCwd, cwdScope, harnessFilter, hostFilter, onlineHostIdsKey, query]);

  useEffect(() => {
    if (!open) return;
    const delay = query.trim() ? 180 : 0;
    const timer = window.setTimeout(() => {
      void refresh();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [open, query, refresh]);

  const rows = useMemo<RecoveryRowEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const cwdTarget = cwdScope === "cwd" ? normalizeCwdCompare(activeSeedCwd) : "";
    const out: RecoveryRowEntry[] = [];
    for (const host of onlineHosts) {
      if (hostFilter !== "__all__" && host.id !== hostFilter) continue;
      const items = scopedItemsByHost[host.id] ?? cache.byHost[host.id]?.items ?? [];
      for (const item of items) {
        if (harnessFilter !== "__all__") {
          const canon = canonicalUnifloHarnessId(item.harness) ?? item.harness.toLowerCase();
          if (canon !== harnessFilter) continue;
        }
        if (cwdTarget) {
          const itemCwd = normalizeCwdCompare(item.cwd);
          if (!itemCwd || (itemCwd !== cwdTarget && !itemCwd.startsWith(`${cwdTarget}/`))) continue;
        }
        if (q) {
          const hay = `${item.title ?? ""} ${item.preview ?? ""} ${item.harness} ${item.where ?? ""} ${item.cwd ?? ""} ${item.model ?? ""} ${host.name}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        out.push({ hostId: host.id, hostName: host.name, item });
      }
    }
    const rank = (src: RestorableSession["source"]) => (src === "tracked_lost" ? 0 : src === "live" ? 1 : 2);
    return out.sort(
      (a, b) => rank(a.item.source) - rank(b.item.source) || b.item.lastSeenAt - a.item.lastSeenAt,
    );
  }, [activeSeedCwd, cache.byHost, cwdScope, harnessFilter, hostFilter, onlineHosts, query, scopedItemsByHost]);

  const trackedRows = useMemo(() => rows.filter((r) => r.item.source === "tracked_lost"), [rows]);
  const liveRows = useMemo(() => rows.filter((r) => r.item.source === "live"), [rows]);
  const unifloRows = useMemo(() => rows.filter((r) => r.item.source === "uniflo_recent"), [rows]);
  const flatOrderedRows = useMemo(() => [...trackedRows, ...liveRows, ...unifloRows], [liveRows, trackedRows, unifloRows]);
  const multiHost = onlineHosts.length > 1;

  const availableHarnesses = useMemo(() => {
    const set = new Set<string>();
    if (seed?.harness) {
      set.add(canonicalUnifloHarnessId(seed.harness) ?? seed.harness.toLowerCase());
    }
    for (const host of onlineHosts) {
      const items = scopedItemsByHost[host.id] ?? cache.byHost[host.id]?.items ?? [];
      for (const item of items) {
        if (item.harness) {
          set.add(canonicalUnifloHarnessId(item.harness) ?? item.harness.toLowerCase());
        }
      }
    }
    return [...set].sort();
  }, [cache.byHost, onlineHosts, scopedItemsByHost, seed?.harness]);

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

  const handleResumeOne = useCallback(async (row: RecoveryRowEntry) => {
    // Live session: jump straight into its ChatUI page with zero extra spawn!
    if (row.item.source === "live" && row.item.liveAgentKey) {
      openAgentTab(row.item.liveAgentKey, "chat");
      closeRecoveryModal();
      return;
    }
    const key = `${row.hostId}:${row.item.id}`;
    setBusyKey(key);
    try {
      const res = await rpcCall(
        row.hostId,
        "restore.resume",
        {
          id: row.item.id,
          ...(row.item.address ? { address: row.item.address } : {}),
          ...(row.item.sessionKey ? { sessionKey: row.item.sessionKey } : {}),
        },
        30_000,
      );
      if (res.resumed.length > 0) {
        const first = res.resumed[0]!;
        toast(`已恢复 ${first.harness}${first.title ? ` · ${first.title}` : ""}`);
        if (first.agent) {
          openAgentTab(first.agent, "chat");
        }
        void refresh();
        closeRecoveryModal();
      } else if (res.existingAgent) {
        toast("该会话已在运行中，已直达对应页面");
        openAgentTab(res.existingAgent, "chat");
        closeRecoveryModal();
      } else if (res.skipped > 0) {
        toast("该会话已在运行中，无需重复启动");
        void refresh();
      } else {
        toast(res.errors[0] || "恢复会话失败", true);
      }
    } catch (err) {
      toast((err as Error)?.message || "恢复会话失败", true);
    } finally {
      setBusyKey(null);
    }
  }, [refresh, toast]);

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
      void refresh();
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
      await refresh();
    } catch (err) {
      toast((err as Error)?.message || "忽略记录失败", true);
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
      void handleResumeOne(target);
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
    const title = item.title || item.preview || item.where || shortPathLabel(item.cwd) || item.sessionKey || item.harness;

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
        onDoubleClick={() => {
          if (busyKey === null && item.canResume) void handleResumeOne(row);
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
            variant={isLive || item.source === "tracked_lost" ? "primary" : "soft"}
            disabled={busyKey !== null || !item.canResume}
            onClick={() => void handleResumeOne(row)}
          >
            {isLive ? <ArrowUpRight size={12} /> : <Play size={12} />}
            <span>{isLive ? "直达页面" : isResuming ? "恢复中…" : "恢复"}</span>
          </PocketButton>
          {!isLive ? (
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

  return (
    <PocketModal
      open={open}
      onOpenChange={(next) => {
        if (!next && busyKey === null) closeRecoveryModal();
      }}
      title={seed?.source === "slash_resume" ? "快速续接会话（/resume）" : "快速会话恢复（Herdr × Uniflo）"}
      subtitle={
        seed?.source === "slash_resume"
          ? "运行中的会话直接跳转页面，已停止的历史会话一键恢复并直达对话页。"
          : "自动记录所有运行中的 Agent 主会话并在终端启用 keep 保护；电脑崩溃重启或误关后可一键原位续接。"
      }
      width={700}
    >
      <div className="srec-root" data-testid="session-recovery-modal" onKeyDown={handleKeyDown}>
        <div className="srec-toolbar">
          {onlineHosts.length > 0 ? (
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
              placeholder="搜索标题、目录、模型或关键词（支持检索 48 小时前历史）…"
              aria-label="搜索可恢复会话"
            />
          </div>

          {trackedRows.length > 0 ? (
            <PocketButton
              size="sm"
              variant="primary"
              className="srec-toolbar-btn"
              disabled={busyKey !== null}
              onClick={() => void handleResumeAllTracked()}
            >
              <RotateCcw size={13} />
              <span>{busyKey === "__all__" ? "恢复中…" : `一键恢复全部 (${trackedRows.length})`}</span>
            </PocketButton>
          ) : null}

          <PocketIconButton
            size="sm"
            className="srec-toolbar-icon"
            tooltip="刷新可恢复会话"
            aria-label="刷新可恢复会话"
            disabled={loading || busyKey !== null}
            onClick={() => void refresh()}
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
                  onClick={() => setCwdScope("cwd")}
                >
                  <Folder size={11} />
                  <span className="truncate">本目录</span>
                </button>
                <button
                  type="button"
                  className={`srec-scope-btn${cwdScope === "all" ? " active" : ""}`}
                  onClick={() => setCwdScope("all")}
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
                  onClick={() => setHarnessFilter("__all__")}
                >
                  全部程序
                </button>
                {availableHarnesses.slice(0, 8).map((h) => (
                  <button
                    key={h}
                    type="button"
                    className={`srec-pill mono${harnessFilter === h ? " active" : ""}`}
                    onClick={() => setHarnessFilter(h)}
                  >
                    {h}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="srec-list">
          {trackedRows.length > 0 ? (
            <section className="srec-section">
              <div className="srec-section-head">
                <span>异常中断待恢复</span>
                <span className="mono">{trackedRows.length}</span>
              </div>
              <div className="srec-cards">{trackedRows.map(renderRow)}</div>
            </section>
          ) : null}

          {liveRows.length > 0 ? (
            <section className="srec-section">
              <div className="srec-section-head">
                <span className="srec-section-title-ic">
                  <span className="srec-live-dot" aria-hidden="true" />
                  <span>运行中会话（点击直达页面）</span>
                </span>
                <span className="mono">{liveRows.length}</span>
              </div>
              <div className="srec-cards">{liveRows.map(renderRow)}</div>
            </section>
          ) : null}

          {unifloRows.length > 0 ? (
            <section className="srec-section">
              <div className="srec-section-head">
                <span className="srec-section-title-ic">
                  <Sparkles size={12} />
                  <span>{query.trim() ? "Uniflo 历史匹配结果" : "Uniflo 近期已停止主会话"}</span>
                </span>
                <span className="mono">{unifloRows.length}</span>
              </div>
              <div className="srec-cards">{unifloRows.map(renderRow)}</div>
            </section>
          ) : null}

          {!loading && flatOrderedRows.length === 0 ? (
            <div className="srec-empty">
              {onlineHosts.length === 0
                ? "当前没有在线的宿主机，连接主机后可查看可恢复会话。"
                : query.trim() || cwdScope === "cwd" || harnessFilter !== "__all__"
                  ? "当前筛选条件下没有匹配会话，可切换到「全部目录 / 全部程序」或更换关键词。"
                  : "所有记录中的 Agent 会话均正常运行，暂无中断待恢复项。"}
            </div>
          ) : null}
        </div>

        <div className="srec-footer">
          <div className="srec-footer-hints mono">
            <span>↑/↓ 选择</span>
            <span>Enter 跳转或恢复</span>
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
