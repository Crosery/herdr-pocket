import { useEffect, useState, type ReactNode } from "react";
import { QrCode, RotateCcw } from "lucide-react";
import type { TeaActiveInviteState } from "../lib/teaHouse";
import { PocketButton } from "./PocketUI";

export function PhoneInviteCode({
  invite,
  now,
  children,
}: {
  invite: TeaActiveInviteState | null;
  now: number;
  children: ReactNode;
}) {
  const [flipped, flip] = useState(false);
  const [image, setImage] = useState<{ url: string; src: string } | null>(null);
  const url = invite && invite.invite.expiresAt > now ? invite.url : "";
  useEffect(() => {
    if (!flipped || !url) return;
    let disposed = false;
    // A double-density ticket with four clear modules on all sides. No network or embedded avatar.
    void import("qrcode")
      .then(({ default: code }) => code.toDataURL(url, { width: 384, margin: 4 }))
      .then(
        (src) => {
          if (!disposed) setImage({ url, src });
        },
        () => {
          if (!disposed) setImage({ url, src: "" });
        },
      );
    return () => {
      disposed = true;
    };
  }, [url, flipped]);
  const show = flipped && url;
  return (
    <>
      {show ? (
        image?.url !== url ? (
          <span role="status">生成邀请码…</span>
        ) : image.src ? (
          <img className="ap-invite-code" alt="本次伙伴邀请二维码" src={image.src} width={192} height={192} />
        ) : (
          <span role="status">无法显示二维码，请复制下方链接</span>
        )
      ) : (
        children
      )}
      {url && (
        <PocketButton variant="ghost" size="sm" data-testid="phone-invite-flip" onClick={() => flip(!flipped)}>
          {show ? <RotateCcw size={14} /> : <QrCode size={14} />} {show ? "返回名片" : "出示邀请码"}
        </PocketButton>
      )}
    </>
  );
}
