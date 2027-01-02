/**
 * Tab 2 (`账号与订阅`) for QuotasPane.
 * Consolidates all accounts across all devices strictly by provider family
 * (Antigravity / Codex / Claude) with truthful health indicators, per-device
 * chips, inline switch/relogin/rename/pause/remove actions, plus detected
 * non-managed credentials & API-key provider links.
 */

import { useMemo } from "react";
import {
  ArrowLeftRight,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  LogIn,
  ShieldCheck,
  UserPlus,
} from "lucide-react";
import {
  resolveModelBrand,
  type AggregatedSubscriptionAccount,
  type ManagedAccountProvider,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { AccountPoolSyncBar } from "./AccountPoolSyncBar";
import { ModelBrandIcon } from "../ModelBrandIcon";
import { PocketButton } from "../PocketUI";
import { QuotasAccountLedgerRow } from "../QuotasPoolSections";
import {
  QuotasAccountSwitcherTray,
  type PendingRemoveAccountItem,
} from "../QuotasAccountSwitcherTray";
import { computeSyncedHostNames } from "../../lib/accountPoolSyncClient";
import {
  getPausedAccountIds,
  type AutoAccountSwitchPolicy,
} from "../../lib/accountRecoveryClient";
import type { HostQuotaTarget } from "../../lib/hostQuotasStore";
import { resolveProviderPoolHealth } from "../../lib/quotaPoolHelpers";
import { formatAccountPoolSummary } from "./quotaPaneHelpers";

interface ManagedFamilyMeta {
  provider: ManagedAccountProvider;
  title: string;
  brand: string;
  subtitle: string;
}

const MANAGED_FAMILIES: readonly ManagedFamilyMeta[] = [
  { provider: "google", title: "Antigravity (Google)", brand: "gemini", subtitle: "Gemini / Antigravity OAuth" },
  { provider: "codex", title: "Codex (OpenAI)", brand: "openai", subtitle: "OpenAI CLI OAuth" },
  { provider: "claude", title: "Claude (Anthropic)", brand: "claude", subtitle: "Anthropic CLI OAuth" },
];

export interface QuotasAccountsTabProps {
  registeredAccounts: readonly RegisteredAccountView[];
  detectedPrimaryAccounts: readonly AggregatedSubscriptionAccount[];
  detectedFoldedAccounts: readonly AggregatedSubscriptionAccount[];
  foldedSummaryLabel: string;
  foldedAccountsOpen: boolean;
  onToggleFoldedAccounts: () => void;
  hostById: ReadonlyMap<string, HostQuotaTarget>;
  usageHosts: readonly HostQuotaTarget[];
  onlineHostCount: number;
  selectedHostId?: string;
  showHostBadge: boolean;
  countdownNowMs: number;
  warnRemainingPct: number;
  accountBusyKey: string | null;
  pendingRemove: PendingRemoveAccountItem | null;
  autoSwitchPolicy: AutoAccountSwitchPolicy;
  allRegisteredAccounts?: readonly RegisteredAccountView[];
  revealedEmails?: ReadonlyMap<string, string>;
  privacyMask?: boolean;
  duplicateSlotCount?: number;
  deduping?: boolean;
  syncingPool?: boolean;
  syncingProvider?: ManagedAccountProvider | null;
  onTogglePrivacyMask?: () => void;
  onDedupAll?: () => void;
  onSyncPool?: (provider?: ManagedAccountProvider) => void;
  onCaptureProvider: (provider: ManagedAccountProvider) => void;
  onAddProviderAccount: (provider: ManagedAccountProvider) => void;
  onSwitchAccount: (acct: RegisteredAccountView) => void;
  onRecoverAccount: (acct: RegisteredAccountView) => void;
  onReloginAccount: (acct: RegisteredAccountView) => void;
  onRenameAccount: (acct: RegisteredAccountView, nextLabel: string) => void;
  onTogglePauseAutoSwitch: (acct: RegisteredAccountView, paused: boolean) => void;
  onRequestRemove: (item: PendingRemoveAccountItem) => void;
  onConfirmRemove: () => void;
  onCancelRemove: () => void;
  onOpenApiProviders: () => void;
}

export function QuotasAccountsTab({
  registeredAccounts,
  detectedPrimaryAccounts,
  detectedFoldedAccounts,
  foldedSummaryLabel,
  foldedAccountsOpen,
  onToggleFoldedAccounts,
  hostById,
  usageHosts,
  onlineHostCount,
  selectedHostId,
  showHostBadge,
  countdownNowMs,
  warnRemainingPct,
  accountBusyKey,
  pendingRemove,
  autoSwitchPolicy,
  allRegisteredAccounts,
  revealedEmails,
  privacyMask = false,
  duplicateSlotCount = 0,
  deduping = false,
  syncingPool = false,
  syncingProvider = null,
  onTogglePrivacyMask,
  onDedupAll,
  onSyncPool,
  onCaptureProvider,
  onAddProviderAccount,
  onSwitchAccount,
  onRecoverAccount,
  onReloginAccount,
  onRenameAccount,
  onTogglePauseAutoSwitch,
  onRequestRemove,
  onConfirmRemove,
  onCancelRemove,
  onOpenApiProviders,
}: QuotasAccountsTabProps) {
  const familyGroups = useMemo(() => {
    return MANAGED_FAMILIES.map((meta) => {
      const accounts = registeredAccounts.filter((a) => a.provider === meta.provider);
      const distinctHosts = new Set(
        accounts.map((a) => (a.hostId || a.hostName || "").trim()).filter(Boolean),
      );
      const health = resolveProviderPoolHealth(accounts, {
        provider: meta.provider,
        hostId: selectedHostId,
        nowMs: countdownNowMs,
        warnPct: warnRemainingPct,
        pausedAccountIds: getPausedAccountIds(autoSwitchPolicy, meta.provider),
      });
      return {
        meta,
        accounts,
        hostCount: distinctHosts.size,
        health,
      };
    });
  }, [autoSwitchPolicy, countdownNowMs, registeredAccounts, selectedHostId, warnRemainingPct]);

  const poolAllAccounts = allRegisteredAccounts ?? registeredAccounts;
  const syncedAccountCount = useMemo(() => {
    const seen = new Set<string>();
    for (const acct of poolAllAccounts) {
      const info = computeSyncedHostNames(acct, poolAllAccounts, hostById);
      if (info.count > 1) {
        seen.add(`${acct.provider}:${acct.canonicalEmailHash || acct.accountKey || acct.id}`);
      }
    }
    return seen.size;
  }, [hostById, poolAllAccounts]);

  return (
    <div className="sf-quotas-tab-panel sf-accounts-tab" data-testid="quotas-accounts-tab">
      {onTogglePrivacyMask && onDedupAll && onSyncPool ? (
        <AccountPoolSyncBar
          onlineHostCount={onlineHostCount}
          syncedAccountCount={syncedAccountCount}
          duplicateSlotCount={duplicateSlotCount}
          privacyMask={privacyMask}
          deduping={deduping}
          syncingPool={syncingPool && !syncingProvider}
          hasAnyRevealedEmail={Boolean(revealedEmails && revealedEmails.size > 0)}
          onTogglePrivacyMask={onTogglePrivacyMask}
          onDedupAll={onDedupAll}
          onSyncPoolAll={() => onSyncPool()}
        />
      ) : null}

      <div className="sf-accounts-section-head">
        <div className="sf-accounts-section-title">托管多账号池</div>
        <span className="sf-accounts-isolation-hint">
          <ShieldCheck size={11.5} aria-hidden="true" />
          <span>{onlineHostCount > 1 ? "多设备端到端加密同步" : "本机加密保管 · 多设备可同步"}</span>
        </span>
      </div>

      <div className="sf-accounts-group-list">
        {familyGroups.map(({ meta, accounts, hostCount, health }) => {
          const brandId = resolveModelBrand(undefined, { provider: meta.brand, label: meta.title }) ?? undefined;
          const summary =
            accounts.length > 0
              ? formatAccountPoolSummary({
                  accountCount: accounts.length,
                  hostCount,
                  poolHealth: health,
                })
              : "暂未登记本机账号";

          return (
            <section
              key={meta.provider}
              className="sf-accounts-provider-card"
              data-testid="quotas-accounts-provider-group"
              data-provider-family={meta.provider}
            >
              <div className="sf-accounts-provider-head">
                <div className="sf-accounts-provider-brand">
                  <span className="sf-vendor-icon-chip is-lg" data-brand={brandId} aria-hidden="true">
                    <ModelBrandIcon provider={meta.brand} label={meta.title} size={20} />
                  </span>
                  <div className="sf-accounts-provider-copy">
                    <div className="sf-accounts-provider-title-row">
                      <span className="sf-accounts-provider-title">{meta.title}</span>
                      <span className="sf-quota-source-pill mono">{meta.provider}</span>
                    </div>
                    <div className="sf-accounts-provider-summary" data-testid={`quotas-accounts-summary-${meta.provider}`}>
                      {summary}
                    </div>
                  </div>
                </div>

                <div className="sf-accounts-provider-actions">
                  {onlineHostCount > 1 && accounts.length > 0 && onSyncPool ? (
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      disabled={syncingPool || deduping || accountBusyKey !== null}
                      data-testid={`quotas-accounts-sync-${meta.provider}`}
                      onClick={() => onSyncPool(meta.provider)}
                    >
                      <ArrowLeftRight size={12} className={syncingProvider === meta.provider ? "spin" : ""} />
                      <span>{syncingProvider === meta.provider ? "同步中…" : "同步设备"}</span>
                    </PocketButton>
                  ) : null}
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    disabled={usageHosts.length === 0 || accountBusyKey !== null}
                    data-testid={`quotas-accounts-capture-${meta.provider}`}
                    onClick={() => onCaptureProvider(meta.provider)}
                  >
                    <UserPlus size={12} />
                    <span>登记本机</span>
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    disabled={usageHosts.length === 0}
                    data-testid={`quotas-accounts-add-${meta.provider}`}
                    onClick={() => onAddProviderAccount(meta.provider)}
                  >
                    <LogIn size={12} />
                    <span>新增</span>
                  </PocketButton>
                </div>
              </div>

              {accounts.length > 0 ? (
                <QuotasAccountSwitcherTray
                  managedProvider={meta.provider}
                  providerAccounts={accounts}
                  hostById={hostById}
                  usageHosts={usageHosts}
                  showHostBadge={showHostBadge}
                  countdownNowMs={countdownNowMs}
                  warnRemainingPct={warnRemainingPct}
                  accountBusyKey={accountBusyKey}
                  pendingRemove={pendingRemove}
                  hideHeader
                  revealedEmails={revealedEmails}
                  privacyMask={privacyMask}
                  allRegisteredAccounts={poolAllAccounts}
                  pausedAccountIds={getPausedAccountIds(autoSwitchPolicy, meta.provider)}
                  recommendedAccountId={health.bestStandby?.id ?? null}
                  onSwitchAccount={onSwitchAccount}
                  onRecoverAccount={onRecoverAccount}
                  onReloginAccount={onReloginAccount}
                  onRenameAccount={onRenameAccount}
                  onTogglePauseAutoSwitch={onTogglePauseAutoSwitch}
                  onRequestRemove={onRequestRemove}
                  onConfirmRemove={onConfirmRemove}
                  onCancelRemove={onCancelRemove}
                />
              ) : (
                <div className="sf-accounts-provider-empty">
                  <span>{onlineHostCount === 0 ? "连接在线设备后可管理该厂商账号池" : "点击「登记本机」同步当前 CLI 登录，或点击「新增」免终端登录备用号"}</span>
                </div>
              )}
            </section>
          );
        })}
      </div>

      {/* Detected credentials & API-key subscriptions */}
      <div className="sf-accounts-section-head sf-accounts-section-detected">
        <div className="sf-accounts-section-title">已检测订阅与 API 凭据</div>
        <button
          type="button"
          className="sf-reg-all-providers-link"
          data-testid="quotas-accounts-open-api-providers"
          onClick={onOpenApiProviders}
        >
          <span>管理 API 服务商</span>
          <ArrowUpRight size={11.5} aria-hidden="true" />
        </button>
      </div>

      {detectedPrimaryAccounts.length > 0 || detectedFoldedAccounts.length > 0 ? (
        <div className="sf-quotas-ledger" data-testid="quotas-accounts-tab-ledger">
          {detectedPrimaryAccounts.map((acct, idx) => {
            const hostScope = (acct.hostIds?.length ? acct.hostIds : acct.hostId ? [acct.hostId] : []).join(",");
            return (
              <QuotasAccountLedgerRow
                key={`tab|${acct.id}|${acct.providerKey}|${acct.source}|${hostScope}|${acct.accountKey ?? ""}|${acct.workspaceKey ?? ""}|${acct.account ?? ""}|${idx}`}
                acct={acct}
              />
            );
          })}
          {detectedFoldedAccounts.length > 0 ? (
            <div className="sf-quotas-folded-drawer">
              <button
                type="button"
                className="sf-quotas-folded-toggle"
                aria-expanded={foldedAccountsOpen}
                onClick={onToggleFoldedAccounts}
              >
                <span className="sf-quotas-folded-toggle-left">
                  {foldedAccountsOpen ? (
                    <ChevronDown size={14} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} aria-hidden="true" />
                  )}
                  <span className="truncate">{foldedSummaryLabel}</span>
                </span>
                <span className="sf-quotas-folded-toggle-action">
                  {foldedAccountsOpen ? "收起" : "展开查看"}
                </span>
              </button>
              {foldedAccountsOpen ? (
                <div className="sf-quotas-folded-list">
                  {detectedFoldedAccounts.map((acct, idx) => {
                    const hostScope = (acct.hostIds?.length ? acct.hostIds : acct.hostId ? [acct.hostId] : []).join(",");
                    return (
                      <QuotasAccountLedgerRow
                        key={`tab-folded|${acct.id}|${acct.providerKey}|${acct.source}|${hostScope}|${acct.accountKey ?? ""}|${acct.workspaceKey ?? ""}|${acct.account ?? ""}|${idx}`}
                        acct={acct}
                        folded
                      />
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="sf-quotas-ledger-empty">
          {onlineHostCount === 0 ? "暂无在线设备" : "暂未检测到其他订阅或 API 凭据"}
        </div>
      )}
    </div>
  );
}
