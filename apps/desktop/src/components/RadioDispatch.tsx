import { CheckCheck, CircleAlert, Clock3, RadioReceiver, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";
import type { TeaDecryptedMessage } from "@herdr-pocket/protocol";
import type { AssistantPhoneMessage as Message } from "../lib/assistantPhoneState";

/** Do not join two group authors merely because they have the same display name.
 * External group messages do not carry a stable sender identity on this wire. */
export function continuesDispatch(previous: Message | undefined, next: Message, direct: boolean) {
  return Boolean(previous && previous.senderKind === next.senderKind &&
    (direct || next.senderKind !== "external") && previous.senderName === next.senderName &&
    previous.senderAvatarUrl === next.senderAvatarUrl &&
    previous.deliveryState !== "failed" && previous.deliveryState !== "unverified");
}

export function continuesPartner(previous: TeaDecryptedMessage | undefined, next: TeaDecryptedMessage) {
  return Boolean(previous && previous.roomId === next.roomId && previous.senderIdentityId === next.senderIdentityId &&
    previous.verified && !previous.decryptError && next.verified && !next.decryptError &&
    previous.roomSeq + 1 === next.roomSeq &&
    new Date(previous.createdAt).toDateString() === new Date(next.createdAt).toDateString());
}

const stamps = {
  sent: [CheckCheck, "已发送"],
  sending: [Clock3, "发送中"],
  failed: [CircleAlert, "发送失败"],
  unverified: [CircleAlert, "未核验"],
  verified: [ShieldCheck, "已核验"],
} as const;

interface DispatchProps {
  side: Message["senderKind"];
  avatar?: string;
  name: string;
  time: string;
  tag?: string;
  continuation: boolean;
  receipt?: keyof typeof stamps;
  children: ReactNode;
}

/** Text, image and quote keep their original message identity and order. */
export function RadioDispatch({ side, avatar, name, time, tag, continuation, receipt, children }: DispatchProps) {
  const stamp = receipt && stamps[receipt];
  const Icon = stamp?.[0];
  return (
    <div className={`ap-msg is-${side} rd-dispatch`} data-continues={continuation || undefined}>
      {!continuation && (
        <div className="ap-msg-meta">
          {avatar ? <img className="ap-msg-mini-avatar" src={avatar} alt="" /> : <RadioReceiver size={14} aria-hidden/>}
          <span className="ap-msg-sender truncate">{name}</span>
          {side === "owner_takeover" && <strong className="rd-byhand">我代发</strong>}
        </div>
      )}
      {children}
      <div className="rd-imprint">
        {tag && tag !== stamp?.[1] && <span>{tag}</span>}
        <time className="mono">{time}</time>
        {Icon && <span className="rd-stamp" data-state={receipt}><Icon size={12} aria-hidden />{stamp[1]}</span>}
      </div>
    </div>
  );
}
