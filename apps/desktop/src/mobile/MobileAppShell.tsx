import { promptStatus } from "../lib/agentPromptEvidence";
import { PHONE_PAPER_CSS } from "@herdr-pocket/protocol";
import { PeerNavigator } from "../components/PeerMessageRow";
import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from "react";
import { Bot, ChevronLeft, ChevronRight, Laptop, MessageSquare, PhoneCall, Settings } from "lucide-react";
import { EmptyState, PocketButton, PocketIconButton } from "../components/PocketUI";
import { QuotaAlertDock } from "../components/QuotaAlertDock";
import { ProductBrandAvatar } from "../components/ProductBrandAvatar";
import { XiaoyangOrb } from "../components/MascotAndVendor";
import {
  recordLocalFocusPosition,
} from "../lib/uiStateSync";
import { assistantStore, useTeaHouseEnabled } from "../lib/assistant";
import { getTotalTeaUnread, stopTeaHouse, teaHouseStore } from "../lib/teaHouse";
import { TeaHouseFullStage, TeaHouseModals } from "../components/TeaHouseSurface";
import { allAgents, liveStore, settingsStore, updateSettings } from "../lib/store";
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

export type MobileTabId = "assistant" | "agents" | "devices" | "workbench" | "settings";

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
  const [mobileTasksOpen, setMobileTasksOpen] = useState(false);
  const [assistantSettingsLink, setAssistantSettingsLink] = useState<MobileAssistantSettingsDeepLink | null>(null);
  useEffect(() => {
    if (tab !== "assistant" || mobileUiV3) setMobileTasksOpen(false);
  }, [tab, mobileUiV3]);
  const assistantLinkSeqRef = useRef(0);
  const settingsReturn = useRef<MobileTabId>("assistant");
  const detailReturn = useRef<MobileTabId>("agents");
  const openSettings = () => {
    if (tab === "settings") return;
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

  const hideTabs =
    (tab === "assistant" && !mobileUiV3 && mobileTasksOpen) ||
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
              onClick={() => onTab("assistant")}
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
        {tab === "assistant" && !mobileUiV3 && !mobileTasksOpen && teaHouseEnabled ? (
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
            />
            <PocketIconButton className="phone-home-settings" tooltip="设置" data-testid="phone-assistant-settings" onClick={openSettings}>
              <Settings size={20} />
            </PocketIconButton>
          </div>
        ) : null}
        {!mobileUiV3 ? (
          <div
            style={
              tab === "assistant" && (mobileTasksOpen || (teaHouseEnabled && mobileAssistantSub === "teahouse"))
                ? { display: "none" }
                : { display: "contents" }
            }
          >
            {tab === "assistant" ? <AssistantView
              onOpenAgent={(k) => openAgent(k, "chat")}
              onOpenMemories={() => openAssistantSettingsTab("memories")}
              onOpenTasks={() => setMobileTasksOpen(true)}
              onOpenConfig={() => openAssistantSettingsTab("models")}
              compactPhone={isH5WebRuntime() && mobileAssistantSub === "chat"}
            /> : null}
          </div>
        ) : null}
        {tab === "assistant" && !mobileUiV3 && mobileTasksOpen ? (
          <Suspense fallback={<MobileFallback />}>
            <MobileTasksPane onBack={() => setMobileTasksOpen(false)} />
          </Suspense>
        ) : null}
        {tab === "assistant" && !mobileUiV3 && !mobileTasksOpen && teaHouseEnabled && mobileAssistantSub === "teahouse" ? (
          <TeaHouseFullStage onShrinkToSideCard={() => setMobileAssistantSub("chat")} />
        ) : null}
        {teaHouseEnabled ? <TeaHouseModals includeFriendConfirm={false} /> : null}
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
              onBack={() => onTab(settingsReturn.current)}
            />
          ) : tab === "settings" ? (
            <MobileSettingsTab
              onPairPhone={onPairPhone}
              onConnectRelay={onConnectRelay}
              onSubPaneChange={setSettingsSubOpen}
              assistantDeepLink={assistantSettingsLink}
              onBackToTab={(targetTab) => {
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
                className={`mp-tab-btn${active ? " active" : ""}`}
                onClick={() => {
                  if (item.id === "settings") {
                    setAssistantSettingsLink(null);
                    setSettingsSubOpen(false);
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
