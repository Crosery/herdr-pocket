import { useState, type ReactNode } from "react";
import {
  Activity, ArrowUpRight, Bell, ChevronLeft, ChevronRight, FlaskConical, Globe, Info, Laptop, LifeBuoy,
  MessageSquareText, Mic, Palette, QrCode, Terminal, Users,
} from "lucide-react";
import { PROTOCOL_VERSION, RELEASE_REPO } from "@herdr-pocket/protocol";
import { phoneGroups, SETTING_LABELS, type PhoneSetting, type SettingSummary } from "../../../mobile/src/lib/phoneSettings";
import { PocketButton, PocketIconButton, PocketModal, PocketSwitch, useToast } from "../components/PocketUI";
import { ActiveAgentIconThemeRow, ActiveThemeRow } from "../components/ThemeStorePanel";
import { VoiceInputSetup } from "../components/VoiceInput";
import { assistantStore } from "../lib/assistant";
import { appVersion, isH5Web, isHarmony, openExternalUrl } from "../lib/bridge";
import { isMockServer } from "../lib/mock";
import { signOut } from "../lib/relay";
import { liveStore, settingsStore, updateSettings } from "../lib/store";
import { recordLocalAgentViewMode } from "../lib/uiStateSync";
import { AssistantSettings, type AssistantTab } from "../views/settings/AssistantSettings";
import { ExperimentalPane } from "../views/settings/ExperimentalPane";
import { LogsPane } from "../views/settings/LogsPane";
import { UpdatesPane } from "../views/settings/Panes";
import { PluginsPane } from "../views/settings/PluginsPane";
import { QuotasPane } from "../views/settings/QuotasPane";

const ICONS = {
  hosts: Laptop, pair: QrCode, diagnostics: Activity, appearance: Palette, alerts: Bell, voice: Mic,
  terminal: Terminal, chat: MessageSquareText, browser: Globe, assistant: Users, labs: FlaskConical,
  support: LifeBuoy, about: Info,
};
const THEMES = { system: "跟随系统", light: "浅色", dark: "深色" };
const LINK = { idle: "未连接", connecting: "连接中", online: "已连接", offline: "重连中", unauthorized: "授权失效" };
const CHAT = { compact: "精简", standard: "标准", expanded: "全展示" };
const SCALES = { small: 0.85, normal: 1, large: 1.15, larger: 1.3 };
const DETAILS = {
  assistant: "助理设置", plugins: "扩展能力", quotas: "额度", labs: "更多实验", logs: "诊断日志", updates: "版本更新",
};
type Detail = keyof typeof DETAILS;
type Panel = Exclude<PhoneSetting, "pair" | "support"> | "disconnect";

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
  label: string; values: Record<T, string>; selected: T; onChange: (value: T) => void;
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
export function PhoneSettingsWeb({ onBack, onPairPhone, onConnectRelay, onDevices }: {
  onBack: () => void; onPairPhone: () => void; onConnectRelay: () => void; onDevices: () => void;
}) {
  const s = settingsStore.use(value => value);
  const assistantName = assistantStore.use(state => state.settings.customName?.trim() || "小羊");
  const devices = liveStore.use(state => state.devices);
  const link = liveStore.use(state => state.link);
  const latency = liveStore.use(state => state.rttMs);
  const toast = useToast();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [assistantTab, setAssistantTab] = useState<AssistantTab>("reply");
  const hosts = Object.values(devices).filter(device => device.kind === "host");
  const online = hosts.filter(device => device.online);
  const mode = s.defaultAgentMode ?? "chat";
  const demo = isMockServer(s.server);
  const scale = (Object.keys(SCALES) as Array<keyof typeof SCALES>).find(key => SCALES[key] === s.textScale) ?? "normal";
  const values: SettingSummary = {
    hosts: hosts.length ? `${online.length}/${hosts.length} 在线` : "尚未配对",
    pair: "二维码",
    diagnostics: demo ? "演示模式" : LINK[link],
    appearance: THEMES[s.theme],
    alerts: s.notifications ? "已开启" : "已关闭",
    voice: s.denoise ? "已增强" : "原声",
    terminal: s.showShells ? "含独立终端" : "仅会话",
    chat: CHAT[s.chatDisplayMode],
    browser: isH5Web() || isHarmony() ? (s.h5LayoutMode === "mobile" ? "手机布局" : "自动布局") : undefined,
    assistant: assistantName,
    labs: "实验版",
    support: "问题反馈",
    about: `v${appVersion()}`,
  };

  function open(id: PhoneSetting) {
    if (id === "pair") onPairPhone();
    else if (id === "support") {
      void openExternalUrl(`https://github.com/${RELEASE_REPO}/issues`).catch(() => toast("无法打开问题反馈页", true));
    } else setPanel(id);
  }

  return (
    <div className="phone-settings" data-testid="experimental-settings-web">
      <Heading title={detail ? DETAILS[detail] : "设置"} back={() => detail ? setDetail(null) : onBack()} />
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
      {detail ? (
        <div className="mp-scroll phone-detail" key={detail}>
          {detail === "assistant" ? <AssistantSettings subTab={assistantTab} onSubTab={setAssistantTab} /> : null}
          {detail === "plugins" ? <PluginsPane embedded initialTab="all" /> : null}
          {detail === "quotas" ? <QuotasPane /> : null}
          {detail === "labs" ? <ExperimentalPane /> : null}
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
                <ActiveThemeRow compact onOpenMarketplace={() => setDetail("plugins")} />
                <ActiveAgentIconThemeRow compact onOpenMarketplace={() => setDetail("plugins")} />
              </>
            ) : null}
            {panel === "alerts" ? (
              <>
                <Toggle label="开启通知提醒" value={s.notifications} set={notifications => updateSettings({ notifications })} />
                {s.notifications ? <Toggle label="提示音反馈" value={s.alertSound} set={alertSound => updateSettings({ alertSound })} /> : null}
              </>
            ) : null}
            {panel === "voice" ? (
              <>
                <Toggle label="通话降噪" value={s.denoise} set={denoise => updateSettings({ denoise })} />
                {s.denoise ? <VoiceInputSetup audioOnly compact /> : null}
              </>
            ) : null}
            {panel === "terminal" ? <Toggle label="显示独立终端" value={s.showShells} set={showShells => updateSettings({ showShells })} /> : null}
            {panel === "chat" ? (
              <>
                <strong>文字大小</strong>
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
            {panel === "assistant" ? (
              <div className="phone-inset">
                {(["assistant", "plugins", "quotas"] as const).map(id => (
                  <MoreAction key={id} title={DETAILS[id]} open={() => setDetail(id)} />
                ))}
              </div>
            ) : null}
            {panel === "labs" ? (
              <>
                <Toggle label="实验性界面" value={s.mobileUiV3} set={mobileUiV3 => updateSettings({ mobileUiV3 })} />
                <p>关闭后立即切回经典界面。</p>
                <MoreAction title={DETAILS.labs} open={() => setDetail("labs")} />
              </>
            ) : null}
            {panel === "about" ? (
              <>
                <div className="between"><strong>Herdr Pocket</strong><span>{values.about}</span></div>
                <span>协议 v{PROTOCOL_VERSION}</span>
                {!isH5Web() ? <MoreAction title={DETAILS.updates} open={() => setDetail("updates")} /> : null}
              </>
            ) : null}
          </div>
        </PocketModal>
      ) : null}
    </div>
  );
}
