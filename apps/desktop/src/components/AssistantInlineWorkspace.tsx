import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity, ArrowLeft, Bell, Blocks, Calendar, Check, ChevronRight, Clock, Copy, Cpu, ExternalLink, Globe,
  Inbox, KeyRound, Laptop, Layers, Loader2, Lock, Mail, MessageSquare, MoreHorizontal, Phone, Plus, QrCode,
  RefreshCw, Rss, ShieldCheck, Sparkles, Trash2, Users, Webhook, X,
} from "lucide-react";
import { SocialBrandIcon, type SocialBrandId } from "./SocialBrandIcons";
import { SettingsNonImConnectorDetail, SettingsQuickServiceStrip } from "./SettingsQuickConnectPanel";
import {
  ACP_INLINE_INITIAL_VISIBLE_MODELS, ACP_INLINE_SEARCH_THRESHOLD, ACP_PICKER_PAGE_INCREMENT,
  COMMON_ACP_HARNESS_CATALOG, OFFICIAL_ASSISTANT_PLUGIN_CATALOG, QR_COMPLETE_AUTO_RETURN_MS,
  clampAcpModelEffort, filterAndWindowAcpModels, formatAcpHarnessLabel, formatEffortLabel,
  isSocialProvisionCompleteStatus, mergeAcpHarnessModelChoices, resolveAcpModelThinkingLevels,
  type AcpFallbackCandidate, type AcpHarnessInfoView, type AcpModelOptionView, type AssistantAcpConfig,
  type AssistantConnectorConfig, type AssistantExecutionMode, type AssistantSubAssistantConfig,
  type Device, type SideAssistantAuditEntry,
} from "@herdr-pocket/protocol";
import {
  AcpHarnessGridPicker,
  AssistantDrawerModelsQuickPanel,
  AssistantReplyEnginePanel,
} from "./AcpHarnessGridPicker";
import {
  PRESET_AUTOMATIONS, activePresetTask, applyAssistantOnboarding, assistantActionError, assistantMemoryStore,
  deleteAssistantReminder, assistantConfigStore, assistantStore, cancelSocialProvision, completeDemoSocialProvision,
  connectFeishuManual, connectSocialManual, fetchAcpHarnesses, fetchAcpModels, fetchSideAssistantAudit,
  loadAssistantConfig, pollSocialProvision, resolveAssistantPlugins, saveAssistantConfig, startSocialProvision,
  testAssistantConnector, useTeaHouseEnabled, type SocialProvisionAttemptView, type SocialQrPlatform,
} from "../lib/assistant";
import { getTotalTeaUnread, setTeaSideTab, teaHouseStore } from "../lib/teaHouse";
import { autoResumeStore, setAutoWakeSleepingOnOpen, setDefaultAutoResumeEnabled } from "../lib/autoResume";
import { liveStore, settingsStore, updateSettings } from "../lib/store";
import { rpcCall } from "../lib/relay";
import { assistantAvatarStore, resolveAssistantDisplayName } from "../lib/assistantAvatarStore";
import { assistantDriverStore } from "../lib/assistantDriver";
import { useLocalHostDeviceId } from "../lib/fonts";
import { voiceCallStore } from "../lib/voiceCall";
import { openSettingsFrame, openTasksTab } from "../shell/shellStore";
import { deleteTaskCard, taskBoardStore } from "../lib/taskBoardStore";
import { AssistantSettings, type AssistantTab } from "../views/settings/AssistantSettings";
import { AssistantMemoryPane } from "../views/settings/AssistantMemoryPane";
import {
  PocketBadge,
  PocketButton,
  PocketCard,
  PocketCheckbox,
  PocketIconButton,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";
import { AssistantAvatarChooser } from "./AssistantAvatarChooser";
import { BotSidePanel } from "./BotSidePanel";
import { BotTeamRosterSection } from "./BotTeamRosterSection";
import { TeaHouseSideCardPanel } from "./TeaHouseSurface";
import { botSideSurfaceStore, computeBotRailFit, goBackBotSideSurface } from "../lib/botLifecycle";
import { prefersReducedMotion } from "../lib/pipMotion";

function LabeledCheckRow({
  checked,
  onCheckedChange,
  label,
  description,
}: {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  label: string;
  description?: string;
}) {
  return (
    <div
      className="v3-asst-check-row"
      role="button"
      tabIndex={0}
      onClick={() => onCheckedChange(!checked)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onCheckedChange(!checked);
        }
      }}
    >
      <PocketCheckbox checked={checked} onCheckedChange={onCheckedChange} ariaLabel={label} />
      <div className="v3-asst-check-body">
        <strong>{label}</strong>
        {description ? <span className="faint">{description}</span> : null}
      </div>
    </div>
  );
}

export type AssistantSpaceId =
  | "chat"
  | "memories"
  | "abilities"
  | "plugins"
  | "subscriptions"
  | "social"
  | "tools"
  | "automation"
  | "config"
  | "connectors"
  | "onboarding";

export function useMotionPresence(open: boolean, exitMs = 280): {
  mounted: boolean;
  phase: "entering" | "open" | "closing";
} {
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<"entering" | "open" | "closing">(open ? "open" : "entering");
  const mountedRef = useRef(open);
  useEffect(() => {
    const reduced = prefersReducedMotion();
    if (open) {
      mountedRef.current = true;
      setMounted(true);
      if (reduced) {
        setPhase("open");
        return;
      }
      setPhase("entering");
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setPhase("open"));
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    if (!mountedRef.current) return;
    if (reduced || exitMs <= 0) {
      mountedRef.current = false;
      setPhase("closing");
      setMounted(false);
      return;
    }
    setPhase("closing");
    const timer = window.setTimeout(() => {
      mountedRef.current = false;
      setMounted(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);
  return { mounted, phase };
}
export type PresetAutomationItem = (typeof PRESET_AUTOMATIONS)[number];
export { PRESET_AUTOMATIONS };

export function toggleAssistantSpace(current: AssistantSpaceId, target: AssistantSpaceId): AssistantSpaceId {
  return target === current ? "chat" : target;
}

// Match the CSS panel widths (276/500), outer gutter (16) and minimum usable chat width.
export function assistantStageFit(width: number) {
  const minChat = 440;
  return { profileExclusive: width < minChat + 292, drawerExclusive: width < minChat + 516 };
}

export function assistantWorkspaceLayout(space: AssistantSpaceId, profileOpen: boolean, pipVisible: boolean) {
  return {
    drawer: space === "chat" ? null : space,
    showCard: space === "chat" && profileOpen && !pipVisible,
  };
}

export function useAssistantDisplayName() {
  const customName = assistantAvatarStore.use(s => s.customName);
  const name = assistantConfigStore.use(s => s.config?.name);
  return resolveAssistantDisplayName(customName, name);
}

type SocialAccountKind = "feishu" | "wechat" | "wecom" | "dingtalk" | "slack" | "telegram" | "qq" | "discord" | "email" | "webhook";

const SOCIAL_ACCOUNT_PRESETS: ReadonlyArray<{
  kind: SocialAccountKind;
  label: string;
  shortLabel: string;
  placeholder: string;
  hint: string;
}> = [
  { kind: "feishu", label: "飞书", shortLabel: "飞书", placeholder: "机器人 Webhook 或回调地址", hint: "接收群消息并替你汇总、回复或派发提醒" },
  { kind: "wechat", label: "微信 / 企业微信", shortLabel: "微信", placeholder: "企业微信机器人 Webhook 或桥接地址", hint: "接入工作群消息或私信摘要" },
  { kind: "slack", label: "Slack", shortLabel: "Slack", placeholder: "Incoming Webhook 或 Bot 回调地址", hint: "连接频道提醒与直接对话" },
  { kind: "telegram", label: "Telegram", shortLabel: "Telegram", placeholder: "Bot Token 桥接或 Webhook 地址", hint: "通过 Bot 随时收发消息" },
  { kind: "qq", label: "QQ", shortLabel: "QQ", placeholder: "OneBot / 群消息桥接地址", hint: "接收群聊与私信动态" },
  { kind: "discord", label: "Discord", shortLabel: "Discord", placeholder: "Discord Webhook 地址", hint: "同步频道消息与通知" },
  { kind: "email", label: "电子邮件", shortLabel: "邮件", placeholder: "转发邮箱或入站桥接地址", hint: "汇总重要邮件并提醒回复" },
  { kind: "webhook", label: "自定义通知", shortLabel: "自定义", placeholder: "https://...", hint: "对接内部系统或自建通知网关" },
];

const BUILTIN_ACP_HARNESS_OPTIONS: ReadonlyArray<{ value: string; label: string }> =
  COMMON_ACP_HARNESS_CATALOG.map((h) => ({ value: h.id, label: h.label }));

const EFFORT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "使用默认值" },
  { value: "low", label: "低（快速省流）" },
  { value: "medium", label: "中（均衡）" },
  { value: "high", label: "高（深度推理）" },
  { value: "xhigh", label: "超高（极深推理）" },
];

// Status reads never open a browser, capture a frame or start a desktop session.
// Cap fan-out to two hosts so a large fleet cannot starve chat traffic.
const PROBE_HOST_CONCURRENCY = 2;
async function readDeviceStatus(id: string) {
  const [desktop, browser] = await Promise.all([
    rpcCall(id, "cu.status", { includeDevices: false }).catch(() => null),
    rpcCall(id, "browser.status", {}).catch(() => null),
  ]);
  return {
    desktop: !desktop ? "未知" : !desktop.enabled ? "未开启" : !desktop.supported || !desktop.installed || desktop.desktopReady === false
      ? "未就绪" : desktop.desktopReady === true ? "就绪" : "未知",
    browser: !browser ? "未知" : !browser.enabled ? "未开启" : browser.backend === "desktop" || browser.backend === "cdp" ? "就绪" : "未就绪",
  };
}

// One cache per pairing and online session, retained across drawer switches only.
export function createDeviceChecks(probe = readDeviceStatus) {
  const cache = new Map<string, ReturnType<typeof probe>>();
  return {
    read(id: string) {
      const existing = cache.get(id);
      if (existing) return existing;
      const request = probe(id);
      cache.set(id, request);
      return request;
    },
    invalidate(id: string) { cache.delete(id); },
    retain(online: ReadonlySet<string>) {
      for (const id of cache.keys()) if (!online.has(id)) cache.delete(id);
    },
  };
}

const DotDevices = memo(function DotDevices({ checks }: { checks: ReturnType<typeof createDeviceChecks> }) {
  const devices = liveStore.use(s => s.devices);
  const online = liveStore.use(s => s.link === "online");
  const localId = useLocalHostDeviceId();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [statuses, setStatuses] = useState(new Map<string, Awaited<ReturnType<typeof readDeviceStatus>>>());
  const hosts = useMemo(() => Object.values(devices).filter(d => d.kind === "host").sort((a, b) =>
    Number(b.id === localId) - Number(a.id === localId) || Number(b.online) - Number(a.online)), [devices, localId]);
  // Device snapshots also change on heartbeat. Only probe when online membership changes.
  const members = JSON.stringify(online ? hosts.filter(h => h.online).map(h => h.id).sort() : []);
  useEffect(() => {
    let disposed = false;
    const queue: string[] = JSON.parse(members);
    setStatuses(new Map());
    async function worker() {
      while (!disposed && queue.length) {
        const id = queue.pop()!;
        const result = await checks.read(id);
        if (!disposed) setStatuses(prev => new Map(prev).set(id, result));
      }
    }
    for (let i = 0; i < PROBE_HOST_CONCURRENCY; i++) void worker();
    return () => { disposed = true; };
  }, [members, checks, revision]);

  return (
    <div className="v3-dot-device-section">
      <h3>设备</h3>
      <div className="v3-dot-devices">
        {!hosts.length && <span className="faint">暂无已配对的电脑</span>}
        {hosts.map(host => {
          const status = statuses.get(host.id);
          const ready = online && host.online;
          return (
            <div key={host.id} className="v3-dot-device" data-device-id={host.id}>
              <Laptop size={15} aria-hidden="true" />
              <div className="v3-dot-device-info">
                <div><strong title={host.name}>{host.name}</strong>{host.id === localId && <span>此电脑</span>}</div>
                <span>{!online ? "未连接" : !host.online ? "离线" : !status ? "在线 · 检测中…" :
                  `在线 · 桌面${status.desktop} · 浏览器${status.browser}`}</span>
              </div>
              <PocketIconButton size="sm" tooltip={`${host.name} 的更多选项`} aria-expanded={expanded === host.id}
                onClick={() => setExpanded(prev => prev === host.id ? null : host.id)}>
                <MoreHorizontal size={15} />
              </PocketIconButton>
              {expanded === host.id && (
                <div className="v3-dot-device-actions">
                  <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("machines")}>设备管理</PocketButton>
                  {ready && <PocketButton size="sm" variant="ghost" disabled={!status} onClick={() => { checks.invalidate(host.id); setRevision(n => n + 1); }}>重新检测</PocketButton>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});

export const AssistantDotCompanionCard = memo(function AssistantDotCompanionCard({
  visible = true, stageWidth = Infinity, onSelectSpace, onOpenBrowserHub, onClose, onCall, onExpandTeaHouse,
}: {
  visible?: boolean;
  stageWidth?: number;
  onSelectSpace: (space: AssistantSpaceId) => void;
  onOpenBrowserHub: () => void;
  onClose: () => void;
  onCall: () => void;
  onExpandTeaHouse?: () => void;
}) {
  const toast = useToast();
  const name = useAssistantDisplayName();
  const teaHouseEnabled = useTeaHouseEnabled();
  const teaSideTab = teaHouseStore.use(s => s.sideTab);
  const teaSideSubView = teaHouseStore.use(s => s.sideSubView);
  const teaSideExpanded = teaHouseStore.use(s => s.sideExpanded);
  const teaSideThreadRoomId = teaHouseStore.use(s => s.sideThreadRoomId);
  const teaVaultLocked = teaHouseStore.use(s => s.vaultLocked);
  const teaUnread = teaHouseStore.use(s => (teaHouseEnabled ? getTotalTeaUnread(s) : 0));
  const botSideTab = botSideSurfaceStore.use(s => s.tab);
  const botSideWide = botSideSurfaceStore.use(s => s.wide);
  const connectors = assistantConfigStore.use(s => s.config?.connectors);
  const connected = (connectors ?? []).filter(c => c.enabled).map(c => c.label).join("、");
  const socialCount = (connectors ?? []).filter(c => c.enabled).length;
  const rawAssistantPlugins = assistantStore.use(s => s.settings.plugins);
  const enabledPluginCount = useMemo(() => {
    const resolved = resolveAssistantPlugins(rawAssistantPlugins);
    return OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((entry) => resolved[entry.id] === true).length;
  }, [rawAssistantPlugins]);
  const agentMode = assistantDriverStore.use(s => s.mode === "agent");
  const driverBusy = assistantDriverStore.use(s => s.busy);
  const serverBusy = assistantStore.use(s => s.busy);
  const lastMessage = assistantStore.use(s => s.items.at(-1)?.ts);
  const lastDriver = assistantDriverStore.use(s => s.messages.at(-1)?.ts);
  const summary = assistantStore.use(s => s.memorySummary?.totalNodes);
  const stats = assistantMemoryStore.use(s => s.stats?.totalNodes);
  const callActive = voiceCallStore.use(s => s.status !== "idle");
  const online = liveStore.use(s => s.link === "online");
  const server = settingsStore.use(s => s.server);
  const viewerId = settingsStore.use(s => s.deviceId);
  const notifyEnabled = settingsStore.use(s => s.notifications);
  const devices = liveStore.use(s => s.devices);
  const checks = useMemo(() => createDeviceChecks(), [server, viewerId, online]);
  const { mounted, phase } = useMotionPresence(visible, 280);
  useEffect(() => {
    checks.retain(new Set(Object.values(devices).filter(d => d.kind === "host" && d.online).map(d => d.id)));
  }, [checks, devices]);
  if (!mounted) return null;
  const activeSideTab: "assistant" | "bot" | "room" | "teahouse" =
    teaHouseEnabled && teaSideTab === "teahouse" ? "teahouse" : botSideTab === "bot" || botSideTab === "room" ? botSideTab : "assistant";
  const inTeaThread = activeSideTab === "teahouse" && !teaVaultLocked && Boolean(teaSideThreadRoomId);
  const inTeaWide = activeSideTab === "teahouse" && !teaVaultLocked && teaSideExpanded && teaSideSubView === "chats";
  const botRailFit = computeBotRailFit(stageWidth);
  const inBotSide = activeSideTab === "bot" || activeSideTab === "room";
  const inBotWide = inBotSide && botSideWide && botRailFit.canWide;
  const busy = agentMode ? driverBusy : serverBusy;
  const last = agentMode ? lastDriver : lastMessage;
  const count = stats ?? summary;
  const status = busy ? "正在处理" : last ? `上次活跃 ${new Date(last).toLocaleString([], {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  })}` : online ? "在线" : "未连接";
  const toggleDesktopNotify = async () => {
    const next = !notifyEnabled;
    if (next && typeof Notification !== "undefined" && Notification.permission === "default") {
      try { await Notification.requestPermission(); } catch { /* ignore */ }
    }
    updateSettings({ notifications: next });
    toast(next ? "已启用桌面通知" : "已关闭桌面通知");
  };
  const cardClass = [
    "v3-dot-card",
    activeSideTab === "teahouse" ? "is-tea-side" : "",
    inTeaWide ? "is-tea-wide" : "",
    inTeaThread ? "is-tea-thread" : "",
    inBotSide ? "is-bot-side" : "",
    inBotWide ? "is-bot-wide" : "",
  ].filter(Boolean).join(" ");
  return (
    <aside
      className={cardClass}
      id="assistant-profile"
      data-motion={phase}
      data-side-tab={activeSideTab}
      data-testid="assistant-dot-companion-card"
      aria-label={activeSideTab === "teahouse" ? "伙伴侧栏卡片" : inBotSide ? "协作助理侧栏" : "助理资料与设备"}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape" && inBotSide) {
          e.stopPropagation();
          goBackBotSideSurface();
        }
      }}
    >
      {activeSideTab === "teahouse" ? (
        <>
          <div className="v3-dot-tea-head" data-testid="dot-teahouse-head">
            <button
              type="button"
              className="v3-dot-tea-back-btn"
              data-testid="dot-teahouse-back-btn"
              onClick={() => setTeaSideTab("assistant")}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>返回</span>
            </button>
            <strong className="v3-dot-tea-title truncate">伙伴</strong>
            <PocketIconButton size="sm" tooltip="收起侧栏卡片" onClick={onClose}><X size={14} /></PocketIconButton>
          </div>
          <TeaHouseSideCardPanel onExpandFull={onExpandTeaHouse ?? (() => {})} />
        </>
      ) : inBotSide ? (
        <BotSidePanel mode={activeSideTab} canWide={botRailFit.canWide} onCloseCard={onClose} />
      ) : (
        <>
          <div className="v3-dot-card-head">
            <AssistantAvatarChooser variant="header" assistantName={name} busy={busy} />
            <div className="v3-dot-card-title"><strong title={name}>{name}</strong><span>{status}</span></div>
            <PocketIconButton size="sm" tooltip="收起资料卡片" onClick={onClose}><X size={14} /></PocketIconButton>
          </div>
          <div className="v3-dot-quick-grid">
            <PocketButton size="sm" variant="soft" data-testid="dot-quick-call" onClick={onCall}>
              <Phone size={14} /><span>{callActive ? "挂断" : "呼叫"}</span>
            </PocketButton>
            <PocketButton size="sm" variant="soft" data-testid="dot-quick-memories" onClick={() => onSelectSpace("memories")}>
              <Sparkles size={14} /><span>{count == null ? "记忆" : `记忆 · ${count}`}</span>
            </PocketButton>
            <PocketButton size="sm" variant="soft" data-testid="dot-subscriptions-btn" title={connected || "查看消息订阅"} onClick={() => onSelectSpace("subscriptions")}>
              <Inbox size={14} /><span>消息订阅</span>
            </PocketButton>
            <PocketButton size="sm" variant="soft" data-testid="dot-connectors-btn" onClick={() => onSelectSpace("social")}>
              <MessageSquare size={14} /><span>{socialCount > 0 ? `连接 · ${socialCount}` : "连接"}</span>
            </PocketButton>
          </div>
          <div className="v3-dot-notify-row">
            <span className="v3-dot-notify-label"><Bell size={15} /><span>桌面通知</span></span>
            <button
              type="button"
              className={`v3-dot-notify-pill${notifyEnabled ? " is-on" : ""}`}
              data-testid="dot-desktop-notify-toggle"
              aria-pressed={notifyEnabled}
              onClick={() => void toggleDesktopNotify()}
            >
              {notifyEnabled ? "已启用" : "启用"}
            </button>
          </div>
          <BotTeamRosterSection />
          <PocketButton variant="ghost" data-testid="dot-browser-row" onClick={onOpenBrowserHub}>
            <Globe size={15} /><span>{name}的浏览器</span><ChevronRight size={14} />
          </PocketButton>
          {teaHouseEnabled ? (
            <PocketButton
              variant="ghost"
              data-testid="dot-teahouse-row"
              onClick={() => setTeaSideTab("teahouse")}
            >
              <Users size={15} />
              <span>伙伴</span>
              {teaUnread > 0 ? <em className="tea-tab-dot num">{teaUnread}</em> : null}
              <ChevronRight size={14} />
            </PocketButton>
          ) : null}
          <PocketButton
            variant="ghost"
            data-testid="dot-plugins-row"
            onClick={() => onSelectSpace("plugins")}
          >
            <Blocks size={15} />
            <span>助理插件</span>
            <em className="v3-dot-row-badge num">{enabledPluginCount}/{OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length}</em>
            <ChevronRight size={14} />
          </PocketButton>
          <DotDevices checks={checks} />
        </>
      )}
    </aside>
  );
});

/**
 * On-demand inline Assistant Onboarding panel — NEVER shown automatically on app entry;
 * only expands inside the Assistant space when the user explicitly clicks the trigger.
 */
export function AssistantInlineOnboarding({
  onClose,
  onApplied,
}: {
  onClose: () => void;
  onApplied: () => void;
}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((s) => s.config);
  const devicesMap = liveStore.use((s) => s.devices);
  const onlineHosts = useMemo(
    () => Object.values(devicesMap).filter((d): d is Device => d.kind === "host" && d.online),
    [devicesMap],
  );
  const [step, setStep] = useState<1 | 2>(1);
  const [mode, setMode] = useState<AssistantExecutionMode>(cfg?.executionMode ?? "acp");
  const [acpDeviceId, setAcpDeviceId] = useState<string>(cfg?.acp?.deviceId ?? "");
  const [acpHarness, setAcpHarness] = useState(cfg?.acp?.harness || "claude");
  const [acpModel, setAcpModel] = useState(cfg?.acp?.model || "");
  const [acpEffort, setAcpEffort] = useState(cfg?.acp?.effort || "");
  const [autoApproveSafe, setAutoApproveSafe] = useState(cfg?.acp?.permissionMode !== "ask");
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [liveAcpModels, setLiveAcpModels] = useState<AcpModelOptionView[]>([]);
  const [modelSearch, setModelSearch] = useState("");
  const [modelVisibleLimit, setModelVisibleLimit] = useState<number>(ACP_INLINE_INITIAL_VISIBLE_MODELS);
  const [scanningHarnesses, setScanningHarnesses] = useState(false);
  const userTouchedHarnessRef = useRef(Boolean(cfg?.acp?.harness));

  const [subEnabled, setSubEnabled] = useState(cfg?.subAssistant?.enabled !== false);
  const [autoResumeOn, setAutoResumeOn] = useState(() => autoResumeStore.get().defaultEnabled);
  const [autoWakeSleeping, setAutoWakeSleeping] = useState(() => autoResumeStore.get().autoWakeSleepingOnOpen);
  const [selectedPresets, setSelectedPresets] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const p of PRESET_AUTOMATIONS) init[p.id] = p.id === "daily_memory_digest";
    return init;
  });
  const [saving, setSaving] = useState(false);

  const scanHarnesses = useCallback(
    async (refresh = false) => {
      setScanningHarnesses(true);
      try {
        const res = await fetchAcpHarnesses(acpDeviceId || undefined, refresh);
        setHarnesses(res.harnesses);
        if (!userTouchedHarnessRef.current) {
          const firstReady = res.harnesses.find((h) => h.available);
          if (firstReady) setAcpHarness(firstReady.id);
        }
        if (refresh) {
          const count = res.harnesses.filter((h) => h.available).length;
          toast(count > 0 ? `已检测到 ${count} 款就绪智能体` : "未检测到已安装的本地智能体");
        }
      } finally {
        setScanningHarnesses(false);
      }
    },
    [acpDeviceId, toast],
  );

  useEffect(() => {
    if (mode !== "acp") return;
    void scanHarnesses(false);
  }, [mode, scanHarnesses]);

  useEffect(() => {
    setModelSearch("");
    setModelVisibleLimit(ACP_INLINE_INITIAL_VISIBLE_MODELS);
  }, [acpHarness]);

  useEffect(() => {
    if (mode !== "acp" || !acpHarness) return;
    let cancelled = false;
    const fromScan = harnesses.find((h) => h.id === acpHarness)?.models;
    if (fromScan && fromScan.length > 0) {
      setLiveAcpModels(fromScan);
      return;
    }
    void fetchAcpModels(acpHarness, acpDeviceId || undefined, false)
      .then((res) => {
        if (!cancelled) setLiveAcpModels(res.models ?? []);
      })
      .catch(() => {
        if (!cancelled) setLiveAcpModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, acpHarness, acpDeviceId, harnesses]);

  const modelChoices = useMemo(
    () => mergeAcpHarnessModelChoices(acpHarness, liveAcpModels, acpModel),
    [acpHarness, liveAcpModels, acpModel],
  );

  const windowedModelChoices = useMemo(
    () =>
      filterAndWindowAcpModels(modelChoices, {
        query: modelSearch,
        limit: modelVisibleLimit,
        selectedId: acpModel,
      }),
    [acpModel, modelChoices, modelSearch, modelVisibleLimit],
  );

  const activeHarnessInfo = useMemo(
    () => harnesses.find((h) => h.id === acpHarness),
    [acpHarness, harnesses],
  );
  const effortLevels = useMemo(
    () =>
      resolveAcpModelThinkingLevels({
        harnessId: acpHarness,
        modelId: acpModel,
        models: modelChoices,
        supportsEffort: activeHarnessInfo?.supportsEffort,
      }),
    [acpHarness, acpModel, activeHarnessInfo?.supportsEffort, modelChoices],
  );

  useEffect(() => {
    setAcpEffort((prev) => clampAcpModelEffort(effortLevels, prev, acpModel) ?? "");
  }, [acpModel, effortLevels]);

  const togglePreset = (id: string) => {
    setSelectedPresets((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleApply = async () => {
    setSaving(true);
    try {
      const chosenPresets = Object.entries(selectedPresets)
        .filter(([, checked]) => checked)
        .map(([id]) => id);
      const res = await applyAssistantOnboarding({
        executionMode: mode,
        ...(mode === "acp"
          ? {
              acp: {
                ...cfg?.acp,
                deviceId: acpDeviceId || undefined,
                harness: acpHarness,
                model: acpModel.trim() || undefined,
                effort: acpEffort || undefined,
                permissionMode: autoApproveSafe ? "auto" : "ask",
                fallbackToModel: cfg?.acp?.fallbackToModel !== false,
              },
            }
          : {}),
        subAssistant: { enabled: subEnabled },
        presets: chosenPresets,
      });
      setDefaultAutoResumeEnabled(autoResumeOn);
      setAutoWakeSleepingOnOpen(autoWakeSleeping);
      const result = res.seededTasks ? `已创建 ${res.seededTasks} 条日历任务` : "已更新本机恢复偏好";
      toast(res.settingsUnavailable ? `${result}。当前服务暂不支持保存助理设置` : `${result}，助理设置已保存`);
      onApplied();
    } catch (e) {
      toast(assistantActionError(e, "暂时没能保存，请重试"), true);
    } finally {
      setSaving(false);
    }
  };

  const readyCount = harnesses.filter((h) => h.available).length;

  return (
    <div className="v3-asst-inline-page v3-onboarding-shell" data-testid="assistant-inline-onboarding">
      <div className="v3-onboarding-progress-bar" aria-label="引导进度">
        <button
          type="button"
          className={`v3-onboarding-progress-pill${step >= 1 ? " is-filled" : ""}${step === 1 ? " is-current" : ""}`}
          aria-pressed={step === 1}
          data-testid="onboarding-step-1-btn"
          onClick={() => setStep(1)}
        >
          <span className="sr-only">步骤 1：选择回复引擎</span>
        </button>
        <button
          type="button"
          className={`v3-onboarding-progress-pill${step >= 2 ? " is-filled" : ""}${step === 2 ? " is-current" : ""}`}
          aria-pressed={step === 2}
          data-testid="onboarding-step-2-btn"
          onClick={() => setStep(2)}
        >
          <span className="sr-only">步骤 2：日常整理与习惯</span>
        </button>
      </div>

      <div className="v3-onboarding-hero">
        <span className="v3-onboarding-eyebrow">
          {step === 1 ? "步骤 1 / 2 · 回复引擎" : "步骤 2 / 2 · 日常习惯"}
        </span>
        <h2>{step === 1 ? "无需填写密钥，用本机智能体直接对话" : "让小羊在后台安静替你整理"}</h2>
        <p>
          {step === 1
            ? "直接复用本机已登录的智能体，后续可在输入框左下角随时切换。"
            : "对话结束后自动沉淀长期记忆、同步日历提醒并在网络闪断后自行续跑，重要进展才打扰你。"}
        </p>
      </div>

      {step === 1 ? (
        <div className="stack" style={{ gap: 14 }}>
          <div className="v3-engine-mode-bar" role="radiogroup" aria-label="回复引擎类型">
            <button
              type="button"
              role="radio"
              aria-checked={mode === "acp"}
              data-testid="assistant-mode-acp-btn"
              className={`v3-engine-mode-card${mode === "acp" ? " is-active" : ""}`}
              onClick={() => setMode("acp")}
            >
              <div className="v3-engine-mode-head">
                <span className="v3-engine-mode-title">
                  <Laptop size={14} />
                  <span>本机智能体</span>
                </span>
                <span className="v3-engine-mode-pill">免填密钥</span>
              </div>
              <span className="v3-engine-mode-desc">
                复用电脑里已登录的本地智能体，兼顾对话与查机器状态
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "model"}
              data-testid="assistant-mode-model-btn"
              className={`v3-engine-mode-card${mode === "model" ? " is-active" : ""}`}
              onClick={() => setMode("model")}
            >
              <div className="v3-engine-mode-head">
                <span className="v3-engine-mode-title">
                  <Globe size={14} />
                  <span>云端 API 模型</span>
                </span>
                {cfg?.models?.length ? (
                  <span className="v3-engine-mode-pill is-neutral">{cfg.models.length} 个可用</span>
                ) : null}
              </div>
              <span className="v3-engine-mode-desc">
                由云端中继直接请求接口，电脑合盖离线也能随时回复
              </span>
            </button>
          </div>

          {mode === "acp" ? (
            <div className="stack" style={{ gap: 12 }}>
              <div className="v3-inset-section">
                <div className="v3-inset-section-head">
                  <span className="v3-inset-section-label">
                    {readyCount > 0 ? `已就绪智能体（${readyCount}）` : "选择首选智能体"}
                  </span>
                  <button
                    type="button"
                    className="v3-asst-text-link"
                    onClick={() => void scanHarnesses(true)}
                  >
                    <RefreshCw size={11} />
                    <span>{scanningHarnesses ? "检测中…" : "重新检测"}</span>
                  </button>
                </div>

                {onlineHosts.length > 1 ? (
                  <div className="v3-inset-group" style={{ marginBottom: 8 }}>
                    <div className="v3-inset-row">
                      <span className="v3-inset-row-icon"><Laptop size={14} /></span>
                      <div className="v3-inset-row-body">
                        <span className="v3-inset-row-title">运行电脑</span>
                        <span className="v3-inset-row-sub">在这台在线电脑上启动本地智能体</span>
                      </div>
                      <div className="v3-inset-row-ctrl">
                        <PocketSelect
                          ariaLabel="运行电脑"
                          value={acpDeviceId}
                          onValueChange={setAcpDeviceId}
                          options={[
                            { value: "", label: "自动选择在线电脑" },
                            ...onlineHosts.map((h) => ({ value: h.id, label: h.name })),
                          ]}
                        />
                      </div>
                    </div>
                  </div>
                ) : null}

                <AcpHarnessGridPicker
                  value={acpHarness}
                  onChange={(id) => {
                    userTouchedHarnessRef.current = true;
                    setAcpHarness(id);
                    setAcpModel("");
                  }}
                  harnesses={harnesses}
                  loading={scanningHarnesses}
                  testId="onboarding-acp-harness-grid"
                />
              </div>

              <div className="v3-inset-section">
                <div className="v3-inset-section-head">
                  <span className="v3-inset-section-label">
                    首选模型 · {formatAcpHarnessLabel(acpHarness)}
                    {modelChoices.length > 0 ? `（${modelChoices.length}）` : ""}
                  </span>
                </div>
                {modelChoices.length > ACP_INLINE_SEARCH_THRESHOLD ? (
                  <div style={{ marginBottom: 6 }}>
                    <input
                      type="text"
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      placeholder={`筛选 ${modelChoices.length} 个可用模型…`}
                      aria-label="筛选可用模型"
                      className="v3-ump-search-input"
                      style={{ width: "100%" }}
                    />
                  </div>
                ) : null}
                <div className="v3-onboarding-model-pills" data-testid="onboarding-model-pills">
                  <button
                    type="button"
                    aria-pressed={!acpModel}
                    className={`v3-onboarding-model-pill${!acpModel ? " is-active" : ""}`}
                    onClick={() => setAcpModel("")}
                  >
                    <span>默认模型</span>
                    {!acpModel ? <Check size={12} /> : null}
                  </button>
                  {windowedModelChoices.items.map((m) => {
                    const active = acpModel === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        aria-pressed={active}
                        title={m.detail ? `${m.label || m.id} · ${m.detail}` : (m.label || m.id)}
                        className={`v3-onboarding-model-pill${active ? " is-active" : ""}`}
                        onClick={() => setAcpModel(m.id)}
                      >
                        <span>{m.label || m.id}</span>
                        {active ? <Check size={12} /> : null}
                      </button>
                    );
                  })}
                  {windowedModelChoices.truncated ? (
                    <button
                      type="button"
                      className="v3-onboarding-model-pill"
                      data-testid="onboarding-models-load-more-btn"
                      onClick={() => setModelVisibleLimit((prev) => prev + ACP_PICKER_PAGE_INCREMENT)}
                    >
                      <span>展开更多（剩余 {windowedModelChoices.remainingCount}）</span>
                    </button>
                  ) : null}
                </div>
              </div>

              {effortLevels.length >= 2 ? (
                <div className="v3-inset-section">
                  <div className="v3-inset-section-head">
                    <span className="v3-inset-section-label">思考深度</span>
                  </div>
                  <div className="v3-ump-effort-track" role="radiogroup" aria-label="引导思考深度">
                    {["", ...effortLevels].map((lvl) => {
                      const active = acpEffort === lvl;
                      const label = lvl ? formatEffortLabel(lvl, true) : "默认";
                      return (
                        <button
                          key={lvl || "default"}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          title={lvl ? `思考强度：${formatEffortLabel(lvl)}` : "跟随智能体默认深度"}
                          className={`v3-ump-effort-stop${active ? " is-active" : ""}`}
                          onClick={() => setAcpEffort(lvl)}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="v3-inset-group">
                <div className="v3-inset-row">
                  <span className="v3-inset-row-icon"><ShieldCheck size={14} /></span>
                  <div className="v3-inset-row-body">
                    <span className="v3-inset-row-title">自动放行安全只读操作</span>
                    <span className="v3-inset-row-sub">查状态、读网页与汇总进展免打断，写入操作仍受保护</span>
                  </div>
                  <PocketSwitch
                    checked={autoApproveSafe}
                    onCheckedChange={setAutoApproveSafe}
                    label="自动放行安全只读操作"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="v3-inset-group">
              <div className="v3-inset-row">
                <span className="v3-inset-row-icon"><KeyRound size={14} /></span>
                <div className="v3-inset-row-body">
                  <span className="v3-inset-row-title">
                    {cfg?.models?.[0]
                      ? `当前首选：${cfg.models[0].provider} / ${cfg.models[0].model}`
                      : "尚未添加接口服务商密钥"}
                  </span>
                  <span className="v3-inset-row-sub">
                    {cfg?.models?.length
                      ? `已启用 ${cfg.models.length} 个云端模型，点击保存即可投入对话。`
                      : "填入接口地址与密钥后，电脑离线时也能由云端直接回复。"}
                  </span>
                </div>
                <PocketButton
                  size="sm"
                  variant="soft"
                  onClick={() => openSettingsFrame("assistant", "models")}
                >
                  <ExternalLink size={12.5} />
                  <span>设置服务商</span>
                </PocketButton>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="stack" style={{ gap: 12 }}>
          <div className="v3-inset-section">
            <div className="v3-inset-section-head">
              <span className="v3-inset-section-label">后台打理与记忆沉淀</span>
            </div>
            <div className="v3-inset-group">
              <div className="v3-inset-row">
                <span className="v3-inset-row-icon"><Sparkles size={14} /></span>
                <div className="v3-inset-row-body">
                  <span className="v3-inset-row-title">对话后自动整理进展</span>
                  <span className="v3-inset-row-sub">自动提炼长期记忆与待办事项，省去手动记笔记</span>
                </div>
                <PocketSwitch
                  checked={subEnabled}
                  onCheckedChange={setSubEnabled}
                  label="对话后自动整理进展"
                />
              </div>
              {PRESET_AUTOMATIONS.map((preset) => (
                <div key={preset.id} className="v3-inset-row">
                  <span className="v3-inset-row-icon"><Calendar size={14} /></span>
                  <div className="v3-inset-row-body">
                    <span className="v3-inset-row-title">{preset.title}</span>
                    <span className="v3-inset-row-sub">{preset.schedule} · {preset.desc}</span>
                  </div>
                  <PocketSwitch
                    checked={Boolean(selectedPresets[preset.id])}
                    onCheckedChange={() => togglePreset(preset.id)}
                    label={preset.title}
                  />
                </div>
              ))}
            </div>
          </div>

          <div className="v3-inset-section">
            <div className="v3-inset-section-head">
              <span className="v3-inset-section-label">会话连续性</span>
            </div>
            <div className="v3-inset-group">
              <div className="v3-inset-row">
                <span className="v3-inset-row-icon"><RefreshCw size={14} /></span>
                <div className="v3-inset-row-body">
                  <span className="v3-inset-row-title">网络闪断后自动续跑</span>
                  <span className="v3-inset-row-sub">临时网络波动自动重试，额度或认证异常立刻停下</span>
                </div>
                <PocketSwitch
                  checked={autoResumeOn}
                  onCheckedChange={setAutoResumeOn}
                  label="网络闪断后自动续跑"
                />
              </div>
              <div className="v3-inset-row">
                <span className="v3-inset-row-icon"><Clock size={14} /></span>
                <div className="v3-inset-row-body">
                  <span className="v3-inset-row-title">点开休眠会话自动唤醒</span>
                  <span className="v3-inset-row-sub">重启后历史对话完整保留，点击或发消息无缝接续</span>
                </div>
                <PocketSwitch
                  checked={autoWakeSleeping}
                  onCheckedChange={setAutoWakeSleeping}
                  label="点开休眠会话自动唤醒"
                />
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="v3-onboarding-footer">
        <PocketButton variant="ghost" onClick={onClose}>
          稍后再说
        </PocketButton>
        <div className="row" style={{ gap: 8 }}>
          {step === 1 ? (
            <PocketButton variant="soft" onClick={() => setStep(2)}>
              <span>下一步：日常习惯</span>
            </PocketButton>
          ) : (
            <PocketButton variant="ghost" onClick={() => setStep(1)}>
              <span>上一步</span>
            </PocketButton>
          )}
          <PocketButton
            variant="primary"
            disabled={saving}
            data-testid="assistant-onboarding-apply-btn"
            onClick={() => void handleApply()}
          >
            <Check size={14} />
            <span>{saving ? "正在应用…" : "保存并开始"}</span>
          </PocketButton>
        </div>
      </div>
    </div>
  );
}

interface SocialPlatformSpec {
  id: SocialBrandId;
  kind: AssistantConnectorConfig["kind"];
  name: string;
  tagline: string;
  qrPlatform?: SocialQrPlatform;
  qrHint?: string;
  portalUrl?: string;
  portalLabel?: string;
  endpointLabel: string;
  endpointPlaceholder: string;
  steps: readonly string[];
}

const SOCIAL_PLATFORMS: readonly SocialPlatformSpec[] = [
  {
    id: "wechat",
    kind: "wechat",
    name: "微信",
    tagline: "扫码一键接入，长轮询双向私聊与提醒",
    qrPlatform: "wechat",
    qrHint: "打开手机微信扫一扫，确认后自动绑定并开启长轮询。",
    endpointLabel: "微信 iLink 地址（可选）",
    endpointPlaceholder: "https://ilinkai.weixin.qq.com",
    steps: ["推荐直接使用上方扫码接入自动下发凭证", "若手动接入，请填入 Bot Token 与 iLink 服务地址", "保存后点击测试，未认主时发送认主口令即可绑定"],
  },
  {
    id: "feishu",
    kind: "feishu",
    name: "飞书 / Lark",
    tagline: "扫码一键初始化机器人，双向长连接私聊与群 @",
    qrPlatform: "feishu",
    qrHint: "用手机飞书或 Lark 扫一扫，确认创建机器人后自动接入。",
    portalUrl: "https://open.feishu.cn/app",
    portalLabel: "打开飞书开放平台",
    endpointLabel: "Webhook / 机器人地址",
    endpointPlaceholder: "https://open.feishu.cn/open-apis/bot/v2/hook/...",
    steps: ["在飞书开放平台或群设置中创建自定义机器人 / 自建应用", "复制机器人凭证粘贴到下方", "保存并点击测试，确认机器人可正常收发"],
  },
  {
    id: "qq",
    kind: "qq",
    name: "QQ",
    tagline: "扫码一键绑定 QQ 机器人，双向长连接私聊与群聊",
    qrPlatform: "qq",
    qrHint: "用手机 QQ 扫一扫，按提示确认创建并绑定 QQ 机器人后自动接入。",
    portalUrl: "https://q.qq.com/",
    portalLabel: "打开 QQ 开放平台",
    endpointLabel: "QQ 机器人 AppID",
    endpointPlaceholder: "输入 QQ 开放平台机器人 AppID",
    steps: ["推荐直接使用上方扫码一键创建并绑定 QQ 机器人", "若手动接入，请在 QQ 开放平台复制 AppID 与 AppSecret", "保存并点击测试，自动建立双向长连接"],
  },
  {
    id: "wecom",
    kind: "wecom",
    name: "企业微信",
    tagline: "扫码创建智能机器人，长连接同步工作群与私聊",
    qrPlatform: "wecom",
    qrHint: "用企业微信扫一扫，确认创建智能机器人后自动接入。",
    portalUrl: "https://work.weixin.qq.com/",
    portalLabel: "打开企业微信管理台",
    endpointLabel: "智能机器人 Bot ID",
    endpointPlaceholder: "输入企业微信智能机器人 Bot ID",
    steps: ["推荐直接使用上方扫码一键创建企业微信智能机器人", "若手动接入，请填入智能机器人 Bot ID 与 Secret", "保存后自动发起长连接认证探活"],
  },
  {
    id: "dingtalk",
    kind: "dingtalk",
    name: "钉钉",
    tagline: "扫码初始化机器人，Stream 长连接群内 @ 与私聊",
    qrPlatform: "dingtalk",
    qrHint: "用手机钉钉扫一扫，确认初始化机器人后自动接入。",
    portalUrl: "https://open-dev.dingtalk.com/",
    portalLabel: "打开钉钉开放平台",
    endpointLabel: "钉钉应用 Client ID",
    endpointPlaceholder: "输入钉钉机器人应用 Client ID",
    steps: ["推荐直接使用上方扫码一键创建钉钉机器人应用", "若手动接入，请填入应用的 Client ID 与 Client Secret", "保存后自动开启 Stream 模式双向收发"],
  },
  {
    id: "telegram",
    kind: "telegram",
    name: "Telegram",
    tagline: "填入 Bot Token，无需公网地址直接对话",
    portalUrl: "https://t.me/BotFather",
    portalLabel: "前往 @BotFather",
    endpointLabel: "Bot Token 或网关地址",
    endpointPlaceholder: "https://api.telegram.org/bot<TOKEN>/...",
    steps: ["在 Telegram 打开 @BotFather 发送 /newbot 创建机器人", "复制 Bot Token 或桥接地址填入下方", "保存后点击测试，给机器人发一条消息即可开始"],
  },
  {
    id: "slack",
    kind: "slack",
    name: "Slack",
    tagline: "绑定频道机器人或 Webhook 接收提醒",
    portalUrl: "https://api.slack.com/apps",
    portalLabel: "打开 Slack Apps",
    endpointLabel: "Incoming Webhook 地址",
    endpointPlaceholder: "https://hooks.slack.com/services/...",
    steps: ["在 Slack Apps 创建应用并启用 Incoming Webhooks", "复制目标频道的 Webhook URL 粘贴到下方", "保存并点击测试验证消息投递"],
  },
  {
    id: "discord",
    kind: "discord",
    name: "Discord",
    tagline: "同步频道讨论与任务进度摘要",
    portalUrl: "https://discord.com/developers/applications",
    portalLabel: "打开 Discord 开发者平台",
    endpointLabel: "频道 Webhook 地址",
    endpointPlaceholder: "https://discord.com/api/webhooks/...",
    steps: ["在频道设置 → 整合中创建 Webhook", "复制 Webhook URL 粘贴到下方", "保存并点击测试确认通知送达"],
  },
  {
    id: "email",
    kind: "email",
    name: "电子邮件",
    tagline: "汇总重要邮件并提醒待回复线程",
    endpointLabel: "转发邮箱或入站地址",
    endpointPlaceholder: "inbox@example.com",
    steps: ["填入用于转发摘要或接收通知的邮箱地址", "可在备注里写明重点关注的发件人或主题", "保存后即可纳入每日摘要与提醒"],
  },
  {
    id: "webhook",
    kind: "webhook",
    name: "自定义 Webhook",
    tagline: "对接内部告警或自建消息接口",
    endpointLabel: "HTTPS 回调地址",
    endpointPlaceholder: "https://...",
    steps: ["填入接收 POST 推送的 HTTPS 地址", "按需填写备注说明用途", "保存后点击测试验证接口可达"],
  },
];

const EXTRA_SERVICE_SPECS: readonly SocialPlatformSpec[] = [
  { id: "github", kind: "github", name: "GitHub", tagline: "一键授权访问仓库、PR 与 Issue", endpointLabel: "", endpointPlaceholder: "", steps: [] },
  { id: "calendar", kind: "calendar", name: "日历", tagline: "粘贴日历订阅链接，自动读取近期日程", endpointLabel: "", endpointPlaceholder: "", steps: [] },
  { id: "rss", kind: "rss", name: "RSS 订阅", tagline: "输入网站首页或订阅地址自动识别接入", endpointLabel: "", endpointPlaceholder: "", steps: [] },
  { id: "custom_api", kind: "custom_api", name: "自定义接口", tagline: "自动探测服务入口并安全保存访问凭据", endpointLabel: "", endpointPlaceholder: "", steps: [] },
];

function findServiceSpec(brand: SocialBrandId): SocialPlatformSpec {
  return SOCIAL_PLATFORMS.find((p) => p.id === brand)
    ?? EXTRA_SERVICE_SPECS.find((p) => p.id === brand)
    ?? SOCIAL_PLATFORMS[SOCIAL_PLATFORMS.length - 1]!;
}

function brandForConnector(c: AssistantConnectorConfig): SocialBrandId {
  const lbl = (c.label || "").toLowerCase();
  const ep = (c.endpoint || "").toLowerCase();
  if (c.kind === "wecom" || lbl.includes("企业微信") || ep.startsWith("wecom://") || ep.includes("qyapi.weixin.qq.com")) return "wecom";
  if (c.kind === "dingtalk" || lbl.includes("钉钉") || ep.startsWith("dingtalk://") || ep.includes("dingtalk.com")) return "dingtalk";
  if (c.kind === "wechat") return "wechat";
  if (c.kind === "feishu") return "feishu";
  if (c.kind === "qq") return "qq";
  if (c.kind === "telegram") return "telegram";
  if (c.kind === "slack") return "slack";
  if (c.kind === "discord") return "discord";
  if (c.kind === "email") return "email";
  if (c.kind === "github") return "github";
  if (c.kind === "calendar") return "calendar";
  if (c.kind === "rss") return "rss";
  if (c.kind === "custom_api") return "custom_api";
  return "webhook";
}

function connectorMatchesSpec(c: AssistantConnectorConfig, spec: SocialPlatformSpec): boolean {
  return brandForConnector(c) === spec.id;
}

const FEISHU_PERMISSIONS_IMPORT_JSON = JSON.stringify(
  {
    scopes: {
      tenant: [
        "im:message",
        "im:message.group_msg",
        "im:message:send_as_bot",
        "im:message:update",
        "im:message.p2p_msg:readonly",
        "im:message.group_at_msg:readonly",
        "im:message:readonly",
        "im:message.reactions:write_only",
        "im:resource",
        "im:chat:read",
        "im:chat:readonly",
        "im:chat.members:read",
        "im:chat.members:bot_access",
      ],
      user: [],
    },
  },
  null,
  2,
);

function socialLiveBadge(c: AssistantConnectorConfig): {
  tone: "mint" | "sky" | "warn" | "blush" | "neutral";
  label: string;
} {
  if (!c.enabled || c.liveState === "paused") return { tone: "neutral", label: "已暂停" };
  const brand = brandForConnector(c);
  const isManagedBridge = brand === "feishu" || brand === "wechat" || brand === "qq" || brand === "wecom" || brand === "dingtalk";
  if (!isManagedBridge) return { tone: "mint", label: "已启用" };
  switch (c.liveState as string | undefined) {
    case "connected":
      if (c.ownerPaired === false) {
        return { tone: "warn", label: brand === "feishu" ? "待发配对码" : "待认主" };
      }
      if (c.ownerPaired === true) {
        return { tone: "mint", label: brand === "wechat" ? "长轮询在线 · 已认主" : "长连接在线 · 已认主" };
      }
      return { tone: "mint", label: brand === "wechat" ? "长轮询在线" : "长连接在线" };
    case "needs_pairing":
    case "awaiting_owner":
      return { tone: "warn", label: brand === "feishu" ? "待发配对码" : "待认主" };
    case "expired":
      return { tone: "blush", label: "已过期需重扫" };
    case "needs_credentials":
      return { tone: "warn", label: "需补全密钥" };
    case "connecting":
    case "reconnecting":
      return { tone: "sky", label: "连接中" };
    case "failed":
      return { tone: "blush", label: "连接异常" };
    default:
      // Never falsely render green "已启用" for a managed 5-IM connector whose liveState is missing
      // (e.g. legacy pre-sealed records awaiting re-scan).
      return { tone: "warn", label: "待重扫接入" };
  }
}

export function AssistantSocialAccountsSpace() {
  const toast = useToast();
  const cfg = assistantConfigStore.use(s => s.config);
  const loading = assistantConfigStore.use(s => s.loading);
  const [selectedBrand, setSelectedBrand] = useState<SocialBrandId | null>(null);
  const [setupMode, setSetupMode] = useState<"qr" | "manual">("qr");
  const [connLabel, setConnLabel] = useState("");
  const [feishuRegion, setFeishuRegion] = useState<"feishu" | "lark">("feishu");
  const [feishuAppId, setFeishuAppId] = useState("");
  const [feishuAppSecret, setFeishuAppSecret] = useState("");
  const [feishuTargetId, setFeishuTargetId] = useState<string | undefined>(undefined);
  const [manualIdField, setManualIdField] = useState("");
  const [manualSecretField, setManualSecretField] = useState("");
  const [manualExtraField, setManualExtraField] = useState("");
  const [manualTargetId, setManualTargetId] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [qrAttempt, setQrAttempt] = useState<SocialProvisionAttemptView | null>(null);
  const [qrImageUrl, setQrImageUrl] = useState<string | null>(null);
  const [qrStarting, setQrStarting] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);
  const [qrCompletingDemo, setQrCompletingDemo] = useState(false);
  const activeAttemptIdRef = useRef<string | null>(null);
  const startSeqRef = useRef(0);
  const qrReturnTimerRef = useRef<number | null>(null);

  const allConnectors = cfg?.connectors ?? [];
  const socialConnectors = allConnectors;
  const activeSpec = selectedBrand ? findServiceSpec(selectedBrand) : null;
  const activePlatformConns = activeSpec ? socialConnectors.filter((c) => connectorMatchesSpec(c, activeSpec)) : [];
  const qrComplete = isSocialProvisionCompleteStatus(qrAttempt?.status);

  const clearQrAutoReturnTimer = useCallback(() => {
    if (qrReturnTimerRef.current !== null) {
      window.clearTimeout(qrReturnTimerRef.current);
      qrReturnTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    activeAttemptIdRef.current = qrAttempt?.id && !isSocialProvisionCompleteStatus(qrAttempt.status) ? qrAttempt.id : null;
  }, [qrAttempt?.id, qrAttempt?.status]);

  const stopActiveQr = useCallback(() => {
    clearQrAutoReturnTimer();
    startSeqRef.current += 1;
    if (activeAttemptIdRef.current) {
      void cancelSocialProvision(activeAttemptIdRef.current);
      activeAttemptIdRef.current = null;
    }
    setQrAttempt(null);
    setQrImageUrl(null);
    setQrError(null);
    setQrCompletingDemo(false);
  }, [clearQrAutoReturnTimer]);

  const startQrFor = useCallback(async (platform: SocialQrPlatform) => {
    stopActiveQr();
    const seq = ++startSeqRef.current;
    setQrStarting(true);
    setQrError(null);
    try {
      const attempt = await startSocialProvision(platform);
      if (startSeqRef.current !== seq) {
        void cancelSocialProvision(attempt.id);
        return;
      }
      activeAttemptIdRef.current = attempt.id;
      setQrAttempt(attempt);
      if (attempt.status === "failed" && attempt.error) {
        setQrError(attempt.error);
      }
    } catch (e) {
      if (startSeqRef.current !== seq) return;
      const msg = assistantActionError(e, "暂时无法生成二维码，可重试或切换到手动填凭证");
      setQrError(msg);
      setQrAttempt(null);
    } finally {
      if (startSeqRef.current === seq) {
        setQrStarting(false);
      }
    }
  }, [stopActiveQr]);

  useEffect(() => {
    const url = qrAttempt?.qrUrl;
    if (!url) {
      setQrImageUrl(null);
      return;
    }
    let alive = true;
    void import("qrcode")
      .then(({ default: QRCode }) => QRCode.toDataURL(url, { width: 220, margin: 2, errorCorrectionLevel: "M" }))
      .then((dataUrl) => {
        if (alive) setQrImageUrl(dataUrl);
      })
      .catch(() => {
        if (alive) {
          setQrImageUrl(null);
          setQrError("二维码渲染失败，请刷新重试或改用手动填凭证");
        }
      });
    return () => {
      alive = false;
    };
  }, [qrAttempt?.qrUrl]);

  useEffect(() => {
    const id = qrAttempt?.id;
    const status = qrAttempt?.status;
    if (!id || !status) return;
    if (
      status !== "starting" &&
      status !== "pending" &&
      status !== "scanned" &&
      status !== "slow_down" &&
      status !== "saving"
    ) return;
    let alive = true;
    let consecutiveErrs = 0;
    const runPoll = () => {
      void pollSocialProvision(id)
        .then((next) => {
          if (!alive || activeAttemptIdRef.current !== id) return;
          consecutiveErrs = 0;
          setQrAttempt(next);
          if (next.status === "failed" && next.error) {
            setQrError(next.error);
          } else if (next.status !== "expired") {
            setQrError(null);
          }
          if (isSocialProvisionCompleteStatus(next.status)) {
            activeAttemptIdRef.current = null;
            toast(`已接入「${next.connectorLabel || "连接"}」`);
            void loadAssistantConfig();
          }
        })
        .catch((err) => {
          if (!alive || activeAttemptIdRef.current !== id) return;
          consecutiveErrs += 1;
          if (consecutiveErrs >= 3) {
            setQrError(assistantActionError(err, "扫码状态同步中断，请刷新二维码或改用手动凭证"));
          }
        });
    };
    const intervalMs = status === "starting" || status === "saving" ? 600 : status === "slow_down" ? 4000 : 1800;
    const timer = window.setInterval(runPoll, intervalMs);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [qrAttempt?.id, qrAttempt?.status, toast]);

  const leavePlatform = useCallback(() => {
    stopActiveQr();
    setFeishuAppSecret("");
    setManualSecretField("");
    setSelectedBrand(null);
  }, [stopActiveQr]);

  const leavePlatformRef = useRef(leavePlatform);
  leavePlatformRef.current = leavePlatform;

  useEffect(() => {
    clearQrAutoReturnTimer();
    if (!selectedBrand || !qrComplete) return;
    qrReturnTimerRef.current = window.setTimeout(() => {
      qrReturnTimerRef.current = null;
      void loadAssistantConfig();
      leavePlatformRef.current();
    }, QR_COMPLETE_AUTO_RETURN_MS);
    return () => {
      if (qrReturnTimerRef.current !== null) {
        window.clearTimeout(qrReturnTimerRef.current);
        qrReturnTimerRef.current = null;
      }
    };
  }, [qrComplete, selectedBrand]);

  useEffect(() => {
    return () => {
      if (qrReturnTimerRef.current !== null) {
        window.clearTimeout(qrReturnTimerRef.current);
        qrReturnTimerRef.current = null;
      }
      if (activeAttemptIdRef.current) {
        void cancelSocialProvision(activeAttemptIdRef.current);
      }
    };
  }, []);

  const openPlatform = (spec: SocialPlatformSpec, preferredMode?: "qr" | "manual") => {
    stopActiveQr();
    setSelectedBrand(spec.id);
    setConnLabel(spec.name);
    setFeishuRegion("feishu");
    setFeishuAppId("");
    setFeishuAppSecret("");
    setFeishuTargetId(undefined);
    setManualIdField("");
    setManualSecretField("");
    setManualExtraField("");
    setManualTargetId(undefined);
    if (spec.qrPlatform && preferredMode !== "manual") {
      setSetupMode("qr");
      void startQrFor(spec.qrPlatform);
    } else {
      setSetupMode("manual");
    }
  };

  const switchSetupMode = (mode: "qr" | "manual") => {
    setSetupMode(mode);
    if (mode === "qr" && activeSpec?.qrPlatform) {
      if (!qrAttempt || qrAttempt.platform !== activeSpec.qrPlatform || qrAttempt.status === "failed" || qrAttempt.status === "expired") {
        void startQrFor(activeSpec.qrPlatform);
      }
    } else {
      stopActiveQr();
    }
  };

  const handleCompleteDemoQr = async () => {
    const attemptId = qrAttempt?.id;
    if (!attemptId || qrCompletingDemo) return;
    const seq = startSeqRef.current;
    setQrCompletingDemo(true);
    try {
      const next = await completeDemoSocialProvision(attemptId);
      if (startSeqRef.current !== seq || activeAttemptIdRef.current !== attemptId) return;
      if (next) {
        if (isSocialProvisionCompleteStatus(next.status)) {
          activeAttemptIdRef.current = null;
          void loadAssistantConfig();
        }
        setQrAttempt(next);
        toast(`已接入「${next.connectorLabel || "连接"}」（演示模式）`);
      }
    } finally {
      if (startSeqRef.current === seq) {
        setQrCompletingDemo(false);
      }
    }
  };

  const handleSaveConnectors = async (next: AssistantConnectorConfig[], msg: string) => {
    if (!cfg || saving) return false;
    setSaving(true);
    try {
      const saved = await saveAssistantConfig({ rev: cfg.rev, connectors: next });
      if (saved.connectors?.length !== next.length || next.some(c => !saved.connectors?.some(x => x.id === c.id && x.enabled === c.enabled))) {
        toast("未能确认是否保存，请重新读取连接", true);
        return false;
      }
      toast(msg);
      return true;
    } catch (e) {
      toast(assistantActionError(e, "保存连接失败"), true);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleConnectFeishuManual = async () => {
    if (saving || !cfg) return;
    const appId = feishuAppId.trim();
    const appSecret = feishuAppSecret.trim();
    if (!appId || !appSecret) {
      toast("请填写完整的 App ID 和 App Secret", true);
      return;
    }
    setSaving(true);
    try {
      const res = await connectFeishuManual({
        appId,
        appSecret,
        region: feishuRegion,
        label: connLabel.trim() || undefined,
        connectorId: feishuTargetId,
      });
      setFeishuAppSecret("");
      setFeishuTargetId(undefined);
      toast(
        res.connector.ownerPaired
          ? `已接入「${res.connector.label}」，长连接已启动`
          : `凭证验证通过，请把配对码发给飞书机器人完成绑定`,
      );
    } catch (e) {
      toast(assistantActionError(e, "验证飞书凭证失败，请核对 App ID 与 App Secret"), true);
    } finally {
      setSaving(false);
    }
  };

  const handleConnectPlatformManual = async (platform: "qq" | "wechat" | "wecom" | "dingtalk") => {
    if (saving || !cfg) return;
    const primary = manualIdField.trim();
    const secret = manualSecretField.trim();
    const extra = manualExtraField.trim();
    if (platform === "wechat") {
      if (!secret) {
        toast("请填写微信机器人 Bot Token", true);
        return;
      }
    } else if (!primary || !secret) {
      toast("请填写完整的机器人标识与密钥", true);
      return;
    }
    setSaving(true);
    try {
      const res = await connectSocialManual(
        platform === "qq"
          ? {
              platform: "qq",
              appId: primary,
              appSecret: secret,
              ...(extra ? { ownerOpenId: extra } : {}),
              label: connLabel.trim() || undefined,
              connectorId: manualTargetId,
            }
          : platform === "wechat"
            ? {
                platform: "wechat",
                botToken: secret,
                ...(primary ? { baseUrl: primary } : {}),
                ...(extra ? { ownerIlinkId: extra } : {}),
                label: connLabel.trim() || undefined,
                connectorId: manualTargetId,
              }
            : platform === "wecom"
              ? {
                  platform: "wecom",
                  botId: primary,
                  secret,
                  label: connLabel.trim() || undefined,
                  connectorId: manualTargetId,
                }
              : {
                  platform: "dingtalk",
                  clientId: primary,
                  clientSecret: secret,
                  label: connLabel.trim() || undefined,
                  connectorId: manualTargetId,
                },
      );
      setManualSecretField("");
      setManualTargetId(undefined);
      toast(
        res.connector.ownerPaired
          ? `已接入「${res.connector.label}」，双向通道已启动`
          : `凭证验证通过，请把认主配对码发给机器人完成绑定`,
      );
    } catch (e) {
      toast(assistantActionError(e, "验证机器人凭证失败，请核对后重试"), true);
    } finally {
      setSaving(false);
    }
  };

  const handleCopyText = (text: string, okMsg: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => toast(okMsg),
        () => toast("复制失败，请手动选中复制", true),
      );
    } else {
      toast("请手动选中复制");
    }
  };

  const handleTestConnector = async (c: AssistantConnectorConfig) => {
    setTestingId(c.id);
    try {
      const res = await testAssistantConnector({ id: c.id, kind: c.kind, label: c.label, endpoint: c.endpoint });
      setTestResults((prev) => ({ ...prev, [c.id]: { ok: res.ok, message: res.message } }));
      toast(res.message, !res.ok);
    } finally {
      setTestingId(null);
    }
  };

  if (activeSpec) {
    return (
      <div className="v3-asst-inline-page" data-testid="assistant-connector-space">
      <div className="stack" style={{ gap: 12 }} data-testid="social-platform-detail">
        <div className="v3-social-detail-head">
          <button
            type="button"
            className="v3-social-detail-back"
            data-testid="social-detail-back"
            onClick={leavePlatform}
          >
            <ArrowLeft size={13} />
            <span>所有平台</span>
          </button>
          {activeSpec.portalUrl ? (
            <a
              className="v3-social-portal-link"
              href={activeSpec.portalUrl}
              target="_blank"
              rel="noreferrer"
            >
              <span>{activeSpec.portalLabel || "打开官方后台"}</span>
              <ExternalLink size={11} />
            </a>
          ) : null}
        </div>

        <div className="v3-social-detail-hero">
          <SocialBrandIcon brand={activeSpec.id} size={36} />
          <div>
            <strong>{activeSpec.name}</strong>
            <span>{activeSpec.tagline}</span>
          </div>
        </div>

        {activePlatformConns.length > 0 ? (
          <div className="stack" style={{ gap: 8 }}>
            <span className="v3-social-section-label">已接入账号</span>
            {activePlatformConns.map((c) => {
              const result = testResults[c.id];
              const brand = brandForConnector(c);
              const badge = socialLiveBadge(c);
              const isBridge = brand === "feishu" || brand === "wechat" || brand === "qq" || brand === "wecom" || brand === "dingtalk";
              const statusSub =
                result
                  ? result.message
                  : isBridge && c.liveState === "connected"
                    ? brand === "wechat"
                      ? "长轮询在线，可直接私聊收发消息"
                      : `${c.botName ? `${c.botName} · ` : ""}长连接在线，可直接私聊或在群里 @ 机器人`
                    : isBridge && c.liveError
                      ? c.liveError
                      : (c.note || c.accountHint || (c.endpoint ? "已填写连接地址" : "等待消息"));
              return (
                <div key={c.id} className="stack" style={{ gap: 6 }}>
                  <div className="v3-asst-preset-row">
                    <div className="v3-asst-preset-meta">
                      <div className="row" style={{ gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <strong>{c.label}</strong>
                        <PocketBadge tone={badge.tone} data-testid={`social-live-badge-${brand}`}>{badge.label}</PocketBadge>
                      </div>
                      <span className="faint mono">{statusSub}</span>
                    </div>
                    <div className="row" style={{ gap: 6, alignItems: "center" }}>
                      {activeSpec.qrPlatform &&
                      (c.liveState === "expired" ||
                        c.liveState === "needs_credentials" ||
                        c.liveState === "failed" ||
                        (isBridge && !c.liveState)) ? (
                        <PocketButton
                          size="sm"
                          variant="soft"
                          data-testid={c.liveState === "expired" ? "social-rescan-expired-btn" : "social-rescan-btn"}
                          onClick={() => {
                            setSetupMode("qr");
                            void startQrFor(activeSpec.qrPlatform!);
                          }}
                        >
                          <span>重新扫码接入</span>
                        </PocketButton>
                      ) : null}
                      {c.liveState === "needs_credentials" && isBridge ? (
                        <PocketButton
                          size="sm"
                          variant="soft"
                          data-testid={brand === "feishu" ? "social-feishu-fill-secret-btn" : "social-fill-secret-btn"}
                          onClick={() => {
                            if (brand === "feishu") {
                              setFeishuTargetId(c.id);
                              setFeishuRegion(c.region === "lark" ? "lark" : "feishu");
                              setFeishuAppId(c.accountHint || "");
                            } else {
                              setManualTargetId(c.id);
                              setManualIdField(brand === "wechat" ? (c.endpoint || "") : (c.accountHint || ""));
                            }
                            setConnLabel(c.label);
                            switchSetupMode("manual");
                          }}
                        >
                          <span>补密钥</span>
                        </PocketButton>
                      ) : null}
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        data-testid={`social-test-btn-${c.id}`}
                        disabled={testingId === c.id}
                        onClick={() => void handleTestConnector(c)}
                      >
                        {testingId === c.id ? <Loader2 size={12} className="pk-spin" /> : null}
                        <span>测试</span>
                      </PocketButton>
                      <PocketSwitch
                        disabled={saving}
                        checked={c.enabled}
                        label={c.label}
                        onCheckedChange={(checked) =>
                          void handleSaveConnectors(
                            allConnectors.map((x) => (x.id === c.id ? { ...x, enabled: checked } : x)),
                            `${c.label} 已${checked ? "启用" : "暂停"}`,
                          )
                        }
                      />
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        aria-label={`移除${c.label}`}
                        disabled={saving}
                        onClick={() =>
                          void handleSaveConnectors(
                            allConnectors.filter((x) => x.id !== c.id),
                            `已移除「${c.label}」`,
                          )
                        }
                      >
                        <Trash2 size={13} />
                      </PocketButton>
                    </div>
                  </div>
                  {isBridge && c.pairingCode && !c.ownerPaired ? (
                    brand === "feishu" ? (
                      <div
                        className="v3-social-guide-box"
                        data-testid="social-feishu-pairing-box"
                        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                      >
                        <div className="stack" style={{ gap: 2 }}>
                          <strong>主人认主配对码：<span className="mono">{c.pairingCode}</span></strong>
                          <span className="faint">打开{activeSpec.name}给机器人私聊发送这个配对码，收到回复即完成绑定。</span>
                        </div>
                        <PocketButton
                          size="sm"
                          variant="soft"
                          onClick={() => handleCopyText(c.pairingCode!, "已复制配对码")}
                        >
                          <Copy size={12} />
                          <span>复制</span>
                        </PocketButton>
                      </div>
                    ) : (
                      <div
                        className="v3-social-guide-box"
                        data-testid="social-pairing-box"
                        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                      >
                        <div className="stack" style={{ gap: 2 }}>
                          <strong>主人认主配对码：<span className="mono">{c.pairingCode}</span></strong>
                          <span className="faint">打开{activeSpec.name}给机器人私聊发送这个配对码，收到回复即完成绑定。</span>
                        </div>
                        <PocketButton
                          size="sm"
                          variant="soft"
                          onClick={() => handleCopyText(c.pairingCode!, "已复制配对码")}
                        >
                          <Copy size={12} />
                          <span>复制</span>
                        </PocketButton>
                      </div>
                    )
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {activeSpec.qrPlatform ? (
          <div className="v3-social-mode-tabs" role="tablist" aria-label="接入方式">
            <button
              type="button"
              role="tab"
              aria-selected={setupMode === "qr"}
              data-testid="social-mode-qr"
              className={`v3-social-mode-tab${setupMode === "qr" ? " is-active" : ""}`}
              onClick={() => switchSetupMode("qr")}
            >
              <QrCode size={14} />
              <span>扫码快速初始化</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={setupMode === "manual"}
              data-testid="social-mode-manual"
              className={`v3-social-mode-tab${setupMode === "manual" ? " is-active" : ""}`}
              onClick={() => switchSetupMode("manual")}
            >
              <KeyRound size={14} />
              <span>手动填凭证</span>
            </button>
          </div>
        ) : null}

        {activeSpec.qrPlatform && setupMode === "qr" ? (
          <div className="v3-social-qr-center" data-testid="social-qr-provision-stage">
            <div className="v3-social-qr-frame">
              {qrComplete ? (
                <div className="v3-social-qr-placeholder is-ok" data-testid="social-qr-completed-banner">
                  <Check size={28} />
                  <span>已接入</span>
                </div>
              ) : qrImageUrl ? (
                <img src={qrImageUrl} alt={`${activeSpec.name}扫码二维码`} width={184} height={184} />
              ) : qrAttempt?.status === "saving" ? (
                <div className="v3-social-qr-placeholder">
                  <Loader2 size={20} className="pk-spin" />
                  <span>正在保存连接…</span>
                </div>
              ) : qrError || qrAttempt?.status === "failed" || qrAttempt?.status === "expired" ? (
                <div className="v3-social-qr-placeholder is-err">
                  <span>{qrError || qrAttempt?.error || "二维码已失效"}</span>
                </div>
              ) : (
                <div className="v3-social-qr-placeholder">
                  <Loader2 size={20} className="pk-spin" />
                  <span>正在申请二维码…</span>
                </div>
              )}
            </div>
            <p className="v3-social-qr-instr">
              {qrComplete ? `已接入 ${activeSpec.name}，正在返回连接列表…` : (activeSpec.qrHint || qrAttempt?.instruction)}
            </p>
            <span className="faint" style={{ fontSize: 12 }}>
              {qrComplete
                ? "返回后可随时点击「管理」查看状态或测试连接"
                : (qrError || qrAttempt?.statusText || (qrStarting ? "正在连接平台…" : "等待扫码"))}
            </span>
            {qrAttempt?.hint && (qrError || qrAttempt.status === "failed" || qrAttempt.status === "expired") ? (
              <span className="faint" style={{ fontSize: 11.5, textAlign: "center", maxWidth: 280 }} data-testid="social-qr-hint">
                {qrAttempt.hint}
              </span>
            ) : null}
            {qrAttempt?.referenceId && (qrError || qrAttempt.status === "failed" || qrAttempt.status === "expired") ? (
              <details className="faint" style={{ fontSize: 11, maxWidth: 280 }} data-testid="social-qr-diagnostics">
                <summary style={{ cursor: "pointer", textAlign: "center" }}>查看诊断信息</summary>
                <div className="mono" style={{ marginTop: 4, lineHeight: 1.5, wordBreak: "break-all" }}>
                  <div>参考号：{qrAttempt.referenceId}</div>
                  {qrAttempt.stage ? <div>阶段：{qrAttempt.stage}</div> : null}
                  {qrAttempt.errorCode ? <div>错误码：{qrAttempt.errorCode}</div> : null}
                  {qrAttempt.httpStatus ? <div>HTTP：{qrAttempt.httpStatus}</div> : null}
                </div>
              </details>
            ) : null}
            <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
              {qrComplete ? (
                <PocketButton
                  size="sm"
                  variant="primary"
                  data-testid="social-qr-return-now"
                  onClick={() => {
                    clearQrAutoReturnTimer();
                    void loadAssistantConfig();
                    leavePlatform();
                  }}
                >
                  <ArrowLeft size={12} />
                  <span>立即返回</span>
                </PocketButton>
              ) : (
                <>
                  {qrAttempt?.demoMode ? (
                    <PocketButton
                      size="sm"
                      variant="primary"
                      data-testid="social-qr-demo-confirm"
                      disabled={qrCompletingDemo}
                      onClick={() => void handleCompleteDemoQr()}
                    >
                      <Check size={12} />
                      <span>{qrCompletingDemo ? "接入中…" : "模拟扫码确认"}</span>
                    </PocketButton>
                  ) : null}
                  <PocketButton
                    size="sm"
                    variant="soft"
                    data-testid="social-qr-refresh"
                    disabled={qrStarting}
                    onClick={() => void startQrFor(activeSpec.qrPlatform!)}
                  >
                    <RefreshCw size={12} />
                    <span>{qrStarting ? "申请中…" : "刷新二维码"}</span>
                  </PocketButton>
                </>
              )}
            </div>
          </div>
        ) : activeSpec.id === "feishu" ? (
          <div className="v3-asst-conn-form" data-testid="social-account-inline-form">
            <div className="v3-social-guide-box">
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <strong>飞书 / Lark 双向长连接步骤</strong>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  onClick={() => handleCopyText(FEISHU_PERMISSIONS_IMPORT_JSON, "已复制权限导入 JSON")}
                >
                  <Copy size={12} />
                  <span>复制权限 JSON</span>
                </PocketButton>
              </div>
              <ol>
                <li>在飞书开放平台创建企业自建应用并开启「机器人」能力，批量导入上方权限 JSON。</li>
                <li>在「事件与回调」选择「使用长连接接收事件」，添加事件 <code className="mono">im.message.receive_v1</code> 并发布版本。</li>
                <li>填入下方 App ID 与 App Secret 保存；首次私聊发送配对码即可双向对话（扫码接入则自动完成配对）。</li>
              </ol>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <PocketButton
                size="sm"
                variant={feishuRegion === "feishu" ? "primary" : "soft"}
                onClick={() => setFeishuRegion("feishu")}
              >
                飞书中国版
              </PocketButton>
              <PocketButton
                size="sm"
                variant={feishuRegion === "lark" ? "primary" : "soft"}
                onClick={() => setFeishuRegion("lark")}
              >
                Lark 国际版
              </PocketButton>
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">显示名称（可选）</label>
              <PocketInput
                value={connLabel}
                onChange={(e) => setConnLabel(e.target.value)}
                placeholder="例如：飞书私人助理"
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">App ID</label>
              <PocketInput
                mono
                data-testid="social-feishu-appid-input"
                value={feishuAppId}
                onChange={(e) => setFeishuAppId(e.target.value)}
                placeholder="cli_xxxxxxxxxxxxxxxx"
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">App Secret（中继端加密保存，不回传）</label>
              <PocketInput
                mono
                type="password"
                data-testid="social-feishu-secret-input"
                value={feishuAppSecret}
                onChange={(e) => setFeishuAppSecret(e.target.value)}
                placeholder="输入应用的 App Secret"
              />
            </div>
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="social-feishu-connect-btn"
                disabled={saving || !cfg}
                onClick={() => void handleConnectFeishuManual()}
              >
                {saving ? "验证并连接中…" : "验证并启动长连接"}
              </PocketButton>
            </div>
          </div>
        ) : activeSpec.id === "qq" || activeSpec.id === "wechat" || activeSpec.id === "wecom" || activeSpec.id === "dingtalk" ? (
          <div className="v3-asst-conn-form" data-testid="social-account-inline-form">
            <div className="v3-social-guide-box">
              <strong>{activeSpec.name} 手动凭证接入</strong>
              <ol>
                {activeSpec.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">显示名称（可选）</label>
              <PocketInput
                value={connLabel}
                onChange={(e) => setConnLabel(e.target.value)}
                placeholder={`例如：${activeSpec.name}私人助理`}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">
                {activeSpec.id === "qq"
                  ? "App ID"
                  : activeSpec.id === "wechat"
                    ? "iLink 服务地址（可选，默认官方地址）"
                    : activeSpec.id === "wecom"
                      ? "Bot ID"
                      : "Client ID"}
              </label>
              <PocketInput
                mono
                data-testid={`social-${activeSpec.id}-id-input`}
                value={manualIdField}
                onChange={(e) => setManualIdField(e.target.value)}
                placeholder={activeSpec.endpointPlaceholder}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">
                {activeSpec.id === "qq"
                  ? "App Secret（中继端加密封存，不回传）"
                  : activeSpec.id === "wechat"
                    ? "Bot Token（中继端加密封存，不回传）"
                    : activeSpec.id === "wecom"
                      ? "Secret（中继端加密封存，不回传）"
                      : "Client Secret（中继端加密封存，不回传）"}
              </label>
              <PocketInput
                mono
                type="password"
                data-testid={`social-${activeSpec.id}-secret-input`}
                value={manualSecretField}
                onChange={(e) => setManualSecretField(e.target.value)}
                placeholder="输入对应平台机器人密钥"
              />
            </div>
            {activeSpec.id === "qq" || activeSpec.id === "wechat" ? (
              <div className="stack" style={{ gap: 4 }}>
                <label className="faint">
                  {activeSpec.id === "qq" ? "主人 QQ OpenID（可选，留空用配对码认主）" : "主人微信标识（可选，留空用认主口令绑定）"}
                </label>
                <PocketInput
                  mono
                  value={manualExtraField}
                  onChange={(e) => setManualExtraField(e.target.value)}
                  placeholder="留空时由机器人生成一次性 6 位认主配对码"
                />
              </div>
            ) : null}
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <PocketButton
                size="sm"
                variant="primary"
                data-testid={`social-${activeSpec.id}-connect-btn`}
                disabled={saving || !cfg}
                onClick={() => void handleConnectPlatformManual(activeSpec.id as "qq" | "wechat" | "wecom" | "dingtalk")}
              >
                {saving ? "验证并连接中…" : activeSpec.id === "wechat" ? "验证并启动长轮询" : "验证并启动长连接"}
              </PocketButton>
            </div>
          </div>
        ) : (
          <SettingsNonImConnectorDetail key={activeSpec.kind} kind={activeSpec.kind} name={activeSpec.name} />
        )}
      </div>
      </div>
    );
  }

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-connector-space">
      <div className="faint" style={{ fontSize: 12.5, lineHeight: 1.5 }}>
        点选下方平台即可快速接入，支持扫码自动初始化机器人或手动填写凭证。
      </div>
      {!cfg && <div className="row">
        <span className="faint">{loading ? "正在读取…" : "暂时无法读取连接"}</span>
        <PocketButton size="sm" variant="ghost" disabled={loading} onClick={async () => {
          if (!await loadAssistantConfig()) toast("暂时无法读取连接，请检查网络后重试", true);
        }}>重新加载</PocketButton>
      </div>}

      {socialConnectors.length > 0 ? (
        <div className="stack" style={{ gap: 6 }}>
          <span className="v3-social-section-label">已接入（{socialConnectors.filter((c) => c.enabled).length}）</span>
          <div className="v3-social-list">
            {socialConnectors.map((c) => {
              const brand = brandForConnector(c);
              const spec = findServiceSpec(brand);
              const badge = socialLiveBadge(c);
              return (
                <div key={c.id} className="v3-asst-preset-row">
                  <div className="row" style={{ gap: 10, alignItems: "center", minWidth: 0, flex: 1 }}>
                    <SocialBrandIcon brand={brand} size={28} />
                    <div className="v3-asst-preset-meta">
                      <div className="row" style={{ gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <strong>{c.label}</strong>
                        <PocketBadge tone={badge.tone}>{badge.label}</PocketBadge>
                      </div>
                      <span className="faint mono">{c.liveError || c.note || c.accountHint || spec.name}</span>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 6, alignItems: "center" }}>
                    {spec.qrPlatform &&
                    c.enabled &&
                    (c.liveState === "expired" ||
                      c.liveState === "needs_credentials" ||
                      c.liveState === "failed" ||
                      !c.liveState) ? (
                      <PocketButton
                        size="sm"
                        variant="soft"
                        data-testid={`social-overview-rescan-${brand}`}
                        onClick={() => openPlatform(spec)}
                      >
                        重新扫码接入
                      </PocketButton>
                    ) : null}
                    <PocketSwitch
                      disabled={saving}
                      checked={c.enabled}
                      label={c.label}
                      onCheckedChange={(checked) =>
                        void handleSaveConnectors(
                          allConnectors.map((x) => (x.id === c.id ? { ...x, enabled: checked } : x)),
                          `${c.label} 已${checked ? "启用" : "暂停"}`,
                        )
                      }
                    />
                    <PocketButton size="sm" variant="ghost" onClick={() => openPlatform(spec)}>
                      管理
                    </PocketButton>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="stack" style={{ gap: 6 }}>
        <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <span className="v3-social-section-label">选择平台</span>
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="social-account-add-btn"
            disabled={!cfg}
            onClick={() => openPlatform(SOCIAL_PLATFORMS[1]!, "manual")}
          >
            <Plus size={12} />
            <span>手动接入</span>
          </PocketButton>
        </div>
        <div className="v3-social-list" data-testid="social-platform-list">
          {SOCIAL_PLATFORMS.map((spec) => {
            const linked = socialConnectors.some((c) => c.enabled && connectorMatchesSpec(c, spec));
            return (
              <button
                key={spec.id}
                type="button"
                data-testid={`social-platform-${spec.id}`}
                className={`v3-social-platform-row${linked ? " is-linked" : ""}`}
                disabled={!cfg}
                onClick={() => openPlatform(spec)}
              >
                <SocialBrandIcon brand={spec.id} size={32} />
                <div className="v3-social-platform-meta">
                  <span className="v3-social-platform-name">{spec.name}</span>
                  <span className="v3-social-platform-sub">{spec.tagline}</span>
                </div>
                <span className="v3-social-platform-right">
                  <span>{linked ? "已接入" : spec.qrPlatform ? "扫码接入" : "一键接入"}</span>
                  <ChevronRight size={14} />
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <SettingsQuickServiceStrip disabled={!cfg} />
    </div>
  );
}

export function AssistantConnectorSpace(_props?: { openSources?: () => void }) {
  return <AssistantSocialAccountsSpace />;
}

export function AssistantPresets({ onSchedule }: { onSchedule?: () => void }) {
  const toast = useToast();
  const tasks = taskBoardStore.use(s => s.tasks);
  const [seedingId, setSeedingId] = useState<string | null>(null);

  function disablePreset(id: string) {
    deleteTaskCard(id);
    toast("已停用并从日历移除");
  }

  async function enablePreset(id: PresetAutomationItem["id"]) {
    setSeedingId(id);
    try {
      const result = await applyAssistantOnboarding({ presets: [id] });
      if (activePresetTask(taskBoardStore.get().tasks, id)) toast(result.seededTasks ? "已添加到日历" : "日历中已有此任务");
      else toast("正在等待日历同步");
    } catch (e) {
      toast(assistantActionError(e, "暂时无法开启提醒"), true);
    } finally {
      setSeedingId(null);
    }
  }

  return (
    <PocketCard>
      <div className="stack" style={{ gap: 10 }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="v3-asst-card-title"><Calendar size={15} /><strong>定时与主动提醒</strong></div>
          {onSchedule && <PocketButton size="sm" variant="ghost" data-testid="dot-quick-automation" onClick={onSchedule}>查看日程<ChevronRight size={13} /></PocketButton>}
        </div>
        {PRESET_AUTOMATIONS.map(preset => {
          const task = activePresetTask(tasks, preset.id);
          return (
            <div key={preset.id} className="v3-asst-preset-row" data-preset={preset.id}>
              <div className="v3-asst-preset-meta">
                <span className="v3-ability-title-row">
                  <strong>{preset.title}</strong>
                  <PocketBadge tone={task ? "pink" : "neutral"}>每日 {task?.scheduledTime || preset.schedule}</PocketBadge>
                </span>
                <span className="faint">自动执行 · {preset.desc}</span>
              </div>
              {onSchedule ? (
                <PocketSwitch label={preset.title} checked={!!task} disabled={seedingId !== null}
                  onCheckedChange={() => task ? disablePreset(task.id) : void enablePreset(preset.id)} />
              ) : task ? (
                <PocketButton size="sm" variant="soft" aria-label={`停用${preset.title}`} title="停用并从日历移除" onClick={() => disablePreset(task.id)}>
                  <span>已启用</span><Check size={13} />
                </PocketButton>
              ) : (
                <PocketButton size="sm" variant="soft" disabled={seedingId !== null} onClick={() => void enablePreset(preset.id)}>
                  <Plus size={12} /><span>{seedingId === preset.id ? "开启中…" : "一键启用"}</span>
                </PocketButton>
              )}
            </div>
          );
        })}
      </div>
    </PocketCard>
  );
}

export function AssistantAutomationSpace() {
  const toast = useToast();
  const tasks = taskBoardStore.use(s => s.tasks);
  const reminders = assistantStore.use(s => s.reminders);
  const [auditItems, setAuditItems] = useState<SideAssistantAuditEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const auditRequest = useRef(0);
  const refreshAudit = useCallback(async (notify = false) => {
    const request = ++auditRequest.current;
    setLoadingAudit(true);
    const list = await fetchSideAssistantAudit(25);
    if (request !== auditRequest.current) return;
    setAuditItems(list);
    setLoadingAudit(false);
    if (notify) toast(list.length ? "已刷新复盘记录" : "暂无可显示的复盘记录");
  }, [toast]);

  useEffect(() => {
    void refreshAudit();
    return () => { auditRequest.current++; };
  }, [refreshAudit]);

  const scheduledTasks = useMemo(() => tasks.filter(t => t.status !== "done" && Boolean(t.scheduledTime || t.triggerAt))
    .sort((a, b) => a.dateKey.localeCompare(b.dateKey) || (a.scheduledTime ?? "").localeCompare(b.scheduledTime ?? "")), [tasks]);

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-automation-space">
      <AssistantPresets />
      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div className="v3-asst-card-title"><Clock size={15} /><strong>日历与提醒</strong></div>
            <PocketButton variant="ghost" size="sm" onClick={() => openTasksTab()}>打开日历<ChevronRight size={13} /></PocketButton>
          </div>
          {!scheduledTasks.length && !reminders.length && <span className="faint">暂无待执行的任务</span>}
          {scheduledTasks.map(task => <div key={task.id} className="v3-asst-preset-row">
            <strong>{task.title}</strong>
            <span className="faint">{task.dateKey} {task.scheduledTime}</span>
          </div>)}
          {reminders.map(reminder => <div className="v3-asst-preset-row" key={reminder.id}>
            <div className="v3-asst-preset-meta">
              <strong>{reminder.text}</strong>
              {reminder.dueAt && <span className="faint">{new Date(reminder.dueAt).toLocaleString()}</span>}
            </div>
            <PocketIconButton size="sm" tooltip="删除提醒" onClick={() => void deleteAssistantReminder(reminder.id)
              .then(() => toast("已删除提醒"), e => toast(assistantActionError(e, "无法删除提醒"), true))}>
              <Trash2 size={14} />
            </PocketIconButton>
          </div>)}
        </div>
      </PocketCard>
      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <Activity size={15} />
              <strong>最近整理</strong>
            </div>
            <PocketButton size="sm" variant="ghost" disabled={loadingAudit} onClick={() => void refreshAudit(true)}>
              <RefreshCw size={12} />
              <span>刷新</span>
            </PocketButton>
          </div>
          {auditItems.length === 0 ? (
            <div className="faint" style={{ fontSize: 12.5 }}>
              {loadingAudit ? "正在读取复盘记录…" : "当前没有可显示的复盘记录。"}
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {auditItems.slice(0, 12).map((item) => {
                const sourceLabelMap: Record<string, string> = {
                  user_chat: "对话",
                  voice_call: "语音通话",
                  agent_notice: "智能体通知",
                  calendar_trigger: "日历提醒",
                  external_source: "外部信息",
                };
                const memOpLabelMap: Record<string, string> = {
                  upsert: "新增",
                  create: "新增",
                  update: "更新",
                  delete: "删除",
                  remove: "删除",
                };
                const calOpLabelMap: Record<string, string> = {
                  create: "新增",
                  upsert: "新增",
                  update: "更新",
                  done: "完成",
                  complete: "完成",
                  delete: "删除",
                  cancel: "取消",
                };
                const skippedReasonMap: Record<string, string> = {
                  "wake-suppressed": "暂无需打扰",
                  "review-error": "本次整理出错",
                  closed: "已停止",
                  disabled: "已关闭",
                  empty: "无新内容",
                  cooldown: "冷却中",
                  noise: "无需记录",
                };
                const sourceLabel = sourceLabelMap[item.sourceKind] ?? "后台整理";
                const skippedLabel = item.skippedReason
                  ? (skippedReasonMap[item.skippedReason] ?? "暂无需提醒")
                  : null;
                return (
                <div key={item.id} className="v3-asst-audit-row">
                  <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                    <div className="row" style={{ gap: 6, alignItems: "center" }}>
                      <PocketBadge tone={item.wokeMain ? "pink" : "neutral"}>{sourceLabel}</PocketBadge>
                      <strong>{item.summary}</strong>
                    </div>
                    <span className="faint mono" style={{ fontSize: 11 }}>
                      {new Date(item.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </span>
                  </div>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                    {item.memoryOps?.map((m, idx) => (
                      <PocketBadge key={`m-${idx}`} tone="mint">
                        记忆{memOpLabelMap[m.op] ?? "更新"}：{m.title}
                      </PocketBadge>
                    ))}
                    {item.calendarOps?.map((c, idx) => (
                      <PocketBadge key={`c-${idx}`} tone="pink">
                        日历{calOpLabelMap[c.op] ?? "更新"}：{c.title}
                      </PocketBadge>
                    ))}
                    {item.wokeMain ? (
                      <PocketBadge tone="warn">主动提醒：{item.wokeMain.topic}</PocketBadge>
                    ) : null}
                    {skippedLabel ? <span className="faint">未提醒：{skippedLabel}</span> : null}
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      </PocketCard>
    </div>
  );
}

export function AssistantInlineConfigSpace({ subTab, onSubTab }: {
  subTab: AssistantTab;
  onSubTab: (tab: AssistantTab) => void;
}) {
  const cfg = assistantConfigStore.use((s) => s.config);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (panel.current) panel.current.scrollTop = 0; }, [subTab]);
  void BUILTIN_ACP_HARNESS_OPTIONS;
  void EFFORT_OPTIONS;

  return (
    <div className="v3-asst-inline-page" ref={panel} data-testid="assistant-inline-config-space">
      <AssistantSettings
        subTab={subTab}
        onSubTab={onSubTab}
        replyPanel={<AssistantReplyEnginePanel onOpenModelsTab={() => onSubTab("models")} />}
        drawerModelsPanel={
          cfg ? (
            <AssistantDrawerModelsQuickPanel
              cfg={cfg}
              onSwitchToReplyTab={() => onSubTab("reply")}
            />
          ) : undefined
        }
      />
    </div>
  );
}

export function AssistantInlineMemoriesSpace() {
  return (
    <div className="v3-asst-inline-page" data-testid="assistant-inline-memories-space">
      <AssistantMemoryPane drawerMode />
    </div>
  );
}
