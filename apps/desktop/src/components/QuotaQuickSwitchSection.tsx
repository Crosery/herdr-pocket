/**
 * Compact 1-2 step account quick-switch (Touchpoint A), Settings auto-recovery
 * controls, and Touchpoint C hook with 4-state alignment, expired inline re-login,
 * 200ms anti-flash switch feedback, and external account drift awareness.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, LogIn, RefreshCw, RotateCcw } from "lucide-react";
import {
  classifyAgentErrorCategory,
  type Agent,
  type HostQuotaProviderGroup,
  type ManagedAccountProvider,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketCheckbox, PocketSwitch, useToast } from "./PocketUI";
import { AccountInlineLoginCard, MANAGED_PROVIDER_DISPLAY_NAMES } from "./AccountInlineLoginCard";
import { fetchMultiHostAccounts, resolveManagedProviderForGroup, useMultiHostAccounts } from "../lib/accountRegistryStore";
import {
  ACCOUNT_SWITCH_SPINNER_DELAY_MS,
  classifyAccountRowVisualState,
  detectExternalAccountDrift,
  fetchHostAutoSwitchPolicy,
  findQuotaStuckAgentsForProvider,
  formatResetEtaShort,
  formatShortAccountAlias,
  formatSwitchAndRecoverFeedback,
  isAccountAutoSwitchPaused,
  managedProviderForHarness,
  pickBestBackupAccount,
  recoverStuckAgents,
  switchAndRecoverAccount,
  updateHostAutoSwitchPolicy,
  useHostAutoSwitchPolicy,
} from "../lib/accountRecoveryClient";
import type { HostQuotaTarget } from "../lib/hostQuotasStore";
import {
  filterProviderAccountsForGroup,
  resolveRegisteredAccountDisplayState,
  resolveStrictAccountHost,
} from "../lib/quotaPresentationHelpers";
import { allAgents, liveStore } from "../lib/store";
import { SetRow } from "../views/settings/rows";

const LOGIN_PROVIDERS: readonly ManagedAccountProvider[] = ["google", "codex", "claude"];
const JUST_ADDED_HIGHLIGHT_MS = 4_000;

export interface QuotaQuickSwitchSectionProps {
  group: HostQuotaProviderGroup;
  hosts: readonly HostQuotaTarget[];
  selectedHostId: string;
  countdownNowMs: number;
}

/** Touchpoint A: 1-2 step account switcher embedded inside StatusQuotaStrip's QuotaOverviewPopover. */
export const QuotaQuickSwitchSection = memo(function QuotaQuickSwitchSection({
  group, hosts, selectedHostId, countdownNowMs,
}: QuotaQuickSwitchSectionProps) {
  const toast = useToast();
  const managedProvider = resolveManagedProviderForGroup(group.providerKey, group.source);
  const targetHosts = useMemo(
    () => (selectedHostId === "all" ? hosts : hosts.filter((h) => h.id === selectedHostId)),
    [hosts, selectedHostId],
  );
  const { accounts: allAccounts, anyLoaded } = useMultiHostAccounts(targetHosts);
  const agentsMap = liveStore.use((s) => s.agents);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [spinnerVisibleId, setSpinnerVisibleId] = useState<string | null>(null);
  const [pendingAccount, setPendingAccount] = useState<RegisteredAccountView | null>(null);
  const [recoverChecked, setRecoverChecked] = useState(true);
  const [loginCard, setLoginCard] = useState<{ label?: string; autoStart?: boolean } | null>(null);
  const [justAddedId, setJustAddedId] = useState<string | null>(null);
  const [driftDetected, setDriftDetected] = useState(false);
  const prevActiveRef = useRef<Map<string, string>>(new Map());
  const inAppSwitchRef = useRef(false);

  useEffect(() => {
    if (!managedProvider || targetHosts.length === 0 || anyLoaded) return;
    void fetchMultiHostAccounts(targetHosts, { sweepStandby: false });
  }, [anyLoaded, managedProvider, targetHosts]);

  useEffect(() => {
    if (!switchingId) { setSpinnerVisibleId(null); return; }
    const timer = setTimeout(() => setSpinnerVisibleId(switchingId), ACCOUNT_SWITCH_SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [switchingId]);

  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const providerAccounts = useMemo(() => {
    if (!managedProvider) return [];
    return filterProviderAccountsForGroup(
      allAccounts.filter((a) => a.provider === managedProvider),
      group,
      selectedHostId,
      hosts,
    );
  }, [allAccounts, group, hosts, managedProvider, selectedHostId]);

  useEffect(() => {
    if (providerAccounts.length === 0) return;
    if (!inAppSwitchRef.current && prevActiveRef.current.size > 0) {
      const drifted = detectExternalAccountDrift(prevActiveRef.current, providerAccounts);
      if (drifted.length > 0) setDriftDetected(true);
    }
    inAppSwitchRef.current = false;
    const nextMap = new Map<string, string>();
    for (const a of providerAccounts) {
      if (a.isActive) nextMap.set(`${a.hostId ?? ""}:${a.provider}`, a.id);
    }
    prevActiveRef.current = nextMap;
  }, [providerAccounts]);

  const primaryHost = useMemo<HostQuotaTarget | null>(() => {
    const first = providerAccounts[0];
    if (first) return resolveStrictAccountHost(first, hostById, targetHosts) ?? null;
    if (group.hostId && hostById.has(group.hostId)) return hostById.get(group.hostId) ?? null;
    return targetHosts[0] ?? null;
  }, [group.hostId, hostById, providerAccounts, targetHosts]);

  const policyEntry = useHostAutoSwitchPolicy(primaryHost?.id);
  const flatAgents = useMemo(() => allAgents(agentsMap), [agentsMap]);
  const stuckAgents = useMemo(
    () => (managedProvider ? findQuotaStuckAgentsForProvider(flatAgents, managedProvider, primaryHost?.id) : []),
    [flatAgents, managedProvider, primaryHost?.id],
  );

  const executeSwitch = useCallback(async (acct: RegisteredAccountView, recoverStuck: boolean) => {
    const host = resolveStrictAccountHost(acct, hostById, targetHosts);
    if (!host) return;
    inAppSwitchRef.current = true;
    setSwitchingId(acct.id);
    setPendingAccount(null);
    setDriftDetected(false);
    try {
      const res = await switchAndRecoverAccount(host, {
        provider: acct.provider, accountId: acct.id, recoverStuck, autoContinue: recoverStuck,
        scope: "quota_stuck_only", trigger: "manual",
      });
      const fb = formatSwitchAndRecoverFeedback(res);
      toast(fb.text, fb.tone === "error");
    } catch (err) {
      toast(err instanceof Error ? err.message : "切换账号失败", true);
    } finally {
      setSwitchingId(null);
    }
  }, [hostById, targetHosts, toast]);

  const handleClickSwitch = useCallback((acct: RegisteredAccountView) => {
    if (stuckAgents.length === 0) { void executeSwitch(acct, false); return; }
    setRecoverChecked(true);
    setPendingAccount(acct);
  }, [executeSwitch, stuckAgents.length]);

  const handleLoginCompleted = useCallback((captured?: RegisteredAccountView) => {
    setLoginCard(null);
    if (captured?.id) {
      setJustAddedId(captured.id);
      setTimeout(() => setJustAddedId((cur) => (cur === captured.id ? null : cur)), JUST_ADDED_HIGHLIGHT_MS);
    }
  }, []);

  if (!managedProvider) return null;

  return (
    <div className="qqs-section" data-testid="quota-quick-switch-section" data-provider={managedProvider}>
      {driftDetected ? (
        <div className="qqs-drift-banner" data-testid="quota-external-drift-banner" role="status">
          <span>检测到外部换号，已自动登记</span>
        </div>
      ) : null}

      {providerAccounts.length > 0 ? (
        <div className="qqs-list">
          {providerAccounts.map((acct) => {
            const display = resolveRegisteredAccountDisplayState(acct, countdownNowMs);
            const rowState = classifyAccountRowVisualState(acct, countdownNowMs);
            const pausedAuto = isAccountAutoSwitchPaused(policyEntry.policy, acct.provider, acct.id);
            const busyThis = switchingId === acct.id;
            const showSpin = spinnerVisibleId === acct.id;
            const isConfirming = pendingAccount?.id === acct.id && pendingAccount?.hostId === acct.hostId;
            return (
              <div key={`${acct.hostId ?? ""}:${acct.id}`} className="qqs-row-wrap">
                <div
                  className={`qqs-row is-state-${rowState}${acct.isActive ? " is-active" : ""}${justAddedId === acct.id ? " is-just-added" : ""}`}
                  data-testid="quota-quick-switch-row"
                  data-active={acct.isActive ? "true" : "false"}
                  data-row-state={rowState}
                >
                  <span className={`qqs-dot is-state-${rowState}${acct.isActive ? " is-active" : ""}`} aria-hidden="true" />
                  <span className="qqs-alias mono truncate" title={acct.maskedEmail || acct.label}>{formatShortAccountAlias(acct)}</span>
                  {pausedAuto && !acct.isActive ? (
                    <span className="qqs-paused-tag" data-testid="quota-quick-paused-tag">暂停自动</span>
                  ) : null}
                  <span className={`qqs-metric mono num tone-${display.badgeTone}`}>
                    {rowState === "expired"
                      ? "已过期"
                      : rowState === "cooldown" && display.resetCountdownLabel
                        ? display.resetCountdownLabel
                        : display.badgeLabel}
                  </span>
                  <span className="qqs-action-slot">
                    {rowState === "active" ? (
                      <span className="qqs-active-tag">当前</span>
                    ) : rowState === "expired" ? (
                      <button
                        type="button"
                        className="qqs-relogin-btn"
                        data-testid="quota-quick-relogin-btn"
                        onClick={() => setLoginCard({ label: acct.label, autoStart: true })}
                      >
                        <LogIn size={11} />
                        <span>重新登录</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="qqs-switch-btn"
                        data-testid="quota-quick-switch-btn"
                        disabled={!acct.switchable || switchingId !== null}
                        onClick={() => handleClickSwitch(acct)}
                      >
                        {showSpin ? <RefreshCw size={11} className="spin" /> : <ArrowLeftRight size={11} />}
                        <span>{busyThis ? "切换中" : "切换"}</span>
                      </button>
                    )}
                  </span>
                </div>
                {isConfirming ? (
                  <div className="qqs-confirm-bar" data-testid="quota-quick-switch-confirm" role="status">
                    <label className="qqs-confirm-check">
                      <PocketCheckbox checked={recoverChecked} onCheckedChange={setRecoverChecked} ariaLabel={`同时重拉 ${stuckAgents.length} 个受阻会话并继续`} />
                      <span className="truncate">同时重拉 {stuckAgents.length} 个受阻会话并继续</span>
                    </label>
                    <div className="qqs-confirm-acts">
                      <button type="button" className="qqs-confirm-ok" data-testid="quota-quick-switch-confirm-btn" disabled={switchingId !== null} onClick={() => void executeSwitch(acct, recoverChecked)}>确认</button>
                      <button type="button" className="qqs-confirm-cancel" onClick={() => setPendingAccount(null)}>取消</button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {loginCard && primaryHost ? (
        <AccountInlineLoginCard
          host={primaryHost}
          provider={managedProvider}
          initialLabel={loginCard.label}
          autoStart={loginCard.autoStart}
          onCancel={() => setLoginCard(null)}
          onCompleted={handleLoginCompleted}
        />
      ) : null}

      {primaryHost && !loginCard ? (
        <div className="qqs-foot">
          <button
            type="button"
            className="qqs-login-trigger"
            data-testid="quota-quick-login-btn"
            onClick={() => setLoginCard({})}
          >
            <LogIn size={11} />
            <span>+ 登录新账号</span>
          </button>
        </div>
      ) : null}
    </div>
  );
});

/** Settings (`QuotasPane`) auto-switch toggle, zero-terminal login card, and batch recover-stuck action. */
export const QuotasAutoRecoveryControls = memo(function QuotasAutoRecoveryControls({
  hosts,
  requestedLogin,
  onClearRequestedLogin,
}: {
  hosts: readonly HostQuotaTarget[];
  requestedLogin?: { host: HostQuotaTarget; provider: ManagedAccountProvider; label?: string; autoStart?: boolean } | null;
  onClearRequestedLogin?: () => void;
}) {
  const toast = useToast();
  const primaryHost = hosts[0] ?? null;
  const policyEntry = useHostAutoSwitchPolicy(primaryHost?.id);
  const agentsMap = liveStore.use((s) => s.agents);
  const [recovering, setRecovering] = useState(false);
  const [loginPickerOpen, setLoginPickerOpen] = useState(false);
  const [activeLogin, setActiveLogin] = useState<{ host: HostQuotaTarget; provider: ManagedAccountProvider; label?: string; autoStart?: boolean } | null>(null);

  const effectiveLogin = requestedLogin ?? activeLogin;

  useEffect(() => {
    if (!primaryHost || policyEntry.loaded || policyEntry.loading) return;
    void fetchHostAutoSwitchPolicy(primaryHost.id);
  }, [policyEntry.loaded, policyEntry.loading, primaryHost]);

  const stuckTotal = useMemo(() => {
    const flat = allAgents(agentsMap);
    return LOGIN_PROVIDERS.reduce((sum, p) => sum + findQuotaStuckAgentsForProvider(flat, p, primaryHost?.id).length, 0);
  }, [agentsMap, primaryHost?.id]);

  const handleToggleAutoSwitch = useCallback((enabled: boolean) => {
    if (!primaryHost) return;
    void updateHostAutoSwitchPolicy(primaryHost.id, { enabled }).then((entry) => {
      if (entry.error) toast(entry.error, true);
      else toast(enabled ? "已开启额度耗尽自动换号续跑" : "已关闭额度耗尽自动换号");
    });
  }, [primaryHost, toast]);

  const handleBatchRecover = useCallback(async () => {
    if (!primaryHost) return;
    setRecovering(true);
    try {
      const res = await recoverStuckAgents(primaryHost, { scope: "quota_stuck_only", autoContinue: true });
      if (!res.ok) toast(res.error || "重拉受阻会话失败", true);
      else toast(res.summaryText || `已重拉 ${res.resumed.length} 个受阻会话（跳过 ${res.skippedHealthy.length} 个健康会话）`);
    } catch (err) {
      toast(err instanceof Error ? err.message : "重拉受阻会话失败", true);
    } finally {
      setRecovering(false);
    }
  }, [primaryHost, toast]);

  if (!primaryHost) return null;

  return (
    <div className="sf-quotas-recovery-block" data-testid="quotas-auto-recovery-controls">
      <SetRow title="额度耗尽自动切换高额账号并续跑" about="仅在存在额度受阻会话且本机有 >=15% 备用号时触发，严格跳过健康运行中会话（120 秒防抖）">
        <PocketSwitch checked={policyEntry.policy.enabled} disabled={policyEntry.loading || Boolean(policyEntry.unsupported)} onCheckedChange={handleToggleAutoSwitch} label="额度耗尽自动切换高额账号并续跑" />
      </SetRow>
      <SetRow title="免终端新增账号与受阻会话恢复" about="直接发起托管 OAuth / 设备码登录入库，或批量重拉当前因额度耗尽暂停的会话">
        <div className="row wrap" style={{ gap: 6, justifyContent: "flex-end" }}>
          <PocketButton size="sm" variant="soft" data-testid="quotas-managed-login-toggle-btn" onClick={() => setLoginPickerOpen((v) => !v)}>
            <LogIn size={13} /><span>登录新账号</span>
          </PocketButton>
          <PocketButton size="sm" variant="ghost" data-testid="quotas-recover-stuck-btn" disabled={recovering} onClick={() => void handleBatchRecover()}>
            <RotateCcw size={13} className={recovering ? "spin" : ""} />
            <span>{recovering ? "重拉中…" : "批量重拉受阻会话"}</span>
            {stuckTotal > 0 ? <PocketBadge tone="blush" className="mono num">{stuckTotal}</PocketBadge> : null}
          </PocketButton>
        </div>
      </SetRow>
      {loginPickerOpen && !effectiveLogin ? (
        <div className="qqs-provider-picker" data-testid="quotas-managed-login-providers">
          {LOGIN_PROVIDERS.map((p) => (
            <PocketButton key={p} size="sm" variant="ghost" data-testid={`quotas-login-provider-${p}`} onClick={() => { setLoginPickerOpen(false); setActiveLogin({ host: primaryHost, provider: p }); }}>
              <span>{MANAGED_PROVIDER_DISPLAY_NAMES[p]}</span>
            </PocketButton>
          ))}
        </div>
      ) : null}
      {effectiveLogin ? (
        <AccountInlineLoginCard
          host={effectiveLogin.host}
          provider={effectiveLogin.provider}
          initialLabel={effectiveLogin.label}
          autoStart={effectiveLogin.autoStart}
          onCancel={() => { setActiveLogin(null); onClearRequestedLogin?.(); }}
          onCompleted={() => { setActiveLogin(null); onClearRequestedLogin?.(); }}
        />
      ) : null}
    </div>
  );
});

/** Touchpoint C hook for `AgentsView` -> `ChatAgentErrorCard` 1-click "换号并续跑" & calm auto-switching state. */
export function useAgentQuotaRecoveryCardProps(agent: Agent) {
  const toast = useToast();
  const provider = managedProviderForHarness(agent.harness);
  const category = agent.errored ? classifyAgentErrorCategory(agent.statusNote) : "error";
  const isQuotaError = Boolean(agent.errored && (category === "quota" || category === "rate_limit"));
  const hostTargets = useMemo<HostQuotaTarget[]>(
    () => (agent.deviceId && isQuotaError && provider ? [{ id: agent.deviceId, name: agent.deviceId }] : []),
    [agent.deviceId, isQuotaError, provider],
  );
  const { accounts, anyLoaded } = useMultiHostAccounts(hostTargets);
  const policyEntry = useHostAutoSwitchPolicy(isQuotaError ? agent.deviceId : null);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    if (!isQuotaError || !provider || hostTargets.length === 0 || anyLoaded) return;
    void fetchMultiHostAccounts(hostTargets, { sweepStandby: false });
  }, [anyLoaded, hostTargets, isQuotaError, provider]);

  const selection = useMemo(
    () => (isQuotaError && provider ? pickBestBackupAccount(accounts, { provider, hostId: agent.deviceId }) : { best: null as RegisteredAccountView | null, earliestResetAt: undefined }),
    [accounts, agent.deviceId, isQuotaError, provider],
  );

  const onSwitchAndRecover = useCallback(async () => {
    if (!provider || !selection.best || !agent.deviceId) return;
    setSwitching(true);
    try {
      const res = await switchAndRecoverAccount({ id: agent.deviceId, name: agent.deviceId }, {
        provider, accountId: selection.best.id, recoverStuck: true, scope: "quota_stuck_only",
        agentKeys: [agent.key], autoContinue: true, trigger: "manual",
      });
      const fb = formatSwitchAndRecoverFeedback(res);
      toast(fb.text, fb.tone === "error");
    } catch (err) {
      toast(err instanceof Error ? err.message : "换号续跑失败", true);
    } finally {
      setSwitching(false);
    }
  }, [agent.deviceId, agent.key, provider, selection.best, toast]);

  if (!isQuotaError || !provider) return {};
  if (selection.best) {
    return {
      backupAccountLabel: formatShortAccountAlias(selection.best),
      backupRemainPct: selection.best.primaryRemainPct ?? null,
      switchingAccount: switching,
      autoSwitching: Boolean(switching && policyEntry.policy.enabled),
      onSwitchAndRecover: () => void onSwitchAndRecover(),
    };
  }
  return anyLoaded ? { noBackupResetText: formatResetEtaShort(selection.earliestResetAt) || "等待额度重置" } : {};
}
