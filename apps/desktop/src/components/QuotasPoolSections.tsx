/**
 * Cohesive sub-components for QuotasPane:
 * - QuotasToolbarLoginTray (unified zero-terminal new-account registration tray)
 * - QuotasProviderQuickSwitchBar (1-click switch to highest-remaining standby + recover stuck)
 * - QuotasAccountLedgerRow (shared primary & folded subscription account row)
 */

import {
  AlertTriangle,
  ArrowLeftRight,
  Info,
  LogIn,
  Monitor,
  RotateCcw,
  X,
  Zap,
} from "lucide-react";
import {
  resolveModelBrand,
  type AggregatedSubscriptionAccount,
  type HostSubscriptionAccountStatus,
  type ManagedAccountProvider,
  type QuotaAlertSeverity,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { AccountInlineLoginCard, MANAGED_PROVIDER_DISPLAY_NAMES } from "./AccountInlineLoginCard";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PocketBadge, PocketButton, PocketIconButton } from "./PocketUI";
import { resolveAccountDisplayIdentity } from "../lib/accountPoolSyncClient";
import { formatShortAccountAlias } from "../lib/accountRecoveryClient";
import type { HostQuotaTarget } from "../lib/hostQuotasStore";
import { fmtPctClean } from "../lib/turnTelemetry";

const TOOLBAR_LOGIN_PROVIDERS: readonly ManagedAccountProvider[] = ["google", "codex", "claude"];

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

export function QuotasToolbarLoginTray({
  host,
  selectedProvider,
  onSelectProvider,
  onClose,
}: {
  host: HostQuotaTarget;
  selectedProvider: ManagedAccountProvider | null;
  onSelectProvider: (provider: ManagedAccountProvider | null) => void;
  onClose: () => void;
}) {
  return (
    <div className="sf-quota-toolbar-login-tray" data-testid="quotas-toolbar-login-tray">
      <div className="sf-quota-toolbar-login-head">
        <span>选择提供商免终端登录（写入「{host.name}」本机凭据库）</span>
        <PocketIconButton size="sm" aria-label="关闭新增账号面板" onClick={onClose}>
          <X size={13} />
        </PocketIconButton>
      </div>
      {!selectedProvider ? (
        <div className="sf-quota-toolbar-login-providers">
          {TOOLBAR_LOGIN_PROVIDERS.map((p) => (
            <PocketButton
              key={p}
              size="sm"
              variant="soft"
              data-testid={`quotas-toolbar-login-${p}`}
              onClick={() => onSelectProvider(p)}
            >
              <LogIn size={12} />
              <span>{MANAGED_PROVIDER_DISPLAY_NAMES[p]}</span>
            </PocketButton>
          ))}
        </div>
      ) : (
        <AccountInlineLoginCard
          host={host}
          provider={selectedProvider}
          onCancel={() => onSelectProvider(null)}
          onCompleted={onClose}
        />
      )}
    </div>
  );
}

export function QuotasProviderQuickSwitchBar({
  alertSeverity,
  bestStandby,
  bestStandbyRemainPct,
  crossHostOriginName = null,
  revealedEmails,
  privacyMask = false,
  stuckCount,
  disabled,
  canRecover,
  onSwitchBest,
  onRecoverStuck,
}: {
  alertSeverity?: QuotaAlertSeverity | null;
  bestStandby: RegisteredAccountView | null;
  bestStandbyRemainPct: number | null;
  crossHostOriginName?: string | null;
  revealedEmails?: ReadonlyMap<string, string>;
  privacyMask?: boolean;
  stuckCount: number;
  disabled: boolean;
  canRecover: boolean;
  onSwitchBest: () => void;
  onRecoverStuck: () => void;
}) {
  const isUrgent = alertSeverity === "exhausted" || alertSeverity === "critical";
  const standbyIdentity = bestStandby && revealedEmails
    ? resolveAccountDisplayIdentity(bestStandby, revealedEmails, privacyMask)
    : null;
  const standbyLabel = bestStandby
    ? formatShortAccountAlias(bestStandby, standbyIdentity?.secondaryEmail || standbyIdentity?.primaryText)
    : "";
  const switchBtnLabel = crossHostOriginName
    ? (stuckCount > 0 ? "同步并续跑" : "同步并切换")
    : (stuckCount > 0 ? "切换并续跑" : "切至备用");
  return (
    <div
      className={`sf-quota-quick-action-bar${isUrgent ? " is-urgent" : ""}`}
      data-testid="quotas-quick-switch-best-bar"
    >
      <div className="sf-quota-quick-action-copy">
        <Zap size={13} className="sf-quota-quick-action-ic" aria-hidden="true" />
        {bestStandby ? (
          <>
            <span
              className="sf-quota-standby-alias truncate"
              title={`备用高额账号：${standbyIdentity?.primaryText || bestStandby.maskedEmail || bestStandby.label}`}
            >
              备用：{standbyLabel}
            </span>
            {crossHostOriginName ? (
              <span
                className="sf-account-synced-chip"
                data-testid="quotas-standby-cross-host-badge"
                title={`将通过端到端加密从「${crossHostOriginName}」拉取该备用凭据后立即切换`}
              >
                来自 {crossHostOriginName}
              </span>
            ) : null}
            {bestStandbyRemainPct !== null ? (
              <span
                className="sf-quota-standby-pct mono num"
                data-testid="quotas-standby-remain-pill"
              >
                剩 {fmtPctClean(bestStandbyRemainPct)}
              </span>
            ) : null}
          </>
        ) : (
          <span className="truncate">当前有 {stuckCount} 个额度受阻会话</span>
        )}
      </div>
      <div className="sf-quota-quick-action-btns">
        {bestStandby ? (
          <PocketButton
            size="sm"
            variant={alertSeverity ? "primary" : "soft"}
            data-testid="quotas-quick-switch-best-btn"
            disabled={disabled}
            onClick={onSwitchBest}
          >
            <ArrowLeftRight size={12} />
            <span>{switchBtnLabel}</span>
          </PocketButton>
        ) : null}
        {stuckCount > 0 && canRecover ? (
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="quotas-card-recover-stuck-btn"
            disabled={disabled}
            onClick={onRecoverStuck}
          >
            <RotateCcw size={12} />
            <span>重拉受阻会话 ({stuckCount})</span>
          </PocketButton>
        ) : null}
      </div>
    </div>
  );
}

export function QuotasAccountLedgerRow({
  acct,
  folded = false,
}: {
  acct: AggregatedSubscriptionAccount;
  folded?: boolean;
}) {
  const statusMeta = accountStatusMeta(acct.status);
  const noteToneClass =
    acct.status === "expired"
      ? " is-expired"
      : acct.status === "needs_cli_upgrade" || acct.status === "error"
        ? " is-warn"
        : "";
  const isAlertNote =
    acct.status === "expired" || acct.status === "needs_cli_upgrade" || acct.status === "error";

  return (
    <div
      className={`sf-quota-account-row status-${acct.status}`}
      data-testid={folded ? "quotas-folded-account-row" : "quotas-account-row"}
    >
      <div className="sf-quota-account-top">
        <div className="sf-quota-account-brand">
          <span
            className="sf-vendor-icon-chip is-sm"
            data-brand={resolveModelBrand(undefined, { provider: acct.brandProvider, label: acct.providerTitle }) ?? undefined}
            aria-hidden="true"
          >
            <ModelBrandIcon provider={acct.brandProvider} label={acct.providerTitle} size={14} />
          </span>
          <span className="sf-quota-account-title truncate">{acct.providerTitle}</span>
          {acct.source ? <span className="sf-quota-source-pill mono">{acct.source}</span> : null}
          {acct.plan ? <span className="sf-quota-plan-pill">{acct.plan}</span> : null}
        </div>
        <div className="sf-quota-account-right">
          {!folded && acct.balanceText ? (
            <span className="sf-quota-balance-pill mono truncate" title={acct.balanceText}>
              {acct.balanceText}
            </span>
          ) : null}
          <PocketBadge tone={statusMeta.tone}>{statusMeta.label}</PocketBadge>
        </div>
      </div>

      <div className="sf-quota-account-meta">
        {acct.account ? (
          <span className="sf-quota-meta-sub mono truncate" title={acct.account}>
            {acct.account}
          </span>
        ) : null}
        {!folded && acct.quotaCount > 0 ? (
          <span className="sf-quota-account-count mono num">{acct.quotaCount} 个额度窗口</span>
        ) : null}
        {acct.hostNames.map((hostName, hostIdx) => (
          <span key={`${hostName}:${hostIdx}`} className="sf-quota-host-summary" title={`已登记设备：${hostName}`}>
            <Monitor size={10} aria-hidden="true" />
            <span className="truncate">{hostName}</span>
          </span>
        ))}
      </div>

      {acct.statusNote ? (
        <div className={`sf-quota-account-note${noteToneClass}`}>
          {isAlertNote ? <AlertTriangle size={13} aria-hidden="true" /> : <Info size={13} aria-hidden="true" />}
          <span>{acct.statusNote}</span>
        </div>
      ) : null}
    </div>
  );
}
