import { memo, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  Calendar,
  Database,
  FolderSearch,
  GitBranch,
  Globe,
  Inbox,
  Loader2,
  MessageSquare,
  Monitor,
  PanelRight,
  Plus,
  Radio,
  RefreshCw,
  Rss,
  Settings,
  Sparkles,
  Terminal,
  Trash2,
  Webhook,
  Wrench,
} from "lucide-react";
import type { Agent, AssistantPluginId } from "@herdr-pocket/protocol";
import {
  ASSISTANT_SOURCE_META,
  addAssistantSource,
  assistantSourcesStore,
  refreshAssistantSource,
  removeAssistantSource,
  setPocketInternalSourceEnabled,
  syncLegacyUpstreamFeedsToAssistantSources,
  toggleAssistantSource,
  type AssistantSourceKind,
} from "../lib/assistantSourcesStore";
import {
  assistantStore,
  loadAssistantSettings,
  resolveAssistantPlugins,
  updateAssistantSettings,
} from "../lib/assistant";
import { useClientConfig } from "../lib/config";
import { pluginStore } from "../lib/extensions";
import { liveStore } from "../lib/store";
import { importUpstreamItemToBoard, taskBoardStore } from "../lib/taskBoardStore";
import {
  jumpFromAssistantToAgent,
  openSettingsFrame,
  openTasksTab,
  setWorkbenchMode,
} from "../shell/shellStore";
import { listGroup } from "../shell/agentInfo";
import { AssistantView } from "../views/AssistantView";
import { VendorIcon } from "./MascotAndVendor";
import { PocketBadge, PocketButton, PocketIconButton, PocketInput, PocketModal, PocketSelect, PocketSwitch, useToast } from "./PocketUI";

type RailTab = "sources" | "tools";

const EXTERNAL_SOURCE_KINDS: ReadonlyArray<{
  kind: Exclude<AssistantSourceKind, "pocket">;
  label: string;
  desc: string;
  icon: typeof Globe;
}> = [
  { kind: "github", label: "GitHub", desc: "Issues / Releases 仓库动态", icon: GitBranch },
  { kind: "rss", label: "RSS / Atom", desc: "订阅源与变更日志", icon: Rss },
  { kind: "qq", label: "QQ", desc: "机器人 / 群消息桥接", icon: MessageSquare },
  { kind: "webhook", label: "Webhook", desc: "外部系统入站推送", icon: Webhook },
  { kind: "custom", label: "自定义", desc: "自建事件源 / 接口", icon: Radio },
];

interface AssistantToolSpec {
  id: string;
  pluginId?: AssistantPluginId;
  title: string;
  about: string;
  scope: string;
  icon: typeof Globe;
  alwaysOn?: boolean;
  externalCheck?: () => { enabled: boolean; actionLabel: string; onAction: () => void };
}

/**
 * Pure Assistant Mode (`workbenchMode === "assistant"`):
 * ChatUI-parity conversation center paired with a clean two-pillar Inspector Rail:
 *   1. 「来源 (Sources)」— Herdr Pocket internal messages, QQ, Webhook, Custom, GitHub, RSS/Atom
 *   2. 「工具 (Tools)」— clear overview & toggles of what the assistant can operate in Pocket
 */
export const PureAssistantStage = memo(function PureAssistantStage() {
  const toast = useToast();
  const agentsMap = liveStore.use((s) => s.agents);
  const devicesMap = liveStore.use((s) => s.devices);
  const feeds = taskBoardStore.use((s) => s.feeds);
  const sourcesState = assistantSourcesStore.use((s) => s);
  const asstSettings = assistantStore.use((s) => s.settings);
  const clientCfg = useClientConfig();
  const installedPlugins = pluginStore.use((s) => s.installed);

  const [railOpen, setRailOpen] = useState(true);
  const [railTab, setRailTab] = useState<RailTab>("sources");
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [draftKind, setDraftKind] = useState<Exclude<AssistantSourceKind, "pocket">>("github");
  const [draftFeedKind, setDraftFeedKind] = useState<"github-issues" | "github-releases">("github-issues");
  const [draftName, setDraftName] = useState("");
  const [draftTarget, setDraftTarget] = useState("");
  const [draftDesc, setDraftDesc] = useState("");
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [pocketExpanded, setPocketExpanded] = useState(true);
  const [togglingTool, setTogglingTool] = useState<string | null>(null);

  useEffect(() => {
    syncLegacyUpstreamFeedsToAssistantSources();
    void loadAssistantSettings().catch(() => {});
  }, []);

  const fleet = useMemo(() => {
    const blocked: Agent[] = [];
    const working: Agent[] = [];
    for (const arr of Object.values(agentsMap)) {
      for (const a of arr) {
        if (a.isShell || a.exitedToShell) continue;
        const g = listGroup(a, devicesMap);
        if (g === "blocked") blocked.push(a);
        else if (g === "working") working.push(a);
      }
    }
    return { blocked, working };
  }, [agentsMap, devicesMap]);

  const activePlugins = useMemo(
    () => resolveAssistantPlugins(asstSettings?.plugins),
    [asstSettings],
  );

  const aiBrowserEnabled = Boolean(clientCfg.plugins?.aiBrowser);
  const openCuInstalled = useMemo(
    () =>
      Boolean(clientCfg.plugins?.computerUse) ||
      installedPlugins.some((p) => p.enabled && /opencu|computer-use/i.test(p.pack.id)),
    [clientCfg.plugins?.computerUse, installedPlugins],
  );

  const toolSpecs = useMemo<AssistantToolSpec[]>(
    () => [
      {
        id: "herdr",
        pluginId: "herdr",
        title: "空间与会话操控",
        about: "查看所有电脑上的空间与 Agent 状态、发消息、跨会话 HRP 协同",
        scope: "Pocket 核心",
        icon: Terminal,
      },
      {
        id: "tasks-trace",
        title: "任务记录与云端追溯",
        about: "把对话与来源条目转为任务，记录完成目标、AI 执行结果与原会话快照",
        scope: "内置",
        icon: Calendar,
        alwaysOn: true,
      },
      {
        id: "uniflo",
        pluginId: "uniflo",
        title: "历史会话与花费检索",
        about: "跨设备检索过往对话、用量统计与 API 花费",
        scope: "Uniflo",
        icon: Database,
      },
      {
        id: "workspace",
        pluginId: "workspace",
        title: "工作区代码与 Git",
        about: "读取文件、检索代码符号、检查仓库分支与提交记录",
        scope: "本地仓库",
        icon: FolderSearch,
      },
      {
        id: "webfetch",
        pluginId: "webfetch",
        title: "网页正文阅读",
        about: "抓取公开网页、文档与发布页内容供总结分析",
        scope: "网络",
        icon: BookOpen,
      },
      {
        id: "ai-browser",
        title: "AI 浏览器",
        about: "在受控本地浏览器中浏览页面、填写表单与自动化操作",
        scope: "实验能力",
        icon: Globe,
        externalCheck: () => ({
          enabled: aiBrowserEnabled,
          actionLabel: aiBrowserEnabled ? "管理" : "前往开启",
          onAction: () => openSettingsFrame("experimental"),
        }),
      },
      {
        id: "opencu",
        title: "OpenCU 桌面操控",
        about: "跨应用识别界面元素并执行桌面级辅助操作",
        scope: "实验能力",
        icon: Monitor,
        externalCheck: () => ({
          enabled: openCuInstalled,
          actionLabel: openCuInstalled ? "管理" : "前往开启",
          onAction: () => openSettingsFrame("experimental"),
        }),
      },
      {
        id: "webhooks",
        pluginId: "webhooks",
        title: "外部 Webhook 推送",
        about: "将助理汇总与状态变化主动推送至外部服务",
        scope: "外联",
        icon: Webhook,
      },
    ],
    [aiBrowserEnabled, openCuInstalled],
  );

  const enabledSourcesCount =
    (sourcesState.pocketInternalEnabled ? 1 : 0) +
    sourcesState.sources.filter((s) => s.enabled).length;
  const enabledToolsCount = toolSpecs.filter((t) => {
    if (t.alwaysOn) return true;
    if (t.pluginId) return Boolean(activePlugins[t.pluginId]);
    return t.externalCheck?.().enabled ?? false;
  }).length;

  const handleTogglePlugin = async (pluginId: AssistantPluginId, nextOn: boolean) => {
    setTogglingTool(pluginId);
    try {
      await updateAssistantSettings({ plugins: { ...activePlugins, [pluginId]: nextOn } });
      toast(nextOn ? "已启用工具" : "已停用工具");
    } catch (e) {
      toast((e as Error).message || "更新工具状态失败", true);
    } finally {
      setTogglingTool(null);
    }
  };

  const handleAddSource = () => {
    const target = draftTarget.trim();
    if (!target) {
      toast("请填写来源地址或标识", true);
      return;
    }
    const created = addAssistantSource({
      kind: draftKind,
      name: draftName.trim() || target,
      target,
      description: draftDesc.trim() || undefined,
      ...(draftKind === "github" ? { feedKind: draftFeedKind } : {}),
    });
    setDraftName("");
    setDraftTarget("");
    setDraftDesc("");
    setAddSourceOpen(false);
    toast(`已添加来源：${created.name}`);
    if (created.kind === "github" || created.kind === "rss") {
      setSyncingId(created.id);
      void refreshAssistantSource(created.id)
        .then((n) => {
          if (n > 0) toast(`已拉取 ${n} 条动态`);
        })
        .finally(() => setSyncingId(null));
    }
  };

  const handleRefreshSource = async (id: string) => {
    setSyncingId(id);
    try {
      const n = await refreshAssistantSource(id);
      toast(n > 0 ? `已拉取 ${n} 条最新条目` : "已检查来源状态");
    } catch (e) {
      toast((e as Error).message || "刷新失败", true);
    } finally {
      setSyncingId(null);
    }
  };

  return (
    <div className="v3-assistant-stage" data-testid="pure-assistant-stage">
      <header className="v3-asst-topbar" data-tauri-drag-region="deep">
        <div className="v3-asst-topbar-left">
          <button
            type="button"
            className="v3-asst-back-btn"
            data-testid="mode-switch-work"
            onClick={() => setWorkbenchMode("work")}
          >
            <ArrowLeft size={13.5} />
            <span>返回工作台</span>
          </button>
          <span className="v3-asst-topbar-sep" aria-hidden="true" />
          <span className="v3-asst-topbar-brand">
            <Sparkles size={13} />
            <span>私人助理</span>
          </span>
          <span className="v3-asst-live-summary mono num">
            {fleet.blocked.length > 0 ? `${fleet.blocked.length} 待确认 · ` : ""}
            {fleet.working.length} 运行中
          </span>
        </div>

        <div className="v3-asst-topbar-right">
          <PocketButton size="sm" variant="ghost" onClick={() => openTasksTab()}>
            <Calendar size={13} />
            <span>任务</span>
          </PocketButton>
          <PocketIconButton
            size="sm"
            tooltip="助理设置"
            onClick={() => openSettingsFrame("assistant")}
          >
            <Settings size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            active={railOpen}
            tooltip={railOpen ? "收起来源与工具" : "展开来源与工具"}
            onClick={() => setRailOpen((v) => !v)}
          >
            <PanelRight size={14} />
          </PocketIconButton>
        </div>
      </header>

      <div className="v3-asst-body">
        <main className="v3-asst-center">
          <AssistantView
            fullStage
            onOpenAgent={(key) => jumpFromAssistantToAgent(key)}
          />
        </main>

        {railOpen ? (
          <aside className="v3-asst-rail" aria-label="助理来源与工具">
            <div className="v3-asst-rail-tabs" role="tablist" aria-label="来源与工具切换">
              <button
                type="button"
                role="tab"
                aria-selected={railTab === "sources"}
                data-testid="assistant-rail-tab-sources"
                className={`v3-asst-rail-tab${railTab === "sources" ? " is-active" : ""}`}
                onClick={() => setRailTab("sources")}
              >
                <Inbox size={13} />
                <span>来源</span>
                <span className="v3-asst-rail-count mono num">{enabledSourcesCount}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={railTab === "tools"}
                data-testid="assistant-rail-tab-tools"
                className={`v3-asst-rail-tab${railTab === "tools" ? " is-active" : ""}`}
                onClick={() => setRailTab("tools")}
              >
                <Wrench size={13} />
                <span>工具</span>
                <span className="v3-asst-rail-count mono num">{enabledToolsCount}</span>
              </button>
            </div>

            {railTab === "sources" ? (
              <div className="v3-asst-rail-scroll" data-testid="assistant-sources-panel">
                <div className="v3-asst-panel-head">
                  <span className="v3-asst-panel-desc">助理自动监听并汇总以下消息来源</span>
                  <PocketButton size="sm" variant="primary" data-testid="assistant-add-source-btn" onClick={() => setAddSourceOpen(true)}>
                    <Plus size={12.5} />
                    <span>添加来源</span>
                  </PocketButton>
                </div>

                {/* Built-in Pillar: Herdr Pocket Internal Messages */}
                <div className={`v3-src-card is-builtin${sourcesState.pocketInternalEnabled ? "" : " is-off"}`}>
                  <div className="v3-src-card-top">
                    <button
                      type="button"
                      className="v3-src-card-ident"
                      onClick={() => setPocketExpanded((v) => !v)}
                    >
                      <span className="v3-src-ic is-pink"><Sparkles size={14} /></span>
                      <span className="v3-src-meta">
                        <strong>Herdr Pocket 内部消息</strong>
                        <small>全机 Agent 汇报 · 等你确认 · HRP 跨会话</small>
                      </span>
                    </button>
                    <PocketSwitch
                      checked={sourcesState.pocketInternalEnabled}
                      onCheckedChange={setPocketInternalSourceEnabled}
                      label="Herdr Pocket 内部消息"
                    />
                  </div>
                  {sourcesState.pocketInternalEnabled && pocketExpanded ? (
                    <div className="v3-src-pocket-list">
                      {fleet.blocked.length === 0 && fleet.working.length === 0 ? (
                        <div className="v3-src-empty-inline">当前所有电脑上的 Agent 均安静待命</div>
                      ) : (
                        [...fleet.blocked, ...fleet.working].slice(0, 6).map((a) => {
                          const isBlocked = fleet.blocked.includes(a);
                          const hostName = devicesMap[a.deviceId]?.name || a.deviceId;
                          return (
                            <button
                              key={a.key}
                              type="button"
                              className={`v3-asst-agent-row${isBlocked ? " is-blocked" : ""}`}
                              onClick={() => jumpFromAssistantToAgent(a.key)}
                            >
                              <VendorIcon harness={a.harness || "agent"} isShell={false} size={13} />
                              <div className="v3-asst-agent-meta">
                                <span className="truncate">{a.title || a.localId}</span>
                                <span className="v3-asst-agent-sub truncate">{hostName}{a.where ? ` · ${a.where}` : ""}</span>
                              </div>
                              <span className={`v3-asst-state${isBlocked ? " is-blocked" : " is-working"}`}>
                                {isBlocked ? "等你" : "运行"}
                              </span>
                              <ArrowUpRight size={11.5} className="v3-asst-jump-ic" />
                            </button>
                          );
                        })
                      )}
                    </div>
                  ) : null}
                </div>

                {/* External Sources: QQ, Webhook, Custom, GitHub, RSS/Atom */}
                <div className="v3-src-section-title">外部与上游来源（{sourcesState.sources.length}）</div>
                {sourcesState.sources.length === 0 ? (
                  <div className="v3-src-empty-box">
                    <p>可接入 QQ、Webhook、自定义事件源，以及 GitHub Issues / Releases 与 RSS / Atom 订阅。</p>
                    <PocketButton size="sm" variant="soft" onClick={() => setAddSourceOpen(true)}>
                      <Plus size={12.5} />
                      <span>接入第一个来源</span>
                    </PocketButton>
                  </div>
                ) : (
                  <div className="v3-src-list">
                    {sourcesState.sources.map((src) => {
                      const meta = ASSISTANT_SOURCE_META[src.kind];
                      const feed = src.linkedFeedId ? feeds.find((f) => f.id === src.linkedFeedId) : null;
                      const feedItems = feed?.items ?? [];
                      return (
                        <div key={src.id} className={`v3-src-card${src.enabled ? "" : " is-off"}`}>
                          <div className="v3-src-card-top">
                            <div className="v3-src-card-ident">
                              <PocketBadge tone={meta.badgeTone}>{meta.shortLabel}</PocketBadge>
                              <span className="v3-src-meta">
                                <strong className="truncate">{src.name}</strong>
                                <small className="truncate mono">{src.target}</small>
                              </span>
                            </div>
                            <div className="v3-src-actions">
                              {src.kind === "github" || src.kind === "rss" ? (
                                <button
                                  type="button"
                                  className="v3-src-ic-btn"
                                  title="立即拉取最新内容"
                                  disabled={syncingId === src.id}
                                  onClick={() => void handleRefreshSource(src.id)}
                                >
                                  {syncingId === src.id ? <Loader2 size={12} className="pk-spin" /> : <RefreshCw size={12} />}
                                </button>
                              ) : null}
                              <PocketSwitch
                                checked={src.enabled}
                                onCheckedChange={(v) => toggleAssistantSource(src.id, v)}
                                label={src.name}
                              />
                              <button
                                type="button"
                                className="v3-src-ic-btn is-danger"
                                title="移除来源"
                                onClick={() => {
                                  removeAssistantSource(src.id);
                                  toast(`已移除来源：${src.name}`);
                                }}
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          </div>
                          {src.lastError ? <div className="v3-src-err">{src.lastError}</div> : null}
                          {src.enabled && feedItems.length > 0 ? (
                            <div className="v3-src-feed-items">
                              {feedItems.slice(0, 3).map((fi) => (
                                <div key={fi.id} className="v3-src-feed-row">
                                  <span className="truncate" title={fi.title}>{fi.title}</span>
                                  <button
                                    type="button"
                                    className="v3-src-import-btn"
                                    disabled={Boolean(fi.importedTaskId)}
                                    onClick={() => {
                                      if (!src.linkedFeedId) return;
                                      const created = importUpstreamItemToBoard(src.linkedFeedId, fi.id);
                                      if (created) toast(`已转为任务：${created.title}`);
                                    }}
                                  >
                                    {fi.importedTaskId ? "已转任务" : "+ 转任务"}
                                  </button>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className="v3-asst-rail-scroll" data-testid="assistant-tools-panel">
                <div className="v3-asst-panel-head">
                  <span className="v3-asst-panel-desc">小羊可直接调用以下能力操作 Pocket</span>
                </div>
                <div className="v3-tool-list">
                  {toolSpecs.map((tool) => {
                    const Icon = tool.icon;
                    const ext = tool.externalCheck?.();
                    const isOn = tool.alwaysOn ? true : tool.pluginId ? Boolean(activePlugins[tool.pluginId]) : Boolean(ext?.enabled);
                    return (
                      <div key={tool.id} className={`v3-tool-card${isOn ? "" : " is-off"}`}>
                        <div className="v3-tool-ic"><Icon size={14} /></div>
                        <div className="v3-tool-body">
                          <div className="v3-tool-head">
                            <strong>{tool.title}</strong>
                            <span className="v3-tool-scope">{tool.scope}</span>
                          </div>
                          <p>{tool.about}</p>
                        </div>
                        <div className="v3-tool-ctrl">
                          {tool.alwaysOn ? (
                            <PocketBadge tone="mint">已就绪</PocketBadge>
                          ) : tool.pluginId ? (
                            <PocketSwitch
                              checked={isOn}
                              disabled={togglingTool === tool.pluginId}
                              onCheckedChange={(v) => void handleTogglePlugin(tool.pluginId!, v)}
                              label={tool.title}
                            />
                          ) : ext ? (
                            <button type="button" className="v3-tool-link-btn" onClick={ext.onAction}>
                              {ext.actionLabel}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </aside>
        ) : null}
      </div>

      {/* Spacious, clean Add Source Modal (moved from Tasks into Assistant) */}
      <PocketModal
        open={addSourceOpen}
        onOpenChange={setAddSourceOpen}
        title="添加消息来源"
        subtitle="接入后小羊可自动跟踪动态，并支持一键转为任务"
        width={520}
      >
        <div className="v3-add-src-form" data-testid="assistant-add-source-modal">
          <div className="v3-add-src-kinds" role="radiogroup" aria-label="来源类型">
            {EXTERNAL_SOURCE_KINDS.map((k) => {
              const Icon = k.icon;
              const active = draftKind === k.kind;
              return (
                <button
                  key={k.kind}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`v3-add-src-kind${active ? " is-active" : ""}`}
                  onClick={() => setDraftKind(k.kind)}
                >
                  <Icon size={15} />
                  <strong>{k.label}</strong>
                  <span>{k.desc}</span>
                </button>
              );
            })}
          </div>

          {draftKind === "github" ? (
            <div className="stack" style={{ gap: 6 }}>
              <label className="faint">订阅内容</label>
              <PocketSelect
                value={draftFeedKind}
                onValueChange={(v) => setDraftFeedKind(v === "github-releases" ? "github-releases" : "github-issues")}
                options={[
                  { value: "github-issues", label: "GitHub Issues（问题与需求）" },
                  { value: "github-releases", label: "GitHub Releases（版本发布）" },
                ]}
              />
            </div>
          ) : null}

          <div className="stack" style={{ gap: 6 }}>
            <label className="faint">来源名称</label>
            <PocketInput
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              placeholder={`例如：${ASSISTANT_SOURCE_META[draftKind].label}`}
            />
          </div>

          <div className="stack" style={{ gap: 6 }}>
            <label className="faint">接入地址 / 仓库标识</label>
            <PocketInput
              mono
              value={draftTarget}
              onChange={(e) => setDraftTarget(e.target.value)}
              placeholder={ASSISTANT_SOURCE_META[draftKind].placeholder}
            />
            <div className="faint" style={{ fontSize: 11.5 }}>{ASSISTANT_SOURCE_META[draftKind].hint}</div>
          </div>

          <div className="stack" style={{ gap: 6 }}>
            <label className="faint">备注（可选）</label>
            <PocketInput
              value={draftDesc}
              onChange={(e) => setDraftDesc(e.target.value)}
              placeholder="如监听的群号、过滤关键词或用途说明"
            />
          </div>

          <div className="row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
            <PocketButton variant="ghost" onClick={() => setAddSourceOpen(false)}>取消</PocketButton>
            <PocketButton variant="primary" disabled={!draftTarget.trim()} onClick={handleAddSource}>
              <Plus size={13} />
              <span>确认接入</span>
            </PocketButton>
          </div>
        </div>
      </PocketModal>
    </div>
  );
});
