import { memo } from "react";
import { AlertTriangle, ArrowLeftRight } from "lucide-react";
import { classifyAgentErrorCategory } from "@herdr-pocket/protocol";
import { classifyDesktopErrorKind, describeAgentErrorTitle, type AgentErrorKind } from "../shell/agentInfo";

export interface ChatAgentErrorCardProps {
  statusNote?: string;
  errorKind?: AgentErrorKind | null;
  onRetry: () => void;
  onOpenTerminal: () => void;
  onOpenQuotas: () => void;
  /** Masked alias of the highest-quota switchable standby account on the same host, if any. */
  backupAccountLabel?: string | null;
  /** Remaining percentage of `backupAccountLabel`, if known. */
  backupRemainPct?: number | null;
  /** Honest reset-time hint when a quota/rate-limit error has no available standby account. */
  noBackupResetText?: string | null;
  /** True while the one-click switch-and-recover RPC is running. */
  switchingAccount?: boolean;
  /** True when automatic failover switching is actively handling this quota pause (collapses to calm 1-line strip). */
  autoSwitching?: boolean;
  /** Optional custom status text while `autoSwitching` is active. */
  autoSwitchingLabel?: string;
  /** Atomic 1-click switch to backup account + in-place resume & continue handler. */
  onSwitchAndRecover?: () => void;
}

/**
 * Dedicated ChatUI error & quota-exhaustion recovery card rendered when `agent.errored` is true.
 * Upgrades primary recovery to 1-click "换号并续跑" whenever a high-quota standby account exists,
 * and honestly displays "看额度 / 等重置" guidance when no backup slot is available.
 */
export const ChatAgentErrorCard = memo(function ChatAgentErrorCard({
  statusNote,
  errorKind,
  onRetry,
  onOpenTerminal,
  onOpenQuotas,
  backupAccountLabel,
  backupRemainPct,
  noBackupResetText,
  switchingAccount = false,
  autoSwitching = false,
  autoSwitchingLabel,
  onSwitchAndRecover,
}: ChatAgentErrorCardProps) {
  const category = classifyAgentErrorCategory(statusNote);
  const resolvedKind = classifyDesktopErrorKind(statusNote, errorKind);
  const isQuotaOrRate =
    category === "quota" ||
    category === "rate_limit" ||
    resolvedKind === "quota" ||
    resolvedKind === "rate_limit" ||
    resolvedKind === "credits";

  if (isQuotaOrRate && autoSwitching) {
    return (
      <div
        className="t3-error-card is-quota is-auto-switching"
        data-testid="chat-agent-error-card"
        data-error-category={category}
        data-error-kind={resolvedKind}
        data-auto-switching="true"
        role="status"
        aria-live="polite"
      >
        <div className="t3-error-card-calm-row">
          <ArrowLeftRight size={13} className="t3-error-card-ic" aria-hidden="true" />
          <span className="truncate">{autoSwitchingLabel || "额度已用尽 · 正在切换高额账号…"}</span>
          <button type="button" className="t3-blocked-btn subtle" data-testid="chat-error-quotas-btn" onClick={onOpenQuotas}>
            看额度
          </button>
        </div>
      </div>
    );
  }
  const canSwitchBackup = Boolean(isQuotaOrRate && backupAccountLabel && onSwitchAndRecover);
  const title = describeAgentErrorTitle(resolvedKind);

  const backupHint = canSwitchBackup
    ? `切至 ${backupAccountLabel}${typeof backupRemainPct === "number" ? `（剩 ${Math.round(backupRemainPct)}%）` : ""}`
    : isQuotaOrRate && noBackupResetText
      ? `暂无可用高额备用号 · ${noBackupResetText}`
      : null;

  return (
    <div
      className={`t3-error-card${isQuotaOrRate ? " is-quota" : ""}`}
      data-testid="chat-agent-error-card"
      data-error-category={category}
      data-error-kind={resolvedKind}
      data-has-backup={canSwitchBackup ? "true" : "false"}
      role="alert"
      aria-live="assertive"
    >
      <div className="t3-error-card-head">
        <AlertTriangle size={14} className="t3-error-card-ic" aria-hidden="true" />
        <span className="t3-error-card-title">{title}</span>
      </div>
      {statusNote ? (
        <div className="t3-error-card-note" data-testid="chat-agent-error-note">
          {statusNote}
        </div>
      ) : null}
      {backupHint ? (
        <div className="t3-error-card-backup-hint" data-testid="chat-agent-error-backup-hint">
          {backupHint}
        </div>
      ) : null}
      <div className="t3-blocked-acts">
        {canSwitchBackup ? (
          <button
            type="button"
            className="t3-blocked-btn primary"
            data-testid="chat-error-retry-btn"
            data-action="switch-and-recover"
            disabled={switchingAccount}
            onClick={onSwitchAndRecover}
          >
            <ArrowLeftRight size={11.5} aria-hidden="true" />
            <span>{switchingAccount ? "换号续跑中…" : "换号并续跑"}</span>
          </button>
        ) : (
          <button
            type="button"
            className="t3-blocked-btn primary"
            data-testid="chat-error-retry-btn"
            onClick={onRetry}
          >
            重试
          </button>
        )}
        <button
          type="button"
          className="t3-blocked-btn"
          data-testid="chat-error-term-btn"
          onClick={onOpenTerminal}
        >
          切终端
        </button>
        <button
          type="button"
          className="t3-blocked-btn subtle"
          data-testid="chat-error-quotas-btn"
          onClick={onOpenQuotas}
        >
          {isQuotaOrRate && !canSwitchBackup && noBackupResetText ? "看额度 / 等重置" : "看额度"}
        </button>
      </div>
    </div>
  );
});
