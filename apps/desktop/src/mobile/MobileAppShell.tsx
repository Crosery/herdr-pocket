import { promptStatus } from "../lib/agentPromptEvidence";
import "../styles/mobile-parity.css";
import { PHONE_PAPER_CSS } from "@herdr-pocket/protocol";
import { PeerNavigator } from "../components/PeerMessageRow";
import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Bot, CalendarDays, ChevronLeft, ChevronRight, Laptop, MessageSquare, PhoneCall, Settings } from "lucide-react";
import { AssistantPhoneMemoTab } from "../components/AssistantPhoneMemoTab";
import { EmptyState, PocketButton, PocketIconButton, PocketModal, useToast } from "../components/PocketUI";
import { matchLiveAgentForLinkedSpace } from "../lib/collabBotSpaceMatch";
import * as projectBotClient from "../lib/projectBotClient";
import type { EnterLinkedSpaceDetail } from "../lib/projectBotClient";
const COLLAB_BOT_ENTER_SPACE_EVENT_NAME =
  projectBotClient.COLLAB_BOT_ENTER_SPACE_EVENT ?? "herdr-pocket:collab-bot-enter-space";
import { canUseChatUi } from "../shell/agentInfo";
import { loadPersistedMobileLocatorState, savePersistedMobileLocatorState } from "./mobileSessionFilters";
import { QuotaAlertDock } from "../components/QuotaAlertDock";
import { ProductBrandAvatar } from "../components/ProductBrandAvatar";
import { XiaoyangOrb } from "../components/MascotAndVendor";
import {
  recordLocalFocusPosition,
} from "../lib/uiStateSync";
import { assistantStore, useTeaHouseEnabled } from "../lib/assistant";
import { assistantPhoneStore, setAssistantPhoneOpen } from "../lib/assistantPhoneState";
import { setPendingPhoneMemoResume } from "../lib/phoneMemoStore";
import { launchPhoneSection } from "../lib/phoneNavigation";
import { getTotalTeaUnread, stopTeaHouse, teaHouseStore } from "../lib/teaHouse";
import { TeaHouseFullStage, TeaHouseModals } from "../components/TeaHouseSurface";
import { allAgents, liveStore, settingsStore, updateSettings } from "../lib/store";
import { taskBoardStore } from "../lib/taskBoardStore";
import { registerStandaloneTasksHost, selectIncompleteTasksCount } from "../shell/standaloneTasksNav";
import { voiceCallStore } from "../lib/voiceCall";
import { ExperimentalAssistantHubWeb } from "./ExperimentalAssistantHubWeb";
import { PhoneNavigationWeb } from "./PhoneNavigationWeb";
import { PhoneSettingsWeb } from "./PhoneSettingsWeb";
import { ExperimentalSessionsHubWeb } from "./ExperimentalSessionsHubWeb";
import { MobileAgentsTab } from "./MobileAgentsTab";
import { MobileAgentDetail } from "./MobileAgentDetail";
import { MobileDevicesTab } from "./MobileDevicesTab";
import { MobileSettingsTab, type MobileAssistantSettingsDeepLink } from "./MobileSettingsTab";
import { isEligibleWebQuickSessionAgent, recordWebRecentAgentKey } from "./mobileQuickSessions";
import type { AssistantTab } from "../views/settings/AssistantSettings";
import { AssistantView } from "../views/AssistantView";
import type {} from "../lib/bridge";
import "../styles/mobile-v3.css";
import "./phoneLayout.css";

declare const __POCKET_TARGET__: string | undefined;

function isH5WebRuntime(): boolean {
  if (typeof __POCKET_TARGET__ !== "undefined" && __POCKET_TARGET__ === "harmony") return false;
  return typeof window !== "undefined" && !window.__TAURI_INTERNALS__ && !window.PocketHarmony;
}

const WorkbenchView = lazy(() => import("../views/WorkbenchView").then((m) => ({ default: m.WorkbenchView })));
const MobileTasksPane = lazy(() => import("./MobileTasksPane").then((m) => ({ default: m.MobileTasksPane })));

export type MobileTabId = "assistant" | "tasks" | "agents" | "devices" | "workbench" | "settings";

function MobileFallback() {
  return (
    <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <XiaoyangOrb mood="working" size={64} />
    </div>
  );
}

export function MobileAppShell({
  tab,
  onTab,
  selectedAgentKey,
  onSelectAgent,
  workbenchAgent,
  onOpenWorkbench,
  onPairPhone,
  onConnectRelay,
  banner,
  overlays,
  fontSize,
}: {
  tab: MobileTabId;
  onTab: (t: MobileTabId) => void;
  selectedAgentKey: string | null;
  onSelectAgent: (key: string | null) => void;
  workbenchAgent: string | null;
  onOpenWorkbench: (agentKey: string) => void;
  onPairPhone: () => void;
  onConnectRelay: () => void;
  banner: ReactNode;
  overlays: ReactNode;
  fontSize: string;
}) {
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const toast = useToast();
  const mobileUiV3 = settingsStore.use((s) => s.mobileUiV3);
  const teaHouseEnabled = useTeaHouseEnabled();
  const teaUnread = teaHouseStore.use((s) => getTotalTeaUnread(s));
  const [mobileAssistantSub, setMobileAssistantSub] = useState<"chat" | "teahouse">("chat");

  useEffect(() => {
    if (!teaHouseEnabled) {
      setMobileAssistantSub("chat");
      stopTeaHouse();
    }
  }, [teaHouseEnabled]);
  const unread = assistantStore.use((s) => s.unread);
  const assistantItems = assistantStore.use((s) => s.items);
  const pendingActions = assistantItems.filter((i) => i.action?.state === "pending").length;
  const defaultAgentMode = settingsStore.use((s) => s.defaultAgentMode ?? "chat");
  const callStatus = voiceCallStore.use((s) => s.status);

  const [detailInitialTab, setDetailInitialTab] = useState<"chat" | "term">(defaultAgentMode);
  const [settingsSubOpen, setSettingsSubOpen] = useState(false);
  const [standaloneMemoOpen, setStandaloneMemoOpen] = useState(false);
  const [standaloneMemoEditing, setStandaloneMemoEditing] = useState(false);
  const [v3MemoResumeSeq, setV3MemoResumeSeq] = useState(0);
  const [assistantSettingsLink, setAssistantSettingsLink] = useState<MobileAssistantSettingsDeepLink | null>(null);
  const openTasksCount = taskBoardStore.use(selectIncompleteTasksCount);
  const tasksReturn = useRef<MobileTabId>("assistant");
  if (tab !== "tasks") tasksReturn.current = tab;
  useLayoutEffect(() => registerStandaloneTasksHost(), []);
  useEffect(() => {
    if (tab !== "assistant" || mobileUiV3) { setStandaloneMemoOpen(false); }
  }, [tab, mobileUiV3]);
  const assistantLinkSeqRef = useRef(0);
  type MemoGraphReturnTicket = { assistantId: string; memoId?: string; fromPhone: boolean; viewerKey: string; generationUid?: string; generation?: number; explicitBack: boolean };
  const memoGraphReturnRef = useRef<MemoGraphReturnTicket | null>(null);
  const currentViewerKey = () => { const s = settingsStore.get(); return `${s.server ?? ""}|${s.deviceId ?? ""}`; };
  const resolveSeatIdentity = (aid: string) => {
    if (aid === "main") return { found: true as const, generationUid: "main", generation: 0 };
    const roster = assistantPhoneStore.get().assistants;
    if (!Array.isArray(roster) || roster.length === 0) return { found: "unknown" as const };
    const seat = roster.find((a) => a.id === aid);
    return seat ? { found: true as const, generationUid: seat.generationUid, generation: seat.generation } : { found: false as const };
  };
  const sameSeatGen = (a: { generationUid?: string; generation?: number }, b: { generationUid?: string; generation?: number }) => {
    if (a.generationUid !== undefined || b.generationUid !== undefined) return Boolean(a.generationUid && b.generationUid && a.generationUid === b.generationUid);
    if (a.generation !== undefined || b.generation !== undefined) return a.generation === b.generation;
    return true;
  };
  const cancelMemoGraphReturn = () => {
    const prev = memoGraphReturnRef.current;
    memoGraphReturnRef.current = null;
    if (prev) setPendingPhoneMemoResume(prev.assistantId, undefined);
  };
  const registerMemoGraphReturn = (assistantId: string, memoId: string | undefined, fromPhone: boolean) => {
    const id = resolveSeatIdentity(assistantId);
    memoGraphReturnRef.current = {
      assistantId, memoId, fromPhone, viewerKey: currentViewerKey(), explicitBack: false,
      ...(id.found === true && id.generationUid !== undefined ? { generationUid: id.generationUid } : {}),
      ...(id.found === true && id.generation !== undefined ? { generation: id.generation } : {}),
    };
  };
  const lastViewerKeyRef = useRef(currentViewerKey());
  useEffect(() => {
    const syncViewer = () => {
      const next = currentViewerKey();
      if (next !== lastViewerKeyRef.current) {
        lastViewerKeyRef.current = next;
        cancelMemoGraphReturn();
      }
    };
    return settingsStore.subscribe?.(syncViewer);
  }, []);
  const settingsReturn = useRef<MobileTabId>("assistant");
  useEffect(() => {
    if (tab === "settings") return;
    const ret = memoGraphReturnRef.current;
    memoGraphReturnRef.current = null;
    if (!ret) return;
    if (tab !== "assistant" || !ret.explicitBack || ret.viewerKey !== currentViewerKey()) {
      setPendingPhoneMemoResume(ret.assistantId, undefined);
      return;
    }
    if (ret.assistantId !== "main") {
      const live = resolveSeatIdentity(ret.assistantId);
      if (live.found !== true || !sameSeatGen(ret, live)) {
        setPendingPhoneMemoResume(ret.assistantId, undefined);
        return;
      }
    }
    setPendingPhoneMemoResume(ret.assistantId, ret.memoId);
    if (mobileUiV3) {
      setV3MemoResumeSeq((n) => n + 1);
    } else if (ret.fromPhone && isH5WebRuntime() && mobileAssistantSub === "chat") {
      launchPhoneSection("memo", ret.assistantId);
    } else if (mobileAssistantSub === "chat") {
      setStandaloneMemoOpen(true);
    }
  }, [tab, mobileUiV3, mobileAssistantSub]);
  const detailReturn = useRef<MobileTabId>("agents");
  const openSettings = () => {
    if (tab === "settings") return;
    cancelMemoGraphReturn();
    settingsReturn.current = tab;
    setAssistantSettingsLink(null);
    setSettingsSubOpen(false);
    onTab("settings");
  };
  const openAssistantSettingsTab = (subTab: AssistantTab) => {
    const returnTo: MobileTabId = tab === "settings" ? settingsReturn.current : tab;
    settingsReturn.current = returnTo;
    assistantLinkSeqRef.current += 1;
    setAssistantSettingsLink({ tab: subTab, seq: assistantLinkSeqRef.current, returnTo });
    setSettingsSubOpen(true);
    onTab("settings");
  };
  const closeAgent = () => {
    onSelectAgent(null);
    onTab(detailReturn.current);
    detailReturn.current = "agents";
  };

  const all = allAgents(agentsMap);
  const nonShell = all.filter((a) => !a.isShell);
  const blockedAgents = nonShell.filter((a) => devices[a.deviceId]?.online && promptStatus(a) === "blocked");
  const blockedCount = blockedAgents.length;
  const onlineHostsCount = Object.values(devices).filter((d) => d.kind === "host" && d.online).length;
  const selectedAgent = selectedAgentKey ? all.find((a) => a.key === selectedAgentKey) ?? null : null;

  useEffect(() => {
    if (selectedAgent && isEligibleWebQuickSessionAgent(selectedAgent)) {
      recordWebRecentAgentKey(selectedAgent.key);
    }
  }, [selectedAgent]);

  const openTasks = () => {
    if (tab !== "tasks") tasksReturn.current = tab;
    onTab("tasks");
  };
  const closeTasks = () => {
    const dest = tasksReturn.current === "tasks" ? "assistant" : tasksReturn.current;
    onTab(dest);
  };

  const hideTabs =
    (tab === "agents" && selectedAgent !== null) ||
    (tab === "settings" && (mobileUiV3 || settingsSubOpen)) ||
    tab === "workbench";

  const assistantBadge = unread + pendingActions || undefined;

  const openAgent = (key: string, initialTab?: "chat" | "term") => {
    const match = all.find((a) => a.key === key);
    if (!match || isEligibleWebQuickSessionAgent(match)) {
      recordWebRecentAgentKey(key);
    }
    if (tab !== "agents" || !selectedAgentKey) detailReturn.current = tab;
    setDetailInitialTab(initialTab ?? defaultAgentMode);
    onSelectAgent(key);
    onTab("agents");
  };

  const openAgentRef = useRef(openAgent);
  openAgentRef.current = openAgent;
  const onSelectAgentRef = useRef(onSelectAgent);
  onSelectAgentRef.current = onSelectAgent;
  const onTabRef = useRef(onTab);
  onTabRef.current = onTab;

  useEffect(() => {
    const onEnterLinkedSpace = (ev: Event) => {
      const detail = (ev as CustomEvent<EnterLinkedSpaceDetail>).detail;
      if (!detail?.space) return;
      const { space } = detail;
      const curSettings = settingsStore.get();
      if (curSettings.hostFilter && space.deviceId && curSettings.hostFilter !== space.deviceId) {
        updateSettings({ hostFilter: space.deviceId });
      }
      const curLocator = loadPersistedMobileLocatorState(curSettings.server);
      savePersistedMobileLocatorState(curSettings.server, {
        ...curLocator,
        spaceFilter: space.spaceName,
        spaceDeviceId: space.deviceId || null,
      });
      const hit = matchLiveAgentForLinkedSpace(space, liveStore.get().agents);
      if (hit) {
        openAgentRef.current(hit.key, canUseChatUi(hit) ? "chat" : "term");
      } else {
        onSelectAgentRef.current(null);
        onTabRef.current("agents");
        toast(`已切换到空间「${space.spaceName}」`);
      }
    };
    if (typeof window === "undefined") return;
    window.addEventListener(COLLAB_BOT_ENTER_SPACE_EVENT_NAME, onEnterLinkedSpace);
    return () => window.removeEventListener(COLLAB_BOT_ENTER_SPACE_EVENT_NAME, onEnterLinkedSpace);
  }, [toast]);

  const showCallBanner = tab !== "assistant" && callStatus !== "idle";
  const hasTopBanner = Boolean(banner) || showCallBanner;

  return (
    <div
      className={`mp-shell${mobileUiV3 ? " is-v3" : ""}${hasTopBanner ? " has-top-banner" : ""}${hideTabs ? " no-tabs" : ""}`}
      style={{ fontSize }}
    >
      {mobileUiV3 ? <style>{PHONE_PAPER_CSS}</style> : null}
      {hasTopBanner ? (
        <div className="mp-top-banners">
          {banner}
          {showCallBanner ? (
            <button
              type="button"
              className="between mp-call-banner"
              onClick={() => { cancelMemoGraphReturn(); onTab("assistant"); }}
            >
              <span className="row" style={{ gap: 6 }}>
                <PhoneCall size={14} />
                <span>{callStatus === "connecting" ? "正在接通小羊语音…" : "正在与小羊语音通话中 · 点此回到通话"}</span>
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="mp-body">
        {tab === "assistant" && !mobileUiV3 && teaHouseEnabled ? (
          <div
            style={{
              display: "flex",
              justifyContent: "center",
              padding: "6px 12px 4px",
              borderBottom: "1px solid var(--divider)",
              background: "var(--surface)",
              flexShrink: 0,
            }}
          >
            <div className="segmented" role="tablist" aria-label="助理视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={mobileAssistantSub === "chat"}
                className={mobileAssistantSub === "chat" ? "active" : ""}
                onClick={() => setMobileAssistantSub("chat")}
              >
                对话
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mobileAssistantSub === "teahouse"}
                className={mobileAssistantSub === "teahouse" ? "active" : ""}
                data-testid="harmony-assistant-teahouse-tab"
                onClick={() => setMobileAssistantSub("teahouse")}
              >
                伙伴{teaUnread > 0 ? ` (${teaUnread})` : ""}
              </button>
            </div>
          </div>
        ) : null}
        {mobileUiV3 && tab === "assistant" ? (
          <div className="phone-home">
            <ExperimentalAssistantHubWeb
              onOpenAgent={(k, t) => openAgent(k, t)}
              onOpenWorkbench={(k) => onOpenWorkbench(k)}
              openMemoSignal={v3MemoResumeSeq}
              onOpenAdvancedMemories={(ctx) => {
                registerMemoGraphReturn(ctx?.assistantId || "main", ctx?.memoId, false);
                openAssistantSettingsTab("memories");
              }}
            />
            <PocketIconButton className="phone-home-settings" tooltip="设置" data-testid="phone-assistant-settings" onClick={openSettings}>
              <Settings size={20} />
            </PocketIconButton>
          </div>
        ) : null}
        {!mobileUiV3 ? (
          <div
            style={
              tab === "assistant" && teaHouseEnabled && mobileAssistantSub === "teahouse"
                ? { display: "none" }
                : { display: "contents" }
            }
          >
            {tab === "assistant" ? <AssistantView
              parked={standaloneMemoOpen || (teaHouseEnabled && mobileAssistantSub === "teahouse")}
              onOpenAgent={(k) => openAgent(k, "chat")}
              onOpenMemories={() => {
                if (mobileAssistantSub === "chat") {
                  setStandaloneMemoOpen(true);
                } else {
                  openAssistantSettingsTab("memories");
                }
              }}
              onOpenAdvancedMemories={(ctx) => {
                registerMemoGraphReturn(ctx?.assistantId || assistantPhoneStore.get().activeAssistantId || "main", ctx?.memoId, true);
                setAssistantPhoneOpen(false);
                openAssistantSettingsTab("memories");
              }}
              onOpenTasks={openTasks}
              onOpenConfig={() => openAssistantSettingsTab("models")}
              memoriesOpenMemo={mobileAssistantSub === "chat"}
              compactPhone={isH5WebRuntime() && mobileAssistantSub === "chat"}
            /> : null}
          </div>
        ) : null}
        {tab === "tasks" ? (
          <Suspense fallback={<MobileFallback />}>
            <MobileTasksPane onBack={closeTasks} />
          </Suspense>
        ) : null}
        {tab === "assistant" && !mobileUiV3 && teaHouseEnabled && mobileAssistantSub === "teahouse" ? (
          <TeaHouseFullStage onShrinkToSideCard={() => setMobileAssistantSub("chat")} />
        ) : null}
        {teaHouseEnabled ? <TeaHouseModals includeFriendConfirm={false} /> : null}
        {!mobileUiV3 ? (
          <PocketModal
            open={standaloneMemoOpen}
            onOpenChange={(next) => {
              setStandaloneMemoOpen(next);
              if (!next) setStandaloneMemoEditing(false);
            }}
            title={`${assistantStore.get().settings.customName?.trim() || "小羊"} · 备忘录`}
            hideHeader={standaloneMemoEditing}
            width={420}
          >
            <div style={{ height: "68vh", maxHeight: 560, display: "flex", flexDirection: "column" }} data-testid="mobile-web-standalone-memo-modal">
              <AssistantPhoneMemoTab
                assistantId="main"
                assistantName={assistantStore.get().settings.customName?.trim() || "小羊"}
                onEditingModeChange={setStandaloneMemoEditing}
                onCloseStandalone={() => {
                  setStandaloneMemoOpen(false);
                  setStandaloneMemoEditing(false);
                }}
                onOpenAdvancedMemories={(ctx) => {
                  registerMemoGraphReturn(ctx?.assistantId || "main", ctx?.memoId, false);
                  setStandaloneMemoOpen(false);
                  setStandaloneMemoEditing(false);
                  openAssistantSettingsTab("memories");
                }}
              />
            </div>
          </PocketModal>
        ) : null}
        <Suspense fallback={<MobileFallback />}>
          {tab === "agents" ? (
            selectedAgentKey ? (
              selectedAgent ? (
                <PeerNavigator.Provider value={openAgent}>
                <MobileAgentDetail
                  agent={selectedAgent}
                  initialTab={detailInitialTab}
                  onBack={closeAgent}
                  onOpenWorkbench={(key) => onOpenWorkbench(key)}
                />
                </PeerNavigator.Provider>
              ) : (
                <div className="mp-scroll">
                  <div style={{ marginBottom: 10 }}>
                    <PocketButton size="sm" variant="ghost" onClick={closeAgent}>
                      <ChevronLeft size={16} />
                      返回列表
                    </PocketButton>
                  </div>
                  <EmptyState mood="waiting" title="找不到这个 Agent" body="它可能已关闭，或所在电脑当前离线。" />
                </div>
              )
            ) : mobileUiV3 ? (
              <ExperimentalSessionsHubWeb
                onSelectAgent={openAgent}
                onOpenDevices={() => onTab("devices")}
                onOpenSettings={openSettings}
                onOpenAssistant={() => onTab("assistant")}
              />
            ) : (
              <MobileAgentsTab
                onSelectAgent={(key, initialTab) => openAgent(key, initialTab)}
                onOpenDevices={() => onTab("devices")}
                onOpenSettings={() => onTab("settings")}
                onOpenAssistant={() => onTab("assistant")}
              />
            )
          ) : null}

          {tab === "devices" ? (
            <MobileDevicesTab
              onShowHostAgents={(hostId) => {
                updateSettings({ hostFilter: hostId });
                onSelectAgent(null);
                onTab("agents");
              }}
              onPairPhone={onPairPhone}
            />
          ) : null}

          {tab === "workbench" ? (
            <div className="mp-detail-root">
              <div className="mp-detail-header">
                <div className="mp-detail-top">
                  <PocketIconButton size="sm" tooltip="返回" onClick={() => onTab("agents")}>
                    <ChevronLeft size={18} />
                  </PocketIconButton>
                  <div className="grow truncate" style={{ fontWeight: 800 }}>工作区文件</div>
                </div>
              </div>
              <div className="mp-detail-body">
                <WorkbenchView agentKey={workbenchAgent} mobileLayout />
              </div>
            </div>
          ) : null}

          {tab === "settings" && mobileUiV3 ? (
            <PhoneSettingsWeb
              onPairPhone={onPairPhone}
              onConnectRelay={onConnectRelay}
              onDevices={() => onTab("devices")}
              assistantDeepLink={assistantSettingsLink}
              onBackToTab={(targetTab) => {
                if (memoGraphReturnRef.current && targetTab === "assistant") memoGraphReturnRef.current.explicitBack = true;
                else cancelMemoGraphReturn();
                setAssistantSettingsLink(null);
                setSettingsSubOpen(false);
                onTab(targetTab as MobileTabId);
              }}
              onBack={() => {
                if (memoGraphReturnRef.current && settingsReturn.current === "assistant") memoGraphReturnRef.current.explicitBack = true;
                else cancelMemoGraphReturn();
                setAssistantSettingsLink(null);
                onTab(settingsReturn.current);
              }}
            />
          ) : tab === "settings" ? (
            <MobileSettingsTab
              onPairPhone={onPairPhone}
              onConnectRelay={onConnectRelay}
              onSubPaneChange={setSettingsSubOpen}
              assistantDeepLink={assistantSettingsLink}
              onBackToTab={(targetTab) => {
                if (memoGraphReturnRef.current && targetTab === "assistant") memoGraphReturnRef.current.explicitBack = true;
                else cancelMemoGraphReturn();
                setAssistantSettingsLink(null);
                setSettingsSubOpen(false);
                onTab(targetTab);
              }}
            />
          ) : null}
        </Suspense>
      </div>

      {!hideTabs ? (
        mobileUiV3 ? (
          <PhoneNavigationWeb
            active={tab} unread={unread}
            onTab={next => { if (next === "agents") onSelectAgent(null); onTab(next); }}
            onOpenAgent={openAgent} onSettings={openSettings}
          />
        ) : (
        <nav className="mp-tabbar" aria-label="主导航">
          {(
            [
              { id: "assistant", label: "助理", icon: MessageSquare, badge: assistantBadge },
              { id: "tasks", label: "任务", icon: CalendarDays, badge: openTasksCount || undefined },
              { id: "agents", label: "Agents", icon: Bot, badge: blockedCount || undefined },
              { id: "devices", label: "设备", icon: Laptop },
              { id: "settings", label: "设置", icon: Settings },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-tour={`mp-tab-${item.id}`}
                data-testid={item.id === "tasks" ? "mp-tab-tasks" : undefined}
                aria-current={active ? "page" : undefined}
                className={`mp-tab-btn${active ? " active" : ""}`}
                onClick={() => {
                  if (item.id === "settings") {
                    setAssistantSettingsLink(null);
                    setSettingsSubOpen(false);
                  }
                  if (item.id === "tasks" && tab !== "tasks") {
                    tasksReturn.current = tab;
                  }
                  if (item.id === "agents" && tab === "agents") {
                    onSelectAgent(null);
                  }
                  if (item.id === "assistant") {
                    recordLocalFocusPosition({ workbenchMode: "assistant" });
                  } else if (item.id === "agents") {
                    recordLocalFocusPosition({ workbenchMode: "work" });
                  }
                  onTab(item.id);
                }}
              >
                <div className="mp-tab-pill">
                  {item.id === "assistant" ? (
                    <ProductBrandAvatar size={20} radius="50%" testId="mobile-shell-product-brand-avatar" />
                  ) : (
                    <Icon size={20} />
                  )}
                  {"badge" in item && item.badge ? (
                    <span className="mp-tab-badge num">{item.badge > 99 ? "99+" : item.badge}</span>
                  ) : null}
                  {mobileUiV3 && item.id === "devices" && onlineHostsCount > 0 ? (
                    <span className="mp-tab-online-dot" aria-hidden />
                  ) : null}
                </div>
                <span className="mp-tab-label">{item.label}</span>
              </button>
            );
          })}
        </nav>
        )
      ) : null}

      <QuotaAlertDock variant="mobile" onOpenQuotas={openSettings} />
      {overlays}
    </div>
  );
}
