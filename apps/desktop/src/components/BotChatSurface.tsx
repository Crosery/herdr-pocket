/**
 * First-class shared Chat UI primitives (`BotChatMessageRow`, `BotChatBusyIndicator`, `BotChatComposer`)
 * shared across Desktop 1v1 Direct Bot Chat, Desktop Multi-Bot Rooms, and Narrow/H5 Room views.
 *
 * Strictly aligns with Main Assistant Chat UI:
 * - Frameless editorial prose for bot replies via `RichMarkdown` (code blocks, tables, lists, links, file targets).
 * - Content-fitting light right-aligned bubbles (<= 78%) ONLY for user messages.
 * - Direct 1v1 threads omit repeated speaker headers on every turn; multi-bot rooms attribute speakers on change.
 * - Honest real-field wiring only: zero fabricated streaming, zero simulated thinking steps, zero parallel DTOs.
 * - Auto-growing 1-6 line textarea with full CJK IME composition safety (`useImeKeyGuard`) & in-place Send/Stop morph.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, ArrowUp, Brain, Check, Copy, Square } from "lucide-react";
import type { Agent, BotRoomLiveReply } from "@herdr-pocket/protocol";
import { copyToClipboard } from "../lib/bridge";
import { useImeKeyGuard } from "../lib/composerKeys";
import { RichMarkdown } from "../lib/markdown";
import { openAgentFileTarget, parseFileTarget } from "../lib/openFileTarget";
import type { BotRoomMessage } from "../lib/botCollaborationClient";
import { resolveBotRoomSenderName } from "../lib/botCollaborationClient";
import type { ExtendedProjectBotRecord } from "../lib/projectBotClient";
import { openFileTab } from "../shell/shellStore";
import { AssistantInlineProjectProxyReceipt } from "./AssistantProjectProxyCard";
import { BotAvatarImg } from "./BotTeamRosterSection";
import { PocketBadge } from "./PocketUI";

const COPY_FEEDBACK_MS = 1600;
const COMPOSER_MAX_VISIBLE_LINES = 6;
const COMPOSER_DEFAULT_LINE_HEIGHT_PX = 22;

/**
 * Stable visual React key for bot room messages:
 * associates an optimistic user bubble with its server ACK via `roomId + requestId`
 * so acknowledging a sent message NEVER unmounts/remounts the row or replays entrance motion.
 */
export function botChatMessageReactKey(
  msg: Pick<BotRoomMessage, "roomId" | "requestId" | "messageId" | "id">,
): string {
  if (msg.requestId) return `req:${msg.roomId}:${msg.requestId}`;
  return `msg:${msg.roomId}:${msg.messageId || msg.id}`;
}

function formatMsgClock(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function openBotChatFileTarget(rawTarget: string, linkedAgent?: Agent | null): void {
  if (linkedAgent && openAgentFileTarget(linkedAgent, rawTarget)) return;
  const parsed = parseFileTarget(rawTarget);
  if (!parsed) return;
  openFileTab("local", parsed.path, parsed.title, {
    absPath: parsed.absPath ?? parsed.path,
    line: parsed.line,
    endLine: parsed.endLine,
  });
}

export interface BotChatMessageRowProps {
  msg: BotRoomMessage;
  bots: readonly ExtendedProjectBotRecord[];
  /** `"direct"` omits repeated speaker header on every reply; `"group"` shows avatar+name when speaker changes. */
  conversationKind: "direct" | "group";
  /** True when previous message came from the exact same non-user speaker in a group room. */
  sameSpeakerAsPrev?: boolean;
  /** True when this message is the exact sequence where the room was stopped. */
  stopBoundary?: boolean;
  /** Optional live agent bound to this bot/room for relative file-link jumps. */
  linkedAgent?: Agent | null;
  /** Compact mobile-web density mode (`16/24` body scale). */
  density?: "desktop" | "mobile";
}

export const BotChatMessageRow = memo(function BotChatMessageRow({
  msg,
  bots,
  conversationKind,
  sameSpeakerAsPrev = false,
  stopBoundary = false,
  linkedAgent = null,
  density = "desktop",
}: BotChatMessageRowProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const senderLabel = resolveBotRoomSenderName(msg, bots);
  const botMeta = msg.botId ? bots.find((b) => b.projectId === msg.botId) : undefined;
  const clock = formatMsgClock(msg.createdAt);

  const handleCopy = useCallback(() => {
    const clean = (msg.text ?? "").trim();
    if (!clean) return;
    void copyToClipboard(clean);
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, COPY_FEEDBACK_MS);
  }, [msg.text]);

  const handleOpenFile = useCallback(
    (rawTarget: string) => openBotChatFileTarget(rawTarget, linkedAgent),
    [linkedAgent],
  );

  if (msg.runStatus === "failed") {
    return (
      <div
        className={`bot-chat-row is-assistant is-${density}`}
        data-testid="bot-chat-row-failed"
      >
        <div className="bot-msg-failed-receipt" data-testid="bot-msg-failed-receipt" role="status">
          <div className="bot-msg-failed-head">
            <AlertCircle size={13.5} aria-hidden="true" />
            <strong>{conversationKind === "group" ? `${senderLabel} · 回复未完成` : "回复未完成"}</strong>
            {clock ? <span className="bot-chat-meta-time num">{clock}</span> : null}
          </div>
          <div className="bot-msg-failed-body">{msg.failureReason || msg.text}</div>
        </div>
      </div>
    );
  }

  if (msg.role === "user") {
    return (
      <div className={`bot-chat-row is-user is-${density}`} data-testid="bot-chat-row-user">
        <div className="bot-chat-user-bubble">
          <div className="bot-chat-user-text">{msg.text}</div>
        </div>
        {(clock || stopBoundary) ? (
          <div className="bot-chat-meta is-user">
            {clock ? <span className="bot-chat-meta-time num">{clock}</span> : null}
            {stopBoundary ? <span className="bot-chat-stop-tag">已停于此</span> : null}
          </div>
        ) : null}
      </div>
    );
  }

  if (msg.role === "system") {
    return (
      <div className={`bot-chat-row is-system is-${density}`} data-testid="bot-chat-row-system">
        <div className="bot-chat-system-note">
          <span>{msg.text}</span>
          {clock ? <span className="bot-chat-meta-time num">{clock}</span> : null}
          {stopBoundary ? <span className="bot-chat-stop-tag">已停于此</span> : null}
        </div>
      </div>
    );
  }

  const showSpeakerHeader = conversationKind === "group" && !sameSpeakerAsPrev;
  const cleanText = (msg.text ?? "").trim();

  return (
    <div
      className={`bot-chat-row is-assistant is-${density}${showSpeakerHeader ? " has-speaker" : ""}`}
      data-testid="bot-chat-row-assistant"
      data-kind={conversationKind}
    >
      {showSpeakerHeader ? (
        <div className="bot-chat-speaker-head" data-testid="bot-chat-speaker-head">
          <BotAvatarImg bot={botMeta} size={20} alt={senderLabel} className="is-still" />
          <strong className="truncate">{senderLabel}</strong>
        </div>
      ) : null}

      <div className="bot-chat-prose asst-prose-body" data-testid="bot-chat-prose">
        {cleanText ? <RichMarkdown text={msg.text} streaming={false} onOpenFile={handleOpenFile} /> : null}
      </div>

      {msg.incidentKey ? <AssistantInlineProjectProxyReceipt incidentKey={msg.incidentKey} /> : null}

      <div className="bot-chat-meta is-assistant">
        {clock ? <span className="bot-chat-meta-time num">{clock}</span> : null}
        {msg.runStatus === "stopped" ? <PocketBadge tone="warn">已停止</PocketBadge> : null}
        {msg.runStatus === "unverified" ? <PocketBadge tone="neutral">待核实</PocketBadge> : null}
        {stopBoundary ? <span className="bot-chat-stop-tag">已停于此</span> : null}
        {cleanText ? (
          <button
            type="button"
            className="bot-chat-copy-btn"
            aria-label={copied ? "已复制回复" : "复制回复"}
            data-testid="bot-chat-copy-btn"
            onClick={handleCopy}
          >
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
});

export const BotChatBusyIndicator = memo(function BotChatBusyIndicator({
  label,
  onStop,
}: {
  label: string;
  onStop?: () => void;
}) {
  return (
    <div className="bot-chat-busy-row" data-testid="bot-chat-busy-indicator" role="status" aria-live="polite">
      <Brain size={14} aria-hidden="true" />
      <span className="bot-chat-busy-label">{label}</span>
      {onStop ? (
        <button type="button" className="bot-chat-busy-stop" onClick={onStop}>
          停止
        </button>
      ) : null}
    </div>
  );
});

const LIVE_PHASE_LABELS: Record<BotRoomLiveReply["phase"], string> = {
  thinking: "正在思考…",
  reading_project: "正在查看项目状态…",
  responding: "正在整理回复…",
};

/**
 * Restricted plain-text-only transient preview row for Room 3a live replies.
 * Keyed strictly by `runId` by caller; never renders Markdown, links, or external images,
 * never claims completion, and never steals scroll focus.
 */
export const BotChatLiveReplyRow = memo(function BotChatLiveReplyRow({
  reply,
  bots,
  conversationKind,
  density = "desktop",
  onStop,
}: {
  reply: BotRoomLiveReply;
  bots: readonly ExtendedProjectBotRecord[];
  conversationKind: "direct" | "group";
  density?: "desktop" | "mobile";
  onStop?: () => void;
}) {
  const botMeta = bots.find((b) => b.projectId === reply.botId);
  const senderLabel = botMeta?.name || "协作助理";
  const hasRealText = reply.phase === "responding" && typeof reply.text === "string" && reply.text.length > 0;
  const phaseLabel = LIVE_PHASE_LABELS[reply.phase] ?? LIVE_PHASE_LABELS.thinking;

  if (!hasRealText) {
    return (
      <div
        className={`bot-chat-row is-assistant is-${density}`}
        data-testid="bot-chat-live-row"
        data-run-id={reply.runId}
        data-phase={reply.phase}
      >
        <BotChatBusyIndicator
          label={conversationKind === "group" ? `${senderLabel} · ${phaseLabel}` : phaseLabel}
          onStop={onStop}
        />
      </div>
    );
  }

  return (
    <div
      className={`bot-chat-row is-assistant is-${density}${conversationKind === "group" ? " has-speaker" : ""}`}
      data-testid="bot-chat-live-row"
      data-run-id={reply.runId}
      data-phase={reply.phase}
    >
      {conversationKind === "group" ? (
        <div className="bot-chat-speaker-head">
          <BotAvatarImg bot={botMeta} size={20} alt={senderLabel} className="is-still" />
          <strong className="truncate">{senderLabel}</strong>
        </div>
      ) : null}
      <div
        className="bot-chat-prose asst-prose-body"
        data-testid="bot-chat-live-text"
        style={{ whiteSpace: "pre-wrap" }}
      >
        {reply.text}
      </div>
      <div className="bot-chat-meta is-assistant" role="status" aria-live="polite">
        <span className="bot-chat-meta-time">{reply.truncated ? "预览，完成后显示全文" : "实时预览"}</span>
        {onStop ? (
          <button type="button" className="bot-chat-busy-stop" onClick={onStop}>
            停止
          </button>
        ) : null}
      </div>
    </div>
  );
});

export interface BotChatComposerProps {
  draft: string;
  placeholder: string;
  busy: boolean;
  stopped: boolean;
  sending: boolean;
  disabled?: boolean;
  testPrefix: string;
  density?: "desktop" | "mobile";
  onChange: (next: string) => void;
  onSend: () => void;
  onStop: () => void;
}

/**
 * Shared multi-line auto-growing composer (1-6 lines, then internal scroll) with CJK IME
 * composition protection and in-place Send <-> Stop action morphing.
 */
export const BotChatComposer = memo(function BotChatComposer({
  draft,
  placeholder,
  busy,
  stopped,
  sending,
  disabled,
  testPrefix,
  density = "desktop",
  onChange,
  onSend,
  onStop,
}: BotChatComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const ime = useImeKeyGuard();

  const syncHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    let lineH = COMPOSER_DEFAULT_LINE_HEIGHT_PX;
    let padY = 0;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const cs = window.getComputedStyle(el);
      const parsedLh = parseFloat(cs.lineHeight);
      if (Number.isFinite(parsedLh) && parsedLh > 0) lineH = parsedLh;
      const pt = parseFloat(cs.paddingTop);
      const pb = parseFloat(cs.paddingBottom);
      padY = (Number.isFinite(pt) ? pt : 0) + (Number.isFinite(pb) ? pb : 0);
    }
    const minH = Math.ceil(lineH + padY);
    const maxH = Math.ceil(lineH * COMPOSER_MAX_VISIBLE_LINES + padY);
    const nextH = Math.max(minH, Math.min(el.scrollHeight, maxH));
    el.style.height = `${nextH}px`;
    el.style.overflowY = el.scrollHeight > maxH + 1 ? "auto" : "hidden";
  }, []);

  useLayoutEffect(() => {
    syncHeight();
  }, [draft, syncHeight]);

  const canStop = busy && !stopped && !disabled;
  const hasDraft = draft.trim().length > 0;
  const showStopPrimary = canStop && !hasDraft;

  return (
    <div className={`bot-chat-composer-wrap is-${density}`} data-testid={`${testPrefix}-composer`}>
      <div className={`bot-chat-composer-card${canStop ? " is-busy" : ""}`}>
        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          disabled={disabled}
          placeholder={placeholder}
          aria-label={placeholder}
          className="bot-chat-composer-input"
          data-testid={`${testPrefix}-input`}
          onChange={(e) => onChange(e.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onBlur={ime.onBlur}
          onKeyDown={(e) => {
            if (ime.isBlocked(e)) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (!disabled && !sending && draft.trim()) onSend();
            }
          }}
        />
        <div className="bot-chat-composer-actions">
          {canStop && !showStopPrimary ? (
            <button
              type="button"
              className="bot-chat-action-btn is-stop-secondary"
              aria-label="停止本轮回复"
              title="停止本轮回复"
              data-testid={`${testPrefix}-stop-btn`}
              onClick={onStop}
            >
              <Square size={12} aria-hidden="true" />
            </button>
          ) : null}
          {showStopPrimary ? (
            <button
              type="button"
              className="bot-chat-action-btn is-stop"
              aria-label="停止本轮回复"
              title="停止本轮回复"
              data-testid={`${testPrefix}-stop-btn`}
              onClick={onStop}
            >
              <Square size={12} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className={`bot-chat-action-btn is-send${hasDraft && !sending ? " is-ready" : ""}`}
              aria-label="发送消息"
              title="发送（Enter，Shift+Enter 换行）"
              disabled={disabled || sending || !hasDraft}
              data-testid={`${testPrefix}-send-btn`}
              onClick={onSend}
            >
              <ArrowUp size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
});
