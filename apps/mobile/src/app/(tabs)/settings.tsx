import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AppState, Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { router, useIsFocused, type Href } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  BUILTIN_AGENT_ICON_THEMES,
  DEFAULT_AGENT_ICON_PREVIEW_HARNESSES,
  PROTOCOL_VERSION,
  filterEligibleQuotaAlerts,
  isPrereleaseVersion,
  normalizeAgentIconThemeId,
  normalizeStatusIndicatorSkin,
  type PortalDisplayMode,
} from "@herdr-pocket/protocol";
import { Card, HarnessAvatar, PageBackground, PageTitle, SectionHeader } from "../../components/ui";
import { Row, RowDivider as Divider, Toggle, type RowIcon as IconName } from "../../components/rows";
import { ConfigSnackbar } from "../../components/configParts";
import { PocketDialog, PocketProgress, PocketSheet, PocketSpinner } from "../../components/pocket";
import { HostToolsSheet } from "../../components/HostToolsSheet";
import { MobileQuotasModal, useMobileMultiHostQuotas } from "../../components/MobileQuotasModal";
import { StatusIndicatorSkinPickerSheet, StatusIndicatorSkinPreviewStrip } from "../../components/StatusIndicatorGlyph";
import { MobileLivingCompanion } from "../../components/MobileLivingCompanion";
import { resolveAssistantDisplayName } from "../../lib/mobileCompanion";
import { useLive, useSettings, type ThemeMode } from "../../lib/store";
import { useMobileQuotaPrefs } from "../../lib/mobileQuotaPrefs";
import { useSyncedUiState } from "../../lib/uiStateSync";
import { classifyMobileServerMode } from "../../lib/mobileUiHelpers";
import { getActiveMobileThemePack, getAvailableMobileThemes, useExtensions } from "../../lib/extensions";
import { createRestoreSettings, restoreCopy, restoreRequest } from "../../lib/restoreSettings";
import { call } from "../../lib/relay";
import { signOut } from "../../lib/session";
import { isMockServer } from "../../lib/mock";
import { loadAssistant, loadAssistantSettings, pushGlobalAppearanceSettings, setAssistantConfirm, setTeaHouseEnabled, updateActionChainSettings, useAssistant } from "../../lib/assistant";
import { useAssistantConfig, useConfigWatch, VOICE_LABEL } from "../../lib/assistantConfig";
import { formatMemorySettingsLine } from "../../lib/memoryMeshHelpers";
import { alertsInBackground, alertsSupported, askNotificationPermission, refreshAlertState, useAlerts } from "../../lib/alerts";
import { checkForUpdate, currentVersion, downloadUpdate, installUpdate, openReleaseDownloadPage, resumeInstallIfAllowed, updatesSupported, useNewRelease, useUpdate } from "../../lib/update";
import { isVoiceprintLegacy, syncNativeVoice, voiceprintSupported } from "../../lib/voice";
import { useMobileVoiceModelDownload } from "../../lib/voiceModelDownload";
import { computeV3TabBarMetrics, horizontalPad } from "../../lib/layoutMetrics";
import { PocketNative } from "../../../modules/pocket-native";
import { usePalette } from "../../theme/theme";
import { fonts, makePalette, radius, space } from "../../theme/tokens";

export { classifyMobileServerMode };

const LINK_TEXT = { idle: "未连接", connecting: "连接中…", online: "已连接", offline: "断开了，重连中", unauthorized: "授权失效" } as const;
const SCALE_LABEL: Record<number, string> = { 0.85: "小", 1: "标准", 1.15: "大", 1.3: "特大" };
const CHAT_MODE_LABEL = { compact: "精简", standard: "标准", expanded: "全展示" } as const;
const PORTAL_MODE_LABEL: Record<PortalDisplayMode, string> = { collapsed: "默认收起", fan: "叠牌露头", tile: "平铺展开", cascade: "纵向叠列" };
const THEMES: { value: ThemeMode; label: string }[] = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];
export default function SettingsScreen() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  // Each setting is read where it is shown (ThemeChoice, TextScaleChoice, AlertsCard, ShellsRow), so
  // changing one redraws its own card, not the whole page.
  const server = useSettings((x) => x.server);
  const deviceId = useSettings((x) => x.deviceId);
  const deviceName = useSettings((x) => x.deviceName);
  const assistantCustomName = useSettings((x) => x.assistantCustomName);
  const assistantDisplayName = resolveAssistantDisplayName(assistantCustomName);
  const mobileUiV3 = useSettings((x) => x.mobileUiV3);
  const link = useLive((x) => x.link);
  const rtt = useLive((x) => x.rttMs);
  const onlineHostsCount = useLive((x) => Object.values(x.devices).filter((d) => d.kind === "host" && d.online).length);
  const [confirm, setConfirm] = useState(false);
  const [hostToolsOpen, setHostToolsOpen] = useState(false);
  const [quotasOpen, setQuotasOpen] = useState(false);
  const quotasState = useMobileMultiHostQuotas(true);
  const quotaAlertsEnabled = useMobileQuotaPrefs((x) => x.alertsEnabled);
  const quotaWarnPct = useMobileQuotaPrefs((x) => x.warnRemainingPct);
  const askFirst = useAssistant((x) => x.confirm);
  const assistantLoaded = useAssistant((x) => x.loaded);
  const [askError, setAskError] = useState<string | null>(null);
  useEffect(() => {
    if (!useAssistant.getState().loaded) void loadAssistant();
    else void loadAssistantSettings().catch(() => {});
  }, []);
  useEffect(() => {
    refreshAlertState();
    // Coming back from system settings: show what changed, and carry on with an update install.
    const sub = AppState.addEventListener("change", (st) => {
      if (st !== "active") return;
      refreshAlertState();
      resumeInstallIfAllowed();
    });
    return () => sub.remove();
  }, []);

  const demo = isMockServer(server);
  const serverMode = classifyMobileServerMode(server);
  const linkColor = link === "online" ? p.ink : link === "connecting" ? p.warn : p.error;
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);

  async function leave() {
    setConfirm(false);
    await signOut();
    router.replace("/connect");
  }

  const v3Bar = computeV3TabBarMetrics(insets.bottom);
  const scrollBottomPad = mobileUiV3 ? v3Bar.scrollBottomPadding + space.lg : space.xxxl;
  const ackedQuotaAlerts = useSyncedUiState((s) => s.state.acknowledgedQuotaAlerts);
  const quotaGroupCount = quotasState.aggregated.groups.length;
  const quotaAccountCount = quotasState.aggregated.accounts.length;
  const quotaAlertCount = quotaAlertsEnabled
    ? filterEligibleQuotaAlerts(quotasState.aggregated.alerts, ackedQuotaAlerts).length
    : 0;
  const quotaSummaryParts = [
    quotaGroupCount > 0
      ? `${quotaGroupCount} 组实时额度`
      : quotaAccountCount > 0
        ? `${quotaAccountCount} 个 OAuth 账号`
        : quotasState.onlineHosts.length > 0
          ? `${quotasState.onlineHosts.length} 台在线电脑`
          : "暂无在线电脑",
    quotaAlertsEnabled ? `低额度预警 ≤ ${quotaWarnPct}%` : "预警已关闭",
  ];
  const quotaSummaryLine = quotaSummaryParts.join(" · ");
  const statusLineParts = [
    LINK_TEXT[link],
    link === "online" && rtt != null ? `延迟 ${rtt} ms` : null,
    onlineHostsCount > 0 ? `${onlineHostsCount} 台在线` : null,
  ].filter(Boolean);

  return (
    <PageBackground>
      <ScrollView
        scrollIndicatorInsets={{ bottom: mobileUiV3 ? v3Bar.scrollBottomPadding : 0 }}
        contentContainerStyle={{ paddingTop: insets.top + space.xl, paddingLeft: padLeft, paddingRight: padRight, paddingBottom: scrollBottomPad }}
      >
        <PageTitle sub={`让${assistantDisplayName}更合你心意`}>设置</PageTitle>

        {/* Crisp flat device & connection card (semantic mode, zero raw domain or heavy chrome). */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${deviceName ?? "这台手机"}，${serverMode.label}，${statusLineParts.join("，")}，点按管理连接`}
          onPress={() => setConfirm(true)}
          style={({ pressed }) => ({
            marginTop: space.lg,
            borderRadius: radius.card,
            borderWidth: 1,
            borderColor: p.divider,
            backgroundColor: pressed ? p.surface3 : p.surface,
            padding: space.md,
            flexDirection: "row",
            alignItems: "center",
            gap: space.md,
          })}
        >
          <View
            style={{
              width: 56,
              height: 56,
              flexShrink: 0,
              borderRadius: 28,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              alignItems: "center",
              justifyContent: "center",
              overflow: "hidden",
            }}
          >
            <MobileLivingCompanion
              mood={link === "online" || demo ? "idle" : "sleepy"}
              size={54}
              pauseWhenIdle
              accessibilityLabel={assistantDisplayName}
            />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 17, lineHeight: 22, color: p.ink }}>
              {deviceName ?? "这台手机"}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  backgroundColor: p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                  borderRadius: radius.pill,
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                }}
              >
                <MaterialCommunityIcons name={serverMode.icon} size={12.5} color={p.accentText} />
                <Text style={{ color: p.ink, fontSize: 11.5, fontFamily: fonts.bodySemi }}>{serverMode.label}</Text>
              </View>
              <View
                accessibilityLabel={`连接状态：${LINK_TEXT[link]}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  backgroundColor: p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                  borderRadius: radius.pill,
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                }}
              >
                <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: linkColor }} />
                <Text numberOfLines={1} style={{ color: p.muted, fontSize: 11.5, fontFamily: fonts.mono }}>
                  {statusLineParts.join(" · ")}
                </Text>
              </View>
            </View>
          </View>
          <MaterialCommunityIcons name="chevron-right" size={20} color={p.faint} />
        </Pressable>

        <SectionHeader title="外观" />
        <Card style={{ paddingVertical: space.xs }}>
          <Row icon="theme-light-dark" title="明暗模式" sub="浅色、深色，或跟随系统（不改字体）">
            <ThemeChoice />
          </Row>
          <Divider />
          <ColorThemePickerRow />
          <Divider />
          <AgentIconThemePickerRow />
          <Divider />
          <StatusIndicatorSkinPickerRow />
          <Divider />
          <DisplaySettingsEntryRow />
        </Card>

        <SectionHeader title="订阅与额度" />
        <Card style={{ paddingVertical: space.xs }}>
          <Row
            icon="gauge"
            title="订阅与额度"
            sub={quotaSummaryLine}
            right={
              quotaAlertCount > 0 ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <View
                    style={{
                      backgroundColor: p.errorContainer,
                      borderWidth: 1,
                      borderColor: p.errorBorder,
                      borderRadius: radius.pill,
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                    }}
                  >
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: p.error }}>
                      {quotaAlertCount} 项预警
                    </Text>
                  </View>
                  <MaterialCommunityIcons name="chevron-right" size={22} color={p.faint} />
                </View>
              ) : undefined
            }
            onPress={() => setQuotasOpen(true)}
          />
        </Card>

        <SectionHeader title="助理提醒" />
        <AlertsCard demo={demo} />

        <SectionHeader title="小羊办事" />
        <Card style={{ paddingVertical: space.xs }}>
          <Row
            icon="comment-question-outline"
            title="小羊动手前先问我"
            sub={
              askError
                ? `没改成：${askError}`
                : askFirst === null
                  ? assistantLoaded
                    ? "服务器还不支持这个设置，更新服务器后可用"
                    : "正在读取…"
                  : askFirst === "always"
                    ? "发消息、按键、开新 agent 前先等你点确认。打电话时不等，直接办"
                    : "关着：小羊直接去办，办完照实告诉你结果"
            }
            dim={askFirst === null}
            right={
              <Toggle
                label="小羊动手前先问我"
                value={askFirst === "always"}
                disabled={askFirst === null}
                onChange={async (v) => {
                  setAskError(null);
                  try {
                    await setAssistantConfirm(v ? "always" : "never");
                  } catch (e) {
                    setAskError((e as Error).message);
                  }
                }}
              />
            }
          />
        </Card>

        <SectionHeader title="小羊的模型和说话方式" />
        <AssistantConfigCard />

        <SectionHeader title="通话声音" />
        <VoiceLocalCard demo={demo} />

        <SectionHeader title="重启与会话恢复" />
        <RestartSettingsCard key={JSON.stringify([server, deviceId])} />

        <SectionHeader title="连接" />
        <Card style={{ paddingVertical: space.xs }}>
          <Row icon="server-network" title="更换服务器 / 重新配对" sub="换一台服务器，或者让这台手机重新授权" onPress={() => setConfirm(true)} />
        </Card>

        <SectionHeader title="版本" />
        <Card style={{ paddingVertical: space.xs }}>
          {updatesSupported ? (
            <>
              <UpdateRow demo={demo} />
              <Divider />
              <AutoUpdatePromptRow demo={demo} />
              <Divider />
              <BetaChannelRow demo={demo} />
            </>
          ) : (
            <Row
              icon="update"
              title="当前版本"
              sub={`v${currentVersion()}${isPrereleaseVersion(currentVersion()) ? "（Beta 测试版）" : "（正式版）"}；iOS 版不在 App 里更新`}
            />
          )}
          <Divider />
          <Row
            icon="laptop"
            title="电脑端组件更新"
            sub="查看并直接更新已连接电脑上的 hc、Herdr、uniflo 与守护进程"
            onPress={() => setHostToolsOpen(true)}
          />
          <Divider />
          <Row
            icon="auto-fix"
            title="助理使用引导"
            sub="重新设置助理名称、头像、本机智能体或云端模型"
            onPress={() => useLive.setState({ assistantOnboardingOpen: true })}
          />
          <Divider />
          <Row
            icon="compass-outline"
            title="重温新手引导"
            sub="直接在真实页面走一遍添加电脑、扫码配对、新建空间与小羊助理"
            onPress={() => useLive.setState({ tutorialReplayOpen: true })}
          />
        </Card>

        <SectionHeader title="实验室" />
        <Card style={{ paddingVertical: space.xs }}>
          <MobileUiV3Row />
          <Divider />
          <LiveAvatarDiyRow />
          <Divider />
          <TeaHouseExperimentalRow />
          <Divider />
          <ActionChainExperimentalRow />
        </Card>

        <View style={{ alignItems: "center", gap: 6, paddingTop: space.xxl }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
            <View style={{ width: 36, height: 1, backgroundColor: p.divider }} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.muted }}>Herdr Pocket</Text>
            <View style={{ width: 36, height: 1, backgroundColor: p.divider }} />
          </View>
          <Text style={{ color: p.faint, fontSize: 12, fontFamily: fonts.mono }}>
            v{currentVersion()} · 协议 v{PROTOCOL_VERSION}
          </Text>
        </View>
      </ScrollView>

      <PocketDialog
        visible={confirm}
        onDismiss={() => setConfirm(false)}
        title="要重新配对吗？"
        body="这台手机的授权会作废，并从设备列表里移除。服务器地址会保留，之后扫码或输入一个新的配对码就能连回来。"
        actions={[
          { label: "取消", onPress: () => setConfirm(false), tone: "ghost" },
          { label: "重新配对", onPress: () => void leave(), tone: "danger" },
        ]}
      />
      {/* A save made on a config screen just closed, or another phone's change. */}
      <ConfigSnackbar message={null} onDismiss={() => undefined} />
      {hostToolsOpen ? <HostToolsSheet visible onDismiss={() => setHostToolsOpen(false)} /> : null}
      {quotasOpen ? <MobileQuotasModal visible onDismiss={() => setQuotasOpen(false)} state={quotasState} /> : null}
    </PageBackground>
  );
}

function RestartSettingsCard() {
  const devices = useLive((s) => s.devices);
  const online = useLive((s) => s.link === "online");
  const focused = useIsFocused();
  const hosts = Object.values(devices).filter((d) => d.kind === "host");
  const first = hosts.find((d) => d.online) ?? hosts[0];
  const [selected, setSelected] = useState(() => first?.id);
  const target = selected ? hosts.find((d) => d.id === selected) : first;
  const id = focused && online && target?.online ? target.id : "";
  const client = useMemo(() => createRestoreSettings(id, restoreRequest(call)), [id]);
  const { settings, legacy, error } = useSyncExternalStore(client.subscribe, client.snapshot);
  useEffect(() => { void client.load(); }, [client]);
  // A picker belongs to the computer and connection that opened it.
  const [picker, setPicker] = useState<{ client: typeof client; kind: "host" | "mode" } | null>(null);
  const sheet = focused && picker?.client === client ? picker.kind : null;
  const setSheet = (kind: "host" | "mode" | null) => setPicker(kind ? { client, kind } : null);
  const mode = restoreCopy.modes.find((entry) => entry.value === settings?.autoResumeMode);
  return (
    <Card style={{ paddingVertical: space.xs }}>
      {hosts.length > 0 && (
        <>
          <Row icon="monitor" title="应用到电脑" sub={target?.name ?? "请选择电脑"}
            onPress={hosts.length > 1 || !target ? () => setSheet("host") : undefined} />
          <Divider />
        </>
      )}
      <Row icon="restart" title={restoreCopy.resume}
        sub={!id ? restoreCopy.offline : legacy ? restoreCopy.legacy : settings ?
          restoreCopy.about + (settings.autoResumeLocked ? restoreCopy.locked : "") : error || "读取中…"}
        right={settings ? <Toggle label={restoreCopy.resume} value={settings.autoResume} disabled={client.disabled("autoResume")}
          onChange={(autoResume) => void client.save({ autoResume })} /> : null} />
      {settings && !legacy && (
        <>
          <Divider />
          <Row icon="format-list-checks" title="恢复范围" dim={client.disabled("autoResumeMode")}
            sub={`${mode?.label}。${mode?.about}${settings.autoResumeModeLocked ? restoreCopy.locked : ""}`}
            onPress={client.disabled("autoResumeMode") ? undefined : () => setSheet("mode")} />
          <Divider />
          <Row icon="play-circle-outline" title={restoreCopy.continue}
            sub={restoreCopy.continueAbout + (settings.autoContinueLocked ? restoreCopy.locked : "")}
            right={<Toggle label={restoreCopy.continue} value={settings.autoContinueOnRestart}
              disabled={client.disabled("autoContinueOnRestart")}
              onChange={(autoContinueOnRestart) => void client.save({ autoContinueOnRestart })} />} />
        </>
      )}
      {error ? <Row icon="refresh" title="重新读取" sub={settings ? error : undefined} onPress={() => void client.load()} /> : null}
      <PocketSheet visible={sheet !== null} onDismiss={() => setSheet(null)} title={sheet === "host" ? "应用到电脑" : "恢复范围"}>
        {sheet === "host" ? hosts.map((host) => (
          <Row key={host.id} icon={host.id === target?.id ? "check-circle" : "monitor"} title={host.name}
            sub={host.online ? "在线" : "离线"} onPress={() => { setSheet(null); setSelected(host.id); }} />
        )) : sheet === "mode" && restoreCopy.modes.map((entry) => (
          <Row key={entry.value} icon={entry.value === settings?.autoResumeMode ? "check-circle" : "circle-outline"}
            title={entry.label} sub={entry.about} onPress={() => { setSheet(null); void client.selectMode(entry.value); }} />
        ))}
      </PocketSheet>
    </Card>
  );
}

function MobileUiV3Row() {
  const mobileUiV3 = useSettings((x) => x.mobileUiV3);
  const set = useSettings((x) => x.set);
  return (
    <Row
      icon="auto-fix"
      title="实验性新版界面（v3）"
      sub={mobileUiV3 ? "已启用聚焦布局、悬浮胶囊底栏与小羊脉搏，关闭即刻切回经典界面" : "体验新版简洁布局、悬浮胶囊底栏和助理状态提示，随时可切回"}
      right={<Toggle label="实验性新版界面（v3）" value={mobileUiV3} onChange={(v) => set({ mobileUiV3: v })} />}
    />
  );
}

function LiveAvatarDiyRow() {
  const enabled = useSettings((x) => x.liveAvatarDiyEnabled);
  const set = useSettings((x) => x.set);
  return (
    <Row
      icon="face-woman-shimmer-outline"
      title="动态形象工坊（实验性）"
      sub="开启后可在助理头像页创建并编辑纯白底 2.5D 实时动态形象，不影响已有头像。"
      right={
        <Toggle
          label="动态形象工坊（实验性）"
          value={enabled}
          onChange={(v) => {
            set({ liveAvatarDiyEnabled: v });
            void pushGlobalAppearanceSettings({ liveAvatarDiyEnabled: v });
          }}
        />
      }
    />
  );
}

function TeaHouseExperimentalRow() {
  const teaHouseEnabled = useAssistant((x) => x.teaHouseEnabled);
  const [saving, setSaving] = useState(false);
  const [teaError, setTeaError] = useState<string | null>(null);
  return (
    <Row
      icon="tea-outline"
      title="茶会（实验性）"
      sub={
        teaError
          ? `切换失败：${teaError}`
          : "多端同步的端到端加密好友私聊与茶桌群聊（默认关闭，开启后在助理顶部显示茶会栏目）"
      }
      right={
        <Toggle
          label="茶会（实验性）"
          value={teaHouseEnabled}
          disabled={saving}
          onChange={async (next) => {
            setTeaError(null);
            setSaving(true);
            try {
              await setTeaHouseEnabled(next);
            } catch (e) {
              setTeaError((e as Error).message);
            } finally {
              setSaving(false);
            }
          }}
        />
      }
    />
  );
}

function ActionChainExperimentalRow() {
  const enabled = useAssistant((s) => s.actionChainEnabled);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Row
      icon="lightning-bolt-outline"
      title="行动链快决策插件（实验性）"
      sub={
        err
          ? `未更新：${err}`
          : enabled
            ? "已开启：小羊可通过两参数行动链高速执行原生桌面任务，遇高风险或人工移动鼠标立即让权"
            : "默认关闭：零界面占用；开启后允许小羊按动态动作词表以低延迟闭环操控电脑桌面"
      }
      right={
        <Toggle
          label="行动链快决策插件（实验性）"
          value={enabled}
          onChange={async (v) => {
            setErr(null);
            try {
              await updateActionChainSettings({ actionChainEnabled: v });
            } catch (e) {
              setErr((e as Error).message);
            }
          }}
        />
      }
    />
  );
}

function ThemeChoice() {
  const { width } = useWindowDimensions();
  const themeMode = useSettings((x) => x.themeMode);
  const set = useSettings((x) => x.set);
  return (
    <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: width < 360 ? space.sm : space.md, paddingTop: space.md }}>
      {THEMES.map((t) => (
        <ThemeTile key={t.value} mode={t.value} label={t.label} selected={themeMode === t.value} onPress={() => set({ themeMode: t.value })} />
      ))}
    </View>
  );
}

function ColorThemePickerRow() {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  const activeThemeId = useExtensions((s) => s.activeThemeId);
  const installedThemes = useExtensions((s) => s.installedThemes);
  const setActiveTheme = useExtensions((s) => s.setActiveTheme);
  const mode = p.dark ? "dark" : "light";
  const all = getAvailableMobileThemes({ ...useExtensions.getState(), activeThemeId, installedThemes });
  const activePack = getActiveMobileThemePack({ ...useExtensions.getState(), activeThemeId, installedThemes });
  const activeSw = activePack?.preview[mode] ?? activePack?.preview[activePack.defaultMode];

  return (
    <>
      <Row
        icon="palette-outline"
        title="配色主题"
        sub={`${activePack?.nameZh ?? "极简纯白"} · ${all.length} 套`}
        right={
          activeSw ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              {[activeSw.page, activeSw.primary, activeSw.accent].map((c, idx) => (
                <View
                  key={`${c}-${idx}`}
                  style={{
                    width: 12,
                    height: 12,
                    borderRadius: 6,
                    backgroundColor: c,
                    borderWidth: 1,
                    borderColor: p.divider,
                    marginLeft: idx === 0 ? 0 : -3,
                  }}
                />
              ))}
            </View>
          ) : undefined
        }
        onPress={() => setOpen(true)}
      />
      <PocketSheet
        visible={open}
        onDismiss={() => setOpen(false)}
        title="配色主题"
        sub={`共 ${all.length} 套主题 · 向下滑动关闭`}
        maxHeight="78%"
        headerRight={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="更多主题"
            onPress={() => {
              setOpen(false);
              router.push("/assistant-config/plugins?tab=themes" as Href);
            }}
            style={({ pressed }) => ({
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.accentContainer,
            })}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText }}>更多主题</Text>
          </Pressable>
        }
      >
        <View style={{ gap: 6 }}>
          {all.map(({ pack, source }) => {
            const selected = pack.id === activeThemeId;
            const sw = pack.preview[mode] ?? pack.preview[pack.defaultMode];
            return (
              <Pressable
                key={pack.id}
                onPress={() => {
                  setActiveTheme(pack.id);
                  setOpen(false);
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingHorizontal: 12,
                  paddingVertical: 11,
                  borderRadius: radius.md,
                  backgroundColor: selected ? p.accentContainer : p.surface2,
                  borderWidth: 1,
                  borderColor: selected ? p.primary : p.divider,
                }}
              >
                {sw ? (
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    {[sw.page, sw.primary, sw.accent].map((c, idx) => (
                      <View
                        key={`${c}-${idx}`}
                        style={{
                          width: 13,
                          height: 13,
                          borderRadius: 7,
                          backgroundColor: c,
                          borderWidth: 1,
                          borderColor: p.divider,
                          marginLeft: idx === 0 ? 0 : -3,
                        }}
                      />
                    ))}
                  </View>
                ) : null}
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                    {pack.nameZh}
                  </Text>
                  <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                    {pack.name} · {source === "builtin" ? "内置" : source === "store" ? "商店" : "本地"} · v{pack.version}
                  </Text>
                </View>
                {selected ? <MaterialCommunityIcons name="check" size={18} color={p.primary} /> : null}
              </Pressable>
            );
          })}
        </View>
      </PocketSheet>
    </>
  );
}

function AgentIconThemePickerRow() {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  const activeId = normalizeAgentIconThemeId(useSettings((s) => s.agentIconTheme));
  const set = useSettings((s) => s.set);
  const activePack = BUILTIN_AGENT_ICON_THEMES.find((t) => t.id === activeId) ?? BUILTIN_AGENT_ICON_THEMES[0]!;

  return (
    <>
      <Row
        icon="robot-outline"
        title="智能体图标主题"
        sub={activePack.nameZh}
        right={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {DEFAULT_AGENT_ICON_PREVIEW_HARNESSES.slice(0, 4).map((h) => (
              <HarnessAvatar key={h} harness={h} isShell={h === "shell"} size={18} themeId={activeId} />
            ))}
          </View>
        }
        onPress={() => setOpen(true)}
      />
      <PocketSheet visible={open} onDismiss={() => setOpen(false)} title="智能体图标主题">
        <View style={{ gap: space.sm }}>
          {BUILTIN_AGENT_ICON_THEMES.map((pack) => {
            const selected = activeId === pack.id;
            const previewIds = pack.previewHarnesses.length
              ? pack.previewHarnesses.slice(0, 6)
              : DEFAULT_AGENT_ICON_PREVIEW_HARNESSES;
            return (
              <Pressable
                key={pack.id}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected }}
                onPress={() => {
                  set({ agentIconTheme: pack.id });
                  void pushGlobalAppearanceSettings({ agentIconTheme: pack.id });
                  setOpen(false);
                }}
                style={{
                  borderRadius: radius.md,
                  borderWidth: selected ? 1.5 : 1,
                  borderColor: selected ? p.primary : p.divider,
                  backgroundColor: selected ? p.accentContainer : p.surface2,
                  paddingHorizontal: space.md,
                  paddingVertical: space.sm,
                  gap: 6,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                      {pack.nameZh}
                    </Text>
                    <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                      {pack.name} · {pack.descriptionZh}
                    </Text>
                  </View>
                  {selected ? <MaterialCommunityIcons name="check" size={18} color={p.primary} /> : null}
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  {previewIds.map((h) => (
                    <HarnessAvatar key={h} harness={h} isShell={h === "shell"} size={22} themeId={pack.id} />
                  ))}
                </View>
              </Pressable>
            );
          })}
        </View>
      </PocketSheet>
    </>
  );
}

function StatusIndicatorSkinPickerRow() {
  const [open, setOpen] = useState(false);
  const activeSkin = normalizeStatusIndicatorSkin(useSettings((s) => s.statusIndicatorSkin));

  return (
    <>
      <Row
        icon="shape-outline"
        title="状态样式"
        right={<StatusIndicatorSkinPreviewStrip skin={activeSkin} compact size={15} />}
        onPress={() => setOpen(true)}
      />
      <StatusIndicatorSkinPickerSheet
        visible={open}
        onDismiss={() => setOpen(false)}
        onSelectSkin={(next) => {
          void pushGlobalAppearanceSettings({ statusIndicatorSkin: next });
        }}
      />
    </>
  );
}

function DisplaySettingsEntryRow() {
  const textScale = useSettings((x) => x.textScale);
  const chatDisplayMode = useSettings((x) => x.chatDisplayMode);
  const portalDisplayMode = useSettings((x) => x.portalDisplayMode);
  const showShells = useSettings((x) => x.showShells);
  const summary = [
    `${SCALE_LABEL[textScale] ?? "标准"}字号`,
    CHAT_MODE_LABEL[chatDisplayMode],
    `小窗${PORTAL_MODE_LABEL[portalDisplayMode]}`,
    showShells ? "含普通终端" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Row
      icon="tune-variant"
      title="显示与排版"
      sub={summary}
      onPress={() => router.push("/display-settings" as Href)}
    />
  );
}

function AlertsCard({ demo }: { demo: boolean }) {
  const alertsOn = useSettings((x) => x.alertsOn);
  const alertBlocked = useSettings((x) => x.alertBlocked);
  const alertDone = useSettings((x) => x.alertDone);
  const set = useSettings((x) => x.set);
  const alerts = useAlerts();
  const alertsLine = !alertsSupported
    ? "需要装新版 App"
    : demo
      ? "演示模式没有提醒"
      : !alertsOn
        ? "关着：只有打开 App 时才知道"
        : alerts.connected
          ? alertsInBackground
            ? "已连接 · 后台服务运行时可提醒"
            : "已连接 · 仅 App 打开时提醒"
          : "正在连接服务器…";
  // iOS keeps no background connection: alerts only while the app is open.
  const alertsTitle = alertsInBackground ? "后台提醒" : "提醒";
  return (
    <Card style={{ paddingVertical: space.xs }}>
      <Row
        icon="bell-outline"
        title={alertsTitle}
        sub={alertsLine}
        right={
          <Toggle
            label={alertsTitle}
            value={alertsOn}
            disabled={!alertsSupported}
            onChange={async (v) => {
              set({ alertsOn: v });
              if (v) await askNotificationPermission();
            }}
          />
        }
      />
      <Divider />
      <Row
        icon="hand-back-left-outline"
        title="agent 在等你时"
        sub="要你确认、要你回答的时候"
        dim={!alertsOn}
        right={<Toggle label="agent 在等你时提醒" value={alertBlocked} disabled={!alertsOn} onChange={(v) => set({ alertBlocked: v })} />}
      />
      <Divider />
      <Row
        icon="check-circle-outline"
        title="agent 跑完时"
        sub="小羊先去看一眼，再告诉你结果"
        dim={!alertsOn}
        right={<Toggle label="agent 跑完时提醒" value={alertDone} disabled={!alertsOn} onChange={(v) => set({ alertDone: v })} />}
      />
      {alertsSupported && alertsOn && !alerts.notificationsAllowed ? (
        <>
          <Divider />
          <Row icon="bell-off-outline" tone="error" title="通知被关掉了" sub="去系统设置里允许 Herdr Pocket 发通知" onPress={() => PocketNative?.openNotificationSettings()} />
        </>
      ) : null}
      {alertsSupported && alertsOn && !alerts.batteryUnrestricted ? (
        <>
          <Divider />
          <Row icon="battery-heart-outline" title="允许在后台运行" sub="不然系统省电时会把提醒断掉。点这里，选“允许”或“无限制”" onPress={() => PocketNative?.requestBatteryExemption()} />
        </>
      ) : null}
      {alertsSupported && alertsOn ? (
        <>
          <Divider />
          <Row icon="bell-ring-outline" title="发一条测试提醒" sub="看看通知能不能送到这台手机" onPress={() => PocketNative?.testNotice("小羊：测试提醒", "本机通知已显示，远程提醒需保持连接。")} />
        </>
      ) : null}
    </Card>
  );
}

/**
 * The assistant's models, voice and prompts, shared by every phone: one row
 * each, saying what is in use now. Kept fresh while the tab is in view.
 */
function AssistantConfigCard() {
  useConfigWatch("config");
  useConfigWatch("prompts");
  useConfigWatch("memories");
  const config = useAssistantConfig((x) => x.config);
  const configError = useAssistantConfig((x) => x.configError);
  const prompts = useAssistantConfig((x) => x.prompts);
  const promptsError = useAssistantConfig((x) => x.promptsError);
  const memoryStats = useAssistantConfig((x) => x.memoryStats);
  const memoriesError = useAssistantConfig((x) => x.memoriesError);
  const installedThemes = useExtensions((x) => x.installedThemes);
  const installedPluginsCount = useExtensions((x) => x.installedPlugins.length);
  const installedThemesCount = getAvailableMobileThemes({ ...useExtensions.getState(), installedThemes }).length;
  const marketLine = `${installedThemesCount} 主题 · ${installedPluginsCount} 插件`;
  const models = Array.isArray(config?.models) ? config.models : [];
  const warnings = Array.isArray(config?.warnings) ? config.warnings : [];
  const main = models[0];
  const spare = Math.max(0, models.length - 1);
  const modelsLine = config
    ? main
      ? `${main.model}${spare ? ` · 另有 ${spare} 个备用` : " · 没有备用"}${warnings.length ? ` · ${warnings.length} 处要看一下` : ""}`
      : "还没有模型，小羊没法回话"
    : (configError ?? "正在读取…");
  const v = config?.voice;
  const voiceLine = v ? (v.provider ? `${VOICE_LABEL[v.provider] ?? v.provider}${v.voice ? ` · ${v.voice}` : ""}${v.key?.set ? "" : " · 还没有密钥"}` : "关着：不能打电话") : (configError ?? "正在读取…");
  const promptsList = Array.isArray(prompts) ? prompts : null;
  const edited = promptsList?.filter((x) => x.edited).length ?? 0;
  const promptsLine = promptsList ? (edited ? `改过 ${edited} 段，共 ${promptsList.length} 段` : `共 ${promptsList.length} 段，都是默认的`) : (promptsError ?? "正在读取…");
  const memoriesLine = formatMemorySettingsLine(memoryStats, memoriesError);
  return (
    <Card style={{ paddingVertical: space.xs }}>
      <Row icon="brain" title="模型" sub={modelsLine} dim={!config} onPress={() => router.push("/assistant-config/models")} />
      <Divider />
      <Row icon="account-voice" title="语音" sub={voiceLine} dim={!config} onPress={() => router.push("/assistant-config/voice")} />
      <Divider />
      <Row icon="text-box-edit-outline" title="提示词" sub={promptsLine} dim={!prompts} onPress={() => router.push("/assistant-config/prompts")} />
      <Divider />
      <Row icon="graph-outline" title="记忆网" sub={memoriesLine} dim={!memoryStats} onPress={() => router.push("/assistant-config/memories" as Href)} />
      <Divider />
      <Row
        icon="puzzle-outline"
        title="扩展市场"
        sub={marketLine}
        onPress={() => router.push("/assistant-config/plugins" as Href)}
      />
    </Card>
  );
}

/** Check for a new version, download it with progress, then install. */
function UpdateRow({ demo }: { demo: boolean }) {
  const p = usePalette();
  const { phase, progress, note, conflict } = useUpdate();
  const updateChannel = useSettings((x) => x.updateChannel);
  const release = useNewRelease();
  const version = currentVersion();
  const runningBeta = isPrereleaseVersion(version);
  const optedBeta = updateChannel === "beta";
  const releaseIsBeta = Boolean(release && (release.prerelease || isPrereleaseVersion(release.version)));
  const mb = release?.size ? ` · ${(release.size / 1048576).toFixed(0)} MB` : "";
  const sub =
    demo && phase === "idle"
      ? "演示模式不检查更新"
      : phase === "checking"
        ? optedBeta || runningBeta
          ? "正在检查测试版与正式版更新…"
          : "正在看有没有新正式版…"
        : phase === "downloading"
          ? `正在下载 v${release?.version ?? ""}，${Math.round(progress * 100)}%`
          : phase === "permission"
            ? "先在系统设置里允许 Herdr Pocket 安装应用，回来就会接着装"
            : phase === "conflict"
              ? (note ?? "安装包存在版本或签名冲突，请卸载旧版后从发布页安装")
              : phase === "ready"
                ? (note ?? "下载好了，点这里安装")
                : release
                  ? (note ?? `${releaseIsBeta ? "有新测试版（Beta）" : "有新版本"} v${release.version}${mb}，点这里更新`)
                  : (note ??
                      (phase === "latest"
                        ? `已经是最新${runningBeta ? "测试" : "正式"}版 v${version}`
                        : `当前 v${version}${runningBeta ? "（Beta 测试版）" : ""}，点一下检查更新`));
  const onPress =
    phase === "checking" || phase === "downloading"
      ? undefined
      : phase === "conflict"
        ? openReleaseDownloadPage
        : phase === "ready" || phase === "permission"
          ? installUpdate
          : release
            ? () => void downloadUpdate()
            : () => void checkForUpdate(true);
  const badge =
    phase === "conflict"
      ? conflict === "signature_mismatch" || conflict === "downgrade"
        ? "去发布页"
        : "手动下载"
      : release && phase === "available"
        ? (releaseIsBeta ? "更新 Beta" : "更新")
        : phase === "ready"
          ? "安装"
          : null;
  const right =
    phase === "checking" || phase === "downloading" ? (
      <PocketSpinner size={18} />
    ) : badge ? (
      <View style={{ backgroundColor: phase === "conflict" ? p.error : p.primary, borderRadius: radius.pill, paddingHorizontal: 12, paddingVertical: 5 }}>
        <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>{badge}</Text>
      </View>
    ) : runningBeta ? (
      <View style={{ backgroundColor: p.lavenderContainer, borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 4 }}>
        <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>Beta 测试版</Text>
      </View>
    ) : (
      <View style={{ backgroundColor: p.surface2, borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 4 }}>
        <Text style={{ color: p.faint, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>正式版</Text>
      </View>
    );
  return (
    <Row
      icon={phase === "conflict" ? "alert-circle-outline" : release ? "cellphone-arrow-down" : "update"}
      tone={phase === "conflict" ? "error" : undefined}
      title={phase === "conflict" ? "安装前检测到冲突" : release ? (releaseIsBeta ? "有新测试版" : "有新版本") : "检查更新"}
      sub={sub}
      right={right}
      onPress={onPress}
    >
      {phase === "downloading" ? (
        <PocketProgress progress={progress} style={{ marginTop: space.sm }} />
      ) : release?.notes && phase === "available" ? (
        <Text numberOfLines={4} style={{ color: p.faint, fontSize: 12.5, lineHeight: 18, paddingTop: space.xs }}>
          {release.notes}
        </Text>
      ) : null}
    </Row>
  );
}

/** Mobile automatic update reminder toggle — default OFF so updates never interrupt users unexpectedly. */
function AutoUpdatePromptRow({ demo }: { demo: boolean }) {
  const updateAutoPrompt = useSettings((x) => x.updateAutoPrompt);
  const set = useSettings((x) => x.set);
  return (
    <Row
      icon="bell-check-outline"
      title="自动弹出更新提醒"
      sub={
        updateAutoPrompt
          ? "已开启：发现新正式版时自动弹窗提示（仍可随时手动检查）"
          : "默认关闭：不会主动弹窗打扰，需要升级时在上方点「检查更新」即可"
      }
      right={
        <Toggle
          label="自动弹出更新提醒"
          value={updateAutoPrompt}
          disabled={demo}
          onChange={(v) => {
            set({ updateAutoPrompt: v });
            if (v) void checkForUpdate(false);
          }}
        />
      }
    />
  );
}

/** Opt-in Beta (pre-release) update channel toggle + manual beta check for stable users. */
function BetaChannelRow({ demo }: { demo: boolean }) {
  const updateChannel = useSettings((x) => x.updateChannel);
  const set = useSettings((x) => x.set);
  const { phase } = useUpdate();
  const optedBeta = updateChannel === "beta";
  const runningBeta = isPrereleaseVersion(currentVersion());
  const busy = phase === "checking" || phase === "downloading";

  return (
    <>
      <Row
        icon="flask-outline"
        title="接收测试版（Beta）"
        sub={
          optedBeta
            ? "已开启：可获取最新测试版（Beta）与正式版更新"
            : "默认关闭：仅正式版会自动弹窗提示；测试版不会打扰，开启或下方手动检查即可更新"
        }
        right={
          <Toggle
            label="接收测试版（Beta）"
            value={optedBeta}
            disabled={demo || busy}
            onChange={(v) => {
              const nextChannel = v ? "beta" : "stable";
              const curRel = useSettings.getState().updateRelease;
              const clearStaleBeta = !v && !runningBeta && Boolean(curRel && isPrereleaseVersion(curRel.version));
              set({
                updateChannel: nextChannel,
                updateCheckedAt: 0,
                ...(clearStaleBeta ? { updateRelease: null } : {}),
              });
              if (v) {
                void checkForUpdate(true, undefined, "beta");
              } else if (clearStaleBeta) {
                useUpdate.setState({ phase: "idle", note: null });
              }
            }}
          />
        }
      />
      {!optedBeta && !runningBeta ? (
        <>
          <Divider />
          <Row
            icon="test-tube"
            title="手动检查测试版更新"
            sub={demo ? "演示模式不可用" : "不修改默认正式版通道，仅手动检查当前最新 Beta 安装包"}
            dim={demo || busy}
            onPress={demo || busy ? undefined : () => void checkForUpdate(true, undefined, "beta")}
          />
        </>
      ) : null}
    </>
  );
}

function VoiceLocalCard({ demo }: { demo: boolean }) {
  const voiceDenoise = useSettings((x) => x.voiceDenoise);
  const voiceFilter = useSettings((x) => x.voiceFilter);
  const voiceFirstSpeaker = useSettings((x) => x.voiceFirstSpeaker);
  const voiceprint = useSettings((x) => x.voiceprint);
  const vpDownloading = useMobileVoiceModelDownload((s) => s.downloading);
  const vpDownloadProgress = useMobileVoiceModelDownload((s) => s.progress);
  const set = useSettings((x) => x.set);
  const ok = voiceprintSupported || demo;
  const legacy = isVoiceprintLegacy(voiceprint) || (!demo && !voiceprint && Boolean(PocketNative?.voiceState?.()?.legacyEnrolled));
  const vpSub = !ok
    ? "需要装新版 App"
    : vpDownloading
      ? `正在后台下载声纹模型 · ${Math.round(vpDownloadProgress * 100)}%`
      : legacy
        ? "声纹引擎已升级，请重录一次"
        : voiceprint
          ? voiceFilter
            ? `已开启 · 实时提取你的声纹人声（约 ${Math.round(voiceprint.seconds)} 秒）`
            : `已录入（约 ${Math.round(voiceprint.seconds)} 秒）· 暂时关闭`
          : voiceFirstSpeaker
            ? "已开启首个说话人锁定 · 自动屏蔽旁人插话"
            : "未录入 · 任何人说话或外放都会传给小羊";
  return (
    <Card style={{ paddingVertical: space.xs }}>
      <Row
        icon="waveform"
        title="通话降噪"
        sub={!ok ? "需要装新版 App" : voiceDenoise ? "已开启 · 实时滤除环境杂音并增强人声清晰度" : "已关闭 · 原样传给语音模型"}
        dim={!ok}
        right={
          <Toggle
            label="通话降噪"
            value={voiceDenoise}
            disabled={!ok}
            onChange={(v) => {
              set({ voiceDenoise: v });
              syncNativeVoice();
            }}
          />
        }
      />
      <Divider />
      <Row icon="shield-account-outline" title="只认我的声音" sub={vpSub} dim={!ok} onPress={ok ? () => router.push("/voiceprint") : undefined} />
    </Card>
  );
}

/** A tiny phone showing what the active color theme looks like in light and dark mode. */
function ThemeTile({ mode, label, selected, onPress }: { mode: ThemeMode; label: string; selected: boolean; onPress: () => void }) {
  const p = usePalette();
  const activeThemeId = useExtensions((s) => s.activeThemeId);
  const installedThemes = useExtensions((s) => s.installedThemes);
  const activePack = getActiveMobileThemePack({ ...useExtensions.getState(), activeThemeId, installedThemes });
  const lp = makePalette(false, activePack);
  const dp = makePalette(true, activePack);
  const light = { bg: lp.page, bar: lp.primary, line: lp.divider, icon: lp.accentText };
  const dark = { bg: dp.page, bar: dp.primary, line: dp.divider, icon: dp.accentText };
  const half = (c: typeof light, icon: IconName | null) => (
    <View style={{ flex: 1, backgroundColor: c.bg, padding: 5, gap: 4, alignItems: "center" }}>
      <View style={{ alignSelf: "stretch", height: 4, borderRadius: 2, backgroundColor: c.bar }} />
      <View style={{ alignSelf: "stretch", height: 3, borderRadius: 2, backgroundColor: c.line }} />
      <View style={{ flex: 1, justifyContent: "center" }}>{icon ? <MaterialCommunityIcons name={icon} size={15} color={c.icon} /> : null}</View>
    </View>
  );
  return (
    <Pressable accessibilityRole="radio" accessibilityState={{ checked: selected }} accessibilityLabel={`主题：${label}`} onPress={onPress} style={{ alignItems: "center", gap: 6 }}>
      <View
        style={{
          padding: 3,
          borderRadius: 14,
          borderWidth: 1.5,
          borderColor: selected ? p.primary : p.divider,
          backgroundColor: selected ? p.accentContainer : p.surface2,
        }}
      >
        <View style={{ width: 52, height: 70, borderRadius: 10, overflow: "hidden", flexDirection: "row", borderWidth: 1, borderColor: p.lineSoft }}>
          {mode === "system" ? (
            <>
              {half(light, "white-balance-sunny")}
              {half(dark, "moon-waning-crescent")}
            </>
          ) : mode === "light" ? (
            half(light, "white-balance-sunny")
          ) : (
            half(dark, "moon-waning-crescent")
          )}
        </View>
        {selected ? (
          <View
            style={{
              position: "absolute",
              right: -4,
              bottom: -4,
              width: 16,
              height: 16,
              borderRadius: 8,
              backgroundColor: p.primary,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1.5,
              borderColor: p.surface,
            }}
          >
            <MaterialCommunityIcons name="check" size={10} color={p.onPrimary} />
          </View>
        ) : null}
      </View>
      <Text style={{ fontSize: 12, fontFamily: selected ? fonts.bodyBold : fonts.body, color: selected ? p.ink : p.muted }}>{label}</Text>
    </Pressable>
  );
}
