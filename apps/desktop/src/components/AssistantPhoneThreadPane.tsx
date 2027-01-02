import { usePhoneReading } from "../lib/usePhoneReading";
import { useImeKeyGuard } from "../lib/composerKeys";
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type RefObject } from "react";
import { PhoneHistoryPager } from "@herdr-pocket/protocol";
import { loadEarlierPhoneMessages, markSocialPhoneThreadReadRemote } from "../lib/assistantPhoneClient";
import { ArrowLeft, Send } from "lucide-react";
import {
  channelLabelOf,
  openAssistantPhoneThread,
  setAssistantPhoneLightboxImage,
  updateAssistantPhoneDraft,
  type AssistantPhoneAccount,
  type AssistantPhoneIdentityOption,
  type AssistantPhoneState,
  type AssistantPhoneThread,
} from "../lib/assistantPhoneState";
import { AssistantPhoneAttachmentGrid, AssistantPhoneThreadRouteBar } from "./AssistantPhoneAccountRoster";
import { PhoneCircularAvatar } from "./PhoneCircularAvatar";
import { PocketButton, PocketCheckbox, PocketIconButton, PocketInput } from "./PocketUI";
import { continuesDispatch, RadioDispatch } from "./RadioDispatch";

// Pointer actions next to a live draft should not blur its input. Keyboard
// navigation stays native, including Tab and Space on the handoff button.
function keepDraftFocus(event: MouseEvent<HTMLButtonElement>) {
  const input = event.currentTarget.closest(".ap-composer")?.querySelector("input");
  if (event.button === 0 && input === document.activeElement) event.preventDefault();
}

export interface AssistantPhoneThreadPaneProps {
  thread: AssistantPhoneThread;
  currentAssistant: AssistantPhoneIdentityOption;
  assistantActiveAvatarSrc?: string;
  activeThreadAccount: AssistantPhoneAccount | null;
  activeThreadIsoKey: string | null;
  phone: AssistantPhoneState;
  isDrafting: boolean;
  threadScrollRef: RefObject<HTMLDivElement | null>;
  onSendTakeover?: () => void;
  onHandoff?: () => void;
  takeOverOnSend?: boolean;
  onTakeOverOnSendChange?: (next: boolean) => void;
  busy?: boolean;
}

export const AssistantPhoneThreadPane = memo(function AssistantPhoneThreadPane({
  thread,
  currentAssistant,
  assistantActiveAvatarSrc,
  activeThreadAccount,
  activeThreadIsoKey,
  phone,
  isDrafting,
  threadScrollRef,
  onSendTakeover,
  onHandoff,
  takeOverOnSend = false,
  onTakeOverOnSendChange,
  busy,
}: AssistantPhoneThreadPaneProps) {
  const ime = useImeKeyGuard();
  const [pager] = useState(() => new PhoneHistoryPager<AssistantPhoneThread>());
  const history = useSyncExternalStore(pager.subscribe, pager.snapshot, pager.snapshot);
  const displayed = history.page ?? thread;
  const readingKey = history.page ? JSON.stringify([activeThreadIsoKey, history.path.at(-1)]) : activeThreadIsoKey;
  const { pending, latest } = usePhoneReading(threadScrollRef, readingKey, displayed.messages.length);
  const move = (direction: "older" | "newer") => void pager.move(direction, thread, before => loadEarlierPhoneMessages(thread, before));
  const seenPage = useRef<object | null>(null);
  useEffect(() => {
    // A gesture that never committed a pane is not a read. Likewise an
    // automatic snapshot refresh is not another visit to the live page.
    const visit = history.page ?? pager;
    if (seenPage.current === visit || !phone.serverBacked || phone.previewActive) return;
    seenPage.current = visit;
    if (displayed.unreadCount && displayed.messages.some(m => m.senderKind === "external")) {
      void markSocialPhoneThreadReadRemote(thread.id, displayed);
    }
  }, [pager, history.page, displayed, thread.id, phone.serverBacked, phone.previewActive]);
  const draftValue = activeThreadIsoKey ? (phone.draftsByKey[activeThreadIsoKey] ?? "") : "";
  const unconfirmed = useMemo(() => {
    for (let i = thread.messages.length - 1; i >= 0; i--) {
      const message = thread.messages[i]!;
      if (message.senderKind !== "external")
        return message.deliveryState === "unverified" ? message.text?.trim() : undefined;
    }
  }, [thread.messages]);
  const repeated = Boolean(unconfirmed && draftValue.trim() === unconfirmed);
  const blocked = busy || repeated || !draftValue.trim();
  const companionAvatar = assistantActiveAvatarSrc || currentAssistant.avatarSrc;
  const platform = thread.channelLabel?.trim() || channelLabelOf(thread.channel);
  const account = activeThreadAccount?.displayName?.trim() || thread.accountDisplayName?.trim();

  return (
    <div className="ap-thread-pane rd-panel rd-conversation" data-testid="assistant-phone-thread-view">
      <div className="ap-thread-head">
        <PocketIconButton
          size="sm"
          aria-label="返回会话列表"
          title="返回列表"
          data-testid="assistant-phone-back-btn"
          onClick={() => openAssistantPhoneThread(null)}
        >
          <ArrowLeft size={15} />
        </PocketIconButton>
        <div className="ap-thread-avatar-mini" aria-hidden="true">
          <PhoneCircularAvatar
            src={thread.groupAvatarUrl}
            name={thread.title}
            kind={thread.chatType === "group" || thread.chatType === "thread" ? "group" : "external"}
            size={28}
            className="ap-thread-avatar-img"
            testId="assistant-phone-thread-avatar"
          />
        </div>
        <div className="ap-thread-head-info">
          <bdi className="ap-thread-name">{thread.title}</bdi>
          <span className="ap-thread-sub">
            {thread.chatType === "group" ? "群聊" : thread.chatType === "thread" ? "话题" : "私聊"}
          </span>
        </div>
      </div>

      <AssistantPhoneThreadRouteBar
        channel={thread.channel}
        platform={platform}
        accountName={account === thread.title ? "与会话同名" : account === platform ? "未命名" : account}
        accountAvatarUrl={activeThreadAccount?.avatarUrl || thread.accountAvatarUrl}
        replyAs={onSendTakeover && !history.page ? currentAssistant.name : undefined}
      />

      <div className="ap-messages" ref={threadScrollRef}>
        {displayed.beforeMessageId && (
          <PocketButton size="sm" disabled={history.loading || busy} onClick={() => move("older")}
            data-testid="phone-older-messages">{history.loading ? "正在加载…" : "更早消息"}</PocketButton>
        )}
        {history.error && <small role="status">{history.error}</small>}
        {displayed.messages.map((m, index) => (
          <RadioDispatch
            key={m.id}
            side={m.senderKind}
            avatar={m.senderKind === "assistant" ? companionAvatar : m.senderAvatarUrl}
            name={m.senderName}
            time={m.timeLabel}
            tag={m.deliveryState === "unverified" ? undefined : m.statusTag}
            receipt={m.deliveryState}
            continuation={continuesDispatch(displayed.messages[index - 1], m, thread.chatType === "dm")}
          >
            {m.quote && <div className="ap-msg-quote truncate">引用：{m.quote}</div>}
            {m.text && <div className="ap-bubble">{m.text}</div>}
            {m.attachments && m.attachments.length > 0 && (
              <AssistantPhoneAttachmentGrid
                attachments={m.attachments}
                onPreviewImage={(src, alt) => setAssistantPhoneLightboxImage({ src, alt })}
              />
            )}
            {m.deliveryState === "unverified" && (
              <small className="ap-receipt-check" data-testid="assistant-phone-unverified">
                发送结果待确认，请先核对原渠道，避免重复发送。
              </small>
            )}
          </RadioDispatch>
        ))}

        {isDrafting && !history.page ? (
          <div
            className="ap-msg is-assistant rd-dispatch"
            data-testid="assistant-phone-drafting-bubble"
            role="status"
            aria-live="polite"
            aria-label={`${currentAssistant.name}正在输入回复`}
          >
            <div className="ap-msg-meta">
              <PhoneCircularAvatar src={companionAvatar} name={currentAssistant.name} kind="assistant" size={22} className="ap-msg-mini-avatar" />
              <span className="ap-msg-sender">{currentAssistant.name}</span>
            </div>
            <div className="ap-bubble ap-drafting-steady">
              <span className="ap-drafting-label">正在输入回复…</span>
            </div>
          </div>
        ) : null}
      </div>

      {pending > 0 && <PocketButton size="sm" onClick={latest}>下方 {pending} 条新消息</PocketButton>}
      {history.page ? (
        <footer className="ap-composer">
          <div className="ap-owner-control">
            <small>历史消息 · 只读</small>
            {history.path.length > 1 && <PocketButton size="sm" disabled={history.loading} onClick={() => move("newer")}>较新消息</PocketButton>}
            <PocketButton size="sm" onClick={pager.live} data-testid="phone-live-messages">回到最新</PocketButton>
          </div>
        </footer>
      ) : <footer className="ap-composer">
        {thread.takenOver && (
          <div className="ap-owner-control" data-testid="assistant-phone-takeover">
            <small>你已接管，自动回复已暂停</small>
            <PocketButton size="sm" variant="soft" disabled={!onHandoff || busy}
              onMouseDown={keepDraftFocus} onClick={onHandoff}
              data-testid="assistant-phone-handoff">
              交回助理
            </PocketButton>
          </div>
        )}
        {repeated && onSendTakeover && <small role="status">上一条结果待确认，请勿重复发送。</small>}
        {onSendTakeover && !thread.takenOver && onTakeOverOnSendChange ? (
          <div className="ap-owner-control ap-takeover-opt" data-testid="assistant-phone-takeover-opt">
            <label className="ap-takeover-opt-label">
              <PocketCheckbox
                checked={takeOverOnSend}
                onCheckedChange={onTakeOverOnSendChange}
                ariaLabel="发送并接管对话（暂停自动回复）"
                data-testid="assistant-phone-takeover-checkbox"
              />
              <span>发送并接管对话（暂停自动回复）</span>
            </label>
          </div>
        ) : null}
        {onSendTakeover ? (
          <div className="ap-composer-row">
            <PocketInput
              aria-label={`替${currentAssistant.name}发一句消息`}
              placeholder={`帮${currentAssistant.name}补一句…`}
              value={draftValue} {...ime.compositionProps} onBlur={ime.onBlur}
              onChange={(e) => activeThreadIsoKey && updateAssistantPhoneDraft(activeThreadIsoKey, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.repeat && !ime.isBlocked(e)) {
                  e.preventDefault();
                  if (!blocked) onSendTakeover();
                }
              }}
              data-testid="assistant-phone-reply-input"
            />
            <PocketIconButton
              size="sm"
              aria-label="发送消息"
              title="发送消息"
              className="ap-send-btn"
              data-testid="assistant-phone-reply-send"
              disabled={blocked}
              onMouseDown={keepDraftFocus}
              onClick={onSendTakeover}
            >
              <Send size={14} />
            </PocketIconButton>
          </div>
        ) : (
          <small role="status" data-testid="assistant-phone-reply-readonly">
            {phone.serverBacked ? "当前会话只读，暂时无法发送消息" : "历史消息只读，无法回复"}
          </small>
        )}
      </footer>}
    </div>
  );
});
