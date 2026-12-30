import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Gauge,
  Info,
  Layers,
  Monitor,
  RefreshCw,
  Server,
  ShieldAlert,
  UserPlus,
  X,
} from "lucide-react";
import {
  QUOTA_ALERT_THRESHOLD_OPTIONS,
  filterMultiHostQuotasByHost,
  partitionQuotaAccounts,
  type AggregatedMultiHostQuotas,
  type AggregatedSubscriptionAccount,
  type HostQuotaGroupBar,
  type HostQuotaProviderGroup,
  type HostSubscriptionAccountStatus,
  type InlineQuotaTone,
  type ManagedAccountProvider,
  type MultiHostQuotaInput,
  type QuotaAlertSeverity,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { ModelBrandIcon } from "../../components/ModelBrandIcon";
import {
  PocketBadge,
  PocketButton,
  PocketIconButton,
  PocketSelect,
  PocketSwitch,
  type SelectOption,
} from "../../components/PocketUI";
import {
  QuotasAccountSwitcherTray,
  type PendingRemoveAccountItem,
} from "../../components/QuotasAccountSwitcherTray";
import {
  captureHostAccounts,
  clearAccountRegistryFeedback,
  fetchMultiHostAccounts,
  probeHostAccountQuotas,
  removeHostAccount,
  resolveManagedProviderForGroup,
  switchHostAccount,
  useMultiHostAccounts,
} from "../../lib/accountRegistryStore";
import {
  collectOrphanRegisteredProviderGroups,
  filterProviderAccountsForGroup,
  formatDisambiguatedHostName,
  resolveBlockingLongerWindowCap,
  resolveGroupCaptureTargets,
  resolveGroupDisplayHostChips,
  resolveLiveBarResetCountdown,
  resolveOrphanGroupStatusBadge,
  resolveStrictAccountHost,
} from "../../lib/quotaPresentationHelpers";
import {
  HOST_QUOTAS_POLL_MS,
  acknowledgeQuotaAlerts,
  fetchMultiHostQuotas,
  getHostQuotasSnapshot,
  quotaAlertPrefsStore,
  setQuotaAlertWarnPct,
  setQuotaAlertsEnabled,
  useMultiHostQuotas,
  type HostQuotaTarget,
  type QuotaAlertWarnPct,
} from "../../lib/hostQuotasStore";
import {
  HOST_USAGE_POLL_MS,
  fetchMultiHostUsage,
  useMultiHostUsage,
} from "../../lib/hostUsageStore";
import { QuotasAutoRecoveryControls } from "../../components/QuotaQuickSwitchSection";
import { SpendOverviewPanel } from "../../components/SpendOverviewPanel";
import { getPausedAccountIds, renameHostAccount, toggleAccountAutoSwitchPaused, useHostAutoSwitchPolicy } from "../../lib/accountRecoveryClient";
import { resolveQuotaAlertsDisclosure } from "./settingsGroups";
import type { HostUsageWindow } from "@herdr-pocket/protocol";
import { liveStore, relTime, settingsStore } from "../../lib/store";
import { fmtPctClean, normalizeQuotaWindowLabel } from "../../lib/turnTelemetry";
import { openSettingsFrame } from "../../shell/shellStore";
import { PaneTitle, SetHeading, SetRow } from "./rows";
import "../../styles/settings-frame.css";

/** Sentinel filter id representing cross-device aggregation across all online hosts. */
const ALL_HOSTS_FILTER = "all";
/** Follow-up read delay (ms) after manual forceRefresh so background hostd SWR probe results land in UI. */
const MANUAL_REFRESH_FOLLOWUP_MS = 3_500;
/** One-shot follow-up delay (ms) when initial multi-host load returns empty so cold hostd SWR warms automatically. */
const COLD_QUOTA_RETRY_DELAY_MS = 4_000;
/** Remaining-% thresholds controlling quota bar color tones (matches StatusQuotaStrip). */
const BAR_TONE_BAD_BELOW_PCT = 20;
const BAR_TONE_WARN_BELOW_PCT = 50;
const MIN_VISIBLE_FILL_PCT = 2;
const MAX_PCT = 100;
/** Local-only UI countdown refresh interval while QuotasPane is visible (zero network/RPC wakeups). */
const LOCAL_COUNTDOWN_TICK_MS = 30_000;

const THRESHOLD_SELECT_OPTIONS: SelectOption[] = QUOTA_ALERT_THRESHOLD_OPTIONS.map((pct) => ({
  value: String(pct),
  label: `剩 ${pct}%`,
}));

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_PCT, value));
}

function formatWindowLabel(rawLabel: string): string {
  const clean = rawLabel.trim();
  if (!clean) return "窗口";
  if (clean.includes("·")) return clean;
  return normalizeQuotaWindowLabel(clean);
}

function resolveBarTone(bar: HostQuotaGroupBar): InlineQuotaTone {
  if (
    bar.alertSeverity === "exhausted" ||
    bar.alertSeverity === "critical" ||
    bar.remainPct < BAR_TONE_BAD_BELOW_PCT
  ) {
    return "bad";
  }
  if (bar.alertSeverity === "warn" || bar.remainPct < BAR_TONE_WARN_BELOW_PCT) {
    return "warn";
  }
  return "ok";
}

function groupToneToBadgeTone(tone: InlineQuotaTone): "mint" | "warn" | "blush" {
  if (tone === "bad") return "blush";
  if (tone === "warn") return "warn";
  return "mint";
}

function alertSeverityMeta(severity: QuotaAlertSeverity): { label: string; tone: "warn" | "blush" } {
  switch (severity) {
    case "exhausted":
      return { label: "已用完", tone: "blush" };
    case "critical":
      return { label: "额度告急", tone: "blush" };
    default:
      return { label: "低额度", tone: "warn" };
  }
}

function accountStatusMeta(
  status: HostSubscriptionAccountStatus,
): { label: string; tone: "mint" | "blush" | "warn" | "neutral" } {
  switch (status) {
    case "ok":
      return { label: "正常", tone: "mint" };
    case "expired":
      return { label: "已过期", tone: "blush" };
    case "needs_cli_upgrade":
      return { label: "需升级 CLI", tone: "warn" };
    case "no_quota_api":
      return { label: "暂无实时额度", tone: "neutral" };
    case "error":
    default:
      return { label: "检测异常", tone: "warn" };
  }
}

function resolveGroupHostNames(group: HostQuotaProviderGroup): string[] {
  if (group.hostNames && group.hostNames.length > 0) return group.hostNames;
  if (group.hostName) return [group.hostName];
  return [];
}

function resolveBarHostNames(bar: HostQuotaGroupBar, groupHostNames: readonly string[]): string[] {
  const names =
    bar.hostNames && bar.hostNames.length > 0
      ? bar.hostNames
      : bar.hostName
        ? [bar.hostName]
        : [];
  if (names.length === 0) return [];
  if (
    names.length === groupHostNames.length &&
    names.every((n, i) => n === groupHostNames[i])
  ) {
    return [];
  }
  return names;
}

export interface QuotasPaneProps {
  onOpenMachines?: () => void;
}

export function QuotasPane({ onOpenMachines }: QuotasPaneProps = {}) {
  const link = liveStore.use((s) => s.link);
  const server = settingsStore.use((s) => s.server);
  const alertsEnabled = quotaAlertPrefsStore.use((s) => s.alertsEnabled);
  const warnRemainingPct = quotaAlertPrefsStore.use((s) => s.warnRemainingPct);

  // Primitive signature subscription avoids re-rendering on unrelated agent/space live updates.
  const onlineHostsSig = liveStore.use((s) =>
    Object.values(s.devices)
      .filter((d) => d.kind === "host" && d.online)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((d) => `${d.id}\u0001${d.name || d.id}`)
      .join("\u0002"),
  );

  const onlineHosts = useMemo<HostQuotaTarget[]>(() => {
    if (!onlineHostsSig) return [];
    return onlineHostsSig.split("\u0002").map((chunk) => {
      const sep = chunk.indexOf("\u0001");
      const id = sep >= 0 ? chunk.slice(0, sep) : chunk;
      const name = sep >= 0 ? chunk.slice(sep + 1) : id;
      return { id, name };
    });
  }, [onlineHostsSig]);

  const { aggregated, loading, anyLoaded, updatedAt } = useMultiHostQuotas(onlineHosts, {
    warnRemainingPct,
  });

  // Viewing `设置 → 订阅与额度` deterministically marks all visible alert windows as seen
  // across reloads and connected devices until severity worsens or a new reset window starts.
  useEffect(() => {
    if (aggregated.alerts.length === 0) return;
    acknowledgeQuotaAlerts(aggregated.alerts);
  }, [aggregated.alerts]);

  const [selectedHost, setSelectedHost] = useState<string>(ALL_HOSTS_FILTER);
  const [usageWindow, setUsageWindow] = useState<HostUsageWindow>("7d");
  const [refreshing, setRefreshing] = useState(false);
  const [expandedSecondaryGroups, setExpandedSecondaryGroups] = useState<Record<string, boolean>>({});
  const [foldedAccountsOpen, setFoldedAccountsOpen] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<PendingRemoveAccountItem | null>(null);
  const [requestedLogin, setRequestedLogin] = useState<{ host: HostQuotaTarget; provider: ManagedAccountProvider; label?: string; autoStart?: boolean } | null>(null);
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());
  const followupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const effectiveSelectedHost = useMemo(() => {
    if (selectedHost === ALL_HOSTS_FILTER) return ALL_HOSTS_FILTER;
    return onlineHosts.some((h) => h.id === selectedHost) ? selectedHost : ALL_HOSTS_FILTER;
  }, [onlineHosts, selectedHost]);

  const usageHosts = useMemo<HostQuotaTarget[]>(
    () =>
      effectiveSelectedHost === ALL_HOSTS_FILTER
        ? onlineHosts
        : onlineHosts.filter((h) => h.id === effectiveSelectedHost),
    [effectiveSelectedHost, onlineHosts],
  );
  const aggregatedUsage = useMultiHostUsage(usageHosts, usageWindow);
  const {
    accounts: registeredAccounts,
    busyKey: accountBusyKey,
    lastFeedback: accountFeedback,
  } = useMultiHostAccounts(usageHosts);
  const autoSwitchPolicy = useHostAutoSwitchPolicy(usageHosts[0]?.id).policy;

  const hostById = useMemo(() => {
    const map = new Map<string, HostQuotaTarget>();
    for (const h of onlineHosts) map.set(h.id, h);
    return map;
  }, [onlineHosts]);

  // Foreground-only local countdown tick (zero RPC traffic).
  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      setCountdownNowMs(Date.now());
    }, LOCAL_COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  // On-open foreground fetch for local host registered accounts (zero idle background polling).
  useEffect(() => {
    if (onlineHosts.length === 0) return;
    if (typeof document !== "undefined" && document.hidden) return;
    void fetchMultiHostAccounts(onlineHosts);
  }, [onlineHosts]);

  useEffect(() => {
    if (onlineHosts.length === 0) return;
    let cancelled = false;
    const poll = () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchMultiHostUsage(onlineHosts, usageWindow);
    };
    poll();
    const timer = setInterval(poll, HOST_USAGE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [onlineHosts, usageWindow]);

  useEffect(() => {
    if (selectedHost !== effectiveSelectedHost) {
      setSelectedHost(effectiveSelectedHost);
    }
  }, [effectiveSelectedHost, selectedHost]);

  useEffect(() => {
    if (onlineHosts.length === 0) return;
    let cancelled = false;
    let coldRetryTimer: ReturnType<typeof setTimeout> | null = null;

    const pollIfVisible = () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchMultiHostQuotas(onlineHosts);
    };

    pollIfVisible();

    const coldHostsOf = () =>
      onlineHosts.filter((h) => {
        const snap = getHostQuotasSnapshot(h.id);
        return snap.updatedAt === 0 && snap.quotas.length === 0 && snap.accounts.length === 0;
      });
    if (coldHostsOf().length > 0) {
      coldRetryTimer = setTimeout(() => {
        coldRetryTimer = null;
        if (cancelled) return;
        if (typeof document !== "undefined" && document.hidden) return;
        const stillCold = coldHostsOf();
        if (stillCold.length > 0) {
          void fetchMultiHostQuotas(stillCold);
        }
      }, COLD_QUOTA_RETRY_DELAY_MS);
    }

    const interval = setInterval(pollIfVisible, HOST_QUOTAS_POLL_MS);

    return () => {
      cancelled = true;
      clearInterval(interval);
      if (coldRetryTimer !== null) {
        clearTimeout(coldRetryTimer);
      }
    };
  }, [onlineHosts]);

  useEffect(() => {
    return () => {
      if (followupTimerRef.current !== null) {
        clearTimeout(followupTimerRef.current);
        followupTimerRef.current = null;
      }
    };
  }, []);

  const handleRefreshAll = useCallback(() => {
    if (onlineHosts.length === 0) return;
    setRefreshing(true);
    if (followupTimerRef.current !== null) {
      clearTimeout(followupTimerRef.current);
      followupTimerRef.current = null;
    }
    void Promise.all([
      fetchMultiHostQuotas(onlineHosts, { forceRefresh: true }),
      fetchMultiHostUsage(onlineHosts, usageWindow, { forceRefresh: true }),
      fetchMultiHostAccounts(onlineHosts, { forceRefresh: true }),
    ]).finally(() => {
      setRefreshing(false);
    });
    followupTimerRef.current = setTimeout(() => {
      followupTimerRef.current = null;
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchMultiHostQuotas(onlineHosts);
    }, MANUAL_REFRESH_FOLLOWUP_MS);
  }, [onlineHosts, usageWindow]);

  const handleCaptureAccounts = useCallback(
    (targetHosts: readonly HostQuotaTarget[], provider?: ManagedAccountProvider) => {
      if (targetHosts.length === 0) return;
      void Promise.all(
        targetHosts.map((host) =>
          captureHostAccounts(host, provider ? { provider } : {}),
        ),
      );
    },
    [],
  );

  const handleSwitchAccount = useCallback(
    (acct: RegisteredAccountView) => {
      const host = resolveStrictAccountHost(acct, hostById, usageHosts);
      if (!host) return;
      void switchHostAccount(host, acct.provider, acct.id);
    },
    [hostById, usageHosts],
  );

  const handleRecoverAccount = useCallback(
    (acct: RegisteredAccountView) => {
      const host = resolveStrictAccountHost(acct, hostById, usageHosts);
      if (!host) return;
      void probeHostAccountQuotas(host, acct.provider, acct.label, { accountId: acct.id, isActive: acct.isActive });
    },
    [hostById, usageHosts],
  );

  const handleConfirmRemoveAccount = useCallback(() => {
    if (!pendingRemove) return;
    const { host, account } = pendingRemove;
    setPendingRemove(null);
    void removeHostAccount(host, account.provider, account.id, account.isActive);
  }, [pendingRemove]);
  const handleReloginAccount = useCallback((acct: RegisteredAccountView) => { const h = resolveStrictAccountHost(acct, hostById, usageHosts); if (h) setRequestedLogin({ host: h, provider: acct.provider, label: acct.label, autoStart: true }); }, [hostById, usageHosts]);
  const handleRenameAccount = useCallback((acct: RegisteredAccountView, nextLabel: string) => { const h = resolveStrictAccountHost(acct, hostById, usageHosts); if (h) void renameHostAccount(h, acct.provider, acct.id, nextLabel); }, [hostById, usageHosts]);
  const handleTogglePauseAutoSwitch = useCallback((acct: RegisteredAccountView, paused: boolean) => { const h = resolveStrictAccountHost(acct, hostById, usageHosts); if (h) void toggleAccountAutoSwitchPaused(h.id, acct.provider, acct.id, paused); }, [hostById, usageHosts]);

  const toggleSecondaryGroup = useCallback((groupId: string) => {
    setExpandedSecondaryGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  }, []);

  const handleOpenMachines = useCallback(() => {
    if (onOpenMachines) {
      onOpenMachines();
    } else {
      openSettingsFrame("machines");
    }
  }, [onOpenMachines]);

  const hostStatsById = useMemo(() => {
    const map = new Map<string, { quotaCount: number; accountCount: number }>();
    for (const h of aggregated.hosts) {
      map.set(h.hostId, { quotaCount: h.quotaCount, accountCount: h.accountCount });
    }
    return map;
  }, [aggregated.hosts]);

  const filtered = useMemo<AggregatedMultiHostQuotas>(() => {
    if (effectiveSelectedHost === ALL_HOSTS_FILTER) {
      return aggregated;
    }
    const inputs: MultiHostQuotaInput[] = onlineHosts.map((h) => {
      const entry = getHostQuotasSnapshot(h.id);
      return {
        hostId: h.id,
        hostName: h.name,
        quotas: entry.quotas,
        accounts: entry.accounts,
        updatedAt: entry.updatedAt,
        sources: entry.sources,
      };
    });
    return filterMultiHostQuotasByHost(inputs, effectiveSelectedHost, {
      warnRemainingPct,
    });
  }, [aggregated, effectiveSelectedHost, onlineHosts, warnRemainingPct]);

  const subscriptionCount = filtered.accounts.length || filtered.groups.length;
  const totalSubscriptionCount = aggregated.accounts.length || aggregated.groups.length;
  const partitionedAccounts = useMemo(
    () => partitionQuotaAccounts(filtered.accounts),
    [filtered.accounts],
  );
  const accountsByProvider = useMemo(() => {
    const map = new Map<ManagedAccountProvider, RegisteredAccountView[]>();
    for (const acct of registeredAccounts) {
      const list = map.get(acct.provider);
      if (list) list.push(acct);
      else map.set(acct.provider, [acct]);
    }
    return map;
  }, [registeredAccounts]);
  const orphanProviderGroups = useMemo(
    () => collectOrphanRegisteredProviderGroups(registeredAccounts, filtered.groups, effectiveSelectedHost, onlineHosts),
    [effectiveSelectedHost, filtered.groups, onlineHosts, registeredAccounts],
  );
  const showAccountHostChips = onlineHosts.length > 1 || effectiveSelectedHost === ALL_HOSTS_FILTER;
  const hasCriticalAlert = filtered.alerts.some(
    (a) => a.severity === "exhausted" || a.severity === "critical",
  );
  const alertKpiClass =
    filtered.alerts.length === 0 ? "" : hasCriticalAlert ? " is-bad" : " is-warn";
  const isBusy = refreshing || loading;

  const syncSummaryText = useMemo(() => {
    if (!server) return "未连接中转";
    if (link !== "online" && onlineHosts.length === 0) return "连接未就绪";
    if (onlineHosts.length === 0) return "无在线设备";
    if (isBusy && updatedAt === 0) return "同步中…";
    if (updatedAt > 0) return `同步于 ${relTime(updatedAt)}`;
    return `${onlineHosts.length} 台在线`;
  }, [isBusy, link, onlineHosts.length, server, updatedAt]);

  return (
    <div className="pane sf-quotas-pane" data-testid="quotas-pane">
      <PaneTitle title="订阅与额度" />

      <div className="sf-quotas-toolbar">
        <div className="sf-quotas-sync-meta">
          <span
            className={`sf-quotas-sync-dot${isBusy ? " is-syncing" : onlineHosts.length > 0 ? " is-online" : ""}`}
            aria-hidden="true"
          />
          <span className="truncate">{syncSummaryText}</span>
        </div>
        <div className="sf-quotas-toolbar-actions">
          {onlineHosts.length === 0 ? (
            <PocketButton size="sm" variant="ghost" onClick={handleOpenMachines}>
              <Server size={13} />
              <span>设备连接</span>
            </PocketButton>
          ) : (
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="quotas-capture-all-btn"
              disabled={usageHosts.length === 0 || accountBusyKey !== null}
              onClick={() => handleCaptureAccounts(usageHosts)}
            >
              <UserPlus size={13} />
              <span>登记当前账号</span>
            </PocketButton>
          )}
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="quotas-refresh-all-btn"
            disabled={onlineHosts.length === 0 || isBusy}
            onClick={handleRefreshAll}
          >
            <RefreshCw size={13} className={isBusy ? "spin" : ""} />
            <span>{refreshing ? "刷新中…" : "刷新"}</span>
          </PocketButton>
        </div>
      </div>

      {accountFeedback ? (
        <div
          className={`sf-quotas-feedback is-${accountFeedback.tone}`}
          data-testid="quotas-account-feedback"
          role="status"
        >
          {accountFeedback.tone === "ok" ? (
            <CheckCircle2 size={14} aria-hidden="true" />
          ) : (
            <AlertTriangle size={14} aria-hidden="true" />
          )}
          <span className="sf-quotas-feedback-text">{accountFeedback.text}</span>
          <PocketIconButton
            size="sm"
            aria-label="关闭提示"
            onClick={clearAccountRegistryFeedback}
          >
            <X size={13} />
          </PocketIconButton>
        </div>
      ) : null}

      {/* Compact inline device filter pills */}
      <div
        className="sf-quotas-host-filter"
        role="tablist"
        aria-label="按在线设备筛选订阅与额度"
        data-testid="quotas-host-filter"
      >
        <button
          type="button"
          role="tab"
          aria-selected={effectiveSelectedHost === ALL_HOSTS_FILTER}
          className={`sf-quotas-host-pill${effectiveSelectedHost === ALL_HOSTS_FILTER ? " is-active" : ""}`}
          onClick={() => setSelectedHost(ALL_HOSTS_FILTER)}
        >
          <Layers size={13} aria-hidden="true" />
          <span>全部</span>
          <span className="sf-quotas-host-count mono num">{totalSubscriptionCount}</span>
        </button>
        {onlineHosts.map((h) => {
          const stat = hostStatsById.get(h.id);
          const pillCount = stat ? stat.accountCount || stat.quotaCount : 0;
          const active = effectiveSelectedHost === h.id;
          const hostDisplayLabel = formatDisambiguatedHostName(h.id, h.name, onlineHosts);
          return (
            <button
              key={h.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`sf-quotas-host-pill${active ? " is-active" : ""}`}
              title={`${hostDisplayLabel} · ${stat?.accountCount ?? 0} 订阅 · ${stat?.quotaCount ?? 0} 窗口`}
              onClick={() => setSelectedHost(h.id)}
            >
              <Monitor size={13} aria-hidden="true" />
              <span className="truncate">{hostDisplayLabel}</span>
              <span className="sf-quotas-host-count mono num">{pillCount}</span>
            </button>
          );
        })}
      </div>

      {/* Whisper-quiet 1-line 4-metric summary bar */}
      <div className="sf-quotas-kpi-grid" data-testid="quotas-kpi-grid">
        <div className="sf-quotas-kpi">
          <span className="sf-quotas-kpi-label">
            <Server size={11} aria-hidden="true" />
            <span className="truncate">在线设备</span>
          </span>
          <span className="sf-quotas-kpi-val mono num">{onlineHosts.length}</span>
        </div>

        <div className="sf-quotas-kpi">
          <span className="sf-quotas-kpi-label">
            <Layers size={11} aria-hidden="true" />
            <span className="truncate">订阅账号</span>
          </span>
          <span className="sf-quotas-kpi-val mono num">{subscriptionCount}</span>
        </div>

        <div className="sf-quotas-kpi">
          <span className="sf-quotas-kpi-label">
            <Gauge size={11} aria-hidden="true" />
            <span className="truncate">额度窗口</span>
          </span>
          <span className="sf-quotas-kpi-val mono num">{filtered.bars.length}</span>
        </div>

        <div className={`sf-quotas-kpi${alertKpiClass}`}>
          <span className="sf-quotas-kpi-label">
            <ShieldAlert size={11} aria-hidden="true" />
            <span className="truncate">预警</span>
          </span>
          <span className="sf-quotas-kpi-val mono num">
            {filtered.alerts.length}
          </span>
        </div>
      </div>

      {/* Live OAuth Quota & Multi-Account Switch Cards FIRST (Screen 1) */}
      <SetHeading>OAuth 订阅</SetHeading>
      {filtered.groups.length > 0 || orphanProviderGroups.length > 0 ? (
        <div className="sf-quotas-card-grid" data-testid="quotas-live-groups">
          {filtered.groups.map((g) => {
            const hostNames = resolveGroupHostNames(g);
            const hostChips = resolveGroupDisplayHostChips(g, hostById, onlineHosts);
            const alertMeta = g.alertSeverity ? alertSeverityMeta(g.alertSeverity) : null;
            const overallRemainLabel =
              g.minRemainPct <= 0 ? "已用完" : `剩 ${fmtPctClean(g.minRemainPct)}`;
            const managedProvider = resolveManagedProviderForGroup(g.providerKey, g.source);
            const providerAccounts = managedProvider
              ? filterProviderAccountsForGroup(
                  accountsByProvider.get(managedProvider) ?? [],
                  g,
                  effectiveSelectedHost,
                  onlineHosts,
                )
              : [];
            const captureTargets = managedProvider
              ? resolveGroupCaptureTargets(g, hostById, usageHosts, onlineHosts)
              : [];
            const secondaryBars = g.secondaryBars ?? [];
            const secondaryExpanded = Boolean(expandedSecondaryGroups[g.id]);

            const renderQuotaBarRow = (bar: HostQuotaGroupBar, idx: number, keyPrefix: string) => {
              const blockingCap = resolveBlockingLongerWindowCap(bar, g.bars, countdownNowMs);
              const barTone = blockingCap ? "bad" : resolveBarTone(bar);
              const winLabel = formatWindowLabel(bar.label);
              const resetLabel = resolveLiveBarResetCountdown(bar, countdownNowMs);
              const remainPct = clampPct(bar.remainPct);
              const fillWidth =
                remainPct > 0
                  ? Math.max(MIN_VISIBLE_FILL_PCT, Math.min(MAX_PCT, remainPct))
                  : 0;
              const barHosts = resolveBarHostNames(bar, hostNames);

              return (
                <div key={`${keyPrefix}-${bar.label}-${idx}`} className="sf-quota-bar-item">
                  <div className="sf-quota-bar-top">
                    <span className="sf-quota-bar-win truncate">{winLabel}</span>
                    <span className="sf-quota-bar-right mono num">
                      <span className={`sf-quota-bar-remain tone-${barTone}`}>
                        {bar.remainPct <= 0 ? "已用完" : `剩 ${bar.remainText}`}
                      </span>
                      {resetLabel ? <span className="sf-quota-bar-reset">· {resetLabel}</span> : null}
                    </span>
                  </div>

                  <div
                    className="sf-quota-bar-track"
                    title={
                      blockingCap
                        ? `原始剩余 ${bar.remainText} · ${blockingCap.notice}`
                        : bar.pace
                          ? `剩余 ${bar.remainText} · 已用 ${fmtPctClean(bar.usedPct)} · 时间进度 ${fmtPctClean(bar.pace.elapsedPct)} · ${bar.pace.label}`
                          : `剩余 ${bar.remainText} · 已用 ${fmtPctClean(bar.usedPct)}`
                    }
                  >
                    <div className="sf-quota-bar-fill-clip">
                      <span
                        className={`sf-quota-bar-fill tone-${barTone}`}
                        style={{ width: `${fillWidth}%` }}
                      />
                    </div>
                    {bar.pace && !blockingCap ? (
                      <span
                        className={`sf-quota-pace-tick status-${bar.pace.status}`}
                        style={{ left: `${clampPct(MAX_PCT - bar.pace.elapsedPct)}%` }}
                        aria-hidden="true"
                      />
                    ) : null}
                  </div>

                  <div className="sf-quota-bar-foot">
                    <span className="sf-quota-bar-used mono num">
                      {blockingCap ? blockingCap.notice : `已用 ${fmtPctClean(bar.usedPct)}`}
                      {bar.note ? ` · ${bar.note}` : ""}
                      {barHosts.length > 0 ? ` · ${barHosts.join("、")}` : ""}
                    </span>
                    {blockingCap ? (
                      <span className="sf-quota-pace-group">
                        <span className="sf-quota-pace-badge status-exhausted mono">
                          {blockingCap.badgeLabel}
                        </span>
                      </span>
                    ) : bar.pace ? (
                      <span className="sf-quota-pace-group">
                        <span className={`sf-quota-pace-badge status-${bar.pace.status} mono`}>
                          {bar.pace.label}
                        </span>
                        {bar.pace.projectedExhaustText ? (
                          <span className="sf-quota-pace-proj mono">
                            {bar.pace.projectedExhaustText}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            };

            return (
              <section
                key={g.id}
                className={`sf-quota-card${g.alertSeverity ? ` alert-${g.alertSeverity}` : ""}`}
                data-testid="quotas-provider-card"
                data-provider={g.id}
              >
                <div className="sf-quota-card-head">
                  <div className="sf-quota-card-brand">
                    <ModelBrandIcon provider={g.brandProvider} label={g.title} size={16} />
                    <div className="sf-quota-card-title-wrap">
                      <div className="sf-quota-card-title-row">
                        <span className="sf-quota-card-title truncate">{g.title}</span>
                        {g.source ? <span className="sf-quota-source-pill mono">{g.source}</span> : null}
                      </div>
                      {g.account || hostChips.length > 0 ? (
                        <div className="sf-quota-meta-row">
                          {g.account ? (
                            <span className="sf-quota-meta-pill mono truncate" title={g.account}>
                              {g.account}
                            </span>
                          ) : null}
                          {hostChips.map((chip) => (
                            <span key={chip.key} className="sf-quota-host-chip" title={`来源设备：${chip.label}`}>
                              <Monitor size={11} aria-hidden="true" />
                              <span className="truncate">{chip.label}</span>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  <div className="sf-quota-card-badges">
                    {managedProvider && captureTargets.length > 0
                      ? captureTargets.map((target) => (
                          <PocketButton
                            key={`cap-${target.host.id}`}
                            size="sm"
                            variant="ghost"
                            data-testid="quotas-provider-capture-btn"
                            data-host-id={target.host.id}
                            disabled={accountBusyKey !== null}
                            onClick={() => handleCaptureAccounts([target.host], managedProvider)}
                          >
                            <UserPlus size={12} />
                            <span>
                              {captureTargets.length > 1 ? `登记 ${target.label}` : "登记当前账号"}
                            </span>
                          </PocketButton>
                        ))
                      : null}
                    {alertMeta ? <PocketBadge tone={alertMeta.tone}>{alertMeta.label}</PocketBadge> : null}
                    <PocketBadge tone={groupToneToBadgeTone(g.tone)} className="mono num">
                      {overallRemainLabel}
                    </PocketBadge>
                  </div>
                </div>

                <div className="sf-quota-bar-list">
                  {g.bars.map((bar, idx) => renderQuotaBarRow(bar, idx, `${g.id}-primary`))}
                </div>

                {/* Reversible per-card collapsible secondary buckets (e.g. Antigravity Claude/GPT) */}
                {secondaryBars.length > 0 ? (
                  <div className="sf-quota-secondary-wrap" data-testid="quotas-secondary-section">
                    <button
                      type="button"
                      className="sf-quota-secondary-toggle"
                      data-testid="quotas-secondary-toggle"
                      aria-expanded={secondaryExpanded}
                      onClick={() => toggleSecondaryGroup(g.id)}
                    >
                      {secondaryExpanded ? (
                        <ChevronDown size={13} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={13} aria-hidden="true" />
                      )}
                      <span>次要模型额度（{secondaryBars.length} 项）</span>
                    </button>
                    {secondaryExpanded ? (
                      <div className="sf-quota-secondary-list" data-testid="quotas-secondary-bars">
                        {secondaryBars.map((bar, idx) =>
                          renderQuotaBarRow(bar, idx, `${g.id}-secondary`),
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Local multi-account fast-switch tray (active + standby with reset countdowns & 401/429 recovery) */}
                {managedProvider && providerAccounts.length > 0 ? (
                  <QuotasAccountSwitcherTray
                    managedProvider={managedProvider}
                    providerAccounts={providerAccounts}
                    hostById={hostById}
                    usageHosts={usageHosts}
                    showHostBadge={showAccountHostChips}
                    countdownNowMs={countdownNowMs}
                    accountBusyKey={accountBusyKey}
                    pendingRemove={pendingRemove}
                    onSwitchAccount={handleSwitchAccount}
                    onRecoverAccount={handleRecoverAccount}
                    pausedAccountIds={getPausedAccountIds(autoSwitchPolicy, managedProvider)}
                    onReloginAccount={handleReloginAccount}
                    onRenameAccount={handleRenameAccount}
                    onTogglePauseAutoSwitch={handleTogglePauseAutoSwitch}
                    onRequestRemove={setPendingRemove}
                    onConfirmRemove={handleConfirmRemoveAccount}
                    onCancelRemove={() => setPendingRemove(null)}
                    renderRemoveConfirm={(acct) => (
                      <div className="sf-quota-inline-remove" data-testid="quotas-inline-remove-confirm" role="status">
                        <div className="sf-quota-inline-remove-copy">
                          <span className="sf-quota-inline-remove-title truncate">确认移除本机登记「{acct.label}」？</span>
                          <span className="sf-quota-inline-remove-sub truncate">
                            {acct.isActive ? "仅删除快速切换快照，不注销当前 CLI 登录" : "后续可随时重新登录后再次登记"}
                          </span>
                        </div>
                        <div className="sf-quota-inline-remove-actions">
                          <PocketButton size="sm" variant="danger" data-testid="quotas-confirm-remove-btn" disabled={accountBusyKey !== null} onClick={handleConfirmRemoveAccount}>确认移除</PocketButton>
                          <PocketButton size="sm" variant="ghost" data-testid="quotas-cancel-remove-btn" onClick={() => setPendingRemove(null)}>取消</PocketButton>
                        </div>
                      </div>
                    )}
                    renderSwitchButton={({ isSwitching, disabled, onClick }) => (
                      <PocketButton size="sm" variant="soft" data-testid="quotas-switch-account-btn" disabled={disabled} onClick={onClick}>
                        <RefreshCw size={12} className={isSwitching ? "spin" : ""} />
                        <span>{isSwitching ? "切换中…" : "切换"}</span>
                      </PocketButton>
                    )}
                  />
                ) : null}
              </section>
            );
          })}
          {orphanProviderGroups.map((og) => {
            const targetHost = hostById.get(og.hostId);
            const orphanBadge = resolveOrphanGroupStatusBadge(og.accounts);
            return (
              <section
                key={`orphan:${og.key}`}
                className="sf-quota-card"
                data-testid="quotas-orphan-provider-card"
                data-provider={og.provider}
                data-host-id={og.hostId}
              >
                <div className="sf-quota-card-head">
                  <div className="sf-quota-card-brand">
                    <ModelBrandIcon provider={og.brandProvider} label={og.title} size={16} />
                    <div className="sf-quota-card-title-wrap">
                      <div className="sf-quota-card-title-row">
                        <span className="sf-quota-card-title truncate">{og.title}</span>
                        <span className="sf-quota-source-pill mono">{og.provider}</span>
                      </div>
                      <div className="sf-quota-meta-row">
                        <span className="sf-quota-host-chip" title={`来源设备：${og.hostName}`}>
                          <Monitor size={11} aria-hidden="true" />
                          <span className="truncate">{og.hostName}</span>
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="sf-quota-card-badges">
                    {targetHost ? (
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        disabled={accountBusyKey !== null}
                        onClick={() => handleCaptureAccounts([targetHost], og.provider)}
                      >
                        <UserPlus size={12} />
                        <span>登记当前账号</span>
                      </PocketButton>
                    ) : null}
                    <PocketBadge tone={orphanBadge.tone}>{orphanBadge.label}</PocketBadge>
                  </div>
                </div>
                <QuotasAccountSwitcherTray
                  managedProvider={og.provider}
                  providerAccounts={og.accounts}
                  hostById={hostById}
                  usageHosts={usageHosts}
                  showHostBadge={showAccountHostChips}
                  countdownNowMs={countdownNowMs}
                  accountBusyKey={accountBusyKey}
                  pendingRemove={pendingRemove}
                  onSwitchAccount={handleSwitchAccount}
                  onRecoverAccount={handleRecoverAccount}
                  pausedAccountIds={getPausedAccountIds(autoSwitchPolicy, og.provider)}
                  onReloginAccount={handleReloginAccount}
                  onRenameAccount={handleRenameAccount}
                  onTogglePauseAutoSwitch={handleTogglePauseAutoSwitch}
                  onRequestRemove={setPendingRemove}
                  onConfirmRemove={handleConfirmRemoveAccount}
                  onCancelRemove={() => setPendingRemove(null)}
                />
              </section>
            );
          })}
        </div>
      ) : (
        <div className="sf-quotas-empty" data-testid="quotas-empty-state">
          {onlineHosts.length === 0 ? (
            <>
              <Server size={20} className="sf-quotas-empty-ic" aria-hidden="true" />
              <div className="sf-quotas-empty-title">暂无在线设备</div>
              <PocketButton size="sm" variant="soft" onClick={handleOpenMachines}>
                <Server size={13} />
                <span>设备连接</span>
              </PocketButton>
            </>
          ) : loading && !anyLoaded ? (
            <>
              <RefreshCw size={18} className="sf-quotas-empty-ic spin" aria-hidden="true" />
              <div className="sf-quotas-empty-title">同步中…</div>
            </>
          ) : (
            <>
              <Gauge size={20} className="sf-quotas-empty-ic" aria-hidden="true" />
              <div className="sf-quotas-empty-title">暂无 OAuth 实时额度</div>
              <PocketButton
                size="sm"
                variant="soft"
                disabled={isBusy}
                onClick={handleRefreshAll}
              >
                <RefreshCw size={13} className={isBusy ? "spin" : ""} />
                <span>刷新</span>
              </PocketButton>
            </>
          )}
        </div>
      )}

      {/* Registered Subscription Accounts Ledger (Active front-and-center; expired/no-quota folded by default) */}
      <SetHeading>已登记账号</SetHeading>
      {filtered.accounts.length > 0 ? (
        <div className="sf-quotas-ledger" data-testid="quotas-accounts-ledger">
          {partitionedAccounts.primary.map((acct: AggregatedSubscriptionAccount, idx: number) => {
            const statusMeta = accountStatusMeta(acct.status);
            const noteToneClass =
              acct.status === "expired"
                ? " is-expired"
                : acct.status === "needs_cli_upgrade" || acct.status === "error"
                  ? " is-warn"
                  : "";
            const hostScope = (acct.hostIds?.length ? acct.hostIds : acct.hostId ? [acct.hostId] : []).join(",");
            const rowKey = `${acct.id}|${acct.providerKey}|${acct.source}|${hostScope}|${acct.accountKey ?? ""}|${acct.workspaceKey ?? ""}|${acct.account ?? ""}|${idx}`;

            return (
              <div
                key={rowKey}
                className={`sf-quota-account-row status-${acct.status}`}
                data-testid="quotas-account-row"
              >
                <div className="sf-quota-account-top">
                  <div className="sf-quota-account-brand">
                    <ModelBrandIcon provider={acct.brandProvider} label={acct.providerTitle} size={15} />
                    <span className="sf-quota-account-title truncate">{acct.providerTitle}</span>
                    {acct.source ? <span className="sf-quota-source-pill mono">{acct.source}</span> : null}
                    {acct.plan ? <span className="sf-quota-plan-pill">{acct.plan}</span> : null}
                  </div>
                  <div className="sf-quota-account-right">
                    {acct.balanceText ? (
                      <span className="sf-quota-balance-pill mono truncate" title={acct.balanceText}>
                        {acct.balanceText}
                      </span>
                    ) : null}
                    <PocketBadge tone={statusMeta.tone}>{statusMeta.label}</PocketBadge>
                  </div>
                </div>

                <div className="sf-quota-account-meta">
                  {acct.account ? (
                    <span className="sf-quota-meta-pill mono truncate" title={acct.account}>
                      {acct.account}
                    </span>
                  ) : null}
                  {acct.quotaCount > 0 ? (
                    <span className="sf-quota-account-count mono num">
                      {acct.quotaCount} 个额度窗口
                    </span>
                  ) : null}
                  {acct.hostNames.map((hostName, hostIdx) => (
                    <span key={`${hostName}:${hostIdx}`} className="sf-quota-host-chip" title={`已登记设备：${hostName}`}>
                      <Monitor size={11} aria-hidden="true" />
                      <span className="truncate">{hostName}</span>
                    </span>
                  ))}
                </div>

                {acct.statusNote ? (
                  <div className={`sf-quota-account-note${noteToneClass}`}>
                    {acct.status === "expired" ||
                    acct.status === "needs_cli_upgrade" ||
                    acct.status === "error" ? (
                      <AlertTriangle size={13} aria-hidden="true" />
                    ) : (
                      <Info size={13} aria-hidden="true" />
                    )}
                    <span>{acct.statusNote}</span>
                  </div>
                ) : null}
              </div>
            );
          })}

          {partitionedAccounts.folded.length > 0 ? (
            <div className="sf-quotas-folded-drawer" data-testid="quotas-folded-accounts-drawer">
              <button
                type="button"
                className="sf-quotas-folded-toggle"
                data-testid="quotas-folded-accounts-toggle"
                aria-expanded={foldedAccountsOpen}
                onClick={() => setFoldedAccountsOpen((open) => !open)}
              >
                <span className="sf-quotas-folded-toggle-left">
                  {foldedAccountsOpen ? (
                    <ChevronDown size={14} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} aria-hidden="true" />
                  )}
                  <span className="truncate">{partitionedAccounts.foldedSummaryLabel}</span>
                </span>
                <span className="sf-quotas-folded-toggle-action">
                  {foldedAccountsOpen ? "收起" : "展开查看"}
                </span>
              </button>

              {foldedAccountsOpen ? (
                <div className="sf-quotas-folded-list" data-testid="quotas-folded-accounts-list">
                  {partitionedAccounts.folded.map((acct: AggregatedSubscriptionAccount, idx: number) => {
                    const statusMeta = accountStatusMeta(acct.status);
                    const noteToneClass =
                      acct.status === "expired"
                        ? " is-expired"
                        : acct.status === "needs_cli_upgrade" || acct.status === "error"
                          ? " is-warn"
                          : "";
                    const hostScope = (acct.hostIds?.length ? acct.hostIds : acct.hostId ? [acct.hostId] : []).join(",");
                    const rowKey = `folded|${acct.id}|${acct.providerKey}|${acct.source}|${hostScope}|${acct.accountKey ?? ""}|${acct.workspaceKey ?? ""}|${acct.account ?? ""}|${idx}`;

                    return (
                      <div
                        key={rowKey}
                        className={`sf-quota-account-row status-${acct.status}`}
                        data-testid="quotas-folded-account-row"
                      >
                        <div className="sf-quota-account-top">
                          <div className="sf-quota-account-brand">
                            <ModelBrandIcon provider={acct.brandProvider} label={acct.providerTitle} size={15} />
                            <span className="sf-quota-account-title truncate">{acct.providerTitle}</span>
                            {acct.source ? <span className="sf-quota-source-pill mono">{acct.source}</span> : null}
                            {acct.plan ? <span className="sf-quota-plan-pill">{acct.plan}</span> : null}
                          </div>
                          <div className="sf-quota-account-right">
                            <PocketBadge tone={statusMeta.tone}>{statusMeta.label}</PocketBadge>
                          </div>
                        </div>

                        <div className="sf-quota-account-meta">
                          {acct.account ? (
                            <span className="sf-quota-meta-pill mono truncate" title={acct.account}>
                              {acct.account}
                            </span>
                          ) : null}
                          {acct.hostNames.map((hostName) => (
                            <span key={hostName} className="sf-quota-host-chip" title={`已登记设备：${hostName}`}>
                              <Monitor size={11} aria-hidden="true" />
                              <span className="truncate">{hostName}</span>
                            </span>
                          ))}
                        </div>

                        {acct.statusNote ? (
                          <div className={`sf-quota-account-note${noteToneClass}`}>
                            {acct.status === "expired" ||
                            acct.status === "needs_cli_upgrade" ||
                            acct.status === "error" ? (
                              <AlertTriangle size={13} aria-hidden="true" />
                            ) : (
                              <Info size={13} aria-hidden="true" />
                            )}
                            <span>{acct.statusNote}</span>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="sf-quotas-ledger-empty" data-testid="quotas-accounts-empty">
          {onlineHosts.length === 0 ? "暂无在线设备" : "暂未检测到已登录账号"}
        </div>
      )}

      {/* Dedicated Non-OAuth API Spend & Project Heat-Grid (below subscription cards) */}
      <SetHeading>API 花费与分布</SetHeading>
      <SpendOverviewPanel
        usage={aggregatedUsage}
        window={usageWindow}
        onWindowChange={setUsageWindow}
      />

      {/* Compact Auto-Switch Recovery & Low-Quota Alert Settings */}
      <SetHeading>自动容灾与预警</SetHeading>
      <QuotasAutoRecoveryControls hosts={usageHosts} requestedLogin={requestedLogin} onClearRequestedLogin={() => setRequestedLogin(null)} />
      <SetRow
        title="低额度提醒"
        about="剩余低于阈值时提示"
      >
        <PocketSwitch
          checked={alertsEnabled}
          onCheckedChange={setQuotaAlertsEnabled}
          label="启用低额度提醒"
        />
      </SetRow>
      {resolveQuotaAlertsDisclosure({ alertsEnabled }).showThresholdRow ? (
        <SetRow
          title="阈值"
          about="剩余比例"
        >
          <PocketSelect
            size="sm"
            ariaLabel="低额度预警阈值"
            value={String(warnRemainingPct)}
            options={THRESHOLD_SELECT_OPTIONS}
            onValueChange={(v) => setQuotaAlertWarnPct(Number(v) as QuotaAlertWarnPct)}
          />
        </SetRow>
      ) : null}
    </div>
  );
}
