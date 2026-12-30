import { useCallback, useEffect, useState } from "react";
import { ArrowRight, Bell, Copy, Download, ExternalLink, FileText, Fingerprint, FlaskConical, FolderOpen, Gauge, LogOut, QrCode, RefreshCw, RotateCcw, Server, Terminal, Trash2 } from "lucide-react";
import {
  DIRECT_SOURCE,
  RELEASES_PAGE,
  RELEASE_REPO,
  configKeySpec,
  effectiveUpdateChannel,
  isMirrorPrefix,
  isPrereleaseVersion,
  isRecommendedSourceForRegion,
  pickLowestLatency,
  sourceLabel,
  sourcePrefixes,
} from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketIconButton, PocketInput, PocketSelect, PocketSwitch, PocketTextarea, useToast, type SelectOption } from "../../components/PocketUI";
import { openInteractiveTutorialReplay } from "../../components/TutorialSandboxStage";
import { H5InstallAppCard } from "../../components/H5InstallAppCard";
import { ActiveAgentIconThemeRow, ActiveFileIconThemeRow, ActiveThemeRow } from "../../components/ThemeStorePanel";
import { StatusIndicatorSkinPicker } from "../../components/StatusIndicator";
import { OfficialServerLoginCard } from "../../components/OfficialServerLoginCard";
import { LocalHostDeps } from "../../components/LocalHostDeps";
import { CookieImportButton } from "../../components/CookieImport";
import { NotificationSoundGallery } from "../../components/NotificationSoundGallery";
import { serverLabel } from "../../components/Sidebar";
import { appVersion, copyToClipboard, detectPlatform, getHostdStatus, isH5Web, isTauri, openExternalUrl, type HostdLocalStatus } from "../../lib/bridge";
import { isPasskeySupported, recognizeWebDevice, registerDevicePasskey } from "../../lib/h5Identity";
import { readBrowserAutoCookieConfig } from "../../lib/autoCookieSync";
import { native, type CookieSource, type HrpCliStatus, type NotificationStatus, type ResourceUsage, type SoundCatalog } from "../../lib/native";
import {
  getCachedSoundCatalog, loadSoundCatalog,
  LONG_TASK_ALERT_THRESHOLD_MS,
  notifyWithSelectedSound,
} from "../../lib/alertSound";
import { refreshH5Bundle } from "../../lib/pwa";
import { clientConfigStore, setConfig, useClientConfig } from "../../lib/config";
import {
  checkForUpdate,
  currentRegion,
  describeInstalledVersionBadge,
  fetchReleaseNotes,
  formatUpToDateStatus,
  formatUpToDateToast,
  probeMirrorsNow,
  restartToApplyUpdate,
  startUpdateDownload,
  updateStore,
  type ReleaseNotes,
} from "../../lib/updates";
import { RichMarkdown } from "../../lib/markdown";
import { triggerDemoAttentionPreview } from "../../lib/attentionCenter";
import { quotaAlertPrefsStore } from "../../lib/hostQuotasStore";
import { isMockServer } from "../../lib/mock";
import { getActiveToken, getTransportTrafficSnapshot, refreshNotifyChannel, signOut } from "../../lib/relay";
import { formatTransportTrafficSummary, type TransportTrafficSnapshot } from "../../lib/transportTraffic";
import { liveStore, relTime, settingsStore, updateSettings, type H5LayoutMode } from "../../lib/store";
import { useWindowHidden } from "../../lib/layout";
import { openSettingsFrame } from "../../shell/shellStore";
import { resolveBrowserCookieDisclosure, resolveNotificationsDisclosure } from "./settingsGroups";
import { ConfigSelect, ConfigSwitch, PaneTitle, SetHeading, SetRow } from "./rows";
import {
  ChatDisplayModeRow,
  CompactTraceStyleRow,
  PortalDisplayModeRow,
  SidebarWorkspaceUxRows,
  TerminalSettingsSection,
  UiFontSettingsSection,
} from "./FramePanes";
import { ToolVersionsSection } from "./ToolVersions";

const PLATFORM_LABEL: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
  openharmony: "鸿蒙 NEXT",
  web: "浏览器",
};

const DESKTOP = detectPlatform() === "macos" || detectPlatform() === "windows" || detectPlatform() === "linux";

const REVEAL_LABEL = detectPlatform() === "macos" ? "在访达中显示" : detectPlatform() === "windows" ? "在资源管理器中显示" : "打开所在文件夹";

/**
 * Where config.json is, and which settings live there, on the relay, or only on this device.
 * The CLI (`herdr-pocket config`) and this app share the file; outside edits apply at once.
 */
function ConfigFileBlock() {
  const toast = useToast();
  const path = clientConfigStore.use((s) => s.path);
  const error = clientConfigStore.use((s) => s.error);
  const problems = clientConfigStore.use((s) => s.problems);
  if (!isTauri()) return null;
  return (
    <>
      <SetHeading>设置文件</SetHeading>
      <SetRow
        title="config.json"
        about={<span className="mono wrap-anywhere">{path || "本地设置"}</span>}
      >
        {path ? (
          <div className="row wrap" style={{ gap: 6, justifyContent: "flex-end" }}>
            <PocketButton
              size="sm"
              variant="soft"
              onClick={() =>
                void native
                  .configOpen()
                  .then((how) => how === "revealed" && toast("这个版本还不能直接打开，已在文件夹里选中它"))
                  .catch((e: Error) => toast(e.message, true))
              }
            >
              <FileText size={14} />
              <span>打开设置文件</span>
            </PocketButton>
            <PocketButton size="sm" variant="ghost" onClick={() => void native.configReveal().catch((e: Error) => toast(e.message, true))}>
              <FolderOpen size={14} />
              <span>{REVEAL_LABEL}</span>
            </PocketButton>
            <PocketButton
              size="sm"
              variant="ghost"
              onClick={async () => {
                const ok = await copyToClipboard(path);
                toast(ok ? "路径已复制" : "复制失败", !ok);
              }}
            >
              <Copy size={14} />
              <span>复制路径</span>
            </PocketButton>
          </div>
        ) : null}
      </SetRow>
      {error ? <div className="inline-alert">{error}</div> : null}
      {problems.length ? <div className="faint">{problems.map((p) => `${p.key || "文件"}：${p.message}`).join("；")}</div> : null}
    </>
  );
}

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

function GuideRow({ onReopenGuide }: { onReopenGuide: () => void }) {
  return (
    <>
      <SetHeading>新手实景引导</SetHeading>
      <SetRow title="重温新手引导" about="直接在真实工作台界面逐步高亮演示：添加电脑、手机扫码、创建空间、新建 Tab、分屏与右侧面板">
        <PocketButton size="sm" variant="soft" onClick={openInteractiveTutorialReplay}>
          开始引导
        </PocketButton>
      </SetRow>
      {isTauri() ? (
        <SetRow title="重新打开首次接入向导" about="重走本机连接与语音设置">
          <PocketButton size="sm" variant="ghost" onClick={onReopenGuide}>
            打开向导
          </PocketButton>
        </SetRow>
      ) : null}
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

export function GeneralPane({ onReopenGuide }: { onReopenGuide: () => void }) {
  const toast = useToast();
  const general = useClientConfig().general;
  const textSpec = configKeySpec("general.textScale");
  const textPresets = [90, 100, 115, 130].filter((v) => v >= (textSpec?.min ?? 80) && v <= (textSpec?.max ?? 160));
  return (
    <div className="pane">
      <PaneTitle title="通用" />
      <SetHeading>外观</SetHeading>
      <ThemeRow />
      <ActiveThemeRow />
      <ActiveFileIconThemeRow />
      <ActiveAgentIconThemeRow />
      <StatusIndicatorSkinPicker />
      <H5LayoutModeRow />
      <H5InstallAppCard />
      <SetRow title="文字大小" about={`当前 ${general.textScale}%`}>
        <div className="segmented">
          {textPresets.map((pct) => (
            <button
              key={pct}
              className={general.textScale === pct ? "active" : ""}
              onClick={() => void setConfig("general.textScale", pct).catch((e: Error) => toast(e.message, true))}
            >
              {pct === 100 ? "标准" : pct < 100 ? "小" : pct < 120 ? "大" : "特大"}
            </button>
          ))}
        </div>
      </SetRow>
      <UiFontSettingsSection />
      <ChatDisplayModeRow />
      <CompactTraceStyleRow />
      <PortalDisplayModeRow />
      <SidebarWorkspaceUxRows />
      <ConfigSwitch k="general.showShells" about="列出普通 Shell 终端" />
      {!isTauri() ? (
        <>
          <SetHeading>文件查看</SetHeading>
          <ConfigSwitch k="files.showHidden" about="显示以点号开头的隐藏文件与目录" />
          <ConfigSwitch k="files.showIgnored" about="显示 .gitignore 忽略的构建产物与依赖目录" />
        </>
      ) : null}
      {DESKTOP ? <TerminalSettingsSection /> : null}
      <StartupRows />
      <ConfigFileBlock />
      <GuideRow onReopenGuide={onReopenGuide} />
    </div>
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

export function ConnectionPane({ onConnectRelay, onPairPhone }: { onConnectRelay: () => void; onPairPhone: () => void }) {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const deviceName = settingsStore.use((s) => s.deviceName);
  const link = liveStore.use((s) => s.link);
  const devices = liveStore.use((s) => s.devices);
  const { hostd, checking, recheck } = useHostdStatus();
  const phones = Object.values(devices).filter((d) => d.kind === "viewer");
  const { tone: statusTone, text: statusText } = linkLabel(link);
  const h5 = isH5Web();
  return (
    <div className="pane">
      <PaneTitle title="连接" />
      <SetHeading>中转服务器</SetHeading>
      <SetRow title={serverLabel(server)} about={`设备名：${deviceName || "未命名"}`}>
        <PocketBadge tone={statusTone} pulse={link === "connecting"}>
          {statusText}
        </PocketBadge>
      </SetRow>
      <div className="row wrap" style={{ gap: 8, padding: "12px 0" }}>
        <PocketButton variant={h5 ? "soft" : "primary"} onClick={onPairPhone}>
          <QrCode size={15} />
          <span>{h5 ? "生成配对码" : "扫码连接手机"}</span>
        </PocketButton>
        <PocketButton variant="soft" onClick={onConnectRelay}>
          <Server size={15} />
          <span>连接别的中转服务器</span>
        </PocketButton>
        {server && !isMockServer(server) ? (
          <PocketButton
            variant="ghost"
            onClick={async () => {
              const ok = await copyToClipboard(server);
              toast(ok ? "服务器地址已复制" : "复制失败", !ok);
            }}
          >
            <Copy size={14} />
            <span>复制地址</span>
          </PocketButton>
        ) : null}
      </div>
      {phones.length ? (
        <SetRow title="已连接的手机和桌面端" about={phones.map((p) => `${p.name}（${p.online ? "在线" : `上次 ${relTime(p.lastSeenAt)}`}）`).join("、")} />
      ) : null}
      <OfficialServerLoginCard server={server} />
      <H5IdentityLockSection />
      {hostd ? (
        <>
          <SetHeading>本机服务</SetHeading>
          <div className="faint" style={{ paddingBottom: 10 }}>
            {hostd.configured
              ? `已登录（${hostd.deviceName || "本机"} → ${serverLabel(hostd.server ?? null)}）`
              : hostd.installed
                ? "已安装，请在终端运行 atma up 登录（兼容 hrp up）"
                : "本机未接入，安装并登录后可作为运行主机"}
          </div>
          <LocalHostDeps status={hostd} server={server && !isMockServer(server) ? server : undefined} checking={checking} onRecheck={recheck} />
        </>
      ) : null}

      <SignOutBlock />
    </div>
  );
}

function browserNotificationStatus(): NotificationStatus {
  if (typeof Notification === "undefined") {
    return { platform: "web", permission: "unknown", canOpenSettings: false, note: "当前浏览器环境不支持系统通知" };
  }
  const p = Notification.permission;
  return {
    platform: "web",
    permission: p === "granted" ? "granted" : p === "denied" ? "denied" : "notDetermined",
    canOpenSettings: false,
    note: p === "denied" ? "浏览器已拦截通知，请在地址栏站点权限中允许通知" : undefined,
  };
}

function permissionBadgeMeta(
  perm: NotificationStatus["permission"],
): { label: string; tone: "mint" | "warn" | "neutral" | "sky" } {
  switch (perm) {
    case "granted":
      return { label: "已授权", tone: "mint" };
    case "provisional":
      return { label: "静默授权", tone: "sky" };
    case "denied":
      return { label: "已关闭", tone: "warn" };
    case "notDetermined":
      return { label: "待授权", tone: "neutral" };
    default:
      return { label: "兼容模式", tone: "neutral" };
  }
}

export function NotificationsPane({ onOpenQuotas }: { onOpenQuotas?: () => void } = {}) {
  const toast = useToast();
  const denoise = settingsStore.use((s) => s.denoise);
  const notificationsOn = settingsStore.use((s) => s.notifications);
  const notifySuppressWhenFocused = settingsStore.use((s) => s.notifySuppressWhenFocused);
  const alertSound = settingsStore.use((s) => s.alertSound);
  const alertChimeOnlyLongTasks = settingsStore.use((s) => s.alertChimeOnlyLongTasks);
  const quotaAlertsEnabled = quotaAlertPrefsStore.use((s) => s.alertsEnabled);
  const quotaWarnRemainingPct = quotaAlertPrefsStore.use((s) => s.warnRemainingPct);

  const [catalog, setCatalog] = useState<SoundCatalog | null>(() => getCachedSoundCatalog());
  const [permStatus, setPermStatus] = useState<NotificationStatus | null>(() =>
    isTauri() ? null : browserNotificationStatus(),
  );
  const [testing, setTesting] = useState(false);

  const refreshPermissionStatus = useCallback(async () => {
    if (isTauri()) {
      const status = await native.notificationPermissionStatus();
      if (status) setPermStatus(status);
    } else {
      setPermStatus(browserNotificationStatus());
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void loadSoundCatalog().then((cat) => {
      if (alive) setCatalog(cat);
    });
    void refreshPermissionStatus();
    const onFocus = () => void refreshPermissionStatus();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshPermissionStatus]);

  const platformName = PLATFORM_LABEL[catalog?.platform ?? detectPlatform()] ?? "当前设备";
  const badge = permStatus ? permissionBadgeMeta(permStatus.permission) : null;
  const disclosure = resolveNotificationsDisclosure({ notificationsOn, alertSound, permission: permStatus?.permission });

  const handleOpenSystemSettings = useCallback(async () => {
    try {
      await native.notificationOpenSettings();
    } catch (e) {
      toast((e as Error).message, true);
    }
  }, [toast]);

  const handleSendTest = useCallback(async () => {
    setTesting(true);
    try {
      const res = await notifyWithSelectedSound(
        "Atmamis",
        `系统提醒测试（${platformName}）· 已按当前所选提示音播放`,
        {
          subtitle: "系统通知与提示音正常",
          category: "blocked",
          playSound: alertSound,
          forceForeground: true,
          skipDedup: true,
          source: "test",
        },
      );
      await refreshPermissionStatus();
      if (res.ok) {
        toast("测试通知已发送");
      } else if (res.status === "denied") {
        toast(res.detail || "系统通知权限已关闭，请前往系统设置开启", true);
      } else {
        toast(res.detail || "当前环境无法发送系统通知", true);
      }
    } finally {
      setTesting(false);
    }
  }, [alertSound, platformName, refreshPermissionStatus, toast]);

  return (
    <div className="pane notification-settings">
      <PaneTitle title="通知与提示音" />
      <ConfigSwitch
        k="general.notifications"
        about={`开启后，Agent 需要审批、提问、报错或完成任务时通过 ${platformName} 原生通知提醒`}
        onChanged={(v) => {
          updateSettings({ notifications: v });
          void refreshNotifyChannel();
        }}
      />
      {disclosure.showFocusSuppress ? (
        <SetRow title="窗口聚焦时静默系统通知" about="开启后，窗口在前台时隐藏系统横幅。正在查看的会话不响，其他会话仍按设置响铃。">
          <PocketSwitch checked={notifySuppressWhenFocused} onCheckedChange={(v) => updateSettings({ notifySuppressWhenFocused: v })} label="窗口聚焦时静默系统通知" />
        </SetRow>
      ) : null}
      {permStatus && disclosure.showPermissionRow ? (
        <SetRow
          title="系统通知权限"
          about={
            permStatus.permission === "denied"
              ? `${platformName} 当前未允许推送通知`
              : permStatus.note ||
                (isTauri()
                  ? `当前为 ${platformName} 原生通知通道；如果未看到横幅，请确认系统勿扰/专注模式未静音`
                  : "浏览器原生通知通道")
          }
        >
          <div className="sf-notify-status-row">
            {badge ? <PocketBadge tone={badge.tone}>{badge.label}</PocketBadge> : null}
            {permStatus.canOpenSettings ? (
              <PocketButton size="sm" variant="soft" onClick={() => void handleOpenSystemSettings()}>
                <ExternalLink size={13} />
                <span>打开系统设置</span>
              </PocketButton>
            ) : null}
            <PocketIconButton
              size="sm"
              tooltip="重新检测权限"
              aria-label="重新检测通知权限"
              onClick={() => void refreshPermissionStatus()}
            >
              <RefreshCw size={14} />
            </PocketIconButton>
          </div>
        </SetRow>
      ) : null}
      {permStatus?.permission === "denied" ? (
        <div className="inline-alert" style={{ marginTop: 8, marginBottom: 4 }}>
          <span>{permStatus.note || "系统通知权限已关闭，开启「允许通知」后即可收到桌面横幅。"}</span>
          {permStatus.canOpenSettings ? (
            <PocketButton size="sm" variant="primary" onClick={() => void handleOpenSystemSettings()}>
              前往开启
            </PocketButton>
          ) : null}
        </div>
      ) : null}

      <SetHeading>可视化提示音库</SetHeading>
      <SetRow
        title="启用提示音"
        about={
          catalog && catalog.systemSounds.length > 0
            ? `内置 9 种经典提示音 + ${platformName} 系统原生音（${catalog.systemSounds.length} 种）+ 自定义音频，点击卡片即可选中并试听`
            : "内置 9 种经典跨端提示音与自定义音频，桌面版额外支持 macOS / Windows / Linux 系统原生音"
        }
      >
        <PocketSwitch checked={alertSound} onCheckedChange={(v) => updateSettings({ alertSound: v })} label="启用提示音" />
      </SetRow>
      {disclosure.showSoundGallery ? (
        <>
          <NotificationSoundGallery catalog={catalog} disabled={!alertSound} platformName={platformName} />
          <SetRow title="仅长耗时任务完成时响铃" about={`任务用时满 ${LONG_TASK_ALERT_THRESHOLD_MS / 1000} 秒才播放完成提示音。审批、提问和报错不受时长限制。`}>
            <PocketSwitch checked={alertChimeOnlyLongTasks} onCheckedChange={(v) => updateSettings({ alertChimeOnlyLongTasks: v })} label="仅长耗时任务完成时响铃" />
          </SetRow>
        </>
      ) : null}

      <SetHeading>预览与测试</SetHeading>
      {isTauri() ? (
        <SetRow title="提醒小弹窗预览" about="触发示例审批、提问与完成提醒，预览窗口内提醒小弹窗与待办队列">
          <PocketButton size="sm" variant="soft" onClick={() => triggerDemoAttentionPreview()}>
            预览提醒效果
          </PocketButton>
        </SetRow>
      ) : null}
      <SetRow
        title="测试系统通知"
        about="立即发送一条前景系统横幅并播放当前所选提示音，验证 macOS / Windows / Linux 系统提醒通路"
      >
        <PocketButton
          size="sm"
          variant="soft"
          disabled={testing}
          data-testid="notify-test-btn"
          onClick={() => void handleSendTest()}
        >
          <Bell size={13} />
          <span>{testing ? "发送中…" : "发一条试试"}</span>
        </PocketButton>
      </SetRow>

      <SetHeading>订阅额度提醒</SetHeading>
      <SetRow
        title={
          <span className="sf-quotas-jump-title">
            <Gauge size={14} className="sf-quotas-jump-ic" aria-hidden="true" />
            <span>低额度预警与阈值</span>
            <PocketBadge tone={quotaAlertsEnabled ? "mint" : "neutral"}>
              {quotaAlertsEnabled ? `已开启 · 剩 ${quotaWarnRemainingPct}%` : "已关闭"}
            </PocketBadge>
          </span>
        }
        about={
          quotaAlertsEnabled
            ? `已开启多设备 OAuth 订阅低额度预警（剩余 <= ${quotaWarnRemainingPct}% 提醒），可在「订阅与额度」统一查看实时额度、账号余额并调整阈值`
            : "当前未开启低额度预警；前往「订阅与额度」可开启预警提醒并查看多设备实时订阅用量"
        }
      >
        <PocketButton
          size="sm"
          variant="soft"
          data-testid="notifications-open-quotas-btn"
          onClick={() => (onOpenQuotas ? onOpenQuotas() : openSettingsFrame("quotas"))}
        >
          <span>前往订阅与额度</span>
          <ArrowRight size={13} />
        </PocketButton>
      </SetRow>

      <SetHeading>和小羊通话</SetHeading>
      <SetRow title="通话降噪" about="系统回声消除与降噪">
        <PocketSwitch checked={denoise} onCheckedChange={(v) => updateSettings({ denoise: v })} label="通话降噪" />
      </SetRow>
    </div>
  );
}

export function BrowserPane() {
  const toast = useToast();
  const cfg = useClientConfig();
  const autoCookieCfg = readBrowserAutoCookieConfig(cfg.browser);
  const [home, setHome] = useState(cfg.browser.homePage);
  const [cookieSources, setCookieSources] = useState<CookieSource[]>([]);
  const [hrpStatus, setHrpStatus] = useState<HrpCliStatus | null>(null);
  useEffect(() => setHome(cfg.browser.homePage), [cfg.browser.homePage]);
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    void native.hrpCliStatus().then((st) => {
      if (alive) setHrpStatus(st);
    });
    return () => {
      alive = false;
    };
  }, [cfg.plugins.aiBrowser]);
  useEffect(() => {
    if (cfg.browser.cookieImport === "off" || !native.cookieImportSupported()) return;
    let alive = true;
    void native.listCookieSources().then(
      (list) => {
        if (alive) setCookieSources(list.filter((s) => s.importable));
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [cfg.browser.cookieImport]);

  const autoSourceOptions: SelectOption[] = [
    { value: "auto", label: "自动（最近使用的本机浏览器）" },
    { value: "chrome", label: "优先 Google Chrome" },
    ...cookieSources.map((s) => ({ value: s.id, label: s.label })),
  ];
  if (!autoSourceOptions.some((o) => o.value === autoCookieCfg.autoImportSource)) {
    autoSourceOptions.push({ value: autoCookieCfg.autoImportSource, label: autoCookieCfg.autoImportSource });
  }

  const cookieDisclosure = resolveBrowserCookieDisclosure({ cookieImport: cfg.browser.cookieImport, autoImportCookies: autoCookieCfg.autoImportCookies });
  return (
    <div className="pane">
      <PaneTitle title="浏览器与文件" />
      <SetHeading>内置浏览器</SetHeading>
      <SetRow title="主页" about="留空为空白页" stack>
        <PocketInput
          value={home}
          placeholder="https://example.com"
          onChange={(e) => setHome(e.target.value)}
          onBlur={() => {
            if (home.trim() === cfg.browser.homePage) return;
            void setConfig("browser.homePage", home.trim()).then(
              () => toast("主页已保存"),
              (e: Error) => toast(e.message, true),
            );
          }}
        />
      </SetRow>
      <ConfigSelect
        k="browser.searchEngine"
        options={[
          { value: "bing", label: "必应" },
          { value: "baidu", label: "百度" },
          { value: "google", label: "Google" },
          { value: "duckduckgo", label: "DuckDuckGo" },
        ]}
      />
      <ConfigSwitch k="browser.clearOnExit" about="退出时清理 Cookie 与缓存" />
      <SetHeading>登录状态</SetHeading>
      <ConfigSelect
        k="browser.cookieImport"
        about="仅本地导入常用浏览器 Cookie"
        options={[
          { value: "ask", label: "需要时可以导入" },
          { value: "off", label: "从不读取" },
        ]}
      />
      {cookieDisclosure.showCookieControls ? (
        <>
          <ConfigSwitch k="browser.autoImportCookies" about="启动与切回应用时自动同步本机 Chrome 等浏览器登录态（仅本机写入，不上传）" />
          {cookieDisclosure.showAutoImportSource ? (
            <SetRow title="自动同步来源" about="默认自动选择最近活跃的本机浏览器档案，也可固定指定浏览器档案">
              <PocketSelect ariaLabel="自动同步来源" value={autoCookieCfg.autoImportSource} options={autoSourceOptions} onValueChange={(v) => { void setConfig("browser.autoImportSource", v).then(() => toast("自动同步来源已更新"), (e: Error) => toast(e.message, true)); }} />
            </SetRow>
          ) : null}
          <SetRow title="现在导入"><CookieImportButton /></SetRow>
        </>
      ) : null}
      <SetHeading>命令行与 AI 联动（可选）</SetHeading>
      <SetRow
        title={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Terminal size={14} style={{ color: "var(--muted)", flex: "none" }} />
            <code className="mono">atma plugin browser</code>
            <PocketBadge tone={cfg.plugins.aiBrowser ? "mint" : "neutral"}>
              {cfg.plugins.aiBrowser ? "插件已启用" : "插件未启用"}
            </PocketBadge>
            {hrpStatus ? (
              <PocketBadge tone={hrpStatus.installed ? "sky" : "neutral"}>
                {hrpStatus.installed ? "CLI 已安装" : "CLI 未安装"}
              </PocketBadge>
            ) : null}
          </span>
        }
        about="在终端或外部 Agent 中通过统一命令驱动同一浏览器空间（兼容旧命令 hrp），可在「电脑与中继」管理 CLI 与动态索引 Skill"
      >
        <div className="row wrap" style={{ gap: 6, justifyContent: "flex-end" }}>
          <PocketButton
            size="sm"
            variant="ghost"
            onClick={async () => {
              const ok = await copyToClipboard("atma plugin browser --help");
              toast(ok ? "已复制命令" : "复制失败", !ok);
            }}
          >
            <Copy size={13} />
            <span>复制命令</span>
          </PocketButton>
          <PocketButton size="sm" variant="soft" onClick={() => openSettingsFrame("machines")}>
            <span>前往 CLI 与 Skill 设置</span>
            <ArrowRight size={13} />
          </PocketButton>
        </div>
      </SetRow>
      <SetHeading>文件查看</SetHeading>
      <ConfigSwitch k="files.showHidden" />
      <ConfigSwitch k="files.showIgnored" about="显示 .git / node_modules" />
    </div>
  );
}

function H5UpdatesPane() {
  return (
    <div className="pane">
      <PaneTitle title="更新" />
      <SetRow
        title={`当前网页端版本 v${appVersion()}`}
        about="线上网页端与手机桌面应用会自动跟随中转服务器更新，无需弹窗安装；也可手动立即刷新"
      >
        <PocketButton size="sm" variant="primary" onClick={() => void refreshH5Bundle()}>
          <RefreshCw size={14} />
          <span>刷新并载入最新版</span>
        </PocketButton>
      </SetRow>
      <ToolVersionsSection />
    </div>
  );
}

function DesktopUpdatesPane() {
  const toast = useToast();
  const st = updateStore.use((s) => s);
  // Re-renders when update.region or update.mirrors change, so the order shown stays current.
  const updateCfg = useClientConfig().update;
  const decision = currentRegion();
  const [notes, setNotes] = useState<ReleaseNotes | null | "loading">(null);
  const latest = st.info?.hasUpdate ? st.info.latest : null;
  useEffect(() => {
    if (!latest) return;
    if (st.info?.notes?.body) {
      setNotes(st.info.notes);
      return;
    }
    let alive = true;
    setNotes("loading");
    void fetchReleaseNotes().then((n) => alive && setNotes(n));
    return () => {
      alive = false;
    };
  }, [latest, st.info?.notes]);
  useEffect(() => {
    if (updateStore.get().probes.length === 0 && !updateStore.get().probing) {
      void probeMirrorsNow(false);
    }
  }, []);
  const candidateSources = sourcePrefixes(decision.region, updateCfg.mirrors);
  const ownCount = new Set(updateCfg.mirrors.filter(isMirrorPrefix)).size;
  const fastestSource = pickLowestLatency(st.probes, candidateSources);
  const fastestProbe =
    fastestSource !== undefined ? st.probes.find((p) => p.source === fastestSource && p.ok) : undefined;
  const fastestLabel = fastestProbe ? sourceLabel(fastestProbe.source) : "";
  const fastestMs = fastestProbe?.ms;
  const preferredValue = updateCfg.preferredSource || "auto";
  const rawSourceOptions: SelectOption[] = [
    {
      value: "auto",
      label: fastestLabel ? `自动 · ${fastestLabel}` : "自动（时区推荐 · 最低延迟）",
      ...(fastestMs !== undefined
        ? { badge: `${fastestMs} ms` }
        : st.probing
          ? { badge: "测速中" }
          : {}),
      tone: "accent",
    },
    ...candidateSources.map((s): SelectOption => {
      const value = s === DIRECT_SOURCE ? "direct" : s;
      const host = sourceLabel(s);
      const probe = st.probes.find((p) => p.source === s);
      const badge = !probe
        ? st.probing
          ? "测速中"
          : "待测速"
        : probe.ok
          ? `${probe.ms} ms`
          : probe.error === "slower than the winner"
            ? "待测速"
            : "不通";
      const recommended = isRecommendedSourceForRegion(s, decision.region, candidateSources, ownCount);
      const isFastest = fastestProbe !== undefined && fastestProbe.source === s;
      return {
        value,
        label: `${host}${recommended ? " · 时区推荐" : ""}${isFastest ? " · 最快" : ""}`,
        badge,
        ...(isFastest ? { tone: "accent" as const } : {}),
      };
    }),
  ];
  const sourceOptions = rawSourceOptions.some((o) => o.value === preferredValue)
    ? rawSourceOptions
    : [...rawSourceOptions, { value: preferredValue, label: `${sourceLabel(preferredValue)}（已设置）` }];
  const currentVer = appVersion();
  const versionBadge = describeInstalledVersionBadge(currentVer);
  const runningBeta = versionBadge.isBeta;
  const optedBeta = updateCfg.channel === "beta";
  const activeChannel = effectiveUpdateChannel(updateCfg.channel, currentVer);
  const foundBeta = Boolean(st.info?.hasUpdate && (st.info.prerelease || isPrereleaseVersion(st.info.latest)));
  const pageUrl = st.info?.pageUrl || RELEASES_PAGE;
  const phase = st.installPhase;
  const busy =
    phase === "downloading" ||
    phase === "verifying" ||
    phase === "staging" ||
    phase === "restarting";
  const pct = st.progress?.percent ?? null;

  let statusAbout = "还没检查过";
  if (st.checking) statusAbout = "正在向 GitHub 与镜像线路并发查询…";
  else if (st.error) statusAbout = st.error;
  else if (phase === "error" && st.installError) statusAbout = st.installError;
  else if (phase === "ready" && st.info) statusAbout = `v${st.info.latest} 已下载并校验通过，点击右侧重启完成更新`;
  else if (phase === "downloading" && st.progress) {
    const dlMb = (st.progress.downloadedBytes / (1024 * 1024)).toFixed(1);
    const totMb = st.progress.totalBytes ? ` / ${(st.progress.totalBytes / (1024 * 1024)).toFixed(1)} MB` : " MB";
    statusAbout = `正在下载更新（${dlMb}${totMb}${pct !== null ? ` · ${pct}%` : ""}）`;
  } else if (phase === "verifying") statusAbout = st.progress?.message || "正在校验 SHA-256…";
  else if (phase === "staging") statusAbout = st.progress?.message || "正在校验签名并准备安装…";
  else if (phase === "restarting") statusAbout = "正在重启并安装新版本…";
  else if (st.info) {
    statusAbout = st.info.hasUpdate
      ? foundBeta
        ? `发现测试版 v${st.info.latest}（手动更新）`
        : `发现新版本 v${st.info.latest}`
      : formatUpToDateStatus(st.info, st.checkedAt ? `（${relTime(st.checkedAt)}检查）` : "");
  } else if (st.checkedAt) {
    statusAbout = `上次检查：${relTime(st.checkedAt)}`;
  }

  return (
    <div className="pane">
      <PaneTitle title="更新" />
      <SetRow
        title={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span>当前版本 v{currentVer}</span>
            <PocketBadge tone={versionBadge.tone}>{versionBadge.label}</PocketBadge>
          </span>
        }
        about={statusAbout}
      >
        <div className="row wrap" style={{ gap: 6, justifyContent: "flex-end" }}>
          {st.info?.hasUpdate ? (
            phase === "ready" ? (
              <PocketButton size="sm" variant="primary" onClick={() => void restartToApplyUpdate()}>
                <RotateCcw size={14} />
                <span>立即重启并更新</span>
              </PocketButton>
            ) : busy ? (
              <PocketButton size="sm" variant="soft" disabled>
                <RefreshCw size={14} />
                <span>{phase === "staging" ? "准备中…" : phase === "verifying" ? "校验中…" : phase === "restarting" ? "重启中…" : `下载中${pct !== null ? ` ${pct}%` : "…"}`}</span>
              </PocketButton>
            ) : phase === "error" ? (
              <>
                <PocketButton size="sm" variant="primary" onClick={() => void startUpdateDownload()}>
                  <RefreshCw size={14} />
                  <span>重试下载</span>
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onClick={() => void openExternalUrl(st.info!.downloadUrl)}>
                  <ExternalLink size={14} />
                  <span>浏览器下载</span>
                </PocketButton>
              </>
            ) : (
              <PocketButton size="sm" variant="primary" onClick={() => void startUpdateDownload()}>
                <Download size={14} />
                <span>{foundBeta ? `立即下载测试版 v${st.info.latest}` : `立即下载更新 v${st.info.latest}`}</span>
              </PocketButton>
            )
          ) : null}
          <PocketButton
            size="sm"
            variant="soft"
            disabled={st.checking || busy}
            onClick={() =>
              void checkForUpdate("manual", undefined, activeChannel).then(
                (i) => i && !i.hasUpdate && toast(formatUpToDateToast(i)),
              )
            }
          >
            <RefreshCw size={14} />
            <span>{st.checking ? "检查中…" : activeChannel === "beta" ? "检查更新（含测试版）" : "检查更新"}</span>
          </PocketButton>
          {activeChannel === "stable" ? (
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={st.checking || busy}
              data-testid="check-beta-update-btn"
              onClick={() =>
                void checkForUpdate("manual", undefined, "beta").then((i) => {
                  if (!i) return;
                  if (i.hasUpdate) {
                    toast(isPrereleaseVersion(i.latest) ? `发现测试版 v${i.latest}` : `发现新版本 v${i.latest}`);
                  } else {
                    toast("当前没有更新的测试版");
                  }
                })
              }
            >
              <FlaskConical size={14} />
              <span>检查测试版更新</span>
            </PocketButton>
          ) : null}
        </div>
      </SetRow>
      {phase === "downloading" || phase === "verifying" || phase === "staging" ? (
        <div className="update-inline-progress" aria-hidden>
          <div className="update-toast-track">
            <div
              className={`update-toast-fill${pct === null || phase !== "downloading" ? " pulse" : ""}`}
              style={{ width: `${pct !== null ? Math.max(4, pct) : 100}%` }}
            />
          </div>
        </div>
      ) : null}
      {st.info?.hasUpdate ? (
        <div className="release-notes">
          {foundBeta ? (
            <div style={{ marginBottom: 8, display: "flex", alignItems: "center", gap: 6 }}>
              <PocketBadge tone="lav">Beta 测试版</PocketBadge>
              <span className="faint">测试版不会自动弹窗打扰，可在设置中手动下载体验</span>
            </div>
          ) : null}
          {notes === "loading" ? (
            <div className="faint">正在读取更新说明…</div>
          ) : notes ? (
            <>
              <div className="release-notes-body">
                <RichMarkdown text={notes.body.length > 2400 ? `${notes.body.slice(0, 2400)}…` : notes.body} />
              </div>
              <button className="link-btn" onClick={() => void openExternalUrl(notes.url || pageUrl)}>
                在网页上看完整说明
              </button>
            </>
          ) : (
            <button className="link-btn" onClick={() => void openExternalUrl(pageUrl)}>
              查看更新说明
            </button>
          )}
        </div>
      ) : null}
      <SetRow
        title={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span>接收测试版（Beta）</span>
            {optedBeta ? <PocketBadge tone="lav">Beta 通道</PocketBadge> : <PocketBadge tone="neutral">正式版通道</PocketBadge>}
          </span>
        }
        about={
          optedBeta
            ? "已加入 Beta 测试通道：自动获取最新测试版与正式版（正式版发布时将平滑升级到正式版）"
            : runningBeta
              ? "当前正在运行测试版，关闭后会在下一个正式版发布时自动回到正式版通道"
              : "默认关闭：仅正式版会自动弹窗提示；小迭代测试版不会打扰，可在此手动检查或开启"
        }
      >
        <PocketSwitch
          checked={optedBeta}
          label="接收测试版（Beta）"
          onCheckedChange={(checked) => {
            const nextChannel = checked ? "beta" : "stable";
            void setConfig("update.channel", nextChannel).then(
              () => {
                if (checked) {
                  toast("已切换至测试版（Beta）通道");
                  void checkForUpdate("manual", undefined, "beta");
                } else {
                  toast("已切回正式版通道");
                  const cur = updateStore.get();
                  if (!runningBeta && cur.info && isPrereleaseVersion(cur.info.latest) && cur.installPhase === "idle") {
                    updateStore.set({ info: null, dismissedVersion: null, minimized: false, supersededFrom: null });
                  }
                }
              },
              (e: Error) => toast(e.message, true),
            );
          }}
        />
      </SetRow>
      <ConfigSwitch k="update.autoCheck" about="有新正式版时右下角提示（测试版不会自动打扰正式版用户）" />
      <ConfigSelect
        k="update.checkIntervalHours"
        options={[
          { value: "0.25", label: "15 分钟" },
          { value: "0.5", label: "30 分钟（默认）" },
          { value: "1", label: "1 小时" },
          { value: "2", label: "2 小时" },
          { value: "6", label: "6 小时" },
          { value: "12", label: "12 小时" },
          { value: "24", label: "1 天" },
          { value: "72", label: "3 天" },
        ]}
      />
      <SetHeading>下载来源</SetHeading>
      <ConfigSelect
        k="update.region"
        about="按时区自动决定先后顺序"
        options={[
          {
            value: "auto",
            label:
              decision.reason === "env" || decision.reason === "config"
                ? "按时区自动"
                : `按时区自动（${decision.region === "cn" ? "镜像优先" : "直连优先"}）`,
          },
          { value: "cn", label: "镜像优先" },
          { value: "global", label: "GitHub 直连优先" },
        ]}
      />
      <SetRow title="镜像源" about="时区推荐优先，自动选最低延迟">
        <div className="row" style={{ gap: 8, alignItems: "center", justifyContent: "flex-end", minWidth: 0, maxWidth: "100%" }}>
          <div style={{ flex: "1 1 auto", minWidth: 0 }}>
            <PocketSelect
              ariaLabel="镜像源"
              value={preferredValue}
              options={sourceOptions}
              onValueChange={(v) => {
                void setConfig("update.preferredSource", v).catch((e: Error) => toast(e.message, true));
              }}
            />
          </div>
          <PocketButton
            size="sm"
            variant="soft"
            style={{ flexShrink: 0 }}
            disabled={st.probing}
            onClick={() =>
              void probeMirrorsNow(true).then((probes) => {
                const win = pickLowestLatency(probes, candidateSources);
                const hit = win !== undefined ? probes.find((p) => p.source === win && p.ok) : undefined;
                if (hit) toast(`测速完成：最快 ${sourceLabel(hit.source)}（${hit.ms} ms）`);
                else toast("测速完成：当前没有可用线路", true);
              })
            }
          >
            <RefreshCw size={14} />
            <span>{st.probing ? "测速中" : "测速"}</span>
          </PocketButton>
        </div>
      </SetRow>
      <MirrorsRow mirrors={updateCfg.mirrors} />
      <ToolVersionsSection />
    </div>
  );
}

export function UpdatesPane() {
  return isH5Web() ? <H5UpdatesPane /> : <DesktopUpdatesPane />;
}

/** update.mirrors: the user's own GitHub mirror prefixes, raced before the built-in ones. */
function MirrorsRow({ mirrors }: { mirrors: readonly string[] }) {
  const toast = useToast();
  const [text, setText] = useState(mirrors.join("\n"));
  useEffect(() => setText(mirrors.join("\n")), [mirrors]);
  const dirty = text.trim() !== mirrors.join("\n");
  const save = async () => {
    const list = text
      .split(/[\s,]+/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => (l.endsWith("/") ? l : `${l}/`));
    try {
      await setConfig("update.mirrors", list.length ? list : undefined);
      toast(list.length ? `已保存 ${list.length} 个自定义镜像` : "已清空自定义镜像");
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <SetRow title={configKeySpec("update.mirrors")?.label ?? "自定义镜像"} about="每行一个 https://.../，优先测速">
      <div className="stack" style={{ gap: 6, minWidth: 220 }}>
        <PocketTextarea rows={2} mono value={text} placeholder="https://mirror.example.com/" onChange={(e) => setText(e.target.value)} />
        {dirty ? (
          <PocketButton size="sm" variant="soft" onClick={() => void save()}>
            保存
          </PocketButton>
        ) : null}
      </div>
    </SetRow>
  );
}

function mb(bytes?: number | null): string {
  if (bytes === undefined || bytes === null) return "—";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

const RESOURCE_POLL_INTERVAL_MS = 5000;
const BYTES_PER_MIB = 1024 ** 2;
const BYTES_PER_GIB = 1024 ** 3;

export function PerformancePane() {
  const toast = useToast();
  const hidden = useWindowHidden();
  const cfg = useClientConfig().resources;
  const [u, setU] = useState<ResourceUsage | null>(null);
  const [polled, setPolled] = useState(false);
  const [traffic, setTraffic] = useState<TransportTrafficSnapshot>(() => getTransportTrafficSnapshot());
  // Sampled only while this pane is open and the window is visible.
  useEffect(() => {
    if (hidden) return;
    let alive = true;
    const look = () => {
      setTraffic(getTransportTrafficSnapshot());
      void native.getResourceUsage().then((x) => {
        if (!alive) return;
        setU(x);
        setPolled(true);
      });
    };
    look();
    const t = setInterval(look, RESOURCE_POLL_INTERVAL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [hidden]);
  const mainBytes = u?.process.footprintBytes ?? u?.process.rssBytes;
  const mem = mainBytes == null ? null : mainBytes + (u?.process.webviewBytes ?? 0);
  const memWarn = mem !== null && mem > cfg.memoryWarnMb * BYTES_PER_MIB;
  const diskWarn = u?.diskFreeBytes !== undefined && u.diskFreeBytes < cfg.diskWarnGb * BYTES_PER_GIB;
  const trafficSummary = formatTransportTrafficSummary(traffic);
  return (
    <div className="pane">
      <PaneTitle title="性能与资源" />
      {polled && !u ? <div className="faint" style={{ padding: "8px 0" }}>当前版本或平台读不到资源占用。</div> : null}
      {u ? (
        <div className="meter-grid">
          <div className={`meter${memWarn ? " warn" : ""}`}>
            <div className="faint">应用内存</div>
            <div className="meter-num num">{mb(mem)}</div>
            <div className="faint">
              主进程 {mb(mainBytes)}
              {u.process.webviewBytes != null && <> · WebView {mb(u.process.webviewBytes)}</>}
            </div>
          </div>
          <div className="meter">
            <div className="faint">CPU</div>
            <div className="meter-num num">{u.cpuPercent !== undefined ? `${u.cpuPercent.toFixed(1)}%` : "—"}</div>
            <div className="faint">{u.wakeupsPerSec !== undefined ? `唤醒 ${u.wakeupsPerSec.toFixed(1)} 次/秒` : "本进程"}</div>
          </div>
          <div className={`meter${diskWarn ? " warn" : ""}`}>
            <div className="faint">磁盘剩余</div>
            <div className="meter-num num">{mb(u.diskFreeBytes)}</div>
            <div className="faint">提醒线 {cfg.diskWarnGb} GB</div>
          </div>
          <div className="meter">
            <div className="faint">本地数据占用</div>
            <div className="meter-num num">{mb(u.logBytes + u.cacheBytes + u.browserDataBytes)}</div>
            <div className="faint">日志 {mb(u.logBytes)} · 缓存 {mb(u.cacheBytes)} · 浏览器 {mb(u.browserDataBytes)}</div>
          </div>
        </div>
      ) : null}
      {u?.warnings.length ? <div className="inline-alert">{u.warnings.join("；")}</div> : null}
      <SetHeading>传输通道</SetHeading>
      <SetRow title="直连 / 中继分流（启动后累计）" about={trafficSummary.detailLine.replace(/直连\/P2P/g, "加密直连")}>
        <PocketBadge tone={trafficSummary.badgeTone}>{trafficSummary.badgeLabel}</PocketBadge>
      </SetRow>
      <SetHeading>省电</SetHeading>
      <ConfigSelect
        k="resources.lowPower"
        about={u ? `当前${u.onBattery ? "电池" : "电源"}${u.lowPower ? " · 省电中" : ""}` : "自动省电"}
        options={[
          { value: "auto", label: "自动（用电池时开启）" },
          { value: "on", label: "一直开启" },
          { value: "off", label: "关闭" },
        ]}
      />
      <ConfigSelect k="resources.memoryWarnMb" options={[512, 1024, 2048, 4096].map((n) => ({ value: String(n), label: `${n} MB` }))} />
      <ConfigSelect k="resources.diskWarnGb" options={[1, 5, 10, 20, 50].map((n) => ({ value: String(n), label: `${n} GB` }))} />
      <SetHeading>清理</SetHeading>
      <SetRow title="清理缓存" about="清除缓存与内置浏览器数据">
        <PocketButton
          size="sm"
          variant="ghost"
          disabled={!native.available()}
          onClick={async () => {
            try {
              const freed = await native.clearCaches();
              toast(`清理了 ${mb(freed)}`);
            } catch (e) {
              toast((e as Error).message, true);
            }
          }}
        >
          <Trash2 size={14} />
          <span>清理</span>
        </PocketButton>
      </SetRow>
    </div>
  );
}

/** `onReopenGuide`: the settings frame has no 通用 section, so the guide row lives here. */
export function AboutPane({ onReopenGuide }: { onReopenGuide?: () => void } = {}) {
  const repo = `https://github.com/${RELEASE_REPO}`;
  const currentVer = appVersion();
  const versionBadge = describeInstalledVersionBadge(currentVer);
  return (
    <div className="pane">
      <PaneTitle title="关于" />
      <SetRow
        title={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span>Atmamis v{currentVer}</span>
            <PocketBadge tone={versionBadge.tone}>{versionBadge.label}</PocketBadge>
          </span>
        }
        about={`${PLATFORM_LABEL[detectPlatform()] ?? detectPlatform()} 版 · 开源许可 AGPL-3.0-only`}
      />
      <ConfigFileBlock />
      <SetHeading>链接</SetHeading>
      <SetRow title="项目主页">
        <PocketButton size="sm" variant="ghost" onClick={() => void openExternalUrl(repo)}>
          <ExternalLink size={14} />
          <span>打开</span>
        </PocketButton>
      </SetRow>
      <SetRow title="设置说明">
        <PocketButton size="sm" variant="ghost" onClick={() => void openExternalUrl(`${repo}/blob/main/docs/config.md`)}>
          <ExternalLink size={14} />
          <span>打开</span>
        </PocketButton>
      </SetRow>
      {onReopenGuide ? <GuideRow onReopenGuide={onReopenGuide} /> : null}
    </div>
  );
}
