import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight,
  Eye, EyeOff, LogIn, RefreshCw, RotateCcw, Server, UserPlus, X,
} from "lucide-react";
import {
  QUOTA_ALERT_THRESHOLD_OPTIONS, filterMultiHostQuotasByHost, partitionQuotaAccounts,
  type AggregatedMultiHostQuotas, type AggregatedSubscriptionAccount, type HostQuotaGroupBar,
  type HostUsageWindow, type ManagedAccountProvider, type MultiHostQuotaInput, type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton, PocketSelect, PocketSwitch, useToast, type SelectOption } from "../../components/PocketUI";
import { QuotasAccountLedgerRow, QuotasProviderQuickSwitchBar } from "../../components/QuotasPoolSections";
import { QuotasAccountSwitcherTray, type PendingRemoveAccountItem } from "../../components/QuotasAccountSwitcherTray";
import { SwitchReceiptActionBanner } from "../../components/quotas/AccountPoolSyncBar";
import { AccountRegistrationModal } from "../../components/quotas/AccountRegistrationModal";
import type { QuotaCardMenuItem } from "../../components/quotas/QuotaCardMenu";
import { QuotaOrphanProviderCard } from "../../components/quotas/QuotaOrphanProviderCard";
import { QuotaProviderCard } from "../../components/quotas/QuotaProviderCard";
import { QuotasAccountsTab } from "../../components/quotas/QuotasAccountsTab";
import { QuotasModelUpdatesTab } from "../../components/quotas/QuotasModelUpdatesTab";
import { QuotasOverviewTab } from "../../components/quotas/QuotasOverviewTab";
import { QuotasPaneHeader } from "../../components/quotas/QuotasPaneHeader";
import {
  ALL_HOSTS_FILTER, ATTENTION_FILTER, MAX_PCT, MIN_VISIBLE_FILL_PCT, clampPct, formatAccountPoolSummary,
  formatWindowLabel, groupNeedsAttention, groupQuotaCardsByProviderFamily, resolveBarHostNames,
  resolveBarTone, resolveGroupHostNames, type QuotaBarView, type QuotasMainTab,
} from "../../components/quotas/quotaPaneHelpers";
import {
  captureHostAccounts, clearAccountRegistryFeedback, fetchMultiHostAccounts, probeHostAccountQuotas,
  removeHostAccount, resolveManagedProviderForGroup, setAccountRegistryFeedback, useMultiHostAccounts,
} from "../../lib/accountRegistryStore";
import {
  countDuplicateAccountSlots, dedupAllHostsAccounts, findCrossHostStandbyCandidate,
  revealOwnerAccountEmails, syncProviderPoolAcrossHosts, syncSingleAccountAndSwitch,
  togglePrivacyMaskEnabled, usePrivacyMask, useRevealedAccountEmails,
} from "../../lib/accountPoolSyncClient";
import {
  buildSwitchActionReceipt, findQuotaStuckAgentsForProvider, formatSwitchAndRecoverFeedback,
  getPausedAccountIds, recoverStuckAgents, renameHostAccount, switchAndRecoverAccount,
  toggleAccountAutoSwitchPaused, useHostAutoSwitchPolicy, type SwitchActionReceipt,
} from "../../lib/accountRecoveryClient";
import {
  HOST_QUOTAS_POLL_MS, acknowledgeQuotaAlerts, fetchMultiHostQuotas, getHostQuotasSnapshot,
  quotaAlertPrefsStore, setQuotaAlertWarnPct, setQuotaAlertsEnabled, useMultiHostQuotas,
  type HostQuotaTarget, type QuotaAlertWarnPct,
} from "../../lib/hostQuotasStore";
import { HOST_USAGE_POLL_MS, fetchMultiHostUsage, useMultiHostUsage } from "../../lib/hostUsageStore";
import { useModelPricingCatalog } from "../../lib/modelPricingStore";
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
import { openAssistantPhoneSettings } from "../../shell/assistantSettingsNav";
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

function buildBarView(
  bar: HostQuotaGroupBar,
  idx: number,
  keyPrefix: string,
  siblingBars: readonly HostQuotaGroupBar[],
  hostNames: readonly string[],
  nowMs: number,
): QuotaBarView {
  const blockingCap = resolveBlockingLongerWindowCap(bar, siblingBars, nowMs);
  const barTone = blockingCap ? "bad" : resolveBarTone(bar);
  const remainPct = clampPct(bar.remainPct);
  const barHosts = resolveBarHostNames(bar, hostNames);
  const usedBase = blockingCap ? blockingCap.notice : `已用 ${fmtPctClean(bar.usedPct)}`;
  const statusMeta = blockingCap
    ? blockingCap.notice
    : bar.pace
      ? (bar.pace.projectedExhaustText ? `${bar.pace.label} · ${bar.pace.projectedExhaustText}` : bar.pace.label)
      : null;
  const tooltip = blockingCap
    ? `原始剩余 ${bar.remainText} · ${blockingCap.notice}`
    : bar.pace
      ? `剩余 ${bar.remainText} · 已用 ${fmtPctClean(bar.usedPct)} · 时间进度 ${fmtPctClean(bar.pace.elapsedPct)} · ${bar.pace.label}`
      : `剩余 ${bar.remainText} · 已用 ${fmtPctClean(bar.usedPct)}`;
  return {
    key: `${keyPrefix}-${bar.label}-${idx}`,
    label: formatWindowLabel(bar.label),
    remainPct,
    usedPct: bar.usedPct,
    remainText: bar.remainText,
    usedText: `${usedBase}${bar.note ? ` · ${bar.note}` : ""}${barHosts.length > 0 ? ` · ${barHosts.join("、")}` : ""}`,
    resetLabel: resolveLiveBarResetCountdown(bar, nowMs),
    barTone,
    fillWidth: remainPct > 0 ? Math.max(MIN_VISIBLE_FILL_PCT, Math.min(MAX_PCT, remainPct)) : 0,
    paceStatus: blockingCap ? "exhausted" : (bar.pace?.status ?? null),
    paceElapsedPct: bar.pace && !blockingCap ? bar.pace.elapsedPct : null,
    paceLabel: blockingCap ? blockingCap.badgeLabel : statusMeta,
    statusMeta,
    tooltip,
  };
}

/**
 * 3-Tab Subscriptions & Quotas center (`用量总览` / `账号与订阅` / `模型动态`).
 * Keeps OAuth 订阅 live quota cards ahead of API 花费与分布, with zero modal nesting.
 */
export function QuotasPane({ onOpenMachines }: QuotasPaneProps = {}) {
  const toast = useToast();
  const link = liveStore.use((s) => s.link);
  const agentsMap = liveStore.use((s) => s.agents);
  const server = settingsStore.use((s) => s.server);
  const alertsEnabled = quotaAlertPrefsStore.use((s) => s.alertsEnabled);
  const warnRemainingPct = quotaAlertPrefsStore.use((s) => s.warnRemainingPct);
  const { catalog: pricingCatalog } = useModelPricingCatalog();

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
      return { id, name: sep >= 0 ? chunk.slice(sep + 1) : id };
    });
  }, [onlineHostsSig]);

  const { aggregated, loading, anyLoaded, updatedAt } = useMultiHostQuotas(onlineHosts, { warnRemainingPct });
  useEffect(() => { if (aggregated.alerts.length > 0) acknowledgeQuotaAlerts(aggregated.alerts); }, [aggregated.alerts]);

  const [activeTab, setActiveTab] = useState<QuotasMainTab>("overview");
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
  const [toolbarLoginHostId, setToolbarLoginHostId] = useState<string>("");
  const [quickActionBusyKey, setQuickActionBusyKey] = useState<string | null>(null);
  const [deduping, setDeduping] = useState(false);
  const [syncingPool, setSyncingPool] = useState(false);
  const [syncingProvider, setSyncingProvider] = useState<ManagedAccountProvider | null>(null);
  const [restartingRemaining, setRestartingRemaining] = useState(false);
  const [switchReceipt, setSwitchReceipt] = useState<SwitchActionReceipt | null>(null);
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());
  const followupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flatAgents = useMemo(() => allAgents(agentsMap), [agentsMap]);
  const revealedEmails = useRevealedAccountEmails();
  const privacyMask = usePrivacyMask();

  const effectiveSelectedHost = useMemo(() => {
    if (selectedHost === ALL_HOSTS_FILTER || selectedHost === ATTENTION_FILTER) return selectedHost;
    return onlineHosts.some((h) => h.id === selectedHost) ? selectedHost : ALL_HOSTS_FILTER;
  }, [onlineHosts, selectedHost]);
  const isHostScopeAll = effectiveSelectedHost === ALL_HOSTS_FILTER || effectiveSelectedHost === ATTENTION_FILTER;
  const usageHosts = useMemo<HostQuotaTarget[]>(
    () => (isHostScopeAll ? onlineHosts : onlineHosts.filter((h) => h.id === effectiveSelectedHost)),
    [effectiveSelectedHost, isHostScopeAll, onlineHosts],
  );
  const effectiveLoginHostId = useMemo(() => {
    if (toolbarLoginHostId && usageHosts.some((h) => h.id === toolbarLoginHostId)) return toolbarLoginHostId;
    return usageHosts[0]?.id ?? "";
  }, [toolbarLoginHostId, usageHosts]);

  const aggregatedUsage = useMultiHostUsage(usageHosts, usageWindow);
  const { accounts: registeredAccounts, busyKey: accountBusyKey, lastFeedback: accountFeedback } = useMultiHostAccounts(usageHosts);
  const { accounts: allOnlineAccounts } = useMultiHostAccounts(onlineHosts);
  const autoSwitchPolicy = useHostAutoSwitchPolicy(usageHosts[0]?.id).policy;
  const hostById = useMemo(() => new Map(onlineHosts.map((h) => [h.id, h] as const)), [onlineHosts]);
  const duplicateSummary = useMemo(() => countDuplicateAccountSlots(registeredAccounts), [registeredAccounts]);

  useEffect(() => {
    const timer = setInterval(() => { if (typeof document === "undefined" || !document.hidden) setCountdownNowMs(Date.now()); }, LOCAL_COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (onlineHosts.length > 0 && (typeof document === "undefined" || !document.hidden)) void fetchMultiHostAccounts(onlineHosts);
  }, [onlineHosts]);
  useEffect(() => {
    if (!privacyMask && onlineHosts.length > 0 && (typeof document === "undefined" || !document.hidden)) {
      void revealOwnerAccountEmails(onlineHosts);
    }
  }, [onlineHosts, privacyMask]);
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
      ...(!privacyMask ? [revealOwnerAccountEmails(onlineHosts)] : []),
    ]).finally(() => setRefreshing(false));
    followupTimerRef.current = setTimeout(() => {
      followupTimerRef.current = null;
      if (typeof document === "undefined" || !document.hidden) void fetchMultiHostQuotas(onlineHosts);
    }, MANUAL_REFRESH_FOLLOWUP_MS);
  }, [onlineHosts, privacyMask, usageWindow]);

  const handleTogglePrivacyMask = useCallback(() => {
    const next = togglePrivacyMaskEnabled();
    if (!next && onlineHosts.length > 0) void revealOwnerAccountEmails(onlineHosts);
  }, [onlineHosts]);

  const executeUnifiedSwitch = useCallback(async (
    acct: RegisteredAccountView,
    targetHost: HostQuotaTarget,
    sourceHost?: HostQuotaTarget | null,
  ) => {
    const key = `switch:${targetHost.id}:${acct.provider}:${acct.id}`;
    setQuickActionBusyKey(key);
    try {
      const res = sourceHost && sourceHost.id !== targetHost.id
        ? await syncSingleAccountAndSwitch(sourceHost, targetHost, acct, {
            scope: "stuck_and_idle",
            recoverStuck: true,
            autoContinue: true,
            trigger: "manual",
          })
        : await switchAndRecoverAccount(targetHost, {
            provider: acct.provider,
            accountId: acct.id,
            recoverStuck: true,
            autoContinue: true,
            scope: "stuck_and_idle",
            trigger: "manual",
          });
      const fb = formatSwitchAndRecoverFeedback(res);
      setAccountRegistryFeedback(fb);
      toast(fb.text, fb.tone === "error");
      setSwitchReceipt(buildSwitchActionReceipt(targetHost, acct.provider, res));
      if (!privacyMask) void revealOwnerAccountEmails([targetHost], { provider: acct.provider });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "切换账号失败";
      setAccountRegistryFeedback({ tone: "error", text: msg });
      toast(msg, true);
    } finally {
      setQuickActionBusyKey((cur) => (cur === key ? null : cur));
    }
  }, [privacyMask, toast]);

  const handleCaptureAccounts = useCallback((targets: readonly HostQuotaTarget[], provider?: ManagedAccountProvider) => {
    if (targets.length > 0) void Promise.all(targets.map((h) => captureHostAccounts(h, provider ? { provider } : {})));
  }, []);
  const handleSwitchAccount = useCallback((acct: RegisteredAccountView) => {
    const h = resolveStrictAccountHost(acct, hostById, usageHosts); if (h) void executeUnifiedSwitch(acct, h);
  }, [executeUnifiedSwitch, hostById, usageHosts]);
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
  const handleQuickSwitchBest = useCallback(async (
    acct: RegisteredAccountView,
    targetHostOverride?: HostQuotaTarget | null,
  ) => {
    const sourceHost = resolveStrictAccountHost(acct, hostById, onlineHosts);
    const targetHost = targetHostOverride ?? sourceHost;
    if (!targetHost) return;
    await executeUnifiedSwitch(acct, targetHost, sourceHost);
  }, [executeUnifiedSwitch, hostById, onlineHosts]);
  const handleDedupAll = useCallback(async () => {
    const targets = duplicateSummary.hostIdsWithDuplicates
      .map((id) => hostById.get(id))
      .filter((h): h is HostQuotaTarget => Boolean(h));
    const hostsToDedup = targets.length > 0 ? targets : usageHosts;
    if (hostsToDedup.length === 0) return;
    setDeduping(true);
    try {
      const res = await dedupAllHostsAccounts(hostsToDedup);
      const fb = res.errors.length > 0
        ? { tone: "error" as const, text: `去重部分失败：${res.errors[0]}` }
        : { tone: "ok" as const, text: res.totalMerged > 0 ? `已合并 ${res.totalMerged} 个重复账号槽位` : "未发现可合并的重复账号" };
      setAccountRegistryFeedback(fb);
      toast(fb.text, fb.tone === "error");
    } finally {
      setDeduping(false);
    }
  }, [duplicateSummary.hostIdsWithDuplicates, hostById, toast, usageHosts]);
  const handleSyncPool = useCallback(async (provider?: ManagedAccountProvider) => {
    if (onlineHosts.length < 2) return;
    setSyncingPool(true);
    setSyncingProvider(provider ?? null);
    try {
      const res = await syncProviderPoolAcrossHosts(onlineHosts, { provider, accounts: allOnlineAccounts });
      const text = res.errors.length > 0
        ? `账号池加密同步部分失败：${res.errors[0]}`
        : `已端到端同步至 ${res.hostCount} 台电脑（新增 ${res.imported} · 更新 ${res.updated} · 跳过 ${res.skipped}）`;
      const fb = { tone: (res.errors.length > 0 ? "error" : "ok") as "ok" | "error", text };
      setAccountRegistryFeedback(fb);
      toast(fb.text, fb.tone === "error");
    } finally {
      setSyncingPool(false);
      setSyncingProvider(null);
    }
  }, [allOnlineAccounts, onlineHosts, toast]);
  const handleRestartRemainingAgents = useCallback(async () => {
    if (!switchReceipt || switchReceipt.stillOnOldAccountKeys.length === 0) return;
    setRestartingRemaining(true);
    try {
      const res = await recoverStuckAgents(switchReceipt.host, {
        provider: switchReceipt.provider,
        scope: "all_provider_agents",
        agentKeys: switchReceipt.stillOnOldAccountKeys,
        autoContinue: true,
      });
      if (!res.ok) {
        const msg = res.error || "重启剩余活跃会话失败";
        setAccountRegistryFeedback({ tone: "error", text: msg });
        toast(msg, true);
      } else {
        const msg = res.summaryText || `已重启 ${res.resumed.length} 个活跃会话至新账号`;
        setAccountRegistryFeedback({ tone: "ok", text: msg });
        toast(msg);
        setSwitchReceipt(null);
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "重启剩余活跃会话失败", true);
    } finally {
      setRestartingRemaining(false);
    }
  }, [switchReceipt, toast]);
  const handleRecoverProviderStuck = useCallback(async (host: HostQuotaTarget, provider: ManagedAccountProvider) => {
    const key = `recover:${host.id}:${provider}`; setQuickActionBusyKey(key);
    try {
      const res = await recoverStuckAgents(host, { provider, scope: "quota_stuck_only", autoContinue: true });
      if (!res.ok) toast(res.error || "重拉受阻会话失败", true); else toast(res.summaryText || `已重拉 ${res.resumed.length} 个受阻会话`);
    } catch (err) { toast(err instanceof Error ? err.message : "重拉受阻会话失败", true); }
    finally { setQuickActionBusyKey((cur) => (cur === key ? null : cur)); }
  }, [toast]);
  const handleOpenMachines = useCallback(() => { if (onOpenMachines) onOpenMachines(); else openSettingsFrame("machines"); }, [onOpenMachines]);
  const handleOpenApiProviders = useCallback(() => { openAssistantPhoneSettings("models"); }, []);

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
  const coalescedGroups = useMemo(() => groupQuotaCardsByProviderFamily(filtered.groups), [filtered.groups]);
  const accountsByProvider = useMemo(() => {
    const map = new Map<ManagedAccountProvider, RegisteredAccountView[]>();
    for (const acct of registeredAccounts) { const list = map.get(acct.provider); if (list) list.push(acct); else map.set(acct.provider, [acct]); }
    return map;
  }, [registeredAccounts]);
  const registeredCountByProvider = useMemo<Partial<Record<ManagedAccountProvider, number>>>(() => ({
    google: accountsByProvider.get("google")?.length ?? 0,
    codex: accountsByProvider.get("codex")?.length ?? 0,
    claude: accountsByProvider.get("claude")?.length ?? 0,
  }), [accountsByProvider]);

  const orphanProviderGroups = useMemo(
    () => collectOrphanRegisteredProviderGroups(registeredAccounts, coalescedGroups, isHostScopeAll ? ALL_HOSTS_FILTER : effectiveSelectedHost, onlineHosts),
    [coalescedGroups, effectiveSelectedHost, isHostScopeAll, onlineHosts, registeredAccounts],
  );
  const groupEntries = useMemo(() => {
    const hostScope = isHostScopeAll ? undefined : effectiveSelectedHost;
    return coalescedGroups.map((g) => {
      const managedProvider = resolveManagedProviderForGroup(g.providerKey, g.source);
      const providerAccounts = managedProvider ? filterProviderAccountsForGroup(accountsByProvider.get(managedProvider) ?? [], g, isHostScopeAll ? ALL_HOSTS_FILTER : effectiveSelectedHost, onlineHosts) : [];
      const stuckAgents = managedProvider ? findQuotaStuckAgentsForProvider(flatAgents, managedProvider, hostScope) : [];
      return { g, managedProvider, providerAccounts, stuckAgents, attention: groupNeedsAttention(g, stuckAgents.length, warnRemainingPct) };
    });
  }, [accountsByProvider, coalescedGroups, effectiveSelectedHost, flatAgents, isHostScopeAll, onlineHosts, warnRemainingPct]);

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

  const recentUsedModelIds = useMemo(() => {
    const set = new Set<string>();
    for (const row of aggregatedUsage.byModel) {
      if (row.key) set.add(row.key);
      if (row.label) set.add(row.label);
    }
    return set;
  }, [aggregatedUsage.byModel]);

  const accountsTabCount = Math.max(registeredAccounts.length, filtered.accounts.length);

  const renderProviderEntry = ({ g, managedProvider, providerAccounts, stuckAgents, attention }: (typeof groupEntries)[number]) => {
    const hostNames = resolveGroupHostNames(g);
    const hostChips = resolveGroupDisplayHostChips(g, hostById, onlineHosts);
    const overallRemainLabel = g.minRemainPct <= 0 ? "已用完" : `剩 ${fmtPctClean(g.minRemainPct)}`;
    const primaryBadge = resolveProviderCardHeaderBadges({ alertSeverity: g.alertSeverity, minRemainPct: g.minRemainPct, tone: g.tone, overallRemainLabel })[0] ?? null;
    const captureTargets = managedProvider ? resolveGroupCaptureTargets(g, hostById, usageHosts, onlineHosts) : [];
    const poolHealth = managedProvider ? resolveProviderPoolHealth(providerAccounts, { provider: managedProvider, hostId: isHostScopeAll ? undefined : effectiveSelectedHost, nowMs: countdownNowMs, warnPct: warnRemainingPct, pausedAccountIds: getPausedAccountIds(autoSwitchPolicy, managedProvider) }) : null;
    const primaryCardHost = (poolHealth?.bestStandby && resolveStrictAccountHost(poolHealth.bestStandby, hostById, usageHosts)) || captureTargets[0]?.host || usageHosts[0] || null;
    const crossHostStandby =
      managedProvider && !poolHealth?.bestStandby && primaryCardHost && onlineHosts.length > 1
        ? findCrossHostStandbyCandidate(managedProvider, primaryCardHost.id, allOnlineAccounts, countdownNowMs)
        : null;
    const effectiveStandby = poolHealth?.bestStandby ?? crossHostStandby?.account ?? null;
    const effectiveStandbyRemainPct = poolHealth?.bestStandby
      ? (poolHealth.bestStandbyRemainPct ?? null)
      : (crossHostStandby?.remainPct ?? null);
    const crossHostOriginName = crossHostStandby
      ? (hostById.get(crossHostStandby.sourceHostId)?.name || crossHostStandby.account.hostName || crossHostStandby.sourceHostId)
      : null;
    const showQuickSwitchBar = Boolean(managedProvider && ((effectiveStandby && (Boolean(g.alertSeverity) || g.minRemainPct <= warnRemainingPct || (effectiveStandbyRemainPct !== null && effectiveStandbyRemainPct > g.minRemainPct + 10))) || stuckAgents.length > 0));
    // Collapse overview pool trays by default in multi-card rows so sibling cards stay compact with zero hollow stretch;
    // only auto-expand a lone full-width attention card that has an immediately switchable standby.
    const defaultPoolExpanded = attentionGroups.length === 1 && attention && Boolean(poolHealth?.bestStandby);
    const poolExpanded = poolToggledGroups[g.id] ?? defaultPoolExpanded;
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
        onOpenAccountsTab={() => setActiveTab("accounts")}
        renderSecondaryToggle={({ count, expanded, onToggle }) => (
          <button type="button" className={`sf-quota-disclosure-btn${expanded ? " is-open" : ""}`} data-testid="quotas-secondary-toggle" aria-expanded={expanded} onClick={onToggle}>
            <span>次要模型额度（{count} 项）</span>
            {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </button>
        )}
        quickSwitchBar={showQuickSwitchBar ? (
          <QuotasProviderQuickSwitchBar
            alertSeverity={g.alertSeverity} bestStandby={effectiveStandby} bestStandbyRemainPct={effectiveStandbyRemainPct}
            crossHostOriginName={crossHostOriginName} revealedEmails={revealedEmails} privacyMask={privacyMask}
            stuckCount={stuckAgents.length} disabled={accountBusyKey !== null || quickActionBusyKey !== null} canRecover={Boolean(managedProvider && primaryCardHost)}
            onSwitchBest={() => { if (effectiveStandby) void handleQuickSwitchBest(effectiveStandby, crossHostStandby ? primaryCardHost : null); }}
            onRecoverStuck={() => { if (managedProvider && primaryCardHost) void handleRecoverProviderStuck(primaryCardHost, managedProvider); }}
          />
        ) : null}
        switcherTray={managedProvider && providerAccounts.length > 0 ? (
          <QuotasAccountSwitcherTray
            managedProvider={managedProvider} providerAccounts={providerAccounts} hostById={hostById} usageHosts={usageHosts}
            showHostBadge={showAccountHostChips} countdownNowMs={countdownNowMs} warnRemainingPct={warnRemainingPct}
            accountBusyKey={accountBusyKey || quickActionBusyKey} pendingRemove={pendingRemove}
            revealedEmails={revealedEmails} privacyMask={privacyMask} allRegisteredAccounts={allOnlineAccounts}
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

  const renderOrphanCards = () =>
    visibleOrphans.map((og) => {
      const targetHost = hostById.get(og.hostId);
      const poolHealth = resolveProviderPoolHealth(og.accounts, {
        provider: og.provider,
        hostId: og.hostId,
        nowMs: countdownNowMs,
        warnPct: warnRemainingPct,
        pausedAccountIds: getPausedAccountIds(autoSwitchPolicy, og.provider),
      });
      return (
        <QuotaOrphanProviderCard
          key={`orphan:${og.key}`} provider={og.provider} brandProvider={og.brandProvider} title={og.title} hostId={og.hostId} hostName={og.hostName}
          badge={resolveOrphanGroupStatusBadge(og.accounts)}
          poolSummary={formatAccountPoolSummary({ accountCount: og.accounts.length, hostCount: 1, poolHealth })}
          poolExpanded={Boolean(poolToggledGroups[`orphan:${og.key}`])}
          canCapture={Boolean(targetHost)} captureDisabled={accountBusyKey !== null}
          onTogglePool={() => setPoolToggledGroups((p) => ({ ...p, [`orphan:${og.key}`]: !p[`orphan:${og.key}`] }))}
          onCapture={() => { if (targetHost) handleCaptureAccounts([targetHost], og.provider); }}
          switcherTray={
            <QuotasAccountSwitcherTray
              managedProvider={og.provider} providerAccounts={og.accounts} hostById={hostById} usageHosts={usageHosts}
              showHostBadge={showAccountHostChips} countdownNowMs={countdownNowMs} warnRemainingPct={warnRemainingPct}
              accountBusyKey={accountBusyKey || quickActionBusyKey} pendingRemove={pendingRemove}
              revealedEmails={revealedEmails} privacyMask={privacyMask} allRegisteredAccounts={allOnlineAccounts}
              onSwitchAccount={handleSwitchAccount} onRecoverAccount={handleRecoverAccount}
              pausedAccountIds={getPausedAccountIds(autoSwitchPolicy, og.provider)}
              onReloginAccount={handleReloginAccount} onRenameAccount={handleRenameAccount} onTogglePauseAutoSwitch={handleTogglePauseAutoSwitch}
              onRequestRemove={setPendingRemove} onConfirmRemove={handleConfirmRemoveAccount} onCancelRemove={() => setPendingRemove(null)}
            />
          }
        />
      );
    });

  return (
    <div className="pane sf-quotas-pane" data-testid="quotas-pane">
      <PaneTitle title="订阅与额度" />
      <QuotasPaneHeader
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        accountsTabCount={accountsTabCount}
        modelsTabCount={pricingCatalog.entries.length}
        showHostFilters={activeTab !== "models"}
        hostPills={hostPills} effectiveSelectedHost={effectiveSelectedHost} onSelectHost={setSelectedHost}
        totalSubscriptionCount={aggregated.accounts.length || aggregated.groups.length}
        subscriptionCount={filtered.accounts.length || filtered.groups.length}
        attentionCount={attentionGroups.length} onlineHostCount={onlineHosts.length} barCount={filtered.bars.length}
        alertCount={filtered.alerts.length} hasCriticalAlert={filtered.alerts.some((a) => a.severity === "exhausted" || a.severity === "critical")}
        syncSummaryText={syncSummaryText} isBusy={isBusy}
        actionsSlot={
          <>
            <PocketIconButton
              size="sm"
              tooltip={privacyMask ? "已开启隐私遮罩，点击恢复明文邮箱" : "开启隐私遮罩（截图安全）"}
              aria-label={privacyMask ? "关闭隐私遮罩" : "开启隐私遮罩"}
              aria-pressed={privacyMask}
              data-testid="quotas-header-privacy-mask-btn"
              onClick={handleTogglePrivacyMask}
            >
              {privacyMask ? <EyeOff size={13} /> : <Eye size={13} />}
            </PocketIconButton>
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
        loginTraySlot={toolbarLoginOpen && usageHosts.length > 0 ? (
          <AccountRegistrationModal
            hosts={usageHosts}
            selectedHostId={effectiveLoginHostId}
            onSelectHostId={setToolbarLoginHostId}
            selectedProvider={toolbarLoginProvider}
            onSelectProvider={setToolbarLoginProvider}
            registeredCountByProvider={registeredCountByProvider}
            capturing={accountBusyKey !== null}
            onCaptureHost={(host) => handleCaptureAccounts([host])}
            onOpenApiProviders={handleOpenApiProviders}
            onClose={() => { setToolbarLoginOpen(false); setToolbarLoginProvider(null); }}
          />
        ) : null}
        feedbackSlot={accountFeedback ? (
          <div className={`sf-quotas-feedback is-${accountFeedback.tone}`} data-testid="quotas-account-feedback" role="status">
            {accountFeedback.tone === "ok" ? <CheckCircle2 size={14} aria-hidden="true" /> : <AlertTriangle size={14} aria-hidden="true" />}
            <span className="sf-quotas-feedback-text">{accountFeedback.text}</span>
            <PocketIconButton size="sm" aria-label="关闭提示" onClick={clearAccountRegistryFeedback}><X size={13} /></PocketIconButton>
          </div>
        ) : null}
        receiptSlot={switchReceipt ? (
          <SwitchReceiptActionBanner
            receipt={switchReceipt}
            restarting={restartingRemaining}
            onRestartRemaining={() => void handleRestartRemainingAgents()}
            onDismiss={() => setSwitchReceipt(null)}
          />
        ) : null}
      />

      {activeTab === "overview" ? (
        <QuotasOverviewTab
          hasLiveCards={groupEntries.length > 0 || orphanProviderGroups.length > 0}
          attentionCount={attentionGroups.length}
          healthyCount={visibleHealthy.length + visibleOrphans.length}
          onlineHostCount={onlineHosts.length}
          loading={loading}
          anyLoaded={anyLoaded}
          isBusy={isBusy}
          attentionCardsSlot={attentionGroups.map(renderProviderEntry)}
          healthyCardsSlot={<>{visibleHealthy.map(renderProviderEntry)}{renderOrphanCards()}</>}
          onOpenMachines={handleOpenMachines}
          onRefreshAll={handleRefreshAll}
          afterLiveSlot={
            <>
              <SetHeading>API 花费与分布</SetHeading>
              <SpendOverviewPanel usage={aggregatedUsage} window={usageWindow} onWindowChange={setUsageWindow} />

              <div className="sf-quotas-section-head-row">
                <SetHeading>已登记账号</SetHeading>
                <button
                  type="button"
                  className="sf-reg-all-providers-link"
                  data-testid="quotas-overview-goto-accounts"
                  onClick={() => setActiveTab("accounts")}
                >
                  <span>管理全部账号</span>
                  <ArrowUpRight size={11.5} aria-hidden="true" />
                </button>
              </div>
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
            </>
          }
        />
      ) : activeTab === "accounts" ? (
        <QuotasAccountsTab
          registeredAccounts={registeredAccounts}
          detectedPrimaryAccounts={partitionedAccounts.primary}
          detectedFoldedAccounts={partitionedAccounts.folded}
          foldedSummaryLabel={partitionedAccounts.foldedSummaryLabel}
          foldedAccountsOpen={foldedAccountsOpen}
          onToggleFoldedAccounts={() => setFoldedAccountsOpen((o) => !o)}
          hostById={hostById}
          usageHosts={usageHosts}
          onlineHostCount={onlineHosts.length}
          selectedHostId={isHostScopeAll ? undefined : effectiveSelectedHost}
          showHostBadge={showAccountHostChips}
          countdownNowMs={countdownNowMs}
          warnRemainingPct={warnRemainingPct}
          accountBusyKey={accountBusyKey || quickActionBusyKey}
          pendingRemove={pendingRemove}
          autoSwitchPolicy={autoSwitchPolicy}
          allRegisteredAccounts={allOnlineAccounts}
          revealedEmails={revealedEmails}
          privacyMask={privacyMask}
          duplicateSlotCount={duplicateSummary.duplicateSlotCount}
          deduping={deduping}
          syncingPool={syncingPool}
          syncingProvider={syncingProvider}
          onTogglePrivacyMask={handleTogglePrivacyMask}
          onDedupAll={() => void handleDedupAll()}
          onSyncPool={(provider) => void handleSyncPool(provider)}
          onCaptureProvider={(provider) => handleCaptureAccounts(usageHosts, provider)}
          onAddProviderAccount={(provider) => { setToolbarLoginOpen(true); setToolbarLoginProvider(provider); }}
          onSwitchAccount={handleSwitchAccount}
          onRecoverAccount={handleRecoverAccount}
          onReloginAccount={handleReloginAccount}
          onRenameAccount={handleRenameAccount}
          onTogglePauseAutoSwitch={handleTogglePauseAutoSwitch}
          onRequestRemove={setPendingRemove}
          onConfirmRemove={handleConfirmRemoveAccount}
          onCancelRemove={() => setPendingRemove(null)}
          onOpenApiProviders={handleOpenApiProviders}
        />
      ) : (
        <QuotasModelUpdatesTab
          usageHosts={usageHosts}
          recentUsedModelIds={recentUsedModelIds}
        />
      )}
    </div>
  );
}
