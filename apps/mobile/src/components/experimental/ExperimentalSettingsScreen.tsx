/**
 * Clever Minimal Settings Screen for Experimental Mobile UI (`mobileUiV3`).
 * - Promoted Top Hero Card: `默认会话视图` (`对话视图` | `终端视图`) persisted in `useSettings.defaultAgentMode`.
 * - Exactly 4 clean inset-grouped sections (9 rows total, zero duplicates, zero desktop-only `portalDisplayMode`,
 *   progressive disclosure on notifications & voice, per-host actions inside `已配对电脑` sheet).
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { router, type Href } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  BUILTIN_AGENT_ICON_THEMES,
  PROTOCOL_VERSION,
  getOfficialAssistantPluginMeta,
  isPrereleaseVersion,
  normalizeAgentIconThemeId,
  normalizeStatusIndicatorSkin,
  type Device,
} from "@herdr-pocket/protocol";
import { HostMetricsSheet } from "../HostMetricsSheet";
import { HostToolsSheet } from "../HostToolsSheet";
import { CompanionPickerSheet } from "../MobileLivingCompanion";
import { MobilePortalModal } from "../MobilePortalModal";
import { PocketButton, PocketDialog, PocketSegmented, PocketSheet, PocketSpinner } from "../pocket";
import { Row, RowDivider, Toggle } from "../rows";
import { StatusIndicatorSkinPickerSheet } from "../StatusIndicatorGlyph";
import { Card, HarnessAvatar, PageBackground, PageTitle, SectionHeader } from "../ui";
import { alertsInBackground, alertsSupported, askNotificationPermission, useAlerts } from "../../lib/alerts";
import { loadAssistant, loadAssistantSettings, pushGlobalAppearanceSettings, setAssistantConfirm, setTeaHouseEnabled, updateAssistantPlugins, useAssistant } from "../../lib/assistant";
import { getActiveMobileThemePack, getAvailableMobileThemes, useExtensions } from "../../lib/extensions";
import { findPendingPluginRepairCta, type MobilePluginConfigWithReuse } from "../../lib/mobilePluginZeroBurdenHelper";
import { computeV3TabBarMetrics, horizontalPad } from "../../lib/layoutMetrics";
import { isMockServer } from "../../lib/mock";
import { resolveAssistantDisplayName } from "../../lib/mobileCompanion";
import { classifyMobileServerMode } from "../../lib/mobileUiHelpers";
import { call, pingNow } from "../../lib/relay";
import { createRestoreSettings, restoreCopy, restoreRequest } from "../../lib/restoreSettings";
import { signOut } from "../../lib/session";
import { useLive, useSettings, type DefaultAgentMode, type ThemeMode } from "../../lib/store";
import { recordMobileAgentViewMode } from "../../lib/uiStateSync";
import { checkForUpdate, currentVersion, downloadUpdate, installUpdate, updatesSupported, useNewRelease, useUpdate } from "../../lib/update";
import { syncNativeVoice, voiceprintSupported } from "../../lib/voice";
import { PocketNative } from "../../../modules/pocket-native";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

export const EXPERIMENTAL_SETTINGS_SECTIONS = [
  { id: "computers", title: "电脑与连接", rows: ["paired_hosts"] },
  { id: "appearance_alerts", title: "外观与提醒", rows: ["appearance_theme", "notifications", "voice_dictation"] },
  { id: "chat_assistant", title: "对话与助理", rows: ["assistant_team", "display_typography", "experimental_ui"] },
  { id: "about_diagnostics", title: "关于与诊断", rows: ["diagnostics", "about_updates"] },
] as const;

const THEME_LABEL: Record<ThemeMode, string> = { system: "跟随系统", light: "浅色", dark: "深色" };
const SCALE_LABEL: Record<number, string> = { 0.85: "小", 1: "标准", 1.15: "大", 1.3: "特大" };
const CHAT_MODE_LABEL = { compact: "精简", standard: "标准", expanded: "全展示" } as const;
const LINK_TEXT = { idle: "未连接", connecting: "连接中…", online: "已连接", offline: "重连中", unauthorized: "授权失效" } as const;
type OpenSheet = "hosts" | "appearance" | "alerts" | "voice" | "assistant" | "labs" | "diagnostics" | "about" | null;

function InlineHostRestore({ host }: { host: Device }) {
  const online = useLive((s) => s.link === "online");
  const id = online && host.online ? host.id : "";
  const client = useMemo(() => createRestoreSettings(id, restoreRequest(call)), [id]);
  const { settings, legacy, error } = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  useEffect(() => { void client.load(); }, [client]);
  if (!id) return <Row icon="restart" title={restoreCopy.resume} sub={restoreCopy.offline} dim />;
  return (
    <Row
      icon="restart"
      title={restoreCopy.resume}
      sub={legacy ? restoreCopy.legacy : settings ? restoreCopy.about : error || "读取中…"}
      right={settings ? <Toggle label={restoreCopy.resume} value={settings.autoResume} disabled={client.disabled("autoResume")} onChange={(autoResume) => void client.save({ autoResume })} /> : null}
    />
  );
}

export function ExperimentalSettingsScreen() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const server = useSettings((x) => x.server);
  const themeMode = useSettings((x) => x.themeMode);
  const textScale = useSettings((x) => x.textScale);
  const chatDisplayMode = useSettings((x) => x.chatDisplayMode);
  const defaultAgentMode = useSettings((x) => x.defaultAgentMode);
  const alertsOn = useSettings((x) => x.alertsOn);
  const alertBlocked = useSettings((x) => x.alertBlocked);
  const alertDone = useSettings((x) => x.alertDone);
  const voiceDenoise = useSettings((x) => x.voiceDenoise);
  const voiceFilter = useSettings((x) => x.voiceFilter);
  const voiceprint = useSettings((x) => x.voiceprint);
  const mobileUiV3 = useSettings((x) => x.mobileUiV3);
  const liveAvatarDiyEnabled = useSettings((x) => x.liveAvatarDiyEnabled);
  const updateChannel = useSettings((x) => x.updateChannel);
  const assistantCustomName = useSettings((x) => x.assistantCustomName);
  const agentIconTheme = normalizeAgentIconThemeId(useSettings((x) => x.agentIconTheme));
  const statusIndicatorSkin = normalizeStatusIndicatorSkin(useSettings((x) => x.statusIndicatorSkin));
  const set = useSettings((x) => x.set);

  const link = useLive((x) => x.link);
  const rttMs = useLive((x) => x.rttMs);
  const devices = useLive((x) => x.devices);
  const direct = useLive((x) => x.direct);
  const askFirst = useAssistant((x) => x.confirm);
  const teaHouseEnabled = useAssistant((x) => x.teaHouseEnabled);
  const assistantModel = useAssistant((x) => x.model);
  const assistantPlugins = useAssistant((x) => x.plugins);
  const pluginConfigs = useAssistant((x) => x.pluginConfigs) as Record<string, MobilePluginConfigWithReuse | undefined>;
  const activeThemeId = useExtensions((x) => x.activeThemeId);
  const installedThemes = useExtensions((x) => x.installedThemes);
  const extPlugins = useExtensions((x) => x.plugins);
  const setPocketPluginEnabled = useExtensions((x) => x.setPocketPluginEnabled);
  const setActiveTheme = useExtensions((x) => x.setActiveTheme);
  const alerts = useAlerts();
  const release = useNewRelease();
  const updateState = useUpdate();

  const [openSheet, setOpenSheet] = useState<OpenSheet>(null);
  const [selectedHost, setSelectedHost] = useState<Device | null>(null);
  const [metricsHost, setMetricsHost] = useState<Device | null>(null);
  const [toolsHost, setToolsHost] = useState<Device | null>(null);
  const [remoteHost, setRemoteHost] = useState<Device | null>(null);
  const [skinSheetOpen, setSkinSheetOpen] = useState(false);
  const [companionOpen, setCompanionOpen] = useState(false);
  const [confirmRePair, setConfirmRePair] = useState(false);

  useEffect(() => { if (!useAssistant.getState().loaded) void loadAssistant(); }, []);
  useEffect(() => {
    if (openSheet === "assistant" || assistantModel) void loadAssistantSettings().catch(() => undefined);
  }, [assistantModel, openSheet]);

  const hosts = useMemo(
    () => Object.values(devices).filter((d) => d.kind === "host").sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    [devices],
  );
  const onlineHostsCount = hosts.filter((h) => h.online).length;
  const directCount = Object.keys(direct).length;
  const demo = isMockServer(server);
  const serverMode = classifyMobileServerMode(server);
  const assistantName = resolveAssistantDisplayName(assistantCustomName);
  const allThemes = getAvailableMobileThemes({ ...useExtensions.getState(), activeThemeId, installedThemes });
  const activePack = getActiveMobileThemePack({ ...useExtensions.getState(), activeThemeId, installedThemes });
  const v3Bar = computeV3TabBarMetrics(insets.bottom);
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const voiceMasterOn = voiceDenoise || voiceFilter;
  const openCuEnabled = extPlugins?.computerUse === true;
  const aiBrowserEnabled = extPlugins?.aiBrowser === true || assistantPlugins?.browser === true;
  const enabledPluginCount = Object.values(assistantPlugins ?? {}).filter(Boolean).length;
  const pendingRepairCta = useMemo(
    () => findPendingPluginRepairCta(pluginConfigs, (depId) => getOfficialAssistantPluginMeta(depId)?.nameZh),
    [pluginConfigs],
  );

  const statusChip = (label: string, active: boolean, testID?: string) => (
    <View
      testID={testID}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: radius.pill,
        backgroundColor: active ? p.mintContainer : p.surface2,
      }}
    >
      <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: active ? p.mint : p.muted }}>{label}</Text>
    </View>
  );

  const valuePill = (text: string, accent = false) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Text numberOfLines={1} style={{ fontSize: 13, fontFamily: accent ? fonts.bodyBold : fonts.bodySemi, color: accent ? p.accentText : p.muted, maxWidth: 132 }}>{text}</Text>
      <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
    </View>
  );

  const handleDefaultModeChange = (next: DefaultAgentMode) => {
    set({ defaultAgentMode: next });
    recordMobileAgentViewMode("__default__", next, { updateDefault: true });
  };

  return (
    <PageBackground>
      <ScrollView
        testID="experimental-settings-screen"
        scrollIndicatorInsets={{ bottom: v3Bar.scrollBottomPadding }}
        contentContainerStyle={{ paddingTop: insets.top + space.lg, paddingLeft: padLeft, paddingRight: padRight, paddingBottom: v3Bar.scrollBottomPadding + space.lg }}
      >
        <PageTitle sub={`${assistantName} · 简洁设置`}>设置</PageTitle>

        {/* Promoted Top Hero Card: 默认会话视图 (对话视图 | 终端视图) */}
        <Card style={{ marginTop: space.md, padding: space.md, gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>默认会话视图</Text>
              <Text style={{ fontSize: 12, color: p.muted, marginTop: 2 }}>点击会话时优先进入的视图，会话内可随时一键切换</Text>
            </View>
            <MaterialCommunityIcons name={defaultAgentMode === "terminal" ? "console" : "message-text-outline"} size={20} color={p.accentText} />
          </View>
          <PocketSegmented
            value={defaultAgentMode}
            onChange={handleDefaultModeChange}
            segments={[{ value: "chat", label: "对话视图" }, { value: "terminal", label: "终端视图" }]}
          />
        </Card>

        <SectionHeader title="电脑与连接" />
        <Card style={{ paddingVertical: space.xs }}>
          <Row icon="laptop" title="已配对电脑" sub={hosts.length > 0 ? `${hosts.length} 台设备 · 硬件、组件更新与重启恢复` : "扫码接入你的开发电脑"} right={valuePill(`${onlineHostsCount} 台在线`, onlineHostsCount > 0)} onPress={() => setOpenSheet("hosts")} />
        </Card>

        <SectionHeader title="外观与提醒" />
        <Card style={{ paddingVertical: space.xs }}>
          <Row icon="palette-outline" title="外观与主题" sub={activePack?.nameZh ?? "极简纯白"} right={valuePill(THEME_LABEL[themeMode])} onPress={() => setOpenSheet("appearance")} />
          <RowDivider />
          <Row icon="bell-outline" title="通知与提醒" sub={alertsOn ? (alertsInBackground ? "后台保持提醒" : "前台打开时提醒") : "仅在打开 App 时查看"} right={valuePill(alertsOn ? "已开启" : "已关闭", alertsOn)} onPress={() => setOpenSheet("alerts")} />
          <RowDivider />
          <Row icon="microphone-outline" title="语音与听写" sub={voiceMasterOn ? (voiceprint ? "降噪与声纹过滤已就绪" : "通话降噪已开启") : "已关闭增强处理"} right={valuePill(voiceMasterOn ? "已开启" : "已关闭")} onPress={() => setOpenSheet("voice")} />
        </Card>

        <SectionHeader title="对话与助理" />
        <Card style={{ paddingVertical: space.xs }}>
          <Row icon="account-group-outline" title="助理与团队" sub={`${assistantName} 形象、模型、团队助理、记忆与扩展`} right={valuePill(assistantName)} onPress={() => setOpenSheet("assistant")} />
          <RowDivider />
          <Row icon="format-size" title="显示与排版" sub={`${SCALE_LABEL[textScale] ?? "标准"}字号 · ${CHAT_MODE_LABEL[chatDisplayMode]}`} right={valuePill(`${SCALE_LABEL[textScale] ?? "标准"}`)} onPress={() => router.push("/display-settings" as Href)} />
          <RowDivider />
          <Row icon="auto-fix" title="实验性界面" sub="关闭即刻切回经典界面，点击可看更多实验项" onPress={() => setOpenSheet("labs")} right={<Toggle label="实验性界面" value={mobileUiV3} onChange={(v) => set({ mobileUiV3: v })} />} />
        </Card>

        <SectionHeader title="关于与诊断" />
        <Card style={{ paddingVertical: space.xs }}>
          <Row icon="lan-connect" title="连接诊断" sub={`${serverMode.label}${directCount > 0 ? ` · ${directCount} 路直连` : " · 中继链路"}`} right={valuePill(link === "online" && rttMs != null ? `${rttMs} ms` : LINK_TEXT[link])} onPress={() => setOpenSheet("diagnostics")} />
          <RowDivider />
          <Row
            icon="information-outline"
            title="关于与更新"
            sub={`协议 v${PROTOCOL_VERSION}`}
            right={release ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View style={{ backgroundColor: p.primary, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: p.onPrimary }}>有新版本</Text>
                </View>
                <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
              </View>
            ) : valuePill(`v${currentVersion()}`)}
            onPress={() => setOpenSheet("about")}
          />
        </Card>
      </ScrollView>

      <PocketSheet visible={openSheet === "hosts"} onDismiss={() => { setOpenSheet(null); setSelectedHost(null); }} title={selectedHost ? selectedHost.name : "已配对电脑"} sub={selectedHost ? (selectedHost.online ? "在线主机" : "离线主机") : `${onlineHostsCount}/${hosts.length} 台在线`}>
        {selectedHost ? (
          <View style={{ gap: 2 }}>
            <Row icon="arrow-left" title="返回电脑列表" onPress={() => setSelectedHost(null)} />
            <RowDivider />
            <Row icon="chip" title="实时硬件状态" dim={!selectedHost.online} onPress={selectedHost.online ? () => { const h = selectedHost; setOpenSheet(null); setMetricsHost(h); } : undefined} />
            <RowDivider />
            <Row icon="monitor" title="远程桌面" dim={!selectedHost.online} onPress={selectedHost.online ? () => { const h = selectedHost; setOpenSheet(null); setRemoteHost(h); } : undefined} />
            <RowDivider />
            <Row icon="update" title="组件版本与更新" onPress={() => { const h = selectedHost; setOpenSheet(null); setToolsHost(h); }} />
            <RowDivider />
            <InlineHostRestore host={selectedHost} />
            <RowDivider />
            <Row icon="link-variant" title="重新配对当前手机" onPress={() => { setOpenSheet(null); setConfirmRePair(true); }} />
          </View>
        ) : (
          <View style={{ gap: space.sm }}>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <PocketButton size="sm" grow icon="qrcode-scan" onPress={() => { setOpenSheet(null); router.push("/scan"); }}>扫码加电脑</PocketButton>
              <PocketButton size="sm" grow variant="soft" icon="qrcode" onPress={() => { setOpenSheet(null); router.push("/pair-new"); }}>邀请设备</PocketButton>
            </View>
            {hosts.map((h) => <Row key={h.id} icon="laptop" title={h.name} sub={`${h.online ? "在线" : "离线"}${direct[h.id] ? " · 直连" : ""}`} onPress={() => setSelectedHost(h)} />)}
          </View>
        )}
      </PocketSheet>

      <PocketSheet visible={openSheet === "appearance"} onDismiss={() => setOpenSheet(null)} title="外观与主题">
        <View style={{ gap: space.md }}>
          <PocketSegmented value={themeMode} onChange={(v) => set({ themeMode: v })} segments={[{ value: "system", label: "跟随系统" }, { value: "light", label: "浅色" }, { value: "dark", label: "深色" }]} />
          <View style={{ gap: 6 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted }}>配色主题</Text>
            {allThemes.slice(0, 8).map(({ pack }) => (
              <Pressable key={pack.id} onPress={() => setActiveTheme(pack.id)} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 11, borderRadius: radius.md, backgroundColor: pack.id === activeThemeId ? p.accentContainer : p.surface2, borderWidth: 1, borderColor: pack.id === activeThemeId ? p.primary : p.divider }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{pack.nameZh}</Text>
                {pack.id === activeThemeId ? <MaterialCommunityIcons name="check" size={17} color={p.primary} /> : null}
              </Pressable>
            ))}
          </View>
          <View style={{ gap: 6 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted }}>智能体图标主题</Text>
            {BUILTIN_AGENT_ICON_THEMES.map((pack) => (
              <Pressable key={pack.id} onPress={() => { set({ agentIconTheme: pack.id }); void pushGlobalAppearanceSettings({ agentIconTheme: pack.id }); }} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 10, borderRadius: radius.md, backgroundColor: agentIconTheme === pack.id ? p.accentContainer : p.surface2, borderWidth: 1, borderColor: agentIconTheme === pack.id ? p.primary : p.divider }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <HarnessAvatar harness="claude" isShell={false} size={22} themeId={pack.id} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>{pack.nameZh}</Text>
                </View>
                {agentIconTheme === pack.id ? <MaterialCommunityIcons name="check" size={17} color={p.primary} /> : null}
              </Pressable>
            ))}
          </View>
          <Row icon="shape-outline" title="状态样式" sub={`当前：${statusIndicatorSkin}`} onPress={() => { setOpenSheet(null); setSkinSheetOpen(true); }} />
        </View>
      </PocketSheet>

      <PocketSheet visible={openSheet === "alerts"} onDismiss={() => setOpenSheet(null)} title="通知与提醒">
        <View style={{ gap: 2 }}>
          <Row icon="bell-outline" title={alertsInBackground ? "后台提醒" : "应用提醒"} sub={alertsOn ? (alerts.connected ? "已开启并连接" : "正在连接提醒服务") : "关闭后隐藏所有子提醒项"} right={<Toggle label="通知总开关" value={alertsOn} disabled={!alertsSupported} onChange={async (v) => { set({ alertsOn: v }); if (v) await askNotificationPermission(); }} />} />
          {alertsOn ? (
            <>
              <RowDivider />
              <Row icon="hand-back-left-outline" title="会话等待确认时" right={<Toggle label="等待确认提醒" value={alertBlocked} onChange={(v) => set({ alertBlocked: v })} />} />
              <RowDivider />
              <Row icon="check-circle-outline" title="会话跑完时" right={<Toggle label="跑完提醒" value={alertDone} onChange={(v) => set({ alertDone: v })} />} />
              {alertsSupported ? (<><RowDivider /><Row icon="bell-ring-outline" title="发送测试提醒" onPress={() => PocketNative?.testNotice("测试提醒", "通知通道正常")} /></>) : null}
            </>
          ) : null}
        </View>
      </PocketSheet>

      <PocketSheet visible={openSheet === "voice"} onDismiss={() => setOpenSheet(null)} title="语音与听写">
        <View style={{ gap: 2 }}>
          <Row icon="waveform" title="语音增强与降噪" sub={voiceMasterOn ? "开启后可调整声纹过滤与语音服务" : "关闭以保持原始麦克风输入"} right={<Toggle label="语音增强开关" value={voiceMasterOn} disabled={!voiceprintSupported && !demo} onChange={(v) => { set({ voiceDenoise: v, voiceFilter: v ? voiceFilter : false }); syncNativeVoice(); }} />} />
          {voiceMasterOn ? (
            <>
              <RowDivider />
              <Row icon="shield-account-outline" title="声纹过滤（只认我的声音）" sub={voiceprint ? "已录入声纹" : "未录入"} onPress={() => { setOpenSheet(null); router.push("/voiceprint"); }} />
              <RowDivider />
              <Row icon="account-voice" title="语音通话模型" sub="管理实时语音服务与音色" onPress={() => { setOpenSheet(null); router.push("/assistant-config/voice"); }} />
            </>
          ) : null}
        </View>
      </PocketSheet>

      <PocketSheet visible={openSheet === "assistant"} onDismiss={() => setOpenSheet(null)} title="助理与团队">
        <View style={{ gap: 2 }}>
          <View
            testID="experimental-settings-core-capabilities"
            style={{
              marginBottom: space.sm,
              padding: space.sm,
              borderRadius: radius.md,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              gap: 2,
            }}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.muted, paddingHorizontal: space.xs, paddingBottom: space.xs }}>
              核心能力
            </Text>
            <Row
              icon="monitor"
              title="桌面操控（OpenCU）"
              sub={openCuEnabled ? (onlineHostsCount > 0 ? `${onlineHostsCount} 台在线主机可用` : "已开启，点此管理主机") : "一键开启跨端桌面操控"}
              onPress={() => { setOpenSheet(null); router.push("/assistant-config/plugins" as Href); }}
              right={(
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  {statusChip(openCuEnabled ? "已就绪" : "未开启", openCuEnabled, "experimental-cap-status-opencu")}
                  <Toggle label="桌面操控（OpenCU）" value={openCuEnabled} onChange={(v) => setPocketPluginEnabled("computer-use", v)} />
                </View>
              )}
            />
            <RowDivider />
            <Row
              icon="web"
              title="AI 浏览器"
              sub={aiBrowserEnabled ? "助理与智能体可直接操控页面" : "开启后可自动浏览与采集网页"}
              right={(
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  {statusChip(aiBrowserEnabled ? "已开启" : "未开启", aiBrowserEnabled, "experimental-cap-status-aibrowser")}
                  <Toggle
                    label="AI 浏览器"
                    value={aiBrowserEnabled}
                    onChange={(v) => {
                      setPocketPluginEnabled("ai-browser", v);
                      void updateAssistantPlugins({ plugins: { ...assistantPlugins, browser: v } }).catch(() => undefined);
                    }}
                  />
                </View>
              )}
            />
            <RowDivider />
            <Row
              icon="puzzle-outline"
              title="扩展能力"
              sub={pendingRepairCta ? `${pendingRepairCta.label} · 已开启 ${enabledPluginCount} 项` : enabledPluginCount > 0 ? `已开启 ${enabledPluginCount} 项 · 开箱即用` : "自动复用小羊模型 · 开箱即用"}
              right={(
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  {statusChip(enabledPluginCount > 0 ? `已开启 ${enabledPluginCount} 项` : "自动复用模型", true, "experimental-cap-status-plugins")}
                  <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
                </View>
              )}
              onPress={() => { setOpenSheet(null); router.push("/assistant-config/plugins" as Href); }}
            />
          </View>
          <Row icon="face-woman-outline" title="名称与形象" sub={assistantName} onPress={() => { setOpenSheet(null); setCompanionOpen(true); }} />
          <RowDivider />
          <Row icon="comment-question-outline" title="动手前先问我" sub={askFirst === "always" ? "执行操作前先等待确认" : "直接执行并回报结果"} right={<Toggle label="动手前先问我" value={askFirst === "always"} disabled={askFirst === null} onChange={(v) => void setAssistantConfirm(v ? "always" : "never")} />} />
          <RowDivider />
          <Row icon="brain" title="模型管理" onPress={() => { setOpenSheet(null); router.push("/assistant-config/models"); }} />
          <RowDivider />
          <Row icon="text-box-edit-outline" title="提示词" onPress={() => { setOpenSheet(null); router.push("/assistant-config/prompts"); }} />
          <RowDivider />
          <Row icon="graph-outline" title="记忆网" onPress={() => { setOpenSheet(null); router.push("/assistant-config/memories" as Href); }} />
          <RowDivider />
          <Row icon="puzzle-outline" title="扩展市场与插件" onPress={() => { setOpenSheet(null); router.push("/assistant-config/plugins" as Href); }} />
        </View>
      </PocketSheet>

      <PocketSheet visible={openSheet === "labs"} onDismiss={() => setOpenSheet(null)} title="实验选项">
        <View style={{ gap: 2 }}>
          <Row icon="face-woman-shimmer-outline" title="动态形象工坊" right={<Toggle label="动态形象工坊" value={liveAvatarDiyEnabled} onChange={(v) => { set({ liveAvatarDiyEnabled: v }); void pushGlobalAppearanceSettings({ liveAvatarDiyEnabled: v }); }} />} />
          <RowDivider />
          <Row icon="account-multiple-outline" title="伙伴" right={<Toggle label="伙伴" value={teaHouseEnabled} onChange={(v) => void setTeaHouseEnabled(v)} />} />
        </View>
      </PocketSheet>

      <PocketSheet visible={openSheet === "diagnostics"} onDismiss={() => setOpenSheet(null)} title="连接诊断" sub={`${serverMode.label} · ${LINK_TEXT[link]}`}>
        <View style={{ gap: space.sm }}>
          <Row icon="pulse" title="链路延迟" sub={rttMs != null ? `${rttMs} ms · ${directCount > 0 ? `${directCount} 路直连` : "中继模式"}` : "等待测速"} />
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <PocketButton size="sm" grow variant="soft" icon="refresh" onPress={() => pingNow()}>立即重连测速</PocketButton>
            <PocketButton size="sm" grow variant="danger" icon="link-off" onPress={() => { setOpenSheet(null); setConfirmRePair(true); }}>重新配对</PocketButton>
          </View>
        </View>
      </PocketSheet>

      <PocketSheet visible={openSheet === "about"} onDismiss={() => setOpenSheet(null)} title="关于与更新" sub={`Herdr Pocket v${currentVersion()}`}>
        <View style={{ gap: 2 }}>
          {updatesSupported ? (
            <>
              <Row icon="update" title={release ? `发现新版本 v${release.version}` : "检查应用更新"} sub={updateState.phase === "checking" ? "检查中…" : updateState.note ?? `当前 v${currentVersion()}`} right={updateState.phase === "checking" ? <PocketSpinner size={18} /> : undefined} onPress={() => { if (updateState.phase === "ready") void installUpdate(); else if (release) void downloadUpdate(); else void checkForUpdate(true); }} />
              <RowDivider />
              <Row icon="flask-outline" title="接收 Beta 测试版" sub={updateChannel === "beta" ? "已开启测试通道" : "默认仅接收正式版"} right={<Toggle label="接收 Beta 测试版" value={updateChannel === "beta"} disabled={demo} onChange={(v) => set({ updateChannel: v ? "beta" : "stable", updateCheckedAt: 0 })} />} />
            </>
          ) : (
            <Row icon="information-outline" title="当前版本" sub={`v${currentVersion()}${isPrereleaseVersion(currentVersion()) ? "（Beta）" : "（正式版）"}`} />
          )}
        </View>
      </PocketSheet>

      {skinSheetOpen ? <StatusIndicatorSkinPickerSheet visible onDismiss={() => setSkinSheetOpen(false)} onSelectSkin={(next) => { void pushGlobalAppearanceSettings({ statusIndicatorSkin: next }); }} /> : null}
      {companionOpen ? <CompanionPickerSheet visible mood="idle" onDismiss={() => setCompanionOpen(false)} /> : null}
      {metricsHost ? <HostMetricsSheet visible host={metricsHost} onDismiss={() => setMetricsHost(null)} onOpenRemoteDesktop={(h) => { setMetricsHost(null); setRemoteHost(h); }} /> : null}
      {toolsHost ? <HostToolsSheet visible host={toolsHost} onDismiss={() => setToolsHost(null)} /> : null}
      {remoteHost ? <MobilePortalModal visible host={remoteHost} autoOpenScreen onDismiss={() => setRemoteHost(null)} /> : null}
      <PocketDialog
        visible={confirmRePair}
        onDismiss={() => setConfirmRePair(false)}
        title="要重新配对吗？"
        body="这台手机的授权会作废，之后扫码或输入配对码即可重新连接。"
        actions={[
          { label: "取消", tone: "ghost", onPress: () => setConfirmRePair(false) },
          { label: "重新配对", tone: "danger", onPress: () => { setConfirmRePair(false); void signOut().then(() => router.replace("/connect")); } },
        ]}
      />
    </PageBackground>
  );
}
