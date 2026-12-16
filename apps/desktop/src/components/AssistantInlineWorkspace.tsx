import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Bell,
  Calendar,
  Check,
  ChevronRight,
  Clock,
  Cpu,
  Globe,
  Inbox,
  Mail,
  MoreHorizontal,
  Phone,
  Laptop,
  Layers,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Rss,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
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
  fetchAcpHarnesses,
  fetchAcpModels,
  fetchSideAssistantAudit,
  loadAssistantConfig,
  saveAssistantConfig,
  testAssistantConnector,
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

export function AssistantSocialAccountsSpace() {
  const toast = useToast();
  const cfg = assistantConfigStore.use(s => s.config);
  const loading = assistantConfigStore.use(s => s.loading);
  const [addingConn, setAddingConn] = useState(false);
  const [connKind, setConnKind] = useState<SocialAccountKind>("feishu");
  const [connLabel, setConnLabel] = useState("");
  const [connEndpoint, setConnEndpoint] = useState("");
  const [connNote, setConnNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});

  const allConnectors = cfg?.connectors ?? [];
  const socialConnectors = allConnectors.filter((c) => c.kind !== "rss");
  const activePreset = SOCIAL_ACCOUNT_PRESETS.find((p) => p.kind === connKind) ?? SOCIAL_ACCOUNT_PRESETS[0]!;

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
    const label = connLabel.trim() || activePreset.label;
    const nextItem: AssistantConnectorConfig = {
      id: `conn_${crypto.randomUUID()}`,
      kind: connKind as AssistantConnectorConfig["kind"],
      label,
      enabled: true,
      ...(connEndpoint.trim() ? { endpoint: connEndpoint.trim() } : {}),
      ...(connNote.trim() ? { note: connNote.trim() } : {}),
    };
    if (!await handleSaveConnectors([...allConnectors, nextItem], `已连接「${label}」`)) return;
    setConnLabel("");
    setConnEndpoint("");
    setConnNote("");
    setAddingConn(false);
  };

  const handleTestConnector = async (c: AssistantConnectorConfig) => {
    setTestingId(c.id);
    try {
      const res = await testAssistantConnector({ kind: c.kind, label: c.label, endpoint: c.endpoint });
      setTestResults((prev) => ({ ...prev, [c.id]: { ok: res.ok, message: res.message } }));
      toast(res.message, !res.ok);
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-connector-space">
      <div className="faint" style={{ fontSize: 12.5 }}>
        连接你的常用聊天软件或邮箱，让小羊帮你收发消息、汇总群聊并及时提醒。
      </div>
      {!cfg && <div className="row">
        <span className="faint">{loading ? "正在读取…" : "暂时无法读取社交账号"}</span>
        <PocketButton size="sm" variant="ghost" disabled={loading} onClick={async () => {
          if (!await loadAssistantConfig()) toast("暂时无法读取社交账号，请检查连接后重试", true);
        }}>重新加载</PocketButton>
      </div>}

      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <MessageSquare size={15} />
              <strong>已连接的社交账号</strong>
            </div>
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="social-account-add-btn"
              disabled={!cfg || saving}
              onClick={() => setAddingConn((v) => !v)}
            >
              <Plus size={12} />
              <span>{addingConn ? "收起" : "连接新账号"}</span>
            </PocketButton>
          </div>

          <div className="v3-social-platform-chips" role="group" aria-label="快捷连接社交平台">
            {SOCIAL_ACCOUNT_PRESETS.slice(0, 6).map((p) => {
              const linked = socialConnectors.some((c) => c.kind === p.kind && c.enabled);
              return (
                <button
                  key={p.kind}
                  type="button"
                  className={`v3-social-chip${linked ? " is-linked" : ""}${addingConn && connKind === p.kind ? " is-picking" : ""}`}
                  onClick={() => {
                    setConnKind(p.kind);
                    setConnLabel((prev) => prev.trim() ? prev : p.label);
                    setAddingConn(true);
                  }}
                >
                  {p.kind === "email" ? <Mail size={13} /> : <Send size={13} />}
                  <span>{p.shortLabel}</span>
                  {linked ? <Check size={11} /> : null}
                </button>
              );
            })}
          </div>

          {addingConn ? (
            <div className="v3-asst-conn-form" data-testid="social-account-inline-form">
              <div className="v3-asst-inline-grid-2">
                <div className="stack" style={{ gap: 4 }}>
                  <label className="faint">平台</label>
                  <PocketSelect
                    ariaLabel="社交平台"
                    value={connKind}
                    onValueChange={(v) => {
                      const nextKind = v as SocialAccountKind;
                      setConnKind(nextKind);
                      const found = SOCIAL_ACCOUNT_PRESETS.find((p) => p.kind === nextKind);
                      if (found && (!connLabel.trim() || SOCIAL_ACCOUNT_PRESETS.some((p) => p.label === connLabel.trim()))) {
                        setConnLabel(found.label);
                      }
                    }}
                    options={SOCIAL_ACCOUNT_PRESETS.map((p) => ({ value: p.kind, label: p.label }))}
                  />
                </div>
                <div className="stack" style={{ gap: 4 }}>
                  <label className="faint">备注名称</label>
                  <PocketInput
                    value={connLabel}
                    onChange={(e) => setConnLabel(e.target.value)}
                    placeholder={`例如：${activePreset.label}工作群`}
                  />
                </div>
              </div>
              <div className="stack" style={{ gap: 4 }}>
                <label className="faint">Webhook / 机器人地址（可选）</label>
                <PocketInput
                  mono
                  value={connEndpoint}
                  onChange={(e) => setConnEndpoint(e.target.value)}
                  placeholder={activePreset.placeholder}
                />
                <span className="faint" style={{ fontSize: 11.5 }}>{activePreset.hint}</span>
              </div>
              <div className="stack" style={{ gap: 4 }}>
                <label className="faint">提醒规则说明（可选）</label>
                <PocketInput
                  value={connNote}
                  onChange={(e) => setConnNote(e.target.value)}
                  placeholder="例如：仅提醒 @我 的消息与重要变更"
                />
              </div>
              <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => setAddingConn(false)}>
                  取消
                </PocketButton>
                <PocketButton size="sm" variant="primary" disabled={saving || !cfg} onClick={() => void handleAddConnector()}>
                  保存并连接
                </PocketButton>
              </div>
            </div>
          ) : null}

          {socialConnectors.length === 0 ? (
            <div className="faint" style={{ fontSize: 12.5 }}>
              暂未连接外部社交账号。点击上方平台标签即可快速接入，消息汇总与提醒均在当前侧边栏完成。
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {socialConnectors.map((c) => {
                const preset = SOCIAL_ACCOUNT_PRESETS.find((p) => p.kind === c.kind);
                const result = testResults[c.id];
                return (
                  <div key={c.id} className="v3-asst-preset-row">
                    <div className="v3-asst-preset-meta">
                      <div className="row" style={{ gap: 6, alignItems: "center" }}>
                        {c.kind === ("email" as string) ? <Mail size={13} /> : <MessageSquare size={13} />}
                        <strong>{c.label}</strong>
                        <PocketBadge tone="neutral">{preset?.shortLabel ?? c.kind.toUpperCase()}</PocketBadge>
                      </div>
                      <span className="faint mono">
                        {result ? result.message : (c.note || (c.endpoint ? "已填写地址" : "等待入站消息"))}
                      </span>
                    </div>
                    <div className="row" style={{ gap: 6, alignItems: "center" }}>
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
                );
              })}
            </div>
          )}
        </div>
      </PocketCard>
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
      <AssistantMemoryPane />
    </div>
  );
}
