import { useMemo, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ArrowLeftRight, Check, Clock, LogIn, Monitor, MoreHorizontal, PauseCircle, Pencil, PlayCircle, RefreshCw, ShieldCheck, Sparkles, Trash2, X } from "lucide-react";
import type { ManagedAccountProvider, RegisteredAccountView } from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketIconButton, PocketInput } from "./PocketUI";
import type { HostQuotaTarget } from "../lib/hostQuotasStore";
import {
  classifyAccountHealthState,
  classifyAccountRowVisualState,
  type AccountHealthState,
} from "../lib/accountRecoveryClient";
import {
  computeSyncedHostNames,
  isAccountSlotDuplicate,
  resolveAccountDisplayIdentity,
} from "../lib/accountPoolSyncClient";
import { sortAccountsForPoolDisplay } from "../lib/quotaPoolHelpers";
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
  pausedAccountIds?: readonly string[];
  recommendedAccountId?: string | null;
  warnRemainingPct?: number;
  hideHeader?: boolean;
  revealedEmails?: ReadonlyMap<string, string>;
  privacyMask?: boolean;
  allRegisteredAccounts?: readonly RegisteredAccountView[];
  onSwitchAccount: (acct: RegisteredAccountView) => void;
  onRecoverAccount: (acct: RegisteredAccountView) => void;
  onReloginAccount?: (acct: RegisteredAccountView) => void;
  onRenameAccount?: (acct: RegisteredAccountView, nextLabel: string) => void;
  onTogglePauseAutoSwitch?: (acct: RegisteredAccountView, paused: boolean) => void;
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
 * Zero-CLI per-provider local account switcher tray with 4-state alignment,
 * expired inline re-login, per-row `⋯` menu (rename / pause auto-switch / remove),
 * and inline remove confirmation.
 */
function accountHealthDotTitle(state: AccountHealthState): string {
  switch (state) {
    case "healthy":
      return "额度充足";
    case "low":
      return "额度偏低";
    case "exhausted":
      return "已用完";
    case "cooldown":
      return "冷却中";
    case "expired":
      return "已过期";
    case "signed_out":
      return "未登录";
    case "unknown":
    default:
      return "待检测";
  }
}

export function QuotasAccountSwitcherTray({
  managedProvider,
  providerAccounts,
  hostById,
  usageHosts,
  showHostBadge,
  countdownNowMs,
  accountBusyKey,
  pendingRemove,
  pausedAccountIds = [],
  recommendedAccountId = null,
  warnRemainingPct,
  hideHeader = false,
  revealedEmails,
  privacyMask = false,
  allRegisteredAccounts,
  onSwitchAccount,
  onRecoverAccount,
  onReloginAccount,
  onRenameAccount,
  onTogglePauseAutoSwitch,
  onRequestRemove,
  onConfirmRemove,
  onCancelRemove,
  renderRemoveConfirm,
  renderSwitchButton,
}: QuotasAccountSwitcherTrayProps) {
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const pausedSet = useMemo(() => new Set(pausedAccountIds), [pausedAccountIds]);
  const orderedAccounts = useMemo(
    () => sortAccountsForPoolDisplay(providerAccounts, countdownNowMs),
    [countdownNowMs, providerAccounts],
  );

  const emptyRevealedMap = useMemo(() => new Map<string, string>(), []);
  const activeRevealedMap = revealedEmails ?? emptyRevealedMap;
  const poolScopeAccounts = allRegisteredAccounts ?? providerAccounts;

  if (orderedAccounts.length === 0) return null;

  const commitRename = (acct: RegisteredAccountView) => {
    const clean = renameDraft.trim();
    setRenamingKey(null);
    if (clean && clean !== acct.label) {
      onRenameAccount?.(acct, clean);
    }
  };

  return (
    <div
      className="sf-quota-switcher"
      data-testid="quotas-account-switcher"
      data-managed-provider={managedProvider}
    >
      {!hideHeader ? (
        <div className="sf-quota-switcher-head">
          <span className="sf-quota-switcher-title">账号列表</span>
          <span className="sf-quota-switcher-hint" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <ShieldCheck size={10.5} aria-hidden="true" />
            <span>{usageHosts.length > 1 ? "支持端到端跨设备同步" : "本机凭据库 · 多设备可同步"}</span>
          </span>
        </div>
      ) : null}
      <div className="sf-quota-switcher-list">
        {orderedAccounts.map((acct) => {
          const rowKey = `${acct.hostId ?? ""}:${acct.id}`;
          const display = resolveRegisteredAccountDisplayState(acct, countdownNowMs);
          const visualState = classifyAccountRowVisualState(acct, countdownNowMs);
          const healthState = classifyAccountHealthState(acct, countdownNowMs, warnRemainingPct);
          const healthLabel = accountHealthDotTitle(healthState);
          const isAuthInvalid = healthState === "expired" || healthState === "signed_out";
          const isPausedAuto = pausedSet.has(acct.id);
          const isSwitchingThis = accountBusyKey === `switch:${acct.hostId ?? ""}:${acct.provider}:${acct.id}`;
          const isProbingThis = accountBusyKey === `probe:${acct.hostId ?? ""}:${acct.provider}`;
          const targetHost = resolveStrictAccountHost(acct, hostById, usageHosts);
          const isPendingRemoveRow = Boolean(
            pendingRemove &&
              pendingRemove.account.id === acct.id &&
              pendingRemove.account.provider === acct.provider &&
              (!targetHost || pendingRemove.host.id === targetHost.id),
          );
          const isRenamingThis = renamingKey === rowKey;
          const displayHostName = acct.hostName || targetHost?.name || "";
          const identity = resolveAccountDisplayIdentity(acct, activeRevealedMap, privacyMask);
          const isDuplicate = isAccountSlotDuplicate(acct, poolScopeAccounts);
          const syncedInfo = computeSyncedHostNames(acct, poolScopeAccounts, hostById);

          return (
            <div
              key={rowKey}
              className={`sf-quota-switcher-row is-state-${visualState} is-health-${healthState}${acct.isActive ? " is-active" : ""}${isPendingRemoveRow ? " is-confirming-remove" : ""}`}
              data-testid="quotas-switch-account-row"
              data-active={acct.isActive ? "true" : "false"}
              data-row-state={visualState}
              data-health-state={healthState}
              data-host-id={acct.hostId ?? ""}
            >
              {isPendingRemoveRow ? (
                renderRemoveConfirm ? (
                  renderRemoveConfirm(acct)
                ) : (
                  <div className="sf-quota-inline-remove" data-testid="quotas-inline-remove-confirm" role="status">
                    <div className="sf-quota-inline-remove-copy">
                      <span className="sf-quota-inline-remove-title truncate">确认移除本机登记「{acct.label}」？</span>
                      <span className="sf-quota-inline-remove-sub truncate">
                        {acct.isActive ? "仅删除快速切换快照，不注销当前 CLI 登录" : "后续可随时重新登录后再次登记"}
                      </span>
                    </div>
                    <div className="sf-quota-inline-remove-actions">
                      <PocketButton size="sm" variant="danger" data-testid="quotas-confirm-remove-btn" disabled={accountBusyKey !== null} onClick={onConfirmRemove}>确认移除</PocketButton>
                      <PocketButton size="sm" variant="ghost" data-testid="quotas-cancel-remove-btn" onClick={onCancelRemove}>取消</PocketButton>
                    </div>
                  </div>
                )
              ) : (
                <>
                  <div className="sf-quota-switcher-info">
                    <div className="sf-quota-switcher-main">
                      <span
                        className={`sf-quota-state-dot is-health-${healthState}`}
                        data-testid="quotas-account-health-dot"
                        data-health={healthState}
                        title={healthLabel}
                        aria-label={healthLabel}
                      />
                      {acct.isActive ? (
                        <span className="sf-quota-current-pill" data-testid="quotas-account-active-pill">
                          当前
                        </span>
                      ) : null}
                      {showHostBadge && displayHostName ? (
                        <span className="sf-quota-host-summary" data-testid="quotas-account-host-chip" title={`归属设备：${displayHostName}`}>
                          <Monitor size={10} aria-hidden="true" />
                          <span className="truncate">{displayHostName}</span>
                        </span>
                      ) : null}
                      {isRenamingThis ? (
                        <div className="sf-quota-rename-inline" data-testid="quotas-rename-inline">
                          <PocketInput
                            value={renameDraft}
                            aria-label="修改账号别名"
                            autoFocus
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") { e.preventDefault(); commitRename(acct); }
                              else if (e.key === "Escape") { e.preventDefault(); setRenamingKey(null); }
                            }}
                          />
                          <PocketIconButton size="sm" aria-label="保存别名" onClick={() => commitRename(acct)}><Check size={12} /></PocketIconButton>
                          <PocketIconButton size="sm" aria-label="取消重命名" onClick={() => setRenamingKey(null)}><X size={12} /></PocketIconButton>
                        </div>
                      ) : (
                        <span
                          className={`sf-quota-switcher-label truncate${identity.isRevealed ? " is-revealed-email" : ""}`}
                          data-testid="quotas-account-display-name"
                          data-revealed={identity.isRevealed ? "true" : "false"}
                          title={identity.primaryText}
                        >
                          {identity.primaryText}
                        </span>
                      )}
                      {identity.secondaryEmail ? (
                        <span className="sf-quota-meta-sub mono truncate" title={identity.secondaryEmail}>
                          {identity.secondaryEmail}
                        </span>
                      ) : null}
                      {identity.identityHint ? (
                        <span
                          className="sf-account-hint-chip mono"
                          data-testid="quotas-account-identity-hint"
                          title={`同掩码账号区分标识：${identity.identityHint}`}
                        >
                          {identity.identityHint}
                        </span>
                      ) : null}
                      {isDuplicate ? (
                        <span
                          className="sf-account-dup-badge"
                          data-testid="quotas-account-duplicate-badge"
                          title="检测到同邮箱重复账号槽位，可在顶部一键合并"
                        >
                          重复
                        </span>
                      ) : null}
                      {syncedInfo.count > 1 ? (
                        <span
                          className="sf-account-synced-chip"
                          data-testid="quotas-account-synced-badge"
                          title={`已同步设备：${syncedInfo.hostNames.join("、")}`}
                        >
                          已同步至 {syncedInfo.count} 台电脑
                        </span>
                      ) : null}
                      {acct.plan ? <span className="sf-quota-plan-text">{acct.plan}</span> : null}
                      {recommendedAccountId && acct.id === recommendedAccountId && !acct.isActive ? (
                        <PocketBadge tone="mint" data-testid="quotas-best-standby-badge">
                          <Sparkles size={10} aria-hidden="true" />
                          <span>最高余量</span>
                        </PocketBadge>
                      ) : null}
                      {isPausedAuto && !acct.isActive ? (
                        <span className="sf-quota-plan-text" data-testid="quotas-paused-auto-badge">已暂停自动切换</span>
                      ) : null}
                    </div>
                    <div className="sf-quota-switcher-sub">
                      {typeof acct.primaryRemainPct === "number" && Number.isFinite(acct.primaryRemainPct) ? (
                        <span className="sf-quota-row-mini-bar" aria-hidden="true">
                          <span
                            className={`sf-quota-row-mini-fill tone-${display.badgeTone}`}
                            style={{ width: `${Math.max(acct.primaryRemainPct > 0 ? 4 : 0, Math.min(100, acct.primaryRemainPct))}%` }}
                          />
                        </span>
                      ) : null}
                      <span className={`sf-quota-row-metric tone-${display.badgeTone} mono num`}>{display.badgeLabel}</span>
                      {display.resetCountdownLabel ? (
                        <span className="sf-quota-switcher-countdown mono">
                          <Clock size={10} aria-hidden="true" />
                          <span>{display.resetCountdownLabel}</span>
                        </span>
                      ) : null}
                      {acct.statusNote ? <span className="sf-quota-switcher-note truncate" title={acct.statusNote}>{acct.statusNote}</span> : null}
                    </div>
                  </div>

                  <div className="sf-quota-switcher-actions">
                    {isAuthInvalid && onReloginAccount && targetHost ? (
                      <PocketButton size="sm" variant="primary" data-testid="quotas-relogin-account-btn" onClick={() => onReloginAccount(acct)}>
                        <LogIn size={12} />
                        <span>重新登录</span>
                      </PocketButton>
                    ) : null}
                    {display.needsRecovery && !isAuthInvalid && targetHost ? (
                      <PocketButton size="sm" variant="ghost" data-testid="quotas-recover-account-btn" disabled={accountBusyKey !== null} onClick={() => onRecoverAccount(acct)}>
                        <RefreshCw size={12} className={isProbingThis ? "spin" : ""} />
                        <span>{isProbingThis ? "检测中…" : display.recoveryLabel}</span>
                      </PocketButton>
                    ) : null}
                    {acct.isActive ? (
                      !isAuthInvalid ? <span className="sf-quota-action-placeholder" aria-hidden="true" /> : null
                    ) : !isAuthInvalid ? (
                      renderSwitchButton ? (
                        renderSwitchButton({
                          acct,
                          isSwitching: isSwitchingThis,
                          disabled: !acct.switchable || !targetHost || accountBusyKey !== null,
                          onClick: () => onSwitchAccount(acct),
                        })
                      ) : (
                        <PocketButton size="sm" variant="soft" data-testid="quotas-switch-account-btn" disabled={!acct.switchable || !targetHost || accountBusyKey !== null} onClick={() => onSwitchAccount(acct)}>
                          {isSwitchingThis ? <RefreshCw size={12} /> : <ArrowLeftRight size={12} />}
                          <span>{isSwitchingThis ? "切换中…" : "切换"}</span>
                        </PocketButton>
                      )
                    ) : null}
                    {targetHost && (onRenameAccount || onTogglePauseAutoSwitch) ? (
                      <DropdownMenu.Root>
                        <DropdownMenu.Trigger asChild>
                          <button
                            type="button"
                            className="pk-icon-btn sm"
                            title="更多操作"
                            aria-label={`更多操作 ${acct.label}`}
                            data-testid="quotas-account-more-btn"
                          >
                            <MoreHorizontal size={13} />
                          </button>
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Portal>
                          <DropdownMenu.Content className="pk-dropdown-content qqs-more-menu" align="end" sideOffset={4}>
                            {onRenameAccount ? (
                              <DropdownMenu.Item className="qqs-more-item" data-testid="quotas-menu-rename" onSelect={() => { setRenameDraft(acct.label); setRenamingKey(rowKey); }}>
                                <Pencil size={12} /><span>重命名</span>
                              </DropdownMenu.Item>
                            ) : null}
                            {onTogglePauseAutoSwitch && !acct.isActive ? (
                              <DropdownMenu.Item className="qqs-more-item" data-testid="quotas-menu-toggle-pause" onSelect={() => onTogglePauseAutoSwitch(acct, !isPausedAuto)}>
                                {isPausedAuto ? <PlayCircle size={12} /> : <PauseCircle size={12} />}
                                <span>{isPausedAuto ? "恢复自动切入" : "暂停自动切入"}</span>
                              </DropdownMenu.Item>
                            ) : null}
                            <DropdownMenu.Item className="qqs-more-item is-danger" data-testid="quotas-remove-account-btn" disabled={accountBusyKey !== null} onSelect={() => onRequestRemove({ host: targetHost, account: acct })}>
                              <Trash2 size={12} /><span>移除本地登记</span>
                            </DropdownMenu.Item>
                          </DropdownMenu.Content>
                        </DropdownMenu.Portal>
                      </DropdownMenu.Root>
                    ) : targetHost ? (
                      <PocketIconButton size="sm" tooltip="移除本地登记" aria-label={`移除 ${acct.label}`} data-testid="quotas-remove-account-btn" disabled={accountBusyKey !== null} onClick={() => onRequestRemove({ host: targetHost, account: acct })}>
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
