import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Gauge,
  LogIn, RefreshCw, RotateCcw, Server, UserPlus, X,
} from "lucide-react";
import {
  QUOTA_ALERT_THRESHOLD_OPTIONS, filterMultiHostQuotasByHost, partitionQuotaAccounts,
  type AggregatedMultiHostQuotas, type AggregatedSubscriptionAccount, type HostQuotaGroupBar,
  type HostUsageWindow, type ManagedAccountProvider, type MultiHostQuotaInput, type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton, PocketSelect, PocketSwitch, useToast, type SelectOption } from "../../components/PocketUI";
import { QuotasAccountLedgerRow, QuotasProviderQuickSwitchBar, QuotasToolbarLoginTray } from "../../components/QuotasPoolSections";
import { QuotasAccountSwitcherTray, type PendingRemoveAccountItem } from "../../components/QuotasAccountSwitcherTray";
import type { QuotaCardMenuItem } from "../../components/quotas/QuotaCardMenu";
import { QuotaOrphanProviderCard } from "../../components/quotas/QuotaOrphanProviderCard";
import { QuotaProviderCard } from "../../components/quotas/QuotaProviderCard";
import { QuotasPaneHeader } from "../../components/quotas/QuotasPaneHeader";
import {
  ALL_HOSTS_FILTER, ATTENTION_FILTER, MAX_PCT, MIN_VISIBLE_FILL_PCT, clampPct, formatAccountPoolSummary,
  formatWindowLabel, groupNeedsAttention, resolveBarHostNames, resolveBarTone, resolveGroupHostNames, type QuotaBarView,
} from "../../components/quotas/quotaPaneHelpers";
import {
  captureHostAccounts, clearAccountRegistryFeedback, fetchMultiHostAccounts, probeHostAccountQuotas,
  removeHostAccount, resolveManagedProviderForGroup, switchHostAccount, useMultiHostAccounts,
} from "../../lib/accountRegistryStore";
import {
  findQuotaStuckAgentsForProvider, formatSwitchAndRecoverFeedback, getPausedAccountIds, recoverStuckAgents,
  renameHostAccount, switchAndRecoverAccount, toggleAccountAutoSwitchPaused, useHostAutoSwitchPolicy,
} from "../../lib/accountRecoveryClient";
import {
  HOST_QUOTAS_POLL_MS, acknowledgeQuotaAlerts, fetchMultiHostQuotas, getHostQuotasSnapshot,
  quotaAlertPrefsStore, setQuotaAlertWarnPct, setQuotaAlertsEnabled, useMultiHostQuotas,
  type HostQuotaTarget, type QuotaAlertWarnPct,
} from "../../lib/hostQuotasStore";
import { HOST_USAGE_POLL_MS, fetchMultiHostUsage, useMultiHostUsage } from "../../lib/hostUsageStore";
import { resolveProviderCardHeaderBadges, resolveProviderPoolHealth } from "../../lib/quotaPoolHelpers";
import {
  collectOrphanRegisteredProviderGroups, filterProviderAccountsForGroup, formatDisambiguatedHostName,
  resolveBlockingLongerWindowCap, resolveGroupCaptureTargets, resolveGroupDisplayHostChips,
  resolveLiveBarResetCountdown, resolveOrphanGroupStatusBadge, resolveStrictAccountHost,
} from "../../lib/quotaPresentationHelpers";
import { QuotasAutoRecoveryControls } from "../../components/QuotaQuickSwitchSection";
import { SpendOverviewPanel } from "../../components/SpendOverviewPanel";
import { resolveQuotaAlertsDisclosure } from "./settingsGroups";
import { allAgents, liveStore, relTime, settingsStore } from "../../lib/store";
import { fmtPctClean } from "../../lib/turnTelemetry";
import { openSettingsFrame } from "../../shell/shellStore";
import { PaneTitle, SetHeading, SetRow } from "./rows";
import "../../styles/settings-frame.css";
import "../../styles/quotas-pricing.css";

const MANUAL_REFRESH_FOLLOWUP_MS = 3_500;
const COLD_QUOTA_RETRY_DELAY_MS = 4_000;
const LOCAL_COUNTDOWN_TICK_MS = 30_000;
const THRESHOLD_SELECT_OPTIONS: SelectOption[] = QUOTA_ALERT_THRESHOLD_OPTIONS.map((pct) => ({
  value: String(pct),
  label: `剩 ${pct}%`,
}));

export interface QuotasPaneProps {
  onOpenMachines?: () => void;
}

function buildBarView(bar: HostQuotaGroupBar, idx: number, keyPrefix: string, siblingBars: readonly HostQuotaGroupBar[], hostNames: readonly string[], nowMs: number): QuotaBarView {
  const blockingCap = resolveBlockingLongerWindowCap(bar, siblingBars, nowMs);
  const barTone = blockingCap ? "bad" : resolveBarTone(bar);
  const remainPct = clampPct(bar.remainPct);
  const barHosts = resolveBarHostNames(bar, hostNames);
  const usedBase = blockingCap ? blockingCap.notice : `已用 ${fmtPctClean(bar.usedPct)}`;
  const statusMeta = blockingCap ? blockingCap.notice : bar.pace ? (bar.pace.projectedExhaustText ? `${bar.pace.label} · ${bar.pace.projectedExhaustText}` : bar.pace.label) : null;
  const tooltip = blockingCap
    ? `原始剩余 ${bar.remainText} · ${blockingCap.notice}`
    : bar.pace
      ? `剩余 ${bar.remainText} · 已用 ${fmtPctClean(bar.usedPct)} · 时间进度 ${fmtPctClean(bar.pace.elapsedPct)} · ${bar.pace.label}`
      : `剩余 ${bar.remainText} · 已用 ${fmtPctClean(bar.usedPct)}`;
  return {
    key: `${keyPrefix}-${bar.label}-${idx}`, label: formatWindowLabel(bar.label), remainPct, usedPct: bar.usedPct, remainText: bar.remainText,
    usedText: `${usedBase}${bar.note ? ` · ${bar.note}` : ""}${barHosts.length > 0 ? ` · ${barHosts.join("、")}` : ""}`,
    resetLabel: resolveLiveBarResetCountdown(bar, nowMs), barTone,
    fillWidth: remainPct > 0 ? Math.max(MIN_VISIBLE_FILL_PCT, Math.min(MAX_PCT, remainPct)) : 0,
    paceStatus: blockingCap ? "exhausted" : (bar.pace?.status ?? null),
    paceElapsedPct: bar.pace && !blockingCap ? bar.pace.elapsedPct : null,
    paceLabel: blockingCap ? blockingCap.badgeLabel : statusMeta, statusMeta, tooltip,
  };
}

/** Calm, de-nested Subscriptions & Quotas pane (all leaf cards are cycle-free). */
export function QuotasPane({ onOpenMachines }: QuotasPaneProps = {}) {
  const toast = useToast();
  const link = liveStore.use((s) => s.link);
  const agentsMap = liveStore.use((s) => s.agents);
  const server = settingsStore.use((s) => s.server);
  const alertsEnabled = quotaAlertPrefsStore.use((s) => s.alertsEnabled);
  const warnRemainingPct = quotaAlertPrefsStore.use((s) => s.warnRemainingPct);
  const onlineHostsSig = liveStore.use((s) =>
    Object.values(s.devices).filter((d) => d.kind === "host" && d.online).sort((a, b) => a.id.localeCompare(b.id)).map((d) => `${d.id}\u0001${d.name || d.id}`).join("\u0002"),
  );
  const onlineHosts = useMemo<HostQuotaTarget[]>(() => {
    if (!onlineHostsSig) return [];
    return onlineHostsSig.split("\u0002").map((chunk) => {
      const sep = chunk.indexOf("\u0001");
      const id = sep >= 0 ? chunk.slice(0, sep) : chunk;
      return { id, name: sep >= 0 ? chunk.slice(sep + 1) : id };
    });
  }, [onlineHostsSig]);

  const { aggregated, loading, anyLoaded, updatedAt } = useMultiHostQuotas(onlineHosts, { warnRemainingPct });
  useEffect(() => { if (aggregated.alerts.length > 0) acknowledgeQuotaAlerts(aggregated.alerts); }, [aggregated.alerts]);

  const [selectedHost, setSelectedHost] = useState<string>(ALL_HOSTS_FILTER);
  const [usageWindow, setUsageWindow] = useState<HostUsageWindow>("7d");
  const [refreshing, setRefreshing] = useState(false);
  const [expandedSecondaryGroups, setExpandedSecondaryGroups] = useState<Record<string, boolean>>({});
  const [poolToggledGroups, setPoolToggledGroups] = useState<Record<string, boolean>>({});
  const [foldedAccountsOpen, setFoldedAccountsOpen] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<PendingRemoveAccountItem | null>(null);
  const [requestedLogin, setRequestedLogin] = useState<{ host: HostQuotaTarget; provider: ManagedAccountProvider; label?: string; autoStart?: boolean } | null>(null);
  const [toolbarLoginOpen, setToolbarLoginOpen] = useState(false);
  const [toolbarLoginProvider, setToolbarLoginProvider] = useState<ManagedAccountProvider | null>(null);
  const [quickActionBusyKey, setQuickActionBusyKey] = useState<string | null>(null);
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());
  const followupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flatAgents = useMemo(() => allAgents(agentsMap), [agentsMap]);

  const effectiveSelectedHost = useMemo(() => {
    if (selectedHost === ALL_HOSTS_FILTER || selectedHost === ATTENTION_FILTER) return selectedHost;
    return onlineHosts.some((h) => h.id === selectedHost) ? selectedHost : ALL_HOSTS_FILTER;
  }, [onlineHosts, selectedHost]);
  const isHostScopeAll = effectiveSelectedHost === ALL_HOSTS_FILTER || effectiveSelectedHost === ATTENTION_FILTER;
  const usageHosts = useMemo<HostQuotaTarget[]>(
    () => (isHostScopeAll ? onlineHosts : onlineHosts.filter((h) => h.id === effectiveSelectedHost)),
    [effectiveSelectedHost, isHostScopeAll, onlineHosts],
  );
  const aggregatedUsage = useMultiHostUsage(usageHosts, usageWindow);
  const { accounts: registeredAccounts, busyKey: accountBusyKey, lastFeedback: accountFeedback } = useMultiHostAccounts(usageHosts);
  const autoSwitchPolicy = useHostAutoSwitchPolicy(usageHosts[0]?.id).policy;
  const hostById = useMemo(() => new Map(onlineHosts.map((h) => [h.id, h] as const)), [onlineHosts]);

  useEffect(() => {
    const timer = setInterval(() => { if (typeof document === "undefined" || !document.hidden) setCountdownNowMs(Date.now()); }, LOCAL_COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (onlineHosts.length > 0 && (typeof document === "undefined" || !document.hidden)) void fetchMultiHostAccounts(onlineHosts);
  }, [onlineHosts]);
  useEffect(() => {
    if (onlineHosts.length === 0) return;
    let cancelled = false;
    const poll = () => { if (!cancelled && (typeof document === "undefined" || !document.hidden)) void fetchMultiHostUsage(onlineHosts, usageWindow); };
    poll();
    const timer = setInterval(poll, HOST_USAGE_POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [onlineHosts, usageWindow]);
  useEffect(() => { if (selectedHost !== effectiveSelectedHost) setSelectedHost(effectiveSelectedHost); }, [effectiveSelectedHost, selectedHost]);
  useEffect(() => {
    if (onlineHosts.length === 0) return;
    let cancelled = false;
    let coldTimer: ReturnType<typeof setTimeout> | null = null;
    const poll = () => { if (!cancelled && (typeof document === "undefined" || !document.hidden)) void fetchMultiHostQuotas(onlineHosts); };
    poll();
    const coldOf = () => onlineHosts.filter((h) => { const s = getHostQuotasSnapshot(h.id); return s.updatedAt === 0 && s.quotas.length === 0 && s.accounts.length === 0; });
    if (coldOf().length > 0) {
      coldTimer = setTimeout(() => { coldTimer = null; if (!cancelled && (typeof document === "undefined" || !document.hidden)) { const c = coldOf(); if (c.length > 0) void fetchMultiHostQuotas(c); } }, COLD_QUOTA_RETRY_DELAY_MS);
    }
    const interval = setInterval(poll, HOST_QUOTAS_POLL_MS);
    return () => { cancelled = true; clearInterval(interval); if (coldTimer !== null) clearTimeout(coldTimer); };
  }, [onlineHosts]);
  useEffect(() => () => { if (followupTimerRef.current !== null) clearTimeout(followupTimerRef.current); }, []);

  const handleRefreshAll = useCallback(() => {
    if (onlineHosts.length === 0) return;
    setRefreshing(true);
    if (followupTimerRef.current !== null) clearTimeout(followupTimerRef.current);
    void Promise.all([
      fetchMultiHostQuotas(onlineHosts, { forceRefresh: true }),
      fetchMultiHostUsage(onlineHosts, usageWindow, { forceRefresh: true }),
      fetchMultiHostAccounts(onlineHosts, { forceRefresh: true }),
    ]).finally(() => setRefreshing(false));
    followupTimerRef.current = setTimeout(() => {
      followupTimerRef.current = null;
      if (typeof document === "undefined" || !document.hidden) void fetchMultiHostQuotas(onlineHosts);
    }, MANUAL_REFRESH_FOLLOWUP_MS);
  }, [onlineHosts, usageWindow]);

  const handleCaptureAccounts = useCallback((targets: readonly HostQuotaTarget[], provider?: ManagedAccountProvider) => {
    if (targets.length > 0) void Promise.all(targets.map((h) => captureHostAccounts(h, provider ? { provider } : {})));
  }, []);
  const handleSwitchAccount = useCallback((acct: RegisteredAccountView) => {
    const h = resolveStrictAccountHost(acct, hostById, usageHosts); if (h) void switchHostAccount(h, acct.provider, acct.id);
  }, [hostById, usageHosts]);
  const handleRecoverAccount = useCallback((acct: RegisteredAccountView) => {
    const h = resolveStrictAccountHost(acct, hostById, usageHosts); if (h) void probeHostAccountQuotas(h, acct.provider, acct.label, { accountId: acct.id, isActive: acct.isActive });
  }, [hostById, usageHosts]);
  const handleConfirmRemoveAccount = useCallback(() => {
    if (!pendingRemove) return;
    const { host, account } = pendingRemove; setPendingRemove(null);
    void removeHostAccount(host, account.provider, account.id, account.isActive);
  }, [pendingRemove]);
  const handleReloginAccount = useCallback((acct: RegisteredAccountView) => {
    const h = resolveStrictAccountHost(acct, hostById, usageHosts); if (h) setRequestedLogin({ host: h, provider: acct.provider, label: acct.label, autoStart: true });
  }, [hostById, usageHosts]);
  const handleRenameAccount = useCallback((acct: RegisteredAccountView, nextLabel: string) => {
    const h = resolveStrictAccountHost(acct, hostById, usageHosts); if (h) void renameHostAccount(h, acct.provider, acct.id, nextLabel);
  }, [hostById, usageHosts]);
  const handleTogglePauseAutoSwitch = useCallback((acct: RegisteredAccountView, paused: boolean) => {
    const h = resolveStrictAccountHost(acct, hostById, usageHosts); if (h) void toggleAccountAutoSwitchPaused(h.id, acct.provider, acct.id, paused);
  }, [hostById, usageHosts]);
  const handleQuickSwitchBest = useCallback(async (acct: RegisteredAccountView, hasStuck: boolean) => {
    const host = resolveStrictAccountHost(acct, hostById, usageHosts); if (!host) return;
    const key = `quick-switch:${host.id}:${acct.provider}:${acct.id}`; setQuickActionBusyKey(key);
    try {
      if (hasStuck) {
        const res = await switchAndRecoverAccount(host, { provider: acct.provider, accountId: acct.id, recoverStuck: true, autoContinue: true, scope: "quota_stuck_only", trigger: "manual" });
        const fb = formatSwitchAndRecoverFeedback(res); toast(fb.text, fb.tone === "error");
      } else { await switchHostAccount(host, acct.provider, acct.id); }
    } catch (err) { toast(err instanceof Error ? err.message : "快速切换账号失败", true); }
    finally { setQuickActionBusyKey((cur) => (cur === key ? null : cur)); }
  }, [hostById, toast, usageHosts]);
  const handleRecoverProviderStuck = useCallback(async (host: HostQuotaTarget, provider: ManagedAccountProvider) => {
    const key = `recover:${host.id}:${provider}`; setQuickActionBusyKey(key);
    try {
      const res = await recoverStuckAgents(host, { provider, scope: "quota_stuck_only", autoContinue: true });
      if (!res.ok) toast(res.error || "重拉受阻会话失败", true); else toast(res.summaryText || `已重拉 ${res.resumed.length} 个受阻会话`);
    } catch (err) { toast(err instanceof Error ? err.message : "重拉受阻会话失败", true); }
    finally { setQuickActionBusyKey((cur) => (cur === key ? null : cur)); }
  }, [toast]);
  const handleOpenMachines = useCallback(() => { if (onOpenMachines) onOpenMachines(); else openSettingsFrame("machines"); }, [onOpenMachines]);

  const hostStatsById = useMemo(() => new Map(aggregated.hosts.map((h) => [h.hostId, { quotaCount: h.quotaCount, accountCount: h.accountCount }] as const)), [aggregated.hosts]);
  const filtered = useMemo<AggregatedMultiHostQuotas>(() => {
    if (isHostScopeAll) return aggregated;
    const inputs: MultiHostQuotaInput[] = onlineHosts.map((h) => {
      const s = getHostQuotasSnapshot(h.id);
      return { hostId: h.id, hostName: h.name, quotas: s.quotas, accounts: s.accounts, updatedAt: s.updatedAt, sources: s.sources };
    });
    return filterMultiHostQuotasByHost(inputs, effectiveSelectedHost, { warnRemainingPct });
  }, [aggregated, effectiveSelectedHost, isHostScopeAll, onlineHosts, warnRemainingPct]);

  const partitionedAccounts = useMemo(() => partitionQuotaAccounts(filtered.accounts), [filtered.accounts]);
  const accountsByProvider = useMemo(() => {
    const map = new Map<ManagedAccountProvider, RegisteredAccountView[]>();
    for (const acct of registeredAccounts) { const list = map.get(acct.provider); if (list) list.push(acct); else map.set(acct.provider, [acct]); }
    return map;
  }, [registeredAccounts]);
  const orphanProviderGroups = useMemo(
    () => collectOrphanRegisteredProviderGroups(registeredAccounts, filtered.groups, isHostScopeAll ? ALL_HOSTS_FILTER : effectiveSelectedHost, onlineHosts),
    [effectiveSelectedHost, filtered.groups, isHostScopeAll, onlineHosts, registeredAccounts],
  );
  const groupEntries = useMemo(() => {
    const hostScope = isHostScopeAll ? undefined : effectiveSelectedHost;
    return filtered.groups.map((g) => {
      const managedProvider = resolveManagedProviderForGroup(g.providerKey, g.source);
      const providerAccounts = managedProvider ? filterProviderAccountsForGroup(accountsByProvider.get(managedProvider) ?? [], g, isHostScopeAll ? ALL_HOSTS_FILTER : effectiveSelectedHost, onlineHosts) : [];
      const stuckAgents = managedProvider ? findQuotaStuckAgentsForProvider(flatAgents, managedProvider, hostScope) : [];
      return { g, managedProvider, providerAccounts, stuckAgents, attention: groupNeedsAttention(g, stuckAgents.length, warnRemainingPct) };
    });
  }, [accountsByProvider, effectiveSelectedHost, filtered.groups, flatAgents, isHostScopeAll, onlineHosts, warnRemainingPct]);

  const attentionGroups = useMemo(() => groupEntries.filter((e) => e.attention), [groupEntries]);
  const healthyGroups = useMemo(() => groupEntries.filter((e) => !e.attention), [groupEntries]);
  const onlyAttentionScope = effectiveSelectedHost === ATTENTION_FILTER;
  const visibleHealthy = onlyAttentionScope ? [] : healthyGroups;
  const visibleOrphans = onlyAttentionScope ? [] : orphanProviderGroups;
  const showAccountHostChips = onlineHosts.length > 1 || isHostScopeAll;
  const isBusy = refreshing || loading;
  const syncSummaryText = !server ? "未连接中转" : link !== "online" && onlineHosts.length === 0 ? "连接未就绪" : onlineHosts.length === 0 ? "无在线设备" : isBusy && updatedAt === 0 ? "同步中…" : updatedAt > 0 ? `同步于 ${relTime(updatedAt)}` : `${onlineHosts.length} 台在线`;

  const hostPills = useMemo(() => onlineHosts.map((h) => {
    const stat = hostStatsById.get(h.id);
    const label = formatDisambiguatedHostName(h.id, h.name, onlineHosts);
    return { id: h.id, label, count: stat ? stat.accountCount || stat.quotaCount : 0, title: `${label} · ${stat?.accountCount ?? 0} 订阅 · ${stat?.quotaCount ?? 0} 窗口` };
  }), [hostStatsById, onlineHosts]);

  const renderProviderEntry = ({ g, managedProvider, providerAccounts, stuckAgents, attention }: (typeof groupEntries)[number]) => {
    const hostNames = resolveGroupHostNames(g);
    const hostChips = resolveGroupDisplayHostChips(g, hostById, onlineHosts);
    const overallRemainLabel = g.minRemainPct <= 0 ? "已用完" : `剩 ${fmtPctClean(g.minRemainPct)}`;
    const primaryBadge = resolveProviderCardHeaderBadges({ alertSeverity: g.alertSeverity, minRemainPct: g.minRemainPct, tone: g.tone, overallRemainLabel })[0] ?? null;
    const captureTargets = managedProvider ? resolveGroupCaptureTargets(g, hostById, usageHosts, onlineHosts) : [];
    const poolHealth = managedProvider ? resolveProviderPoolHealth(providerAccounts, { provider: managedProvider, hostId: isHostScopeAll ? undefined : effectiveSelectedHost, nowMs: countdownNowMs, pausedAccountIds: getPausedAccountIds(autoSwitchPolicy, managedProvider) }) : null;
    const primaryCardHost = (poolHealth?.bestStandby && resolveStrictAccountHost(poolHealth.bestStandby, hostById, usageHosts)) || captureTargets[0]?.host || usageHosts[0] || null;
    const showQuickSwitchBar = Boolean(managedProvider && ((poolHealth?.bestStandby && (Boolean(g.alertSeverity) || g.minRemainPct <= warnRemainingPct || (poolHealth.bestStandbyRemainPct !== null && poolHealth.bestStandbyRemainPct > g.minRemainPct + 10))) || stuckAgents.length > 0));
    const poolExpanded = poolToggledGroups[g.id] ?? attention;
    const menuItems: QuotaCardMenuItem[] = [];
    if (managedProvider) {
      for (const t of captureTargets) menuItems.push({ key: `cap-${t.host.id}`, label: captureTargets.length > 1 ? `登记到 ${t.label}` : "登记当前账号", icon: <UserPlus size={12} aria-hidden="true" />, disabled: accountBusyKey !== null, testId: "quotas-provider-capture-btn", hostId: t.host.id, onSelect: () => handleCaptureAccounts([t.host], managedProvider) });
      if (stuckAgents.length > 0 && primaryCardHost) menuItems.push({ key: "recover-stuck", label: `重拉受阻会话 (${stuckAgents.length})`, icon: <RotateCcw size={12} aria-hidden="true" />, disabled: accountBusyKey !== null, onSelect: () => void handleRecoverProviderStuck(primaryCardHost, managedProvider) });
    }
    const primaryBars = g.bars.map((b, i) => buildBarView(b, i, `${g.id}-primary`, g.bars, hostNames, countdownNowMs));
    const secondaryBars = (g.secondaryBars ?? []).map((b, i) => buildBarView(b, i, `${g.id}-secondary`, g.bars, hostNames, countdownNowMs));
    return (
      <QuotaProviderCard
        key={g.id} id={g.id} brandProvider={g.brandProvider} title={g.title} source={g.source} account={g.account} alertSeverity={g.alertSeverity}
        hostSummaryLabel={hostChips.length > 1 ? `${hostChips.length} 台设备` : hostChips[0]?.label ?? ""}
        hostSummaryTitle={`来源设备：${hostChips.map((c) => c.label).join("、")}`}
        primaryBadge={primaryBadge} menuItems={menuItems} primaryBars={primaryBars} secondaryBars={secondaryBars}
        hasPool={Boolean(managedProvider && providerAccounts.length > 0)}
        poolSummary={formatAccountPoolSummary({ accountCount: providerAccounts.length, hostCount: hostChips.length, poolHealth })}
        poolExpanded={poolExpanded} secondaryExpanded={Boolean(expandedSecondaryGroups[g.id])} needsAttention={attention}
        onToggleSecondary={() => setExpandedSecondaryGroups((p) => ({ ...p, [g.id]: !p[g.id] }))}
        onTogglePool={() => setPoolToggledGroups((p) => ({ ...p, [g.id]: !poolExpanded }))}
        renderSecondaryToggle={({ count, expanded, onToggle }) => (
          <button type="button" className={`sf-quota-disclosure-btn${expanded ? " is-open" : ""}`} data-testid="quotas-secondary-toggle" aria-expanded={expanded} onClick={onToggle}>
            <span>次要模型额度（{count} 项）</span>
            {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </button>
        )}
        quickSwitchBar={showQuickSwitchBar ? (
          <QuotasProviderQuickSwitchBar
            alertSeverity={g.alertSeverity} bestStandby={poolHealth?.bestStandby ?? null} bestStandbyRemainPct={poolHealth?.bestStandbyRemainPct ?? null}
            stuckCount={stuckAgents.length} disabled={accountBusyKey !== null || quickActionBusyKey !== null} canRecover={Boolean(managedProvider && primaryCardHost)}
            onSwitchBest={() => { if (poolHealth?.bestStandby) void handleQuickSwitchBest(poolHealth.bestStandby, stuckAgents.length > 0); }}
            onRecoverStuck={() => { if (managedProvider && primaryCardHost) void handleRecoverProviderStuck(primaryCardHost, managedProvider); }}
          />
        ) : null}
        switcherTray={managedProvider && providerAccounts.length > 0 ? (
          <QuotasAccountSwitcherTray
            managedProvider={managedProvider} providerAccounts={providerAccounts} hostById={hostById} usageHosts={usageHosts}
            showHostBadge={showAccountHostChips} countdownNowMs={countdownNowMs} accountBusyKey={accountBusyKey} pendingRemove={pendingRemove}
            onSwitchAccount={handleSwitchAccount} onRecoverAccount={handleRecoverAccount}
            pausedAccountIds={getPausedAccountIds(autoSwitchPolicy, managedProvider)}
            recommendedAccountId={g.alertSeverity ? (poolHealth?.bestStandby?.id ?? null) : null}
            onReloginAccount={handleReloginAccount} onRenameAccount={handleRenameAccount} onTogglePauseAutoSwitch={handleTogglePauseAutoSwitch}
            onRequestRemove={setPendingRemove} onConfirmRemove={handleConfirmRemoveAccount} onCancelRemove={() => setPendingRemove(null)}
            renderRemoveConfirm={(acct) => (
              <div className="sf-quota-inline-remove" data-testid="quotas-inline-remove-confirm" role="status">
                <div className="sf-quota-inline-remove-copy">
                  <span className="sf-quota-inline-remove-title truncate">确认移除本机登记「{acct.label}」？</span>
                  <span className="sf-quota-inline-remove-sub truncate">{acct.isActive ? "仅删除快速切换快照，不注销当前 CLI 登录" : "后续可随时重新登录后再次登记"}</span>
                </div>
                <div className="sf-quota-inline-remove-actions">
                  <PocketButton size="sm" variant="danger" data-testid="quotas-confirm-remove-btn" disabled={accountBusyKey !== null} onClick={handleConfirmRemoveAccount}>确认移除</PocketButton>
                  <PocketButton size="sm" variant="ghost" data-testid="quotas-cancel-remove-btn" onClick={() => setPendingRemove(null)}>取消</PocketButton>
                </div>
              </div>
            )}
            renderSwitchButton={({ isSwitching, disabled, onClick }) => (
              <PocketButton size="sm" variant="soft" data-testid="quotas-switch-account-btn" disabled={disabled} onClick={onClick}>
                <RefreshCw size={12} className={isSwitching ? "spin" : ""} /><span>{isSwitching ? "切换中…" : "切换"}</span>
              </PocketButton>
            )}
          />
        ) : null}
      />
    );
  };

  return (
    <div className="pane sf-quotas-pane" data-testid="quotas-pane">
      <PaneTitle title="订阅与额度" />
      <QuotasPaneHeader
        hostPills={hostPills} effectiveSelectedHost={effectiveSelectedHost} onSelectHost={setSelectedHost}
        totalSubscriptionCount={aggregated.accounts.length || aggregated.groups.length}
        subscriptionCount={filtered.accounts.length || filtered.groups.length}
        attentionCount={attentionGroups.length} onlineHostCount={onlineHosts.length} barCount={filtered.bars.length}
        alertCount={filtered.alerts.length} hasCriticalAlert={filtered.alerts.some((a) => a.severity === "exhausted" || a.severity === "critical")}
        syncSummaryText={syncSummaryText} isBusy={isBusy}
        actionsSlot={
          <>
            <PocketIconButton size="sm" tooltip={refreshing ? "刷新中…" : "刷新全部额度"} aria-label="刷新" data-testid="quotas-refresh-all-btn" disabled={onlineHosts.length === 0 || isBusy} onClick={handleRefreshAll}>
              <RefreshCw size={13} className={isBusy ? "spin" : ""} />
            </PocketIconButton>
            {onlineHosts.length === 0 ? (
              <PocketButton size="sm" variant="soft" onClick={handleOpenMachines}><Server size={13} /><span>设备连接</span></PocketButton>
            ) : (
              <>
                <PocketButton size="sm" variant="ghost" data-testid="quotas-capture-all-btn" disabled={usageHosts.length === 0 || accountBusyKey !== null} onClick={() => handleCaptureAccounts(usageHosts)}><UserPlus size={12.5} /><span>登记当前账号</span></PocketButton>
                <PocketButton size="sm" variant="primary" data-testid="quotas-toolbar-login-btn" disabled={usageHosts.length === 0} onClick={() => { setToolbarLoginOpen((v) => !v); setToolbarLoginProvider(null); }}><LogIn size={12.5} /><span>新增账号</span></PocketButton>
              </>
            )}
          </>
        }
        loginTraySlot={toolbarLoginOpen && usageHosts[0] ? (
          <QuotasToolbarLoginTray host={usageHosts[0]} selectedProvider={toolbarLoginProvider} onSelectProvider={setToolbarLoginProvider} onClose={() => { setToolbarLoginOpen(false); setToolbarLoginProvider(null); }} />
        ) : null}
        feedbackSlot={accountFeedback ? (
          <div className={`sf-quotas-feedback is-${accountFeedback.tone}`} data-testid="quotas-account-feedback" role="status">
            {accountFeedback.tone === "ok" ? <CheckCircle2 size={14} aria-hidden="true" /> : <AlertTriangle size={14} aria-hidden="true" />}
            <span className="sf-quotas-feedback-text">{accountFeedback.text}</span>
            <PocketIconButton size="sm" aria-label="关闭提示" onClick={clearAccountRegistryFeedback}><X size={13} /></PocketIconButton>
          </div>
        ) : null}
      />

      {groupEntries.length > 0 || orphanProviderGroups.length > 0 ? (
        <div className="sf-quotas-sections" data-testid="quotas-live-groups">
          {attentionGroups.length > 0 ? (
            <div className="sf-quotas-section-group" data-testid="quotas-section-attention">
              <div className="sf-quotas-section-head"><span className="sf-quotas-section-dot is-attention" aria-hidden="true" /><span>需要关注</span><span className="sf-quotas-section-count mono num">{attentionGroups.length}</span></div>
              <div className="sf-quotas-bento-grid">{attentionGroups.map(renderProviderEntry)}</div>
            </div>
          ) : null}
          {visibleHealthy.length > 0 || visibleOrphans.length > 0 ? (
            <div className="sf-quotas-section-group" data-testid="quotas-section-healthy">
              <div className="sf-quotas-section-head"><span className="sf-quotas-section-dot is-healthy" aria-hidden="true" /><span>运行正常</span><span className="sf-quotas-section-count mono num">{visibleHealthy.length + visibleOrphans.length}</span></div>
              <div className="sf-quotas-bento-grid">
                {visibleHealthy.map(renderProviderEntry)}
                {visibleOrphans.map((og) => {
                  const targetHost = hostById.get(og.hostId);
                  return (
                    <QuotaOrphanProviderCard
                      key={`orphan:${og.key}`} provider={og.provider} brandProvider={og.brandProvider} title={og.title} hostId={og.hostId} hostName={og.hostName}
                      badge={resolveOrphanGroupStatusBadge(og.accounts)}
                      poolSummary={formatAccountPoolSummary({ accountCount: og.accounts.length, hostCount: 1, poolHealth: null })}
                      poolExpanded={Boolean(poolToggledGroups[`orphan:${og.key}`])}
                      canCapture={Boolean(targetHost)} captureDisabled={accountBusyKey !== null}
                      onTogglePool={() => setPoolToggledGroups((p) => ({ ...p, [`orphan:${og.key}`]: !p[`orphan:${og.key}`] }))}
                      onCapture={() => { if (targetHost) handleCaptureAccounts([targetHost], og.provider); }}
                      switcherTray={
                        <QuotasAccountSwitcherTray
                          managedProvider={og.provider} providerAccounts={og.accounts} hostById={hostById} usageHosts={usageHosts}
                          showHostBadge={showAccountHostChips} countdownNowMs={countdownNowMs} accountBusyKey={accountBusyKey} pendingRemove={pendingRemove}
                          onSwitchAccount={handleSwitchAccount} onRecoverAccount={handleRecoverAccount}
                          pausedAccountIds={getPausedAccountIds(autoSwitchPolicy, og.provider)}
                          onReloginAccount={handleReloginAccount} onRenameAccount={handleRenameAccount} onTogglePauseAutoSwitch={handleTogglePauseAutoSwitch}
                          onRequestRemove={setPendingRemove} onConfirmRemove={handleConfirmRemoveAccount} onCancelRemove={() => setPendingRemove(null)}
                        />
                      }
                    />
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="sf-quotas-empty" data-testid="quotas-empty-state">
          {onlineHosts.length === 0 ? (
            <><Server size={20} className="sf-quotas-empty-ic" aria-hidden="true" /><div className="sf-quotas-empty-title">暂无在线设备</div><PocketButton size="sm" variant="soft" onClick={handleOpenMachines}><Server size={13} /><span>设备连接</span></PocketButton></>
          ) : loading && !anyLoaded ? (
            <><RefreshCw size={18} className="sf-quotas-empty-ic spin" aria-hidden="true" /><div className="sf-quotas-empty-title">同步中…</div></>
          ) : (
            <><Gauge size={20} className="sf-quotas-empty-ic" aria-hidden="true" /><div className="sf-quotas-empty-title">暂无 OAuth 实时额度</div><PocketButton size="sm" variant="soft" disabled={isBusy} onClick={handleRefreshAll}><RefreshCw size={13} className={isBusy ? "spin" : ""} /><span>刷新</span></PocketButton></>
          )}
        </div>
      )}

      <SetHeading>已登记账号</SetHeading>
      {filtered.accounts.length > 0 ? (
        <div className="sf-quotas-ledger" data-testid="quotas-accounts-ledger">
          {partitionedAccounts.primary.map((acct: AggregatedSubscriptionAccount, idx: number) => {
            const hostScope = (acct.hostIds?.length ? acct.hostIds : acct.hostId ? [acct.hostId] : []).join(",");
            return <QuotasAccountLedgerRow key={`${acct.id}|${acct.providerKey}|${acct.source}|${hostScope}|${acct.accountKey ?? ""}|${acct.workspaceKey ?? ""}|${acct.account ?? ""}|${idx}`} acct={acct} />;
          })}
          {partitionedAccounts.folded.length > 0 ? (
            <div className="sf-quotas-folded-drawer" data-testid="quotas-folded-accounts-drawer">
              <button type="button" className="sf-quotas-folded-toggle" data-testid="quotas-folded-accounts-toggle" aria-expanded={foldedAccountsOpen} onClick={() => setFoldedAccountsOpen((o) => !o)}>
                <span className="sf-quotas-folded-toggle-left">{foldedAccountsOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}<span className="truncate">{partitionedAccounts.foldedSummaryLabel}</span></span>
                <span className="sf-quotas-folded-toggle-action">{foldedAccountsOpen ? "收起" : "展开查看"}</span>
              </button>
              {foldedAccountsOpen ? (
                <div className="sf-quotas-folded-list" data-testid="quotas-folded-accounts-list">
                  {partitionedAccounts.folded.map((acct: AggregatedSubscriptionAccount, idx: number) => {
                    const hostScope = (acct.hostIds?.length ? acct.hostIds : acct.hostId ? [acct.hostId] : []).join(",");
                    return <QuotasAccountLedgerRow key={`folded|${acct.id}|${acct.providerKey}|${acct.source}|${hostScope}|${acct.accountKey ?? ""}|${acct.workspaceKey ?? ""}|${acct.account ?? ""}|${idx}`} acct={acct} folded />;
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="sf-quotas-ledger-empty" data-testid="quotas-accounts-empty">{onlineHosts.length === 0 ? "暂无在线设备" : "暂未检测到已登录账号"}</div>
      )}

      <SetHeading>API 花费与分布</SetHeading>
      <SpendOverviewPanel usage={aggregatedUsage} window={usageWindow} onWindowChange={setUsageWindow} />

      <SetHeading>自动容灾与预警</SetHeading>
      <QuotasAutoRecoveryControls hosts={usageHosts} requestedLogin={requestedLogin} onClearRequestedLogin={() => setRequestedLogin(null)} />
      <SetRow title="低额度提醒" about="剩余低于阈值时提示">
        <PocketSwitch checked={alertsEnabled} onCheckedChange={setQuotaAlertsEnabled} label="启用低额度提醒" />
      </SetRow>
      {resolveQuotaAlertsDisclosure({ alertsEnabled }).showThresholdRow ? (
        <SetRow title="阈值" about="剩余比例">
          <PocketSelect size="sm" ariaLabel="低额度预警阈值" value={String(warnRemainingPct)} options={THRESHOLD_SELECT_OPTIONS} onValueChange={(v) => setQuotaAlertWarnPct(Number(v) as QuotaAlertWarnPct)} />
        </SetRow>
      ) : null}
    </div>
  );
}
