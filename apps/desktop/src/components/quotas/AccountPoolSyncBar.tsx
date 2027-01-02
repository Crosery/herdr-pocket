/**
 * Shared Account Pool Sync & Privacy Control Bar + Truthful Switch Receipt Banner.
 *
 * Crisp neutral styling (zero forced pink, zero emoji, zero native controls).
 * Provides 1-click privacy mask toggle, duplicate slot detection & 1-click dedup,
 * zero-knowledge E2EE cross-host sync, and actionable post-switch restart prompt
 * when running sessions remain bound to the previous account.
 */

import {
  AlertTriangle,
  ArrowLeftRight,
  CopyMinus,
  Eye,
  EyeOff,
  RotateCcw,
  ShieldCheck,
  X,
} from "lucide-react";
import { PocketButton, PocketIconButton } from "../PocketUI";
import type { SwitchActionReceipt } from "../../lib/accountRecoveryClient";

export interface AccountPoolSyncBarProps {
  onlineHostCount: number;
  syncedAccountCount: number;
  duplicateSlotCount: number;
  privacyMask: boolean;
  deduping: boolean;
  syncingPool: boolean;
  hasAnyRevealedEmail: boolean;
  onTogglePrivacyMask: () => void;
  onDedupAll: () => void;
  onSyncPoolAll: () => void;
}

export function AccountPoolSyncBar({
  onlineHostCount,
  syncedAccountCount,
  duplicateSlotCount,
  privacyMask,
  deduping,
  syncingPool,
  hasAnyRevealedEmail,
  onTogglePrivacyMask,
  onDedupAll,
  onSyncPoolAll,
}: AccountPoolSyncBarProps) {
  const scopeLabel =
    onlineHostCount > 1
      ? syncedAccountCount > 0
        ? `${onlineHostCount} 台在线 · ${syncedAccountCount} 个账号已跨设备同步`
        : `${onlineHostCount} 台在线 · 支持端到端加密同步`
      : "仅 1 台在线 · 连入多台电脑后可端到端同步";

  return (
    <div className="sf-pool-sync-bar" data-testid="quotas-pool-sync-bar">
      <div className="sf-pool-sync-left">
        <span className="sf-pool-sync-scope" data-testid="quotas-pool-sync-scope">
          <ShieldCheck size={12.5} aria-hidden="true" />
          <span className="truncate">{scopeLabel}</span>
        </span>

        {duplicateSlotCount > 0 ? (
          <div className="sf-pool-dedup-pill" data-testid="quotas-dedup-banner" role="status">
            <AlertTriangle size={12} aria-hidden="true" />
            <span>发现 {duplicateSlotCount} 个重复账号</span>
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="quotas-dedup-btn"
              disabled={deduping || syncingPool}
              onClick={onDedupAll}
            >
              <CopyMinus size={11.5} />
              <span>{deduping ? "合并中…" : "合并重复账号"}</span>
            </PocketButton>
          </div>
        ) : null}
      </div>

      <div className="sf-pool-sync-right">
        <button
          type="button"
          className={`sf-pool-privacy-btn${privacyMask ? " is-masked" : ""}`}
          data-testid="quotas-privacy-mask-toggle"
          aria-pressed={privacyMask}
          title={
            privacyMask
              ? "已开启隐私遮罩（截图安全），点击恢复显示本人明文邮箱"
              : hasAnyRevealedEmail
                ? "当前仅在本机内存中显示本人明文邮箱，点击开启隐私遮罩"
                : "切换隐私遮罩模式（截图或录屏时隐藏明文邮箱）"
          }
          onClick={onTogglePrivacyMask}
        >
          {privacyMask ? <EyeOff size={12.5} aria-hidden="true" /> : <Eye size={12.5} aria-hidden="true" />}
          <span>{privacyMask ? "隐私遮罩中" : "隐私遮罩"}</span>
        </button>

        {onlineHostCount > 1 ? (
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="quotas-sync-pool-btn"
            disabled={syncingPool || deduping}
            onClick={onSyncPoolAll}
          >
            <ArrowLeftRight size={12} className={syncingPool ? "spin" : ""} />
            <span>{syncingPool ? "加密同步中…" : `同步账号池 (${onlineHostCount} 台)`}</span>
          </PocketButton>
        ) : null}
      </div>
    </div>
  );
}

export interface SwitchReceiptActionBannerProps {
  receipt: SwitchActionReceipt;
  restarting: boolean;
  onRestartRemaining: () => void;
  onDismiss: () => void;
}

/**
 * Truthful post-switch action receipt shown when live sessions are still bound to
 * the previous account or require explicit manual follow-up after credential swap.
 */
export function SwitchReceiptActionBanner({
  receipt,
  restarting,
  onRestartRemaining,
  onDismiss,
}: SwitchReceiptActionBannerProps) {
  const stillCount = receipt.stillOnOldAccountKeys.length;
  const firstManual = receipt.manualActionRequired[0];
  const parts: string[] = [`已切至 ${receipt.activeAccountLabel}`];
  if (receipt.verifiedLiveIdentity === true) parts.push("实态校验生效");
  if (receipt.restartedCount > 0) parts.push(`已重启 ${receipt.restartedCount} 个会话`);
  if (stillCount > 0) parts.push(`仍有 ${stillCount} 个活跃会话在旧账号运行`);
  if (firstManual) parts.push(firstManual.hint || firstManual.reason);

  return (
    <div
      className="sf-switch-receipt-banner"
      data-testid="quotas-switch-receipt-banner"
      role="status"
    >
      <div className="sf-switch-receipt-copy">
        <AlertTriangle size={14} className="sf-switch-receipt-ic" aria-hidden="true" />
        <span className="sf-switch-receipt-text">{parts.join(" · ")}</span>
      </div>
      <div className="sf-switch-receipt-actions">
        {stillCount > 0 ? (
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="quotas-restart-remaining-btn"
            disabled={restarting}
            onClick={onRestartRemaining}
          >
            <RotateCcw size={12} className={restarting ? "spin" : ""} />
            <span>{restarting ? "重启中…" : `重启剩余 ${stillCount} 个活跃会话`}</span>
          </PocketButton>
        ) : null}
        <PocketIconButton size="sm" aria-label="关闭切换回执" onClick={onDismiss}>
          <X size={13} />
        </PocketIconButton>
      </div>
    </div>
  );
}
