import { usePhoneReading } from "../lib/usePhoneReading";
import { useImeKeyGuard } from "../lib/composerKeys";
import { memo, type RefObject } from "react";
import { ArrowLeft, ArrowUpRight, MessageCircle, Send, Users } from "lucide-react";
import {
  clearPromoteToMainChat,
  openAssistantPhoneThread,
  requestPromoteToMainChat,
  setAssistantPhoneLightboxImage,
  updateAssistantPhoneDraft,
  type AssistantPhoneAccount,
  type AssistantPhoneIdentityOption,
  type AssistantPhoneState,
  type AssistantPhoneThread,
} from "../lib/assistantPhoneState";
import { AssistantPhoneAttachmentGrid, AssistantPhoneThreadRouteBar } from "./AssistantPhoneAccountRoster";
import { PocketButton, PocketIconButton, PocketInput } from "./PocketUI";
import { continuesDispatch, RadioDispatch } from "./RadioDispatch";

export interface AssistantPhoneThreadPaneProps {
  thread: AssistantPhoneThread;
  currentAssistant: AssistantPhoneIdentityOption;
  assistantActiveAvatarSrc?: string;
  activeThreadAccount: AssistantPhoneAccount | null;
  activeThreadIsoKey: string | null;
  phone: AssistantPhoneState;
  isDrafting: boolean;
  threadScrollRef: RefObject<HTMLDivElement | null>;
  onSendTakeover: () => void;
  onConfirmPromote: () => void;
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
  onConfirmPromote,
}: AssistantPhoneThreadPaneProps) {
  const ime = useImeKeyGuard();
  const {pending,latest} = usePhoneReading(threadScrollRef,activeThreadIsoKey,thread.messages.length);
  const draftValue = activeThreadIsoKey ? (phone.draftsByKey[activeThreadIsoKey] ?? "") : "";
  const companionAvatar = assistantActiveAvatarSrc || currentAssistant.avatarSrc;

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
          {thread.groupAvatarUrl ? (
            <img src={thread.groupAvatarUrl} alt="" className="ap-thread-avatar-img" />
          ) : thread.chatType === "group" ? (
            <Users size={14} />
          ) : (
            <MessageCircle size={14} />
          )}
        </div>
        <div className="ap-thread-head-info">
          <span className="ap-thread-name truncate">{thread.title}</span>
          <span className="ap-thread-sub truncate">{thread.channelLabel} · {thread.chatType === "group" ? "群聊" : "私聊"}</span>
        </div>
        <PocketIconButton
          size="sm"
          aria-label="引用摘要到主对话"
          title="把最近一句带到主对话"
          data-testid="assistant-phone-promote-btn"
          onClick={() => {
            const lastMsg = thread.messages[thread.messages.length - 1];
            const snippet = lastMsg
              ? `[${thread.channelLabel} · ${thread.title}] ${lastMsg.senderName}：${lastMsg.text || "[图片]"}`
              : `[${thread.channelLabel} · ${thread.title}]`;
            requestPromoteToMainChat(thread.id, snippet);
          }}
        >
          <ArrowUpRight size={14} />
        </PocketIconButton>
      </div>

      <AssistantPhoneThreadRouteBar
        channel={thread.channel}
        accountName={
          thread.accountDisplayName ||
          activeThreadAccount?.displayName ||
          `${currentAssistant.name}（${thread.channelLabel}）`
        }
        accountAvatarUrl={thread.accountAvatarUrl || activeThreadAccount?.avatarUrl}
        recipientName={thread.title}
      />

      <div className="ap-messages" ref={threadScrollRef}>
        {thread.messages.map((m, index) => (
          <RadioDispatch
            key={m.id}
            side={m.senderKind}
            avatar={m.senderKind === "external" ? m.senderAvatarUrl : companionAvatar}
            name={m.senderName}
            time={m.timeLabel}
            tag={m.statusTag}
            receipt={m.deliveryState}
            continuation={continuesDispatch(thread.messages[index - 1], m, thread.chatType === "dm")}
          >
            {m.quote && <div className="ap-msg-quote truncate">引用：{m.quote}</div>}
            {m.text && <div className="ap-bubble">{m.text}</div>}
            {m.attachments && m.attachments.length > 0 && (
              <AssistantPhoneAttachmentGrid
                attachments={m.attachments}
                onPreviewImage={(src, alt) => setAssistantPhoneLightboxImage({ src, alt })}
              />
            )}
          </RadioDispatch>
        ))}

        {isDrafting ? (
          <div className="ap-msg is-assistant rd-dispatch" data-testid="assistant-phone-drafting-bubble">
            <div className="ap-msg-meta">
              {companionAvatar ? <img src={companionAvatar} alt="" className="ap-msg-mini-avatar" /> : null}
              <span className="ap-msg-sender">{currentAssistant.name}</span>
              <span className="ap-msg-tag is-live">正在输入</span>
            </div>
            <div className="ap-bubble ap-drafting-wave" aria-label={`${currentAssistant.name}正在输入回复`}>
              <span />
              <span />
              <span />
            </div>
          </div>
        ) : null}
      </div>

      {phone.promotePreview?.threadId === thread.id ? (
        <div className="ap-promote-confirm" data-testid="assistant-phone-promote-confirm">
          <div className="ap-promote-title">仅带入这条摘录到主对话</div>
          <div className="ap-promote-snippet">{phone.promotePreview.snippet}</div>
          <div className="ap-promote-actions">
            <PocketButton
              variant="primary"
              size="sm"
              data-testid="assistant-phone-promote-confirm-btn"
              onClick={onConfirmPromote}
            >
              <span>带入主对话</span>
            </PocketButton>
            <PocketButton variant="ghost" size="sm" onClick={clearPromoteToMainChat}>
              <span>取消</span>
            </PocketButton>
          </div>
        </div>
      ) : null}

      {pending > 0 && <PocketButton size="sm" onClick={latest}>下方 {pending} 条新消息</PocketButton>}
      <footer className="ap-composer">
        <div className="ap-composer-row">
          <PocketInput
            aria-label={`替${currentAssistant.name}发一句消息`}
            placeholder={`帮${currentAssistant.name}补一句…`}
            value={draftValue} {...ime.compositionProps} onBlur={ime.onBlur}
            onChange={(e) => activeThreadIsoKey && updateAssistantPhoneDraft(activeThreadIsoKey, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.repeat && !ime.isBlocked(e)) {
                e.preventDefault();
                onSendTakeover();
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
            disabled={!draftValue.trim()}
            onClick={onSendTakeover}
          >
            <Send size={14} />
          </PocketIconButton>
        </div>
      </footer>
    </div>
  );
});
