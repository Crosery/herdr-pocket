/** Shared mobile and desktop settings widgets, independent of either pane layout. */
import { useEffect, useState } from "react";
import { Fingerprint, LogOut } from "lucide-react";
import { PocketBadge, PocketButton, PocketSelect, useToast, type SelectOption } from "../../components/PocketUI";
import { detectPlatform, getHostdStatus, isH5Web, type HostdLocalStatus } from "../../lib/bridge";
import { isPasskeySupported, recognizeWebDevice, registerDevicePasskey } from "../../lib/h5Identity";
import { setConfig, useClientConfig } from "../../lib/config";
import { isMockServer } from "../../lib/demoIdentity";
import { getActiveToken, signOut } from "../../lib/relay";
import { liveStore, settingsStore, updateSettings, type H5LayoutMode } from "../../lib/store";
import { ConfigSwitch, SetHeading, SetRow } from "./rows";

const DESKTOP = detectPlatform() === "macos" || detectPlatform() === "windows" || detectPlatform() === "linux";

/** general.theme as a segmented control; the app applies it at once and keeps the file in step. */
export function ThemeRow() {
  const toast = useToast();
  const theme = useClientConfig().general.theme;
  return (
    <SetRow title="明暗模式">
      <div className="segmented" role="radiogroup" aria-label="明暗模式">
        {(
          [
            ["system", "跟随系统"],
            ["light", "浅色"],
            ["dark", "深色"],
          ] as const
        ).map(([v, label]) => (
          <button
            key={v}
            role="radio"
            aria-checked={theme === v}
            className={theme === v ? "active" : ""}
            onClick={() => {
              updateSettings({ theme: v });
              void setConfig("general.theme", v).catch((e: Error) => toast(e.message, true));
            }}
          >
            {label}
          </button>
        ))}
      </div>
    </SetRow>
  );
}

/** Launch at login, close to tray and the local herdr-pocket login (desktop builds only). */
export function StartupRows() {
  if (!DESKTOP) return null;
  return (
    <>
      <SetHeading>启动与窗口</SetHeading>
      <ConfigSwitch k="general.launchAtLogin" about="开机自启" />
      <ConfigSwitch k="general.closeToTray" about="关闭时留在托盘" />
      <ConfigSwitch k="general.useLocalLogin" about="首次沿用本机登录" />
    </>
  );
}

const H5_LAYOUT_OPTIONS: SelectOption[] = [
  { value: "auto", label: "自动跟随设备（手机触控 / 桌面多窗格）" },
  { value: "mobile", label: "固定手机触控界面" },
  { value: "desktop", label: "固定桌面多窗格界面" },
];

export function H5LayoutModeRow() {
  const mode = settingsStore.use((s) => s.h5LayoutMode);
  if (!isH5Web()) return null;
  return (
    <SetRow title="网页端界面形态" about="可固定为手机触控布局或桌面分屏窗格，默认自动识别当前设备">
      <PocketSelect
        ariaLabel="网页端界面形态"
        value={mode}
        options={H5_LAYOUT_OPTIONS}
        onValueChange={(v) => updateSettings({ h5LayoutMode: v as H5LayoutMode })}
      />
    </SetRow>
  );
}

export function H5IdentityLockSection() {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const deviceId = settingsStore.use((s) => s.deviceId);
  const devices = liveStore.use((s) => s.devices);
  const [busy, setBusy] = useState(false);
  if (!isH5Web()) return null;

  const recognized = recognizeWebDevice();
  const current = deviceId ? devices[deviceId] : undefined;
  const passkeyLinked = Boolean(current?.passkeyLinked);
  const real = Boolean(server && !isMockServer(server));

  const bindPasskey = async () => {
    const token = getActiveToken();
    if (!server || !token) return;
    setBusy(true);
    try {
      const updated = await registerDevicePasskey(server, token);
      liveStore.set({ devices: { ...liveStore.get().devices, [updated.id]: updated } });
      toast("已绑定本机硬件通行密钥");
    } catch (e) {
      toast((e as Error).message || "通行密钥绑定失败", true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SetHeading>本机唯一身份锁</SetHeading>
      <SetRow
        title={recognized.name}
        about={deviceId ? `当前设备 ID：${deviceId}` : "尚未登录中转服务器"}
      >
        <PocketBadge tone={passkeyLinked ? "mint" : "pink"}>
          {passkeyLinked ? "已绑定通行密钥" : "防身份漂移已启用"}
        </PocketBadge>
      </SetRow>
      {real && isPasskeySupported() ? (
        <SetRow
          title="硬件通行密钥（Face ID / Touch ID / 指纹）"
          about="即使清理浏览器存储或切换无痕缓存，也可通过本机生物识别一键恢复同一设备 ID"
        >
          <PocketButton size="sm" variant="soft" disabled={busy} onClick={() => void bindPasskey()}>
            <Fingerprint size={14} />
            <span>{busy ? "正在绑定…" : passkeyLinked ? "重新绑定通行密钥" : "绑定通行密钥"}</span>
          </PocketButton>
        </SetRow>
      ) : null}
    </>
  );
}

/** The relay link as a word and a badge tone. */
export function linkLabel(link: string): { tone: "mint" | "lav" | "blush"; text: string } {
  return {
    tone: link === "online" ? "mint" : link === "connecting" ? "lav" : "blush",
    text: link === "online" ? "已连接" : link === "connecting" ? "正在连接" : link === "unauthorized" ? "授权失效" : link === "offline" ? "已断开" : "未连接",
  };
}

/** This computer's herdr-pocket state, read once and on demand. */
export function useHostdStatus() {
  const [hostd, setHostd] = useState<HostdLocalStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const recheck = () => {
    setChecking(true);
    void getHostdStatus()
      .then(setHostd)
      .finally(() => setChecking(false));
  };
  useEffect(recheck, []);
  return { hostd, checking, recheck };
}

export function SignOutBlock() {
  return (
    <>
      <SetHeading>退出</SetHeading>
      <SetRow title="退出并解绑这台设备" about="退出后需重新配对连接">
        <PocketButton size="sm" variant="danger" onClick={() => void signOut()}>
          <LogOut size={14} />
          <span>退出</span>
        </PocketButton>
      </SetRow>
    </>
  );
}
