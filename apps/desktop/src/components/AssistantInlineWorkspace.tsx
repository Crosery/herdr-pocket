import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  Bell,
  Calendar,
  Check,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  Globe,
  Inbox,
  KeyRound,
  Mail,
  MoreHorizontal,
  Phone,
  Laptop,
  Layers,
  Loader2,
  MessageSquare,
  Plus,
  QrCode,
  RefreshCw,
  Rss,
  ShieldCheck,
  Sparkles,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { SocialBrandIcon, type SocialBrandId } from "./SocialBrandIcons";
import type {
  AcpFallbackCandidate,
  AcpHarnessInfoView,
  AcpModelOptionView,
  AssistantAcpConfig,
  AssistantConnectorConfig,
  AssistantExecutionMode,
  AssistantSubAssistantConfig,
  Device,
  SideAssistantAuditEntry,
} from "@herdr-pocket/protocol";
import {
  PRESET_AUTOMATIONS,
  activePresetTask,
  applyAssistantOnboarding,
  assistantActionError,
  assistantMemoryStore,
  deleteAssistantReminder,
  assistantConfigStore,
  assistantStore,
  cancelSocialProvision,
  completeDemoSocialProvision,
  connectFeishuManual,
  fetchAcpHarnesses,
  fetchAcpModels,
  fetchSideAssistantAudit,
  loadAssistantConfig,
  pollSocialProvision,
  saveAssistantConfig,
  startSocialProvision,
  testAssistantConnector,
  type SocialProvisionAttemptView,
  type SocialQrPlatform,
} from "../lib/assistant";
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
  | "subscriptions"
  | "social"
  | "tools"
  | "automation"
  | "config"
  | "connectors"
  | "onboarding";

export function useMotionPresence(open: boolean, exitMs = 220): {
  mounted: boolean;
  phase: "entering" | "open" | "closing";
} {
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<"entering" | "open" | "closing">(open ? "open" : "entering");
  const mountedRef = useRef(open);
  useEffect(() => {
    if (open) {
      mountedRef.current = true;
      setMounted(true);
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

type SocialAccountKind = "feishu" | "wechat" | "slack" | "telegram" | "qq" | "discord" | "email" | "webhook";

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

const BUILTIN_ACP_HARNESS_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "omp", label: "OMP (Oh My Pi)" },
  { value: "claude", label: "Claude Code" },
  { value: "codex", label: "Codex CLI" },
  { value: "opencode", label: "OpenCode" },
  { value: "gemini", label: "Gemini CLI" },
  { value: "cursor", label: "Cursor ACP" },
];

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
  visible = true, onSelectSpace, onOpenBrowserHub, onClose, onCall,
}: {
  visible?: boolean;
  onSelectSpace: (space: AssistantSpaceId) => void;
  onOpenBrowserHub: () => void;
  onClose: () => void;
  onCall: () => void;
}) {
  const toast = useToast();
  const name = useAssistantDisplayName();
  const connectors = assistantConfigStore.use(s => s.config?.connectors);
  const connected = (connectors ?? []).filter(c => c.enabled).map(c => c.label).join("、");
  const socialCount = (connectors ?? []).filter(c => c.enabled && c.kind !== "rss").length;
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
  const { mounted, phase } = useMotionPresence(visible, 210);
  useEffect(() => {
    checks.retain(new Set(Object.values(devices).filter(d => d.kind === "host" && d.online).map(d => d.id)));
  }, [checks, devices]);
  if (!mounted) return null;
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
  return (
    <aside
      className="v3-dot-card"
      id="assistant-profile"
      data-motion={phase}
      data-testid="assistant-dot-companion-card"
      aria-label="助理资料与设备"
    >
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
          <MessageSquare size={14} /><span>{socialCount > 0 ? `社交账号 · ${socialCount}` : "社交账号"}</span>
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
      <PocketButton variant="ghost" data-testid="dot-browser-row" onClick={onOpenBrowserHub}>
        <Globe size={15} /><span>{name}的浏览器</span><ChevronRight size={14} />
      </PocketButton>
      <DotDevices checks={checks} />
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
  const [mode, setMode] = useState<AssistantExecutionMode>(cfg?.executionMode ?? "model");
  const [acpHarness, setAcpHarness] = useState(cfg?.acp?.harness || "omp");
  const [acpModel, setAcpModel] = useState(cfg?.acp?.model || "");
  const [subEnabled, setSubEnabled] = useState(cfg?.subAssistant?.enabled !== false);
  const [autoResumeOn, setAutoResumeOn] = useState(() => autoResumeStore.get().defaultEnabled);
  const [autoWakeSleeping, setAutoWakeSleeping] = useState(() => autoResumeStore.get().autoWakeSleepingOnOpen);
  const [selectedPresets, setSelectedPresets] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const p of PRESET_AUTOMATIONS) init[p.id] = p.id === "daily_memory_digest";
    return init;
  });
  const [saving, setSaving] = useState(false);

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
        ...(mode === "acp" ? { acp: { ...cfg?.acp, harness: acpHarness, model: acpModel.trim() || undefined } } : {}),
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

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-inline-onboarding">
      <div className="v3-asst-inline-head">
        <div>
          <h2>认识你的助理</h2>
          <p className="faint">
            选好回复方式和日常提醒，随时可以在「能力」里调整提醒。
          </p>
        </div>

      </div>

      <PocketCard>
        <div className="stack" style={{ gap: 12 }}>
          <div className="v3-asst-card-title">
            <Cpu size={15} />
            <strong>希望谁来回复？</strong>
          </div>
          <div className="v3-asst-mode-cards">
            <button
              type="button"
              className={`v3-asst-mode-card${mode === "model" ? " is-active" : ""}`}
              onClick={() => setMode("model")}
            >
              <strong>直接用模型</strong>
              <span>电脑不在线时，也能使用云端模型。</span>
            </button>
            <button
              type="button"
              className={`v3-asst-mode-card${mode === "acp" ? " is-active" : ""}`}
              onClick={() => setMode("acp")}
            >
              <strong>用电脑上的助手</strong>
              <span>用你熟悉的助手和模型，在电脑上办事。</span>
            </button>
          </div>
          {mode === "acp" ? (
            <div className="v3-asst-inline-grid-2">
              <div className="stack" style={{ gap: 6 }}>
                <label className="faint">首选助手</label>
                <PocketSelect
                  ariaLabel="首选助手"
                  value={acpHarness}
                  onValueChange={setAcpHarness}
                  options={[...BUILTIN_ACP_HARNESS_OPTIONS]}
                />
              </div>
              <div className="stack" style={{ gap: 6 }}>
                <label className="faint">首选模型（可选）</label>
                <PocketInput
                  mono
                  value={acpModel}
                  onChange={(e) => setAcpModel(e.target.value)}
                  placeholder="留空使用默认模型"
                />
              </div>
            </div>
          ) : null}
        </div>
      </PocketCard>

      <PocketCard>
        <div className="stack" style={{ gap: 12 }}>
          <div className="v3-asst-card-title">
            <Sparkles size={15} />
            <strong>想让小羊主动做什么？</strong>
          </div>

          <LabeledCheckRow
            checked={subEnabled}
            onCheckedChange={setSubEnabled}
            label="自动整理进展"
            description="聊完或收到新消息后，整理记忆、更新日程，重要的事提醒你。"
          />

          {PRESET_AUTOMATIONS.map((preset) => (
            <LabeledCheckRow
              key={preset.id}
              checked={Boolean(selectedPresets[preset.id])}
              onCheckedChange={() => togglePreset(preset.id)}
              label={`${preset.title}（${preset.schedule}）`}
              description={preset.desc}
            />
          ))}

          <LabeledCheckRow
            checked={autoResumeOn}
            onCheckedChange={setAutoResumeOn}
            label="遇到临时故障时自动继续"
            description="网络中断或服务繁忙时稍后再试。账号或余额有问题时会停下。"
          />

          <LabeledCheckRow
            checked={autoWakeSleeping}
            onCheckedChange={setAutoWakeSleeping}
            label="点击休眠会话自动唤醒"
            description="重启后历史会话直接留在侧边栏并可读完整对话，点开或发消息自动唤醒。"
          />
        </div>
      </PocketCard>

      <div className="row" style={{ justifyContent: "flex-end", gap: 10 }}>
        <PocketButton variant="ghost" onClick={onClose}>
          稍后再说
        </PocketButton>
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
  );
}

interface SocialPlatformSpec {
  id: SocialBrandId;
  kind: SocialAccountKind;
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
    tagline: "扫码即连，私聊收发消息与提醒",
    qrPlatform: "wechat",
    qrHint: "打开手机微信扫一扫，确认后自动完成绑定。",
    endpointLabel: "微信网关或桥接地址",
    endpointPlaceholder: "https://...",
    steps: ["若暂不使用扫码，可填写已部署的微信桥接地址", "填写备注名，区分个人号或工作号", "保存后点击测试确认链路连通"],
  },
  {
    id: "feishu",
    kind: "feishu",
    name: "飞书 / Lark",
    tagline: "扫码一键初始化机器人，也支持填凭证",
    qrPlatform: "feishu",
    qrHint: "用手机飞书或 Lark 扫一扫，确认创建机器人后自动接入。",
    portalUrl: "https://open.feishu.cn/app",
    portalLabel: "打开飞书开放平台",
    endpointLabel: "Webhook / 机器人地址",
    endpointPlaceholder: "https://open.feishu.cn/open-apis/bot/v2/hook/...",
    steps: ["在飞书开放平台或群设置中创建自定义机器人 / 自建应用", "复制机器人 Webhook 或应用地址粘贴到下方", "保存并点击测试，确认机器人可正常推送"],
  },
  {
    id: "wecom",
    kind: "wechat",
    name: "企业微信",
    tagline: "扫码创建智能机器人，同步工作群消息",
    qrPlatform: "wecom",
    qrHint: "用企业微信扫一扫，确认创建智能机器人后自动接入。",
    portalUrl: "https://work.weixin.qq.com/",
    portalLabel: "打开企业微信管理台",
    endpointLabel: "群机器人 Webhook 地址",
    endpointPlaceholder: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...",
    steps: ["在企业微信群中添加群机器人或创建自建应用", "复制 Webhook 地址粘贴到下方", "保存后点击测试确认群内可收到通知"],
  },
  {
    id: "dingtalk",
    kind: "webhook",
    name: "钉钉",
    tagline: "扫码初始化机器人，群内 @ 唤醒助理",
    qrPlatform: "dingtalk",
    qrHint: "用手机钉钉扫一扫，确认初始化机器人后自动接入。",
    portalUrl: "https://open-dev.dingtalk.com/",
    portalLabel: "打开钉钉开放平台",
    endpointLabel: "钉钉机器人 Webhook 地址",
    endpointPlaceholder: "https://oapi.dingtalk.com/robot/send?access_token=...",
    steps: ["在钉钉开放平台或群设置中新建机器人", "复制 Webhook 地址粘贴到下方", "保存后点击测试验证投递"],
  },
  {
    id: "qq",
    kind: "qq",
    name: "QQ",
    tagline: "接入 QQ 开放平台机器人或桥接服务",
    portalUrl: "https://q.qq.com/",
    portalLabel: "打开 QQ 开放平台",
    endpointLabel: "机器人桥接地址或 AppID",
    endpointPlaceholder: "https://... 或 OneBot / 机器人地址",
    steps: ["登录 QQ 开放平台创建机器人并拿到 AppID / 桥接地址", "将地址粘贴到下方输入框", "保存并点击测试，验证私聊与群聊收发"],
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

function brandForConnector(c: AssistantConnectorConfig): SocialBrandId {
  const lbl = (c.label || "").toLowerCase();
  const ep = (c.endpoint || "").toLowerCase();
  if (lbl.includes("企业微信") || ep.startsWith("wecom://") || ep.includes("qyapi.weixin.qq.com")) return "wecom";
  if (lbl.includes("钉钉") || ep.startsWith("dingtalk://") || ep.includes("dingtalk.com")) return "dingtalk";
  if (c.kind === "wechat") return "wechat";
  if (c.kind === "feishu") return "feishu";
  if (c.kind === "qq") return "qq";
  if (c.kind === "telegram") return "telegram";
  if (c.kind === "slack") return "slack";
  if (c.kind === "discord") return "discord";
  if ((c.kind as string) === "email") return "email";
  return "webhook";
}

function connectorMatchesSpec(c: AssistantConnectorConfig, spec: SocialPlatformSpec): boolean {
  return brandForConnector(c) === spec.id;
}

const FEISHU_PERMISSIONS_IMPORT_JSON = JSON.stringify(
  {
    scopes: {
      tenant: [
        "im:message:send_as_bot",
        "im:message:update",
        "im:message.p2p_msg:readonly",
        "im:message.group_at_msg:readonly",
        "im:message:readonly",
        "im:message.reactions:write_only",
        "im:resource",
        "im:chat:read",
        "im:chat.members:read",
        "im:chat.members:bot_access",
      ],
      user: [],
    },
  },
  null,
  2,
);

function feishuLiveBadge(c: AssistantConnectorConfig): {
  tone: "mint" | "sky" | "warn" | "blush" | "neutral";
  label: string;
} {
  if (!c.enabled || c.liveState === "paused") return { tone: "neutral", label: "已暂停" };
  if (c.kind !== "feishu") return { tone: "mint", label: "已启用" };
  switch (c.liveState) {
    case "connected":
      return { tone: "mint", label: "长连接在线" };
    case "needs_pairing":
      return { tone: "warn", label: "待发配对码" };
    case "needs_credentials":
      return { tone: "warn", label: "需补全密钥" };
    case "connecting":
    case "reconnecting":
      return { tone: "sky", label: "连接中" };
    case "failed":
      return { tone: "blush", label: "连接异常" };
    default:
      return { tone: "mint", label: "已启用" };
  }
}

export function AssistantSocialAccountsSpace() {
  const toast = useToast();
  const cfg = assistantConfigStore.use(s => s.config);
  const loading = assistantConfigStore.use(s => s.loading);
  const [selectedBrand, setSelectedBrand] = useState<SocialBrandId | null>(null);
  const [setupMode, setSetupMode] = useState<"qr" | "manual">("qr");
  const [connLabel, setConnLabel] = useState("");
  const [connEndpoint, setConnEndpoint] = useState("");
  const [connNote, setConnNote] = useState("");
  const [feishuRegion, setFeishuRegion] = useState<"feishu" | "lark">("feishu");
  const [feishuAppId, setFeishuAppId] = useState("");
  const [feishuAppSecret, setFeishuAppSecret] = useState("");
  const [feishuTargetId, setFeishuTargetId] = useState<string | undefined>(undefined);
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

  const allConnectors = cfg?.connectors ?? [];
  const socialConnectors = allConnectors.filter((c) => c.kind !== "rss");
  const activeSpec = selectedBrand ? SOCIAL_PLATFORMS.find((p) => p.id === selectedBrand) ?? null : null;
  const activePlatformConns = activeSpec ? socialConnectors.filter((c) => connectorMatchesSpec(c, activeSpec)) : [];

  useEffect(() => {
    activeAttemptIdRef.current = qrAttempt?.id ?? null;
  }, [qrAttempt?.id]);

  const stopActiveQr = useCallback(() => {
    startSeqRef.current += 1;
    if (activeAttemptIdRef.current) {
      void cancelSocialProvision(activeAttemptIdRef.current);
      activeAttemptIdRef.current = null;
    }
    setQrAttempt(null);
    setQrImageUrl(null);
    setQrError(null);
  }, []);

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
          if (next.status === "connected") {
            toast(`已接入「${next.connectorLabel || "社交账号"}」`);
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

  useEffect(() => {
    return () => {
      if (activeAttemptIdRef.current) {
        void cancelSocialProvision(activeAttemptIdRef.current);
      }
    };
  }, []);

  const openPlatform = (spec: SocialPlatformSpec, preferredMode?: "qr" | "manual") => {
    stopActiveQr();
    setSelectedBrand(spec.id);
    setConnLabel(spec.name);
    setConnEndpoint("");
    setConnNote("");
    setFeishuRegion("feishu");
    setFeishuAppId("");
    setFeishuAppSecret("");
    setFeishuTargetId(undefined);
    if (spec.qrPlatform && preferredMode !== "manual") {
      setSetupMode("qr");
      void startQrFor(spec.qrPlatform);
    } else {
      setSetupMode("manual");
    }
  };

  const leavePlatform = () => {
    stopActiveQr();
    setSelectedBrand(null);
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
    if (!qrAttempt?.id || qrCompletingDemo) return;
    setQrCompletingDemo(true);
    try {
      const next = await completeDemoSocialProvision(qrAttempt.id);
      if (next) {
        setQrAttempt(next);
        toast(`已接入「${next.connectorLabel || "社交账号"}」（演示模式）`);
      }
    } finally {
      setQrCompletingDemo(false);
    }
  };

  const handleSaveConnectors = async (next: AssistantConnectorConfig[], msg: string) => {
    if (!cfg || saving) return false;
    setSaving(true);
    try {
      const saved = await saveAssistantConfig({ rev: cfg.rev, connectors: next });
      if (saved.connectors?.length !== next.length || next.some(c => !saved.connectors?.some(x => x.id === c.id && x.enabled === c.enabled))) {
        toast("未能确认是否保存，请重新读取社交账号", true);
        return false;
      }
      toast(msg);
      return true;
    } catch (e) {
      toast(assistantActionError(e, "保存社交账号失败"), true);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleAddConnector = async () => {
    if (!activeSpec) return;
    const label = connLabel.trim() || activeSpec.name;
    const nextItem: AssistantConnectorConfig = {
      id: `conn_${crypto.randomUUID()}`,
      kind: activeSpec.kind as AssistantConnectorConfig["kind"],
      role: "im",
      label,
      enabled: true,
      ...(connEndpoint.trim() ? { endpoint: connEndpoint.trim() } : {}),
      ...(connNote.trim() ? { note: connNote.trim() } : {}),
    };
    if (!await handleSaveConnectors([...allConnectors, nextItem], `已连接「${label}」`)) return;
    setConnEndpoint("");
    setConnNote("");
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
              const badge = feishuLiveBadge(c);
              const statusSub =
                result
                  ? result.message
                  : c.kind === "feishu" && c.liveState === "connected"
                    ? `${c.botName ? `${c.botName} · ` : ""}长连接在线，可直接私聊或在群里 @ 机器人`
                    : c.kind === "feishu" && c.liveError
                      ? c.liveError
                      : (c.note || c.accountHint || (c.endpoint ? "已填写连接地址" : "等待消息"));
              return (
                <div key={c.id} className="stack" style={{ gap: 6 }}>
                  <div className="v3-asst-preset-row">
                    <div className="v3-asst-preset-meta">
                      <div className="row" style={{ gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <strong>{c.label}</strong>
                        <PocketBadge tone={badge.tone}>{badge.label}</PocketBadge>
                      </div>
                      <span className="faint mono">{statusSub}</span>
                    </div>
                    <div className="row" style={{ gap: 6, alignItems: "center" }}>
                      {c.kind === "feishu" && c.liveState === "needs_credentials" ? (
                        <PocketButton
                          size="sm"
                          variant="soft"
                          data-testid="social-feishu-fill-secret-btn"
                          onClick={() => {
                            setFeishuTargetId(c.id);
                            setFeishuRegion(c.region === "lark" ? "lark" : "feishu");
                            setFeishuAppId(c.accountHint || "");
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
                  {c.kind === "feishu" && c.pairingCode && !c.ownerPaired ? (
                    <div
                      className="v3-social-guide-box"
                      data-testid="social-feishu-pairing-box"
                      style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                    >
                      <div className="stack" style={{ gap: 2 }}>
                        <strong>主人配对码：<span className="mono">{c.pairingCode}</span></strong>
                        <span className="faint">打开飞书给机器人私聊发送这个配对码，收到回复即完成绑定。</span>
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
              {qrImageUrl ? (
                <img src={qrImageUrl} alt={`${activeSpec.name}扫码二维码`} width={184} height={184} />
              ) : qrAttempt?.status === "connected" ? (
                <div className="v3-social-qr-placeholder is-ok">
                  <Check size={28} />
                  <span>已接入</span>
                </div>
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
              {activeSpec.qrHint || qrAttempt?.instruction}
            </p>
            <span className="faint" style={{ fontSize: 12 }}>
              {qrError || qrAttempt?.statusText || (qrStarting ? "正在连接平台…" : "等待扫码")}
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
              {qrAttempt?.demoMode && qrAttempt.status !== "connected" ? (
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
        ) : (
          <div className="v3-asst-conn-form" data-testid="social-account-inline-form">
            <div className="v3-social-guide-box">
              <strong>快速接入步骤</strong>
              <ol>
                {activeSpec.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">名称</label>
              <PocketInput
                value={connLabel}
                onChange={(e) => setConnLabel(e.target.value)}
                placeholder={`例如：${activeSpec.name}工作群`}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">{activeSpec.endpointLabel}</label>
              <PocketInput
                mono
                value={connEndpoint}
                onChange={(e) => setConnEndpoint(e.target.value)}
                placeholder={activeSpec.endpointPlaceholder}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">备注（可选）</label>
              <PocketInput
                value={connNote}
                onChange={(e) => setConnNote(e.target.value)}
                placeholder="例如：仅提醒 @我 的消息"
              />
            </div>
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <PocketButton size="sm" variant="primary" disabled={saving || !cfg} onClick={() => void handleAddConnector()}>
                保存并连接
              </PocketButton>
            </div>
          </div>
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
        <span className="faint">{loading ? "正在读取…" : "暂时无法读取社交账号"}</span>
        <PocketButton size="sm" variant="ghost" disabled={loading} onClick={async () => {
          if (!await loadAssistantConfig()) toast("暂时无法读取社交账号，请检查连接后重试", true);
        }}>重新加载</PocketButton>
      </div>}

      {socialConnectors.length > 0 ? (
        <div className="stack" style={{ gap: 6 }}>
          <span className="v3-social-section-label">已接入（{socialConnectors.filter((c) => c.enabled).length}）</span>
          <div className="v3-social-list">
            {socialConnectors.map((c) => {
              const brand = brandForConnector(c);
              const spec = SOCIAL_PLATFORMS.find((p) => p.id === brand) ?? SOCIAL_PLATFORMS[SOCIAL_PLATFORMS.length - 1]!;
              return (
                <div key={c.id} className="v3-asst-preset-row">
                  <div className="row" style={{ gap: 10, alignItems: "center", minWidth: 0, flex: 1 }}>
                    <SocialBrandIcon brand={brand} size={28} />
                    <div className="v3-asst-preset-meta">
                      <strong>{c.label}</strong>
                      <span className="faint mono">{c.note || c.accountHint || spec.name}</span>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 6, alignItems: "center" }}>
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
                  <span>{linked ? "已接入" : spec.qrPlatform ? "扫码接入" : "凭证接入"}</span>
                  <ChevronRight size={14} />
                </span>
              </button>
            );
          })}
        </div>
      </div>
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
                <strong>{preset.title}</strong>
                <span className="faint">{task ? [task.dateKey, task.scheduledTime].filter(Boolean).join(" ") : preset.schedule} · {preset.desc}</span>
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
              {auditItems.slice(0, 12).map((item) => (
                <div key={item.id} className="v3-asst-audit-row">
                  <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                    <div className="row" style={{ gap: 6, alignItems: "center" }}>
                      <PocketBadge tone={item.wokeMain ? "pink" : "neutral"}>{item.sourceKind}</PocketBadge>
                      <strong>{item.summary}</strong>
                    </div>
                    <span className="faint mono" style={{ fontSize: 11 }}>
                      {new Date(item.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </span>
                  </div>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                    {item.memoryOps?.map((m, idx) => (
                      <PocketBadge key={`m-${idx}`} tone="mint">
                        记忆 {m.op}: {m.title}
                      </PocketBadge>
                    ))}
                    {item.calendarOps?.map((c, idx) => (
                      <PocketBadge key={`c-${idx}`} tone="pink">
                        日历 {c.op}: {c.title}
                      </PocketBadge>
                    ))}
                    {item.wokeMain ? (
                      <PocketBadge tone="warn">主动提醒：{item.wokeMain.topic}</PocketBadge>
                    ) : null}
                    {item.skippedReason ? <span className="faint">未提醒：{item.skippedReason}</span> : null}
                  </div>
                </div>
              ))}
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
  const toast = useToast();
  const cfg = assistantConfigStore.use((s) => s.config);
  const devicesMap = liveStore.use((s) => s.devices);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (panel.current) panel.current.scrollTop = 0; }, [subTab]);

  const [mode, setMode] = useState<AssistantExecutionMode>("model");
  const [acp, setAcp] = useState<AssistantAcpConfig>({
    harness: "omp",
    fallbackToModel: true,
    permissionMode: "auto",
    fallbacks: [],
  });
  const [subCfg, setSubCfg] = useState<AssistantSubAssistantConfig>({
    enabled: true,
    model: null,
    autoMemory: true,
    autoCalendar: true,
    autoWake: true,
  });
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [acpModels, setAcpModels] = useState<AcpModelOptionView[]>([]);
  const [loadingAcpModels, setLoadingAcpModels] = useState(false);
  const [savingEngine, setSavingEngine] = useState(false);

  const [fbHarness, setFbHarness] = useState("claude");
  const [fbModel, setFbModel] = useState("");

  useEffect(() => {
    if (!cfg) return;
    setMode(cfg.executionMode ?? "model");
    setAcp({
      harness: cfg.acp?.harness || "omp",
      deviceId: cfg.acp?.deviceId,
      model: cfg.acp?.model,
      effort: cfg.acp?.effort,
      fallbacks: [...(cfg.acp?.fallbacks ?? [])],
      fallbackToModel: cfg.acp?.fallbackToModel !== false,
      permissionMode: cfg.acp?.permissionMode === "ask" ? "ask" : "auto",
    });
    setSubCfg({
      enabled: cfg.subAssistant?.enabled !== false,
      model: cfg.subAssistant?.model ?? null,
      autoMemory: cfg.subAssistant?.autoMemory !== false,
      autoCalendar: cfg.subAssistant?.autoCalendar !== false,
      autoWake: cfg.subAssistant?.autoWake !== false,
      debounceMs: cfg.subAssistant?.debounceMs,
    });
  }, [cfg]);

  const onlineHosts = useMemo(
    () => Object.values(devicesMap).filter((d): d is Device => d.kind === "host" && d.online),
    [devicesMap],
  );

  const harnessRequest = useRef(0);
  const modelRequest = useRef(0);
  const loadHarnesses = useCallback(async (refresh = false) => {
    const request = ++harnessRequest.current;
    const res = await fetchAcpHarnesses(acp.deviceId, refresh);
    if (request !== harnessRequest.current) return;
    setHarnesses(res.harnesses);
    if (refresh) toast(res.harnesses.length ? "已更新可用助手" : "还没找到可用的助手");
  }, [acp.deviceId, toast]);

  const loadModelsForHarness = useCallback(async (refresh = false) => {
    const request = ++modelRequest.current;
    setLoadingAcpModels(true);
    const res = await fetchAcpModels(acp.harness, acp.deviceId, refresh);
    if (request !== modelRequest.current) return;
    setAcpModels(res.models);
    setLoadingAcpModels(false);
    if (refresh) toast(res.models.length ? "已更新模型目录" : "暂无模型列表，可直接填写模型名");
  }, [acp.deviceId, acp.harness, toast]);

  useEffect(() => {
    if (mode !== "acp" || subTab !== "reply") return;
    setHarnesses([]);
    void loadHarnesses();
    return () => { harnessRequest.current++; };
  }, [mode, subTab, loadHarnesses]);
  useEffect(() => {
    if (mode !== "acp" || subTab !== "reply") return;
    setAcpModels([]);
    void loadModelsForHarness();
    return () => { modelRequest.current++; };
  }, [mode, subTab, loadModelsForHarness]);

  const harnessOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; badge?: string }>();
    for (const h of BUILTIN_ACP_HARNESS_OPTIONS) map.set(h.value, { ...h });
    for (const h of harnesses) {
      map.set(h.id, {
        value: h.id,
        label: h.label || h.id,
        badge: h.available ? (h.version || "已安装") : "未检测到",
      });
    }
    return [...map.values()];
  }, [harnesses]);

  const subModelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [{ value: "", label: "和对话使用同一模型" }];
    for (const m of cfg?.models ?? []) {
      opts.push({ value: `${m.provider}::${m.model}`, label: `${m.provider} / ${m.model}` });
    }
    return opts;
  }, [cfg?.models]);

  const saveDualModeAndSub = async () => {
    if (!cfg || savingEngine) return;
    setSavingEngine(true);
    try {
      const saved = await saveAssistantConfig({
        rev: cfg.rev,
        executionMode: mode,
        acp,
        subAssistant: subCfg,
      });
      if (saved.executionMode !== mode || saved.subAssistant?.enabled !== subCfg.enabled ||
        (mode === "acp" && saved.acp?.harness !== acp.harness)) {
        toast("暂时无法确认回复偏好，请更新服务后重试", true);
        return;
      }
      toast("已保存回复偏好");
    } catch (e) {
      toast(assistantActionError(e, "保存失败"), true);
    } finally {
      setSavingEngine(false);
    }
  };

  const addFallbackCandidate = () => {
    const m = fbModel.trim();
    const h = fbHarness.trim();
    if (!h && !m) return;
    const next: AcpFallbackCandidate = {
      ...(h ? { harness: h } : {}),
      ...(m ? { model: m } : {}),
    };
    setAcp((prev) => ({ ...prev, fallbacks: [...(prev.fallbacks ?? []), next] }));
    setFbModel("");
  };

  const replyPanel = (
      <PocketCard>
        <div className="stack" style={{ gap: 12 }}>
          <div className="v3-asst-mode-cards">
            <button
              type="button"
              data-testid="assistant-mode-model-btn"
              aria-pressed={mode === "model"}
              className={`v3-asst-mode-card${mode === "model" ? " is-active" : ""}`}
              onClick={() => setMode("model")}
            >
              <strong>直接用模型</strong>
              <span>首选模型忙时，自动换用备用模型。</span>
            </button>
            <button
              type="button"
              data-testid="assistant-mode-acp-btn"
              aria-pressed={mode === "acp"}
              className={`v3-asst-mode-card${mode === "acp" ? " is-active" : ""}`}
              onClick={() => setMode("acp")}
            >
              <strong>用电脑上的助手</strong>
              <span>选择电脑、助手和备用模型。</span>
            </button>
          </div>

          {mode === "acp" ? (
            <div className="stack" style={{ gap: 10, paddingTop: 4 }}>
              <div className="v3-asst-inline-grid-2">
                <div className="stack" style={{ gap: 4 }}>
                  <label className="faint">使用哪台电脑</label>
                  <PocketSelect
                    ariaLabel="使用哪台电脑"
                    value={acp.deviceId || ""}
                    onValueChange={(v) => setAcp((prev) => ({ ...prev, deviceId: v || undefined }))}
                    options={[
                      { value: "", label: "自动选择第一台在线电脑" },
                      ...onlineHosts.map((h) => ({ value: h.id, label: h.name })),
                    ]}
                  />
                </div>
                <div className="stack" style={{ gap: 4 }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <label className="faint">首选助手</label>
                    <button
                      type="button"
                      className="v3-asst-text-link"
                      onClick={() => void loadHarnesses(true)}
                    >
                      重新查找
                    </button>
                  </div>
                  <PocketSelect
                    ariaLabel="首选助手"
                    value={acp.harness}
                    onValueChange={(v) => setAcp((prev) => ({ ...prev, harness: v }))}
                    options={harnessOptions}
                  />
                </div>
              </div>

              <div className="v3-asst-inline-grid-2">
                <div className="stack" style={{ gap: 4 }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <label className="faint">首选模型（可手填）</label>
                    <button
                      type="button"
                      className="v3-asst-text-link"
                      onClick={() => void loadModelsForHarness(true)}
                    >
                      {loadingAcpModels ? "拉取中…" : "刷新目录"}
                    </button>
                  </div>
                  <PocketInput
                    mono
                    value={acp.model ?? ""}
                    onChange={(e) => setAcp((prev) => ({ ...prev, model: e.target.value }))}
                    placeholder="留空使用默认模型"
                  />
                  {acpModels.length > 0 ? (
                    <div className="row" style={{ gap: 4, flexWrap: "wrap", marginTop: 2 }}>
                      {acpModels.slice(0, 8).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className={`v3-asst-model-chip${acp.model === m.id ? " is-active" : ""}`}
                          onClick={() => setAcp((prev) => ({ ...prev, model: m.id }))}
                        >
                          {m.label || m.id}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                <div className="stack" style={{ gap: 4 }}>
                  <label className="faint">思考和授权</label>
                  <div className="row" style={{ gap: 8 }}>
                    <PocketSelect
                      ariaLabel="思考深度"
                      value={acp.effort ?? ""}
                      onValueChange={(v) => setAcp((prev) => ({ ...prev, effort: v || undefined }))}
                      options={[...EFFORT_OPTIONS]}
                    />
                    <PocketSelect
                      ariaLabel="何时询问我"
                      value={acp.permissionMode ?? "auto"}
                      onValueChange={(v) =>
                        setAcp((prev) => ({ ...prev, permissionMode: v === "ask" ? "ask" : "auto" }))
                      }
                      options={[
                        { value: "auto", label: "安全工具自动放行" },
                        { value: "ask", label: "敏感操作前询问" },
                      ]}
                    />
                  </div>
                </div>
              </div>

              {/* Ordered Fallback Chain */}
              <div className="stack" style={{ gap: 6 }}>
                <label className="faint">备用顺序（忙碌或超时时自动切换）</label>
                {(acp.fallbacks ?? []).map((fb, idx) => (
                  <div key={`${fb.harness ?? ""}-${fb.model ?? ""}-${idx}`} className="v3-asst-fallback-row">
                    <span className="mono">{idx + 1}.</span>
                    <PocketBadge tone="neutral">{fb.harness || acp.harness}</PocketBadge>
                    <span className="mono">{fb.model || "默认模型"}</span>
                    <button
                      type="button"
                      className="v3-asst-icon-del"
                      aria-label={`移除第 ${idx + 1} 个备选模型`}
                      onClick={() =>
                        setAcp((prev) => ({
                          ...prev,
                          fallbacks: (prev.fallbacks ?? []).filter((_, i) => i !== idx),
                        }))
                      }
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
                <div className="row" style={{ gap: 8 }}>
                  <PocketSelect
                    ariaLabel="备用助手"
                    value={fbHarness}
                    onValueChange={setFbHarness}
                    options={harnessOptions}
                  />
                  <PocketInput
                    mono
                    value={fbModel}
                    onChange={(e) => setFbModel(e.target.value)}
                    placeholder="备用模型"
                  />
                  <PocketButton size="sm" variant="soft" onClick={addFallbackCandidate}>
                    <Plus size={12} />
                    <span>添加备用</span>
                  </PocketButton>
                </div>
              </div>

              <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <strong>电脑不可用时改用云端模型</strong>
                  <div className="faint" style={{ fontSize: 12 }}>
                    电脑离线或助手都无法响应时，仍可以继续聊。
                  </div>
                </div>
                <PocketSwitch
                  checked={acp.fallbackToModel !== false}
                  label="电脑不可用时改用云端模型"
                  onCheckedChange={(v) => setAcp((prev) => ({ ...prev, fallbackToModel: v }))}
                />
              </div>
            </div>
          ) : null}

          <div className="v3-asst-divider" />

          <div className="stack" style={{ gap: 10 }}>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <div className="v3-asst-card-title">
                <Layers size={15} />
                <strong>整理与提醒</strong>
              </div>
              <PocketSwitch
                checked={subCfg.enabled}
                label="在后台自动整理"
                onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, enabled: v }))}
              />
            </div>
            {subCfg.enabled ? (
              <div className="stack" style={{ gap: 8 }}>
                <div className="stack" style={{ gap: 4 }}>
                  <label className="faint">用哪个模型整理？</label>
                  <PocketSelect
                    ariaLabel="整理用的模型"
                    value={subCfg.model ? `${subCfg.model.provider}::${subCfg.model.model}` : ""}
                    onValueChange={(v) => {
                      if (!v) {
                        setSubCfg((prev) => ({ ...prev, model: null }));
                        return;
                      }
                      const [provider, ...rest] = v.split("::");
                      const model = rest.join("::");
                      setSubCfg((prev) => ({ ...prev, model: provider && model ? { provider, model } : null }));
                    }}
                    options={subModelOptions}
                  />
                </div>
                <div className="v3-asst-sub-toggles">
                  <LabeledCheckRow
                    checked={subCfg.autoMemory}
                    onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, autoMemory: v }))}
                    label="整理记忆，保留置顶内容"
                  />
                  <LabeledCheckRow
                    checked={subCfg.autoCalendar}
                    onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, autoCalendar: v }))}
                    label="勾掉已完成的日程，记下新安排"
                  />
                  <LabeledCheckRow
                    checked={subCfg.autoWake}
                    onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, autoWake: v }))}
                    label="有重要消息时提醒我，避免重复打扰"
                  />
                </div>

              </div>
            ) : null}
          </div>

          <div className="row" style={{ justifyContent: "flex-end" }}>
            <PocketButton
              variant="primary"
              size="sm"
              disabled={savingEngine || !cfg}
              data-testid="assistant-save-engine-btn"
              onClick={() => void saveDualModeAndSub()}
            >
              <ShieldCheck size={13} />
              <span>{savingEngine ? "保存中…" : "保存回复偏好"}</span>
            </PocketButton>
          </div>
        </div>
      </PocketCard>
  );
  return (
    <div className="v3-asst-inline-page" ref={panel} data-testid="assistant-inline-config-space">
      <AssistantSettings subTab={subTab} onSubTab={onSubTab} replyPanel={replyPanel} />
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
