/**
 * Clever Minimal Settings Screen for Experimental H5 / HarmonyOS Mobile UI (`mobileUiV3`).
 * Mirrors Native `ExperimentalSettingsScreen.tsx`:
 * - Promoted Top Hero Card: `默认会话视图` (`对话视图` | `终端视图`) persisted in `settingsStore.defaultAgentMode`.
 * - Exactly 4 clean inset-grouped sections (`电脑与连接`, `外观与提醒`, `对话与助理`, `关于与诊断`),
 *   1-tap switch back to Classic UI, progressive disclosure on notifications & voice, zero native OS controls, zero emojis.
 */
import { useEffect, useState } from "react";
import { Bell, Blocks, ChevronLeft, ChevronRight, Cloud, Globe, Info, Laptop, Link2, LogOut, Mic, Monitor, Palette, QrCode, Sliders, Sparkles, Users, Wifi } from "lucide-react";
import { PROTOCOL_VERSION, getOfficialAssistantPluginMeta, isSameOfficialRelayServer, readOfficialRelayUrl } from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketIconButton, PocketModal, PocketSwitch, fs } from "../components/PocketUI";
import { ActiveAgentIconThemeRow, ActiveThemeRow } from "../components/ThemeStorePanel";
import { VoiceInputSetup } from "../components/VoiceInput";
import { assistantConfigStore, assistantStore, loadAssistantSettings, resolveAssistantPlugins, updateAssistantSettings } from "../lib/assistant";
import { appVersion, isH5Web } from "../lib/bridge";
import { clientConfigStore, setConfig } from "../lib/config";
import { computeAssistantPrimaryModelSignature, findPendingPluginRepairCta, summarizeExperimentalPluginsReadiness, type AssistantPluginConfigWithReuse } from "../lib/pluginZeroBurdenHelper";
import { signOut } from "../lib/relay";
import { liveStore, settingsStore, updateSettings, type ThemeChoice } from "../lib/store";
import { getThemePack, themeStore } from "../lib/themes";
import { isDesktopUpdateBadgeVisible, updateStore } from "../lib/updates";
import { classifyServerMode } from "../shell/ShellSidebar";
import { MobileAssistantConfigPanel } from "../components/AssistantPhoneConfigSubPages";
import type { AssistantConfigDeepLink } from "../lib/phoneNavigation";
import { ExperimentalPane } from "../views/settings/ExperimentalPane";
import { LogsPane } from "../views/settings/LogsPane";
import { UpdatesPane } from "../views/settings/Panes";
import { PluginsPane } from "../views/settings/PluginsPane";
import { QuotasPane } from "../views/settings/QuotasPane";
import { resolveMobileUiLayoutCopy } from "./mobileUiDefaultPolicy";
import { SETTINGS_CORE_SECTIONS, resolveSettingsDisclosure } from "./settingsDisclosure";

export const EXPERIMENTAL_WEB_SETTINGS_SECTIONS = SETTINGS_CORE_SECTIONS;

type SubSheet = "hosts" | "appearance" | "alerts" | "voice" | "assistant" | "assistant-detail" | "display" | "labs" | "diagnostics" | "about" | null;

const THEME_LABEL: Record<ThemeChoice, string> = { system: "跟随系统", light: "浅色", dark: "深色" };
const SCALES = [
  { value: 0.85, label: "小" },
  { value: 1, label: "标准" },
  { value: 1.15, label: "大" },
  { value: 1.3, label: "特大" },
] as const;
const LINK_LABELS: Record<string, string> = { idle: "未连接", connecting: "连接中…", online: "已连接", offline: "重连中", unauthorized: "授权失效" };

export function ExperimentalSettingsWeb({
  onPairPhone,
  onConnectRelay,
  onSubPaneChange,
}: {
  onPairPhone: () => void;
  onConnectRelay: () => void;
  onSubPaneChange?: (open: boolean) => void;
}) {
  const server = settingsStore.use((s) => s.server);
  const theme = settingsStore.use((s) => s.theme);
  const textScale = settingsStore.use((s) => s.textScale);
  const showShells = settingsStore.use((s) => s.showShells);
  const notifications = settingsStore.use((s) => s.notifications);
  const alertSound = settingsStore.use((s) => s.alertSound);
  const denoise = settingsStore.use((s) => s.denoise);
  const mobileUiV3 = settingsStore.use((s) => s.mobileUiV3);
  const defaultAgentMode = settingsStore.use((s) => s.defaultAgentMode ?? "chat");
  const link = liveStore.use((s) => s.link);
  const rttMs = liveStore.use((s) => s.rttMs);
  const devices = liveStore.use((s) => s.devices);
  const direct = liveStore.use((s) => s.direct);
  const themeState = themeStore.use((s) => s);
  const clientConfig = clientConfigStore.use((s) => s.config);
  const assistantSettings = assistantStore.use((s) => s.settings);
  const assistantModel = assistantStore.use((s) => s.model);
  const assistantConfig = assistantConfigStore.use((s) => s.config);
  const assistantModelSig = computeAssistantPrimaryModelSignature(assistantModel, assistantConfig);
  const hasUpdate = updateStore.use((s) => !isH5Web() && isDesktopUpdateBadgeVisible(s));

  const [sub, setSubState] = useState<SubSheet>(null);
  const [assistantTab, setAssistantTab] = useState<AssistantConfigDeepLink>("models");
  const [teamModalTab, setTeamModalTab] = useState<"assistant" | "plugins" | "quotas">("assistant");
  const [confirmSignOut, setConfirmSignOut] = useState(false);

  useEffect(() => {
    if (sub === "assistant" && server) void loadAssistantSettings().catch(() => undefined);
  }, [assistantModelSig, server, sub]);

  const openSub = (next: SubSheet) => {
    setSubState(next);
    onSubPaneChange?.(next !== null);
  };

  const hosts = Object.values(devices)
    .filter((d) => d.kind === "host")
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  const onlineHostsCount = hosts.filter((h) => h.online).length;
  const directCount = Object.keys(direct).length;
  const disclosure = resolveSettingsDisclosure({
    alertsSupported: true,
    alertsEnabled: notifications,
    voiceSupported: true,
    voiceMasterEnabled: denoise,
    updatesSupported: !isH5Web(),
    isDemoMode: false,
    isH5Web: isH5Web(),
    onlineHostCount: onlineHostsCount,
    totalHostCount: hosts.length,
    directLinkCount: directCount,
  });
  const layoutCopy = resolveMobileUiLayoutCopy(mobileUiV3);
  const serverMode = classifyServerMode(server);
  const officialRelayUrl = readOfficialRelayUrl();
  const canSwitchToOfficialHk = Boolean(officialRelayUrl && !isSameOfficialRelayServer(server, officialRelayUrl));
  const activeThemeLabel = getThemePack(themeState.activeId, themeState)?.nameZh ?? "极简纯白";
  const scaleLabel = SCALES.find((sc) => Math.abs(textScale - sc.value) < 0.04)?.label ?? "标准";
  const resolvedPlugins = resolveAssistantPlugins(assistantSettings.plugins);
  const openCuEnabled = Boolean(clientConfig.plugins?.computerUse);
  const aiBrowserEnabled = Boolean(clientConfig.plugins?.aiBrowser) || resolvedPlugins.browser === true;
  const enabledPluginCount = Object.values(resolvedPlugins).filter(Boolean).length;
  const pendingRepairCta = findPendingPluginRepairCta(
    assistantSettings.pluginConfigs as Record<string, AssistantPluginConfigWithReuse | undefined> | undefined,
    (depId) => getOfficialAssistantPluginMeta(depId)?.nameZh,
  );
  const pluginsSummary = summarizeExperimentalPluginsReadiness({
    enabledPluginCount,
    pluginConfigs: assistantSettings.pluginConfigs as Record<string, AssistantPluginConfigWithReuse | undefined> | undefined,
    pendingRepairCta,
    assistantContext: { activeModel: assistantModel, config: assistantConfig },
  });

  const openAssistantDetail = (tab: "assistant" | "plugins" | "quotas") => {
    setTeamModalTab(tab);
    openSub("assistant-detail");
  };

  if (sub === "assistant-detail" || sub === "labs" || sub === "diagnostics" || sub === "about") {
    const title =
      sub === "assistant-detail" ? "助理与团队" : sub === "labs" ? "实验选项" : sub === "diagnostics" ? "连接诊断与日志" : "关于与更新";
    return (
      <div className="mp-detail-root">
        <div className="mp-detail-header">
          <div className="mp-detail-top">
            <PocketIconButton size="sm" tooltip="返回设置" onClick={() => openSub(null)}>
              <ChevronLeft size={18} />
            </PocketIconButton>
            <div className="grow truncate" style={{ fontWeight: 800, fontSize: fs(16) }}>{title}</div>
          </div>
        </div>
        <div className="mp-scroll">
          {sub === "assistant-detail" ? (
            <div className="stack" style={{ gap: 12 }}>
              <div className="mp-seg" role="tablist" aria-label="助理与团队分区">
                {(
                  [
                    { id: "assistant", label: "助理" },
                    { id: "plugins", label: "扩展" },
                    { id: "quotas", label: "额度" },
                  ] as const
                ).map((t) => (
                  <button key={t.id} type="button" role="tab" aria-selected={teamModalTab === t.id} className={`mp-seg-btn${teamModalTab === t.id ? " active" : ""}`} onClick={() => setTeamModalTab(t.id)}>
                    {t.label}
                  </button>
                ))}
              </div>
              {teamModalTab === "assistant" ? <MobileAssistantConfigPanel subTab={assistantTab} onSubTab={setAssistantTab} /> : null}
              {teamModalTab === "plugins" ? <PluginsPane embedded initialTab="all" /> : null}
              {teamModalTab === "quotas" ? <QuotasPane /> : null}
            </div>
          ) : null}
          {sub === "labs" ? <ExperimentalPane /> : null}
          {sub === "diagnostics" ? <LogsPane /> : null}
          {sub === "about" ? <UpdatesPane /> : null}
        </div>
      </div>
    );
  }

  return (
    <div className="mp-scroll" data-testid="experimental-settings-web">
      <h1 className="mp-page-title" style={{ fontWeight: 800 }}>设置</h1>
      <div className="mp-page-sub">简洁视图 · 随时可切回经典界面</div>

      {/* Promoted Top Hero Card: 默认会话视图 (对话视图 | 终端视图) */}
      <div className="mp-exp-settings-hero" data-testid="experimental-default-mode-hero">
        <div className="between" style={{ marginBottom: 8 }}>
          <div>
            <div style={{ fontWeight: 800, fontSize: fs(15), color: "var(--ink)" }}>默认会话视图</div>
            <div className="faint" style={{ fontSize: 12 }}>打开会话时默认展示对话流或终端画面</div>
          </div>
        </div>
        <div className="mp-seg" role="tablist" aria-label="默认会话视图">
          <button
            type="button"
            role="tab"
            aria-selected={defaultAgentMode === "chat"}
            className={`mp-seg-btn${defaultAgentMode === "chat" ? " active" : ""}`}
            onClick={() => updateSettings({ defaultAgentMode: "chat" })}
          >
            对话视图
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={defaultAgentMode === "term"}
            className={`mp-seg-btn${defaultAgentMode === "term" ? " active" : ""}`}
            onClick={() => updateSettings({ defaultAgentMode: "term" })}
          >
            终端视图
          </button>
        </div>
      </div>

      {/* Section 1: 电脑与连接 */}
      <div className="mp-section-head"><span>电脑与连接</span></div>
      <div className="mp-exp-group">
        <button type="button" className="mp-exp-row" onClick={() => openSub("hosts")}>
          <span className="row" style={{ gap: 10, minWidth: 0 }}>
            <Laptop size={17} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
            <span className="grow truncate" style={{ fontWeight: 700, fontSize: fs(14) }}>已配对电脑</span>
          </span>
          <span className="row" style={{ gap: 4, flexShrink: 0 }}>
            <span className="faint" style={{ fontSize: 12.5 }}>{disclosure.hostsValueLabel}</span>
            <ChevronRight size={15} className="faint" />
          </span>
        </button>
      </div>

      {/* Section 2: 外观与提醒 */}
      <div className="mp-section-head"><span>外观与提醒</span></div>
      <div className="mp-exp-group">
        <button type="button" className="mp-exp-row" onClick={() => openSub("appearance")}>
          <span className="row" style={{ gap: 10, minWidth: 0 }}>
            <Palette size={17} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
            <span className="grow truncate" style={{ fontWeight: 700, fontSize: fs(14) }}>外观与主题</span>
          </span>
          <span className="row" style={{ gap: 4, flexShrink: 0 }}>
            <span className="faint" style={{ fontSize: 12.5 }}>{THEME_LABEL[theme]} · {activeThemeLabel}</span>
            <ChevronRight size={15} className="faint" />
          </span>
        </button>
        <button type="button" className="mp-exp-row" onClick={() => openSub("alerts")}>
          <span className="row" style={{ gap: 10, minWidth: 0 }}>
            <Bell size={17} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
            <span className="grow truncate" style={{ fontWeight: 700, fontSize: fs(14) }}>通知与提醒</span>
          </span>
          <span className="row" style={{ gap: 4, flexShrink: 0 }}>
            <span className="faint" style={{ fontSize: 12.5 }}>{disclosure.alertsValueLabel}</span>
            <ChevronRight size={15} className="faint" />
          </span>
        </button>
        <button type="button" className="mp-exp-row" onClick={() => openSub("voice")}>
          <span className="row" style={{ gap: 10, minWidth: 0 }}>
            <Mic size={17} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
            <span className="grow truncate" style={{ fontWeight: 700, fontSize: fs(14) }}>语音与听写</span>
          </span>
          <span className="row" style={{ gap: 4, flexShrink: 0 }}>
            <span className="faint" style={{ fontSize: 12.5 }}>{disclosure.voiceValueLabel}</span>
            <ChevronRight size={15} className="faint" />
          </span>
        </button>
      </div>

      {/* Section 3: 对话与助理 */}
      <div className="mp-section-head"><span>对话与助理</span></div>
      <div className="mp-exp-group">
        <button type="button" className="mp-exp-row" onClick={() => openSub("assistant")}>
          <span className="row" style={{ gap: 10, minWidth: 0 }}>
            <Users size={17} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
            <span className="grow truncate" style={{ fontWeight: 700, fontSize: fs(14) }}>助理与团队</span>
          </span>
          <span className="row" style={{ gap: 4, flexShrink: 0 }}>
            <span className="faint" style={{ fontSize: 12.5 }}>模型 · 扩展 · 额度</span>
            <ChevronRight size={15} className="faint" />
          </span>
        </button>
        <button type="button" className="mp-exp-row" onClick={() => openSub("display")}>
          <span className="row" style={{ gap: 10, minWidth: 0 }}>
            <Sliders size={17} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
            <span className="grow truncate" style={{ fontWeight: 700, fontSize: fs(14) }}>显示与排版</span>
          </span>
          <span className="row" style={{ gap: 4, flexShrink: 0 }}>
            <span className="faint" style={{ fontSize: 12.5 }}>{scaleLabel}字号</span>
            <ChevronRight size={15} className="faint" />
          </span>
        </button>
        <div className="mp-exp-row" data-testid="setting-mobile-ui-v3">
          <button type="button" className="row grow" style={{ gap: 10, minWidth: 0, border: 0, background: "transparent", padding: 0, textAlign: "left", cursor: "pointer", color: "inherit" }} onClick={() => openSub("labs")}>
            <Sparkles size={17} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
            <span className="grow" style={{ minWidth: 0 }}>
              <span style={{ display: "block", fontWeight: 700, fontSize: fs(14) }}>{layoutCopy.title}</span>
              <span className="faint" style={{ display: "block", fontSize: 12 }}>{layoutCopy.switchSubtitle}</span>
            </span>
          </button>
          <PocketSwitch checked={mobileUiV3} onCheckedChange={(v) => updateSettings({ mobileUiV3: v })} label="实验性界面" />
        </div>
      </div>

      {/* Section 4: 关于与诊断 */}
      <div className="mp-section-head"><span>关于与诊断</span></div>
      <div className="mp-exp-group">
        <button type="button" className="mp-exp-row" onClick={() => openSub("diagnostics")}>
          <span className="row" style={{ gap: 10, minWidth: 0 }}>
            <Wifi size={17} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
            <span className="grow truncate" style={{ fontWeight: 700, fontSize: fs(14) }}>连接诊断</span>
          </span>
          <span className="row" style={{ gap: 4, flexShrink: 0 }}>
            <span className="faint" style={{ fontSize: 12.5 }}>
              {serverMode.label} · {link === "online" && typeof rttMs === "number" ? `${rttMs} ms` : LINK_LABELS[link] ?? link}
              {directCount > 0 ? ` · ${directCount} 直连` : ""}
            </span>
            <ChevronRight size={15} className="faint" />
          </span>
        </button>
        <button type="button" className="mp-exp-row" onClick={() => openSub("about")}>
          <span className="row" style={{ gap: 10, minWidth: 0 }}>
            <Info size={17} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
            <span className="grow truncate" style={{ fontWeight: 700, fontSize: fs(14) }}>关于与更新</span>
          </span>
          <span className="row" style={{ gap: 6, flexShrink: 0 }}>
            {hasUpdate ? <span className="mp-exp-bot-badge">有新版本</span> : <span className="faint num" style={{ fontSize: 12.5 }}>v{appVersion()} · 协议 v{PROTOCOL_VERSION}</span>}
            <ChevronRight size={15} className="faint" />
          </span>
        </button>
      </div>

      {/* Modal: 已配对电脑 */}
      <PocketModal open={sub === "hosts"} onOpenChange={(o) => !o && openSub(null)} title="已配对电脑" subtitle={`${onlineHostsCount}/${hosts.length} 台在线`} width={400}>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row wrap" style={{ gap: 8 }}>
            {canSwitchToOfficialHk ? (
              <PocketButton size="sm" variant="primary" data-testid="h5-switch-official-hk-btn" onClick={() => { openSub(null); onConnectRelay(); }}><Cloud size={14} />切用官方香港服务器</PocketButton>
            ) : null}
            <PocketButton size="sm" variant="soft" onClick={() => { openSub(null); onPairPhone(); }}><QrCode size={14} />配对设备</PocketButton>
            <PocketButton size="sm" variant="ghost" onClick={() => { openSub(null); onConnectRelay(); }}><Link2 size={14} />切换服务器</PocketButton>
          </div>
          {hosts.map((h) => (
            <div key={h.id} className="mp-exp-modal-item">
              <span className={`mp-exp-online-dot${h.online ? " is-online" : ""}`} />
              <span className="grow"><strong>{h.name}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>{h.online ? "在线" : "离线"}{direct[h.id] ? " · 直连" : ""}</span></span>
            </div>
          ))}
          <PocketButton variant="danger" onClick={() => { openSub(null); setConfirmSignOut(true); }}><LogOut size={14} />退出当前连接</PocketButton>
        </div>
      </PocketModal>

      {/* Modal: 外观与主题 (unified ONCE) */}
      <PocketModal open={sub === "appearance"} onOpenChange={(o) => !o && openSub(null)} title="外观与主题" width={400}>
        <div className="stack" style={{ gap: 12 }}>
          <div className="mp-seg" role="tablist" aria-label="明暗模式">
            {(["system", "light", "dark"] as const).map((t) => (
              <button key={t} type="button" role="tab" aria-selected={theme === t} className={`mp-seg-btn${theme === t ? " active" : ""}`} onClick={() => updateSettings({ theme: t })}>
                {THEME_LABEL[t]}
              </button>
            ))}
          </div>
          <ActiveThemeRow compact onOpenMarketplace={() => openAssistantDetail("plugins")} />
          <ActiveAgentIconThemeRow compact onOpenMarketplace={() => openAssistantDetail("plugins")} />
        </div>
      </PocketModal>

      {/* Modal: 助理与团队 (1-Tap 核心能力 + quick links) */}
      <PocketModal open={sub === "assistant"} onOpenChange={(o) => !o && openSub(null)} title="助理与团队" width={420}>
        <div className="stack" style={{ gap: 12 }} data-testid="experimental-web-assistant-modal">
          <div
            data-testid="experimental-web-core-capabilities"
            className="stack"
            style={{ gap: 10, padding: 12, borderRadius: 12, background: "var(--surface-2)", border: "1px solid var(--divider)" }}
          >
            <div style={{ fontWeight: 700, fontSize: 12.5, color: "var(--muted)" }}>核心能力</div>

            <div className="between" style={{ gap: 10 }}>
              <div className="row" style={{ gap: 8, minWidth: 0 }}>
                <Monitor size={16} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
                <div style={{ minWidth: 0 }}>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, fontSize: 13.5 }}>桌面操控（OpenCU）</span>
                    <span data-testid="experimental-web-status-opencu">
                      <PocketBadge tone={openCuEnabled ? "mint" : "neutral"}>
                        {openCuEnabled ? "已就绪" : "未开启"}
                      </PocketBadge>
                    </span>
                  </div>
                  <div className="faint" style={{ fontSize: 12 }}>一键开关跨端桌面操控能力</div>
                </div>
              </div>
              <PocketSwitch
                checked={openCuEnabled}
                label="桌面操控（OpenCU）"
                data-testid="experimental-web-toggle-opencu"
                onCheckedChange={(v) => void setConfig("plugins.computerUse", v).catch(() => undefined)}
              />
            </div>

            <div className="between" style={{ gap: 10, paddingTop: 10, borderTop: "1px solid var(--divider)" }}>
              <div className="row" style={{ gap: 8, minWidth: 0 }}>
                <Globe size={16} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
                <div style={{ minWidth: 0 }}>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, fontSize: 13.5 }}>AI 浏览器</span>
                    <span data-testid="experimental-web-status-aibrowser">
                      <PocketBadge tone={aiBrowserEnabled ? "mint" : "neutral"}>
                        {aiBrowserEnabled ? "已开启" : "未开启"}
                      </PocketBadge>
                    </span>
                  </div>
                  <div className="faint" style={{ fontSize: 12 }}>内置浏览器自动化与网页阅读</div>
                </div>
              </div>
              <PocketSwitch
                checked={aiBrowserEnabled}
                label="AI 浏览器"
                data-testid="experimental-web-toggle-aibrowser"
                onCheckedChange={(v) => {
                  void setConfig("plugins.aiBrowser", v).catch(() => undefined);
                  void updateAssistantSettings({ plugins: { ...resolvedPlugins, browser: v } }).catch(() => undefined);
                }}
              />
            </div>

            <button
              type="button"
              className="mp-exp-row"
              data-testid="experimental-web-jump-plugins"
              style={{ padding: "10px 0 0", borderTop: "1px solid var(--divider)" }}
              onClick={() => openAssistantDetail("plugins")}
            >
              <span className="row" style={{ gap: 8, minWidth: 0 }}>
                <Blocks size={16} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
                <span style={{ minWidth: 0, textAlign: "left" }}>
                  <span className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, fontSize: 13.5 }}>扩展能力</span>
                    <span data-testid="experimental-web-status-plugins">
                      <PocketBadge tone={pluginsSummary.badgeTone}>{pluginsSummary.badgeLabel}</PocketBadge>
                    </span>
                  </span>
                  <span className="faint" style={{ display: "block", fontSize: 12 }}>
                    {pluginsSummary.subtitle}
                  </span>
                </span>
              </span>
              <ChevronRight size={15} className="faint" />
            </button>
          </div>

          <div className="mp-exp-group">
            <button type="button" className="mp-exp-row" onClick={() => openAssistantDetail("assistant")}>
              <span style={{ fontWeight: 700, fontSize: 13.5 }}>模型、提示词与记忆</span>
              <ChevronRight size={15} className="faint" />
            </button>
            <button type="button" className="mp-exp-row" onClick={() => openAssistantDetail("plugins")}>
              <span style={{ fontWeight: 700, fontSize: 13.5 }}>扩展市场与插件</span>
              <ChevronRight size={15} className="faint" />
            </button>
            <button type="button" className="mp-exp-row" onClick={() => openAssistantDetail("quotas")}>
              <span style={{ fontWeight: 700, fontSize: 13.5 }}>额度与用量</span>
              <ChevronRight size={15} className="faint" />
            </button>
          </div>
        </div>
      </PocketModal>

      {/* Modal: 通知与提醒 (Progressive Disclosure) */}
      <PocketModal open={sub === "alerts"} onOpenChange={(o) => !o && openSub(null)} title="通知与提醒" width={380}>
        <div className="stack" style={{ gap: 12 }}>
          <div className="between">
            <div><div style={{ fontWeight: 700, fontSize: 14 }}>开启通知提醒</div><div className="faint" style={{ fontSize: 12 }}>关闭后隐藏所有提示音与子提醒项</div></div>
            <PocketSwitch checked={notifications} onCheckedChange={(v) => updateSettings({ notifications: v })} label="开启通知提醒" />
          </div>
          {disclosure.showAlertSoundControl ? (
            <div className="between" style={{ paddingTop: 10, borderTop: "1px solid var(--divider)" }}>
              <div><div style={{ fontWeight: 700, fontSize: 14 }}>提示音反馈</div><div className="faint" style={{ fontSize: 12 }}>会话等待确认或长任务完成时轻音提示</div></div>
              <PocketSwitch checked={alertSound} onCheckedChange={(v) => updateSettings({ alertSound: v })} label="提示音反馈" />
            </div>
          ) : null}
        </div>
      </PocketModal>

      {/* Modal: 语音与听写 (Progressive Disclosure) */}
      <PocketModal open={sub === "voice"} onOpenChange={(o) => !o && openSub(null)} title="语音与听写" width={420}>
        <div className="stack" style={{ gap: 12 }}>
          <div className="between">
            <div><div style={{ fontWeight: 700, fontSize: 14 }}>通话降噪与语音增强</div><div className="faint" style={{ fontSize: 12 }}>关闭后隐藏声纹与试听参数</div></div>
            <PocketSwitch checked={denoise} onCheckedChange={(v) => updateSettings({ denoise: v })} label="通话降噪" />
          </div>
          {disclosure.showVoiceSubControls ? <VoiceInputSetup audioOnly /> : null}
        </div>
      </PocketModal>

      {/* Modal: 显示与排版 (Mobile-only typography & shell list toggle) */}
      <PocketModal open={sub === "display"} onOpenChange={(o) => !o && openSub(null)} title="显示与排版" width={380}>
        <div className="stack" style={{ gap: 14 }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 8 }}>文字大小</div>
            <div className="mp-seg" role="tablist" aria-label="文字大小">
              {SCALES.map((sc) => (
                <button key={sc.value} type="button" role="tab" aria-selected={Math.abs(textScale - sc.value) < 0.04} className={`mp-seg-btn${Math.abs(textScale - sc.value) < 0.04 ? " active" : ""}`} onClick={() => updateSettings({ textScale: sc.value })}>
                  {sc.label}
                </button>
              ))}
            </div>
          </div>
          <div className="between" style={{ paddingTop: 8, borderTop: "1px solid var(--divider)" }}>
            <div><div style={{ fontWeight: 700, fontSize: 14 }}>显示普通终端</div><div className="faint" style={{ fontSize: 12 }}>在会话列表中包含纯 Shell 终端</div></div>
            <PocketSwitch checked={showShells} onCheckedChange={(v) => updateSettings({ showShells: v })} label="显示普通终端" />
          </div>
        </div>
      </PocketModal>

      <PocketModal open={confirmSignOut} onOpenChange={setConfirmSignOut} title="退出当前连接？" subtitle="退出后需要重新扫码或配对接入。" width={360}>
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <PocketButton variant="ghost" onClick={() => setConfirmSignOut(false)}>取消</PocketButton>
          <PocketButton variant="danger" onClick={() => { setConfirmSignOut(false); void signOut(); }}>确认退出</PocketButton>
        </div>
      </PocketModal>
    </div>
  );
}
