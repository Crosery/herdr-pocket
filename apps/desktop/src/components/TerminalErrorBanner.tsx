import { memo, useEffect, useState } from "react";
import { AlertTriangle, MessageSquare, X } from "lucide-react";
import type { Agent } from "@herdr-pocket/protocol";
import { describeAgentErrorTitle, readAgentErrorMeta } from "../shell/agentInfo";
import "../styles/agent-error-visibility.css";

export interface TerminalErrorBannerProps {
  agent: Agent;
  canSwitchToChat?: boolean;
  onSwitchToChat?: () => void;
}

/** Bounded in-memory dismissal latch keyed by `agent.key` so tab switches / remounts keep dismissed error banners hidden until error changes or genuinely clears. */
const MAX_DISMISSED_TERM_BANNERS = 512;
const dismissedBannerSigByAgent = new Map<string, string>();

function recordDismissedBannerSig(agentKey: string, sig: string): void {
  dismissedBannerSigByAgent.delete(agentKey);
  dismissedBannerSigByAgent.set(agentKey, sig);
  while (dismissedBannerSigByAgent.size > MAX_DISMISSED_TERM_BANNERS) {
    const oldest = dismissedBannerSigByAgent.keys().next().value;
    if (oldest === undefined) break;
    dismissedBannerSigByAgent.delete(oldest);
  }
}

export function clearDismissedTerminalErrorBannersForTest(): void {
  dismissedBannerSigByAgent.clear();
}

/**
 * Compact 1-line collapsible error / Swarm-failure banner shown at the top of the Terminal view
 * whenever `agent.errored` is true or `(agent.subagentsFailed > 0 || agent.warningNote)` is set.
 * Non-blocking and dismissible per error signature; stays dismissed across remounts until a new
 * error arrives or the agent genuinely starts working/clears the error.
 */
export const TerminalErrorBanner = memo(function TerminalErrorBanner({
  agent,
  canSwitchToChat = false,
  onSwitchToChat,
}: TerminalErrorBannerProps) {
  const meta = readAgentErrorMeta(agent);
  const hasNotice = meta.errored || meta.subagentsFailed > 0 || Boolean(meta.warningNote);
  const signature = hasNotice
    ? `${agent.key}\u0000${meta.errored ? "1" : "0"}\u0000${meta.errorKind ?? ""}\u0000${meta.statusNote}\u0000${meta.subagentsFailed}\u0000${meta.warningNote}`
    : "";

  const [dismissedSig, setDismissedSig] = useState<string>(
    () => dismissedBannerSigByAgent.get(agent.key) ?? "",
  );

  useEffect(() => {
    setDismissedSig(dismissedBannerSigByAgent.get(agent.key) ?? "");
  }, [agent.key]);

  useEffect(() => {
    if (!hasNotice && agent.status === "working") {
      dismissedBannerSigByAgent.delete(agent.key);
      if (dismissedSig) setDismissedSig("");
    }
  }, [agent.key, agent.status, dismissedSig, hasNotice]);

  if (!hasNotice || dismissedSig === signature || dismissedBannerSigByAgent.get(agent.key) === signature) {
    return null;
  }

  const isError = meta.errored;
  const heading = isError
    ? describeAgentErrorTitle(meta.errorKind)
    : meta.subagentsFailed > 0
      ? `${meta.subagentsFailed} 个子代理失败`
      : "运行告警";
  const detail = isError
    ? meta.statusNote || meta.warningNote
    : meta.warningNote || (meta.subagentsFailed > 0 ? "部分 Swarm 子代理执行失败，主会话仍在运行" : "");

  return (
    <div
      className={`term-err-banner${isError ? " is-error" : " is-warn"}`}
      data-testid="terminal-error-banner"
      data-banner-kind={isError ? "error" : "warn"}
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
    >
      <AlertTriangle size={13} className="term-err-banner-ic" aria-hidden="true" />
      <span className="term-err-banner-title">{heading}</span>
      {detail ? (
        <span className="term-err-banner-detail truncate" title={detail}>
          {detail}
        </span>
      ) : null}
      <span className="term-err-banner-actions">
        {canSwitchToChat && onSwitchToChat ? (
          <button
            type="button"
            className="term-err-banner-btn"
            data-testid="terminal-error-switch-chat"
            onClick={onSwitchToChat}
          >
            <MessageSquare size={11.5} aria-hidden="true" />
            <span>切到对话</span>
          </button>
        ) : null}
        <button
          type="button"
          className="term-err-banner-btn is-dismiss"
          data-testid="terminal-error-dismiss"
          aria-label="收起提示"
          title="收起提示"
          onClick={() => {
            recordDismissedBannerSig(agent.key, signature);
            setDismissedSig(signature);
          }}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </span>
    </div>
  );
});
