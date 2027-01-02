import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, ExternalLink, X } from "lucide-react";
import type { ManagedAccountProvider, QuotaAlertItem, RegisteredAccountView } from "@herdr-pocket/protocol";
import { useToast } from "./PocketUI";
import {
  resolveAccountDisplayIdentity,
  revealOwnerAccountEmails,
  usePrivacyMask,
  useRevealedAccountEmails,
} from "../lib/accountPoolSyncClient";
import {
  classifyAccountRowVisualState,
  findQuotaStuckAgentsForProvider,
  formatResetEtaShort,
  formatShortAccountAlias,
  formatSwitchAndRecoverFeedback,
  switchAndRecoverAccount,
} from "../lib/accountRecoveryClient";
import { resolveManagedProviderForGroup } from "../lib/accountRegistryStore";
import type { HostQuotaTarget } from "../lib/hostQuotasStore";
import { allAgents, liveStore } from "../lib/store";
import { fmtPctClean } from "../lib/turnTelemetry";

export interface QuotaAlertSwitchPopoverProps {
  open: boolean;
  alerts: readonly QuotaAlertItem[];
  onlineHosts: readonly HostQuotaTarget[];
  registeredAccounts: readonly RegisteredAccountView[];
  onClose: () => void;
  onOpenSettings: () => void;
  onSwitchedSuccess: () => void;
}

const PROVIDER_LABELS: Record<ManagedAccountProvider, string> = {
  google: "Antigravity",
  codex: "Codex",
  claude: "Claude",
};

/**
 * Compact, cleanly aligned account-switcher popover anchored directly above the floating
 * corner `QuotaAlertDock` card so users can inspect & switch accounts in 1 click without
 * jumping into full Settings or pushing workspace topbars down.
 */
export const QuotaAlertSwitchPopover = memo(function QuotaAlertSwitchPopover({
  open,
  alerts,
  onlineHosts,
  registeredAccounts,
  onClose,
  onOpenSettings,
  onSwitchedSuccess,
}: QuotaAlertSwitchPopoverProps) {
  const toast = useToast();
  const agentsMap = liveStore.use((s) => s.agents);
  const revealedEmails = useRevealedAccountEmails();
  const privacyMask = usePrivacyMask();
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open && !privacyMask && onlineHosts.length > 0) {
      void revealOwnerAccountEmails(onlineHosts);
    }
  }, [onlineHosts, open, privacyMask]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target)) return;
      if ((target as Element).closest?.('[data-testid="quota-alert-dock"]')) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose, open]);

  const primaryAlert = alerts[0] ?? null;
  const managedProvider = useMemo<ManagedAccountProvider | null>(() => {
    for (const a of alerts) {
      const p = resolveManagedProviderForGroup(a.providerKey, a.source);
      if (p) return p;
    }
    return null;
  }, [alerts]);

  const targetHost = useMemo<HostQuotaTarget | null>(() => {
    if (!primaryAlert) return onlineHosts[0] ?? null;
    if (primaryAlert.hostId) {
      const found = onlineHosts.find((h) => h.id === primaryAlert.hostId);
      if (found) return found;
      return { id: primaryAlert.hostId, name: primaryAlert.hostName || primaryAlert.hostId };
    }
    return onlineHosts[0] ?? null;
  }, [onlineHosts, primaryAlert]);

  const accounts = useMemo(() => {
    if (!managedProvider) return [];
    const list = registeredAccounts.filter(
      (acct) => acct.provider === managedProvider && (!targetHost || !acct.hostId || acct.hostId === targetHost.id),
    );
    return [...list].sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      const pctA = typeof a.primaryRemainPct === "number" ? a.primaryRemainPct : -1;
      const pctB = typeof b.primaryRemainPct === "number" ? b.primaryRemainPct : -1;
      return pctB - pctA;
    });
  }, [managedProvider, registeredAccounts, targetHost]);

  const flatAgents = useMemo(() => allAgents(agentsMap), [agentsMap]);
  const stuckCount = useMemo(
    () => (managedProvider ? findQuotaStuckAgentsForProvider(flatAgents, managedProvider, targetHost?.id).length : 0),
    [flatAgents, managedProvider, targetHost?.id],
  );

  const handleSwitch = useCallback(
    async (acct: RegisteredAccountView) => {
      const host =
        (acct.hostId ? onlineHosts.find((h) => h.id === acct.hostId) : undefined) ??
        targetHost;
      if (!host || switchingKey) return;
      const rowKey = `${host.id}:${acct.id}`;
      setSwitchingKey(rowKey);
      try {
        const res = await switchAndRecoverAccount(host, {
          provider: acct.provider,
          accountId: acct.id,
          recoverStuck: true,
          scope: "stuck_and_idle",
          autoContinue: true,
          trigger: "manual",
        });
        const fb = formatSwitchAndRecoverFeedback(res);
        toast(fb.text, fb.tone === "error");
        if (res.ok && res.verifiedLiveIdentity !== false && res.keychainAclBlocked !== true) {
          onSwitchedSuccess();
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : "切换账号失败", true);
      } finally {
        setSwitchingKey(null);
      }
    },
    [onSwitchedSuccess, onlineHosts, stuckCount, switchingKey, targetHost, toast],
  );

  if (!open || !primaryAlert) return null;

  const nowMs = Date.now();
  const providerTitle = managedProvider ? PROVIDER_LABELS[managedProvider] : primaryAlert.providerTitle;
  const subText = targetHost
    ? `${targetHost.name}${stuckCount > 0 ? ` · ${stuckCount} 个任务待续跑` : ""}`
    : "按本次重置周期去重记忆";

  return (
    <div
      ref={popRef}
      className="pk-quota-switch-popover"
      data-testid="quota-alert-switch-popover"
      role="dialog"
      aria-label={`${providerTitle} 账号切换`}
    >
      <div className="pk-quota-switch-head">
        <div className="pk-quota-switch-title-wrap">
          <div className="pk-quota-switch-title truncate">{providerTitle} · 快速换号</div>
          <div className="pk-quota-switch-sub truncate">{subText}</div>
        </div>
        <button
          type="button"
          className="pk-quota-alert-close"
          data-testid="quota-alert-popover-close-btn"
          aria-label="收起换号面板"
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>

      <div className="pk-quota-switch-body">
        {accounts.length > 0 ? (
          accounts.map((acct) => {
            const state = classifyAccountRowVisualState(acct, nowMs);
            const identity = resolveAccountDisplayIdentity(acct, revealedEmails, privacyMask);
            const alias = identity.isRevealed
              ? identity.primaryText
              : formatShortAccountAlias(acct, identity.primaryText);
            const pctText =
              typeof acct.primaryRemainPct === "number"
                ? `剩 ${fmtPctClean(acct.primaryRemainPct)}`
                : state === "expired"
                  ? "需重新登录"
                  : "待检测";
            const resetEta = acct.primaryResetAt ? formatResetEtaShort(acct.primaryResetAt, nowMs) : "";
            const detailParts = [pctText];
            if (identity.identityHint) detailParts.push(identity.identityHint);
            if (resetEta) detailParts.push(resetEta);
            const detail = detailParts.join(" · ");
            const rowKey = `${acct.hostId ?? targetHost?.id ?? ""}:${acct.id}`;
            const isBusy = switchingKey === rowKey;
            const canSwitch = !acct.isActive && state !== "expired";

            return (
              <div
                key={rowKey}
                className={`pk-quota-switch-row is-${state}${acct.isActive ? " is-active" : ""}`}
                data-testid="quota-alert-switch-row"
              >
                <span className={`pk-quota-switch-dot is-${state}`} aria-hidden="true" />
                <div className="pk-quota-switch-meta">
                  <div className="pk-quota-switch-alias truncate" title={identity.primaryText || alias}>
                    {alias}
                  </div>
                  <div className="pk-quota-switch-detail mono truncate">{detail}</div>
                </div>
                {acct.isActive ? (
                  <span className="pk-quota-switch-current">当前账号</span>
                ) : (
                  <button
                    type="button"
                    className={`pk-quota-switch-act${state === "standby" ? " is-primary" : ""}`}
                    data-testid="quota-alert-switch-row-btn"
                    disabled={!canSwitch || Boolean(switchingKey)}
                    onClick={() => void handleSwitch(acct)}
                  >
                    <ArrowLeftRight size={11} aria-hidden="true" />
                    <span>{isBusy ? "切换中…" : stuckCount > 0 ? "切换续跑" : "切换"}</span>
                  </button>
                )}
              </div>
            );
          })
        ) : (
          <div className="pk-quota-switch-empty">
            当前主机尚未纳管备用 {providerTitle} 账号，可在额度中心绑定多账号实现一键换号续跑。
          </div>
        )}
      </div>

      <div className="pk-quota-switch-foot">
        <span className="pk-quota-switch-sub truncate">
          {primaryAlert.resetText ? `重置：${primaryAlert.resetText}` : "关闭后本周期不再重复提醒"}
        </span>
        <button
          type="button"
          className="pk-quota-switch-link"
          data-testid="quota-alert-open-settings-btn"
          onClick={onOpenSettings}
        >
          <span>额度中心</span>
          <ExternalLink size={11} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
});
