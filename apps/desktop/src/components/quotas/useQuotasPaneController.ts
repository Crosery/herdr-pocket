import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  filterMultiHostQuotasByHost,
  partitionQuotaAccounts,
  type AggregatedMultiHostQuotas,
  type HostUsageWindow,
  type ManagedAccountProvider,
  type MultiHostQuotaInput,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { useToast } from "../PocketUI";
import type { PendingRemoveAccountItem } from "../QuotasAccountSwitcherTray";
import {
  captureHostAccounts,
  fetchMultiHostAccounts,
  probeHostAccountQuotas,
  removeHostAccount,
  resolveManagedProviderForGroup,
  switchHostAccount,
  useMultiHostAccounts,
} from "../../lib/accountRegistryStore";
import {
  findQuotaStuckAgentsForProvider,
  formatSwitchAndRecoverFeedback,
  recoverStuckAgents,
  renameHostAccount,
  switchAndRecoverAccount,
  toggleAccountAutoSwitchPaused,
  useHostAutoSwitchPolicy,
} from "../../lib/accountRecoveryClient";
import {
  HOST_QUOTAS_POLL_MS,
  acknowledgeQuotaAlerts,
  fetchMultiHostQuotas,
  getHostQuotasSnapshot,
  quotaAlertPrefsStore,
  useMultiHostQuotas,
  type HostQuotaTarget,
} from "../../lib/hostQuotasStore";
import {
  HOST_USAGE_POLL_MS,
  fetchMultiHostUsage,
  useMultiHostUsage,
} from "../../lib/hostUsageStore";
import {
  collectOrphanRegisteredProviderGroups,
  filterProviderAccountsForGroup,
  resolveStrictAccountHost,
} from "../../lib/quotaPresentationHelpers";
import { allAgents, liveStore, relTime, settingsStore } from "../../lib/store";
import { groupNeedsAttention } from "./quotaPaneHelpers";

export const ALL_HOSTS_FILTER = "all";
export const ATTENTION_FILTER = "attention";
const MANUAL_REFRESH_FOLLOWUP_MS = 3_500;
const COLD_QUOTA_RETRY_DELAY_MS = 4_000;
const LOCAL_COUNTDOWN_TICK_MS = 30_000;

export interface QuotasRequestedLogin {
  host: HostQuotaTarget;
  provider: ManagedAccountProvider;
  label?: string;
  autoStart?: boolean;
}

export function useQuotasPaneController() {
  const toast = useToast();
  const link = liveStore.use((s) => s.link);
  const agentsMap = liveStore.use((s) => s.agents);
  const server = settingsStore.use((s) => s.server);
  const alertsEnabled = quotaAlertPrefsStore.use((s) => s.alertsEnabled);
  const warnRemainingPct = quotaAlertPrefsStore.use((s) => s.warnRemainingPct);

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

  useEffect(() => {
    if (aggregated.alerts.length === 0) return;
    acknowledgeQuotaAlerts(aggregated.alerts);
  }, [aggregated.alerts]);

  const [selectedHost, setSelectedHost] = useState<string>(ALL_HOSTS_FILTER);
  const [usageWindow, setUsageWindow] = useState<HostUsageWindow>("7d");
  const [refreshing, setRefreshing] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<PendingRemoveAccountItem | null>(null);
  const [requestedLogin, setRequestedLogin] = useState<QuotasRequestedLogin | null>(null);
  const [quickActionBusyKey, setQuickActionBusyKey] = useState<string | null>(null);
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());
  const followupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flatAgents = useMemo(() => allAgents(agentsMap), [agentsMap]);

  const effectiveSelectedHost = useMemo(() => {
    if (selectedHost === ALL_HOSTS_FILTER || selectedHost === ATTENTION_FILTER) return selectedHost;
    return onlineHosts.some((h) => h.id === selectedHost) ? selectedHost : ALL_HOSTS_FILTER;
  }, [onlineHosts, selectedHost]);

  const isHostScopeAll =
    effectiveSelectedHost === ALL_HOSTS_FILTER || effectiveSelectedHost === ATTENTION_FILTER;

  const usageHosts = useMemo<HostQuotaTarget[]>(
    () =>
      isHostScopeAll ? onlineHosts : onlineHosts.filter((h) => h.id === effectiveSelectedHost),
    [effectiveSelectedHost, isHostScopeAll, onlineHosts],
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

  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      setCountdownNowMs(Date.now());
    }, LOCAL_COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (onlineHosts.length === 0 || (typeof document !== "undefined" && document.hidden)) return;
    void fetchMultiHostAccounts(onlineHosts);
  }, [onlineHosts]);

  useEffect(() => {
    if (onlineHosts.length === 0) return;
    let cancelled = false;
    const poll = () => {
      if (cancelled || (typeof document !== "undefined" && document.hidden)) return;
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
    if (selectedHost !== effectiveSelectedHost) setSelectedHost(effectiveSelectedHost);
  }, [effectiveSelectedHost, selectedHost]);

  useEffect(() => {
    if (onlineHosts.length === 0) return;
    let cancelled = false;
    let coldRetryTimer: ReturnType<typeof setTimeout> | null = null;
    const pollIfVisible = () => {
      if (cancelled || (typeof document !== "undefined" && document.hidden)) return;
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
        if (cancelled || (typeof document !== "undefined" && document.hidden)) return;
        const stillCold = coldHostsOf();
        if (stillCold.length > 0) void fetchMultiHostQuotas(stillCold);
      }, COLD_QUOTA_RETRY_DELAY_MS);
    }
    const interval = setInterval(pollIfVisible, HOST_QUOTAS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
      if (coldRetryTimer !== null) clearTimeout(coldRetryTimer);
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
    ]).finally(() => setRefreshing(false));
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
        targetHosts.map((host) => captureHostAccounts(host, provider ? { provider } : {})),
      );
    },
    [],
  );

  const handleSwitchAccount = useCallback(
    (acct: RegisteredAccountView) => {
      const host = resolveStrictAccountHost(acct, hostById, usageHosts);
      if (host) void switchHostAccount(host, acct.provider, acct.id);
    },
    [hostById, usageHosts],
  );

  const handleRecoverAccount = useCallback(
    (acct: RegisteredAccountView) => {
      const host = resolveStrictAccountHost(acct, hostById, usageHosts);
      if (host) {
        void probeHostAccountQuotas(host, acct.provider, acct.label, {
          accountId: acct.id,
          isActive: acct.isActive,
        });
      }
    },
    [hostById, usageHosts],
  );

  const handleConfirmRemoveAccount = useCallback(() => {
    if (!pendingRemove) return;
    const { host, account } = pendingRemove;
    setPendingRemove(null);
    void removeHostAccount(host, account.provider, account.id, account.isActive);
  }, [pendingRemove]);

  const handleReloginAccount = useCallback(
    (acct: RegisteredAccountView) => {
      const h = resolveStrictAccountHost(acct, hostById, usageHosts);
      if (h) setRequestedLogin({ host: h, provider: acct.provider, label: acct.label, autoStart: true });
    },
    [hostById, usageHosts],
  );

  const handleRenameAccount = useCallback(
    (acct: RegisteredAccountView, nextLabel: string) => {
      const h = resolveStrictAccountHost(acct, hostById, usageHosts);
      if (h) void renameHostAccount(h, acct.provider, acct.id, nextLabel);
    },
    [hostById, usageHosts],
  );

  const handleTogglePauseAutoSwitch = useCallback(
    (acct: RegisteredAccountView, paused: boolean) => {
      const h = resolveStrictAccountHost(acct, hostById, usageHosts);
      if (h) void toggleAccountAutoSwitchPaused(h.id, acct.provider, acct.id, paused);
    },
    [hostById, usageHosts],
  );

  const handleQuickSwitchBest = useCallback(
    async (acct: RegisteredAccountView, hasStuckSessions: boolean) => {
      const host = resolveStrictAccountHost(acct, hostById, usageHosts);
      if (!host) return;
      const key = `quick-switch:${host.id}:${acct.provider}:${acct.id}`;
      setQuickActionBusyKey(key);
      try {
        if (hasStuckSessions) {
          const res = await switchAndRecoverAccount(host, {
            provider: acct.provider,
            accountId: acct.id,
            recoverStuck: true,
            autoContinue: true,
            scope: "quota_stuck_only",
            trigger: "manual",
          });
          const fb = formatSwitchAndRecoverFeedback(res);
          toast(fb.text, fb.tone === "error");
        } else {
          await switchHostAccount(host, acct.provider, acct.id);
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : "快速切换账号失败", true);
      } finally {
        setQuickActionBusyKey((cur) => (cur === key ? null : cur));
      }
    },
    [hostById, toast, usageHosts],
  );

  const handleRecoverProviderStuck = useCallback(
    async (host: HostQuotaTarget, provider: ManagedAccountProvider) => {
      const key = `recover:${host.id}:${provider}`;
      setQuickActionBusyKey(key);
      try {
        const res = await recoverStuckAgents(host, {
          provider,
          scope: "quota_stuck_only",
          autoContinue: true,
        });
        if (!res.ok) toast(res.error || "重拉受阻会话失败", true);
        else toast(res.summaryText || `已重拉 ${res.resumed.length} 个受阻会话`);
      } catch (err) {
        toast(err instanceof Error ? err.message : "重拉受阻会话失败", true);
      } finally {
        setQuickActionBusyKey((cur) => (cur === key ? null : cur));
      }
    },
    [toast],
  );

  const hostStatsById = useMemo(() => {
    const map = new Map<string, { quotaCount: number; accountCount: number }>();
    for (const h of aggregated.hosts) {
      map.set(h.hostId, { quotaCount: h.quotaCount, accountCount: h.accountCount });
    }
    return map;
  }, [aggregated.hosts]);

  const filtered = useMemo<AggregatedMultiHostQuotas>(() => {
    if (isHostScopeAll) return aggregated;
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
    return filterMultiHostQuotasByHost(inputs, effectiveSelectedHost, { warnRemainingPct });
  }, [aggregated, effectiveSelectedHost, isHostScopeAll, onlineHosts, warnRemainingPct]);

  const partitionedAccounts = useMemo(() => partitionQuotaAccounts(filtered.accounts), [filtered.accounts]);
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
    () =>
      collectOrphanRegisteredProviderGroups(
        registeredAccounts,
        filtered.groups,
        isHostScopeAll ? ALL_HOSTS_FILTER : effectiveSelectedHost,
        onlineHosts,
      ),
    [effectiveSelectedHost, filtered.groups, isHostScopeAll, onlineHosts, registeredAccounts],
  );

  const groupEntries = useMemo(() => {
    const hostScope = isHostScopeAll ? undefined : effectiveSelectedHost;
    return filtered.groups.map((g) => {
      const managedProvider = resolveManagedProviderForGroup(g.providerKey, g.source);
      const providerAccounts = managedProvider
        ? filterProviderAccountsForGroup(
            accountsByProvider.get(managedProvider) ?? [],
            g,
            isHostScopeAll ? ALL_HOSTS_FILTER : effectiveSelectedHost,
            onlineHosts,
          )
        : [];
      const stuckAgents = managedProvider
        ? findQuotaStuckAgentsForProvider(flatAgents, managedProvider, hostScope)
        : [];
      const attention = groupNeedsAttention(g, stuckAgents.length, warnRemainingPct);
      return { g, managedProvider, providerAccounts, stuckAgents, attention };
    });
  }, [accountsByProvider, effectiveSelectedHost, filtered.groups, flatAgents, isHostScopeAll, onlineHosts, warnRemainingPct]);

  const attentionGroups = useMemo(() => groupEntries.filter((e) => e.attention), [groupEntries]);
  const healthyGroups = useMemo(() => groupEntries.filter((e) => !e.attention), [groupEntries]);
  const isBusy = refreshing || loading;

  const syncSummaryText = useMemo(() => {
    if (!server) return "未连接中转";
    if (link !== "online" && onlineHosts.length === 0) return "连接未就绪";
    if (onlineHosts.length === 0) return "无在线设备";
    if (isBusy && updatedAt === 0) return "同步中…";
    if (updatedAt > 0) return `同步于 ${relTime(updatedAt)}`;
    return `${onlineHosts.length} 台在线`;
  }, [isBusy, link, onlineHosts.length, server, updatedAt]);

  return {
    alertsEnabled,
    warnRemainingPct,
    onlineHosts,
    hostById,
    hostStatsById,
    usageHosts,
    effectiveSelectedHost,
    setSelectedHost,
    isHostScopeAll,
    usageWindow,
    setUsageWindow,
    aggregatedUsage,
    loading,
    anyLoaded,
    refreshing,
    isBusy,
    syncSummaryText,
    filtered,
    totalSubscriptionCount: aggregated.accounts.length || aggregated.groups.length,
    subscriptionCount: filtered.accounts.length || filtered.groups.length,
    partitionedAccounts,
    orphanProviderGroups,
    groupEntries,
    attentionGroups,
    healthyGroups,
    showAccountHostChips: onlineHosts.length > 1 || isHostScopeAll,
    accountBusyKey,
    accountFeedback,
    autoSwitchPolicy,
    quickActionBusyKey,
    countdownNowMs,
    pendingRemove,
    setPendingRemove,
    requestedLogin,
    setRequestedLogin,
    handleRefreshAll,
    handleCaptureAccounts,
    handleSwitchAccount,
    handleRecoverAccount,
    handleConfirmRemoveAccount,
    handleReloginAccount,
    handleRenameAccount,
    handleTogglePauseAutoSwitch,
    handleQuickSwitchBest,
    handleRecoverProviderStuck,
  };
}
