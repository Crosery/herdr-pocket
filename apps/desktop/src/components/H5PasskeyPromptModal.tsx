import { useState } from "react";
import { AlertCircle, Fingerprint } from "lucide-react";
import { reconfirmWithPasskey, registerDevicePasskey } from "../lib/h5Identity";
import type { PasskeyPromptRequest } from "../lib/firstRunOverlayCoordinator";
import { applyAuthenticatedPairResponse, getActiveToken } from "../lib/relay";
import { liveStore } from "../lib/store";
import { PocketButton, PocketModal, useToast } from "./PocketUI";

/**
 * Dedicated H5 Passkey identity confirmation modal.
 * Only mounted when `firstRunOverlayCoordinator` selects `"passkey"` as the sole active
 * first-run overlay so it never collides with interactive tutorial or assistant onboarding.
 */
export function H5PasskeyPromptModal({
  open,
  prompt,
  onCompleted,
  onDeferred,
}: {
  open: boolean;
  prompt: PasskeyPromptRequest | null;
  onCompleted: () => void;
  onDeferred: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState<"register" | "switch" | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const handleDefer = () => {
    if (busy !== null) return;
    setErr(null);
    onDeferred();
  };

  return (
    <PocketModal
      open={open && Boolean(prompt)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleDefer();
      }}
      title="使用通行密钥确认唯一身份"
      subtitle="绑定后，后续在任何新设备或新浏览器都可用通行密钥直接回到当前身份，避免重复设备。"
      width={440}
    >
      {prompt ? (
        <div className="stack" style={{ gap: 14 }}>
          {err ? (
            <div className="inline-alert" role="alert">
              <AlertCircle size={16} />
              <span>{err}</span>
            </div>
          ) : null}
          <div className="muted">
            当前已接入身份 <strong style={{ color: "var(--ink)" }}>{prompt.deviceName}</strong>（
            <span className="mono">{prompt.deviceId}</span>）。你可以用 Face ID / Touch ID / 指纹锁定此身份，或直接切回之前绑定过通行密钥的旧身份。
          </div>
          <div className="stack" style={{ gap: 8 }}>
            <PocketButton
              variant="primary"
              disabled={busy !== null}
              onClick={async () => {
                const tok = getActiveToken();
                if (!tok) return;
                setBusy("register");
                setErr(null);
                try {
                  const updated = await registerDevicePasskey(prompt.server, tok);
                  liveStore.set({ devices: { ...liveStore.get().devices, [updated.id]: updated } });
                  toast("已用通行密钥锁定唯一身份");
                  onCompleted();
                } catch (e) {
                  setErr((e as Error)?.message || "通行密钥绑定失败，可稍后在“设置 -> 本机唯一身份锁”绑定");
                } finally {
                  setBusy(null);
                }
              }}
            >
              <Fingerprint size={15} />
              <span>{busy === "register" ? "正在验证通行密钥…" : "创建并绑定通行密钥"}</span>
            </PocketButton>
            <PocketButton
              variant="soft"
              disabled={busy !== null}
              onClick={async () => {
                const tok = getActiveToken();
                setBusy("switch");
                setErr(null);
                try {
                  const switched = await reconfirmWithPasskey(prompt.server, tok ?? undefined);
                  await applyAuthenticatedPairResponse(prompt.server, switched);
                  toast(`已回到原身份 ${switched.device.name}`);
                  onCompleted();
                } catch (e) {
                  setErr((e as Error)?.message || "未匹配到已有通行密钥或验证已取消");
                } finally {
                  setBusy(null);
                }
              }}
            >
              <Fingerprint size={15} />
              <span>{busy === "switch" ? "正在恢复原身份…" : "已有通行密钥？回到上一个身份"}</span>
            </PocketButton>
            <PocketButton variant="ghost" disabled={busy !== null} onClick={handleDefer}>
              稍后再说
            </PocketButton>
          </div>
        </div>
      ) : null}
    </PocketModal>
  );
}
