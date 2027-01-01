import { useCallback, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Gauge, RefreshCw, Server } from "lucide-react";
import {
  QUOTA_ALERT_THRESHOLD_OPTIONS,
  partitionQuotaAccounts,
  type AggregatedSubscriptionAccount,
  type ManagedAccountProvider,
} from "@herdr-pocket/protocol";
import {
  PocketButton,
  PocketSelect,
  PocketSwitch,
  type SelectOption,
} from "../../components/PocketUI";
import {
  QuotasAccountLedgerRow,
  QuotasProviderQuickSwitchBar,
} from "../../components/QuotasPoolSections";
import { QuotasAccountSwitcherTray } from "../../components/QuotasAccountSwitcherTray";
import { QuotaOrphanProviderCard } from "../../components/quotas/QuotaOrphanProviderCard";
import { QuotaProviderCard } from "../../components/quotas/QuotaProviderCard";
import { QuotasPaneHeader } from "../../components/quotas/QuotasPaneHeader";
import {
  ATTENTION_FILTER,
  useQuotasPaneController,
} from "../../components/quotas/useQuotasPaneController";
import { clearAccountRegistryFeedback } from "../../lib/accountRegistryStore";
import { getPausedAccountIds } from "../../lib/accountRecoveryClient";
import {
  setQuotaAlertWarnPct,
  setQuotaAlertsEnabled,
  type QuotaAlertWarnPct,
} from "../../lib/hostQuotasStore";
import {
  resolveProviderCardHeaderBadges,
  resolveProviderPoolHealth,
} from "../../lib/quotaPoolHelpers";
import {
  resolveGroupCaptureTargets,
  resolveGroupDisplayHostChips,
  resolveStrictAccountHost,
} from "../../lib/quotaPresentationHelpers";
import { QuotasAutoRecoveryControls } from "../../components/QuotaQuickSwitchSection";
import { SpendOverviewPanel } from "../../components/SpendOverviewPanel";
import { resolveQuotaAlertsDisclosure } from "./settingsGroups";
import { fmtPctClean } from "../../lib/turnTelemetry";
import { openSettingsFrame } from "../../shell/shellStore";
import { PaneTitle, SetHeading, SetRow } from "./rows";
import "../../styles/settings-frame.css";
import "../../styles/quotas-pricing.css";

const THRESHOLD_SELECT_OPTIONS: SelectOption[] = QUOTA_ALERT_THRESHOLD_OPTIONS.map((pct) => ({
  value: String(pct),
  label: `剩 ${pct}%`,
}));

export interface QuotasPaneProps {
  onOpenMachines?: () => void;
}

/**
 * Calm, de-nested Subscriptions & Quotas pane.
 * Layout: Glance Header & Scope Filters -> Attention First / Healthy Second 2-Col Bento -> Ledger & Spend.
 */
export function QuotasPane({ onOpenMachines }: QuotasPaneProps = {}) {
  const c = useQuotasPaneController();
  const [expandedSecondaryGroups, setExpandedSecondaryGroups] = useState<Record<string, boolean>>({});
  const [poolToggledGroups, setPoolToggledGroups] = useState<Record<string, boolean>>({});
  const [foldedAccountsOpen, setFoldedAccountsOpen] = useState(false);
  const [toolbarLoginOpen, setToolbarLoginOpen] = useState(false);
  const [toolbarLoginProvider, setToolbarLoginProvider] = useState<ManagedAccountProvider | null>(null);

  const handleOpenMachines = useCallback(() => {
    if (onOpenMachines) onOpenMachines();
    else openSettingsFrame("machines");
  }, [onOpenMachines]);

  const partitionedAccounts = useMemo(
    () => partitionQuotaAccounts(c.filtered.accounts),
    [c.filtered.accounts],
  );
  const onlyAttentionScope = c.effectiveSelectedHost === ATTENTION_FILTER;
  const visibleHealthy = onlyAttentionScope ? [] : c.healthyGroups;
  const visibleOrphans = onlyAttentionScope ? [] : c.orphanProviderGroups;

  const renderProviderEntry = ({
    g,
    managedProvider,
    providerAccounts,
    stuckAgents,
    attention,
  }: (typeof c.groupEntries)[number]) => {
    const hostChips = resolveGroupDisplayHostChips(g, c.hostById, c.onlineHosts);
    const overallRemainLabel =
      g.minRemainPct <= 0 ? "已用完" : `剩 ${fmtPctClean(g.minRemainPct)}`;
    const headerBadges = resolveProviderCardHeaderBadges({
      alertSeverity: g.alertSeverity,
      minRemainPct: g.minRemainPct,
      tone: g.tone,
      overallRemainLabel,
    });
    const captureTargets = managedProvider
      ? resolveGroupCaptureTargets(g, c.hostById, c.usageHosts, c.onlineHosts)
      : [];
    const poolHealth = managedProvider
      ? resolveProviderPoolHealth(providerAccounts, {
          provider: managedProvider,
          hostId: c.isHostScopeAll ? undefined : c.effectiveSelectedHost,
          nowMs: c.countdownNowMs,
          pausedAccountIds: getPausedAccountIds(c.autoSwitchPolicy, managedProvider),
        })
      : null;
    const primaryCardHost =
      (poolHealth?.bestStandby &&
        resolveStrictAccountHost(poolHealth.bestStandby, c.hostById, c.usageHosts)) ||
      captureTargets[0]?.host ||
      c.usageHosts[0] ||
      null;
    const showQuickSwitchBar = Boolean(
      managedProvider &&
        ((poolHealth?.bestStandby &&
          (Boolean(g.alertSeverity) ||
            g.minRemainPct <= c.warnRemainingPct ||
            (poolHealth.bestStandbyRemainPct !== null &&
              poolHealth.bestStandbyRemainPct > g.minRemainPct + 10))) ||
          stuckAgents.length > 0),
    );
    // Healthy cards keep the account pool collapsed; attention cards expand for instant rescue.
    const poolExpanded = poolToggledGroups[g.id] ?? attention;

    return (
      <QuotaProviderCard
        key={g.id}
        group={g}
        hostChips={hostChips}
        headerBadges={headerBadges}
        managedProvider={managedProvider}
        captureTargets={captureTargets}
        poolHealth={poolHealth}
        providerAccountCount={providerAccounts.length}
        stuckCount={stuckAgents.length}
        countdownNowMs={c.countdownNowMs}
        accountBusyKey={c.accountBusyKey}
        secondaryExpanded={Boolean(expandedSecondaryGroups[g.id])}
        poolExpanded={poolExpanded}
        needsAttention={attention}
        onToggleSecondary={() =>
          setExpandedSecondaryGroups((prev) => ({ ...prev, [g.id]: !prev[g.id] }))
        }
        onTogglePool={() =>
          setPoolToggledGroups((prev) => ({ ...prev, [g.id]: !poolExpanded }))
        }
        onCaptureTarget={(targetHost, provider) => c.handleCaptureAccounts([targetHost], provider)}
        onRecoverStuck={
          managedProvider && primaryCardHost
            ? () => void c.handleRecoverProviderStuck(primaryCardHost, managedProvider)
            : null
        }
        renderSecondaryToggle={({ count, expanded, onToggle }) => (
          <button
            type="button"
            className={`sf-quota-disclosure-btn${expanded ? " is-open" : ""}`}
            data-testid="quotas-secondary-toggle"
            aria-expanded={expanded}
            onClick={onToggle}
          >
            <span>次要模型额度（{count} 项）</span>
            {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </button>
        )}
        quickSwitchBar={
          showQuickSwitchBar ? (
            <QuotasProviderQuickSwitchBar
              alertSeverity={g.alertSeverity}
              bestStandby={poolHealth?.bestStandby ?? null}
              bestStandbyRemainPct={poolHealth?.bestStandbyRemainPct ?? null}
              stuckCount={stuckAgents.length}
              disabled={c.accountBusyKey !== null || c.quickActionBusyKey !== null}
              canRecover={Boolean(managedProvider && primaryCardHost)}
              onSwitchBest={() => {
                if (poolHealth?.bestStandby) {
                  void c.handleQuickSwitchBest(poolHealth.bestStandby, stuckAgents.length > 0);
                }
              }}
              onRecoverStuck={() => {
                if (managedProvider && primaryCardHost) {
                  void c.handleRecoverProviderStuck(primaryCardHost, managedProvider);
                }
              }}
            />
          ) : null
        }
        switcherTray={
          managedProvider && providerAccounts.length > 0 ? (
            <QuotasAccountSwitcherTray
              managedProvider={managedProvider}
              providerAccounts={providerAccounts}
              hostById={c.hostById}
              usageHosts={c.usageHosts}
              showHostBadge={c.showAccountHostChips}
              countdownNowMs={c.countdownNowMs}
              accountBusyKey={c.accountBusyKey}
              pendingRemove={c.pendingRemove}
              onSwitchAccount={c.handleSwitchAccount}
              onRecoverAccount={c.handleRecoverAccount}
              pausedAccountIds={getPausedAccountIds(c.autoSwitchPolicy, managedProvider)}
              recommendedAccountId={g.alertSeverity ? (poolHealth?.bestStandby?.id ?? null) : null}
              onReloginAccount={c.handleReloginAccount}
              onRenameAccount={c.handleRenameAccount}
              onTogglePauseAutoSwitch={c.handleTogglePauseAutoSwitch}
              onRequestRemove={c.setPendingRemove}
              onConfirmRemove={c.handleConfirmRemoveAccount}
              onCancelRemove={() => c.setPendingRemove(null)}
              renderRemoveConfirm={(acct) => (
                <div className="sf-quota-inline-remove" data-testid="quotas-inline-remove-confirm" role="status">
                  <div className="sf-quota-inline-remove-copy">
                    <span className="sf-quota-inline-remove-title truncate">确认移除本机登记「{acct.label}」？</span>
                    <span className="sf-quota-inline-remove-sub truncate">
                      {acct.isActive ? "仅删除快速切换快照，不注销当前 CLI 登录" : "后续可随时重新登录后再次登记"}
                    </span>
                  </div>
                  <div className="sf-quota-inline-remove-actions">
                    <PocketButton size="sm" variant="danger" data-testid="quotas-confirm-remove-btn" disabled={c.accountBusyKey !== null} onClick={c.handleConfirmRemoveAccount}>确认移除</PocketButton>
                    <PocketButton size="sm" variant="ghost" data-testid="quotas-cancel-remove-btn" onClick={() => c.setPendingRemove(null)}>取消</PocketButton>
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
          ) : null
        }
      />
    );
  };

  return (
    <div className="pane sf-quotas-pane" data-testid="quotas-pane">
      <PaneTitle title="订阅与额度" />

      <QuotasPaneHeader
        onlineHosts={c.onlineHosts}
        usageHosts={c.usageHosts}
        hostStatsById={c.hostStatsById}
        effectiveSelectedHost={c.effectiveSelectedHost}
        onSelectHost={c.setSelectedHost}
        totalSubscriptionCount={c.totalSubscriptionCount}
        subscriptionCount={c.subscriptionCount}
        attentionCount={c.attentionGroups.length}
        barCount={c.filtered.bars.length}
        alerts={c.filtered.alerts}
        syncSummaryText={c.syncSummaryText}
        refreshing={c.refreshing}
        isBusy={c.isBusy}
        accountBusyKey={c.accountBusyKey}
        accountFeedback={c.accountFeedback}
        onClearFeedback={clearAccountRegistryFeedback}
        toolbarLoginOpen={toolbarLoginOpen}
        toolbarLoginProvider={toolbarLoginProvider}
        onToggleToolbarLogin={() => {
          setToolbarLoginOpen((v) => !v);
          setToolbarLoginProvider(null);
        }}
        onSelectToolbarLoginProvider={setToolbarLoginProvider}
        onCloseToolbarLogin={() => {
          setToolbarLoginOpen(false);
          setToolbarLoginProvider(null);
        }}
        onRefreshAll={c.handleRefreshAll}
        onCaptureAll={() => c.handleCaptureAccounts(c.usageHosts)}
        onOpenMachines={handleOpenMachines}
      />

      {c.groupEntries.length > 0 || c.orphanProviderGroups.length > 0 ? (
        <div className="sf-quotas-sections" data-testid="quotas-live-groups">
          {c.attentionGroups.length > 0 ? (
            <div className="sf-quotas-section-group" data-testid="quotas-section-attention">
              <div className="sf-quotas-section-head">
                <span className="sf-quotas-section-dot is-attention" aria-hidden="true" />
                <span>需要关注</span>
                <span className="sf-quotas-section-count mono num">{c.attentionGroups.length}</span>
              </div>
              <div className="sf-quotas-bento-grid">{c.attentionGroups.map(renderProviderEntry)}</div>
            </div>
          ) : null}

          {visibleHealthy.length > 0 || visibleOrphans.length > 0 ? (
            <div className="sf-quotas-section-group" data-testid="quotas-section-healthy">
              <div className="sf-quotas-section-head">
                <span className="sf-quotas-section-dot is-healthy" aria-hidden="true" />
                <span>运行正常</span>
                <span className="sf-quotas-section-count mono num">
                  {visibleHealthy.length + visibleOrphans.length}
                </span>
              </div>
              <div className="sf-quotas-bento-grid">
                {visibleHealthy.map(renderProviderEntry)}
                {visibleOrphans.map((og) => (
                  <QuotaOrphanProviderCard
                    key={`orphan:${og.key}`}
                    group={og}
                    targetHost={c.hostById.get(og.hostId)}
                    accountBusyKey={c.accountBusyKey}
                    poolExpanded={Boolean(poolToggledGroups[`orphan:${og.key}`])}
                    onTogglePool={() =>
                      setPoolToggledGroups((prev) => ({
                        ...prev,
                        [`orphan:${og.key}`]: !prev[`orphan:${og.key}`],
                      }))
                    }
                    onCaptureTarget={(targetHost, provider) => c.handleCaptureAccounts([targetHost], provider)}
                    switcherTray={
                      <QuotasAccountSwitcherTray
                        managedProvider={og.provider}
                        providerAccounts={og.accounts}
                        hostById={c.hostById}
                        usageHosts={c.usageHosts}
                        showHostBadge={c.showAccountHostChips}
                        countdownNowMs={c.countdownNowMs}
                        accountBusyKey={c.accountBusyKey}
                        pendingRemove={c.pendingRemove}
                        onSwitchAccount={c.handleSwitchAccount}
                        onRecoverAccount={c.handleRecoverAccount}
                        pausedAccountIds={getPausedAccountIds(c.autoSwitchPolicy, og.provider)}
                        onReloginAccount={c.handleReloginAccount}
                        onRenameAccount={c.handleRenameAccount}
                        onTogglePauseAutoSwitch={c.handleTogglePauseAutoSwitch}
                        onRequestRemove={c.setPendingRemove}
                        onConfirmRemove={c.handleConfirmRemoveAccount}
                        onCancelRemove={() => c.setPendingRemove(null)}
                      />
                    }
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="sf-quotas-empty" data-testid="quotas-empty-state">
          {c.onlineHosts.length === 0 ? (
            <>
              <Server size={20} className="sf-quotas-empty-ic" aria-hidden="true" />
              <div className="sf-quotas-empty-title">暂无在线设备</div>
              <PocketButton size="sm" variant="soft" onClick={handleOpenMachines}>
                <Server size={13} />
                <span>设备连接</span>
              </PocketButton>
            </>
          ) : c.loading && !c.anyLoaded ? (
            <>
              <RefreshCw size={18} className="sf-quotas-empty-ic spin" aria-hidden="true" />
              <div className="sf-quotas-empty-title">同步中…</div>
            </>
          ) : (
            <>
              <Gauge size={20} className="sf-quotas-empty-ic" aria-hidden="true" />
              <div className="sf-quotas-empty-title">暂无 OAuth 实时额度</div>
              <PocketButton size="sm" variant="soft" disabled={c.isBusy} onClick={c.handleRefreshAll}>
                <RefreshCw size={13} className={c.isBusy ? "spin" : ""} />
                <span>刷新</span>
              </PocketButton>
            </>
          )}
        </div>
      )}

      <SetHeading>已登记账号</SetHeading>
      {c.filtered.accounts.length > 0 ? (
        <div className="sf-quotas-ledger" data-testid="quotas-accounts-ledger">
          {partitionedAccounts.primary.map((acct: AggregatedSubscriptionAccount, idx: number) => {
            const hostScope = (acct.hostIds?.length ? acct.hostIds : acct.hostId ? [acct.hostId] : []).join(",");
            const rowKey = `${acct.id}|${acct.providerKey}|${acct.source}|${hostScope}|${acct.accountKey ?? ""}|${acct.workspaceKey ?? ""}|${acct.account ?? ""}|${idx}`;
            return <QuotasAccountLedgerRow key={rowKey} acct={acct} />;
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
                    const hostScope = (acct.hostIds?.length ? acct.hostIds : acct.hostId ? [acct.hostId] : []).join(",");
                    const rowKey = `folded|${acct.id}|${acct.providerKey}|${acct.source}|${hostScope}|${acct.accountKey ?? ""}|${acct.workspaceKey ?? ""}|${acct.account ?? ""}|${idx}`;
                    return <QuotasAccountLedgerRow key={rowKey} acct={acct} folded />;
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="sf-quotas-ledger-empty" data-testid="quotas-accounts-empty">
          {c.onlineHosts.length === 0 ? "暂无在线设备" : "暂未检测到已登录账号"}
        </div>
      )}

      <SetHeading>API 花费与分布</SetHeading>
      <SpendOverviewPanel
        usage={c.aggregatedUsage}
        window={c.usageWindow}
        onWindowChange={c.setUsageWindow}
      />

      <SetHeading>自动容灾与预警</SetHeading>
      <QuotasAutoRecoveryControls
        hosts={c.usageHosts}
        requestedLogin={c.requestedLogin}
        onClearRequestedLogin={() => c.setRequestedLogin(null)}
      />
      <SetRow title="低额度提醒" about="剩余低于阈值时提示">
        <PocketSwitch
          checked={c.alertsEnabled}
          onCheckedChange={setQuotaAlertsEnabled}
          label="启用低额度提醒"
        />
      </SetRow>
      {resolveQuotaAlertsDisclosure({ alertsEnabled: c.alertsEnabled }).showThresholdRow ? (
        <SetRow title="阈值" about="剩余比例">
          <PocketSelect
            size="sm"
            ariaLabel="低额度预警阈值"
            value={String(c.warnRemainingPct)}
            options={THRESHOLD_SELECT_OPTIONS}
            onValueChange={(v) => setQuotaAlertWarnPct(Number(v) as QuotaAlertWarnPct)}
          />
        </SetRow>
      ) : null}
    </div>
  );
}
