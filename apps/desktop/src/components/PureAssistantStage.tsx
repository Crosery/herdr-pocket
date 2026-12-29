import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowLeft, ArrowUpRight, Blocks, Brain, Calendar, CalendarClock, ChevronRight, Clock, Database, FolderSearch, GitBranch, Globe, Inbox, KeyRound, Loader2, MessageSquare, Monitor, MoreHorizontal, PanelRight, Phone, PictureInPicture2, Plus, Radio, RefreshCw, Rss, Search, SlidersHorizontal, Sparkles, Terminal, Trash2, Users, Webhook, X } from "lucide-react";
import { OFFICIAL_ASSISTANT_PLUGIN_CATALOG, resolveAssistantPluginReadiness, type Agent, type AssistantPluginId, type PortalItem } from "@herdr-pocket/protocol";
import { ASSISTANT_SOURCE_META, addAssistantSource, assistantSourcesStore, refreshAssistantSource, removeAssistantSource, setPocketInternalSourceEnabled, syncLegacyUpstreamFeedsToAssistantSources, toggleAssistantSource, type AssistantSourceKind } from "../lib/assistantSourcesStore";
import { assistantActionError, assistantConfigStore, assistantStore, loadAssistantSettings, loadAssistantWebSearch, openAssistantOnboardingModal, resolveAssistantPlugins, saveAssistantWebSearch, updateAssistantSettings, useTeaHouseEnabled, type AssistantWebSearchView } from "../lib/assistant";
import { getTotalTeaUnread, stopTeaHouse, teaHouseStore } from "../lib/teaHouse";
import { botSideSurfaceStore, computeBotRailFit } from "../lib/botLifecycle";
import { computeStageAnchorFit, fitPinnedPhone, measureStageAnchorBounds, resolveStageRailReservedPx, sameStageAnchorMeasurement, type StageAnchorMeasurement } from "../lib/assistantStageState";
import { ASSISTANT_PHONE_GAP, ASSISTANT_PHONE_LEFT_OFFSET, assistantPhoneStore, computeAssistantPhoneLayout, setAssistantPhoneOpen } from "../lib/assistantPhoneState";
import { launchPhoneSection, openPhone, phoneNavigationStore } from "../lib/phoneNavigation";
import { AssistantPhoneSurface } from "./AssistantPhoneSurface";
import { subscribeConnectorReady } from "../lib/connectorSetupClient";
import { TeaHouseModals } from "./TeaHouseSurface";
import {
  ASSISTANT_CU_AGENT_KEY,
  getFloatingPipAiActionAt,
  isAssistantPortalAgentKey,
  makeFloatingPipItemKey,
  orderFloatingPipSpacePills,
  resolveAutoFocusFloatingPipItem,
} from "../lib/aiBrowserPip";
import { useClientConfig } from "../lib/config";
import { pluginStore } from "../lib/extensions";
import {
  expandAll,
  floatingDockStore,
  FLOATING_DOCK_WORKSPACE_KEY,
  isSpaceFloatingTucked,
  makeFloatingDockSpaceKey,
  setAgentFloatingTucked,
  setSpaceFloatingTucked,
} from "../lib/floatingDock";
import { formatPortalTooltipTitle, makePortalKey, portalStore } from "../lib/portalClient";
import { AiBrowserFloatingPiP, AssistantInlineBrowserContext } from "./AiBrowserFloatingPiP";
import { AiBrowserTabPane } from "./AiBrowserTabPane";
import { PortalTabPane } from "./PortalTabPane";
import {
  browserSpacesStore,
  closeBrowserTab,
  deleteBrowserSpace,
  openBrowserTab,
  selectBrowserTab,
  updateBrowserTab,
  useBrowserSpaces,
} from "../lib/browserSpaces";
import {
  AssistantAutomationSpace,
  AssistantPresets,
  AssistantSocialAccountsSpace,
  assistantStageFit,
  assistantWorkspaceLayout,
  toggleAssistantSpace,
  useAssistantDisplayName,
  useMotionPresence,
  AssistantDotCompanionCard,
  AssistantInlineConfigSpace,
  AssistantInlineMemoriesSpace,
  AssistantInlineOnboarding,
  type AssistantSpaceId,
} from "./AssistantInlineWorkspace";
import { liveStore, settingsStore } from "../lib/store";
import { acknowledgeAgentAttention, attentionStore, isRuntimeAgentAttentionDismissed } from "../lib/attentionCenter";
import type { AssistantTab } from "../views/settings/AssistantSettings";
import { dismissVoiceMessage, hangupVoiceCall, startVoiceCall, voiceCallStore } from "../lib/voiceCall";

import {
  isOutboundUiStateSyncSuppressed,
  recordLocalFocusPosition,
  syncedUiStateStore,
} from "../lib/uiStateSync";
import { importUpstreamItemToBoard, taskBoardStore } from "../lib/taskBoardStore";
import {
  closeAssistantInlineBrowser,
  closeBrowserSpaceTabs,
  jumpFromAssistantToAgent,
  openAiBrowserTab,
  openAssistantInlineBrowser,
  openBrowserHub,
  openNativeBrowserSpaceTab,
  openPortalTab,
  openSettingsFrame,
  openTasksTab,
  setWorkbenchMode,
  shellStore,
  updateAssistantInlineBrowser,
  type AssistantInlineBrowserTarget,
} from "../shell/shellStore";

import { useAssistantBannerSlot } from "./useAssistantBannerSlot";
import { listGroup } from "../shell/agentInfo";
import { AssistantView as FullStageChat } from "../views/AssistantView";
import { WebPane } from "../views/WorkbenchView";
import { VendorIcon } from "./MascotAndVendor";
import { SdkPluginCenterSection } from "./SdkPluginCenterSection";
import {
  ModalOverlayDepthContext,
  overlayStore,
  PocketBadge,
  PocketButton,
  PocketHintButton,
  PocketIconButton,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  PocketTooltip,
  useToast,
} from "./PocketUI";

const EXTERNAL_SUBSCRIPTION_KINDS: ReadonlyArray<{
  kind: Exclude<AssistantSourceKind, "pocket">;
  label: string;
  desc: string;
  icon: typeof Globe;
}> = [
  { kind: "rss", label: "RSS / Atom", desc: "订阅博客、资讯与更新日志", icon: Rss },
  { kind: "github", label: "GitHub 动态", desc: "订阅仓库 Releases 与 Issues", icon: GitBranch },
  { kind: "webhook", label: "外部推送", desc: "接收告警、监控或服务通知", icon: Webhook },
  { kind: "custom", label: "自定义订阅", desc: "接入任意自定义信息源", icon: Radio },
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
  const dismissSeq = attentionStore.use(s => s.dismissSeq);
  return useMemo(() => {
    void dismissSeq;
    const blocked: Agent[] = [];
    const working: Agent[] = [];
    for (const arr of Object.values(agentsMap)) {
      for (const a of arr) {
        if (a.isShell || a.exitedToShell) continue;
        const g = listGroup(a, devicesMap);
        if (g === "blocked") {
          if (!isRuntimeAgentAttentionDismissed(a)) blocked.push(a);
        } else if (g === "working") working.push(a);
      }
    }
    return { blocked, working };
  }, [agentsMap, devicesMap, dismissSeq]);
}

const DRAWER_TITLES = {
  abilities: "能力",
  plugins: "助理插件",
  subscriptions: "消息订阅",
  social: "连接",
  tools: "办事工具",
  automation: "日程与提醒",
  config: "助理设置",
  memories: "记忆",
  connectors: "连接",
  onboarding: "使用引导",
};
type DrawerId = keyof typeof DRAWER_TITLES;
type SelectSpace = (space: AssistantSpaceId) => void;

const ABILITIES_QUICK_PLUGIN_IDS: readonly AssistantPluginId[] = [
  "image-gen",
  "video-gen",
  "sticker-studio",
  "audio-tts",
  "diagram-craft",
  "rss-radar",
];

type PhoneSection = "partners";
function focusSection(space: AssistantSpaceId) {
  if (space === "memories") return "memory";
  return space === "chat" || space === "config" || space === "onboarding" ? "chat" : "capabilities";
}

const ASSISTANT_SECTIONS = [
  { id: "chat", label: "对话", testId: "assistant-chat-btn", icon: MessageSquare },
  { id: "memories", label: "记忆", testId: "assistant-memories-btn", icon: Brain },
  { id: "abilities", label: "能力", testId: "assistant-abilities-btn", icon: Blocks },
] as const;

export const AssistantHeader = memo(function AssistantHeader({
  drawer, showCard, toggleCard, selectSpace, openTasks, onCall,
  tuckedBrowserLabel, tuckedBrowserUrgent, onRestoreTuckedBrowser,
  teaHouseEnabled, teaUnread, teaStageOpen, onSelectTeaHouse, phoneSection = teaStageOpen ? "partners" : undefined, onSelectPhone,
}: {
  working?: number;
  blocked?: number;
  drawer: DrawerId | null;
  showCard: boolean;
  toggleCard: () => void;
  selectSpace: SelectSpace;
  openSources?: () => void;
  openTasks: () => void;
  onCall: () => void;
  /** Retained optional prop for backwards-compatible test callers; private assistant uses continuous Handoff instead of manual thread clear. */
  onClear?: () => void;
  tuckedBrowserLabel?: string | null;
  tuckedBrowserUrgent?: boolean;
  onRestoreTuckedBrowser?: () => void;
  teaHouseEnabled?: boolean;
  phoneSection?: PhoneSection;
  onSelectPhone?: (route: PhoneSection) => void;
  teaUnread?: number;
  /** Compatibility for standalone header hosts. The stage always supplies the phone route. */
  teaStageOpen?: boolean;
  onSelectTeaHouse?: () => void;
}) {
  const name = useAssistantDisplayName();
  const inCall = voiceCallStore.use(s => s.status !== "idle");
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const active =
    teaHouseEnabled && phoneSection === "partners"
      ? "teahouse"
      : drawer === "connectors" ||
          drawer === "automation" ||
          drawer === "subscriptions" ||
          drawer === "social" ||
          drawer === "tools" ||
          drawer === "plugins"
        ? "abilities"
        : drawer ?? "chat";
  const channel = active === "teahouse" ? ASSISTANT_SECTIONS.length : ASSISTANT_SECTIONS.findIndex(s => s.id === active);
  const switcherIdx = Math.max(0, channel);
  const dropletVisible = channel >= 0;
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
        <nav
          className={teaHouseEnabled ? "v3-asst-switcher has-4-tabs" : "v3-asst-switcher"}
          data-liquid-glass="1"
          aria-label="助理栏目"
          data-active-section={active}
          style={{ "--switcher-idx": String(switcherIdx) } as CSSProperties}
        >
          <span className="v3-asst-switcher-sheen" aria-hidden="true" />
          <span className="v3-asst-switcher-droplet" data-visible={dropletVisible ? "1" : "0"} aria-hidden="true" />
          {ASSISTANT_SECTIONS.map(({ id, label, testId, icon: Icon }) => (
            <PocketButton variant="ghost" key={id} data-testid={testId} aria-label={label} title={label} aria-pressed={active === id} onClick={() => selectSpace(active === id ? "chat" : id)}>
              <Icon size={17} strokeWidth={2} aria-hidden="true" /><span className="v3-asst-tab-label">{label}</span>
            </PocketButton>
          ))}
          {teaHouseEnabled ? (
            <PocketButton variant="ghost" data-testid="assistant-teahouse-btn" aria-label="伙伴" title="伙伴" aria-pressed={active === "teahouse"} onClick={() => onSelectPhone ? onSelectPhone("partners") : onSelectTeaHouse?.()}>
              <Users size={17} strokeWidth={2} aria-hidden="true" /><span className="v3-asst-tab-label">伙伴</span>
              {teaUnread && teaUnread > 0 ? <span className="tea-tab-dot num">{teaUnread > 99 ? "99+" : teaUnread}</span> : null}
            </PocketButton>
          ) : null}
        </nav>
      </div>
      <div className="v3-asst-topbar-right">
        {tuckedBrowserLabel && onRestoreTuckedBrowser ? (
          <PocketButton variant="ghost" size="sm"
            className={`v3-asst-pip-restore${tuckedBrowserUrgent ? " is-urgent" : ""}`}
            data-testid="assistant-pip-restore-btn"
            aria-label={`恢复${tuckedBrowserLabel}浮窗`}
            title={`恢复${tuckedBrowserLabel}浮窗`}
            onClick={onRestoreTuckedBrowser}
          >
            <PictureInPicture2 size={16} aria-hidden="true" />
            <span>{tuckedBrowserLabel}</span>
          </PocketButton>
        ) : null}
        <div className="v3-asst-tools" role="group" aria-label="常用操作">
          <PocketIconButton size="sm" className="v3-asst-call" tooltip={inCall ? "挂断通话" : "发起通话"} active={inCall} aria-pressed={inCall} onClick={onCall}><Phone size={16} /></PocketIconButton>
          <PocketIconButton size="sm" className="v3-asst-topbar-secondary" tooltip="打开任务日历" data-testid="assistant-open-tasks-btn" onClick={openTasks}><CalendarClock size={16} /></PocketIconButton>
          <PocketTooltip label={`${showCard ? "收起" : "展开"}${name}资料与小队`}>
            <PocketButton variant="ghost" size="sm" className="v3-dot-identity" data-testid="assistant-profile-toggle"
              onClick={toggleCard} aria-controls="assistant-profile" aria-expanded={showCard} aria-label={`${showCard ? "收起" : "展开"}${name}资料卡片`}>
              <PanelRight size={16} />
            </PocketButton>
          </PocketTooltip>
        </div>
        <span className="v3-asst-tool-divider" aria-hidden="true" />
        <div className="v3-asst-tools" role="group" aria-label="设置与更多">
          <PocketIconButton size="sm" className="v3-asst-topbar-secondary" tooltip="助理设置" data-testid="assistant-inline-config-btn" active={drawer === "config"}
            aria-expanded={drawer === "config"} onClick={() => selectSpace("config")}><SlidersHorizontal size={16} /></PocketIconButton>
          <PocketIconButton size="sm" tooltip="更多" ref={trigger} aria-haspopup="menu" aria-expanded={menuOpen}
            active={menuOpen} onClick={() => setMenuOpen(open => !open)}><MoreHorizontal size={17} /></PocketIconButton>
        </div>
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
              onClick={() => choose(() => openAssistantOnboardingModal())}><Sparkles size={14} />使用引导</PocketButton>
            <PocketButton variant="ghost" role="menuitem" onClick={() => choose(openBrowserHub)}><Globe size={14} />AI 浏览器</PocketButton>
            <PocketButton variant="ghost" role="menuitem" onClick={() => choose(openTasks)}><CalendarClock size={14} />任务日历</PocketButton>
            <PocketButton variant="ghost" role="menuitem" onClick={() => choose(() => selectSpace("config"))}><SlidersHorizontal size={14} />助理设置</PocketButton>
          </div>
        )}
      </div>
    </header>
  );
});

const AssistantPluginsSpace = memo(function AssistantPluginsSpace({
  initialExpandedId = null,
}: {
  initialExpandedId?: string | null;
}) {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const assistantSettings = assistantStore.use((s) => s.settings);
  const activePlugins = useMemo(
    () => resolveAssistantPlugins(assistantSettings.plugins),
    [assistantSettings.plugins],
  );
  const [query, setQuery] = useState("");
  const [audience, setAudience] = useState<"all" | "assistant" | "shared">("all");
  const [savingKey, setSavingKey] = useState<string | null>(null);

  useEffect(() => {
    if (server) void loadAssistantSettings().catch(() => undefined);
  }, [server]);

  const queryWords = useMemo(
    () => query.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [query],
  );

  const handleTogglePlugin = async (id: AssistantPluginId, next: boolean) => {
    if (!server) {
      toast("请先连接中继", true);
      return;
    }
    setSavingKey(id);
    try {
      await updateAssistantSettings({ plugins: { ...activePlugins, [id]: next } });
      toast(next ? "已启用插件" : "已停用插件");
    } catch (e) {
      toast(assistantActionError(e, "更新插件状态失败"), true);
    } finally {
      setSavingKey(null);
    }
  };

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-plugins-space">
      <div className="v3-asst-plugins-head">
        <div className="pm-search-box" data-testid="assistant-plugins-search-box">
          <Search size={14} aria-hidden="true" />
          <input
            type="text"
            className="pm-search-input"
            value={query}
            placeholder="搜索插件"
            data-testid="assistant-plugins-search-input"
            onChange={(e) => setQuery(e.target.value)}
            spellCheck={false}
          />
          {query ? (
            <button
              type="button"
              className="pm-search-clear"
              data-testid="assistant-plugins-search-clear"
              aria-label="清空搜索"
              onClick={() => setQuery("")}
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div
          className="mkt-audience-bar"
          data-testid="assistant-plugins-audience-filter"
          role="group"
          aria-label="按适用范围筛选助理插件"
        >
          {(
            [
              ["all", "全部"],
              ["assistant", "小羊专属"],
              ["shared", "通用能力"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`mkt-audience-pill${audience === id ? " is-active" : ""}`}
              data-testid={`assistant-plugins-audience-${id}`}
              aria-pressed={audience === id}
              onClick={() => setAudience(id)}
            >
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      <SdkPluginCenterSection
        layout="master-detail"
        audienceFilter={audience}
        initialExpandedId={initialExpandedId}
        emptyText="无匹配的助理插件"
        plugins={activePlugins}
        pluginConfigs={assistantSettings.pluginConfigs}
        serverConnected={Boolean(server)}
        savingKey={savingKey}
        queryWords={queryWords}
        onTogglePlugin={handleTogglePlugin}
      />

      <div className="v3-asst-plugins-footer">
        <PocketButton
          size="sm"
          variant="soft"
          data-testid="assistant-plugins-open-marketplace-btn"
          onClick={() => openSettingsFrame("plugins")}
        >
          <span>前往扩展市场</span>
          <ArrowUpRight size={13} />
        </PocketButton>
      </div>
    </div>
  );
});

const AssistantDrawer = memo(function AssistantDrawer({ drawer, motionPhase, backLabel, onBack, onOpenCard, selectSpace, subTab, onSubTab }: {
  drawer: DrawerId;
  motionPhase: "entering" | "open" | "closing";
  backLabel: string | null;
  onBack: () => void;
  onOpenCard: () => void;
  subTab: AssistantTab;
  onSubTab: (tab: AssistantTab) => void;
  selectSpace: SelectSpace;
}) {
  const dismiss = useCallback(() => selectSpace("chat"), [selectSpace]);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [focusPluginId, setFocusPluginId] = useState<string | null>(null);
  const inAbilities =
    drawer === "automation" ||
    drawer === "subscriptions" ||
    drawer === "social" ||
    drawer === "tools" ||
    drawer === "plugins" ||
    drawer === "connectors";
  const resolvedBackLabel = backLabel ?? (drawer === "memories" ? "对话" : inAbilities ? "能力" : "资料卡");
  const handleBackClick = backLabel ? onBack : drawer === "memories" ? dismiss : inAbilities ? () => selectSpace("abilities") : onOpenCard;
  const sourcesState = assistantSourcesStore.use((s) => s);
  const assistantSettings = assistantStore.use((s) => s.settings);
  const connectors = assistantConfigStore.use((s) => s.config?.connectors);
  const activePlugins = useMemo(
    () => resolveAssistantPlugins(assistantSettings.plugins),
    [assistantSettings.plugins],
  );
  const enabledPluginCount = useMemo(
    () => OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((entry) => activePlugins[entry.id] === true).length,
    [activePlugins],
  );
  const activeSocialLabels = useMemo(
    () => (connectors ?? []).filter((c) => c.enabled && c.kind !== "rss").map((c) => c.label),
    [connectors],
  );
  const quickPlugins = useMemo(
    () =>
      ABILITIES_QUICK_PLUGIN_IDS.map((id) =>
        OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((entry) => entry.id === id),
      ).filter((entry): entry is (typeof OFFICIAL_ASSISTANT_PLUGIN_CATALOG)[number] => Boolean(entry)),
    [],
  );
  const builtinSubCount = 1 + (sourcesState.pocketInternalEnabled ? 1 : 0) + sourcesState.sources.filter((s) => s.enabled).length;
  const parentOverlayDepth = useContext(ModalOverlayDepthContext);
  useEffect(() => {
    if (drawer !== "plugins") setFocusPluginId(null);
  }, [drawer]);
  useLayoutEffect(() => {
    const last = document.activeElement;
    closeButton.current?.focus({ preventScroll: true });
    overlayStore.set(p => ({ open: p.open + 1 })); document.documentElement.dataset.asstDrawer = "open";
    return () => {
      overlayStore.set(p => ({ open: Math.max(0, p.open - 1) })); delete document.documentElement.dataset.asstDrawer;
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
    <ModalOverlayDepthContext.Provider value={parentOverlayDepth + 1}>
      <aside
        className="v3-dot-drawer"
      aria-label={DRAWER_TITLES[drawer]}
      data-testid="assistant-drawer"
      data-space={drawer}
      data-motion={motionPhase}
    >
      <div className="v3-dot-drawer-head">
        <PocketButton
          size="sm"
          variant="ghost"
          className="v3-dot-drawer-back"
          data-testid="assistant-drawer-back-btn"
          aria-label={`返回${resolvedBackLabel}`}
          title={`返回${resolvedBackLabel}`}
          onClick={handleBackClick}
        >
          <ArrowLeft size={14} />
          <span>{resolvedBackLabel}</span>
        </PocketButton>
        <h2>{DRAWER_TITLES[drawer]}</h2>
        {drawer === "config" && (
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="assistant-config-guide-btn"
            onClick={() => selectSpace("onboarding")}
          >
            <Sparkles size={13} />
            <span>快速引导</span>
          </PocketButton>
        )}
        <PocketIconButton size="sm" aria-label="关闭面板" ref={closeButton} onClick={dismiss}><X size={16} /></PocketIconButton>
      </div>
      <div className="v3-dot-drawer-stage" key={drawer}>
        {drawer === "abilities" && (
          <div className="v3-asst-inline-page v3-asst-abilities" data-testid="assistant-abilities-space">
            <section className="v3-abilities-hero" data-testid="assistant-abilities-plugins-card">
              <div className="v3-abilities-hero-head">
                <span className="v3-abilities-hero-title">
                  <Blocks size={15} />
                  <span>小羊插件工具包</span>
                  <PocketBadge tone="pink">
                    已启 {enabledPluginCount} / {OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length}
                  </PocketBadge>
                </span>
                <PocketButton
                  size="sm"
                  variant="soft"
                  data-testid="assistant-plugins-open-btn"
                  onClick={() => {
                    setFocusPluginId(null);
                    selectSpace("plugins");
                  }}
                >
                  <span>全部管理</span>
                  <ChevronRight size={13} />
                </PocketButton>
              </div>
              <div className="v3-abilities-chip-grid">
                {quickPlugins.map((entry) => {
                  const isOn = activePlugins[entry.id] === true;
                  const readiness = resolveAssistantPluginReadiness(
                    entry,
                    isOn,
                    assistantSettings.pluginConfigs?.[entry.id],
                    activePlugins,
                  );
                  const dotClass =
                    readiness.state === "ready" || readiness.state === "fallback"
                      ? "is-ready"
                      : readiness.state === "needs_config" || readiness.state === "needs_dep"
                        ? "is-warn"
                        : "";
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      className="v3-abilities-plugin-chip"
                      data-testid={`assistant-abilities-plugin-chip-${entry.id}`}
                      onClick={() => {
                        setFocusPluginId(entry.id);
                        selectSpace("plugins");
                      }}
                    >
                      <span className={`v3-abilities-status-dot ${dotClass}`} aria-hidden="true" />
                      <span className="truncate">{entry.nameZh}</span>
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="v3-abilities-group-card" data-testid="assistant-abilities-comm-group">
              <div className="v3-abilities-group-label">对外沟通与通用能力</div>
              <PocketButton
                variant="ghost"
                className="v3-ability-link"
                data-testid="assistant-space-tab-connectors"
                onClick={() => selectSpace("social")}
              >
                <MessageSquare size={17} />
                <span>
                  <span className="v3-ability-title-row">
                    <strong>连接</strong>
                    {activeSocialLabels.length > 0 ? (
                      <PocketBadge tone="mint">{activeSocialLabels.slice(0, 3).join(" · ")}</PocketBadge>
                    ) : null}
                  </span>
                  <span>
                    {activeSocialLabels.length > 0
                      ? `已接入 ${activeSocialLabels.length} 个外部平台`
                      : "接入微信、QQ、飞书、企微与钉钉"}
                  </span>
                </span>
                <ChevronRight size={15} />
              </PocketButton>
              <PocketButton
                variant="ghost"
                className="v3-ability-link"
                data-testid="assistant-space-tab-subscriptions"
                onClick={() => selectSpace("subscriptions")}
              >
                <Inbox size={17} />
                <span>
                  <span className="v3-ability-title-row">
                    <strong>消息订阅</strong>
                    <PocketBadge tone="neutral">已启 {builtinSubCount} 项</PocketBadge>
                  </span>
                  <span>内置电脑与日历动态，可添加新源</span>
                </span>
                <ChevronRight size={15} />
              </PocketButton>
              <PocketButton
                variant="ghost"
                className="v3-ability-link"
                data-testid="assistant-tools-open-btn"
                onClick={() => selectSpace("tools")}
              >
                <SlidersHorizontal size={17} />
                <span>
                  <span className="v3-ability-title-row">
                    <strong>办事工具</strong>
                    <PocketBadge tone="sky">通用 · 智能体与小羊</PocketBadge>
                  </span>
                  <span>管理联网、浏览器与桌面操控权限</span>
                </span>
                <ChevronRight size={15} />
              </PocketButton>
            </section>

            <AssistantPresets onSchedule={() => selectSpace("automation")} />
          </div>
        )}
        {drawer === "plugins" && <AssistantPluginsSpace initialExpandedId={focusPluginId} />}
        {drawer === "subscriptions" && <AssistantSubscriptionsPanel onCloseDrawer={dismiss} />}
        {(drawer === "social" || drawer === "connectors") && <AssistantSocialAccountsSpace />}
        {drawer === "tools" && <AssistantToolsPanel onCloseDrawer={dismiss} />}
        {drawer === "automation" && <AssistantAutomationSpace />}
        {drawer === "memories" && <AssistantInlineMemoriesSpace />}
        {drawer === "config" && <AssistantInlineConfigSpace subTab={subTab} onSubTab={onSubTab} />}
        {drawer === "onboarding" && <AssistantInlineOnboarding onClose={dismiss} onApplied={dismiss} />}
      </div>
      </aside>
    </ModalOverlayDepthContext.Provider>
  );
});

function AssistantInlineNativeBrowserPane({
  browserSpaceId,
  webId,
  url,
  active,
  onClosed,
}: {
  browserSpaceId: string;
  webId: string;
  url: string;
  active: boolean;
  onClosed: () => void;
}) {
  const bState = useBrowserSpaces();
  const boundSpace = bState.spaces.find((sp) => sp.id === browserSpaceId);
  const activeSubTab = boundSpace
    ? (boundSpace.tabs.find((t) => t.id === boundSpace.activeTabId) ?? boundSpace.tabs[0])
    : undefined;
  const effectiveWebId = activeSubTab?.id ?? webId;
  const effectiveUrl = activeSubTab?.url ?? url;

  return (
    <WebPane
      key={effectiveWebId}
      tab={{ id: effectiveWebId, url: effectiveUrl }}
      browserSpace={boundSpace}
      active={active}
      onOpenHub={openBrowserHub}
      onSelectSubTab={
        boundSpace
          ? (subId, subUrl, subTitle) => {
              selectBrowserTab(boundSpace.id, subId);
              updateAssistantInlineBrowser({
                webId: subId,
                url: subUrl,
                title: boundSpace.name || subTitle || "浏览器",
              });
            }
          : undefined
      }
      onAddSubTab={
        boundSpace
          ? () => {
              const newId = openBrowserTab(boundSpace.id, "about:blank", "新标签页");
              updateAssistantInlineBrowser({
                webId: newId,
                url: "about:blank",
                title: boundSpace.name || "浏览器",
              });
            }
          : undefined
      }
      onOpenSubTabUrl={
        boundSpace
          ? (targetUrl) => {
              let fallbackTitle = "新标签页";
              try {
                fallbackTitle = new URL(targetUrl).hostname.replace(/^www\./, "") || fallbackTitle;
              } catch {
                // keep default label
              }
              const newId = openBrowserTab(boundSpace.id, targetUrl, fallbackTitle);
              updateAssistantInlineBrowser({
                webId: newId,
                url: targetUrl,
                title: boundSpace.name || fallbackTitle || "浏览器",
              });
            }
          : undefined
      }
      onCloseSubTab={
        boundSpace
          ? (subId) => {
              closeBrowserTab(boundSpace.id, subId);
              const nextSp = browserSpacesStore.get().spaces.find((sp) => sp.id === boundSpace.id);
              const nextSub = nextSp?.tabs.find((t) => t.id === nextSp.activeTabId) ?? nextSp?.tabs[0];
              if (nextSub) {
                updateAssistantInlineBrowser({
                  webId: nextSub.id,
                  url: nextSub.url,
                  title: nextSp?.name || nextSub.title || "浏览器",
                });
              }
            }
          : undefined
      }
      onCloseSpace={
        boundSpace
          ? () => {
              deleteBrowserSpace(boundSpace.id);
              closeBrowserSpaceTabs({ kind: "native", browserSpaceId: boundSpace.id });
              onClosed();
            }
          : undefined
      }
      onChange={(patch) => {
        if (boundSpace) {
          updateBrowserTab(effectiveWebId, patch);
          updateAssistantInlineBrowser({
            ...(patch.url ? { url: patch.url } : {}),
            title: boundSpace.name || patch.title || "浏览器",
          });
        } else {
          updateAssistantInlineBrowser(patch);
        }
      }}
    />
  );
}

// The chat remains mounted: opening a panel must not destroy a draft or interrupt a stream.
const AssistantView = memo(FullStageChat);
export const PureAssistantStage = memo(function PureAssistantStage() {
  const toast = useToast();
  const fleet = useFleet();
  const server = settingsStore.use(s => s.server);
  const deviceId = settingsStore.use(s => s.deviceId);
  const teaHouseEnabled = useTeaHouseEnabled();
  const teaUnread = teaHouseStore.use((s) => (teaHouseEnabled ? getTotalTeaUnread(s) : 0));
  const phoneOpen = assistantPhoneStore.use((s) => s.open);
  const phonePresence = assistantPhoneStore.use((s) => s.presenceMode);
  const phoneRoute = phoneNavigationStore.use((s) => s.route);
  const phoneSection = phoneOpen && phoneRoute === "partners" ? phoneRoute : undefined;
  const yieldedRightRef = useRef<{ space: AssistantSpaceId; profileOpen: boolean } | null>(null);
  const botSideTab = botSideSurfaceStore.use((s) => s.tab);
  const botSideWide = botSideSurfaceStore.use((s) => s.wide);
  const botOpenReqSeq = botSideSurfaceStore.use((s) => s.openRequestSeq);
  const [activeSpace, setActiveSpace] = useState<AssistantSpaceId>("chat");
  const [subTab, setSubTab] = useState<AssistantTab>("reply");
  type PanelFrame = { space: AssistantSpaceId; profileOpen: boolean; subTab: AssistantTab };
  const [profileOpen, setProfileOpen] = useState(false);
  const [navStack, setNavStack] = useState<PanelFrame[]>([]);
  const [pipVisible, setPipVisible] = useState(false);
  const autoTuckedPipRef = useRef(false);
  const inlineBrowser = shellStore.use((s) => s.assistantInlineBrowser);
  const [fit, setFit] = useState(() => assistantStageFit(Infinity));
  const [browserExclusive, setBrowserExclusive] = useState(false);
  const [bodyWidth, setBodyWidth] = useState(Infinity);
  const body = useRef<HTMLDivElement>(null);
  const effectivePipVisible = pipVisible && !inlineBrowser;
  const { drawer, showCard } = assistantWorkspaceLayout(activeSpace, inlineBrowser ? false : profileOpen, effectivePipVisible);
  useEffect(() => {
    document.documentElement.dataset.asstDrawer = drawer ? "open" : showCard ? "card" : "";
    return () => { delete document.documentElement.dataset.asstDrawer; };
  }, [drawer, showCard]);
  const portalItemsByKey = portalStore.use((s) => s.itemsByKey);
  const assistantSpacePortals = useMemo(() => {
    const list: PortalItem[] = [];
    for (const it of Object.values(portalItemsByKey)) {
      if (it.agentKey && !isAssistantPortalAgentKey(it.agentKey)) continue;
      if (!it.aiBrowserSpaceId && !it.computerUse) continue;
      list.push(it);
    }
    return list;
  }, [portalItemsByKey]);
  const assistantPortal = useMemo(() => {
    let best: PortalItem | null = null;
    for (const it of assistantSpacePortals) {
      if (!best) {
        best = it;
        continue;
      }
      const rank = (x: PortalItem) => ((x.computerUse?.ownership ?? x.aiBrowserOwnership) === "agentHandoff" ? 2 : 1);
      if (rank(it) > rank(best) || (rank(it) === rank(best) && (it.updatedAt ?? 0) > (best.updatedAt ?? 0))) {
        best = it;
      }
    }
    return best;
  }, [assistantSpacePortals]);
  const inlinePillOrderMapRef = useRef<Map<string, number>>(new Map());
  const inlinePillOrderSeqRef = useRef({ next: 0 });
  const orderedInlineSpaces = useMemo(
    () => orderFloatingPipSpacePills(assistantSpacePortals, inlinePillOrderMapRef.current, inlinePillOrderSeqRef.current),
    [assistantSpacePortals],
  );
  const currentInlinePortalId = useMemo(() => {
    if (!inlineBrowser || inlineBrowser.kind === "native-browser") return null;
    if (inlineBrowser.kind === "portal") return makePortalKey(inlineBrowser.hostId, inlineBrowser.portalId);
    if (inlineBrowser.portalId) {
      const composite = makePortalKey(inlineBrowser.hostId, inlineBrowser.portalId);
      if (portalItemsByKey[composite]) return composite;
    }
    const match = assistantSpacePortals.find(
      (it) => it.hostId === inlineBrowser.hostId && it.aiBrowserSpaceId === inlineBrowser.spaceId,
    );
    return match ? makeFloatingPipItemKey(match) : null;
  }, [assistantSpacePortals, inlineBrowser, portalItemsByKey]);
  const [inlineManualId, setInlineManualId] = useState<string | null>(null);
  const [inlineManualBaselines, setInlineManualBaselines] = useState<Record<string, number> | null>(null);
  const inlineActiveRef = useRef<boolean>(false);
  const inlinePrevActionAtRef = useRef<Record<string, number>>({});
  const assistantSpaceKey = assistantPortal
    ? makeFloatingDockSpaceKey(
        assistantPortal.hostId,
        assistantPortal.aiBrowserSpaceId ?? assistantPortal.computerUse?.sessionId ?? assistantPortal.id,
      )
    : null;
  const pipTucked = floatingDockStore.use((s) =>
    Boolean(
      s.tuckedByAgent[ASSISTANT_CU_AGENT_KEY] ||
        s.tuckedByAgent[FLOATING_DOCK_WORKSPACE_KEY] ||
        (assistantPortal?.agentKey ? s.tuckedByAgent[assistantPortal.agentKey] : false) ||
        (assistantSpaceKey ? isSpaceFloatingTucked(s, assistantSpaceKey) : false),
    ),
  );
  const portalTargetStillExists =
    inlineBrowser?.kind === "portal"
      ? Boolean(portalItemsByKey[makePortalKey(inlineBrowser.hostId, inlineBrowser.portalId)])
      : true;
  useEffect(() => {
    if (inlineBrowser?.kind === "portal" && !portalTargetStillExists) {
      closeAssistantInlineBrowser();
    }
  }, [inlineBrowser, portalTargetStillExists]);
  useEffect(() => {
    if (!inlineBrowser) return;
    autoTuckedPipRef.current = false;
    setProfileOpen(false);
    setActiveSpace("chat");
    setNavStack([]);
  }, [inlineBrowser]);
  const captureInlineManualSelection = useCallback(
    (portalKey: string) => {
      const baselines: Record<string, number> = {};
      for (const sp of assistantSpacePortals) {
        baselines[makeFloatingPipItemKey(sp)] = getFloatingPipAiActionAt(sp);
      }
      setInlineManualId(portalKey);
      setInlineManualBaselines(baselines);
    },
    [assistantSpacePortals],
  );
  const openInlineBrowser = useCallback(
    (item: PortalItem, opts?: { takeover?: boolean }) => {
      autoTuckedPipRef.current = false;
      setProfileOpen(false);
      setActiveSpace("chat");
      setNavStack([]);
      setAgentFloatingTucked(ASSISTANT_CU_AGENT_KEY, false);
      const itemSpaceKey = makeFloatingDockSpaceKey(
        item.hostId,
        item.aiBrowserSpaceId ?? item.computerUse?.sessionId ?? item.id,
      );
      if (itemSpaceKey) setSpaceFloatingTucked(itemSpaceKey, false);
      if (opts?.takeover) {
        captureInlineManualSelection(makeFloatingPipItemKey(item));
      }
      if (item.computerUse) {
        openAssistantInlineBrowser({
          kind: "portal",
          hostId: item.hostId,
          portalId: item.id,
          agentKey: item.agentKey || `cu:${item.computerUse.sessionId}`,
          title: item.computerUse.targetApp || item.title || "桌面控制",
          fromPip: inlineBrowser?.fromPip ?? true,
        });
        return;
      }
      if (!item.aiBrowserSpaceId) return;
      openAssistantInlineBrowser({
        kind: "ai-browser",
        hostId: item.hostId,
        spaceId: item.aiBrowserSpaceId,
        portalId: item.id,
        title: item.title || "AI 浏览器",
        fromPip: inlineBrowser?.fromPip ?? true,
      });
    },
    [captureInlineManualSelection, inlineBrowser?.fromPip],
  );
  const selectInlineSpace = useCallback(
    (item: PortalItem) => {
      captureInlineManualSelection(makeFloatingPipItemKey(item));
      openInlineBrowser(item);
    },
    [captureInlineManualSelection, openInlineBrowser],
  );
  useEffect(() => {
    if (!inlineBrowser || inlineBrowser.kind === "native-browser") {
      inlineActiveRef.current = false;
      inlinePrevActionAtRef.current = {};
      if (inlineManualId !== null) setInlineManualId(null);
      if (inlineManualBaselines !== null) setInlineManualBaselines(null);
      return;
    }
    const nextActionMap: Record<string, number> = {};
    for (const sp of assistantSpacePortals) {
      nextActionMap[makeFloatingPipItemKey(sp)] = getFloatingPipAiActionAt(sp);
    }
    if (!inlineActiveRef.current) {
      inlineActiveRef.current = true;
      inlinePrevActionAtRef.current = nextActionMap;
      return;
    }
    const prevActionMap = inlinePrevActionAtRef.current;
    inlinePrevActionAtRef.current = nextActionMap;
    if (assistantSpacePortals.length <= 1) return;
    const nextFocus = resolveAutoFocusFloatingPipItem({
      items: assistantSpacePortals,
      prevActiveId: currentInlinePortalId,
      userSelectedId: inlineManualId,
      manualActionBaselines: inlineManualBaselines ?? undefined,
      prevActionAtById: prevActionMap,
      getOwnership: (it) => it.computerUse?.ownership ?? it.aiBrowserOwnership,
      getActionAt: (it) => getFloatingPipAiActionAt(it),
      getHostId: (it) => it.hostId,
    });
    const nextFocusKey = nextFocus ? makeFloatingPipItemKey(nextFocus) : null;
    if (!nextFocus || nextFocusKey === currentInlinePortalId) return;
    if (inlineManualId && nextFocusKey !== inlineManualId) {
      setInlineManualId(null);
      setInlineManualBaselines(null);
    }
    openInlineBrowser(nextFocus);
  }, [
    assistantSpacePortals,
    currentInlinePortalId,
    inlineBrowser,
    inlineManualBaselines,
    inlineManualId,
    openInlineBrowser,
  ]);
  const closeInlineBrowserToPip = useCallback(() => {
    const target = inlineBrowser;
    const wasFromPip = Boolean(target?.fromPip);
    closeAssistantInlineBrowser();
    if (wasFromPip) {
      setAgentFloatingTucked(ASSISTANT_CU_AGENT_KEY, false);
      if (target && target.kind !== "native-browser") {
        const primarySpaceKey =
          target.kind === "ai-browser"
            ? makeFloatingDockSpaceKey(target.hostId, target.spaceId)
            : makeFloatingDockSpaceKey(target.hostId, target.portalId);
        if (primarySpaceKey) setSpaceFloatingTucked(primarySpaceKey, false);
        if (target.kind === "ai-browser" && target.portalId) {
          const portalKey = makeFloatingDockSpaceKey(target.hostId, target.portalId);
          if (portalKey && portalKey !== primarySpaceKey) setSpaceFloatingTucked(portalKey, false);
        }
      }
      if (assistantSpaceKey) setSpaceFloatingTucked(assistantSpaceKey, false);
    }
  }, [assistantSpaceKey, inlineBrowser]);
  const popOutInlineBrowserToWork = useCallback(() => {
    if (!inlineBrowser) return;
    const target = inlineBrowser;
    closeAssistantInlineBrowser();
    if (target.kind === "portal") {
      openPortalTab(target.hostId, target.agentKey || ASSISTANT_CU_AGENT_KEY, target.title, {
        activePortalId: target.portalId,
      });
    } else if (target.kind === "native-browser") {
      openNativeBrowserSpaceTab(target.browserSpaceId, target.url, target.title, {
        webId: target.webId,
      });
    } else {
      openAiBrowserTab(target.hostId, target.spaceId, target.title, {
        portalId: target.portalId,
      });
    }
    setWorkbenchMode("work");
  }, [inlineBrowser]);
  const restoreTuckedPip = useCallback(() => {
    autoTuckedPipRef.current = false;
    setProfileOpen(false);
    expandAll();
    setAgentFloatingTucked(ASSISTANT_CU_AGENT_KEY, false);
    setAgentFloatingTucked(FLOATING_DOCK_WORKSPACE_KEY, false);
  }, []);
  const inlineBrowserCtx = useMemo(
    () => ({
      openInline: openInlineBrowser,
      suspended: Boolean(inlineBrowser),
      drawerOpen: Boolean(drawer),
    }),
    [drawer, inlineBrowser, openInlineBrowser],
  );
  const lastBrowserRef = useRef<AssistantInlineBrowserTarget | null>(null);
  if (inlineBrowser) lastBrowserRef.current = inlineBrowser;
  const browserPresence = useMotionPresence(Boolean(inlineBrowser), 280);
  const renderedBrowser = inlineBrowser ?? (browserPresence.mounted ? lastBrowserRef.current : null);
  const lastDrawerRef = useRef<DrawerId>("abilities");
  if (drawer) lastDrawerRef.current = drawer;
  const drawerPresence = useMotionPresence(Boolean(drawer), 280);
  const renderedDrawer = drawer ?? (drawerPresence.mounted ? lastDrawerRef.current : null);
  const botRailFit = computeBotRailFit(bodyWidth);
  const botSideActive = botSideTab === "bot" || botSideTab === "room";
  const botSideWideActive = botSideActive && botSideWide && botRailFit.canWide;
  const botCardExclusive = botSideActive && botRailFit.botSideExclusive;
  const exclusive = renderedBrowser
    ? browserExclusive
    : renderedDrawer
      ? fit.drawerExclusive
      : showCard && (fit.profileExclusive || botCardExclusive);
  // An explicit new destination takes priority over the panel parked by a pinned phone.
  const leavePhoneSection = useCallback((force = false) => {
    const route = phoneNavigationStore.get().route;
    if (assistantPhoneStore.get().open && (force || route === "partners" || route === "sources")) {
      yieldedRightRef.current = null;
      setAssistantPhoneOpen(false);
    }
  }, []);
  useEffect(() => {
    if (botOpenReqSeq <= 0) return;
    leavePhoneSection();
    if (inlineBrowser) closeAssistantInlineBrowser();
    setActiveSpace("chat");
    setProfileOpen(true);
  }, [botOpenReqSeq, leavePhoneSection]);
  const pushCurrentFrame = useCallback(() => {
    if (activeSpace === "chat" && !profileOpen) return;
    setNavStack((prev) => {
      const top = prev[prev.length - 1];
      if (top && top.space === activeSpace && top.profileOpen === profileOpen && top.subTab === subTab) {
        return prev;
      }
      return [...prev.slice(-11), { space: activeSpace, profileOpen, subTab }];
    });
  }, [activeSpace, profileOpen, subTab]);
  useEffect(() => {
    if (!teaHouseEnabled) {
      if (assistantPhoneStore.get().open && phoneNavigationStore.get().route === "partners") setAssistantPhoneOpen(false);
      stopTeaHouse();
    }
  }, [teaHouseEnabled]);
  useEffect(() => subscribeConnectorReady((ev) => {
    const label = ev.label || ev.connectorKind;
    toast(`已连接「${label}」，正在继续任务`);
  }), [toast]);
  const selectSpace = useCallback((target: AssistantSpaceId, management = false) => {
    const direct = management || target === "memories";
    leavePhoneSection(direct);
    if (inlineBrowser && target !== "chat") closeAssistantInlineBrowser();
    const next = direct ? target : toggleAssistantSpace(activeSpace, target);
    if (next === "chat") {
      setNavStack([]);
      if (fit.profileExclusive) setProfileOpen(false);
    } else if (next !== activeSpace) {
      pushCurrentFrame();
    }
    if (target === "config") setSubTab("reply");
    setActiveSpace(next);
    if (!isOutboundUiStateSyncSuppressed()) {
      recordLocalFocusPosition({ workbenchMode: "assistant", assistantSection: focusSection(next) });
    }
  }, [activeSpace, fit.profileExclusive, inlineBrowser, leavePhoneSection, pushCurrentFrame]);
  const openManagement = useCallback((route: "social" | "subscriptions") => selectSpace(route, true), [selectSpace]);
  const selectPhone = useCallback((route: PhoneSection) => {
    if (!teaHouseEnabled) return;
    const closing = phoneSection === route;
    if (closing) setAssistantPhoneOpen(false);
    else openPhone(route);
    if (!isOutboundUiStateSyncSuppressed()) {
      const section = closing ? focusSection(yieldedRightRef.current?.space ?? activeSpace) : "teahouse";
      recordLocalFocusPosition({ workbenchMode: "assistant", assistantSection: section });
    }
  }, [activeSpace, phoneSection, teaHouseEnabled]);
  const remoteHydrationSeq = syncedUiStateStore.use((s) => s.remoteHydrationSeq);
  useEffect(() => {
    const { state, localLastInteractionAt } = syncedUiStateStore.get();
    const section = state.lastFocus?.assistantSection;
    if (!section) return;
    if (localLastInteractionAt > 0 && (state.lastFocus?.updatedAt ?? 0) <= localLastInteractionAt) return;
    if (section === "teahouse") {
      if (teaHouseEnabled) openPhone("partners");
    } else {
      leavePhoneSection(section === "memory");
      setActiveSpace(section === "memory" ? "memories" : section === "capabilities" ? "abilities" : "chat");
    }
  }, [remoteHydrationSeq, teaHouseEnabled, leavePhoneSection]);
  const navStackRef = useRef(navStack);
  navStackRef.current = navStack;
  const profileOpenRef = useRef(profileOpen);
  profileOpenRef.current = profileOpen;

  const goBack = useCallback(() => {
    const prev = navStackRef.current;
    const target = prev[prev.length - 1];
    if (!target) {
      setActiveSpace("chat");
      return;
    }
    setNavStack(prev.slice(0, -1));
    setActiveSpace(target.space);
    setProfileOpen(target.profileOpen);
    setSubTab(target.subTab);
    if (!isOutboundUiStateSyncSuppressed()) {
      recordLocalFocusPosition({ workbenchMode: "assistant", assistantSection: focusSection(target.space) });
    }
  }, []);
  const backLabel = useMemo(() => {
    const top = navStack[navStack.length - 1];
    if (!top) return null;
    if (top.space !== "chat") return DRAWER_TITLES[top.space as DrawerId] ?? "上一页";
    if (top.profileOpen) return "资料卡";
    return null;
  }, [navStack]);
  const toggleCard = useCallback(() => {
    leavePhoneSection();
    if (inlineBrowser) {
      closeAssistantInlineBrowser();
    }
    if (effectivePipVisible) {
      // Smoothly tuck the floating browser PiP into the quiet topbar pill and open the profile card in one click (zero nag toast).
      autoTuckedPipRef.current = true;
      setAgentFloatingTucked(ASSISTANT_CU_AGENT_KEY, true);
      setPipVisible(false);
      setNavStack([]);
      setActiveSpace("chat");
      setProfileOpen(true);
      return;
    }
    setNavStack([]);
    setActiveSpace("chat");
    const next = drawer ? true : !profileOpenRef.current;
    setProfileOpen(next);
    if (!next && autoTuckedPipRef.current) {
      autoTuckedPipRef.current = false;
      setAgentFloatingTucked(ASSISTANT_CU_AGENT_KEY, false);
    }
  }, [drawer, effectivePipVisible, inlineBrowser, leavePhoneSection]);
  const openSources = useCallback(() => launchPhoneSection("subscriptions", "main"), []);
  const openMemories = useCallback(() => selectSpace("memories"), [selectSpace]);
  const openConfig = useCallback((tab: AssistantTab = "models") => {
    pushCurrentFrame();
    setSubTab(tab);
    setActiveSpace("config");
  }, [pushCurrentFrame]);
  const openTasks = useCallback(() => {
    openTasksTab();
    shellStore.set((s) => ({ ...s, returnToAssistantFromAgent: "tasks" }));
  }, []);

  const onCall = useCallback(async () => {
    if (voiceCallStore.get().status !== "idle") { hangupVoiceCall(); return; }
    setActiveSpace("chat");
    if (fit.profileExclusive) setProfileOpen(false);
    if (!assistantStore.get().voice) {
      toast("先选好声音，再开始通话");
      openConfig("voice");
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

  const clearResidualStageSelection = useCallback((target?: EventTarget | null) => {
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return;
    if (target instanceof Element) {
      if (target.closest('.bubble, .md-block, .pk-card, .asst-thinking-body, .asst-exec-chain, pre, code, input, textarea, [contenteditable="true"]')) {
        return;
      }
    }
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      sel.removeAllRanges();
    }
  }, []);

  useLayoutEffect(() => {
    clearResidualStageSelection();
  }, [clearResidualStageSelection]);

  useEffect(() => { syncLegacyUpstreamFeedsToAssistantSources(); }, []);
  const [anchorMetrics, setAnchorMetrics] = useState<StageAnchorMeasurement | undefined>(undefined);
  useLayoutEffect(() => {
    const node = body.current;
    if (!node) return;
    const syncAnchor = () => {
      const m = measureStageAnchorBounds(node);
      setAnchorMetrics((prev) => (sameStageAnchorMeasurement(prev, m) ? prev : m));
    };
    const resize = () => {
      const w = node.clientWidth;
      setBodyWidth((prev) => (prev === w ? prev : w));
      const next = assistantStageFit(w);
      setFit(prev => prev.profileExclusive === next.profileExclusive && prev.drawerExclusive === next.drawerExclusive ? prev : next);
      const nextBrowserExcl = w < 984;
      setBrowserExclusive((prev) => (prev === nextBrowserExcl ? prev : nextBrowserExcl));
      if (next.profileExclusive) setProfileOpen(false);
      syncAnchor();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    const syncPip = () => { setPipVisible(Boolean(node.querySelector(":scope > .aib-pip"))); syncAnchor(); };
    syncPip();
    const pip = new MutationObserver(syncPip);
    pip.observe(node, { childList: true });
    return () => { observer.disconnect(); pip.disconnect(); };
  }, []);
  const railMode = exclusive ? "none" : inlineBrowser ? "browser" : drawer ? "drawer" : showCard ? (botSideWideActive ? "bot-side-wide" : botSideActive ? "bot-side" : "card") : "none";
  const phoneLayout = useMemo(() => {
    const layout = computeAssistantPhoneLayout(bodyWidth, resolveStageRailReservedPx(bodyWidth, railMode), phoneOpen);
    return phonePresence === "pinned" ? fitPinnedPhone(layout, exclusive, Boolean(inlineBrowser)) : layout;
  }, [bodyWidth, railMode, phoneOpen, phonePresence, exclusive, inlineBrowser]);
  // Manual phone open reversibly yields conflicting right rail when chat would fall below 440px; auto-preview NEVER closes owner panels.
  useLayoutEffect(() => {
    if (phoneOpen && phonePresence === "pinned" && phoneLayout.shouldYieldRightRail && (drawer || showCard)) {
      if (!yieldedRightRef.current) yieldedRightRef.current = { space: activeSpace, profileOpen };
      setActiveSpace("chat");
      setProfileOpen(false);
    } else if (!phoneOpen && yieldedRightRef.current) {
      const prev = yieldedRightRef.current;
      yieldedRightRef.current = null;
      setActiveSpace(prev.space);
      setProfileOpen(prev.profileOpen);
    }
  }, [phoneOpen, phonePresence, phoneLayout.shouldYieldRightRail, drawer, showCard, activeSpace, profileOpen]);
  const leftPhoneFootprintPx = phoneLayout.mode === "docked" ? ASSISTANT_PHONE_LEFT_OFFSET + phoneLayout.phoneWidth + ASSISTANT_PHONE_GAP : 0;
  useAssistantBannerSlot(body, exclusive, railMode, leftPhoneFootprintPx);
  const anchorFit = computeStageAnchorFit(bodyWidth, railMode, anchorMetrics, leftPhoneFootprintPx);
  const bodyStyle = (phoneLayout.padLeft > 0 || leftPhoneFootprintPx > 0)
    ? ({ ...(phoneLayout.padLeft > 0 ? { "--asst-pad-left": `${phoneLayout.padLeft}px` } : {}), ...(leftPhoneFootprintPx > 0 ? { "--asst-anchor-left": `${leftPhoneFootprintPx}px` } : {}) } as CSSProperties)
    : undefined;
  const assistantPortalOwnership = assistantPortal?.computerUse?.ownership ?? assistantPortal?.aiBrowserOwnership;
  const tuckedBrowserLabel =
    assistantPortal && pipTucked && !inlineBrowser
      ? assistantPortalOwnership === "agentHandoff"
        ? "等你接管 · 展开浮窗"
        : "展开浮窗"
      : null;
  const tuckedBrowserUrgent = Boolean(tuckedBrowserLabel && assistantPortalOwnership === "agentHandoff");
  return (
    <div className="v3-assistant-stage is-centered-dot" data-testid="pure-assistant-stage" onMouseDownCapture={(e) => clearResidualStageSelection(e.target)}>
      <AssistantHeader working={fleet.working.length} blocked={fleet.blocked.length} drawer={drawer} showCard={showCard}
        toggleCard={toggleCard} selectSpace={selectSpace} openSources={openSources} openTasks={openTasks} onCall={onCall}
        tuckedBrowserLabel={tuckedBrowserLabel} tuckedBrowserUrgent={tuckedBrowserUrgent} onRestoreTuckedBrowser={restoreTuckedPip}
        teaHouseEnabled={teaHouseEnabled} phoneSection={phoneSection} teaUnread={teaUnread} onSelectPhone={selectPhone} />
      <AssistantInlineBrowserContext.Provider value={inlineBrowserCtx}>
      <div className={`v3-asst-body is-centered${exclusive ? " is-exclusive" : ""}`} data-rail={railMode} data-anchor-fit={anchorFit} data-phone-dock={phoneLayout.mode === "docked" ? "open" : "closed"} style={bodyStyle} ref={body}>
        <AiBrowserFloatingPiP scopeAgentKeys={[ASSISTANT_CU_AGENT_KEY]} strictScopeOnly />
        <AssistantPhoneSurface layout={phoneLayout} onOpenConnectionsDrawer={() => openManagement("social")} onOpenManagement={openManagement}
          onDismiss={() => { setAssistantPhoneOpen(false); recordLocalFocusPosition({ workbenchMode: "assistant", assistantSection: focusSection(yieldedRightRef.current?.space ?? activeSpace) }); }} />
        <main className="v3-asst-center">
          <AssistantView
            fullStage
            blockedCount={fleet.blocked.length}
            workingCount={fleet.working.length}
            onOpenAgent={jumpFromAssistantToAgent}
            onOpenSources={openSources}
            onOpenMemories={openMemories}
            onOpenConfig={openConfig}
            onOpenOnboarding={() => openAssistantOnboardingModal()}
            onToggleProfile={toggleCard}
            profileOpen={showCard}
          />
        </main>
        {renderedBrowser ? (
          <aside
            className="v3-asst-inline-browser"
            aria-label="助理页内实时浏览器"
            data-testid="assistant-inline-browser"
            data-motion={browserPresence.phase}
            data-browser-kind={renderedBrowser.kind}
            data-portal-id={
              renderedBrowser.kind === "native-browser"
                ? renderedBrowser.browserSpaceId
                : renderedBrowser.kind === "portal"
                  ? renderedBrowser.portalId
                  : renderedBrowser.portalId || renderedBrowser.spaceId
            }
          >
            <div className="v3-asst-inline-browser-head">
              <div className="v3-asst-inline-browser-title">
                <Globe size={14} />
                {renderedBrowser.kind !== "native-browser" && orderedInlineSpaces.length > 1 ? (
                  <div
                    className="aib-pip-spaces"
                    aria-label="助理页内活跃浏览器空间"
                    data-testid="assistant-inline-browser-spaces"
                  >
                    {orderedInlineSpaces.map((sp, idx) => {
                      const spKey = makeFloatingPipItemKey(sp);
                      return (
                        <PocketHintButton
                          key={spKey}
                          type="button"
                          className={`aib-pip-space-pill mono${spKey === currentInlinePortalId ? " is-active" : ""}`}
                          tooltip={formatPortalTooltipTitle(sp)}
                          data-testid={`assistant-inline-space-pill-${idx + 1}`}
                          data-portal-id={sp.id}
                          onClick={() => selectInlineSpace(sp)}
                        >
                          #{idx + 1}
                        </PocketHintButton>
                      );
                    })}
                  </div>
                ) : null}
                <span className="truncate">{renderedBrowser.title}</span>
              </div>
              <div className="v3-asst-inline-browser-actions">
                <PocketButton
                  variant="ghost"
                  size="sm"
                  data-testid="assistant-inline-browser-hub-btn"
                  title="切换或新建浏览器空间"
                  onClick={openBrowserHub}
                >
                  <Globe size={13} />
                  <span>全部空间</span>
                </PocketButton>
                <PocketButton
                  variant="ghost"
                  size="sm"
                  data-testid="assistant-inline-browser-popout-btn"
                  title="切到工作页作为独立标签打开"
                  onClick={popOutInlineBrowserToWork}
                >
                  <ArrowUpRight size={13} />
                  <span>工作页打开</span>
                </PocketButton>
                <PocketButton
                  variant="ghost"
                  size="sm"
                  data-testid="assistant-inline-browser-close-btn"
                  title={renderedBrowser.fromPip && assistantPortal ? "收起回到右上角小窗" : "收起浏览器面板"}
                  onClick={closeInlineBrowserToPip}
                >
                  <X size={14} />
                  <span>{renderedBrowser.fromPip && assistantPortal ? "收起回浮窗" : "收起"}</span>
                </PocketButton>
              </div>
            </div>
            <div className="v3-asst-inline-browser-body">
              {renderedBrowser.kind === "portal" ? (
                <PortalTabPane
                  hostId={renderedBrowser.hostId}
                  agentKey={renderedBrowser.agentKey || ASSISTANT_CU_AGENT_KEY}
                  activePortalId={renderedBrowser.portalId}
                  onSelectPortalId={(pid) => {
                    captureInlineManualSelection(pid);
                    updateAssistantInlineBrowser({ portalId: pid });
                  }}
                  onExpandModal={popOutInlineBrowserToWork}
                />
              ) : renderedBrowser.kind === "native-browser" ? (
                <AssistantInlineNativeBrowserPane
                  browserSpaceId={renderedBrowser.browserSpaceId}
                  webId={renderedBrowser.webId}
                  url={renderedBrowser.url}
                  active={Boolean(inlineBrowser)}
                  onClosed={closeAssistantInlineBrowser}
                />
              ) : (
                <AiBrowserTabPane
                  key={`${renderedBrowser.hostId}:${renderedBrowser.spaceId}`}
                  hostId={renderedBrowser.hostId}
                  spaceId={renderedBrowser.spaceId}
                  portalId={renderedBrowser.portalId}
                  title={renderedBrowser.title}
                  active={Boolean(inlineBrowser)}
                  onClosedSpace={closeAssistantInlineBrowser}
                />
              )}
            </div>
          </aside>
        ) : null}
        <AssistantDotCompanionCard visible={showCard} stageWidth={bodyWidth} onSelectSpace={selectSpace} onOpenBrowserHub={openBrowserHub}
          onClose={toggleCard} onCall={onCall} />
        {renderedDrawer && (
          <AssistantDrawer
            key={JSON.stringify([server, deviceId])}
            drawer={renderedDrawer}
            motionPhase={drawerPresence.phase}
            backLabel={backLabel}
            onBack={goBack}
            onOpenCard={toggleCard}
            selectSpace={selectSpace}
            subTab={subTab}
            onSubTab={setSubTab}
          />
        )}

      </div>
      </AssistantInlineBrowserContext.Provider>
      {teaHouseEnabled ? <TeaHouseModals includeFriendConfirm={false} /> : null}
    </div>
  );
});

/**
 * Decoupled Subscriptions panel rendered directly inside the right-side drawer (zero nested modals!).
 * Clearly shows built-in Herdr Pocket subscriptions already active, plus inline controls to add more.
 */
function AssistantSubscriptionsPanel({ onCloseDrawer }: { onCloseDrawer: () => void }) {
  const toast = useToast();
  const fleet = useFleet();
  const devicesMap = liveStore.use(s => s.devices);
  const tasks = taskBoardStore.use((s) => s.tasks);
  const feeds = taskBoardStore.use((s) => s.feeds);
  const sourcesState = assistantSourcesStore.use((s) => s);

  const [addingSource, setAddingSource] = useState(false);
  const [draftKind, setDraftKind] = useState<Exclude<AssistantSourceKind, "pocket">>("rss");
  const [draftFeedKind, setDraftFeedKind] = useState<"github-issues" | "github-releases">("github-releases");
  const [draftName, setDraftName] = useState("");
  const [draftTarget, setDraftTarget] = useState("");
  const [draftDesc, setDraftDesc] = useState("");
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [pocketExpanded, setPocketExpanded] = useState(true);
  const [calendarExpanded, setCalendarExpanded] = useState(false);

  const scheduledCalendarTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.status !== "done" && (t.triggerAssistant || Boolean(t.scheduledTime || t.triggerAt)))
        .sort((a, b) => a.dateKey.localeCompare(b.dateKey) || (a.scheduledTime ?? "").localeCompare(b.scheduledTime ?? "")),
    [tasks],
  );

  const handleAddSource = () => {
    const target = draftTarget.trim();
    if (!target) {
      toast("请填写订阅地址或仓库名称", true);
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
    setAddingSource(false);
    toast(`已添加订阅：${created.name}`);
    if (created.kind === "github" || created.kind === "rss") {
      setSyncingId(created.id);
      void refreshAssistantSource(created.id)
        .then((n) => {
          if (n > 0) toast(`已拉取 ${n} 条动态`);
        })
        .catch(e => toast(assistantActionError(e, "订阅已添加，暂时无法读取动态"), true))
        .finally(() => setSyncingId(null));
    }
  };

  const handleRefreshSource = async (id: string) => {
    setSyncingId(id);
    try {
      const n = await refreshAssistantSource(id);
      toast(n > 0 ? `已拉取 ${n} 条最新条目` : "已检查订阅状态");
    } catch (e) {
      toast(assistantActionError(e, "刷新失败"), true);
    } finally {
      setSyncingId(null);
    }
  };

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-sources-panel">
      <div className="v3-asst-panel-head">
        <span className="v3-asst-panel-desc">内置订阅已默认开启，你也可以随时订阅更多动态</span>
        <PocketButton
          size="sm"
          variant="primary"
          data-testid="assistant-add-source-btn"
          onClick={() => setAddingSource((v) => !v)}
        >
          <Plus size={12.5} />
          <span>{addingSource ? "收起" : "添加订阅"}</span>
        </PocketButton>
      </div>

      {addingSource ? (
        <div className="v3-asst-conn-form" data-testid="assistant-add-source-inline">
          <div className="v3-add-src-kinds" role="radiogroup" aria-label="订阅类型">
            {EXTERNAL_SUBSCRIPTION_KINDS.map((k) => {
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
                  <Icon size={14} />
                  <strong>{k.label}</strong>
                  <span>{k.desc}</span>
                </button>
              );
            })}
          </div>
          {draftKind === "github" ? (
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">订阅内容</label>
              <PocketSelect
                ariaLabel="GitHub 订阅类型"
                value={draftFeedKind}
                onValueChange={(v) => setDraftFeedKind(v === "github-releases" ? "github-releases" : "github-issues")}
                options={[
                  { value: "github-releases", label: "版本发布（Releases）" },
                  { value: "github-issues", label: "问题与讨论（Issues）" },
                ]}
              />
            </div>
          ) : null}
          <div className="v3-asst-inline-grid-2">
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">订阅名称</label>
              <PocketInput
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                placeholder={`例如：${ASSISTANT_SOURCE_META[draftKind].label}`}
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label className="faint">订阅地址 / 标识</label>
              <PocketInput
                mono
                value={draftTarget}
                onChange={(e) => setDraftTarget(e.target.value)}
                placeholder={ASSISTANT_SOURCE_META[draftKind].placeholder}
              />
            </div>
          </div>
          <div className="stack" style={{ gap: 4 }}>
            <label className="faint">备注（可选）</label>
            <PocketInput
              value={draftDesc}
              onChange={(e) => setDraftDesc(e.target.value)}
              placeholder="例如：只关注重要版本与安全修复"
            />
          </div>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <PocketButton size="sm" variant="ghost" onClick={() => setAddingSource(false)}>取消</PocketButton>
            <PocketButton size="sm" variant="primary" disabled={!draftTarget.trim()} onClick={handleAddSource}>
              <Plus size={12.5} />
              <span>确认订阅</span>
            </PocketButton>
          </div>
        </div>
      ) : null}

      <div className="v3-src-section-title">Atmamis 内置订阅</div>

      <div className={`v3-src-card is-builtin${sourcesState.pocketInternalEnabled ? "" : " is-off"}`}>
        <div className="v3-src-card-top">
          <button
            type="button"
            className="v3-src-card-ident"
            onClick={() => setPocketExpanded((v) => !v)}
          >
            <span className="v3-src-ic is-pink"><Sparkles size={14} /></span>
            <span className="v3-src-meta">
              <strong>电脑与会话动态</strong>
              <small>已订阅 · 同步电脑上在跑与等你确认的任务</small>
            </span>
          </button>
          <PocketSwitch
            checked={sourcesState.pocketInternalEnabled}
            onCheckedChange={setPocketInternalSourceEnabled}
            label="电脑与会话动态"
          />
        </div>
        {sourcesState.pocketInternalEnabled && pocketExpanded ? (
          <div className="v3-src-pocket-list">
            {fleet.blocked.length === 0 && fleet.working.length === 0 ? (
              <div className="v3-src-empty-inline">当前没有进行中或待确认的任务</div>
            ) : (
              [...fleet.blocked, ...fleet.working].slice(0, 6).map((a) => {
                const isBlocked = fleet.blocked.includes(a);
                const hostName = devicesMap[a.deviceId]?.name || a.deviceId;
                return (
                  <button
                    key={a.key}
                    type="button"
                    className={`v3-asst-agent-row${isBlocked ? " is-blocked" : ""}`}
                    onClick={() => {
                      if (isBlocked) acknowledgeAgentAttention(a.key);
                      onCloseDrawer();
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
                      {!isBlocked ? <span className="v3-asst-status-eq" aria-hidden="true"><i /><i /><i /></span> : null}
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
              <small>已订阅 · 按设定时间提醒并触发小羊检查进度</small>
            </span>
          </button>
          <div className="v3-src-actions">
            <PocketBadge tone="pink">{scheduledCalendarTasks.length} 项</PocketBadge>
            <PocketButton
              size="sm"
              variant="soft"
              onClick={() => {
                onCloseDrawer();
                openTasksTab();
              }}
            >
              <span>日历</span>
            </PocketButton>
          </div>
        </div>
        {calendarExpanded ? (
          <div className="v3-src-pocket-list">
            {scheduledCalendarTasks.length === 0 ? (
              <div className="v3-src-empty-inline">
                暂无定时任务，可在日历设定触发时间，或直接让小羊帮你排期
              </div>
            ) : (
              scheduledCalendarTasks.slice(0, 6).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="v3-asst-agent-row"
                  onClick={() => {
                    onCloseDrawer();
                    openTasksTab();
                  }}
                >
                  <Clock size={12.5} />
                  <div className="v3-asst-agent-meta">
                    <span className="truncate">{t.title}</span>
                    <span className="v3-asst-agent-sub truncate mono">
                      {t.dateKey}{t.scheduledTime ? ` · ${t.scheduledTime}` : ""}{t.triggerAssistant ? " · 自动提醒" : ""}
                    </span>
                  </div>
                  <ArrowUpRight size={11.5} className="v3-asst-jump-ic" />
                </button>
              ))
            )}
          </div>
        ) : null}
      </div>

      <div className="v3-src-section-title">更多外部订阅（{sourcesState.sources.length}）</div>
      {sourcesState.sources.length === 0 ? (
        <div className="v3-src-empty-box">
          <p>订阅网站 RSS、GitHub 版本发布或自定义推送，重要动态自动摘要提醒。</p>
          <PocketButton size="sm" variant="soft" onClick={() => setAddingSource(true)}>
            <Plus size={12.5} />
            <span>添加第一条外部订阅</span>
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
                      title="移除订阅"
                      onClick={() => {
                        removeAssistantSource(src.id);
                        toast(`已移除订阅：${src.name}`);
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
  );
}

/**
 * Decoupled Tools panel rendered directly inside the right-side drawer (zero nested modals!).
 */
function AssistantToolsPanel({ onCloseDrawer }: { onCloseDrawer: () => void }) {
  const toast = useToast();
  const asstSettings = assistantStore.use((s) => s.settings);
  const clientCfg = useClientConfig();
  const installedPlugins = pluginStore.use((s) => s.installed);

  const [togglingTool, setTogglingTool] = useState<string | null>(null);
  const [webSearchView, setWebSearchView] = useState<AssistantWebSearchView | null>(null);
  const [webSearchEditOpen, setWebSearchEditOpen] = useState(false);
  const [webSearchKeyDrafts, setWebSearchKeyDrafts] = useState<Record<string, string>>({});
  const [savingWebSearch, setSavingWebSearch] = useState(false);

  useEffect(() => {
    void loadAssistantSettings().catch(() => {});
    void loadAssistantWebSearch().then(setWebSearchView).catch(() => {});
  }, []);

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
        title: "管理会话",
        about: "查看电脑上的任务进度，让不同会话互相配合。",
        scope: "内置",
        icon: Terminal,
      },
      {
        id: "tasks-trace",
        title: "日程与提醒",
        about: "帮你安排日程，到点查看进度并提醒你。",
        scope: "内置",
        icon: Calendar,
        alwaysOn: true,
      },
      {
        id: "personal-memory",
        title: "私人偏好记忆",
        about: "记住你的习惯、称呼、作息与常用项目，越聊越懂你。",
        scope: "内置",
        icon: Sparkles,
        alwaysOn: true,
      },
      {
        id: "uniflo",
        pluginId: "uniflo",
        title: "查历史与花费",
        about: "查找过去的对话记录和模型用量。",
        scope: "历史记录",
        icon: Database,
      },
      {
        id: "workspace",
        pluginId: "workspace",
        title: "工作区代码与 Git",
        about: "读取文件、检索符号、检查仓库分支与提交记录。",
        scope: "本地仓库",
        icon: FolderSearch,
      },
      {
        id: "webfetch",
        pluginId: "webfetch",
        title: "网络搜索与网页阅读",
        about: "搜索资料，读完网页正文后帮你整理重点。",
        scope: "网络调研",
        icon: Search,
      },
      {
        id: "ai-browser",
        title: "AI 浏览器",
        about: "替你打开网页、提取正文和填写表单。",
        scope: "电脑能力",
        icon: Globe,
        externalCheck: () => ({
          enabled: aiBrowserEnabled,
          actionLabel: aiBrowserEnabled ? "管理" : "前往开启",
          onAction: () => {
            onCloseDrawer();
            openSettingsFrame("experimental");
          },
        }),
      },
      {
        id: "opencu",
        title: "操控电脑",
        about: "仅在你授权的设备上操作，遇到登录时自动交还给你。",
        scope: "电脑能力",
        icon: Monitor,
        externalCheck: () => ({
          enabled: openCuInstalled,
          actionLabel: openCuInstalled ? "管理" : "前往开启",
          onAction: () => {
            onCloseDrawer();
            openSettingsFrame("experimental");
          },
        }),
      },
      {
        id: "webhooks",
        pluginId: "webhooks",
        title: "通知转发",
        about: "把摘要和进度发到已连接的外部平台。",
        scope: "外联",
        icon: Webhook,
      },
    ],
    [aiBrowserEnabled, openCuInstalled, onCloseDrawer],
  );

  const handleTogglePlugin = async (pluginId: AssistantPluginId, nextOn: boolean) => {
    setTogglingTool(pluginId);
    try {
      await updateAssistantSettings({ plugins: { ...activePlugins, [pluginId]: nextOn } });
      toast(nextOn ? "已开启" : "已关闭");
    } catch (e) {
      toast(assistantActionError(e, "更新工具失败"), true);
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
      toast("已保存搜索设置");
    } catch (e) {
      toast(assistantActionError(e, "保存搜索设置失败"), true);
    } finally {
      setSavingWebSearch(false);
    }
  };

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-tools-panel">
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
                      <span>{webSearchEditOpen ? "收起密钥" : "设置搜索服务"}</span>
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
                            placeholder={cur?.configured ? `已保存 (${cur.hint || "server"})，输入新值可覆盖` : placeholder}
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
                    disabled={togglingTool !== null || !asstSettings}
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
  );
}
