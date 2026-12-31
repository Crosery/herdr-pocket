import { CheckCheck, CircleAlert, Clock3, ShieldCheck } from "lucide-react";
import { memo, useEffect, useState, type ReactNode } from "react";
import type { TeaDecryptedMessage } from "@herdr-pocket/protocol";
import type { AssistantPhoneMessage as Message } from "../lib/assistantPhoneState";

export type PhoneAvatarKind = "owner" | "external" | "assistant" | "group" | "account";

const MEANINGFUL_CHAR_RE = /[\p{Script=Han}\p{L}\p{N}]/u;

/** Extracts a single clean monogram initial (CJK or uppercase Latin/digit), never returning punctuation or emoji. */
export function pickPhoneAvatarInitial(name: string | undefined, kind: PhoneAvatarKind = "external"): string {
  const clean = typeof name === "string" ? name.trim() : "";
  if (clean) {
    for (const ch of Array.from(clean)) {
      if (MEANINGFUL_CHAR_RE.test(ch)) return ch.toUpperCase();
    }
  }
  if (kind === "owner") return "主";
  if (kind === "group") return "群";
  if (kind === "assistant") return "助";
  if (kind === "account") return "号";
  return "友";
}

export interface PhoneCircularAvatarProps {
  src?: string;
  name?: string;
  kind?: PhoneAvatarKind;
  size?: number;
  className?: string;
  testId?: string;
}

/** Circular avatar primitive with graceful Light/Dark monogram fallback when image is absent or errors. */
export const PhoneCircularAvatar = memo(function PhoneCircularAvatar({
  src,
  name,
  kind = "external",
  size = 22,
  className = "ap-msg-mini-avatar",
  testId,
}: PhoneCircularAvatarProps) {
  const cleanSrc = typeof src === "string" && src.trim() ? src.trim() : undefined;
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [cleanSrc]);

  if (cleanSrc && !broken) {
    return (
      <img
        src={cleanSrc}
        alt=""
        width={size}
        height={size}
        loading="lazy"
        className={`${className} ap-avatar-circle`}
        data-avatar-kind={kind}
        data-testid={testId}
        onError={() => setBroken(true)}
      />
    );
  }

  const initial = pickPhoneAvatarInitial(name, kind);
  return (
    <span
      className={`${className} ap-avatar-circle ap-avatar-fallback is-${kind}`}
      data-avatar-kind={kind}
      data-avatar-fallback="true"
      data-testid={testId}
      style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.48)) }}
      aria-hidden="true"
    >
      {initial}
    </span>
  );
});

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

function avatarKindFor(side: Message["senderKind"], name: string): PhoneAvatarKind {
  if (side === "assistant") return "assistant";
  if (side === "owner_takeover" || name === "主人" || name === "群内主人" || name === "你") return "owner";
  return "external";
}

/** Text, image and quote keep their original message identity and order. */
export function RadioDispatch({ side, avatar, name, time, tag, continuation, receipt, children }: DispatchProps) {
  const stamp = receipt && stamps[receipt];
  const Icon = stamp?.[0];
  // Avoid contradictory duplicate "生成失败 / 发送失败" labels when inbound generation timed out.
  const stampLabel = receipt === "failed" && tag === "生成失败" ? tag : stamp?.[1];
  return (
    <div className={`ap-msg is-${side} rd-dispatch`} data-continues={continuation || undefined}>
      {!continuation && (
        <div className="ap-msg-meta">
          <PhoneCircularAvatar
            src={avatar}
            name={name}
            kind={avatarKindFor(side, name)}
            size={22}
            className="ap-msg-mini-avatar"
          />
          <span className="ap-msg-sender truncate">{name}</span>
          {side === "owner_takeover" && <strong className="rd-byhand">我代发</strong>}
        </div>
      )}
      {children}
      <div className="rd-imprint">
        {tag && tag !== stampLabel && <span>{tag}</span>}
        <time className="mono">{time}</time>
        {Icon && stampLabel && <span className="rd-stamp" data-state={receipt}><Icon size={12} aria-hidden />{stampLabel}</span>}
      </div>
    </div>
  );
}
