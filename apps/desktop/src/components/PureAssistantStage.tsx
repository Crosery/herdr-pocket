import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Calendar,
  ChevronRight,
  Clock,
  Database,
  FolderSearch,
  GitBranch,
  Globe,
  Inbox,
  KeyRound,
  Loader2,
  MessageSquare,
  Monitor,
  MoreHorizontal,
  Phone,
  Plus,
  Radio,
  RefreshCw,
  Rss,
  Search,
  X,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  Webhook,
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
  assistantActionError,
  assistantStore,
  clearAssistantThread,
  loadAssistantSettings,
  loadAssistantWebSearch,
  resolveAssistantPlugins,
  saveAssistantWebSearch,
  updateAssistantSettings,
  type AssistantWebSearchView,
} from "../lib/assistant";
import { ASSISTANT_CU_AGENT_KEY } from "../lib/aiBrowserPip";
import { useClientConfig } from "../lib/config";
import { pluginStore } from "../lib/extensions";
import { AiBrowserFloatingPiP } from "./AiBrowserFloatingPiP";
import {
  AssistantAutomationSpace,
  AssistantConnectorSpace,
  assistantStageFit,
  assistantWorkspaceLayout,
  toggleAssistantSpace,
  useAssistantDisplayName,
  AssistantDotCompanionCard,
  AssistantInlineConfigSpace,
  AssistantInlineMemoriesSpace,
  AssistantInlineOnboarding,
  type AssistantSpaceId,
} from "./AssistantInlineWorkspace";
import { liveStore, settingsStore } from "../lib/store";
import { assistantAvatarStore, resolveCompanionCharacter, resolveCompanionMoodAsset } from "../lib/assistantAvatarStore";
import { assetUrl } from "../lib/bridge";
import { clearAgentDriverThread } from "../lib/assistantDriver";
import { dismissVoiceMessage, hangupVoiceCall, startVoiceCall, voiceCallStore } from "../lib/voiceCall";

import { importUpstreamItemToBoard, taskBoardStore } from "../lib/taskBoardStore";
import {
  jumpFromAssistantToAgent,
  openBrowserHub,
  openSettingsFrame,
  openTasksTab,
  setWorkbenchMode,
} from "../shell/shellStore";
import { listGroup } from "../shell/agentInfo";
import { AssistantView as FullStageChat } from "../views/AssistantView";
import { VendorIcon } from "./MascotAndVendor";
import {
  overlayStore,
  PocketBadge,
  PocketButton,
  PocketIconButton,
  PocketInput,
  PocketModal,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";

type SheetTab = "sources" | "tools" | null;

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

function useFleet() {
  const agentsMap = liveStore.use(s => s.agents);
  const devicesMap = liveStore.use(s => s.devices);
  return useMemo(() => {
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

}

const DRAWER_TITLES = {
  automation: "活动与定时", config: "自定义", memories: "记忆网", connectors: "连接器", onboarding: "引导与预设",
};
type DrawerId = keyof typeof DRAWER_TITLES;
type SelectSpace = (space: AssistantSpaceId) => void;

const AssistantHeader = memo(function AssistantHeader({
  working, blocked, drawer, showCard, toggleCard, selectSpace, openSources, onCall, onClear,
}: {
  working: number;
  blocked: number;
  drawer: DrawerId | null;
  showCard: boolean;
  toggleCard: () => void;
  selectSpace: SelectSpace;
  openSources: () => void;
  onCall: () => void;
  onClear: () => void;
}) {
  const name = useAssistantDisplayName();
  const avatarId = assistantAvatarStore.use(s => s.avatarId);
  const portrait = resolveCompanionMoodAsset(resolveCompanionCharacter(avatarId).id, "idle", { staticOnly: true });
  const inCall = voiceCallStore.use(s => s.status !== "idle");
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const customizing = drawer === "config" || drawer === "memories" || drawer === "connectors";
  useEffect(() => {
    if (!menuOpen) return;
    const dismiss = (event: Event) => {
      const node = event.target as Node;
      if (!menuRef.current?.contains(node) && !trigger.current?.contains(node)) setMenuOpen(false);
    };
    menuRef.current?.querySelector("button")?.focus();
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss);
    };
  }, [menuOpen]);
  const choose = (action: () => void) => {
    setMenuOpen(false);
    trigger.current?.focus();
    action();
  };
  return (
    <header className="v3-asst-topbar is-quiet" data-tauri-drag-region="deep">
      <div className="v3-asst-topbar-left">
        <PocketButton variant="ghost" className="v3-asst-return" aria-label="返回工作页" data-testid="mode-switch-work"
          onClick={() => setWorkbenchMode("work")}><ArrowLeft size={15} /><span>工作页</span></PocketButton>
        <PocketButton variant="ghost" className="v3-asst-running" data-testid="assistant-sources-open-btn"
          aria-label={`消息来源，${working} 个在跑`} title={`查看消息来源，${blocked} 个在等你`} onClick={openSources}>
          {working > 0 && <span className="v3-asst-status-eq" aria-hidden="true"><i /><i /><i /></span>}
          <span>{working}<span className="v3-running-label"> 个在跑</span></span>
        </PocketButton>
      </div>
      <PocketButton variant="ghost" className="v3-dot-identity" data-testid="assistant-profile-toggle"
        onClick={toggleCard} aria-controls="assistant-profile" aria-expanded={showCard} title={showCard ? "收起资料卡片" : "展开资料卡片"}>
        <img src={assetUrl(portrait)} alt="" width="24" height="24" />
        <span>{name}</span><ChevronRight size={13} aria-hidden="true" />
      </PocketButton>
      <div className="v3-asst-topbar-right">
        <PocketIconButton size="sm" tooltip={inCall ? "挂断通话" : "发起通话"} active={inCall} onClick={onCall}>
          <Phone size={16} />
        </PocketIconButton>
        <PocketIconButton size="sm" tooltip="活动与定时" data-testid="dot-quick-automation" active={drawer === "automation"}
          aria-expanded={drawer === "automation"} onClick={() => selectSpace("automation")}><Clock size={16} /></PocketIconButton>
        <PocketIconButton size="sm" tooltip="自定义" data-testid="assistant-inline-config-btn" active={customizing}
          aria-expanded={customizing} onClick={() => selectSpace(customizing ? "chat" : "config")}><SlidersHorizontal size={16} /></PocketIconButton>
        <PocketIconButton size="sm" tooltip="更多" ref={trigger} aria-haspopup="menu" aria-expanded={menuOpen}
          active={menuOpen} onClick={() => setMenuOpen(open => !open)}><MoreHorizontal size={17} /></PocketIconButton>
        {menuOpen && (
          <div role="menu" aria-label="更多" className="v3-dot-menu" ref={menuRef} onKeyDown={event => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setMenuOpen(false);
              trigger.current?.focus();
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const buttons = [...event.currentTarget.querySelectorAll("button")];
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
              buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
            }
          }}>
            <PocketButton variant="ghost" role="menuitem" data-testid="assistant-onboarding-trigger-btn"
              onClick={() => choose(() => selectSpace("onboarding"))}><Sparkles size={14} />引导与预设</PocketButton>
            <PocketButton variant="ghost" role="menuitem" onClick={() => choose(openBrowserHub)}><Globe size={14} />AI 浏览器</PocketButton>
            <PocketButton variant="ghost" role="menuitem" onClick={() => choose(onClear)}><Trash2 size={14} />清空对话</PocketButton>
          </div>
        )}
      </div>
    </header>
  );
});

const AssistantDrawer = memo(function AssistantDrawer({ drawer, selectSpace, openTools }: {
  drawer: DrawerId;
  selectSpace: SelectSpace;
  openTools: () => void;
}) {
  const dismiss = useCallback(() => selectSpace("chat"), [selectSpace]);
  const closeButton = useRef<HTMLButtonElement>(null);
  const custom = drawer === "config" || drawer === "memories" || drawer === "connectors";
  useLayoutEffect(() => {
    const last = document.activeElement;
    closeButton.current?.focus({ preventScroll: true });
    overlayStore.set(p => ({ open: p.open + 1 }));
    return () => {
      overlayStore.set(p => ({ open: Math.max(0, p.open - 1) }));
      if (last instanceof HTMLElement && last.isConnected) last.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && overlayStore.get().open === 1) dismiss();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [dismiss]);
  return (
    <aside className="v3-dot-drawer" aria-label={DRAWER_TITLES[drawer]} data-testid="assistant-drawer" data-space={drawer}>
      <div className="v3-dot-drawer-head">
        <h2>{custom ? "自定义" : DRAWER_TITLES[drawer]}</h2>
        <PocketIconButton size="sm" aria-label="关闭面板" ref={closeButton} onClick={dismiss}><X size={16} /></PocketIconButton>
      </div>
      {custom && (
        <nav className="v3-dot-sections" aria-label="自定义栏目">
          {(["config", "memories", "connectors"] as const).map(id => (
            <PocketButton key={id} variant="ghost" size="sm" data-testid={`assistant-space-tab-${id}`} aria-pressed={drawer === id}
              onClick={() => { if (id !== drawer) selectSpace(id); }}>{id === "config" ? "引擎与模型" : DRAWER_TITLES[id]}</PocketButton>
          ))}
          <PocketButton size="sm" variant="ghost" onClick={openTools} data-testid="assistant-tools-open-btn">工具</PocketButton>
        </nav>
      )}
      {drawer === "automation" && <AssistantAutomationSpace />}
      {drawer === "memories" && <AssistantInlineMemoriesSpace />}
      {drawer === "connectors" && <AssistantConnectorSpace />}
      {drawer === "config" && <AssistantInlineConfigSpace />}
      {drawer === "onboarding" && <AssistantInlineOnboarding onClose={dismiss} onApplied={dismiss} />}
    </aside>
  );
});

// The chat remains mounted: opening a panel must not destroy a draft or interrupt a stream.
const AssistantView = memo(FullStageChat);
export const PureAssistantStage = memo(function PureAssistantStage() {
  const toast = useToast();
  const fleet = useFleet();
  const server = settingsStore.use(s => s.server);
  const deviceId = settingsStore.use(s => s.deviceId);
  const [activeSpace, setActiveSpace] = useState<AssistantSpaceId>("chat");
  const [confirmClear, setConfirmClear] = useState(false);
  const [activeSheet, setActiveSheet] = useState<SheetTab>(null);
  const [clearing, setClearing] = useState(false);
  const [profileOpen, setProfileOpen] = useState(true);
  const [pipVisible, setPipVisible] = useState(false);
  const [fit, setFit] = useState(() => assistantStageFit(Infinity));
  const body = useRef<HTMLDivElement>(null);
  const { drawer, showCard } = assistantWorkspaceLayout(activeSpace, profileOpen, pipVisible);
  const exclusive = drawer ? fit.drawerExclusive : showCard && fit.profileExclusive;
  const selectSpace = useCallback((target: AssistantSpaceId) => {
    setActiveSpace(prev => toggleAssistantSpace(prev, target));
  }, []);
  const toggleCard = useCallback(() => {
    if (pipVisible) { toast("请先收起操作浮窗，再展开资料卡片"); return; }
    setActiveSpace("chat");
    setProfileOpen(prev => drawer ? true : !prev);
  }, [drawer, pipVisible, toast]);
  const openSources = useCallback(() => setActiveSheet("sources"), []);
  const openTools = useCallback(() => setActiveSheet("tools"), []);
  const openMemories = useCallback(() => setActiveSpace("memories"), []);
  const openConfig = useCallback(() => setActiveSpace("config"), []);
  const onClear = useCallback(() => setConfirmClear(true), []);
  const onCall = useCallback(async () => {
    if (voiceCallStore.get().status !== "idle") { hangupVoiceCall(); return; }
    setActiveSpace("chat");
    if (fit.profileExclusive) setProfileOpen(false);
    if (!assistantStore.get().voice) {
      toast("请在自定义中配置语音服务后再呼叫");
      openConfig();
      return;
    }
    try {
      const error = await startVoiceCall();
      if (error) {
        toast(assistantActionError(new Error(error), "暂时无法开始通话"), true);
        dismissVoiceMessage();
      }
    } catch (e) { toast(assistantActionError(e, "暂时无法开始通话"), true); }
  }, [fit.profileExclusive, openConfig, toast]);

  useEffect(() => { syncLegacyUpstreamFeedsToAssistantSources(); }, []);
  useLayoutEffect(() => {
    const node = body.current;
    if (!node) return;
    const resize = () => {
      const next = assistantStageFit(node.clientWidth);
      setFit(prev => prev.profileExclusive === next.profileExclusive && prev.drawerExclusive === next.drawerExclusive ? prev : next);
      if (next.profileExclusive) setProfileOpen(false);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    // Observe only direct children, never cursor/frame churn. The PiP already handles
    // ownership, canonical keys, dismissed sessions, native occlusion and tucking.
    const syncPip = () => setPipVisible(Boolean(node.querySelector(":scope > .aib-pip")));
    syncPip();
    const pip = new MutationObserver(syncPip);
    pip.observe(node, { childList: true });
    return () => { observer.disconnect(); pip.disconnect(); };
  }, []);

  return (
    <div className="v3-assistant-stage is-centered-dot" data-testid="pure-assistant-stage">
      <AssistantHeader working={fleet.working.length} blocked={fleet.blocked.length} drawer={drawer} showCard={showCard}
        toggleCard={toggleCard} selectSpace={selectSpace} openSources={openSources} onCall={onCall} onClear={onClear} />
      <div className={`v3-asst-body is-centered${exclusive ? " is-exclusive" : ""}`} ref={body}>
        <AiBrowserFloatingPiP scopeAgentKeys={[ASSISTANT_CU_AGENT_KEY]} strictScopeOnly />
        <main className="v3-asst-center">
          <AssistantView
            fullStage
            blockedCount={fleet.blocked.length}
            workingCount={fleet.working.length}
            onOpenAgent={jumpFromAssistantToAgent}
            onOpenSources={openSources}
            onOpenMemories={openMemories}
            onOpenConfig={openConfig}
          />
        </main>
        <AssistantDotCompanionCard visible={showCard} onSelectSpace={selectSpace} onOpenBrowserHub={openBrowserHub}
          onClose={toggleCard} onCall={onCall} />
        {drawer && <AssistantDrawer key={JSON.stringify([server, deviceId])} drawer={drawer} selectSpace={selectSpace} openTools={openTools} />}
      </div>
      {activeSheet && <AssistantSheets activeSheet={activeSheet} setActiveSheet={setActiveSheet} />}
      <PocketModal open={confirmClear} onOpenChange={setConfirmClear} title="清空对话" width={380}>
        <p>当前助理的对话将被清空，记忆和日历任务会保留。</p>
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <PocketButton variant="ghost" disabled={clearing} onClick={() => setConfirmClear(false)}>取消</PocketButton>
          <PocketButton variant="danger" disabled={clearing} onClick={async () => {
            setClearing(true);
            try {
              await clearAssistantThread();
              clearAgentDriverThread();
              setConfirmClear(false);
              toast("对话已清空");
            } catch (e) { toast(assistantActionError(e, "清空失败"), true); }
            finally { setClearing(false); }
          }}>清空</PocketButton>
        </div>
      </PocketModal>
    </div>
  );
});

function AssistantSheets({ activeSheet, setActiveSheet }: {
  activeSheet: NonNullable<SheetTab>;
  setActiveSheet: (sheet: SheetTab) => void;
}) {
  const toast = useToast();
  const fleet = useFleet();
  const devicesMap = liveStore.use(s => s.devices);
  const tasks = taskBoardStore.use((s) => s.tasks);
  const feeds = taskBoardStore.use((s) => s.feeds);
  const sourcesState = assistantSourcesStore.use((s) => s);
  const asstSettings = assistantStore.use((s) => s.settings);
  const clientCfg = useClientConfig();
  const installedPlugins = pluginStore.use((s) => s.installed);

  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [draftKind, setDraftKind] = useState<Exclude<AssistantSourceKind, "pocket">>("github");
  const [draftFeedKind, setDraftFeedKind] = useState<"github-issues" | "github-releases">("github-issues");
  const [draftName, setDraftName] = useState("");
  const [draftTarget, setDraftTarget] = useState("");
  const [draftDesc, setDraftDesc] = useState("");
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [pocketExpanded, setPocketExpanded] = useState(true);
  const [calendarExpanded, setCalendarExpanded] = useState(true);
  const [togglingTool, setTogglingTool] = useState<string | null>(null);
  const [webSearchView, setWebSearchView] = useState<AssistantWebSearchView | null>(null);
  const [webSearchEditOpen, setWebSearchEditOpen] = useState(false);
  const [webSearchKeyDrafts, setWebSearchKeyDrafts] = useState<Record<string, string>>({});
  const [savingWebSearch, setSavingWebSearch] = useState(false);

  useEffect(() => {
    void loadAssistantSettings().catch(() => {});
  }, []);

  useEffect(() => {
    if (activeSheet === "tools") {
      void loadAssistantWebSearch().then(setWebSearchView).catch(() => {});
    }
  }, [activeSheet]);

  const scheduledCalendarTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.status !== "done" && (t.triggerAssistant || Boolean(t.scheduledTime || t.triggerAt)))
        .sort((a, b) => a.dateKey.localeCompare(b.dateKey) || (a.scheduledTime ?? "").localeCompare(b.scheduledTime ?? "")),
    [tasks],
  );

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
        title: "日历动态管理与定时唤醒",
        about: "自由增删改查日历任务，排期到点自动唤醒小羊查看、调研、分析并回复",
        scope: "内置",
        icon: Calendar,
        alwaysOn: true,
      },
      {
        id: "personal-memory",
        title: "私人偏好记忆",
        about: "自然记住你的习惯、称呼、作息与常用项目，越聊越懂你",
        scope: "内置",
        icon: Sparkles,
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
        title: "网络搜索与网页阅读",
        about: "多引擎全网搜索（Brave / Exa / Tavily / Firecrawl / Jina / DuckDuckGo 自动回退）与网页正文抓取",
        scope: "网络调研",
        icon: Search,
      },
      {
        id: "ai-browser",
        title: "AI 浏览器",
        about: "在受控本地浏览器中浏览页面、填写表单、抓包与自动化操作",
        scope: "实验能力",
        icon: Globe,
        externalCheck: () => ({
          enabled: aiBrowserEnabled,
          actionLabel: aiBrowserEnabled ? "管理" : "前往开启",
          onAction: () => {
            setActiveSheet(null);
            openSettingsFrame("experimental");
          },
        }),
      },
      {
        id: "opencu",
        title: "OpenCU 桌面操控",
        about: "小羊可直接查看并操控已授权电脑桌面应用与 Android 设备（遇登录/敏感操作必停下交还人工）",
        scope: "实验能力",
        icon: Monitor,
        externalCheck: () => ({
          enabled: openCuInstalled,
          actionLabel: openCuInstalled ? "管理" : "前往开启",
          onAction: () => {
            setActiveSheet(null);
            openSettingsFrame("experimental");
          },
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
    [aiBrowserEnabled, openCuInstalled, setActiveSheet],
  );

  const enabledSourcesCount =
    1 + // Built-in Calendar Scheduled Tasks source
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
      toast(assistantActionError(e, "更新工具状态失败"), true);
    } finally {
      setTogglingTool(null);
    }
  };

  const handleSaveWebSearchKeys = async () => {
    const keys: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(webSearchKeyDrafts)) {
      const trimmed = v.trim();
      if (trimmed) keys[k] = trimmed;
    }
    if (Object.keys(keys).length === 0) {
      setWebSearchEditOpen(false);
      return;
    }
    setSavingWebSearch(true);
    try {
      const updated = await saveAssistantWebSearch({ keys });
      setWebSearchView(updated);
      setWebSearchKeyDrafts({});
      setWebSearchEditOpen(false);
      toast("已加密保存网络搜索配置");
    } catch (e) {
      toast(assistantActionError(e, "保存搜索配置失败"), true);
    } finally {
      setSavingWebSearch(false);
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
      toast(assistantActionError(e, "刷新失败"), true);
    } finally {
      setSyncingId(null);
    }
  };

  return (
    <>
      {/* Centered Floating Sheet for Sources & Tools (replaces the old permanent right-side rail) */}
      <PocketModal
        open={activeSheet !== null}
        onOpenChange={(v) => {
          if (!v) setActiveSheet(null);
        }}
        title={activeSheet === "tools" ? "小羊工具与能力" : "消息来源"}
        subtitle={
          activeSheet === "tools"
            ? "控制小羊能直接调用的 Pocket 与外联能力"
            : "小羊自动关注这些内部与外部来源，有动态随时提醒你"
        }
        width={560}
      >
        <div className="v3-asst-sheet-tabs" role="tablist" aria-label="来源与工具切换">
          <button
            type="button"
            role="tab"
            aria-selected={activeSheet === "sources"}
            data-testid="assistant-rail-tab-sources"
            className={`v3-asst-rail-tab${activeSheet === "sources" ? " is-active" : ""}`}
            onClick={() => setActiveSheet("sources")}
          >
            <Inbox size={13} />
            <span>来源</span>
            <span className="v3-asst-rail-count mono num">{enabledSourcesCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSheet === "tools"}
            data-testid="assistant-rail-tab-tools"
            className={`v3-asst-rail-tab${activeSheet === "tools" ? " is-active" : ""}`}
            onClick={() => setActiveSheet("tools")}
          >
            <SlidersHorizontal size={13} />
            <span>工具</span>
            <span className="v3-asst-rail-count mono num">{enabledToolsCount}</span>
          </button>
        </div>

        {activeSheet === "sources" ? (
          <div className="v3-asst-sheet-scroll" data-testid="assistant-sources-panel">
            <div className="v3-asst-panel-head">
              <span className="v3-asst-panel-desc">支持全机 Agent 汇报、GitHub、RSS、QQ 与 Webhook</span>
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="assistant-add-source-btn"
                onClick={() => setAddSourceOpen(true)}
              >
                <Plus size={12.5} />
                <span>添加来源</span>
              </PocketButton>
            </div>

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
                    [...fleet.blocked, ...fleet.working].slice(0, 8).map((a) => {
                      const isBlocked = fleet.blocked.includes(a);
                      const hostName = devicesMap[a.deviceId]?.name || a.deviceId;
                      return (
                        <button
                          key={a.key}
                          type="button"
                          className={`v3-asst-agent-row${isBlocked ? " is-blocked" : ""}`}
                          onClick={() => {
                            setActiveSheet(null);
                            jumpFromAssistantToAgent(a.key);
                          }}
                        >
                          <VendorIcon harness={a.harness || "agent"} isShell={false} size={13} />
                          <div className="v3-asst-agent-meta">
                            <span className="truncate">{a.title || a.localId}</span>
                            <span className="v3-asst-agent-sub truncate">
                              {hostName}{a.where ? ` · ${a.where}` : ""}
                            </span>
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

            {/* Built-in Calendar Scheduled Tasks Source */}
            <div className="v3-src-card is-builtin" data-testid="assistant-source-calendar">
              <div className="v3-src-card-top">
                <button
                  type="button"
                  className="v3-src-card-ident"
                  onClick={() => setCalendarExpanded((v) => !v)}
                >
                  <span className="v3-src-ic is-pink"><Calendar size={14} /></span>
                  <span className="v3-src-meta">
                    <strong>日历定时任务</strong>
                    <small>排期到点主动唤醒小羊查看、调研、分析并回复</small>
                  </span>
                </button>
                <div className="v3-src-actions">
                  <PocketBadge tone="pink">{scheduledCalendarTasks.length} 项排期</PocketBadge>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    onClick={() => {
                      setActiveSheet(null);
                      openTasksTab();
                    }}
                  >
                    <span>管理日历</span>
                  </PocketButton>
                </div>
              </div>
              {calendarExpanded ? (
                <div className="v3-src-pocket-list">
                  {scheduledCalendarTasks.length === 0 ? (
                    <div className="v3-src-empty-inline">
                      暂无定时任务，可在日历设定触发时间，或直接让小羊帮你排进日历
                    </div>
                  ) : (
                    scheduledCalendarTasks.slice(0, 6).map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className="v3-asst-agent-row"
                        onClick={() => {
                          setActiveSheet(null);
                          openTasksTab();
                        }}
                      >
                        <Clock size={12.5} />
                        <div className="v3-asst-agent-meta">
                          <span className="truncate">{t.title}</span>
                          <span className="v3-asst-agent-sub truncate mono">
                            {t.dateKey}{t.scheduledTime ? ` · ${t.scheduledTime}` : ""}{t.triggerAssistant ? " · 自动唤醒小羊" : ""}
                          </span>
                        </div>
                        <ArrowUpRight size={11.5} className="v3-asst-jump-ic" />
                      </button>
                    ))
                  )}
                </div>
              ) : null}
            </div>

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
        ) : activeSheet === "tools" ? (
          <div className="v3-asst-sheet-scroll" data-testid="assistant-tools-panel">
            <div className="v3-tool-list">
              {toolSpecs.map((tool) => {
                const Icon = tool.icon;
                const ext = tool.externalCheck?.();
                const isOn = tool.alwaysOn
                  ? true
                  : tool.pluginId
                    ? Boolean(activePlugins[tool.pluginId])
                    : Boolean(ext?.enabled);
                return (
                  <div key={tool.id} className={`v3-tool-card${isOn ? "" : " is-off"}`}>
                    <div className="v3-tool-ic"><Icon size={14} /></div>
                    <div className="v3-tool-body">
                      <div className="v3-tool-head">
                        <strong>{tool.title}</strong>
                        <span className="v3-tool-scope">{tool.scope}</span>
                      </div>
                      <p>{tool.about}</p>
                      {tool.id === "webfetch" && webSearchView ? (
                        <div className="v3-websearch-meta">
                          <div className="v3-websearch-pills">
                            {webSearchView.providers
                              .filter((p) => p.configured)
                              .map((p) => (
                                <span key={p.id} className="v3-websearch-pill mono">
                                  {p.id}
                                  {p.hint ? ` ··${p.hint}` : ""}
                                </span>
                              ))}
                          </div>
                          <button
                            type="button"
                            className="v3-tool-link-btn"
                            data-testid="assistant-websearch-config-toggle"
                            onClick={() => setWebSearchEditOpen((v) => !v)}
                          >
                            <KeyRound size={11} />
                            <span>{webSearchEditOpen ? "收起密钥" : "配置搜索源"}</span>
                          </button>
                        </div>
                      ) : null}
                      {tool.id === "webfetch" && webSearchEditOpen ? (
                        <div className="v3-websearch-form" data-testid="assistant-websearch-config-form">
                          {(
                            [
                              ["brave", "Brave API Key"],
                              ["exa", "Exa API Key"],
                              ["firecrawl", "Firecrawl API Key"],
                              ["tavily", "Tavily API Key"],
                              ["perplexity", "Perplexity API Key"],
                              ["jina", "Jina API Key"],
                              ["searxng", "SearXNG URL (https://...)"],
                            ] as const
                          ).map(([keyId, placeholder]) => {
                            const cur = webSearchView?.providers.find((p) => p.id === keyId);
                            return (
                              <div key={keyId} className="v3-websearch-row">
                                <span className="mono">{keyId}</span>
                                <PocketInput
                                  type={keyId === "searxng" ? "text" : "password"}
                                  value={webSearchKeyDrafts[keyId] ?? ""}
                                  onChange={(e) =>
                                    setWebSearchKeyDrafts((prev) => ({ ...prev, [keyId]: e.target.value }))
                                  }
                                  placeholder={cur?.configured ? `已配置 (${cur.hint || "server"})，输入新值可覆盖` : placeholder}
                                />
                              </div>
                            );
                          })}
                          <div className="row" style={{ justifyContent: "flex-end", gap: 6, marginTop: 4 }}>
                            <PocketButton size="sm" variant="ghost" onClick={() => setWebSearchEditOpen(false)}>
                              取消
                            </PocketButton>
                            <PocketButton
                              size="sm"
                              variant="primary"
                              disabled={savingWebSearch}
                              onClick={() => void handleSaveWebSearchKeys()}
                            >
                              {savingWebSearch ? "保存中…" : "加密保存"}
                            </PocketButton>
                          </div>
                        </div>
                      ) : null}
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
        ) : null}
      </PocketModal>

      {/* Spacious Add Source Modal */}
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
    </>
  );
}
