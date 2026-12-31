import { useEffect, useState } from "react";
import { Clock3, Copy, RefreshCw } from "lucide-react";
import type { TeaActiveInviteState } from "../lib/teaHouse";
import { formatTeaCountdown } from "../lib/teaHouse";
import { PocketButton } from "./PocketUI";
import { PartnerPhoneBumpStage } from "./PartnerPhoneBumpStage";
import "../styles/phone-invitation.css";

/** A stale renderer or an asynchronous QR encoder must never revive a revoked or expired ticket. */
export function validInviteUrl(invite: TeaActiveInviteState | null, now: number): string {
  return invite && Number.isFinite(invite.invite.expiresAt) && invite.invite.expiresAt > now ? invite.url : "";
}

function Code({ url }: { url: string }) {
  const [image, setImage] = useState<string>();
  useEffect(() => {
    let disposed = false;
    // Generate only on the device. The quiet zone is part of the image; nothing covers it.
    void import("qrcode")
      .then(({ default: code }) => code.toDataURL(url, { width: 512, margin: 4 }))
      .then(src => { if (!disposed) setImage(src); }, () => { if (!disposed) setImage(""); });
    return () => { disposed = true; };
  }, [url]);
  return image ? (
    <img className="ap-invite-code" alt="本次伙伴邀请二维码" src={image} width={200} height={200} draggable={false} />
  ) : (
    <span role="status">{image === undefined ? "正在生成二维码…" : "二维码不可用，请复制邀请链接"}</span>
  );
}

interface InviteProps {
  invite: TeaActiveInviteState | null;
  now: number;
  name: string;
  profileName?: string;
  groupName?: string;
  avatar: { avatarId: string; sourceKind: string; animatedSrc: string };
  flash: boolean;
  busy: boolean;
  error?: string | null;
  onFlash: () => void;
  onCopy: () => void;
  onRotate: () => void;
}

export function PhoneInviteCode(props: InviteProps) {
  const { invite, now, name, profileName, groupName, avatar, flash, busy, error } = props;
  const url = validInviteUrl(invite, now);
  const waiting = busy || (!invite && !error);
  const expired = Boolean(invite && !url);
  const title = groupName || name;
  const subtitle = groupName ? name + " 邀请你加入群聊"
    : profileName && profileName !== name ? "伙伴名片：" + profileName : "扫码添加伙伴";
  const [copyPulse, setCopyPulse] = useState(0);
  const bumpTrigger = url ? `${url}#${copyPulse}` : null;
  return (
    <div className="phone-invite-content">
      <div className="phone-invite-person">
        <PocketButton type="button" variant="ghost" className={`tea-av-btn${flash ? " is-flash" : ""}`}
          data-testid="tea-invite-avatar-pulse-btn" aria-label={name + "的头像"} onClick={() => {
            setCopyPulse((n) => n + 1);
            props.onFlash();
          }}>
          <img src={avatar.animatedSrc} alt="" data-avatar-id={avatar.avatarId} data-avatar-kind={avatar.sourceKind} />
        </PocketButton>
        <div>
          <strong title={title} className="truncate">{title}</strong>
          <span title={subtitle}>{subtitle}</span>
        </div>
      </div>
      <div style={{ width: "100%", marginBottom: 10 }}>
        <PartnerPhoneBumpStage
          selfName={title}
          selfAvatarSrc={avatar.animatedSrc}
          hasInvite={Boolean(url)}
          triggerKey={bumpTrigger}
          compact
          onReplay={props.onFlash}
        />
      </div>
      <div className="phone-invite-square" data-state={waiting ? "busy" : url ? "ready" : "expired"}>
        {waiting ? <span role="status">正在准备邀请…</span>
          : url ? <Code key={url} url={url} />
          : expired ? <span role="status">邀请已过期</span>
          : <span role="alert" className="tea-invite-error-note" data-testid="tea-invite-error-note">{error}</span>}
      </div>
      <div className="phone-invite-time">
        {url && !busy && <><Clock3 size={14} aria-hidden />
          <span>一次有效 · <b className="num" data-testid="tea-invite-countdown">{formatTeaCountdown(invite!.invite.expiresAt, now)}</b> 后过期</span>
        </>}
      </div>
      <div className="phone-invite-actions">
        {url && <PocketButton variant="primary" data-testid="tea-copy-invite-btn" disabled={busy} onClick={() => {
          setCopyPulse((n) => n + 1);
          props.onCopy();
        }}>
          <Copy size={15} aria-hidden />复制邀请链接
        </PocketButton>}
        <PocketButton variant={url ? "ghost" : "primary"} data-testid="tea-rotate-invite-btn"
          disabled={waiting} onClick={props.onRotate} title={url ? "作废旧邀请并换新" : undefined}>
          <RefreshCw size={14} aria-hidden />{url ? "换新" : expired ? "重新生成邀请" : "重试"}
        </PocketButton>
      </div>
      <details className="phone-invite-details">
        <summary>链接与隐私</summary>
        {url && !busy && <div className="phone-invite-link" data-testid="tea-invite-url-text">{url}</div>}
        <p>只把邀请交给你想添加的人。聊天内容仅供参与者查看，向助理咨询时只发送你选定的摘录。</p>
      </details>
    </div>
  );
}
