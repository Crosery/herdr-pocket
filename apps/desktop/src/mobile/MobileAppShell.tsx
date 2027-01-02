import "../styles/mobile-parity.css";
import { PHONE_PAPER_CSS } from "@herdr-pocket/protocol";
import { PeerNavigator } from "../components/PeerMessageRow";
import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, PhoneCall } from "lucide-react";
import { EmptyState, PocketButton, PocketIconButton, useToast } from "../components/PocketUI";
import { matchLiveAgentForLinkedSpace } from "../lib/collabBotSpaceMatch";
import * as projectBotClient from "../lib/projectBotClient";
import type { EnterLinkedSpaceDetail } from "../lib/projectBotClient";
const COLLAB_BOT_ENTER_SPACE_EVENT_NAME =
  projectBotClient.COLLAB_BOT_ENTER_SPACE_EVENT ?? "herdr-pocket:collab-bot-enter-space";
import { canUseChatUi } from "../shell/agentInfo";
import { loadPersistedMobileLocatorState, savePersistedMobileLocatorState } from "./mobileSessionFilters";
import { QuotaAlertDock } from "../components/QuotaAlertDock";
import { XiaoyangOrb } from "../components/MascotAndVendor";
import { assistantStore, useTeaHouseEnabled } from "../lib/assistant";
import { assistantPhoneStore } from "../lib/assistantPhoneState";
import { setPendingPhoneMemoResume } from "../lib/phoneMemoStore";
import type { AssistantConfigDeepLink } from "../lib/phoneNavigation";
import { getTotalTeaUnread, stopTeaHouse, teaHouseStore } from "../lib/teaHouse";
import { TeaHouseSideCardPanel, TeaHouseModals } from "../components/TeaHouseSurface";
import { allAgents, liveStore, settingsStore, updateSettings } from "../lib/store";
import { taskBoardStore } from "../lib/taskBoardStore";
import { registerStandaloneTasksHost, selectIncompleteTasksCount } from "../shell/standaloneTasksNav";
import { voiceCallStore } from "../lib/voiceCall";
import { ExperimentalAssistantHubWeb } from "./ExperimentalAssistantHubWeb";
import { PhoneNavigationWeb } from "./PhoneNavigationWeb";
import { PhoneSettingsWeb } from "./PhoneSettingsWeb";
import { ExperimentalSessionsHubWeb } from "./ExperimentalSessionsHubWeb";
import { MobileAgentDetail } from "./MobileAgentDetail";
import { MobileDevicesTab } from "./MobileDevicesTab";
import type { MobileAssistantSettingsDeepLink } from "./mobileNavigationTypes";
import { isEligibleWebQuickSessionAgent, recordWebRecentAgentKey } from "./mobileQuickSessions";
import "../styles/mobile-v3.css";
import "./phoneLayout.css";
import "./phoneGlass.css";

const WorkbenchView = lazy(() => import("../views/WorkbenchView").then((m) => ({ default: m.WorkbenchView })));
const MobileTasksPane = lazy(() => import("./MobileTasksPane").then((m) => ({ default: m.MobileTasksPane })));

import type { MobileTabId } from "./mobileNavigationTypes";
export type { MobileTabId };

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
  const toast = useToast();
  const teaHouseEnabled = useTeaHouseEnabled();
  const teaUnread = teaHouseStore.use((s) => getTotalTeaUnread(s));
  // Partners is a temporary full-screen destination, not a second assistant layout.
  const [partnerOrigin, setPartnerOrigin] = useState<MobileTabId | null>(null);
  const partnersOpen = teaHouseEnabled && partnerOrigin === tab;
  useEffect(() => {
    if (!teaHouseEnabled) stopTeaHouse();
    if (!teaHouseEnabled || partnerOrigin !== tab) setPartnerOrigin(null);
  }, [teaHouseEnabled, tab, partnerOrigin]);
  const unread = assistantStore.use((s) => s.unread);
  const defaultAgentMode = settingsStore.use((s) => s.defaultAgentMode ?? "chat");
  const callStatus = voiceCallStore.use((s) => s.status);

  const [detailInitialTab, setDetailInitialTab] = useState<"chat" | "term">(defaultAgentMode);
  const [memoResumeSeq, setMemoResumeSeq] = useState(0);
  const [assistantSettingsLink, setAssistantSettingsLink] = useState<MobileAssistantSettingsDeepLink | null>(null);
  const openTasksCount = taskBoardStore.use(selectIncompleteTasksCount);
  const tasksReturn = useRef<MobileTabId>("assistant");
  if (tab !== "tasks") tasksReturn.current = tab;
  useLayoutEffect(() => registerStandaloneTasksHost(), []);
  const assistantLinkSeqRef = useRef(0);
  type MemoGraphReturnTicket = { assistantId: string; memoId?: string; viewerKey: string; generationUid?: string; generation?: number; explicitBack: boolean };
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
  const registerMemoGraphReturn = (assistantId: string, memoId: string | undefined) => {
    const id = resolveSeatIdentity(assistantId);
    memoGraphReturnRef.current = {
      assistantId, memoId, viewerKey: currentViewerKey(), explicitBack: false,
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
    setMemoResumeSeq((n) => n + 1);
  }, [tab]);
  const detailReturn = useRef<MobileTabId>("agents");
  const openSettings = () => {
    if (tab === "settings") return;
    cancelMemoGraphReturn();
    settingsReturn.current = tab;
    setAssistantSettingsLink(null);
    onTab("settings");
  };
  const openAssistantSettingsTab = (subTab: AssistantConfigDeepLink) => {
    const returnTo: MobileTabId = tab === "settings" ? settingsReturn.current : tab;
    settingsReturn.current = returnTo;
    assistantLinkSeqRef.current += 1;
    setAssistantSettingsLink({ tab: subTab, seq: assistantLinkSeqRef.current, returnTo });
    onTab("settings");
  };
  const closeAgent = () => {
    onSelectAgent(null);
    onTab(detailReturn.current);
    detailReturn.current = "agents";
  };

  const all = allAgents(agentsMap);
  const selectedAgent = selectedAgentKey ? all.find((a) => a.key === selectedAgentKey) ?? null : null;

  useEffect(() => {
    if (selectedAgent && isEligibleWebQuickSessionAgent(selectedAgent)) {
      recordWebRecentAgentKey(selectedAgent.key);
    }
  }, [selectedAgent]);

  const closeTasks = () => {
    const dest = tasksReturn.current === "tasks" ? "assistant" : tasksReturn.current;
    onTab(dest);
  };

  const hideTabs =
    (tab === "agents" && selectedAgent !== null) ||
    tab === "workbench" || tab === "tasks" || partnersOpen;

  const workbenchReturn = useRef<MobileTabId>("agents");
  const openWorkbench = (key: string) => {
    workbenchReturn.current = tab;
    onOpenWorkbench(key);
  };
  const closeWorkbench = () => {
    onTab(workbenchReturn.current);
    workbenchReturn.current = "agents";
  };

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

  const showCallBanner = (tab !== "assistant" || partnersOpen) && callStatus !== "idle";
  const hasTopBanner = Boolean(banner) || showCallBanner;

  return (
    <div
      className={`mp-shell is-v3${hasTopBanner ? " has-top-banner" : ""}${hideTabs ? " no-tabs" : ""}`}
      data-liquid-glass="1"
      style={{ fontSize }}
    >
      <style>{PHONE_PAPER_CSS}</style>
      {hasTopBanner ? (
        <div className="mp-top-banners">
          {banner}
          {showCallBanner ? (
            <button
              type="button"
              className="between mp-call-banner"
              onClick={() => { setPartnerOrigin(null); cancelMemoGraphReturn(); onTab("assistant"); }}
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
        {partnersOpen ? (
          <TeaHouseSideCardPanel onMobileBack={() => setPartnerOrigin(null)} />
        ) : tab === "assistant" ? (
          <div className="phone-home">
            <ExperimentalAssistantHubWeb
              onOpenAgent={(k, t) => openAgent(k, t)}
              onOpenWorkbench={openWorkbench}
              onOpenTasks={() => onTab("tasks")}
              openTasksCount={openTasksCount}
              partners={teaHouseEnabled ? { unread: teaUnread, open: () => setPartnerOrigin("assistant") } : undefined}
              openMemoSignal={memoResumeSeq}
              onOpenAdvancedMemories={(ctx) => {
                registerMemoGraphReturn(ctx?.assistantId || "main", ctx?.memoId);
                openAssistantSettingsTab("memories");
              }}
            />
          </div>
        ) : null}
        {tab === "tasks" ? (
          <Suspense fallback={<MobileFallback />}>
            <MobileTasksPane onBack={closeTasks} />
          </Suspense>
        ) : null}
        {teaHouseEnabled ? <TeaHouseModals includeFriendConfirm={false} /> : null}
        {!partnersOpen ? <Suspense fallback={<MobileFallback />}>
          {tab === "agents" ? (
            selectedAgentKey ? (
              selectedAgent ? (
                <PeerNavigator.Provider value={openAgent}>
                <MobileAgentDetail
                  agent={selectedAgent}
                  initialTab={detailInitialTab}
                  onBack={closeAgent}
                  onOpenWorkbench={openWorkbench}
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
            ) : (
              <ExperimentalSessionsHubWeb
                onSelectAgent={openAgent}
                onOpenDevices={() => onTab("devices")}
                onOpenSettings={openSettings}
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
                  <PocketIconButton size="sm" tooltip="返回" onClick={closeWorkbench}>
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

          {tab === "settings" ? (
            <PhoneSettingsWeb
              onPairPhone={onPairPhone}
              onConnectRelay={onConnectRelay}
              onDevices={() => onTab("devices")}
              assistantDeepLink={assistantSettingsLink}
              onBackToTab={(targetTab) => {
                if (memoGraphReturnRef.current && targetTab === "assistant") memoGraphReturnRef.current.explicitBack = true;
                else cancelMemoGraphReturn();
                setAssistantSettingsLink(null);
                onTab(targetTab);
              }}
              onBack={() => {
                if (memoGraphReturnRef.current && settingsReturn.current === "assistant") memoGraphReturnRef.current.explicitBack = true;
                else cancelMemoGraphReturn();
                setAssistantSettingsLink(null);
                onTab(settingsReturn.current);
              }}
            />
          ) : null}
        </Suspense> : null}
      </div>

      {!hideTabs ? (
        <PhoneNavigationWeb
          active={tab} unread={unread} openTasksCount={openTasksCount}
          onTab={next => { if (next === "agents") onSelectAgent(null); onTab(next); }}
          onOpenAgent={openAgent} onSettings={openSettings}
          partners={teaHouseEnabled ? { unread: teaUnread, open: () => setPartnerOrigin(tab) } : undefined}
        />
      ) : null}

      <QuotaAlertDock variant="mobile" onOpenQuotas={openSettings} />
      {overlays}
    </div>
  );
}
