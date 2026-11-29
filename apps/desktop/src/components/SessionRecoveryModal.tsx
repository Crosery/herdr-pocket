import { useCallback, useEffect, useMemo, useState } from "react";
import { Folder, Laptop, Play, RefreshCw, RotateCcw, Search, Sparkles, X } from "lucide-react";
import type { RestorableSession } from "@herdr-pocket/protocol";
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
  opts?: { includeUnifloRecent?: boolean; limit?: number },
): Promise<void> {
  if (!hostIds.length) return;
  const includeUnifloRecent = opts?.includeUnifloRecent !== false;
  const key = `${includeUnifloRecent ? "1" : "0"}:${[...hostIds].sort().join(",")}`;
  const existing = restorePollInFlight.get(key);
  if (existing) return existing;

  const run = (async () => {
    const results = await Promise.all(
      hostIds.map(async (hostId) => {
        try {
          const res = await rpcCall(
            hostId,
            "restore.list",
            { includeUnifloRecent, ...(opts?.limit ? { limit: opts.limit } : {}) },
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

function reasonBadge(reason: RestorableSession["reason"]): { label: string; tone: "pink" | "lav" | "neutral" } {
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
  const devices = liveStore.use((s) => s.devices);
  const localHostId = useLocalHostDeviceId();
  const cache = restoreCacheStore.use((s) => s);

  const [hostFilter, setHostFilter] = useState<string>("__all__");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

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

  const refresh = useCallback(async () => {
    const ids = onlineHostIdsKey ? onlineHostIdsKey.split(",") : [];
    if (!ids.length) return;
    setLoading(true);
    try {
      await pollRestoreHosts(ids, { includeUnifloRecent: true, limit: 40 });
    } finally {
      setLoading(false);
    }
  }, [onlineHostIdsKey]);

  useEffect(() => {
    if (!open) return;
    void refresh();
  }, [open, refresh]);

  const rows = useMemo<RecoveryRowEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const out: RecoveryRowEntry[] = [];
    for (const host of onlineHosts) {
      if (hostFilter !== "__all__" && host.id !== hostFilter) continue;
      const snap = cache.byHost[host.id];
      if (!snap) continue;
      for (const item of snap.items) {
        if (q) {
          const hay = `${item.title ?? ""} ${item.harness} ${item.where ?? ""} ${item.cwd ?? ""} ${host.name}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        out.push({ hostId: host.id, hostName: host.name, item });
      }
    }
    return out.sort(
      (a, b) =>
        Number(b.item.source === "tracked_lost") - Number(a.item.source === "tracked_lost") ||
        b.item.lastSeenAt - a.item.lastSeenAt,
    );
  }, [cache.byHost, hostFilter, onlineHosts, query]);

  const trackedRows = useMemo(() => rows.filter((r) => r.item.source === "tracked_lost"), [rows]);
  const unifloRows = useMemo(() => rows.filter((r) => r.item.source === "uniflo_recent"), [rows]);
  const multiHost = onlineHosts.length > 1;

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

  const handleResumeOne = async (row: RecoveryRowEntry) => {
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
          openAgentTab(first.agent);
        }
        void refresh();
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
  };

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
        if (firstAgent) openAgentTab(firstAgent);
        if (errors.length === 0) closeRecoveryModal();
      } else if (errors.length > 0) {
        toast(errors[0]!, true);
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

  const renderRow = (row: RecoveryRowEntry) => {
    const { item, hostName } = row;
    const rowKey = `${row.hostId}:${item.id}`;
    const isResuming = busyKey === rowKey || busyKey === "__all__";
    const badge = reasonBadge(item.reason);
    const title = item.title || item.where || shortPathLabel(item.cwd) || item.sessionKey || item.harness;

    return (
      <article key={rowKey} className="srec-row">
        <div className="srec-row-main">
          <div className="srec-row-head">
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
            variant={item.source === "tracked_lost" ? "primary" : "soft"}
            disabled={busyKey !== null || !item.canResume}
            onClick={() => void handleResumeOne(row)}
          >
            <Play size={12} />
            <span>{isResuming ? "恢复中…" : "恢复"}</span>
          </PocketButton>
          <PocketIconButton
            size="sm"
            tooltip="从恢复列表中忽略"
            aria-label={`忽略 ${title}`}
            disabled={busyKey !== null}
            onClick={() => void handleDismissOne(row)}
          >
            <X size={13} />
          </PocketIconButton>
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
      title="快速会话恢复（Herdr × Uniflo）"
      subtitle="自动记录所有运行中的 Agent 主会话并在终端启用 keep 保护；电脑崩溃重启或误关后可一键原位续接。"
      width={680}
    >
      <div className="srec-root" data-testid="session-recovery-modal">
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

          <div className="srec-search-wrap">
            <span className="srec-search-icon" aria-hidden="true">
              <Search size={13} />
            </span>
            <PocketInput
              className="srec-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索标题、目录、空间或模型…"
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

          {unifloRows.length > 0 ? (
            <section className="srec-section">
              <div className="srec-section-head">
                <span className="srec-section-title-ic">
                  <Sparkles size={12} />
                  <span>Uniflo 近期已停止主会话（48 小时内）</span>
                </span>
                <span className="mono">{unifloRows.length}</span>
              </div>
              <div className="srec-cards">{unifloRows.map(renderRow)}</div>
            </section>
          ) : null}

          {!loading && trackedRows.length === 0 && unifloRows.length === 0 ? (
            <div className="srec-empty">
              {onlineHosts.length === 0
                ? "当前没有在线的宿主机，连接主机后可查看可恢复会话。"
                : query.trim()
                  ? "没有匹配当前关键词的可恢复会话。"
                  : "所有记录中的 Agent 会话均正常运行，暂无中断待恢复项。"}
            </div>
          ) : null}
        </div>
      </div>
    </PocketModal>
  );
}
