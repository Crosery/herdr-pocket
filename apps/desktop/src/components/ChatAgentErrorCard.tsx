import { memo } from "react";
import { AlertTriangle } from "lucide-react";
import { classifyAgentErrorCategory } from "@herdr-pocket/protocol";

export interface ChatAgentErrorCardProps {
  statusNote?: string;
  onRetry: () => void;
  onOpenTerminal: () => void;
  onOpenQuotas: () => void;
}

/**
 * Dedicated ChatUI error & quota-exhaustion recovery card rendered when `agent.errored` is true.
 * Replaces the generic blocked y/n confirmation bar so users immediately see the reason/reset
 * window and get direct recovery actions (Retry / Terminal / Quotas).
 */
export const ChatAgentErrorCard = memo(function ChatAgentErrorCard({
  statusNote,
  onRetry,
  onOpenTerminal,
  onOpenQuotas,
}: ChatAgentErrorCardProps) {
  const category = classifyAgentErrorCategory(statusNote);
  const isQuotaOrRate = category === "quota" || category === "rate_limit";
  const title =
    category === "quota"
      ? "额度已耗尽"
      : category === "rate_limit"
        ? "触发限流，已暂停运行"
        : "运行出错已暂停";

  return (
    <div
      className={`t3-error-card${isQuotaOrRate ? " is-quota" : ""}`}
      data-testid="chat-agent-error-card"
      data-error-category={category}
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
      <div className="t3-blocked-acts">
        <button
          type="button"
          className="t3-blocked-btn primary"
          data-testid="chat-error-retry-btn"
          onClick={onRetry}
        >
          重试
        </button>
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
          看额度
        </button>
      </div>
    </div>
  );
});
