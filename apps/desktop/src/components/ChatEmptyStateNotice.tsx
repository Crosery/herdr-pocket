import { AlertCircle, Clock, Eraser, RotateCw, Terminal } from "lucide-react";
import type { ChatEmptyNoticeDescriptor } from "../lib/chatEmptyNotice";
import { PocketButton } from "./PocketUI";

export interface ChatEmptyStateNoticeProps {
  descriptor: ChatEmptyNoticeDescriptor;
  loadingRevealed: boolean;
  loadingOlder: boolean;
  retryingEvents?: boolean;
  retryBindLabel?: string;
  onRetryEvents: () => void;
  onRetryBind: () => void;
  onSwitchToTerminal: () => void;
}

export function ChatHistoryTopStatus({
  loadingOlder,
  loadOlderError,
  olderCursor,
  hasLoadedOlder,
  hasRows,
  clearedNoticeText,
  onRetryOlder,
}: {
  loadingOlder: boolean;
  loadOlderError: boolean;
  olderCursor: string | null;
  hasLoadedOlder: boolean;
  hasRows: boolean;
  clearedNoticeText?: string;
  onRetryOlder: () => void;
}) {
  return (
    <>
      {loadingOlder ? (
        <div className="chat-top-status" role="status" aria-live="polite">
          <span className="act-spin" aria-hidden />
          <span>正在加载更早对话…</span>
        </div>
      ) : loadOlderError && olderCursor ? (
        <button type="button" className="chat-top-retry" onClick={onRetryOlder}>加载更早记录失败 · 点击重试</button>
      ) : !olderCursor && hasLoadedOlder && hasRows ? (
        <div className="chat-start-sep"><span>对话开头</span></div>
      ) : null}
      {clearedNoticeText ? (
        <div className="chat-compact-sep" role="status" aria-live="polite">
          <span className="chat-compact-pill"><Eraser size={12} /><span>{clearedNoticeText}</span></span>
        </div>
      ) : null}
    </>
  );
}

export function PlainShellChatTimeline({
  preambleLines,
  turns,
  unmatched,
  formatClock,
  clipText,
  onRetrySend,
  onDismissSend,
}: {
  preambleLines: readonly string[];
  turns: ReadonlyArray<{ id: string; prompt: string; command: string; outputLines: readonly string[]; completedEmpty?: boolean }>;
  unmatched: ReadonlyArray<{ id: string; text: string; ts: number; state: string; error?: string }>;
  formatClock: (ts: number) => string;
  clipText: (text: string, max: number) => string;
  onRetrySend: (id: string) => void;
  onDismissSend: (id: string) => void;
}) {
  return (
    <>
      {preambleLines.length > 0 ? <pre className="chat-shell-out mono">{preambleLines.join("\n")}</pre> : null}
      {turns.map((turn) => (
        <div key={turn.id} className="chat-shell-turn">
          <div className="bubble-row user">
            <div className="bubble user mono"><span className="chat-shell-prompt">{turn.prompt}</span> {turn.command}</div>
          </div>
          {turn.outputLines.length > 0 ? (
            <pre className="chat-shell-out mono">{turn.outputLines.join("\n")}</pre>
          ) : turn.completedEmpty ? (
            <div className="chat-shell-empty">✓ 已执行（无输出）</div>
          ) : null}
        </div>
      ))}
      {unmatched.map((item) => (
        <div key={item.id} className="bubble-row user">
          {item.text ? <div className="bubble user">{item.text}</div> : null}
          <div className={`bubble-send-meta${item.state === "failed" ? " error" : ""}`}>
            <span>
              {formatClock(item.ts)} · {item.state === "sending" ? "发送中…" : item.state === "failed" ? `发送失败${item.error ? `：${clipText(item.error, 40)}` : ""}` : "等待终端显示…"}
            </span>
            {item.state === "failed" ? (
              <>
                <button type="button" className="bubble-meta-btn primary" onClick={() => onRetrySend(item.id)}>重发</button>
                <button type="button" className="bubble-meta-btn" onClick={() => onDismissSend(item.id)}>删掉</button>
              </>
            ) : null}
          </div>
        </div>
      ))}
    </>
  );
}

export function ChatEmptyStateNotice({
  descriptor,
  loadingRevealed,
  loadingOlder,
  retryingEvents = false,
  retryBindLabel,
  onRetryEvents,
  onRetryBind,
  onSwitchToTerminal,
}: ChatEmptyStateNoticeProps) {
  const { kind } = descriptor;
  if (kind === "none") return null;

  if (kind === "binding_session" || kind === "loading_history") {
    if (!loadingRevealed || loadingOlder) return null;
    return (
      <div className="chat-top-status" role="status" aria-live="polite" data-testid="chat-empty-notice" data-empty-kind={kind}>
        <span className="act-spin" aria-hidden />
        <span>{descriptor.title || "同步对话…"}</span>
      </div>
    );
  }

  if (kind === "empty") {
    return (
      <div className="chat-top-status" role="status" data-testid="chat-empty-notice" data-empty-kind="empty">
        {descriptor.title || "暂无消息"}
      </div>
    );
  }

  if (kind === "events_error" || kind === "uniflo_cooldown") {
    const isCooldown = kind === "uniflo_cooldown";
    const retryText = retryingEvents ? "正在重试…" : (descriptor.retryLabel ?? (isCooldown ? "立即重试" : "重试加载"));
    return (
      <div
        className={`chat-empty-recovery-card${isCooldown ? " is-cooldown" : " is-error"}`}
        role={isCooldown ? "status" : "alert"}
        aria-live="polite"
        data-testid="chat-empty-notice"
        data-empty-kind={kind}
      >
        <div className="chat-empty-recovery-head">
          <span className="chat-empty-recovery-icon" aria-hidden="true">
            {isCooldown ? <Clock size={15} /> : <AlertCircle size={15} />}
          </span>
          <span className="chat-empty-recovery-title">{descriptor.title}</span>
        </div>
        {descriptor.detail ? <p className="chat-empty-recovery-detail" data-testid="chat-empty-detail">{descriptor.detail}</p> : null}
        <div className="chat-empty-recovery-actions">
          <PocketButton size="sm" variant="soft" disabled={retryingEvents} data-testid="chat-empty-retry-btn" onClick={onRetryEvents}>
            <RotateCw size={13} aria-hidden="true" />
            <span>{retryText}</span>
          </PocketButton>
          {descriptor.showTerminalAction ? (
            <PocketButton size="sm" variant="ghost" data-testid="chat-empty-terminal-btn" onClick={onSwitchToTerminal}>
              <Terminal size={13} aria-hidden="true" />
              <span>查看终端</span>
            </PocketButton>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="chat-top-status chat-recovery" role="status" data-testid="chat-empty-notice" data-empty-kind={kind}>
      <span>{descriptor.title}</span>
      {kind === "session_unbound" ? (
        <PocketButton size="sm" variant="soft" data-testid="chat-empty-retry-bind-btn" onClick={onRetryBind}>
          {retryBindLabel ?? descriptor.retryLabel ?? "重试关联"}
        </PocketButton>
      ) : null}
      <PocketButton size="sm" variant="ghost" data-testid="chat-empty-terminal-btn" onClick={onSwitchToTerminal}>查看终端</PocketButton>
    </div>
  );
}
