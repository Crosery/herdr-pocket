import { ArrowLeftRight, Clock, Monitor, RefreshCw, Trash2 } from "lucide-react";
import type { ManagedAccountProvider, RegisteredAccountView } from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketIconButton } from "./PocketUI";
import type { HostQuotaTarget } from "../lib/hostQuotasStore";
import {
  resolveRegisteredAccountDisplayState,
  resolveStrictAccountHost,
} from "../lib/quotaPresentationHelpers";

export interface PendingRemoveAccountItem {
  host: HostQuotaTarget;
  account: RegisteredAccountView;
}

export interface QuotasAccountSwitcherTrayProps {
  managedProvider: ManagedAccountProvider;
  providerAccounts: readonly RegisteredAccountView[];
  hostById: ReadonlyMap<string, HostQuotaTarget>;
  usageHosts: readonly HostQuotaTarget[];
  showHostBadge: boolean;
  countdownNowMs: number;
  accountBusyKey: string | null;
  pendingRemove: PendingRemoveAccountItem | null;
  onSwitchAccount: (acct: RegisteredAccountView) => void;
  onRecoverAccount: (acct: RegisteredAccountView) => void;
  onRequestRemove: (item: PendingRemoveAccountItem) => void;
  onConfirmRemove: () => void;
  onCancelRemove: () => void;
  renderRemoveConfirm?: (acct: RegisteredAccountView) => React.ReactNode;
  renderSwitchButton?: (ctx: {
    acct: RegisteredAccountView;
    isSwitching: boolean;
    disabled: boolean;
    onClick: () => void;
  }) => React.ReactNode;
}

/**
 * Reusable zero-CLI per-provider local account switcher tray with explicit per-device
 * ownership chips, 401/429 circuit-breaker recovery actions, and inline remove confirmation.
 */
export function QuotasAccountSwitcherTray({
  managedProvider,
  providerAccounts,
  hostById,
  usageHosts,
  showHostBadge,
  countdownNowMs,
  accountBusyKey,
  pendingRemove,
  onSwitchAccount,
  onRecoverAccount,
  onRequestRemove,
  onConfirmRemove,
  onCancelRemove,
  renderRemoveConfirm,
  renderSwitchButton,
}: QuotasAccountSwitcherTrayProps) {
  if (providerAccounts.length === 0) return null;

  return (
    <div
      className="sf-quota-switcher"
      data-testid="quotas-account-switcher"
      data-managed-provider={managedProvider}
    >
      <div className="sf-quota-switcher-head">
        <span className="sf-quota-switcher-title">
          本机账号切换（{providerAccounts.length}）
        </span>
        <span className="sf-quota-switcher-hint">凭据仅存本机 · 按设备隔离</span>
      </div>
      <div className="sf-quota-switcher-list">
        {providerAccounts.map((acct) => {
          const display = resolveRegisteredAccountDisplayState(acct, countdownNowMs);
          const isSwitchingThis =
            accountBusyKey === `switch:${acct.hostId ?? ""}:${acct.provider}:${acct.id}`;
          const isProbingThis =
            accountBusyKey === `probe:${acct.hostId ?? ""}:${acct.provider}`;
          const targetHost = resolveStrictAccountHost(acct, hostById, usageHosts);
          const isPendingRemoveRow = Boolean(
            pendingRemove &&
              pendingRemove.account.id === acct.id &&
              pendingRemove.account.provider === acct.provider &&
              (!targetHost || pendingRemove.host.id === targetHost.id),
          );
          const displayHostName = acct.hostName || targetHost?.name || "";

          return (
            <div
              key={`${acct.hostId ?? ""}:${acct.id}`}
              className={`sf-quota-switcher-row${acct.isActive ? " is-active" : ""}${isPendingRemoveRow ? " is-confirming-remove" : ""}`}
              data-testid="quotas-switch-account-row"
              data-active={acct.isActive ? "true" : "false"}
              data-host-id={acct.hostId ?? ""}
            >
              {isPendingRemoveRow ? (
                renderRemoveConfirm ? (
                  renderRemoveConfirm(acct)
                ) : (
                  <div
                    className="sf-quota-inline-remove"
                    data-testid="quotas-inline-remove-confirm"
                    role="status"
                  >
                    <div className="sf-quota-inline-remove-copy">
                      <span className="sf-quota-inline-remove-title truncate">
                        确认移除本机登记「{acct.label}」？
                      </span>
                      <span className="sf-quota-inline-remove-sub truncate">
                        {acct.isActive
                          ? "仅删除快速切换快照，不注销当前 CLI 登录"
                          : "后续可随时重新登录后再次登记"}
                      </span>
                    </div>
                    <div className="sf-quota-inline-remove-actions">
                      <PocketButton
                        size="sm"
                        variant="danger"
                        data-testid="quotas-confirm-remove-btn"
                        disabled={accountBusyKey !== null}
                        onClick={onConfirmRemove}
                      >
                        确认移除
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        data-testid="quotas-cancel-remove-btn"
                        onClick={onCancelRemove}
                      >
                        取消
                      </PocketButton>
                    </div>
                  </div>
                )
              ) : (
                <>
                  <div className="sf-quota-switcher-info">
                    <div className="sf-quota-switcher-main">
                      {acct.isActive ? (
                        <PocketBadge tone="mint">当前</PocketBadge>
                      ) : (
                        <PocketBadge tone="neutral">待命</PocketBadge>
                      )}
                      {showHostBadge && displayHostName ? (
                        <span
                          className="sf-quota-host-chip"
                          data-testid="quotas-account-host-chip"
                          title={`归属设备：${displayHostName}`}
                        >
                          <Monitor size={11} aria-hidden="true" />
                          <span className="truncate">{displayHostName}</span>
                        </span>
                      ) : null}
                      <span className="sf-quota-switcher-label truncate" title={acct.label}>
                        {acct.label}
                      </span>
                      {acct.maskedEmail && acct.maskedEmail !== acct.label ? (
                        <span className="sf-quota-meta-pill mono truncate" title={acct.maskedEmail}>
                          {acct.maskedEmail}
                        </span>
                      ) : null}
                      {acct.plan ? (
                        <span className="sf-quota-plan-pill">{acct.plan}</span>
                      ) : null}
                    </div>
                    <div className="sf-quota-switcher-sub">
                      <PocketBadge tone={display.badgeTone} className="mono num">
                        {display.badgeLabel}
                      </PocketBadge>
                      {display.resetCountdownLabel ? (
                        <span className="sf-quota-switcher-countdown mono">
                          <Clock size={11} aria-hidden="true" />
                          <span>{display.resetCountdownLabel}</span>
                        </span>
                      ) : null}
                      {acct.statusNote ? (
                        <span className="sf-quota-switcher-note truncate" title={acct.statusNote}>
                          {acct.statusNote}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="sf-quota-switcher-actions">
                    {display.needsRecovery && targetHost ? (
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        data-testid="quotas-recover-account-btn"
                        disabled={accountBusyKey !== null}
                        onClick={() => onRecoverAccount(acct)}
                      >
                        <RefreshCw size={12} className={isProbingThis ? "spin" : ""} />
                        <span>{isProbingThis ? "检测中…" : display.recoveryLabel}</span>
                      </PocketButton>
                    ) : null}
                    {!acct.isActive ? (
                      renderSwitchButton ? (
                        renderSwitchButton({
                          acct,
                          isSwitching: isSwitchingThis,
                          disabled: !acct.switchable || !targetHost || accountBusyKey !== null,
                          onClick: () => onSwitchAccount(acct),
                        })
                      ) : (
                        <PocketButton
                          size="sm"
                          variant="soft"
                          data-testid="quotas-switch-account-btn"
                          disabled={!acct.switchable || !targetHost || accountBusyKey !== null}
                          onClick={() => onSwitchAccount(acct)}
                        >
                          {isSwitchingThis ? (
                            <RefreshCw size={12} className="spin" />
                          ) : (
                            <ArrowLeftRight size={12} />
                          )}
                          <span>{isSwitchingThis ? "切换中…" : "切换"}</span>
                        </PocketButton>
                      )
                    ) : null}
                    {targetHost ? (
                      <PocketIconButton
                        size="sm"
                        tooltip="移除本地登记"
                        aria-label={`移除 ${acct.label}`}
                        data-testid="quotas-remove-account-btn"
                        disabled={accountBusyKey !== null}
                        onClick={() => onRequestRemove({ host: targetHost, account: acct })}
                      >
                        <Trash2 size={13} />
                      </PocketIconButton>
                    ) : null}
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
