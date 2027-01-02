/** Session-independent preferences; model, memory and team tools stay one level deeper. */
import { useEffect, useMemo, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import * as Native from "react-native";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Href } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { PHONE_PRESETS } from "../../lib/phoneAppearance";
import { PhoneProfileSections } from "./PhoneProfileSections";
import { ExperimentalSettingsView } from "./ExperimentalSettingsView";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  BUILTIN_AGENT_ICON_THEMES,
  PROTOCOL_VERSION,
  RELEASE_REPO,
  getOfficialAssistantPluginMeta,
  isPrereleaseVersion,
  normalizeAgentIconThemeId,
  normalizeStatusIndicatorSkin,
  type Device,
} from "@herdr-pocket/protocol";
import { HostMetricsSheet } from "../HostMetricsSheet";
import { HostToolsSheet } from "../HostToolsSheet";
import { MobileServerSwitcherCard } from "../MobileServerSwitcherCard";
import { CompanionPickerSheet } from "../MobileLivingCompanion";
import { MobilePortalModal } from "../MobilePortalModal";
import { PocketButton, PocketDialog, PocketSegmented, PocketSheet, PocketSpinner } from "../pocket";
import { Row, RowDivider, Toggle } from "../rows";
import * as StatusIndicatorGlyphMod from "../StatusIndicatorGlyph";
import { HarnessAvatar, PageBackground } from "../ui";
import { alertsInBackground, alertsSupported, askNotificationPermission, useAlerts } from "../../lib/alerts";
import { loadAssistant, loadAssistantSettings, pushGlobalAppearanceSettings, setAssistantConfirm, setTeaHouseEnabled, updateAssistantPlugins, useAssistant } from "../../lib/assistant";
import { getAvailableMobileThemes, useExtensions } from "../../lib/extensions";
import { findPendingPluginRepairCta, type MobilePluginConfigWithReuse } from "../../lib/mobilePluginZeroBurdenHelper";
import type { PhoneSetting } from "../../lib/phoneSettings";
import { isMockServer } from "../../lib/mockFlag";
import { resolveAssistantDisplayName } from "../../lib/mobileCompanion";
import { solveMobileNavClearance } from "../../lib/mobileNavClearance";
import { classifyMobileServerMode } from "../../lib/mobileUiHelpers";
import { call, pingNow } from "../../lib/relay";
import { selectSettingsHostSummarySig } from "../../lib/mobileTapPerf";
import { createRestoreSettings, restoreCopy, restoreRequest } from "../../lib/restoreSettings";
import { signOut } from "../../lib/session";
import { useLive, useSettings, type DefaultAgentMode, type ThemeMode } from "../../lib/store";
import { SETTINGS_CORE_SECTIONS, resolveSettingsDisclosure } from "../../lib/settingsDisclosure";
import { recordMobileAgentViewMode } from "../../lib/uiStateSync";
import { checkForUpdate, currentVersion, downloadUpdate, installUpdate, updatesSupported, useNewRelease, useUpdate } from "../../lib/update";
import { formatIosVersionSummary, openIosTestFlightApp } from "../../lib/iosTestFlightUpdate";
import { resolveMobileAppBuild } from "../../lib/mobileTelemetryMeta";
import { syncNativeVoice, voiceprintSupported } from "../../lib/voice";
import { PocketNative } from "../../../modules/pocket-native";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

export const EXPERIMENTAL_SETTINGS_SECTIONS = SETTINGS_CORE_SECTIONS;

const THEME_LABEL: Record<ThemeMode, string> = { system: "跟随系统", light: "浅色", dark: "深色" };
const SCALE_LABEL: Record<number, string> = { 0.85: "小", 1: "标准", 1.15: "大", 1.3: "特大" };
const CHAT_MODE_LABEL = { compact: "精简", standard: "标准", expanded: "全展示" } as const;
const LINK_TEXT = { idle: "未连接", connecting: "连接中…", online: "已连接", offline: "重连中", unauthorized: "授权失效" } as const;
type OpenSheet = Exclude<PhoneSetting, "quotas"> | null;

function InlineHostRestore({ host }: { host: Device }) {
  const online = useLive((s) => s.link === "online");
  const id = online && host.online ? host.id : "";
  const client = useMemo(() => createRestoreSettings(id, restoreRequest(call)), [id]);
  const [choosingMode, setChoosingMode] = useState(false);
  const { settings, legacy, error } = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  useEffect(() => { void client.load(); }, [client]);
  if (!id) return <Row icon="restart" title={restoreCopy.resume} sub={restoreCopy.offline} dim />;
  const mode = restoreCopy.modes.find((entry) => entry.value === settings?.autoResumeMode);
  return (
    <>
      <Row
        icon="restart"
        title={restoreCopy.resume}
        sub={legacy ? restoreCopy.legacy : settings ? restoreCopy.about + (settings.autoResumeLocked ? restoreCopy.locked : "") : error || "读取中…"}
        right={settings ? <Toggle label={restoreCopy.resume} value={settings.autoResume} disabled={client.disabled("autoResume")} onChange={(autoResume) => void client.save({ autoResume })} /> : null}
      />
      {settings && !legacy ? (
        <>
          <RowDivider />
          <Row icon="format-list-checks" title="恢复范围" dim={client.disabled("autoResumeMode")}
            sub={mode ? mode.label + "。" + mode.about + (settings.autoResumeModeLocked ? restoreCopy.locked : "") : undefined}
            onPress={client.disabled("autoResumeMode") ? undefined : () => setChoosingMode(open => !open)} />
          {choosingMode && !client.disabled("autoResumeMode") ? restoreCopy.modes.map(entry => (
            <Row key={entry.value} icon={entry.value === settings.autoResumeMode ? "check-circle" : "circle-outline"}
              title={entry.label} sub={entry.about}
              onPress={() => { setChoosingMode(false); void client.selectMode(entry.value); }} />
          )) : null}
          <RowDivider />
          <Row icon="play-circle-outline" title={restoreCopy.continue}
            sub={restoreCopy.continueAbout + (settings.autoContinueLocked ? restoreCopy.locked : "")}
            right={<Toggle label={restoreCopy.continue} value={settings.autoContinueOnRestart}
              disabled={client.disabled("autoContinueOnRestart")}
              onChange={(autoContinueOnRestart) => void client.save({ autoContinueOnRestart })} />} />
        </>
      ) : null}
      {error ? <Row icon="refresh" title="重新读取" sub={settings ? error : undefined} onPress={() => void client.load()} /> : null}
    </>
  );
}

/** Give each capability a single row. Keep the switch separate from a
 * navigation target so a toggle cannot also push a screen. */
function Capability({ title, onPress, hint, children }: {
  title: string; onPress?: () => void; hint?: string; children: ReactNode;
}) {
  const p = usePalette();
  const label = <Text numberOfLines={1} style={{ color: p.ink, fontFamily: fonts.bodySemi, flexShrink: 1, minWidth: 0 }}>{title}</Text>;
  const line = { flexDirection: "row", minHeight: 46, alignItems: "center", gap: space.xs } as const;
  return (
    <View style={line}>
      {onPress ? (
        <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityHint={hint} onPress={onPress}
          style={({ pressed }) => [line, { flex: 1, minWidth: 0, opacity: pressed ? .72 : 1 }]}>
          {label}
          <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
        </Pressable>
      ) : <View style={{ flex: 1, minWidth: 0 }}>{label}</View>}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>{children}</View>
    </View>
  );
}

export function ExperimentalSettingsScreen({ onBack }: { onBack?: () => void } = {}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = Native.useWindowDimensions();
  const navClearance = useMemo(
    () =>
      solveMobileNavClearance({
        platform: Native.Platform.OS === "ios" ? "ios" : Native.Platform.OS === "android" ? "android" : "web",
        windowHeight,
        safeBottomInset: insets.bottom,
        tabBarMode: onBack ? "none" : "floating",
        keyboardOpen: false,
        keyboardHeight: 0,
        keyboardConsumedByAncestor: false,
      }),
    [insets.bottom, onBack, windowHeight],
  );
  const [supportError, setSupportError] = useState(false);
  const termView = useSettings(s => s.termViewMode);
  const showShells = useSettings(s => s.showShells);
  const confirmLinks = useSettings(s => s.confirmBrowserLinks);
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
  const liveAvatarDiyEnabled = useSettings((x) => x.liveAvatarDiyEnabled);
  const updateChannel = useSettings((x) => x.updateChannel);
  const updateAutoPrompt = useSettings((x) => x.updateAutoPrompt);
  const assistantCustomName = useSettings((x) => x.assistantCustomName);
  const agentIconTheme = normalizeAgentIconThemeId(useSettings((x) => x.agentIconTheme));
  const statusIndicatorSkin = normalizeStatusIndicatorSkin(useSettings((x) => x.statusIndicatorSkin));
  const set = useSettings((x) => x.set);

  const link = useLive((x) => x.link);
  const hostsSummary = useLive((x) => selectSettingsHostSummarySig(x.devices));
  const directCount = useLive((x) => Object.keys(x.direct).length);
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
  const updateBusy = updateState.phase === "checking" || updateState.phase === "downloading";

  const [openSheet, setOpenSheet] = useState<OpenSheet>(null);
  const [quotasOpen, setQuotasOpen] = useState(false);
  const [QuotasHost, setQuotasHost] = useState<{
    MobileQuotasModal: ComponentType<{ visible: boolean; onDismiss: () => void; state: unknown }>;
    useMobileMultiHostQuotas: (active?: boolean) => unknown;
  } | null>(null);
  useEffect(() => {
    if (!quotasOpen || QuotasHost) return;
    let alive = true;
    void import("../MobileQuotasModal").then((m) => {
      if (alive) setQuotasHost({ MobileQuotasModal: m.MobileQuotasModal as never, useMobileMultiHostQuotas: m.useMobileMultiHostQuotas });
    }).catch(() => {});
    return () => { alive = false; };
  }, [QuotasHost, quotasOpen]);
  const [selectedHost, setSelectedHost] = useState<Device | null>(null);
  const [metricsHost, setMetricsHost] = useState<Device | null>(null);
  const [toolsHost, setToolsHost] = useState<Device | null>(null);
  const [remoteHost, setRemoteHost] = useState<Device | null>(null);
  const [skinSheetOpen, setSkinSheetOpen] = useState(false);
  const [companionOpen, setCompanionOpen] = useState(false);
  const [confirmRePair, setConfirmRePair] = useState(false);

  useEffect(() => { if (!useAssistant.getState().loaded) void loadAssistant(); }, []);
  useEffect(() => {
    if (openSheet === "assistant") void loadAssistantSettings().catch(() => undefined);
  }, [openSheet]);

  const demo = isMockServer(server);
  const serverMode = classifyMobileServerMode(server);
  const assistantName = resolveAssistantDisplayName(assistantCustomName);
  const allThemes = useMemo(
    () => getAvailableMobileThemes({ ...useExtensions.getState(), activeThemeId, installedThemes }),
    [activeThemeId, installedThemes],
  );
  const voiceMasterOn = voiceDenoise || voiceFilter;
  const [onlineHostCount, totalHostCount] = hostsSummary.split("/").map((n) => Number.parseInt(n, 10) || 0) as [number, number];
  const disclosure = resolveSettingsDisclosure({
    alertsSupported,
    alertsEnabled: alertsOn,
    alertPermissionStatus: alerts.notificationsAllowed === false ? "denied" : "granted",
    voiceSupported: voiceprintSupported || demo,
    voiceMasterEnabled: voiceMasterOn,
    updatesSupported,
    isDemoMode: demo,
    onlineHostCount,
    totalHostCount,
    directLinkCount: directCount,
  });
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

  const handleDefaultModeChange = (next: DefaultAgentMode) => {
    set({ defaultAgentMode: next });
    recordMobileAgentViewMode("__default__", next, { updateDefault: true });
  };

  return (
    <PageBackground style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
      <ExperimentalSettingsView
        mode={defaultAgentMode} onMode={handleDefaultModeChange}
        onBack={onBack}
        bottomPad={navClearance.scrollContentBottomPad}
        viewportBottomInset={navClearance.scrollViewportBottomMargin}
        embeddedTitles={onBack ? undefined : EXPERIMENTAL_SETTINGS_SECTIONS.map(group => group.title)}
        values={{
          hosts: demo ? "演示模式" : `${disclosure.hostsValueLabel} · ${LINK_TEXT[link]}`,
          assistant: assistantName,
          appearance: `${THEME_LABEL[themeMode]} · ${SCALE_LABEL[textScale] ?? Math.round(textScale * 100) + "%"}`,
          alerts: `${disclosure.alertsValueLabel} · ${disclosure.voiceValueLabel}`,
          quotas: "实时额度与快切",
          plugins: pendingRepairCta?.label ?? (enabledPluginCount ? `已开启 ${enabledPluginCount} 项` : "扩展与浏览器"),
          about: release ? "有新版本" : `v${currentVersion()}`,
        }}
        onOpen={(id) => {
          if (id === "quotas") setQuotasOpen(true);
          else setOpenSheet(id);
        }}
        onReplayAssistantOnboarding={() => useLive.setState({ assistantOnboardingOpen: true })}
      />
      <PocketDialog visible={supportError} title="无法打开浏览器" body="请检查是否已设置默认浏览器。"
        onDismiss={() => setSupportError(false)} actions={[{ label: "知道了", onPress: () => setSupportError(false) }]} />

      <PocketSheet visible={openSheet === "hosts"} onDismiss={() => { setOpenSheet(null); setSelectedHost(null); }} title={selectedHost ? selectedHost.name : "电脑与服务器"} sub={selectedHost ? (selectedHost.online ? "在线主机" : "离线主机") : `${serverMode.label} · ${hostsSummary} 台在线`}>
        {openSheet === "hosts" ? (
          <View style={{ gap: space.md }}>
            <ExperimentalHostsSheetBody
              selectedHost={selectedHost}
              onSelectHost={setSelectedHost}
              onClose={() => setOpenSheet(null)}
              onOpenMetrics={(h) => { setOpenSheet(null); setMetricsHost(h); }}
              onOpenRemote={(h) => { setOpenSheet(null); setRemoteHost(h); }}
              onOpenTools={(h) => { setOpenSheet(null); setToolsHost(h); }}
              onRequestRePair={() => { setOpenSheet(null); setConfirmRePair(true); }}
            />
            {!selectedHost ? <ExperimentalDiagnosticsSheetBody onRequestRePair={() => { setOpenSheet(null); setConfirmRePair(true); }} /> : null}
          </View>
        ) : null}
      </PocketSheet>

      <PocketSheet visible={openSheet === "appearance"} onDismiss={() => setOpenSheet(null)} title="外观与排版">
        <View style={{ gap: space.md }}>
          <PocketSegmented value={themeMode} onChange={(v) => set({ themeMode: v })} segments={[{ value: "system", label: "跟随系统" }, { value: "light", label: "浅色" }, { value: "dark", label: "深色" }]} />
          <Row icon="format-size" title="对话显示与字号" sub={`${CHAT_MODE_LABEL[chatDisplayMode]} · ${SCALE_LABEL[textScale] ?? Math.round(textScale * 100) + "%"}`} onPress={() => { setOpenSheet(null); router.push("/display-settings" as Href); }} />
          <View style={{ gap: 6 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted }}>终端显示</Text>
            <PocketSegmented
              value={termView ?? "auto"}
              onChange={(value) => set({ termViewMode: value === "auto" ? null : value })}
              segments={[{ value: "auto", label: "自动" }, { value: "fit", label: "适应宽度" }, { value: "read", label: "阅读" }]}
            />
            <Row icon="console" title="显示独立终端" right={<Toggle label="显示独立终端" value={showShells} onChange={(v) => set({ showShells: v })} />} />
          </View>
          <View style={{ gap: 6 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted }}>配色主题</Text>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              {PHONE_PRESETS.map((preset) => (
                <PocketButton key={preset.id} grow variant={activeThemeId === preset.id ? "primary" : "soft"} onPress={() => setActiveTheme(preset.id)}>
                  {preset.name}
                </PocketButton>
              ))}
            </View>
            <Row icon="palette-outline" title="更多主题" onPress={() => { setOpenSheet(null); router.push("/assistant-config/plugins?tab=themes" as Href); }} />
            {allThemes.filter(({ pack }) => !PHONE_PRESETS.some((preset) => preset.id === pack.id)).map(({ pack }) => (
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
          <Row
            icon="shape-outline"
            title="状态样式"
            right={StatusIndicatorGlyphMod.StatusIndicatorSkinPreviewStrip ? <StatusIndicatorGlyphMod.StatusIndicatorSkinPreviewStrip skin={statusIndicatorSkin} palette={p} compact size={14} /> : undefined}
            onPress={() => { setOpenSheet(null); setSkinSheetOpen(true); }}
          />
        </View>
      </PocketSheet>

      <PocketSheet visible={openSheet === "alerts"} onDismiss={() => setOpenSheet(null)} title="提醒与语音">
        <View style={{ gap: 2 }}>
          <Row icon="bell-outline" title={alertsInBackground ? "后台提醒" : "应用提醒"} sub={alertsOn ? (alerts.connected ? "已开启并连接" : "正在连接提醒服务") : "关闭后隐藏所有子提醒项"} right={<Toggle label="通知总开关" value={alertsOn} disabled={!alertsSupported} onChange={async (v) => { set({ alertsOn: v }); if (v) await askNotificationPermission(); }} />} />
          {disclosure.showAlertSystemSettingsCta ? (
            <>
              <RowDivider />
              <Row icon="cog-outline" title="前往系统设置开启通知" sub="系统通知权限被拒绝时才显示此项" onPress={() => void Native.Linking.openSettings?.().catch(() => undefined)} />
            </>
          ) : null}
          {disclosure.showAlertSubControls ? (
            <>
              <RowDivider />
              <Row icon="hand-back-left-outline" title="会话等待确认时" right={<Toggle label="等待确认提醒" value={alertBlocked} onChange={(v) => set({ alertBlocked: v })} />} />
              <RowDivider />
              <Row icon="check-circle-outline" title="会话跑完时" right={<Toggle label="跑完提醒" value={alertDone} onChange={(v) => set({ alertDone: v })} />} />
              {disclosure.showAlertTestAction ? (<><RowDivider /><Row icon="bell-ring-outline" title="发送测试提醒" onPress={() => PocketNative?.testNotice("测试提醒", "通知通道正常")} /></>) : null}
            </>
          ) : null}
          <RowDivider />
          <Row icon="waveform" title="语音增强与降噪" sub={voiceMasterOn ? "开启后可调整声纹过滤与语音服务" : "关闭以保持原始麦克风输入"} right={<Toggle label="语音增强开关" value={voiceMasterOn} disabled={!voiceprintSupported && !demo} onChange={(v) => { set({ voiceDenoise: v, voiceFilter: v ? voiceFilter : false }); syncNativeVoice(); }} />} />
          {disclosure.showVoiceSubControls ? (
            <>
              <RowDivider />
              <Row icon="shield-account-outline" title="声纹过滤（只认我的声音）" sub={voiceprint ? "已录入声纹" : "未录入"} onPress={() => { setOpenSheet(null); router.push("/voiceprint"); }} />
            </>
          ) : null}
          <RowDivider />
          <Row icon="account-voice" title="语音通话模型" sub="管理实时语音服务与音色" onPress={() => { setOpenSheet(null); router.push("/assistant-config/voice"); }} />
        </View>
      </PocketSheet>

      <PocketSheet visible={openSheet === "plugins"} onDismiss={() => setOpenSheet(null)} title="扩展能力与浏览器">
        <View style={{ gap: 2 }}>
          <Row icon="puzzle-outline" title="扩展市场与插件" sub={pendingRepairCta?.label ?? (enabledPluginCount ? `已开启 ${enabledPluginCount} 项` : "管理插件与主题")} onPress={() => { setOpenSheet(null); router.push("/assistant-config/plugins" as Href); }} />
          <RowDivider />
          <Row icon="web" title="打开外部链接前确认" sub="会话消息和代码中的网页链接使用系统浏览器打开" right={<Toggle label="打开前确认" value={confirmLinks} onChange={(v) => set({ confirmBrowserLinks: v })} />} />
        </View>
      </PocketSheet>

      <PocketSheet visible={openSheet === "assistant"} onDismiss={() => setOpenSheet(null)} title="助理与模型" maxHeight="94%">
        <PhoneProfileSections name={assistantName} open={(page, id) => {
          setOpenSheet(null);
          if (page === "portrait") setCompanionOpen(true);
          else if (page === "prompts" && id) router.push({ pathname: "/assistant-config/prompt", params: { id } });
          else router.push(`/assistant-config/${page}` as Href);
        }}>
          <View testID="experimental-settings-core-capabilities"
            style={{ marginHorizontal: space.md, paddingVertical: space.sm, borderTopWidth: 1, borderColor: p.divider }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.muted }}>核心能力</Text>
            <Capability title="桌面操控（OpenCU）" hint="管理可用主机"
              onPress={() => { setOpenSheet(null); router.push("/assistant-config/plugins" as Href); }}>
              {statusChip(openCuEnabled ? "已就绪" : "未开启", openCuEnabled, "experimental-cap-status-opencu")}
              <Toggle label="桌面操控（OpenCU）" value={openCuEnabled} onChange={(v) => setPocketPluginEnabled("computer-use", v)} />
            </Capability>
            <Capability title="AI 浏览器">
              {statusChip(aiBrowserEnabled ? "已开启" : "未开启", aiBrowserEnabled, "experimental-cap-status-aibrowser")}
              <Toggle label="AI 浏览器" value={aiBrowserEnabled} onChange={(v) => {
                setPocketPluginEnabled("ai-browser", v);
                void updateAssistantPlugins({ plugins: { ...assistantPlugins, browser: v } }).catch(() => undefined);
              }} />
            </Capability>
            <Capability title="动手前先问我">
              <Toggle label="动手前先问我" value={askFirst === "always"} disabled={askFirst === null}
                onChange={(v) => void setAssistantConfirm(v ? "always" : "never")} />
            </Capability>
            <Capability title="扩展能力"
              onPress={() => { setOpenSheet(null); router.push("/assistant-config/plugins" as Href); }}>
              {statusChip(pendingRepairCta?.label ?? (enabledPluginCount ? `已开启 ${enabledPluginCount} 项` : "自动复用模型"),
                !pendingRepairCta, "experimental-cap-status-plugins")}
            </Capability>
            <Row icon="auto-fix" title="助理使用引导" sub="重新设置助理名称、头像、本机智能体或云端模型" onPress={() => useLive.setState({ assistantOnboardingOpen: true })} />
          </View>
        </PhoneProfileSections>
      </PocketSheet>

      <PocketSheet visible={openSheet === "about"} onDismiss={() => setOpenSheet(null)} title="关于与诊断" sub={`Atmamis v${currentVersion()} · 协议 v${PROTOCOL_VERSION}`}>
        <View style={{ gap: 2 }}>
          {updatesSupported ? (
            <>
              <Row icon="update" title={release ? `发现新版本 v${release.version}` : "检查应用更新"} sub={updateState.phase === "checking" ? "检查中…" : updateState.note ?? `当前 v${currentVersion()}`} right={updateState.phase === "checking" ? <PocketSpinner size={18} /> : undefined} onPress={() => { if (updateState.phase === "ready") void installUpdate(); else if (release) void downloadUpdate(); else void checkForUpdate(true); }} />
              <RowDivider />
              <Row icon="bell-check-outline" title="自动弹出更新提醒"
                right={<Toggle label="自动弹出更新提醒" value={updateAutoPrompt} disabled={demo}
                  onChange={(value) => { set({ updateAutoPrompt: value }); if (value) void checkForUpdate(false); }} />} />
              {disclosure.showUpdateChannelToggle ? (
                <>
                  <RowDivider />
                  <Row icon="flask-outline" title="接收 Beta 测试版" sub={updateChannel === "beta" ? "已开启测试通道" : "默认仅接收正式版"}
                    right={<Toggle label="接收 Beta 测试版" value={updateChannel === "beta"} disabled={demo || updateBusy} onChange={(enabled) => {
                      const pending = useSettings.getState().updateRelease;
                      const clearBeta = !enabled && !isPrereleaseVersion(currentVersion()) && pending && isPrereleaseVersion(pending.version);
                      set({ updateChannel: enabled ? "beta" : "stable", updateCheckedAt: 0, ...(clearBeta ? { updateRelease: null } : {}) });
                      if (enabled) void checkForUpdate(true, undefined, "beta");
                      else if (clearBeta) useUpdate.setState({ phase: "idle", note: null });
                    }} />} />
                  {updateChannel !== "beta" && !isPrereleaseVersion(currentVersion()) ? (
                    <Row icon="test-tube" title="手动检查测试版更新" sub="不修改默认更新通道"
                      dim={demo || updateBusy} onPress={demo || updateBusy ? undefined : () => void checkForUpdate(true, undefined, "beta")} />
                  ) : null}
                </>
              ) : null}
            </>
          ) : Native.Platform.OS === "ios" ? (
            <>
              <Row
                icon="update"
                title={release ? `发现新版本 v${release.version}` : "检查应用更新"}
                sub={
                  updateState.phase === "checking"
                    ? "正在检查最新版本…"
                    : updateState.note ?? formatIosVersionSummary(currentVersion(), resolveMobileAppBuild())
                }
                right={updateState.phase === "checking" ? <PocketSpinner size={18} /> : undefined}
                onPress={() => {
                  if (release) void openIosTestFlightApp({ fallbackReleasePage: release.page });
                  else void checkForUpdate(true);
                }}
              />
              <RowDivider />
              <Row
                icon="rocket-launch-outline"
                title="前往 TestFlight 更新"
                sub="直接打开 TestFlight 查看并安装最新测试版"
                onPress={() => void openIosTestFlightApp({ fallbackReleasePage: release?.page })}
              />
            </>
          ) : (
            <Row icon="information-outline" title="当前版本" sub={`v${currentVersion()}${isPrereleaseVersion(currentVersion()) ? "（Beta）" : "（正式版）"}`} />
          )}
          <RowDivider />
          <Row icon="face-woman-shimmer-outline" title="动态形象工坊" right={<Toggle label="动态形象工坊" value={liveAvatarDiyEnabled} onChange={(v) => { set({ liveAvatarDiyEnabled: v }); void pushGlobalAppearanceSettings({ liveAvatarDiyEnabled: v }); }} />} />
          <RowDivider />
          <Row icon="account-multiple-outline" title="伙伴" right={<Toggle label="伙伴" value={teaHouseEnabled} onChange={(v) => void setTeaHouseEnabled(v)} />} />
          <RowDivider />
          <Row icon="lifebuoy" title="问题反馈" onPress={() => void Native.Linking.openURL(`https://github.com/${RELEASE_REPO}/issues`).catch(() => setSupportError(true))} />
          <RowDivider />
          <Row icon="compass-outline" title="重温新手引导" onPress={() => {
            setOpenSheet(null);
            useLive.setState({ tutorialReplayOpen: true });
          }} />
        </View>
      </PocketSheet>
      {quotasOpen && QuotasHost ? <LazySettingsQuotasHost host={QuotasHost} visible onDismiss={() => setQuotasOpen(false)} /> : null}

      {skinSheetOpen && StatusIndicatorGlyphMod.StatusIndicatorSkinPickerSheet ? <StatusIndicatorGlyphMod.StatusIndicatorSkinPickerSheet visible onDismiss={() => setSkinSheetOpen(false)} onSelectSkin={(next) => { void pushGlobalAppearanceSettings({ statusIndicatorSkin: next }); }} /> : null}
      {companionOpen ? <CompanionPickerSheet visible mood="idle" onDismiss={() => setCompanionOpen(false)} /> : null}
      {metricsHost ? <HostMetricsSheet visible host={metricsHost} onDismiss={() => setMetricsHost(null)} onOpenRemoteDesktop={(h) => { setMetricsHost(null); setRemoteHost(h); }} /> : null}
      {toolsHost ? <HostToolsSheet visible host={toolsHost} onDismiss={() => setToolsHost(null)} /> : null}
      {remoteHost ? <MobilePortalModal visible host={remoteHost} autoOpenScreen onDismiss={() => setRemoteHost(null)} /> : null}
      <PocketDialog
        visible={confirmRePair}
        onDismiss={() => setConfirmRePair(false)}
        title={demo ? "要退出演示模式吗？" : "要重新配对吗？"}
        body={demo ? "退出演示后可扫码或输入邀请链接连接真实服务器。" : "这台手机的授权会作废，之后扫码或输入配对码即可重新连接。"}
        actions={[
          { label: "取消", tone: "ghost", onPress: () => setConfirmRePair(false) },
          { label: demo ? "退出演示" : "重新配对", tone: "danger", onPress: () => { setConfirmRePair(false); void signOut().then(() => router.replace("/connect")); } },
        ]}
      />
    </PageBackground>
  );
}

/** Mounted only while the Hosts sheet is open so `devices`/`direct` heartbeats never re-render the Settings root. */
function ExperimentalHostsSheetBody({
  selectedHost,
  onSelectHost,
  onClose,
  onOpenMetrics,
  onOpenRemote,
  onOpenTools,
  onRequestRePair,
}: {
  selectedHost: Device | null;
  onSelectHost: (h: Device | null) => void;
  onClose: () => void;
  onOpenMetrics: (h: Device) => void;
  onOpenRemote: (h: Device) => void;
  onOpenTools: (h: Device) => void;
  onRequestRePair: () => void;
}) {
  const devices = useLive((x) => x.devices);
  const direct = useLive((x) => x.direct);
  const hosts = useMemo(
    () => Object.values(devices).filter((d) => d.kind === "host").sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    [devices],
  );
  if (selectedHost) {
    return (
      <View style={{ gap: 2 }}>
        <Row icon="arrow-left" title="返回电脑列表" onPress={() => onSelectHost(null)} />
        <RowDivider />
        <Row icon="chip" title="实时硬件状态" dim={!selectedHost.online} onPress={selectedHost.online ? () => onOpenMetrics(selectedHost) : undefined} />
        <RowDivider />
        <Row icon="monitor" title="远程桌面" dim={!selectedHost.online} onPress={selectedHost.online ? () => onOpenRemote(selectedHost) : undefined} />
        <RowDivider />
        <Row icon="update" title="组件版本与更新" onPress={() => onOpenTools(selectedHost)} />
        <RowDivider />
        <InlineHostRestore host={selectedHost} />
        <RowDivider />
        <Row icon="link-variant" title="重新配对当前手机" onPress={onRequestRePair} />
      </View>
    );
  }
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <PocketButton size="sm" grow icon="qrcode-scan" onPress={() => { onClose(); router.push("/scan"); }}>扫码加电脑</PocketButton>
        <PocketButton size="sm" grow variant="soft" icon="qrcode" onPress={() => { onClose(); router.push("/pair-new"); }}>邀请设备</PocketButton>
      </View>
      <MobileServerSwitcherCard onSwitched={onClose} />
      {hosts.map((h) => <Row key={h.id} icon="laptop" title={h.name} sub={`${h.online ? "在线" : "离线"}${direct[h.id] ? " · 直连" : ""}`} onPress={() => onSelectHost(h)} />)}
    </View>
  );
}

/** Mounted only while the Quotas modal is open from Settings. */
function LazySettingsQuotasHost({
  host,
  visible,
  onDismiss,
}: {
  host: {
    MobileQuotasModal: ComponentType<{ visible: boolean; onDismiss: () => void; state: unknown }>;
    useMobileMultiHostQuotas: (active?: boolean) => unknown;
  };
  visible: boolean;
  onDismiss: () => void;
}) {
  const state = host.useMobileMultiHostQuotas(visible);
  const Modal = host.MobileQuotasModal;
  return <Modal visible={visible} onDismiss={onDismiss} state={state} />;
}

/** Mounted only while the Diagnostics sheet is open so `rttMs`/`direct` ticks never re-render the Settings root. */
function ExperimentalDiagnosticsSheetBody({ onRequestRePair }: { onRequestRePair: () => void }) {
  const rttMs = useLive((x) => x.rttMs);
  const directCount = useLive((x) => Object.keys(x.direct).length);
  return (
    <View style={{ gap: space.sm }}>
      <Row icon="pulse" title="链路延迟" sub={rttMs != null ? `${rttMs} ms · ${directCount > 0 ? `${directCount} 路直连` : "中继模式"}` : "等待测速"} />
      <MobileServerSwitcherCard />
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <PocketButton size="sm" grow variant="soft" icon="refresh" onPress={() => pingNow()}>立即重连测速</PocketButton>
        <PocketButton size="sm" grow variant="danger" icon="link-off" onPress={onRequestRePair}>重新配对</PocketButton>
      </View>
    </View>
  );
}
