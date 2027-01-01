import { useEffect, useState, type ReactNode } from "react";
import {
  Activity, ArrowUpRight, Bell, ChevronLeft, ChevronRight, FlaskConical, Globe, Info, Laptop, LifeBuoy,
  MessageSquareText, Mic, Palette, QrCode, Terminal, Users,
} from "lucide-react";
import { PROTOCOL_VERSION, RELEASE_REPO } from "@herdr-pocket/protocol";
import { phoneGroups, SETTING_LABELS, type PhoneSetting, type SettingSummary } from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton, PocketModal, PocketSwitch, useToast } from "../components/PocketUI";
import { PhoneAssistantSettingsWeb, PhoneColorPresets } from "../components/mobile/PhoneAssistantSettingsWeb";
import { StatusIndicatorSkinPicker } from "../components/StatusIndicator";
import { ActiveAgentIconThemeRow } from "../components/ThemeStorePanel";
import { VoiceInputSetup } from "../components/VoiceInput";
import { assistantStore } from "../lib/assistant";
import { appVersion, isH5Web, isHarmony, openExternalUrl } from "../lib/bridge";
import { isMockServer } from "../lib/mock";
import { signOut } from "../lib/relay";
import { liveStore, settingsStore, updateSettings } from "../lib/store";
import { recordLocalAgentViewMode } from "../lib/uiStateSync";
import { PhoneAssistantDetailWeb } from "../components/mobile/PhoneAssistantDetailWeb";
import { ExperimentalPane } from "../views/settings/ExperimentalPane";
import { LogsPane } from "../views/settings/LogsPane";
import { UpdatesPane } from "../views/settings/Panes";
import { PluginsPane } from "../views/settings/PluginsPane";
import { QuotasPane } from "../views/settings/QuotasPane";
import type { AssistantConfigDeepLink } from "../lib/phoneNavigation";
import { H5InstallAppCard } from "../components/H5InstallAppCard";
import { openInteractiveTutorialReplay } from "../components/TutorialSandboxStage";
import type { MobileAssistantSettingsDeepLink, MobileTabId } from "./mobileNavigationTypes";
import { resolveSettingsDisclosure } from "./settingsDisclosure";

const ICONS = {
  hosts: Laptop, pair: QrCode, diagnostics: Activity, appearance: Palette, alerts: Bell, voice: Mic,
  terminal: Terminal, chat: MessageSquareText, browser: Globe, assistant: Users, labs: FlaskConical,
  support: LifeBuoy, about: Info,
};
const THEMES = { system: "跟随系统", light: "浅色", dark: "深色" };
const LINK = { idle: "未连接", connecting: "连接中", online: "已连接", offline: "重连中", unauthorized: "授权失效" };
const CHAT = { compact: "精简", standard: "标准", expanded: "全展示" };
const PORTAL_MODES = { collapsed: "默认收起", fan: "叠牌露头", tile: "平铺", cascade: "叠列" };
const SCALES = { small: 0.85, normal: 1, large: 1.15, larger: 1.3 };
const DETAILS = {
  themes: "更多主题", "icon-themes": "更多图标",
  assistant: "助理设置", models: "管理模型", memories: "全部记忆与关联", voice: "语音服务", plugins: "扩展能力", quotas: "额度", labs: SETTING_LABELS.labs, logs: "诊断日志", updates: "版本更新",
};
type Detail = keyof typeof DETAILS;
type Panel = Exclude<PhoneSetting, "pair" | "support"> | "disconnect";

function toAssistantSettingsDetail(tab: AssistantConfigDeepLink): Detail {
  return tab in DETAILS ? (tab as Detail) : "assistant";
}

function Heading({ title, back }: { title: string; back: () => void }) {
  return (
    <header className="phone-heading">
      <PocketIconButton aria-label="返回" data-testid="phone-settings-back" onClick={back}><ChevronLeft size={24} /></PocketIconButton>
      <h1>{title}</h1>
      <span aria-hidden />
    </header>
  );
}

function Choice<T extends string>({ label, values, selected, onChange }: {
  label: string; values: Record<T, string>; selected: T | undefined; onChange: (value: T) => void;
}) {
  return (
    <div role="group" className="phone-choice" aria-label={label}>
      {(Object.keys(values) as T[]).map(id => (
        <button key={id} type="button" aria-pressed={selected === id} onClick={() => onChange(id)}>{values[id]}</button>
      ))}
    </div>
  );
}

function Toggle({ label, value, set }: { label: string; value: boolean; set: (enabled: boolean) => void }) {
  return (
    <div className="phone-toggle">
      <span>{label}</span>
      <PocketSwitch label={label} checked={value} onCheckedChange={set} />
    </div>
  );
}

function MoreAction({ title, children, open }: { title: string; children?: ReactNode; open: () => void }) {
  return (
    <button className="phone-setting-row" type="button" onClick={open}>
      <span>{title}</span>{children}<ChevronRight size={18} />
    </button>
  );
}

/** Entry screen stays mounted below drill-downs so Back restores both the tap context and the scroll offset. */
export function PhoneSettingsWeb({ onBack, onPairPhone, onConnectRelay, onDevices, assistantDeepLink, onBackToTab }: {
  onBack: () => void; onPairPhone: () => void; onConnectRelay: () => void; onDevices: () => void;
  assistantDeepLink?: MobileAssistantSettingsDeepLink | null;
  onBackToTab?: (tab: MobileTabId) => void;
}) {
  const s = settingsStore.use(value => value);
  const assistantName = assistantStore.use(state => state.settings.customName?.trim() || "小羊");
  const devices = liveStore.use(state => state.devices);
  const link = liveStore.use(state => state.link);
  const latency = liveStore.use(state => state.rttMs);
  const toast = useToast();
  const [panel, setPanel] = useState<Panel | null>(() => (assistantDeepLink ? "assistant" : null));
  const [detail, setDetail] = useState<Detail | null>(() => (assistantDeepLink ? toAssistantSettingsDetail(assistantDeepLink.tab) : null));
  useEffect(() => {
    if (!assistantDeepLink) return;
    setPanel("assistant");
    setDetail(toAssistantSettingsDetail(assistantDeepLink.tab));
  }, [assistantDeepLink?.seq, assistantDeepLink?.tab]);
  const hosts = Object.values(devices).filter(device => device.kind === "host");
  const online = hosts.filter(device => device.online);
  const directCount = liveStore.use(state => Object.keys(state.direct).length);
  const mode = s.defaultAgentMode ?? "chat";
  const demo = isMockServer(s.server);
  const disclosure = resolveSettingsDisclosure({
    alertsSupported: true,
    alertsEnabled: s.notifications,
    voiceSupported: true,
    voiceMasterEnabled: s.denoise,
    updatesSupported: !isH5Web(),
    isDemoMode: demo,
    isH5Web: isH5Web(),
    onlineHostCount: online.length,
    totalHostCount: hosts.length,
    directLinkCount: directCount,
  });
  const scale = (Object.keys(SCALES) as Array<keyof typeof SCALES>).find(key => SCALES[key] === s.textScale);
  const values: SettingSummary = {
    hosts: disclosure.hostsValueLabel,
    pair: "二维码",
    diagnostics: demo ? "演示模式" : LINK[link],
    appearance: THEMES[s.theme],
    alerts: disclosure.alertsValueLabel,
    voice: disclosure.voiceValueLabel,
    terminal: s.showShells ? "含独立终端" : "仅会话",
    chat: `${Math.round(s.textScale * 100)}% · ${CHAT[s.chatDisplayMode]}`,
    browser: isH5Web() || isHarmony() ? (s.h5LayoutMode === "mobile" ? "手机布局" : "自动布局") : undefined,
    assistant: assistantName,
    labs: "动态形象与伙伴",
    support: "问题反馈",
    about: `v${appVersion()}`,
  };

  function open(id: PhoneSetting) {
    if (id === "pair") onPairPhone();
    else if (id === "labs") setDetail("labs");
    else if (id === "assistant") { setPanel(id); setDetail(id); }
    else if (id === "support") {
      void openExternalUrl(`https://github.com/${RELEASE_REPO}/issues`).catch(() => toast("无法打开问题反馈页", true));
    } else setPanel(id);
  }

  const popDetail = () => {
    if (assistantDeepLink && detail === toAssistantSettingsDetail(assistantDeepLink.tab) && assistantDeepLink.returnTo && onBackToTab) {
      onBackToTab(assistantDeepLink.returnTo);
      return;
    }
    if (detail && panel === "assistant") {
      if (detail !== "assistant") return setDetail("assistant");
      setPanel(null);
    }
    if (detail) setDetail(null);
    else onBack();
  };

  return (
    <div className="phone-settings" data-testid="experimental-settings-web">
      <Heading title={detail ? DETAILS[detail] : "设置"} back={popDetail} />
      <div className="mp-scroll phone-settings-scroll" hidden={!!detail}>
        <div className="phone-settings-inner">
          <section className="phone-hero phone-inset" data-testid="phone-settings-default">
            <div>
              {mode === "chat" ? <MessageSquareText size={21} /> : <Terminal size={21} />}
              <strong>默认会话视图</strong><small>{mode === "chat" ? "对话" : "终端"}</small>
            </div>
            <Choice
              label="默认会话视图" values={{ chat: "对话 UI", term: "终端 TUI" }} selected={mode}
              onChange={next => {
                if (next === mode) return;
                updateSettings({ defaultAgentMode: next });
                recordLocalAgentViewMode("__default__", next, { updateDefault: true });
              }}
            />
          </section>
          {phoneGroups(values).map(({ title, rows }, index) => (
            <section key={title} className="phone-group" data-testid={`phone-group-${index}`}>
              <h2>{title}</h2>
              <div className="phone-inset">
                {rows.map(id => {
                  const Icon = ICONS[id];
                  return (
                    <button type="button" key={id} data-testid={`phone-setting-${id}`} className="phone-setting-row" onClick={() => open(id)}>
                      <Icon size={21} aria-hidden />
                      <span>{SETTING_LABELS[id]}</span>
                      <small className="truncate">{values[id]}</small>
                      {id === "support" ? <ArrowUpRight size={18} /> : <ChevronRight size={18} />}
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
      {panel === "assistant" ? (
        <div className="mp-scroll hp-settings-scroll" hidden={detail !== "assistant"}>
          <PhoneAssistantSettingsWeb key={s.deviceId} more={setDetail} />
        </div>
      ) : null}
      {detail && detail !== "assistant" ? (
        <div className="mp-scroll phone-detail" data-panel={panel} key={detail}>
          {detail === "models" || detail === "voice" || detail === "memories" ? <PhoneAssistantDetailWeb key={s.deviceId} detail={detail} /> : null}
          {detail === "themes" || detail === "icon-themes" ? <PluginsPane embedded initialTab={detail} /> : null}
          {detail === "plugins" ? <PluginsPane embedded initialTab="all" /> : null}
          {detail === "quotas" ? <QuotasPane /> : null}
          {detail === "labs" ? <ExperimentalPane mobileLayout /> : null}
          {detail === "logs" ? <LogsPane /> : null}
          {detail === "updates" ? <UpdatesPane /> : null}
        </div>
      ) : null}
      {panel && !detail ? (
        <PocketModal
          open title={panel === "disconnect" ? "退出当前连接？" : SETTING_LABELS[panel]}
          className="phone-sheet" onOpenChange={visible => { if (!visible) setPanel(null); }}
        >
          <div className="phone-sheet-body" data-testid={`phone-panel-${panel}`}>
            {panel === "hosts" ? (
              <>
                {hosts.length ? hosts.map(host => (
                  <div className="between" key={host.id}><strong className="truncate">{host.name}</strong><small>{host.online ? "在线" : "离线"}</small></div>
                )) : <span>还没有配对电脑</span>}
                <PocketButton onClick={onDevices}>查看设备</PocketButton>
                <PocketButton variant="ghost" onClick={() => { setPanel(null); onConnectRelay(); }}>切换服务器</PocketButton>
                <PocketButton variant="danger" onClick={() => setPanel("disconnect")}>退出当前连接</PocketButton>
              </>
            ) : null}
            {panel === "disconnect" ? (
              <>
                <p>退出后需要重新配对才能继续使用。</p>
                <PocketButton variant="ghost" onClick={() => setPanel("hosts")}>取消</PocketButton>
                <PocketButton variant="danger" onClick={() => { setPanel(null); void signOut(); }}>确认退出</PocketButton>
              </>
            ) : null}
            {panel === "diagnostics" ? (
              <>
                <div className="between"><strong>{values.diagnostics}</strong><span>{latency == null ? "等待测速" : `${latency} ms`}</span></div>
                <MoreAction title={DETAILS.logs} open={() => setDetail("logs")} />
              </>
            ) : null}
            {panel === "appearance" ? (
              <>
                <Choice label="明暗模式" selected={s.theme} values={THEMES} onChange={theme => updateSettings({ theme })} />
                <PhoneColorPresets more={() => setDetail("themes")} />
                <ActiveAgentIconThemeRow compact onOpenMarketplace={() => setDetail("icon-themes")} />
                <StatusIndicatorSkinPicker />
                <strong>跨端小窗默认显示</strong>
                <Choice label="跨端小窗默认显示" values={PORTAL_MODES} selected={s.portalDisplayMode}
                  onChange={portalDisplayMode => updateSettings({ portalDisplayMode })} />
              </>
            ) : null}
            {panel === "alerts" ? (
              <>
                <Toggle label="开启通知提醒" value={s.notifications} set={notifications => updateSettings({ notifications })} />
                {disclosure.showAlertSoundControl ? <Toggle label="提示音反馈" value={s.alertSound} set={alertSound => updateSettings({ alertSound })} /> : null}
              </>
            ) : null}
            {panel === "voice" ? (
              <>
                <Toggle label="通话降噪" value={s.denoise} set={denoise => updateSettings({ denoise })} />
                {disclosure.showVoiceSubControls ? <VoiceInputSetup audioOnly compact /> : null}
              </>
            ) : null}
            {panel === "terminal" ? <Toggle label="显示独立终端" value={s.showShells} set={showShells => updateSettings({ showShells })} /> : null}
            {panel === "chat" ? (
              <>
                <strong>文字大小 · {Math.round(s.textScale * 100)}%</strong>
                <Choice label="文字大小" values={{ small: "小", normal: "标准", large: "大", larger: "特大" }}
                  selected={scale} onChange={key => updateSettings({ textScale: SCALES[key] })} />
                <strong>对话内容</strong>
                <Choice label="对话内容" values={CHAT} selected={s.chatDisplayMode} onChange={chatDisplayMode => updateSettings({ chatDisplayMode })} />
              </>
            ) : null}
            {panel === "browser" ? (
              <>
                <Toggle label="始终使用手机布局" value={s.h5LayoutMode === "mobile"}
                  set={enabled => updateSettings({ h5LayoutMode: enabled ? "mobile" : "auto" })} />
                <p>关闭后按设备和窗口宽度自动选择布局。</p>
              </>
            ) : null}
            {panel === "about" ? (
              <>
                <div className="between"><strong>Atmamis</strong><span>{values.about}</span></div>
                <span>协议 v{PROTOCOL_VERSION}</span>
                <MoreAction title={isH5Web() ? "版本与电脑端组件" : DETAILS.updates} open={() => setDetail("updates")} />
                <PocketButton variant="ghost" data-tour="mp-settings-tutorial"
                  onClick={() => { setPanel(null); openInteractiveTutorialReplay(); }}>
                  重温新手引导
                </PocketButton>
                {isH5Web() ? <H5InstallAppCard compact /> : null}
              </>
            ) : null}
          </div>
        </PocketModal>
      ) : null}
    </div>
  );
}
