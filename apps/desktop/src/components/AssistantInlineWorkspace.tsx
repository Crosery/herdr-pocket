import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  Bot,
  Calendar,
  Check,
  ChevronRight,
  Clock,
  Cpu,
  Globe,
  Layers,
  Laptop,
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
  applyAssistantOnboarding,
  assistantConfigStore,
  assistantStore,
  fetchAcpHarnesses,
  fetchAcpModels,
  fetchSideAssistantAudit,
  loadAssistantConfig,
  saveAssistantConfig,
} from "../lib/assistant";
import { setAutoWakeSleepingOnOpen, setDefaultAutoResumeEnabled } from "../lib/autoResume";
import { liveStore } from "../lib/store";
import { taskBoardStore } from "../lib/taskBoardStore";
import { AssistantSettings, type AssistantTab } from "../views/settings/AssistantSettings";
import { AssistantMemoryPane } from "../views/settings/AssistantMemoryPane";
import {
  PocketBadge,
  PocketButton,
  PocketCard,
  PocketCheckbox,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";
import { XiaoyangOrb } from "./MascotAndVendor";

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
        if (e.key === "Enter" || e.key === " ") {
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

export type AssistantSpaceId = "chat" | "memories" | "automation" | "config";

export interface PresetAutomationItem {
  id: "daily_memory_digest" | "morning_briefing" | "rss_source_digest";
  title: string;
  schedule: string;
  desc: string;
  defaultChecked: boolean;
}

export const PRESET_AUTOMATIONS: readonly PresetAutomationItem[] = [
  {
    id: "daily_memory_digest",
    title: "每日全盘复盘与记忆整理",
    schedule: "每天 22:30 · 动态定时",
    desc: "自动汇总今天全机项目、Agent 进展与对话，提炼写入云端记忆网并自动划掉已完成日历项（小羊可动态改期或增删）",
    defaultChecked: true,
  },
  {
    id: "morning_briefing",
    title: "每日早间待办与项目速览",
    schedule: "每天 09:30 · 动态定时",
    desc: "汇总今日日历待办、过夜跑完的 Agent 与异常告警，帮你快速确定优先事项",
    defaultChecked: false,
  },
  {
    id: "rss_source_digest",
    title: "订阅源与连接器动态巡检",
    schedule: "定时巡检 · RSS/IM 来源",
    desc: "自动读取已接入的 RSS / GitHub / IM 连接器动态，交给后台从助理判断记记忆还是唤醒主助理",
    defaultChecked: false,
  },
];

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

/**
 * Codex Dot-inspired collapsible top-right Companion Card inside the Assistant chat canvas.
 * Yields automatically whenever an active AI Browser / OpenCU floating PiP occupies that corner.
 */
export function AssistantDotCompanionCard({
  onSelectSpace,
  onOpenBrowserHub,
  onStartOnboarding,
  hiddenByPip,
}: {
  onSelectSpace: (space: AssistantSpaceId) => void;
  onOpenBrowserHub: () => void;
  onStartOnboarding: () => void;
  hiddenByPip?: boolean;
}) {
  const cfg = assistantConfigStore.use((s) => s.config);
  const asst = assistantStore.use((s) => s);
  const devicesMap = liveStore.use((s) => s.devices);
  const [dismissed, setDismissed] = useState(false);

  const hostDevices = useMemo(
    () =>
      Object.values(devicesMap)
        .filter((d): d is Device => d.kind === "host")
        .sort((a, b) => Number(b.online) - Number(a.online)),
    [devicesMap],
  );

  if (hiddenByPip) return null;

  if (dismissed) {
    return (
      <button
        type="button"
        className="v3-dot-reopen-pill"
        data-testid="dot-companion-reopen"
        onClick={() => setDismissed(false)}
        title="展开助理资料与设备卡片"
      >
        <Sparkles size={13} />
        <span>{cfg?.name || "小羊"} · 状态</span>
      </button>
    );
  }

  const modeBadge =
    cfg?.executionMode === "acp"
      ? `ACP · ${cfg.acp?.harness || "omp"}${cfg.acp?.model ? `/${cfg.acp.model}` : ""}`
      : cfg?.models?.[0]?.model || "模型直连";
  const enabledConnectors = (cfg?.connectors ?? []).filter((c) => c.enabled);
  const subOn = cfg?.subAssistant?.enabled !== false;

  return (
    <aside className="v3-dot-card" data-testid="assistant-dot-companion-card" aria-label="助理资料与连接卡片">
      <div className="v3-dot-card-head">
        <div className="v3-dot-card-id">
          <XiaoyangOrb mood="idle" size={38} />
          <div className="v3-dot-card-title">
            <strong>{cfg?.name || "小羊"}</strong>
            <span className="faint">{asst.busy ? "正在处理" : "随时在线"}</span>
          </div>
        </div>
        <button
          type="button"
          className="v3-dot-card-close"
          aria-label="收起资料卡片"
          onClick={() => setDismissed(true)}
        >
          <X size={13} />
        </button>
      </div>

      <div className="v3-dot-engine-row" onClick={() => onSelectSpace("config")} role="button" tabIndex={0}>
        <Cpu size={13} />
        <span className="v3-dot-engine-label" title={modeBadge}>{modeBadge}</span>
        <ChevronRight size={13} />
      </div>

      <div className="v3-dot-quick-grid">
        <button
          type="button"
          className="v3-dot-quick-btn"
          data-testid="dot-quick-memories"
          onClick={() => onSelectSpace("memories")}
        >
          <Sparkles size={13} />
          <span>记忆 {asst.memorySummary?.totalNodes ?? 0}</span>
        </button>
        <button
          type="button"
          className="v3-dot-quick-btn"
          data-testid="dot-quick-automation"
          onClick={() => onSelectSpace("automation")}
        >
          <Clock size={13} />
          <span>定时与连接</span>
        </button>
      </div>

      <button
        type="button"
        className="v3-dot-connector-pill"
        data-testid="dot-connectors-btn"
        onClick={() => onSelectSpace("automation")}
      >
        <Webhook size={13} />
        <span>
          {enabledConnectors.length > 0
            ? `已连 ${enabledConnectors.map((c) => c.label).slice(0, 2).join(" · ")}`
            : "接入飞书 / RSS / IM 连接器"}
        </span>
      </button>

      <button
        type="button"
        className="v3-dot-link-row"
        data-testid="dot-browser-row"
        onClick={onOpenBrowserHub}
      >
        <Globe size={13} />
        <span>{cfg?.name || "小羊"}的 AI 浏览器</span>
      </button>

      <div className="v3-dot-sub-status">
        <Activity size={12} />
        <span>从助理后台复盘：{subOn ? "已开启" : "已暂停"}</span>
      </div>

      <div className="v3-dot-devices">
        <div className="v3-dot-section-label">设备</div>
        {hostDevices.length === 0 ? (
          <div className="faint" style={{ fontSize: 12 }}>暂未连接电脑主机</div>
        ) : (
          hostDevices.slice(0, 4).map((dev) => (
            <div key={dev.id} className="v3-dot-device-row">
              <Laptop size={13} />
              <div className="v3-dot-device-meta">
                <span className="v3-dot-device-name">{dev.name}</span>
                <span className="v3-dot-device-sub">
                  <i className={`v3-dot-presence${dev.online ? " is-on" : ""}`} />
                  {dev.online ? "在线 · 支持 ACP / 操控" : "离线"}
                </span>
              </div>
            </div>
          ))
        )}
      </div>

      {!cfg?.onboardingCompleted ? (
        <button
          type="button"
          className="v3-dot-onboard-trigger"
          data-testid="assistant-onboarding-trigger-btn"
          onClick={onStartOnboarding}
        >
          <Sparkles size={13} />
          <span>点此初始化小羊引导</span>
          <ChevronRight size={13} />
        </button>
      ) : null}
    </aside>
  );
}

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
  const [autoResumeOn, setAutoResumeOn] = useState(true);
  const [autoWakeSleeping, setAutoWakeSleeping] = useState(true);
  const [selectedPresets, setSelectedPresets] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const p of PRESET_AUTOMATIONS) init[p.id] = p.defaultChecked;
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
      setDefaultAutoResumeEnabled(autoResumeOn);
      setAutoWakeSleepingOnOpen(autoWakeSleeping);
      const res = await applyAssistantOnboarding({
        executionMode: mode,
        acp: {
          harness: acpHarness,
          model: acpModel.trim() || undefined,
          fallbackToModel: true,
          permissionMode: "auto",
        },
        subAssistant: {
          enabled: subEnabled,
          autoMemory: subEnabled,
          autoCalendar: subEnabled,
          autoWake: subEnabled,
        },
        presets: chosenPresets,
      });
      toast(
        res.seededTasks > 0
          ? `初始化完成，已创建 ${res.seededTasks} 条动态定时任务`
          : "小羊初始化配置已生效",
      );
      onApplied();
    } catch (e) {
      toast((e as Error).message || "初始化保存失败", true);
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
            所有项均由你按需开启，随时可在助理的「配置」与「定时与连接」空间里调整，无需弹窗打断。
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
              <strong>Agent Harness 模式（Orca ACP 机制）</strong>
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
                  placeholder="例如：claude-sonnet-4-6 / gpt-6.3-astra"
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
            label="后台从助理自动复盘（Ibuki 机制）"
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
            label="点进休眠/历史会话自动唤醒恢复（Orca 机制）"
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

/**
 * Inline Space: 定时与连接 (Orca dynamic scheduled tasks + IM/RSS connectors + Ibuki background sub-assistant audit).
 */
export function AssistantAutomationSpace({
  onBackToChat,
}: {
  onBackToChat: () => void;
}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((s) => s.config);
  const tasks = taskBoardStore.use((s) => s.tasks);
  const [auditItems, setAuditItems] = useState<SideAssistantAuditEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [seedingId, setSeedingId] = useState<string | null>(null);
  const [addingConn, setAddingConn] = useState(false);
  const [connKind, setConnKind] = useState<AssistantConnectorConfig["kind"]>("feishu");
  const [connLabel, setConnLabel] = useState("");
  const [connEndpoint, setConnEndpoint] = useState("");
  const [connNote, setConnNote] = useState("");

  const refreshAudit = useCallback(async () => {
    setLoadingAudit(true);
    try {
      const list = await fetchSideAssistantAudit(25);
      setAuditItems(list);
    } finally {
      setLoadingAudit(false);
    }
  }, []);

  useEffect(() => {
    void loadAssistantConfig();
    void refreshAudit();
  }, [refreshAudit]);

  const scheduledTasks = useMemo(
    () => tasks.filter((t) => Boolean(t.scheduledTime || t.triggerAssistant) && t.status !== "done"),
    [tasks],
  );

  const connectors = cfg?.connectors ?? [];

  const handleEnablePreset = async (presetId: PresetAutomationItem["id"]) => {
    setSeedingId(presetId);
    try {
      const res = await applyAssistantOnboarding({ presets: [presetId] });
      toast(res.seededTasks > 0 ? "已创建动态定时任务，小羊可随时调整" : "该预设任务已在日历中");
    } catch (e) {
      toast((e as Error).message || "创建预设失败", true);
    } finally {
      setSeedingId(null);
    }
  };

  const handleSaveConnectors = async (next: AssistantConnectorConfig[], msg: string) => {
    if (!cfg) return;
    try {
      await saveAssistantConfig({ rev: cfg.rev, connectors: next });
      toast(msg);
    } catch (e) {
      toast((e as Error).message || "保存连接器失败", true);
    }
  };

  const handleAddConnector = async () => {
    const label = connLabel.trim();
    if (!label) return;
    const nextItem: AssistantConnectorConfig = {
      id: `conn_${Date.now().toString(36)}`,
      kind: connKind,
      label,
      enabled: true,
      ...(connEndpoint.trim() ? { endpoint: connEndpoint.trim() } : {}),
      ...(connNote.trim() ? { note: connNote.trim() } : {}),
    };
    await handleSaveConnectors([...connectors, nextItem], `已接入连接器「${label}」`);
    setConnLabel("");
    setConnEndpoint("");
    setConnNote("");
    setAddingConn(false);
  };

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-automation-space">
      <div className="v3-asst-inline-head">
        <div>
          <h2>动态定时任务与 IM 连接器</h2>
          <p className="faint">
            预设定时任务本质是日历任务与来源绑定，小羊可通过对话随时动态改期、划掉或新建；IM 与 RSS 连接器入站后先交后台从助理复盘。
          </p>
        </div>
        <PocketButton size="sm" variant="ghost" onClick={onBackToChat}>
          回到对话
        </PocketButton>
      </div>

      {/* Section 1: Orca Preset Dynamic Scheduled Tasks */}
      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <Calendar size={15} />
              <strong>预设动态定时任务（Agent 可动态管理）</strong>
            </div>
            <PocketBadge tone="pink">{scheduledTasks.length} 条生效中</PocketBadge>
          </div>
          <div className="v3-asst-preset-list">
            {PRESET_AUTOMATIONS.map((preset) => {
              const activeTask = tasks.find(
                (t) => t.sourceRef === `preset:${preset.id}` && t.status !== "done",
              );
              return (
                <div key={preset.id} className="v3-asst-preset-row">
                  <div className="v3-asst-preset-meta">
                    <div className="row" style={{ gap: 8, alignItems: "center" }}>
                      <strong>{preset.title}</strong>
                      <PocketBadge tone={activeTask ? "mint" : "neutral"}>
                        {activeTask ? `已启用 · ${activeTask.scheduledTime || preset.schedule}` : preset.schedule}
                      </PocketBadge>
                    </div>
                    <span className="faint">{preset.desc}</span>
                  </div>
                  {activeTask ? (
                    <PocketBadge tone="mint">已入日历</PocketBadge>
                  ) : (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      disabled={seedingId === preset.id}
                      onClick={() => void handleEnablePreset(preset.id)}
                    >
                      <Plus size={12} />
                      <span>{seedingId === preset.id ? "开启中…" : "一键启用"}</span>
                    </PocketButton>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </PocketCard>

      {/* Section 2: IM & RSS Connectors (Orca + Ibuki unified) */}
      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <Webhook size={15} />
              <strong>IM 与 RSS 连接器</strong>
            </div>
            <PocketButton size="sm" variant="soft" onClick={() => setAddingConn((v) => !v)}>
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
                <PocketButton size="sm" variant="primary" disabled={!connLabel.trim()} onClick={() => void handleAddConnector()}>
                  保存连接器
                </PocketButton>
              </div>
            </div>
          ) : null}

          {connectors.length === 0 ? (
            <div className="faint" style={{ fontSize: 12.5 }}>
              暂未接入外部 IM 或 RSS 连接器。接入后可推送到 `/v1/assistant/connectors/ingest`，由后台从助理自动筛选记记忆、划日历或唤醒主助理。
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
                    <span className="faint mono">{c.endpoint || c.note || "入站事件连接器"}</span>
                  </div>
                  <div className="row" style={{ gap: 8, alignItems: "center" }}>
                    <PocketSwitch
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

      {/* Section 3: Background Sub-Assistant ("从助理") Audit Feed */}
      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <Activity size={15} />
              <strong>后台从助理最近复盘记录</strong>
            </div>
            <PocketButton size="sm" variant="ghost" disabled={loadingAudit} onClick={() => void refreshAudit()}>
              <RefreshCw size={12} />
              <span>刷新</span>
            </PocketButton>
          </div>
          {auditItems.length === 0 ? (
            <div className="faint" style={{ fontSize: 12.5 }}>
              尚无复盘记录。当你和小羊对话、Agent 跑完任务或连接器收到动态后，后台从助理的记忆提炼、日历划掉与唤醒决策会实时记录在此。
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
                    {item.memoryOps.map((m, idx) => (
                      <PocketBadge key={`m-${idx}`} tone="mint">
                        记忆 {m.op}: {m.title}
                      </PocketBadge>
                    ))}
                    {item.calendarOps.map((c, idx) => (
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

/**
 * Inline Space: 配置 (NO modal popup!).
 * Houses Dual-Mode Engine (Model mode + Orca-style ACP Agent Harness with free model selection & fallback chain),
 * Ibuki Background Sub-Assistant model settings, plus inline Providers / Voice / Prompts tabs.
 */
export function AssistantInlineConfigSpace({
  onBackToChat,
  onOpenOnboarding,
}: {
  onBackToChat: () => void;
  onOpenOnboarding: () => void;
}) {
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
    void loadAssistantConfig();
  }, []);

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

  const loadHarnesses = useCallback(async (refresh = false) => {
    const res = await fetchAcpHarnesses(acp.deviceId, refresh);
    setHarnesses(res.harnesses);
  }, [acp.deviceId]);

  const loadModelsForHarness = useCallback(async (harnessId: string, refresh = false) => {
    if (!harnessId) return;
    setLoadingAcpModels(true);
    try {
      const res = await fetchAcpModels(harnessId, acp.deviceId, refresh);
      setAcpModels(res.models);
    } finally {
      setLoadingAcpModels(false);
    }
  }, [acp.deviceId]);

  useEffect(() => {
    if (mode === "acp") {
      void loadHarnesses(false);
      void loadModelsForHarness(acp.harness, false);
    }
  }, [mode, acp.harness, loadHarnesses, loadModelsForHarness]);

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
      toast((e as Error).message || "保存失败", true);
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
      <div className="v3-asst-inline-head">
        <div>
          <h2>助理空间配置</h2>
          <p className="faint">
            直接在助理空间内调整驱动模式、ACP Harness 与回退链、后台从助理及模型服务商，无需弹出独立设置弹窗。
          </p>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <PocketButton size="sm" variant="soft" onClick={onOpenOnboarding}>
            <Sparkles size={13} />
            <span>重新打开初始化引导</span>
          </PocketButton>
          <PocketButton size="sm" variant="ghost" onClick={onBackToChat}>
            回到对话
          </PocketButton>
        </div>
      </div>

      {/* Dual-mode engine card */}
      <PocketCard>
        <div className="stack" style={{ gap: 12 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <Bot size={15} />
              <strong>驱动模式：模型直连 vs Orca 风格 ACP Agent Harness</strong>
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
              <span>参考 Orca ACP 协议，调用本机 Agent Harness，支持自由选模型、多模型/跨 Harness 自动回退及兜底回退云端模型</span>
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
                      onClick={() => void loadModelsForHarness(acp.harness, true)}
                    >
                      {loadingAcpModels ? "拉取中…" : "刷新目录"}
                    </button>
                  </div>
                  <PocketInput
                    mono
                    value={acp.model ?? ""}
                    onChange={(e) => setAcp((prev) => ({ ...prev, model: e.target.value }))}
                    placeholder="留空默认，或输入如 claude-sonnet-4-6 / gpt-6.3-astra"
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
                    placeholder="备选模型 ID（如 gemini-3-pro / gpt-5.4）"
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

          {/* Ibuki-style Background Sub-Assistant ("从助理") */}
          <div className="stack" style={{ gap: 10 }}>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <div className="v3-asst-card-title">
                <Layers size={15} />
                <strong>后台从助理（Ibuki 自动记忆 / 划日历 / 唤醒管线）</strong>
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

/**
 * Inline Space: 记忆 (renders AssistantMemoryPane directly inside Assistant workspace without modal).
 */
export function AssistantInlineMemoriesSpace({
  onBackToChat,
}: {
  onBackToChat: () => void;
}) {
  return (
    <div className="v3-asst-inline-page" data-testid="assistant-inline-memories-space">
      <div className="v3-asst-inline-head">
        <div>
          <h2>记忆网与来源溯源</h2>
          <p className="faint">
            查看对话、Agent 轨迹与后台从助理自动提炼的长期记忆，支持按来源筛选并一键回到原会话或原任务。
          </p>
        </div>
        <PocketButton size="sm" variant="ghost" onClick={onBackToChat}>
          回到对话
        </PocketButton>
      </div>
      <AssistantMemoryPane />
    </div>
  );
}
