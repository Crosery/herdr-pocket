import { PeerNavigator } from "../components/PeerMessageRow";
import { Suspense, lazy, useEffect, useState, type ReactNode } from "react";
import { Bot, ChevronLeft, ChevronRight, Laptop, MessageSquare, PhoneCall, Settings } from "lucide-react";
import { EmptyState, PocketButton, PocketIconButton } from "../components/PocketUI";
import { QuotaAlertDock } from "../components/QuotaAlertDock";
import { ProductBrandAvatar } from "../components/ProductBrandAvatar";
import { XiaoyangOrb } from "../components/MascotAndVendor";
import {
  clearPendingRemoteFocus,
  recordLocalFocusPosition,
  syncedUiStateStore,
} from "../lib/uiStateSync";
import { assistantStore, useTeaHouseEnabled } from "../lib/assistant";
import { getTotalTeaUnread, stopTeaHouse, teaHouseStore } from "../lib/teaHouse";
import { TeaHouseFullStage, TeaHouseModals } from "../components/TeaHouseSurface";
import { allAgents, liveStore, settingsStore, updateSettings } from "../lib/store";
import { voiceCallStore } from "../lib/voiceCall";
import { MobileAgentsTab } from "./MobileAgentsTab";
import { MobileAgentDetail } from "./MobileAgentDetail";
import { MobileDevicesTab } from "./MobileDevicesTab";
import { MobileSettingsTab } from "./MobileSettingsTab";
import { AssistantView } from "../views/AssistantView";
import "../styles/mobile-v3.css";

const WorkbenchView = lazy(() => import("../views/WorkbenchView").then((m) => ({ default: m.WorkbenchView })));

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
  const hasSnapshot = liveStore.use((s) => s.hasSnapshot);
  const pendingRemoteFocus = syncedUiStateStore.use((s) => s.pendingRemoteFocus);
  const [mobileAssistantSub, setMobileAssistantSub] = useState<"chat" | "teahouse">("chat");

  useEffect(() => {
    if (!pendingRemoteFocus || !hasSnapshot) return;
    if (pendingRemoteFocus.workbenchMode === "assistant") {
      onSelectAgent(null);
      onTab("assistant");
      if (pendingRemoteFocus.assistantSection === "teahouse" && teaHouseEnabled) {
        setMobileAssistantSub("teahouse");
      }
    } else if (pendingRemoteFocus.selectedAgentKey) {
      const target = allAgents(agentsMap).find((a) => a.key === pendingRemoteFocus.selectedAgentKey);
      if (target) {
        onTab("agents");
        onSelectAgent(target.key);
      }
    } else if (pendingRemoteFocus.workbenchMode === "work") {
      onTab("agents");
    }
    clearPendingRemoteFocus();
  }, [agentsMap, hasSnapshot, onSelectAgent, onTab, pendingRemoteFocus, teaHouseEnabled]);
  useEffect(() => {
    if (!teaHouseEnabled) {
      setMobileAssistantSub("chat");
      stopTeaHouse();
    }
  }, [teaHouseEnabled]);
  const unread = assistantStore.use((s) => s.unread);
  const pendingActions = assistantStore.use((s) => s.items.filter((i) => i.action?.state === "pending").length);
  const callStatus = voiceCallStore.use((s) => s.status);

  const [detailInitialTab, setDetailInitialTab] = useState<"chat" | "term">("chat");
  const [settingsSubOpen, setSettingsSubOpen] = useState(false);

  const all = allAgents(agentsMap);
  const nonShell = all.filter((a) => !a.isShell);
  const blockedAgents = nonShell.filter((a) => devices[a.deviceId]?.online && a.status === "blocked");
  const blockedCount = blockedAgents.length;
  const workingCount = nonShell.filter((a) => devices[a.deviceId]?.online && a.status === "working").length;
  const onlineHostsCount = Object.values(devices).filter((d) => d.kind === "host" && d.online).length;
  const selectedAgent = selectedAgentKey ? all.find((a) => a.key === selectedAgentKey) ?? null : null;

  const hideTabs =
    (tab === "agents" && selectedAgent !== null) ||
    (tab === "settings" && settingsSubOpen) ||
    tab === "workbench";

  const assistantBadge = unread + pendingActions || undefined;

  const openAgent = (key: string, initialTab: "chat" | "term" = "chat") => {
    setDetailInitialTab(initialTab);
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
        {tab === "assistant" && mobileUiV3 && nonShell.length > 0 ? (
          <div className="mp-v3-pulse-wrap">
            <button
              type="button"
              className={`mp-v3-pulse${blockedCount > 0 ? " is-attn" : ""}`}
              onClick={() => {
                const firstBlocked = blockedAgents[0];
                if (firstBlocked) openAgent(firstBlocked.key, "chat");
                else onTab("agents");
              }}
            >
              <span className="mp-v3-pulse-dot" />
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="truncate" style={{ fontWeight: 700, fontSize: 13 }}>
                  {blockedCount > 0
                    ? `${blockedCount} 个任务等你批准 · 其余 ${Math.max(0, nonShell.length - blockedCount)} 个运行中`
                    : workingCount > 0
                      ? `${onlineHostsCount} 台电脑在线 · ${workingCount} 个 Agent 正在推进`
                      : `${onlineHostsCount} 台电脑在线 · 共 ${nonShell.length} 个 Agent 待命`}
                </div>
                <div className="faint truncate" style={{ fontSize: 11.5 }}>
                  {blockedAgents[0]
                    ? `${devices[blockedAgents[0].deviceId]?.name ?? ""} · ${blockedAgents[0].title || blockedAgents[0].harness}`
                    : "点按直达 Agents 列表"}
                </div>
              </div>
              <ChevronRight size={15} className="faint" />
            </button>
          </div>
        ) : null}
        {tab === "assistant" && teaHouseEnabled ? (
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
                茶会{teaUnread > 0 ? ` (${teaUnread})` : ""}
              </button>
            </div>
          </div>
        ) : null}
        <div
          style={
            tab === "assistant" && teaHouseEnabled && mobileAssistantSub === "teahouse"
              ? { display: "none" }
              : { display: "contents" }
          }
        >
          {tab === "assistant" ? <AssistantView onOpenAgent={(k) => openAgent(k, "chat")} /> : null}
        </div>
        {tab === "assistant" && teaHouseEnabled && mobileAssistantSub === "teahouse" ? (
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
                  onBack={() => onSelectAgent(null)}
                  onOpenWorkbench={(key) => onOpenWorkbench(key)}
                />
                </PeerNavigator.Provider>
              ) : (
                <div className="mp-scroll">
                  <div style={{ marginBottom: 10 }}>
                    <PocketButton size="sm" variant="ghost" onClick={() => onSelectAgent(null)}>
                      <ChevronLeft size={16} />
                      返回列表
                    </PocketButton>
                  </div>
                  <EmptyState mood="waiting" title="找不到这个 Agent" body="它可能已关闭，或所在电脑当前离线。" />
                </div>
              )
            ) : (
              <MobileAgentsTab
                onSelectAgent={(key, initialTab) => openAgent(key, initialTab)}
                onOpenDevices={() => onTab("devices")}
                onOpenSettings={() => onTab("settings")}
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

          {tab === "settings" ? (
            <MobileSettingsTab
              onPairPhone={onPairPhone}
              onConnectRelay={onConnectRelay}
              onSubPaneChange={setSettingsSubOpen}
            />
          ) : null}
        </Suspense>
      </div>

      {!hideTabs ? (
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
      ) : null}

      <QuotaAlertDock variant="mobile" onOpenQuotas={() => onTab("settings")} />
      {overlays}
    </div>
  );
}
