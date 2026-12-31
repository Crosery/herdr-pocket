import { useEffect, useRef, useState } from "react";
import { Blocks, ChevronLeft, ChevronRight, Cloud, FlaskConical, Gauge, GraduationCap, Link2, LogOut, Mic, QrCode, RefreshCw, ScrollText, Sliders, Sparkles } from "lucide-react";
import type { PortalDisplayMode } from "@herdr-pocket/protocol";
import { ACTION_CHAIN_PLUGIN_ID, isSameOfficialRelayServer, PROTOCOL_VERSION, readOfficialRelayUrl, resolveActionChainPluginState } from "@herdr-pocket/protocol";
import { assistantStore } from "../lib/assistant";
import { H5InstallAppCard } from "../components/H5InstallAppCard";
import { XiaoyangOrb } from "../components/MascotAndVendor";
import { PocketButton, PocketIconButton, PocketModal, PocketSwitch, fs } from "../components/PocketUI";
import { ActiveAgentIconThemeRow, ActiveThemeRow } from "../components/ThemeStorePanel";
import { openInteractiveTutorialReplay } from "../components/TutorialSandboxStage";
import { VoiceInputSetup } from "../components/VoiceInput";
import { serverLabel } from "../components/Sidebar";
import { appVersion, isH5Web } from "../lib/bridge";
import { pluginStore } from "../lib/extensions";
import { signOut } from "../lib/relay";
import { liveStore, settingsStore, updateSettings, type ThemeChoice } from "../lib/store";
import { availableThemes, getThemePack, themeStore } from "../lib/themes";
import { isDesktopUpdateBadgeVisible, updateStore } from "../lib/updates";
import { classifyServerMode } from "../shell/ShellSidebar";
import { MobileAssistantConfigPanel } from "../components/AssistantPhoneConfigSubPages";
import type { AssistantConfigDeepLink } from "../lib/phoneNavigation";
import { ExperimentalPane } from "../views/settings/ExperimentalPane";
import { LogsPane } from "../views/settings/LogsPane";
import { UpdatesPane } from "../views/settings/Panes";
import { PluginsPane, type MarketplaceTab } from "../views/settings/PluginsPane";
import { QuotasPane } from "../views/settings/QuotasPane";
import { ExperimentalSettingsWeb } from "./ExperimentalSettingsWeb";

type SubPane = "quotas" | "experimental" | "assistant" | "extensions" | "display" | "voice" | "updates" | "logs" | null;

const LINK_LABELS: Record<string, string> = {
  idle: "未连接",
  connecting: "正在连接…",
  online: "已连接",
  offline: "断开重连中",
  unauthorized: "授权失效",
};

const SCALES = [
  { value: 0.85, label: "小", glyph: 12 },
  { value: 1, label: "标准", glyph: 15 },
  { value: 1.15, label: "大", glyph: 18 },
  { value: 1.3, label: "特大", glyph: 21 },
] as const;

const THEMES: Array<{ value: ThemeChoice; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const PORTAL_MODES: Array<{ value: PortalDisplayMode; label: string }> = [
  { value: "collapsed", label: "默认收起" },
  { value: "fan", label: "叠牌露头" },
  { value: "tile", label: "平铺" },
  { value: "cascade", label: "叠列" },
];

import type { MobileTabId } from "./MobileAppShell";

export interface MobileAssistantSettingsDeepLink {
  readonly tab: AssistantConfigDeepLink;
  readonly seq: number;
  readonly returnTo?: MobileTabId;
}

export function MobileSettingsTab({
  onPairPhone,
  onConnectRelay,
  onSubPaneChange,
  assistantDeepLink,
  onBackToTab,
}: {
  onPairPhone: () => void;
  onConnectRelay: () => void;
  onSubPaneChange?: (open: boolean) => void;
  assistantDeepLink?: MobileAssistantSettingsDeepLink | null;
  onBackToTab?: (tab: MobileTabId) => void;
}) {
  const server = settingsStore.use((s) => s.server);
  const deviceName = settingsStore.use((s) => s.deviceName);
  const theme = settingsStore.use((s) => s.theme);
  const textScale = settingsStore.use((s) => s.textScale);
  const portalDisplayMode = settingsStore.use((s) => s.portalDisplayMode);
  const showShells = settingsStore.use((s) => s.showShells);
  const mobileUiV3 = settingsStore.use((s) => s.mobileUiV3);
  const link = liveStore.use((s) => s.link);
  const rttMs = liveStore.use((s) => s.rttMs);
  const themeState = themeStore.use((s) => s);
  const installedPlugins = pluginStore.use((s) => s.installed);
  const assistantSettings = assistantStore.use((s) => s.settings);
  const actionChainRemoteOnly =
    !installedPlugins.some((p) => p.pack.id === ACTION_CHAIN_PLUGIN_ID) &&
    resolveActionChainPluginState({
      localInstalled: false,
      enabled: assistantSettings.actionChainEnabled,
      backend: assistantSettings.actionChainBackend ?? null,
    }).installed;
  const installedPluginsCount = installedPlugins.length + (actionChainRemoteOnly ? 1 : 0);
  const installedThemesCount = availableThemes(themeState).length;
  const activeThemeLabel = getThemePack(themeState.activeId, themeState)?.nameZh ?? "极简纯白";
  const hasUpdate = updateStore.use((s) => !isH5Web() && isDesktopUpdateBadgeVisible(s));

  const [subPane, setSubPaneState] = useState<SubPane>(() => (assistantDeepLink ? "assistant" : null));
  const [extTab, setExtTab] = useState<MarketplaceTab>("all");
  const [assistantTab, setAssistantTab] = useState<AssistantConfigDeepLink>(() => assistantDeepLink?.tab ?? "models");
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const deepLinkReturnTabRef = useRef<MobileTabId | null>(assistantDeepLink?.returnTo ?? null);
  const handledDeepLinkSeqRef = useRef<number>(assistantDeepLink?.seq ?? 0);

  useEffect(() => {
    if (!assistantDeepLink || assistantDeepLink.seq === handledDeepLinkSeqRef.current) return;
    handledDeepLinkSeqRef.current = assistantDeepLink.seq;
    deepLinkReturnTabRef.current = assistantDeepLink.returnTo ?? null;
    setAssistantTab(assistantDeepLink.tab);
    setSubPaneState("assistant");
    onSubPaneChange?.(true);
  }, [assistantDeepLink, onSubPaneChange]);

  const openSubPane = (pane: SubPane, nextExtTab?: MarketplaceTab) => {
    if (pane === "extensions") setExtTab(nextExtTab ?? "all");
    if (pane !== "assistant") deepLinkReturnTabRef.current = null;
    setSubPaneState(pane);
    onSubPaneChange?.(pane !== null);
  };

  const handleSubPaneBack = () => {
    const returnTab = subPane === "assistant" ? deepLinkReturnTabRef.current : null;
    deepLinkReturnTabRef.current = null;
    openSubPane(null);
    if (returnTab && onBackToTab) onBackToTab(returnTab);
  };

  if (mobileUiV3) {
    return (
      <ExperimentalSettingsWeb
        onPairPhone={onPairPhone}
        onConnectRelay={onConnectRelay}
        onSubPaneChange={onSubPaneChange}
      />
    );
  }

  if (subPane) {
    const title =
      subPane === "quotas"
        ? "订阅与额度"
        : subPane === "experimental"
          ? "实验性功能"
          : subPane === "assistant"
            ? (assistantTab === "memories" ? "全部助理记忆" : "小羊助理设置")
            : subPane === "extensions"
              ? "扩展市场"
              : subPane === "display"
                ? "显示与排版"
                : subPane === "voice"
                  ? "降噪、声纹与试听"
                  : subPane === "updates"
                    ? "组件与版本更新"
                    : "运行日志与诊断";
    return (
      <div className="mp-detail-root">
        <div className="mp-detail-header">
          <div className="mp-detail-top">
            <PocketIconButton
              size="sm"
              tooltip={deepLinkReturnTabRef.current ? "返回" : "返回设置"}
              data-testid="mobile-settings-subpane-back"
              onClick={handleSubPaneBack}
            >
              <ChevronLeft size={18} />
            </PocketIconButton>
            <div className="grow truncate" style={{ fontWeight: 800, fontSize: fs(16) }}>{title}</div>
          </div>
        </div>
        <div className="mp-scroll">
          {subPane === "quotas" ? <QuotasPane /> : null}
          {subPane === "experimental" ? <ExperimentalPane /> : null}
          {subPane === "assistant" ? <MobileAssistantConfigPanel subTab={assistantTab} onSubTab={setAssistantTab} /> : null}
          {subPane === "extensions" ? <PluginsPane embedded initialTab={extTab} /> : null}
          {subPane === "voice" ? <VoiceInputSetup audioOnly /> : null}
          {subPane === "display" ? (
            <div className="mp-card stack" style={{ gap: 14 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: fs(13.5), marginBottom: 8 }}>文字大小 · {Math.round(textScale * 100)}%</div>
                <div className="mp-scale-grid">
                  {SCALES.map((sc) => {
                    const active = Math.abs(textScale - sc.value) < Number.EPSILON;
                    return (
                      <button
                        key={sc.value}
                        type="button"
                        aria-pressed={active}
                        className={`mp-scale-tile${active ? " active" : ""}`}
                        onClick={() => updateSettings({ textScale: sc.value })}
                      >
                        <span style={{ fontSize: sc.glyph, fontWeight: 800, lineHeight: 1.1 }}>A</span>
                        <span style={{ fontSize: 11.5, fontWeight: 700 }}>{sc.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div style={{ fontWeight: 700, fontSize: fs(13.5), marginBottom: 8 }}>跨端小窗默认显示</div>
                <div className="mp-seg" role="tablist" aria-label="跨端小窗默认显示">
                  {PORTAL_MODES.map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      role="tab"
                      aria-selected={portalDisplayMode === m.value}
                      className={`mp-seg-btn${portalDisplayMode === m.value ? " active" : ""}`}
                      onClick={() => updateSettings({ portalDisplayMode: m.value })}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="between" style={{ paddingTop: 8, borderTop: "1px solid var(--mp-divider)" }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: fs(14) }}>显示普通终端</div>
                  <div className="faint" style={{ fontSize: fs(12) }}>在 Agents 列表包含非 AI 的 Shell 终端</div>
                </div>
                <PocketSwitch
                  checked={showShells}
                  onCheckedChange={(v) => updateSettings({ showShells: v })}
                  label="显示普通终端"
                />
              </div>
            </div>
          ) : null}
          {subPane === "updates" ? <UpdatesPane /> : null}
          {subPane === "logs" ? <LogsPane /> : null}
        </div>
      </div>
    );
  }

  const dotColor = link === "online" ? "var(--mint-text)" : link === "connecting" ? "var(--mp-lavender)" : "var(--mp-error)";
  const serverMode = classifyServerMode(server);
  const officialRelayUrl = readOfficialRelayUrl();
  const canSwitchToOfficialHk = Boolean(officialRelayUrl && !isSameOfficialRelayServer(server, officialRelayUrl));
  const scaleLabel = SCALES.find(sc => sc.value === textScale)?.label ?? Math.round(textScale * 100) + "%";
  const portalLabel = PORTAL_MODES.find((m) => m.value === portalDisplayMode)?.label ?? "默认收起";

  return (
    <div className="mp-scroll">
      <h1 className="cute-font mp-page-title">设置</h1>
      <div className="mp-page-sub">让小羊更合你心意</div>

      {/* Hero Profile Card */}
      <div className="mp-settings-hero">
        <div className="row" style={{ gap: 12 }}>
          <XiaoyangOrb mood={link === "online" ? "hello" : "waiting"} size={52} />
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="truncate" style={{ fontWeight: 800, fontSize: fs(17) }}>{deviceName}</div>
            <div
              className="faint truncate"
              style={{ fontSize: fs(12.5) }}
              title={server ? serverLabel(server) : undefined}
              data-server-mode={serverMode.mode}
            >
              {serverMode.label}
            </div>
            <div className="row" style={{ gap: 6, marginTop: 4, fontSize: fs(12.5) }}>
              <span style={{ width: 8, height: 8, borderRadius: 4, background: dotColor, display: "inline-block" }} />
              <span style={{ fontWeight: 700 }}>{LINK_LABELS[link] ?? link}</span>
              {typeof rttMs === "number" && rttMs > 0 ? (
                <span className="faint num">· {rttMs} ms</span>
              ) : null}
            </div>
          </div>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          {canSwitchToOfficialHk ? (
            <PocketButton size="sm" variant="primary" data-testid="h5-switch-official-hk-btn" onClick={onConnectRelay}>
              <Cloud size={14} />
              切用官方香港服务器
            </PocketButton>
          ) : null}
          <PocketButton size="sm" variant="soft" onClick={onPairPhone}>
            <QrCode size={14} />
            配对其他设备
          </PocketButton>
          <PocketButton size="sm" variant="ghost" onClick={onConnectRelay}>
            <Link2 size={14} />
            切换服务器
          </PocketButton>
        </div>
      </div>

      {/* Multi-host subscriptions & quotas */}
      <div className="mp-section-head"><span>订阅与额度</span></div>
      <div className="mp-card-list">
        <button
          type="button"
          className="mp-setting-row"
          data-testid="mobile-settings-quotas"
          onClick={() => openSubPane("quotas")}
        >
          <div className="row" style={{ gap: 10, minWidth: 0 }}>
            <Gauge size={17} style={{ color: "var(--mp-accent-text)", flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: fs(14) }}>订阅与额度</div>
              <div className="faint truncate" style={{ fontSize: fs(12) }}>多设备 OAuth 订阅、余额与低额度预警</div>
            </div>
          </div>
          <ChevronRight size={16} className="faint" />
        </button>
        <button
          type="button"
          className="mp-setting-row"
          style={{ borderTop: "1px solid var(--mp-divider)" }}
          data-testid="mobile-settings-experimental"
          onClick={() => openSubPane("experimental")}
        >
          <div className="row" style={{ gap: 10, minWidth: 0 }}>
            <FlaskConical size={17} style={{ color: "var(--mp-accent-text)", flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: fs(14) }}>实验性功能</div>
              <div className="faint truncate" style={{ fontSize: fs(12) }}>Atma 自动跨会话协作、蜂群与特殊模式适配</div>
            </div>
          </div>
          <ChevronRight size={16} className="faint" />
        </button>
      </div>

      {/* Appearance & Display (streamlined: Theme stays inline, typography & portal live in subpage) */}
      <div className="mp-section-head"><span>外观与显示</span></div>
      <div className="mp-card-list">
        <div
          className="between"
          style={{ padding: "11px 14px", borderBottom: "1px solid var(--mp-divider)", gap: 10 }}
          data-testid="setting-mobile-ui-v3"
        >
          <div className="row" style={{ gap: 10, minWidth: 0 }}>
            <Sparkles size={17} style={{ color: "var(--mp-accent-text)", flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: fs(14) }}>实验性新版界面（v3）</div>
              <div className="faint" style={{ fontSize: fs(12) }}>
                {mobileUiV3 ? "已启用简洁聚焦布局、贴底导航栏与精简设置，关闭即刻切回经典界面" : "体验聚焦对话/会话、贴底导航栏与精简分组设置"}
              </div>
            </div>
          </div>
          <PocketSwitch
            checked={mobileUiV3}
            onCheckedChange={(v) => updateSettings({ mobileUiV3: v })}
            label="实验性新版界面（v3）"
          />
        </div>
        <div style={{ padding: "10px 14px", display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontWeight: 700, fontSize: fs(13.5) }}>明暗模式</div>
          <div className="mp-seg" role="tablist" aria-label="明暗模式">
            {THEMES.map((t) => (
              <button
                key={t.value}
                type="button"
                role="tab"
                aria-selected={theme === t.value}
                className={`mp-seg-btn${theme === t.value ? " active" : ""}`}
                onClick={() => updateSettings({ theme: t.value })}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
        <div style={{ padding: "0 14px", borderTop: "1px solid var(--mp-divider)" }}>
          <ActiveThemeRow compact onOpenMarketplace={() => openSubPane("extensions", "themes")} />
        </div>
        <div style={{ padding: "0 14px", borderTop: "1px solid var(--mp-divider)" }}>
          <ActiveAgentIconThemeRow compact onOpenMarketplace={() => openSubPane("extensions", "icon-themes")} />
        </div>
        <button
          type="button"
          className="mp-setting-row"
          style={{ borderTop: "1px solid var(--mp-divider)" }}
          onClick={() => openSubPane("extensions", "all")}
        >
          <div className="row" style={{ gap: 10 }}>
            <Blocks size={17} style={{ color: "var(--mp-accent-text)" }} />
            <div>
              <div style={{ fontWeight: 700, fontSize: fs(14) }}>扩展市场</div>
              <div className="faint" style={{ fontSize: fs(12) }}>{activeThemeLabel}</div>
            </div>
          </div>
          <div className="row" style={{ gap: 4 }}>
            <span className="faint" style={{ fontSize: fs(12) }}>{installedThemesCount} 主题 · {installedPluginsCount} 插件</span>
            <ChevronRight size={16} className="faint" />
          </div>
        </button>
        <button
          type="button"
          className="mp-setting-row"
          style={{ borderTop: "1px solid var(--mp-divider)" }}
          onClick={() => openSubPane("display")}
        >
          <div className="row" style={{ gap: 10 }}>
            <Sliders size={17} style={{ color: "var(--mp-lavender)" }} />
            <div style={{ fontWeight: 700, fontSize: fs(14) }}>显示与排版</div>
          </div>
          <div className="row" style={{ gap: 4 }}>
            <span className="faint" style={{ fontSize: fs(12) }}>{scaleLabel}字号 · {portalLabel}</span>
            <ChevronRight size={16} className="faint" />
          </div>
        </button>
      </div>

      {/* Assistant & Voice */}
      <div className="mp-section-head"><span>小羊与语音</span></div>
      <div className="mp-card-list">
        <button type="button" className="mp-setting-row" onClick={() => openSubPane("assistant")}>
          <div className="row" style={{ gap: 10 }}>
            <Sparkles size={17} style={{ color: "var(--mp-accent-text)" }} />
            <div>
              <div style={{ fontWeight: 700, fontSize: fs(14) }}>小羊助理</div>
              <div className="faint" style={{ fontSize: fs(12) }}>文字模型、服务商、音色与提示词</div>
            </div>
          </div>
          <ChevronRight size={16} className="faint" />
        </button>
        <button type="button" className="mp-setting-row" onClick={() => openSubPane("voice")}>
          <div className="row" style={{ gap: 10 }}>
            <Mic size={17} style={{ color: "var(--mp-lavender)" }} />
            <div>
              <div style={{ fontWeight: 700, fontSize: fs(14) }}>降噪、声纹与试听</div>
              <div className="faint" style={{ fontSize: fs(12) }}>支持实时耳返与 5 秒 A/B 对比</div>
            </div>
          </div>
          <ChevronRight size={16} className="faint" />
        </button>
      </div>

      {/* Components & Diagnostics */}
      <div className="mp-section-head"><span>更新与诊断</span></div>
      <div className="mp-card-list">
        <button type="button" className="mp-setting-row" onClick={() => openSubPane("updates")}>
          <div className="row" style={{ gap: 10 }}>
            <RefreshCw size={17} />
            <div>
              <div style={{ fontWeight: 700, fontSize: fs(14.5) }}>
                {isH5Web() ? "版本与电脑端组件" : "检查更新与电脑端组件"}
              </div>
              <div className="faint" style={{ fontSize: fs(12) }}>
                {isH5Web()
                  ? `当前版本 v${appVersion()} · 随中转服务器自动更新`
                  : hasUpdate
                    ? "发现新版本可用"
                    : `当前版本 v${appVersion()} · 协议 v${PROTOCOL_VERSION}`}
              </div>
            </div>
          </div>
          <ChevronRight size={16} className="faint" />
        </button>
        <button type="button" data-tour="mp-settings-tutorial" className="mp-setting-row" onClick={() => openInteractiveTutorialReplay()}>
          <div className="row" style={{ gap: 10 }}>
            <GraduationCap size={17} style={{ color: "var(--mp-accent-text)" }} />
            <div>
              <div style={{ fontWeight: 700, fontSize: fs(14.5) }}>重温新手引导</div>
              <div className="faint" style={{ fontSize: fs(12) }}>在真实界面逐步演示添加电脑、扫码配对与新建任务</div>
            </div>
          </div>
          <ChevronRight size={16} className="faint" />
        </button>
        <button type="button" className="mp-setting-row" onClick={() => openSubPane("logs")}>
          <div className="row" style={{ gap: 10 }}>
            <ScrollText size={17} />
            <div>
              <div style={{ fontWeight: 700, fontSize: fs(14.5) }}>运行日志与诊断</div>
              <div className="faint" style={{ fontSize: fs(12) }}>连接状态、实时音视频与错误日志</div>
            </div>
          </div>
          <ChevronRight size={16} className="faint" />
        </button>
      </div>

      {isH5Web() ? (
        <div style={{ marginTop: 14 }}>
          <H5InstallAppCard compact />
        </div>
      ) : null}

      <div style={{ marginTop: 18 }}>
        <PocketButton
          variant="danger"
          style={{ width: "100%", justifyContent: "center" }}
          onClick={() => setConfirmSignOut(true)}
        >
          <LogOut size={15} />
          退出当前连接
        </PocketButton>
      </div>

      <PocketModal
        open={confirmSignOut}
        onOpenChange={setConfirmSignOut}
        title="退出当前连接？"
        subtitle="退出后当前浏览器/设备需要重新扫码或使用通行密钥验证接入。"
        width={380}
      >
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <PocketButton variant="ghost" onClick={() => setConfirmSignOut(false)}>
            取消
          </PocketButton>
          <PocketButton
            variant="danger"
            onClick={() => {
              setConfirmSignOut(false);
              void signOut();
            }}
          >
            确认退出
          </PocketButton>
        </div>
      </PocketModal>
    </div>
  );
}
