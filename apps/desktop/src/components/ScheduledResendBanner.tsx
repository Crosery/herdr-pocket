import { memo } from "react";
import { Clock, PauseCircle, Play, X } from "lucide-react";
import {
  formatResendCountdown,
  type RateLimitResetHint,
  type ScheduledResendEntry,
} from "../lib/scheduledResend";

export interface ScheduledResendBannerProps {
  /** Parsed rate-limit reset hint when no schedule is armed yet. */
  hint: RateLimitResetHint | null;
  /** Currently active scheduled/holding/sending entry for this agent, if any. */
  entry: ScheduledResendEntry | null;
  /** Current wall-clock timestamp (ms) used to render live countdowns. */
  nowMs: number;
  /** Arms an automatic resend when the rate-limit window resets. */
  onSchedule: (hint: RateLimitResetHint) => void;
  /** Immediately sends the armed schedule without waiting for the timer. */
  onTriggerNow: () => void;
  /** Cancels the armed schedule with 1 click. */
  onCancel: () => void;
}

/**
 * Displays either a 1-click "重置后自动续发" offer when a rate-limit reset
 * countdown is detected, or the live countdown / busy-hold status with 1-click
 * immediate send & cancel controls.
 */
export const ScheduledResendBanner = memo(function ScheduledResendBanner({
  hint,
  entry,
  nowMs,
  onSchedule,
  onTriggerNow,
  onCancel,
}: ScheduledResendBannerProps) {
  if (entry && (entry.status === "scheduled" || entry.status === "holding" || entry.status === "sending")) {
    const isHolding = entry.status === "holding";
    const isSending = entry.status === "sending";
    const remainMs = Math.max(0, (isHolding ? entry.nextCheckAtMs : entry.dueAtMs) - nowMs);
    const statusText = isSending
      ? `正在自动续发「${entry.prompt}」…`
      : isHolding
        ? `会话正忙 · 已暂挂等待空闲后自动续发（第 ${entry.holdAttempts} 次复检，${formatResendCountdown(remainMs)}后重试）`
        : `已预约 ${formatResendCountdown(remainMs)}后自动续发「${entry.prompt}」`;

    return (
      <div
        className={`scheduled-resend-banner${isHolding ? " is-holding" : ""}`}
        role="status"
        aria-live="polite"
        data-testid="scheduled-resend-banner"
        data-state={entry.status}
      >
        <span className="scheduled-resend-copy">
          {isHolding ? (
            <PauseCircle size={14} className="scheduled-resend-ic" aria-hidden="true" />
          ) : (
            <Clock size={14} className="scheduled-resend-ic" aria-hidden="true" />
          )}
          <span className="truncate">{statusText}</span>
        </span>
        <span className="scheduled-resend-actions">
          {!isSending ? (
            <button
              type="button"
              className="scheduled-resend-btn primary"
              data-testid="scheduled-resend-now-btn"
              onClick={onTriggerNow}
            >
              <Play size={11} aria-hidden="true" />
              <span>立即续发</span>
            </button>
          ) : null}
          <button
            type="button"
            className="scheduled-resend-btn"
            data-testid="scheduled-resend-cancel-btn"
            onClick={onCancel}
          >
            <X size={11} aria-hidden="true" />
            <span>取消</span>
          </button>
        </span>
      </div>
    );
  }

  if (!hint) return null;

  const remainMs = Math.max(0, hint.resetAtMs - nowMs);
  return (
    <div
      className="scheduled-resend-banner"
      role="status"
      aria-live="polite"
      data-testid="scheduled-resend-offer"
    >
      <span className="scheduled-resend-copy">
        <Clock size={14} className="scheduled-resend-ic" aria-hidden="true" />
        <span className="truncate">
          检测到限流冷却（约 {formatResendCountdown(remainMs)}后重置），可预约到点自动续发
        </span>
      </span>
      <span className="scheduled-resend-actions">
        <button
          type="button"
          className="scheduled-resend-btn primary"
          data-testid="scheduled-resend-arm-btn"
          onClick={() => onSchedule(hint)}
        >
          <Clock size={11} aria-hidden="true" />
          <span>重置后自动续发</span>
        </button>
      </span>
    </div>
  );
});
