import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Bot,
  Calendar,
  Check,
  ChevronRight,
  Clock,
  Cpu,
  Globe,
  MoreHorizontal,
  Phone,
  Laptop,
  Layers,
  MessageSquare,
  Plus,
  RefreshCw,
  Rss,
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
} from "../lib/assistant";
import { autoResumeStore, setAutoWakeSleepingOnOpen, setDefaultAutoResumeEnabled } from "../lib/autoResume";
import { liveStore, settingsStore } from "../lib/store";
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

export type AssistantSpaceId = "chat" | "memories" | "automation" | "config" | "connectors" | "onboarding";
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

const CONNECTOR_KIND_OPTIONS: ReadonlyArray<{ value: AssistantConnectorConfig["kind"]; label: string }> = [
  { value: "feishu", label: "飞书机器人 / 群聊" },
  { value: "rss", label: "RSS / Atom 订阅源" },
  { value: "webhook", label: "Webhook 入站" },
  { value: "qq", label: "QQ 通道" },
  { value: "telegram", label: "Telegram 通道" },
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
  { value: "", label: "跟随 Harness 默认" },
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
  const name = useAssistantDisplayName();
  const connectors = assistantConfigStore.use(s => s.config?.connectors);
  const connected = connectors?.filter(c => c.enabled).map(c => c.label).join("、");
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
  const devices = liveStore.use(s => s.devices);
  const checks = useMemo(() => createDeviceChecks(), [server, viewerId, online]);
  useEffect(() => {
    checks.retain(new Set(Object.values(devices).filter(d => d.kind === "host" && d.online).map(d => d.id)));
  }, [checks, devices]);
  if (!visible) return null;
  const busy = agentMode ? driverBusy : serverBusy;
  const last = agentMode ? lastDriver : lastMessage;
  const count = stats ?? summary;
  const status = busy ? "正在处理" : last ? `上次活跃 ${new Date(last).toLocaleString([], {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  })}` : online ? "在线" : "未连接";
  return (
    <aside className="v3-dot-card" id="assistant-profile" data-testid="assistant-dot-companion-card" aria-label="助理资料与设备">
      <div className="v3-dot-card-head">
        <AssistantAvatarChooser variant="header" assistantName={name} busy={busy} />
        <div className="v3-dot-card-title"><strong title={name}>{name}</strong><span>{status}</span></div>
        <PocketIconButton size="sm" tooltip="收起资料卡片" onClick={onClose}><X size={14} /></PocketIconButton>
      </div>
      <div className="v3-dot-quick-grid">
        <PocketButton size="sm" variant="soft" data-testid="dot-quick-call" onClick={onCall}>
          <Phone size={14} />{callActive ? "挂断" : "呼叫"}
        </PocketButton>
        <PocketButton size="sm" variant="soft" data-testid="dot-quick-memories" onClick={() => onSelectSpace("memories")}>
          <Sparkles size={14} />{count == null ? "记忆" : `记忆 · ${count}`}
        </PocketButton>
      </div>
      <PocketButton size="sm" variant="soft" data-testid="dot-connectors-btn" title={connected || "接入飞书、RSS 或其他连接器"}
        onClick={() => onSelectSpace("connectors")}>
        <Webhook size={14} /><span>{connected || "接入飞书 / RSS / 连接器"}</span>
      </PocketButton>
      <PocketButton variant="ghost" data-testid="dot-browser-row" onClick={onOpenBrowserHub}>
        <Globe size={15} /><span>你的{name}的浏览器</span><ChevronRight size={14} />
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
      toast(res.settingsUnavailable ? `${result}。中继暂不支持保存助理设置` : `${result}，助理设置已保存`);
      onApplied();
    } catch (e) {
      toast(assistantActionError(e, "初始化保存失败"), true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-inline-onboarding">
      <div className="v3-asst-inline-head">
        <div>
          <h2>初始化你的私人助理</h2>
          <p className="faint">
            选择驱动方式和预设任务。已有任务不会重复创建，可在「活动与定时」中停用。
          </p>
        </div>
        <PocketButton size="sm" variant="ghost" onClick={onClose}>
          先跳过
        </PocketButton>
      </div>

      <PocketCard>
        <div className="stack" style={{ gap: 12 }}>
          <div className="v3-asst-card-title">
            <Cpu size={15} />
            <strong>1. 选择驱动模式（双模式可随时切换）</strong>
          </div>
          <div className="v3-asst-mode-cards">
            <button
              type="button"
              className={`v3-asst-mode-card${mode === "model" ? " is-active" : ""}`}
              onClick={() => setMode("model")}
            >
              <strong>模型直连模式（默认）</strong>
              <span>通过中继调用云端/本地模型，响应轻快、手机离家也能独立运行</span>
            </button>
            <button
              type="button"
              className={`v3-asst-mode-card${mode === "acp" ? " is-active" : ""}`}
              onClick={() => setMode("acp")}
            >
              <strong>ACP 模式</strong>
              <span>直连本机 ACP Harness（OMP / Claude / Codex / OpenCode），自由选模型并支持自动多级回退</span>
            </button>
          </div>
          {mode === "acp" ? (
            <div className="v3-asst-inline-grid-2">
              <div className="stack" style={{ gap: 6 }}>
                <label className="faint">主 ACP Harness</label>
                <PocketSelect
                  ariaLabel="主 ACP Harness"
                  value={acpHarness}
                  onValueChange={setAcpHarness}
                  options={[...BUILTIN_ACP_HARNESS_OPTIONS]}
                />
              </div>
              <div className="stack" style={{ gap: 6 }}>
                <label className="faint">首选模型（留空跟随 Harness 默认）</label>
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
            <strong>2. 按需勾选预设自动化与恢复能力</strong>
          </div>

          <LabeledCheckRow
            checked={subEnabled}
            onCheckedChange={setSubEnabled}
            label="后台从助理自动复盘"
            description="每轮对话、Agent 完结或外部来源入站后，由后台小模型自动判断是否提炼更新记忆、划掉已完成日历项、创建动态定时任务或在重要时主动唤醒主助理"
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
            label="临时错误自动续跑默认开启"
            description="对所有会话默认开启 429/5xx/断流指数退避自动续跑，避免半途卡死"
          />

          <LabeledCheckRow
            checked={autoWakeSleeping}
            onCheckedChange={setAutoWakeSleeping}
            label="打开休眠会话时自动恢复"
            description="即使后台进程已退出，点进历史会话仍立刻展示完整记录并按保存的命令自动拉起续接"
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
          <span>{saving ? "正在应用…" : "应用所选预设并开始"}</span>
        </PocketButton>
      </div>
    </div>
  );
}

export function AssistantConnectorSpace() {
  const toast = useToast();
  const cfg = assistantConfigStore.use(s => s.config);
  const loading = assistantConfigStore.use(s => s.loading);
  const [addingConn, setAddingConn] = useState(false);
  const [connKind, setConnKind] = useState<AssistantConnectorConfig["kind"]>("feishu");
  const [connLabel, setConnLabel] = useState("");
  const [connEndpoint, setConnEndpoint] = useState("");
  const [connNote, setConnNote] = useState("");

  const [saving, setSaving] = useState(false);
  const connectors = cfg?.connectors ?? [];

  const handleSaveConnectors = async (next: AssistantConnectorConfig[], msg: string) => {
    if (!cfg || saving) return false;
    setSaving(true);
    try {
      const saved = await saveAssistantConfig({ rev: cfg.rev, connectors: next });
      if (saved.connectors?.length !== next.length || next.some(c => !saved.connectors?.some(x => x.id === c.id && x.enabled === c.enabled))) {
        toast("中继未确认更新连接器，请检查中继版本", true);
        return false;
      }
      toast(msg);
      return true;
    } catch (e) {
      toast(assistantActionError(e, "保存连接器失败"), true);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleAddConnector = async () => {
    const label = connLabel.trim();
    if (!label) return;
    const nextItem: AssistantConnectorConfig = {
      id: `conn_${crypto.randomUUID()}`,
      kind: connKind,
      label,
      enabled: true,
      ...(connEndpoint.trim() ? { endpoint: connEndpoint.trim() } : {}),
      ...(connNote.trim() ? { note: connNote.trim() } : {}),
    };
    if (!await handleSaveConnectors([...connectors, nextItem], `已添加连接器「${label}」`)) return;
    setConnLabel("");
    setConnEndpoint("");
    setConnNote("");
    setAddingConn(false);
  };

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-connector-space">
      {!cfg && <div className="row">
        <span className="faint">{loading ? "正在读取配置…" : "连接器配置暂不可用"}</span>
        <PocketButton size="sm" variant="ghost" disabled={loading} onClick={() => void loadAssistantConfig()}>重新加载</PocketButton>
      </div>}
      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <Webhook size={15} />
              <strong>IM 与 RSS 连接器</strong>
            </div>
            <PocketButton size="sm" variant="soft" disabled={!cfg || saving} onClick={() => setAddingConn((v) => !v)}>
              <Plus size={12} />
              <span>{addingConn ? "收起表单" : "接入连接器"}</span>
            </PocketButton>
          </div>

          {addingConn ? (
            <div className="v3-asst-conn-form">
              <div className="v3-asst-inline-grid-2">
                <div className="stack" style={{ gap: 4 }}>
                  <label className="faint">连接器类型</label>
                  <PocketSelect
                    ariaLabel="连接器类型"
                    value={connKind}
                    onValueChange={(v) => setConnKind(v as AssistantConnectorConfig["kind"])}
                    options={[...CONNECTOR_KIND_OPTIONS]}
                  />
                </div>
                <div className="stack" style={{ gap: 4 }}>
                  <label className="faint">显示名称</label>
                  <PocketInput
                    value={connLabel}
                    onChange={(e) => setConnLabel(e.target.value)}
                    placeholder="例如：研发飞书群 / 行业 RSS"
                  />
                </div>
              </div>
              <div className="stack" style={{ gap: 4 }}>
                <label className="faint">Webhook / RSS 地址（可选）</label>
                <PocketInput
                  mono
                  value={connEndpoint}
                  onChange={(e) => setConnEndpoint(e.target.value)}
                  placeholder="https://..."
                />
              </div>
              <div className="stack" style={{ gap: 4 }}>
                <label className="faint">用途说明（可选）</label>
                <PocketInput
                  value={connNote}
                  onChange={(e) => setConnNote(e.target.value)}
                  placeholder="例如：仅关注版本发布与线上告警，其余由从助理静默记入记忆"
                />
              </div>
              <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => setAddingConn(false)}>
                  取消
                </PocketButton>
                <PocketButton size="sm" variant="primary" disabled={saving || !cfg || !connLabel.trim()} onClick={() => void handleAddConnector()}>
                  保存连接器
                </PocketButton>
              </div>
            </div>
          ) : null}

          {connectors.length === 0 ? (
            <div className="faint" style={{ fontSize: 12.5 }}>
              还没有连接器。添加飞书、RSS 或其他来源后，可由从助理整理收到的动态。
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {connectors.map((c) => (
                <div key={c.id} className="v3-asst-preset-row">
                  <div className="v3-asst-preset-meta">
                    <div className="row" style={{ gap: 6, alignItems: "center" }}>
                      {c.kind === "rss" ? <Rss size={13} /> : <MessageSquare size={13} />}
                      <strong>{c.label}</strong>
                      <PocketBadge tone="neutral">{c.kind.toUpperCase()}</PocketBadge>
                    </div>
                    <span className="faint mono">{c.note || (c.endpoint ? "已配置地址" : "入站事件连接器")}</span>
                  </div>
                  <div className="row" style={{ gap: 8, alignItems: "center" }}>
                    <PocketSwitch
                      disabled={saving}
                      checked={c.enabled}
                      label={c.label}
                      onCheckedChange={(checked) =>
                        void handleSaveConnectors(
                          connectors.map((x) => (x.id === c.id ? { ...x, enabled: checked } : x)),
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
                          connectors.filter((x) => x.id !== c.id),
                          `已移除连接器「${c.label}」`,
                        )
                      }
                    >
                      <Trash2 size={13} />
                    </PocketButton>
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

export function AssistantAutomationSpace() {
  const toast = useToast();
  const tasks = taskBoardStore.use(s => s.tasks);
  const reminders = assistantStore.use(s => s.reminders);
  const [auditItems, setAuditItems] = useState<SideAssistantAuditEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [seedingId, setSeedingId] = useState<string | null>(null);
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

  async function enablePreset(id: PresetAutomationItem["id"]) {
    setSeedingId(id);
    try {
      const result = await applyAssistantOnboarding({ presets: [id] });
      if (activePresetTask(taskBoardStore.get().tasks, id)) toast(result.seededTasks ? "已添加到日历" : "日历中已有此任务");
      else toast("中继已响应，等待日历同步");
    } catch (e) {
      toast(assistantActionError(e, "创建预设失败"), true);
    } finally {
      setSeedingId(null);
    }
  }

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-automation-space">
      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="v3-asst-card-title"><Calendar size={15} /><strong>定时任务预设</strong></div>
          {PRESET_AUTOMATIONS.map(preset => {
            const task = activePresetTask(tasks, preset.id);
            return (
              <div key={preset.id} className="v3-asst-preset-row" data-preset={preset.id}>
                <div className="v3-asst-preset-meta">
                  <strong>{preset.title}</strong>
                  <span className="faint">{task ? [task.dateKey, task.scheduledTime].filter(Boolean).join(" ") : preset.schedule} · {preset.desc}</span>
                </div>
                {task ? (
                  <PocketButton size="sm" variant="soft" aria-label={`停用${preset.title}`} title="停用并从日历移除" onClick={() => {
                    deleteTaskCard(task.id);
                    toast("已停用并从日历移除");
                  }}>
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
              <strong>从助理复盘</strong>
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
                      <PocketBadge tone="warn">唤醒主助理: {item.wokeMain.topic}</PocketBadge>
                    ) : null}
                    {item.skippedReason ? <span className="faint">跳过原因：{item.skippedReason}</span> : null}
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

export function AssistantInlineConfigSpace() {
  const toast = useToast();
  const cfg = assistantConfigStore.use((s) => s.config);
  const devicesMap = liveStore.use((s) => s.devices);
  const [settingsSubTab, setSettingsSubTab] = useState<AssistantTab>("models");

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
    if (refresh) toast(res.harnesses.length ? "已更新可用引擎" : "暂无可用的探测结果");
  }, [acp.deviceId, toast]);

  const loadModelsForHarness = useCallback(async (refresh = false) => {
    const request = ++modelRequest.current;
    setLoadingAcpModels(true);
    const res = await fetchAcpModels(acp.harness, acp.deviceId, refresh);
    if (request !== modelRequest.current) return;
    setAcpModels(res.models);
    setLoadingAcpModels(false);
    if (refresh) toast(res.models.length ? "已更新模型目录" : "暂无模型目录，可手动填写模型 ID");
  }, [acp.deviceId, acp.harness, toast]);

  useEffect(() => {
    if (mode !== "acp") return;
    setHarnesses([]);
    void loadHarnesses();
    return () => { harnessRequest.current++; };
  }, [mode, loadHarnesses]);
  useEffect(() => {
    if (mode !== "acp") return;
    setAcpModels([]);
    void loadModelsForHarness();
    return () => { modelRequest.current++; };
  }, [mode, loadModelsForHarness]);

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
    const opts: Array<{ value: string; label: string }> = [{ value: "", label: "跟随主助理模型链（推荐）" }];
    for (const m of cfg?.models ?? []) {
      opts.push({ value: `${m.provider}::${m.model}`, label: `${m.provider} / ${m.model}` });
    }
    return opts;
  }, [cfg?.models]);

  const saveDualModeAndSub = async () => {
    if (!cfg) return;
    setSavingEngine(true);
    try {
      await saveAssistantConfig({
        rev: cfg.rev,
        executionMode: mode,
        acp,
        subAssistant: subCfg,
      });
      toast("助理引擎与后台从助理设置已保存并生效");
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

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-inline-config-space">
      {/* Dual-mode engine card */}
      <PocketCard>
        <div className="stack" style={{ gap: 12 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <Bot size={15} />
              <strong>驱动模式</strong>
            </div>
            <PocketBadge tone={mode === "acp" ? "pink" : "neutral"}>

              {mode === "acp" ? `ACP · ${acp.harness}` : "模型直连模式"}
            </PocketBadge>
          </div>

          <div className="v3-asst-mode-cards">
            <button
              type="button"
              data-testid="assistant-mode-model-btn"
              className={`v3-asst-mode-card${mode === "model" ? " is-active" : ""}`}
              onClick={() => setMode("model")}
            >
              <strong>模型直连模式</strong>
              <span>中继直接调用下方模型队列，支持多服务商自动顺延回退</span>
            </button>
            <button
              type="button"
              data-testid="assistant-mode-acp-btn"
              className={`v3-asst-mode-card${mode === "acp" ? " is-active" : ""}`}
              onClick={() => setMode("acp")}
            >
              <strong>ACP Agent Harness 模式</strong>
              <span>通过在线电脑运行，支持选择模型和设置回退顺序</span>
            </button>
          </div>

          {mode === "acp" ? (
            <div className="stack" style={{ gap: 10, paddingTop: 4 }}>
              <div className="v3-asst-inline-grid-2">
                <div className="stack" style={{ gap: 4 }}>
                  <label className="faint">执行电脑主机</label>
                  <PocketSelect
                    ariaLabel="执行电脑主机"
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
                    <label className="faint">主 ACP Harness</label>
                    <button
                      type="button"
                      className="v3-asst-text-link"
                      onClick={() => void loadHarnesses(true)}
                    >
                      重新探测
                    </button>
                  </div>
                  <PocketSelect
                    ariaLabel="主 ACP Harness"
                    value={acp.harness}
                    onValueChange={(v) => setAcp((prev) => ({ ...prev, harness: v }))}
                    options={harnessOptions}
                  />
                </div>
              </div>

              <div className="v3-asst-inline-grid-2">
                <div className="stack" style={{ gap: 4 }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <label className="faint">自由选择模型 ID（可手填任意模型）</label>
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
                    placeholder="输入模型 ID，留空使用默认模型"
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
                  <label className="faint">思考深度与权限策略</label>
                  <div className="row" style={{ gap: 8 }}>
                    <PocketSelect
                      ariaLabel="思考深度"
                      value={acp.effort ?? ""}
                      onValueChange={(v) => setAcp((prev) => ({ ...prev, effort: v || undefined }))}
                      options={[...EFFORT_OPTIONS]}
                    />
                    <PocketSelect
                      ariaLabel="ACP 权限策略"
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
                <label className="faint">自动回退链（主模型限流、超时或崩溃时按序切换）</label>
                {(acp.fallbacks ?? []).map((fb, idx) => (
                  <div key={`${fb.harness ?? ""}-${fb.model ?? ""}-${idx}`} className="v3-asst-fallback-row">
                    <span className="mono">{idx + 1}.</span>
                    <PocketBadge tone="neutral">{fb.harness || acp.harness}</PocketBadge>
                    <span className="mono">{fb.model || "默认模型"}</span>
                    <button
                      type="button"
                      className="v3-asst-icon-del"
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
                    ariaLabel="备选 Harness"
                    value={fbHarness}
                    onValueChange={setFbHarness}
                    options={harnessOptions}
                  />
                  <PocketInput
                    mono
                    value={fbModel}
                    onChange={(e) => setFbModel(e.target.value)}
                    placeholder="备选模型 ID"
                  />
                  <PocketButton size="sm" variant="soft" onClick={addFallbackCandidate}>
                    <Plus size={12} />
                    <span>加回退</span>
                  </PocketButton>
                </div>
              </div>

              <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <strong>所有本地 ACP 不可用时自动回退到模型模式</strong>
                  <div className="faint" style={{ fontSize: 12 }}>
                    电脑关机、离线或全部 ACP 候选失败时，无缝回退到云端模型，绝不断联
                  </div>
                </div>
                <PocketSwitch
                  checked={acp.fallbackToModel !== false}
                  label="自动回退到模型模式"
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
                <strong>后台从助理</strong>
              </div>
              <PocketSwitch
                checked={subCfg.enabled}
                label="启用后台从助理"
                onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, enabled: v }))}
              />
            </div>
            {subCfg.enabled ? (
              <div className="stack" style={{ gap: 8 }}>
                <div className="stack" style={{ gap: 4 }}>
                  <label className="faint">后台从助理模型（可选用更快的轻量模型，或跟随主模型）</label>
                  <PocketSelect
                    ariaLabel="后台从助理模型"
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
                    label="自动提取并演进记忆（尊重主人规则，绝不覆盖置顶规则）"
                  />
                  <LabeledCheckRow
                    checked={subCfg.autoCalendar}
                    onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, autoCalendar: v }))}
                    label="自动划掉已完成日历项 & 根据语义新建动态定时任务"
                  />
                  <LabeledCheckRow
                    checked={subCfg.autoWake}
                    onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, autoWake: v }))}
                    label="重要/紧急事件主动唤醒主助理（防刷屏抑制重复播报）"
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
              <span>{savingEngine ? "保存中…" : "保存驱动与从助理配置"}</span>
            </PocketButton>
          </div>
        </div>
      </PocketCard>

      {/* Inline existing AssistantSettings (Providers, Model Queue, Voice, Prompts) */}
      <AssistantSettings subTab={settingsSubTab} onSubTab={setSettingsSubTab} />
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
