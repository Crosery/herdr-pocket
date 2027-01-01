import { promptStatus } from "./lib/agentPromptEvidence";
import { lazy, Suspense, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { AlertCircle, AppWindow, Bot, Laptop, MessageSquare, Moon, QrCode, Server, Settings, Sun, X } from "lucide-react";
import { parsePairLink, parseTeaInviteLink, type IdentityHintResponse, type PairResponse } from "@herdr-pocket/protocol";
import { dismissTransientToasts, overlayStore, PocketBadge, PocketButton, PocketErrorBoundary, PocketInput, PocketModal, ToastProvider, useToast } from "./components/PocketUI";
import { XiaoyangOrb } from "./components/MascotAndVendor";
import type { NavItem } from "./components/Sidebar";
import { DesktopShell } from "./shell/DesktopShell";
const MobileAppShell = lazy(() => import("./mobile/MobileAppShell").then((m) => ({ default: m.MobileAppShell })));
const PairPhoneModal = lazy(() => import("./components/PairPhoneModal").then((m) => ({ default: m.PairPhoneModal })));
import { ConnectRelayPanel, RELAY_EXPLAINER } from "./components/ConnectRelayPanel";
const AssistantOnboardingModal = lazy(() => import("./components/AssistantOnboardingModal").then((m) => ({ default: m.AssistantOnboardingModal })));
import { BotActivityPanel } from "./components/BotActivityPanel";
import { ProjectBotDrawer } from "./components/ProjectBotDrawer";
import { H5InstallAppCard } from "./components/H5InstallAppCard";
const H5PasskeyPromptModal = lazy(() => import("./components/H5PasskeyPromptModal").then((m) => ({ default: m.H5PasskeyPromptModal })));
import { classifyAccountServerTarget } from "./lib/entryScreenMeta";
import { TutorialSandboxStage, closeInteractiveTutorialReplay, tutorialReplayStore } from "./components/TutorialSandboxStage";
import "./lib/desktopRelayFeatures";
import { SourceLinkViewer } from "./components/SourceLinkViewer";
import { UpdatePrompt } from "./components/UpdatePrompt";
import { VoiceHud } from "./components/VoiceInput";
import { OnboardingView, type OnboardStep } from "./views/OnboardingView";
import type { SettingsSection } from "./views/SettingsView";
import { assistantConfigStore, assistantOnboardingModalStore, assistantStore,
  closeAssistantOnboardingModal, shouldAutoOpenDesktopAssistantOnboarding,
} from "./lib/assistant";
import { useBotCollaborationLifecycle } from "./lib/botLifecycle";
import { detectPlatform, getHostdStatus, isH5Web, isHarmony, isTauri, loadSession, resolveDocumentPlatformAttr } from "./lib/bridge";
import { forwardOfficialBrowserReturn, handleOfficialOpenUrl } from "./lib/officialServerAuth";
import { initH5Pwa } from "./lib/pwa";
import {
  fetchIdentityHint, inferRelayUrlFromLocation, isPasskeySupported, recognizeWebDevice,
  trySilentReconfirm,
} from "./lib/h5Identity";
import {
  clearFirstRunPasskeyPrompt, firstRunOverlayScopeKey, getFirstRunOverlaySnapshot, getHandledFirstRunAutoOverlays,
  isFirstRunSessionDeferred, markFirstRunAutoOverlayHandled, queueFirstRunPasskeyPrompt, resetAllFirstRunOverlays,
  resetFirstRunOverlaysForScope, resolveActiveFirstRunOverlay, subscribeFirstRunOverlay,
} from "./lib/firstRunOverlayCoordinator";
import { DEMO_URL, isGuidedDemoDevice, isMockServer } from "./lib/mock";
import { native } from "./lib/native";
import { startTrafficLightSync } from "./lib/trafficLightSync";
import { installWindowDragBridge } from "./lib/windowDrag";
import { ensureChatQueueWatcher } from "./lib/chatQueue";
import { ensureVoiceAiDownloadWatcher, voiceAiDownloadStore } from "./lib/voiceAiDownload";
import {
  buildCuteFontFamily,
  buildUiFontFamily,
  ensureUiFontLoaded,
  localHostIdStore,
  refreshLocalHostIdFast,
} from "./lib/fonts";
import { hydrateWorkspaceState } from "./lib/workspacePersist";
import { portalStore } from "./lib/portalClient";
import { startAutoUpdateChecks } from "./lib/updates";
import {
  answerJoinRequest, applyAuthenticatedPairResponse, cancelPendingLocalHostPairing, completePairing, getActiveToken, getJoinRequest,
  pairWithLocalHostWithin, pingRelay, setTutorialStatus, signOut, startLocalDirectOnly, startRelayLink, stopRelayLink,
} from "./lib/relay";
import { allAgents, applyThemeAttribute, liveStore, settingsStore, spacedTitle, updateSettings } from "./lib/store";
import { useEnergyAttributes, useViewportTier } from "./lib/layout";
import { clientConfigStore, startClientConfig } from "./lib/config";
import { autoCookieSync, collectLocalAiPortalCookieSyncCandidates, installAutoCookieUserActivityTracker } from "./lib/autoCookieSync";
import { demoQuestion } from "./lib/onboarding";
import { openAgentTab, setWorkbenchMode, shellStore, tabLeaves } from "./shell/shellStore"; import { reconcileMobileTabAndWorkbenchMode } from "./shell/standaloneTasksNav";
import { assistantPageOnboardingStore, markAssistantPageOnboardingSeen, resetAssistantPageOnboardingSeen, shouldAutoOpenAssistantPageFirstEntry } from "./lib/assistantPageOnboardingState";
import { bindTransientToastNavigationSync } from "./lib/overlayStore";
import { assistantPhoneStore } from "./lib/assistantPhoneState";
import { phoneNavigationStore } from "./lib/phoneNavigation";
import { TeaHouseFriendConfirmModal } from "./components/TeaHouseSurface";
import {
  checkLocationForTeaInvite, dismissTeaIncomingAlert, handleIncomingTeaInviteUrl,
  openTeaRoomFromAlert, resolveTeaAvatarSrc, teaHouseStore,
} from "./lib/teaHouse";
import { rememberInferredRelay, useFirstChatAdmission } from "./components/first/useFirstChatAdmission";
import { logger } from "./lib/log";
import { shouldDesktopShellYieldKeyToMonaco } from "./lib/monacoSetup";
import { installGlobalActionTelemetry } from "./lib/actionTelemetry";
import { installDesktopOwnerActivityReporter } from "./lib/ownerActivityReporter";
import {
  popL3Surface,
  pushL3Surface,
  setPageContext,
  subscribeDesktopShellPageTelemetry,
} from "./lib/pageTelemetry";
import { startDesktopPerfTelemetry } from "./lib/perfTelemetry";
import { dispatchPaneFind, extractSingleLineSelection, isAnyPaneFindOpen } from "./lib/paneFind";
import { terminalOwnsCtrlK } from "./lib/termKeys";
import { attachHudToVoiceCall, dismissVoiceMessage, hangupVoiceCall, setVoiceMuted, startVoiceCall, voiceCallStore } from "./lib/voiceCall";
declare const __FIRST_CHAT__: boolean;
const firstChat = typeof __FIRST_CHAT__ !== "undefined" && __FIRST_CHAT__;
const FirstEntry = lazy(()=>import("./components/first/FirstEntry"));
type TabId = "assistant" | "tasks" | "agents" | "devices" | "workbench" | "settings";
type Boot = "loading" | "auto" | "ready";

interface CmdItem {
  id: string;
  group: "页面" | "操作" | "Agent";
  label: string;
  hint?: string;
  icon?: ComponentType<{ size?: number }>;
  run: () => void;
}

/**
 * Isolated mobile-only command palette modal so desktop `PocketAppShell` never subscribes to
 * `liveStore.agents` or `assistantStore` and stays immune to background agent snapshot churn.
 */
const MobileCommandPaletteModal = memo(function MobileCommandPaletteModal({
  onClose,
  onSelectTab,
  onOpenAgent,
  onPairPhone,
  onConnectRelay,
}: {
  onClose: () => void;
  onSelectTab: (tab: TabId) => void;
  onOpenAgent: (key: string) => void;
  onPairPhone: () => void;
  onConnectRelay: () => void;
}) {
  const agentsMap = liveStore.use((s) => s.agents);
  const unread = assistantStore.use((s) => s.unread);
  const pendingActions = assistantStore.use((s) => s.items.filter((i) => i.action?.state === "pending").length);
  const [cmdQuery, setCmdQuery] = useState("");
  const [cmdIndex, setCmdIndex] = useState(0);
  useEffect(() => {
    document.getElementById(`cmdk-${cmdIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [cmdIndex]);

  const agents = useMemo(() => allAgents(agentsMap).filter((a) => !a.isShell), [agentsMap]);
  const blockedCount = useMemo(() => agents.filter((a) => promptStatus(a) === "blocked").length, [agents]);
  const cmdMatches = useMemo(() => {
    const kq = cmdQuery.trim().toLowerCase();
    return agents.filter((a) => !kq || spacedTitle(a).toLowerCase().includes(kq) || a.harness.toLowerCase().includes(kq)).slice(0, 8);
  }, [agents, cmdQuery]);

  const navItems: NavItem<Exclude<TabId, "settings">>[] = [
    { id: "assistant", label: "助理", icon: MessageSquare, badge: unread + pendingActions || undefined },
    { id: "agents", label: "Agents", icon: Bot, badge: blockedCount || undefined },
    { id: "devices", label: "设备", icon: Laptop },
    { id: "workbench", label: "工作台", icon: AppWindow },
  ];

  const toggleDark = () => {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    updateSettings({ theme: isDark ? "light" : "dark" });
  };

  const kq = cmdQuery.trim().toLowerCase();
  const isDarkNow = document.documentElement.getAttribute("data-theme") === "dark";
  const cmdItems = ([
    ...[...navItems, { id: "settings" as const, label: "设置", icon: Settings }].map<CmdItem>((n) => ({
      id: `page-${n.id}`,
      group: "页面",
      label: n.label,
      icon: n.icon,
      run: () => {
        onSelectTab(n.id);
        onClose();
      },
    })),
    { id: "act-pair", group: "操作", label: "扫码连接手机", icon: QrCode, run: () => { onClose(); onPairPhone(); } },
    { id: "act-relay", group: "操作", label: "连接中转服务器", icon: Server, run: () => { onClose(); onConnectRelay(); } },
    { id: "act-theme", group: "操作", label: isDarkNow ? "切换到浅色" : "切换到暗色", icon: isDarkNow ? Sun : Moon, run: () => { toggleDark(); onClose(); } },
  ] as CmdItem[]).filter((it) => !kq || it.label.toLowerCase().includes(kq));
  for (const a of cmdMatches) {
    cmdItems.push({ id: `agent-${a.key}`, group: "Agent", label: spacedTitle(a), hint: a.harness, icon: Bot, run: () => { onOpenAgent(a.key); onClose(); } });
  }
  const cmdActive = Math.min(cmdIndex, Math.max(0, cmdItems.length - 1));

  return (
    <PocketModal open onOpenChange={(open) => { if (!open) onClose(); }} title="快速跳转" width={480}>
      <div className="stack cmdk">
        <PocketInput
          autoFocus
          role="combobox"
          aria-expanded
          aria-controls="cmdk-list"
          aria-activedescendant={cmdItems[cmdActive] ? `cmdk-${cmdActive}` : undefined}
          placeholder="搜索 Agent，或跳到某个页面…"
          value={cmdQuery}
          onChange={(e) => {
            setCmdQuery(e.target.value);
            setCmdIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (!cmdItems.length) return;
              const step = e.key === "ArrowDown" ? 1 : -1;
              setCmdIndex((cmdActive + step + cmdItems.length) % cmdItems.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              cmdItems[cmdActive]?.run();
            }
          }}
        />
        <div id="cmdk-list" role="listbox" aria-label="跳转目标" className="cmdk-list">
          {cmdItems.length === 0 ? <div className="faint cmdk-empty">没有找到匹配的页面或 Agent</div> : null}
          {cmdItems.map((item, i) => {
            const Icon = item.icon;
            return (
              <div key={item.id} className="cmdk-block">
                {i === 0 || cmdItems[i - 1]!.group !== item.group ? <div className="cmdk-group">{item.group}</div> : null}
                <button
                  id={`cmdk-${i}`}
                  role="option"
                  aria-selected={i === cmdActive}
                  tabIndex={-1}
                  className={`cmdk-item${i === cmdActive ? " active" : ""}`}
                  onMouseMove={() => i !== cmdActive && setCmdIndex(i)}
                  onClick={item.run}
                >
                  {Icon ? <Icon size={15} /> : null}
                  <span className="grow truncate">{item.label}</span>
                  {item.hint ? <span className="faint truncate cmdk-hint">{item.hint}</span> : null}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </PocketModal>
  );
});

function PocketAppShell() {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const deviceId = settingsStore.use((s) => s.deviceId);
  const theme = settingsStore.use((s) => s.theme);
  const textScale = settingsStore.use((s) => s.textScale);
  const uiFontFamily = clientConfigStore.use((s) => s.config.general.fontFamily);
  const collapsedPref = settingsStore.use((s) => s.sidebarCollapsed);
  const onboarding = settingsStore.use((s) => s.onboarding);
  const tutorialStatus = settingsStore.use((s) => s.tutorialStatus);
  const tutorialServerSynced = liveStore.use((s) => s.tutorialServerSynced);
  const lifecycle = liveStore.use((s) => s.lifecycle);
  const lifecycleServerSynced = liveStore.use((s) => s.lifecycleServerSynced);
  const lifecycleLegacyFallback = liveStore.use((s) => s.lifecycleLegacyFallback);
  const assistantCfg = assistantConfigStore.use((s) => s.config);
  const assistantCfgLoaded = assistantConfigStore.use((s) => s.loaded);
  const admitFirst = useFirstChatAdmission(firstChat);
  const manualAssistantOnboardingOpen = assistantOnboardingModalStore.use((s) => s.manualOpen);
  const assistantOnboardingDismissSeq = assistantOnboardingModalStore.use((s) => s.dismissSeq);
  const tutorialReplayOpen = tutorialReplayStore.use((s) => s.open);
  const link = liveStore.use((s) => s.link);
  const callMessage = voiceCallStore.use((s) => s.message);
  const teaIncomingAlert = teaHouseStore.use((s) => s.latestIncomingAlert);
  const teaSurfaceActive = teaHouseStore.use((s) => s.teaSurfaceActive);
  const workbenchMode = shellStore.use((s) => s.workbenchMode);

  useEnergyAttributes();
  useBotCollaborationLifecycle();
  const tier = useViewportTier();
  const mobileLayout = tier === "mobile";
  const rail = tier === "rail" || ((tier === "regular" || tier === "wide") && collapsedPref);

  const [boot, setBoot] = useState<Boot>("loading");
  const [tab, setTab] = useState<TabId>(() => {
    if (typeof window !== "undefined") {
      const hasAgentParam = new URLSearchParams(window.location.search).has("agent");
      if (!hasAgentParam && window.innerWidth < 860) return "assistant";
    }
    return "agents";
  });
  const [settingsSection] = useState<SettingsSection>("general");
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  const [workbenchAgent, setWorkbenchAgent] = useState<string | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const [relayOpen, setRelayOpen] = useState(false);
  const [guide, setGuide] = useState<{ step: OnboardStep; error: string | null } | null>(null);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [h5Hint, setH5Hint] = useState<IdentityHintResponse | null>(null);
  const [pendingApproveId, setPendingApproveId] = useState<string | null>(null);
  const [approveReq, setApproveReq] = useState<{ id: string; name: string; platform?: string } | null>(null);
  const [approveBusy, setApproveBusy] = useState(false);
  // Desktop without a relay: the guide floats over the (empty) shell and can be closed.
  const [firstGuideClosed, setFirstGuideClosed] = useState(false);
  const [autoSyncGraceElapsed, setAutoSyncGraceElapsed] = useState(false);
  const autoLoginEpochRef = useRef(0);
  const overlayCoord = useSyncExternalStore(subscribeFirstRunOverlay, getFirstRunOverlaySnapshot, getFirstRunOverlaySnapshot);
  const overlayScopeKey = firstRunOverlayScopeKey(server, deviceId);
  const prevOverlayScopeRef = useRef<string | null>(overlayScopeKey);
  const mobileRef = useRef(mobileLayout);
  mobileRef.current = mobileLayout;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const selectedAgentRef = useRef(selectedAgent);
  selectedAgentRef.current = selectedAgent;

  // Synchronously align `tab` when crossing the 860px layout breakpoint so `inAssistantView`
  // never flashes `false` for even a single render frame (preserving active onboarding state).
  const [prevMobileLayout, setPrevMobileLayout] = useState(mobileLayout);
  if (prevMobileLayout !== mobileLayout) {
    setPrevMobileLayout(mobileLayout);
    if (mobileLayout && workbenchMode === "assistant" && tab !== "assistant") {
      setTab("assistant");
    } else if (mobileLayout && workbenchMode === "tasks" && tab !== "tasks") {
      setTab("tasks");
    } else if (mobileLayout && workbenchMode === "work" && (tab === "assistant" || tab === "tasks")) {
      setTab("agents");
    }
  }

  const handleMobileTab = useCallback((nextTab: TabId) => {
    dismissTransientToasts(); setTab(nextTab); setWorkbenchMode(nextTab === "assistant" ? "assistant" : nextTab === "tasks" ? "tasks" : "work", { sync: false });
  }, []);
  useEffect(() => bindTransientToastNavigationSync(phoneNavigationStore, assistantPhoneStore), []);

  // Single-source-of-truth narrow sync: external workbenchMode transitions (e.g. openTasksPage) advance `tab` without clobbering returnMode.
  const prevNarrowSyncRef = useRef({ tab, workbenchMode });
  useEffect(() => {
    const prev = prevNarrowSyncRef.current;
    prevNarrowSyncRef.current = { tab, workbenchMode };
    if (!mobileLayout) return;
    const action = reconcileMobileTabAndWorkbenchMode({ prevTab: prev.tab, tab, prevWorkbenchMode: prev.workbenchMode, workbenchMode });
    if (action.kind === "set_tab") setTab(action.tab);
    else if (action.kind === "set_workbench_mode") setWorkbenchMode(action.mode, { sync: false });
  }, [mobileLayout, tab, workbenchMode]);

  // Reset all first-run overlay state whenever the user signs out so re-pairing starts clean.
  useEffect(() => {
    const prevScope = prevOverlayScopeRef.current;
    prevOverlayScopeRef.current = overlayScopeKey;
    if (boot === "ready" && prevScope && !overlayScopeKey) {
      resetAllFirstRunOverlays();
      resetAssistantPageOnboardingSeen();
    }
  }, [boot, overlayScopeKey]);

  const inAssistantView = mobileLayout ? tab === "assistant" : workbenchMode === "assistant";
  // Give the relay up to 1200ms after boot to send welcome.tutorialStatus & welcome.lifecycle so
  // cleared-cache returning users never flash the tutorial or out-of-order passkey prompt.
  useEffect(() => {
    if (boot !== "ready" || !server || (tutorialServerSynced && (!inAssistantView || lifecycleServerSynced))) {
      setAutoSyncGraceElapsed(false);
      return;
    }
    const t = window.setTimeout(() => setAutoSyncGraceElapsed(true), 1200);
    return () => window.clearTimeout(t);
  }, [boot, inAssistantView, lifecycleServerSynced, server, tutorialServerSynced]);
  const autoSyncSettled = Boolean((tutorialServerSynced || autoSyncGraceElapsed) && (!inAssistantView || lifecycleServerSynced || autoSyncGraceElapsed));

  const phoneOpen = assistantPhoneStore.use(s=>s.open);
  const partnerIntent = teaHouseStore.use(s=>Boolean(s.confirmInvite || s.pendingOpenRoomId || s.inviteEnablePromptUrl));
  const assistantPageOnboardingSeen = assistantPageOnboardingStore.use(s=>s.seenByScope);
  const showAutoAssistantOnboarding = !partnerIntent && !phoneOpen && shouldAutoOpenDesktopAssistantOnboarding({
    bootReady: boot === "ready",
    hasServer: Boolean(server),
    guideOpen: Boolean(guide),
    lifecycleServerSynced,
    lifecycle,
    lifecycleLegacyFallback,
    configLoaded: assistantCfgLoaded,
    legacyOnboardingCompleted: assistantCfg?.onboardingCompleted,
    server,
    inAssistantView,
    // Keep reactive dependency on `assistantOnboardingDismissSeq` so local dismissal closes synchronously.
    localDismissed: assistantOnboardingDismissSeq < 0 ? true : undefined,
  });
  const firstAssistantEntryEligible = shouldAutoOpenAssistantPageFirstEntry({
    bootReady: boot === "ready", scopeKey: overlayScopeKey, inAssistantView, guideOpen: Boolean(guide),
    phoneOpen, partnerIntent, seenByScope: assistantPageOnboardingSeen, server, lifecycleServerSynced,
    lifecycle, configLoaded: assistantCfgLoaded, legacyOnboardingCompleted: assistantCfg?.onboardingCompleted,
    hasExistingMessages: assistantStore.get().items.length > 0, localDismissed: assistantOnboardingDismissSeq < 0 || undefined,
  });
  const guidedDemo = isMockServer(server) && isGuidedDemoDevice(deviceId);
  const autoAssistantEligible = !guidedDemo && Boolean((showAutoAssistantOnboarding || firstAssistantEntryEligible) && !(firstChat && (!assistantCfgLoaded || assistantCfg?.firstConversation)));
  const autoTutorialEligible = !guidedDemo && Boolean(
    boot === "ready" && server && !guide && !partnerIntent && !firstAssistantEntryEligible &&
    !(phoneOpen && phoneNavigationStore.get().page?.kind === "room") &&
    !(firstChat && showAutoAssistantOnboarding) && tutorialStatus === 0 && (tutorialServerSynced || autoSyncGraceElapsed),
  );
  const pendingPasskeyMatchesScope = Boolean(
    overlayCoord.pendingPasskey && overlayScopeKey &&
    firstRunOverlayScopeKey(overlayCoord.pendingPasskey.server, overlayCoord.pendingPasskey.deviceId) === overlayScopeKey,
  );
  const activeFirstRunOverlay = resolveActiveFirstRunOverlay({
    bootReady: boot === "ready", scopeKey: overlayScopeKey, guideOpen: Boolean(guide),
    manualAssistantOnboardingOpen, tutorialReplayOpen,
    autoAssistantOnboardingEligible: autoAssistantEligible, autoTutorialEligible,
    autoPasskeyEligible: pendingPasskeyMatchesScope, autoSyncSettled,
    sessionDeferred: firstAssistantEntryEligible ? false : isFirstRunSessionDeferred(overlayCoord, overlayScopeKey),
    handledAutoKinds: firstAssistantEntryEligible
      ? { ...getHandledFirstRunAutoOverlays(overlayCoord, overlayScopeKey), assistant_onboarding: undefined }
      : getHandledFirstRunAutoOverlays(overlayCoord, overlayScopeKey),
  });
  const activeAssistantOnboardingMode: "auto" | "manual" | null =
    activeFirstRunOverlay === "assistant_onboarding_manual" ? "manual" : activeFirstRunOverlay === "assistant_onboarding" ? "auto" : null;
  const activeTutorialMode = activeFirstRunOverlay === "tutorial_replay" ? "replay" : activeFirstRunOverlay === "tutorial" ? "auto" : null;
  const passkeyModalOpen = activeFirstRunOverlay === "passkey";

  useEffect(() => {
    if (boot === "loading") {
      setPageContext({ l1: "boot", l2: "loading" });
      return;
    }
    if (boot === "auto") {
      setPageContext({ l1: "boot", l2: "auto_login" });
      return;
    }
    if (!server && isH5Web()) {
      setPageContext({ l1: "onboarding", l2: "h5_auth" });
      return;
    }
    if (!server && mobileLayout) {
      const step = autoError || onboarding !== "new" ? "relay" : "welcome";
      setPageContext({ l1: "onboarding", l2: `mobile:${step}` });
      return;
    }
    if (guide) {
      setPageContext({ l1: "onboarding", l2: `guide:${guide.step}` });
      return;
    }
    if (!server && !mobileLayout && !firstGuideClosed) {
      const step = autoError || onboarding !== "new" ? "relay" : "welcome";
      setPageContext({ l1: "onboarding", l2: `desktop:${step}` });
      return;
    }
    if (mobileLayout) {
      if (tab === "assistant") {
        setPageContext({ l1: "assistant", l2: "assistant:chat" });
      } else if (tab === "agents") {
        setPageContext({ l1: "work", l2: selectedAgent ? "agent:detail" : "agents:list" });
      } else if (tab === "devices") {
        setPageContext({ l1: "devices", l2: "devices:list" });
      } else if (tab === "workbench") {
        setPageContext({ l1: "work", l2: "file" });
      } else {
        setPageContext({ l1: "settings", l2: `settings:${settingsSection}` });
      }
      return;
    }
    return subscribeDesktopShellPageTelemetry();
  }, [autoError, boot, firstGuideClosed, guide, mobileLayout, onboarding, selectedAgent, server, settingsSection, tab]);

  useEffect(() => {
    if (!activeTutorialMode) return;
    const surface = `overlay:tutorial:${activeTutorialMode}`;
    pushL3Surface(surface);
    return () => {
      popL3Surface(surface);
    };
  }, [activeTutorialMode]);

  const maybePromptH5Passkey = useCallback((pairedServer: string, res?: PairResponse | null) => {
    const nextScope = firstRunOverlayScopeKey(pairedServer, res?.device.id ?? settingsStore.get().deviceId);
    resetFirstRunOverlaysForScope(nextScope);
    if (!isH5Web() || !res || res.device.passkeyLinked || isMockServer(pairedServer) || !isPasskeySupported()) {
      return;
    }
    queueFirstRunPasskeyPrompt({ server: pairedServer, deviceId: res.device.id, deviceName: res.device.name });
  }, []);

  useEffect(() => {
    const platform = detectPlatform();
    document.documentElement.setAttribute("data-platform", resolveDocumentPlatformAttr(platform));
    document.documentElement.setAttribute("data-client", isH5Web() ? "h5" : isHarmony() ? "harmony" : "desktop");
    // macOS app: the title bar overlays the window and the traffic lights sit in the sidebar (R36 / N4).
    const offTrafficLights =
      platform === "macos" && isTauri()
        ? startTrafficLightSync({
            root: document.documentElement,
            queryMetrics: native.queryTrafficLightMetrics,
            onMetrics: native.onTrafficLightMetrics,
          })
        : null;
    const offPerf = startDesktopPerfTelemetry();
    const offActions = installGlobalActionTelemetry();
    const offOwnerActivity = installDesktopOwnerActivityReporter();
    const offDrag = installWindowDragBridge();
    const offPwa = initH5Pwa({
      canReloadNow: () => voiceCallStore.get().status === "idle",
    });
    return () => {
      offPwa();
      offDrag();
      offOwnerActivity();
      offActions();
      offPerf();
      offTrafficLights?.();
    };
  }, []);

  // Text size reaches every CSS font size (and dialogs outside the shell) through --ts.
  useEffect(() => {
    document.documentElement.style.setProperty("--ts", String(textScale || 1));
  }, [textScale]);

  // Global UI font family reaches body, headers, sidebar, chat, and modals through --font-body / --font-cute.
  useEffect(() => {
    const clean = uiFontFamily.trim();
    const rootStyle = document.documentElement.style;
    if (!clean) {
      rootStyle.removeProperty("--font-body");
      rootStyle.removeProperty("--font-cute");
      return;
    }
    let cancelled = false;
    const apply = () => {
      if (cancelled) return;
      rootStyle.setProperty("--font-body", buildUiFontFamily(clean));
      rootStyle.setProperty("--font-cute", buildCuteFontFamily(clean));
    };
    apply();
    void ensureUiFontLoaded(clean).then((loaded) => {
      if (loaded && !cancelled) apply();
    });
    return () => {
      cancelled = true;
    };
  }, [uiFontFamily]);

  useEffect(() => {
    if (boot !== "ready" || isH5Web() || isHarmony()) return;
    let stop: (() => void) | null = null;
    const timer = window.setTimeout(() => { stop = startAutoUpdateChecks(); }, 1_500);
    return () => { window.clearTimeout(timer); stop?.(); };
  }, [boot]);

  const vpCompletedSeq = voiceAiDownloadStore.use((s) => s.completedSeq);
  const vpCompletedLabel = voiceAiDownloadStore.use((s) => s.completedLabel);
  const vpFailedSeq = voiceAiDownloadStore.use((s) => s.failedSeq);
  const vpFailedMessage = voiceAiDownloadStore.use((s) => s.failedMessage);
  const lastVpDoneSeqRef = useRef(vpCompletedSeq);
  const lastVpFailSeqRef = useRef(vpFailedSeq);

  useEffect(() => {
    ensureVoiceAiDownloadWatcher();
  }, []);

  useEffect(() => {
    if (vpCompletedSeq > lastVpDoneSeqRef.current) {
      lastVpDoneSeqRef.current = vpCompletedSeq;
      toast(`${vpCompletedLabel ?? "声纹模型"}已下载完成，可随时录入声纹`);
    }
  }, [vpCompletedSeq, vpCompletedLabel, toast]);

  useEffect(() => {
    if (vpFailedSeq > lastVpFailSeqRef.current) {
      lastVpFailSeqRef.current = vpFailedSeq;
      if (vpFailedMessage) toast(vpFailedMessage, true);
    }
  }, [vpFailedSeq, vpFailedMessage, toast]);

  useEffect(() => {
    applyThemeAttribute(theme);
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (settingsStore.get().theme === "system") applyThemeAttribute("system");
    };
    mq?.addEventListener?.("change", onChange);
    return () => mq?.removeEventListener?.("change", onChange);
  }, [theme]);

  useEffect(() => {
    const applySafe = (top: number, bottom: number) => {
      document.documentElement.style.setProperty("--safe-top", `${Math.max(0, Math.round(top))}px`);
      document.documentElement.style.setProperty("--safe-bottom", `${Math.max(0, Math.round(bottom))}px`);
    };
    window.__POCKET_SET_SAFE_AREA__ = applySafe;
    const initial = window.PocketHarmony?.getSafeArea?.();
    if (initial) {
      try {
        const parsed = JSON.parse(initial) as { top?: number; bottom?: number };
        if (typeof parsed.top === "number" || typeof parsed.bottom === "number") applySafe(parsed.top ?? 0, parsed.bottom ?? 0);
      } catch {
        // ignore
      }
    }
    const dispatchOpenUrl = (url: string) => {
      const clean = url.trim();
      if (!clean || handleOfficialOpenUrl(clean)) return;
      if (parseTeaInviteLink(clean)) {
        void handleIncomingTeaInviteUrl(clean).catch((e) => {
          toast((e as Error).message || "邀请链接已失效或过期", true);
        });
        return;
      }
      const hit = parsePairLink(clean);
      if (hit) {
        void completePairing(hit.server, hit.code, undefined, "link").then(
          (res) => {
            toast("已通过链接重新配对");
            maybePromptH5Passkey(hit.server, res);
          },
          (e) => toast((e as Error).message, true),
        );
      }
    };
    const drainNativeOpenUrls = () => {
      if (!isTauri()) return;
      void native.takePendingOpenUrls().then((urls) => {
        for (const u of urls) dispatchOpenUrl(u);
      }).catch(() => {});
    };
    window.__POCKET_OPEN_URL__ = dispatchOpenUrl;
    window.__POCKET_DRAIN_OPEN_URLS__ = drainNativeOpenUrls;
    if (isTauri()) {
      drainNativeOpenUrls();
    } else {
      const pendingUrl = window.__POCKET_PENDING_OPEN_URL__ || window.PocketHarmony?.consumePendingOpenUrl?.() || "";
      if (pendingUrl) {
        window.__POCKET_PENDING_OPEN_URL__ = undefined;
        dispatchOpenUrl(pendingUrl);
      }
    }
    void checkLocationForTeaInvite().catch((e) => {
      toast((e as Error).message || "邀请链接已失效或过期", true);
    });
    const onHashInvite = () => {
      void checkLocationForTeaInvite().catch((e) => {
        toast((e as Error).message || "邀请链接已失效或过期", true);
      });
    };
    window.addEventListener("hashchange", onHashInvite);
    return () => {
      window.removeEventListener("hashchange", onHashInvite);
      if (window.__POCKET_DRAIN_OPEN_URLS__ === drainNativeOpenUrls) {
        window.__POCKET_DRAIN_OPEN_URLS__ = undefined;
      }
    };
  }, [maybePromptH5Passkey, toast]);

  // Startup never waits on the network: a saved session connects in the background, and a
  // logged-in herdr-pocket on this computer is tried once with a deadline.
  useEffect(() => {
    let alive = true;
    const isTrialIsolated = typeof __POCKET_TRIAL_ISOLATED__ !== "undefined" && __POCKET_TRIAL_ISOLATED__;
    let cleanupAutoCookieListeners: (() => void) | null = null;
    ensureChatQueueWatcher();
    void hydrateWorkspaceState();
    if (!isTrialIsolated) void refreshLocalHostIdFast();
    void (async () => {
      await startClientConfig();
      if (!alive) return;

      if (!isTrialIsolated && isTauri() && native.cookieImportSupported()) {
        const offUserActivity = installAutoCookieUserActivityTracker();
        const isAutoCookieEnabled = () => {
          const b = clientConfigStore.get().config.browser;
          return b.cookieImport !== "off" && b.autoImportCookies !== false;
        };
        if (isAutoCookieEnabled() && shellStore.get().tabs.some((t) => tabLeaves(t).some((leaf) => leaf.content.kind === "web"))) {
          void autoCookieSync.syncTarget({
            target: "native",
            isLocalHost: true,
            trigger: "startup",
            reloadPanels: false,
          });
        }
        const syncedLocalCdpSpaces = new Set<string>();
        const syncLocalAiBrowserPortals = () => {
          if (!isAutoCookieEnabled()) return;
          const localId = localHostIdStore.get();
          if (!localId) return;
          for (const candidate of collectLocalAiPortalCookieSyncCandidates(Object.values(portalStore.get().itemsByKey), localId, syncedLocalCdpSpaces)) {
            void autoCookieSync.syncTarget({
              target: "cdp",
              spaceId: candidate.spaceId,
              isLocalHost: true,
              localHostId: localId,
              targetHostId: candidate.hostId,
              trigger: "startup",
              reloadPanels: false,
              ownership: candidate.ownership,
              handoffOriginated: candidate.handoffOriginated,
            });
          }
        };
        syncLocalAiBrowserPortals();
        const offPortalSync = portalStore.subscribe(syncLocalAiBrowserPortals);
        const offLocalHostSync = localHostIdStore.subscribe(syncLocalAiBrowserPortals);
        const onAutoCookieRefresh = () => {
          if (typeof document !== "undefined" && document.hidden) return;
          // Only refresh native WKWebView cookies on window focus when at least one native browser
          // pane (top-level or split-pane leaf) is open — avoids background cookie work while chatting/coding.
          if (!shellStore.get().tabs.some((t) => tabLeaves(t).some((leaf) => leaf.content.kind === "web"))) return;
          void autoCookieSync.syncTarget({
            target: "native",
            isLocalHost: true,
            trigger: "focus",
            reloadPanels: false,
          });
        };
        window.addEventListener("focus", onAutoCookieRefresh);
        document.addEventListener("visibilitychange", onAutoCookieRefresh);
        cleanupAutoCookieListeners = () => {
          offUserActivity();
          offPortalSync();
          offLocalHostSync();
          window.removeEventListener("focus", onAutoCookieRefresh);
          document.removeEventListener("visibilitychange", onAutoCookieRefresh);
        };
      }

      if (isH5Web() && typeof window !== "undefined") {
        const url = new URL(window.location.href);
        const pairParam = url.searchParams.get("pair")?.trim();
        const approveParam = url.searchParams.get("approve")?.trim();
        const inferred = inferRelayUrlFromLocation(window.location);
        if (pairParam || approveParam) {
          window.history.replaceState(null, "", `${url.pathname}${url.hash}`);
        }
        if (approveParam && alive) setPendingApproveId(approveParam);

        if (pairParam && inferred) {
          try {
            const res = await completePairing(inferred, pairParam, undefined, "qr");
            if (!alive) return;
            toast("服务已连接");
            maybePromptH5Passkey(inferred, res);
            setBoot("ready");
            return;
          } catch (err) {
            if (!alive) return;
            setAutoError((err as Error).message);
          }
        }

        const saved = await loadSession();
        if (!alive) return;
        if (saved) {
          const persistedLast = saved.lastServer && !isMockServer(saved.lastServer) ? saved.lastServer : !isMockServer(saved.server) ? saved.server : undefined;
          updateSettings({ server: saved.server, deviceId: saved.deviceId, deviceName: saved.deviceName, ...(persistedLast ? { lastServer: persistedLast } : {}) });
          startRelayLink(saved.server, saved.token);
          setBoot("ready");
          return;
        }

        if (inferred) {
          const recovered = await trySilentReconfirm(inferred);
          if (!alive) return;
          if (recovered) {
            await applyAuthenticatedPairResponse(inferred, recovered);
            if (!alive) return;
            toast("已自动恢复本机设备身份");
            setBoot("ready");
            return;
          }
          const hint = await fetchIdentityHint(inferred);
          if (!alive) return;
          setH5Hint(hint);
          if (!settingsStore.get().lastServer && rememberInferredRelay(firstChat,hint)) {
            updateSettings({ lastServer: inferred });
          }
        }
        setBoot("ready");
        return;
      }

      const isTrialAllowedServer = (url: string) =>
        isMockServer(url) || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(url);
      const s = await loadSession();
      if (!alive) return;
      if (s && (!isTrialIsolated || isTrialAllowedServer(s.server))) {
        const persistedLast = s.lastServer && !isMockServer(s.lastServer) ? s.lastServer : !isMockServer(s.server) ? s.server : undefined;
        updateSettings({ server: s.server, deviceId: s.deviceId, deviceName: s.deviceName, ...(persistedLast ? { lastServer: persistedLast } : {}) });
        startRelayLink(s.server, s.token);
        setBoot("ready");
        return;
      }
      if (isTrialIsolated) {
        updateSettings({ server: DEMO_URL, deviceId: "trial-local", deviceName: "本地隔离试用" });
        startRelayLink(DEMO_URL, "trial-demo-token");
        setBoot("ready");
        return;
      }
      const local = await getHostdStatus();
      if (!alive) return;
      if (!local?.configured || !clientConfigStore.get().config.general.useLocalLogin) {
        startLocalDirectOnly();
        setBoot("ready");
        return;
      }
      startLocalDirectOnly();
      const attemptEpoch = ++autoLoginEpochRef.current;
      setBoot("auto");
      try {
        await pairWithLocalHostWithin(8000);
        if (!alive || autoLoginEpochRef.current !== attemptEpoch) return;
        toast(`已用这台电脑的 atma 登录连上 ${(local.server ?? "").replace(/^https?:\/\//, "")}`);
        logger.info("startup", "connected through the local herdr-pocket login");
        if (!firstChat && settingsStore.get().onboarding !== "done") setGuide({ step: "phone", error: null });
      } catch (err) {
        if (!alive || autoLoginEpochRef.current !== attemptEpoch) return;
        const msg = (err as Error).message;
        logger.warn("startup", `automatic local login failed: ${msg}`);
        startLocalDirectOnly(); setAutoError(msg);
      } finally {
        if (alive && autoLoginEpochRef.current === attemptEpoch) setBoot("ready");
      }
    })();
    return () => {
      alive = false;
      cleanupAutoCookieListeners?.();
      stopRelayLink();
    };
  }, [toast]);

  useEffect(() => {
    if (boot !== "ready" || !server || !pendingApproveId) return;
    const token = getActiveToken();
    if (!token) return;
    let cancelled = false;
    void getJoinRequest(server, token, pendingApproveId)
      .then((req) => {
        if (!cancelled) setApproveReq({ id: req.id, name: req.name, platform: req.platform });
      })
      .catch((err) => {
        if (!cancelled) {
          toast((err as Error).message || "加入请求已失效或过期", true);
          setPendingApproveId(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [boot, server, pendingApproveId, toast]);

  useEffect(() => {
    if (!callMessage) return;
    if (!/^(挂断了|通话结束了)$/.test(callMessage)) {
      toast(callMessage, true);
    }
    dismissVoiceMessage();
  }, [callMessage, toast]);

  useEffect(() => {
    return native.onVoiceCallCommand((cmd) => {
      if (cmd.action === "start") {
        const st = voiceCallStore.get();
        if (st.status === "idle") {
          void startVoiceCall({ showHud: Boolean(cmd.showHud ?? true), seq: cmd.seq });
        } else if (cmd.showHud !== false && !st.hudShown) {
          attachHudToVoiceCall(cmd.seq);
        }
      } else if (cmd.action === "hangup") {
        hangupVoiceCall();
      } else if (cmd.action === "toggle-mute") {
        setVoiceMuted(!voiceCallStore.get().muted);
      }
    });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The desktop shell has its own shortcuts (shell/shortcuts.ts).
      if (!mobileRef.current) return;
      const imeBusy = e.isComposing || e.keyCode === 229 || e.key === "Process" || e.key === "Dead";
      if (!imeBusy && shouldDesktopShellYieldKeyToMonaco(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      const lowerKey = e.key.toLowerCase();
      if (!imeBusy && mod && !e.altKey && lowerKey === "g" && isAnyPaneFindOpen()) {
        const dialogUp = Boolean(document.querySelector('[role="dialog"][data-state="open"]'));
        if (!dialogUp) {
          e.preventDefault();
          dispatchPaneFind({ action: e.shiftKey ? "prev" : "next" });
          return;
        }
      }
      if (!imeBusy && mod && !e.altKey && lowerKey === "f") {
        const inTerminalCtrlOnly = e.ctrlKey && !e.metaKey && terminalOwnsCtrlK(e.target);
        if ((!e.shiftKey && !inTerminalCtrlOnly) || (e.shiftKey && inTerminalCtrlOnly)) {
          const dialogUp = Boolean(document.querySelector('[role="dialog"][data-state="open"]'));
          if (!dialogUp) {
            e.preventDefault();
            const seedQuery = extractSingleLineSelection();
            const agentKey = tabRef.current === "agents" ? selectedAgentRef.current : null;
            dispatchPaneFind({
              action: "open",
              ...(agentKey ? { targetAgentKey: agentKey } : {}),
              ...(seedQuery ? { seedQuery } : {}),
            });
            return;
          }
        }
      }
      // Ctrl+K typed into a terminal box goes to the terminal (^K) only; ⌘K still opens the palette.
      if (e.ctrlKey && !e.metaKey && terminalOwnsCtrlK(e.target)) return;
      if (mod && lowerKey === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
      } else if (mod && e.key === ",") {
        e.preventDefault();
        setTab("settings");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const onOpenMobileFile = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ agentKey?: string; path?: string; title?: string; absPath?: string; line?: number; endLine?: number }>
      ).detail;
      if (!detail?.agentKey || !detail.path) return;
      const agentKey = detail.agentKey;
      const path = detail.path;
      const title = detail.title || path;
      void import("./views/WorkbenchView").then((m) => {
        m.openWorkbenchFileFromAgent(agentKey, path, title, {
          absPath: detail.absPath,
          line: detail.line,
          endLine: detail.endLine,
        });
        setWorkbenchAgent(agentKey);
        setTab("workbench");
      });
    };
    const onBackToAgent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ agentKey?: string }>).detail;
      if (detail?.agentKey) setSelectedAgent(detail.agentKey);
      setTab("agents");
    };
    const onTourCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ action?: string; tab?: TabId }>).detail;
      if (detail?.action === "closeModals") {
        setPairOpen(false);
        setRelayOpen(false);
        setCmdOpen(false);
      } else if (detail?.action === "openPairPhone") {
        setRelayOpen(false);
        setCmdOpen(false);
        setPairOpen(true);
      } else if (detail?.action === "setMobileTab" && detail.tab) {
        setSelectedAgent(null);
        setTab(detail.tab);
      }
    };
    window.addEventListener("pocket:open-mobile-file", onOpenMobileFile);
    window.addEventListener("pocket:workbench-back-to-agent", onBackToAgent);
    window.addEventListener("pocket:tour-command", onTourCommand);
    return () => {
      window.removeEventListener("pocket:open-mobile-file", onOpenMobileFile);
      window.removeEventListener("pocket:workbench-back-to-agent", onBackToAgent);
      window.removeEventListener("pocket:tour-command", onTourCommand);
    };
  }, []);

  const openAgent = useCallback((key: string) => {
    setSelectedAgent(key);
    setTab("agents");
  }, []);

  const handleToggleSidebar = useCallback(() => {
    updateSettings({ sidebarCollapsed: !settingsStore.get().sidebarCollapsed });
  }, []);
  const handlePairPhone = useCallback(() => setPairOpen(true), []);
  const handleConnectRelay = useCallback(() => setRelayOpen(true), []);
  const handleReopenGuide = useCallback(() => {
    if(firstChat && !settingsStore.get().server && !settingsStore.get().lastServer && !settingsStore.get().tutorialStatus){setFirstGuideClosed(false);updateSettings({onboarding:"new"});}
    else setGuide({ step: "welcome", error: null });
  }, []);
  const handleCloseCmd = useCallback(() => setCmdOpen(false), []);

  const showPairingSteps = () => setGuide({ step: "local", error: null });
  const openDemoQuestion = () => {
    setFirstGuideClosed(false);
    const key = demoQuestion(isMockServer(settingsStore.get().server), allAgents(liveStore.get().agents));
    if (!key) return;
    if (mobileLayout) openAgent(key);
    else openAgentTab(key, "chat", { trigger: "attention" });
  };

  if (boot === "loading") {
    return (
      <div className="boot-screen">
        <TitlebarStrip />
        <XiaoyangOrb mood="hello" size={104} />
      </div>
    );
  }

  if (boot === "auto") {
    return (
      <div className="boot-screen">
        <TitlebarStrip />
        <XiaoyangOrb mood="working" size={104} />
        <div className="boot-line">正在用这台电脑的 atma 登录连接…</div>
        <PocketButton variant="ghost" size="sm" onClick={() => { autoLoginEpochRef.current += 1; cancelPendingLocalHostPairing(); setBoot("ready"); }}>
          不等了，手动连接
        </PocketButton>
      </div>
    );
  }
  const paired = (res?: PairResponse) => {
    autoLoginEpochRef.current += 1;
    setAutoError(null);
    const srv = settingsStore.get().server;
    if (srv) maybePromptH5Passkey(srv, res);
    if (firstChat && res) handleMobileTab("assistant");
  };
  if (admitFirst && !guide && !pendingApproveId && !firstGuideClosed && !manualAssistantOnboardingOpen &&
    (!server ? !autoError && !h5Hint?.anchored && !h5Hint?.passkeyLinked : showAutoAssistantOnboarding)) {
    return <Suspense fallback={<div className="boot-screen"><TitlebarStrip/><XiaoyangOrb mood="hello" size={88}/></div>}><TitlebarStrip/>
      <FirstEntry paired={!!server} onPaired={paired} onLeave={()=>setFirstGuideClosed(true)}/>
    </Suspense>;
  }
  if (!server && isH5Web()) {
    const recognized = recognizeWebDevice();
    const inferredOrigin = typeof window !== "undefined" ? inferRelayUrlFromLocation(window.location) : "";
    const targetMeta = inferredOrigin && !isMockServer(inferredOrigin) ? classifyAccountServerTarget(inferredOrigin) : null;
    return (
      <div className="h5-auth-screen" style={{ fontSize: `${Math.round(14 * textScale)}px` }}>
        <div className="h5-auth-card">
          <div className="h5-auth-hero">
            <XiaoyangOrb mood="hello" size={52} />
            <h1 className="cute-font h5-auth-title">Atmamis</h1>
            <div className="row wrap h5-auth-meta-row">
              <PocketBadge tone="pink">{recognized.name}</PocketBadge>
              {targetMeta?.shortLabel ? (
                <span className="h5-target-pill mono" data-testid="h5-entry-target-pill" dir="ltr">
                  {targetMeta.shortLabel}
                </span>
              ) : (
                <span className="h5-auth-subtitle">扫码或填配对码连接</span>
              )}
            </div>
          </div>
          <ConnectRelayPanel
            autoFocus
            hideDeviceBanner
            initialError={autoError}
            initialHint={h5Hint}
            onConnected={paired}
          />
          {firstChat && firstGuideClosed && <PocketButton variant="ghost" onClick={handleReopenGuide} data-testid="first-reopen">返回对话</PocketButton>}
          <H5InstallAppCard compact />
        </div>
      </div>
    );
  }

  const firstGuide = !server && !guide && (mobileLayout || !firstGuideClosed) ? (
    <OnboardingView
      key={autoError ?? "guide"}
      onDemo={openDemoQuestion}
      onPaired={showPairingSteps}
      overlay={!mobileLayout}
      frame={!mobileLayout}
      initialStep={autoError || onboarding !== "new" ? "relay" : "welcome"}
      initialError={autoError}
      onClose={() => {
        setAutoError(null);
        if (!mobileLayout) setFirstGuideClosed(!settingsStore.get().server);
        else if (firstChat && firstGuideClosed) handleReopenGuide();
      }}
    />
  ) : null;
  if (mobileLayout && firstGuide) return <><TitlebarStrip />{firstGuide}</>;

  const banner =
    link === "connecting" ? (
      <div className="conn-banner">正在连接服务器…</div>
    ) : link === "offline" ? (
      <button className="conn-banner warn" onClick={() => pingRelay()}>
        和服务器断开了，正在自动重连 · 点这里立即重连
      </button>
    ) : link === "unauthorized" ? (
      <button className="conn-banner warn" onClick={() => void signOut()}>
        这台设备的授权已失效（可能被别的设备移除了）· 点这里重新连接
      </button>
    ) : null;

  const overlays = (
    <>
      <TeaHouseFriendConfirmModal onAccepted={mobileLayout ? undefined : id => { openTeaRoomFromAlert(id, true); setWorkbenchMode("assistant"); }} />
      {teaIncomingAlert && !teaSurfaceActive && (mobileLayout || !inAssistantView) ? (
        <div className="tea-incoming-toast" data-testid="tea-incoming-alert-toast" role="status">
          <button
            type="button"
            className="tea-incoming-toast-main"
            data-testid="tea-incoming-alert-open-btn"
            onClick={() => {
              openTeaRoomFromAlert(teaIncomingAlert.roomId, !mobileRef.current);
              if (mobileRef.current) {
                setTab("assistant");
              } else {
                setWorkbenchMode("assistant");
              }
            }}
          >
            <img
              className="tea-incoming-toast-av"
              src={resolveTeaAvatarSrc(teaIncomingAlert.senderAvatarId)}
              alt={teaIncomingAlert.senderName}
            />
            <div className="tea-incoming-toast-body">
              <div className="tea-incoming-toast-top">
                <span className="tea-incoming-toast-tag">伙伴消息</span>
                <span className="tea-incoming-toast-name truncate">{teaIncomingAlert.senderName}</span>
              </div>
              <div className="tea-incoming-toast-msg truncate">{teaIncomingAlert.preview}</div>
            </div>
          </button>
          <button
            type="button"
            className="tea-incoming-toast-close"
            data-testid="tea-incoming-alert-close-btn"
            aria-label="关闭伙伴新消息提醒"
            onClick={dismissTeaIncomingAlert}
          >
            <X size={13} />
          </button>
        </div>
      ) : null}
      {pairOpen ? <Suspense fallback={null}><PairPhoneModal open={pairOpen} onOpenChange={setPairOpen} onNeedRelay={() => { setPairOpen(false); setRelayOpen(true); }} /></Suspense> : null}
      <PocketModal open={relayOpen} onOpenChange={setRelayOpen} title="连接中转服务器" subtitle={RELAY_EXPLAINER} width={560}>
        {relayOpen ? (
          <ConnectRelayPanel
            autoFocus
            onConnected={(res) => {
              setRelayOpen(false);
              const srv = settingsStore.get().server;
              if (srv) maybePromptH5Passkey(srv, res);
            }}
          />
        ) : null}
      </PocketModal>
      {mobileLayout && cmdOpen ? (
        <MobileCommandPaletteModal
          onClose={handleCloseCmd}
          onSelectTab={setTab}
          onOpenAgent={openAgent}
          onPairPhone={handlePairPhone}
          onConnectRelay={handleConnectRelay}
        />
      ) : null}
      {guide ? (
        <OnboardingView
          onDemo={openDemoQuestion}
          overlay
          frame={!mobileLayout}
          initialStep={guide.step}
          initialError={guide.error}
          onClose={() => setGuide(null)}
        />
      ) : null}
      <VoiceHud />
      {!isH5Web() && !isHarmony() ? <UpdatePrompt /> : null}
      <PocketModal
        open={Boolean(approveReq)}
        onOpenChange={(open) => {
          if (!open && !approveBusy) {
            setApproveReq(null);
            setPendingApproveId(null);
          }
        }}
        title="允许新设备加入？"
        width={420}
      >
        {approveReq ? (
          <div className="stack" style={{ gap: 14 }}>
            <div className="muted">
              设备 <strong style={{ color: "var(--ink)" }}>{approveReq.name}</strong>
              {approveReq.platform ? `（${approveReq.platform}）` : ""} 请求接入当前中转服务器。
            </div>
            <div className="row wrap" style={{ justifyContent: "flex-end", gap: 8 }}>
              <PocketButton
                variant="ghost"
                disabled={approveBusy}
                onClick={async () => {
                  const tok = getActiveToken();
                  if (!server || !tok) return;
                  setApproveBusy(true);
                  try {
                    await answerJoinRequest(server, tok, approveReq.id, false);
                    toast("已拒绝该加入请求");
                  } catch (e) {
                    toast((e as Error).message, true);
                  } finally {
                    setApproveBusy(false);
                    setApproveReq(null);
                    setPendingApproveId(null);
                  }
                }}
              >
                拒绝
              </PocketButton>
              <PocketButton
                variant="primary"
                disabled={approveBusy}
                onClick={async () => {
                  const tok = getActiveToken();
                  if (!server || !tok) return;
                  setApproveBusy(true);
                  try {
                    await answerJoinRequest(server, tok, approveReq.id, true);
                    toast(`已允许 ${approveReq.name} 加入`);
                  } catch (e) {
                    toast((e as Error).message, true);
                  } finally {
                    setApproveBusy(false);
                    setApproveReq(null);
                    setPendingApproveId(null);
                  }
                }}
              >
                允许加入
              </PocketButton>
            </div>
          </div>
        ) : null}
      </PocketModal>
      {passkeyModalOpen ? <Suspense fallback={null}><H5PasskeyPromptModal open={passkeyModalOpen} prompt={overlayCoord.pendingPasskey} onCompleted={() => { markFirstRunAutoOverlayHandled(overlayScopeKey, "passkey", "completed"); clearFirstRunPasskeyPrompt(); }} onDeferred={() => { markFirstRunAutoOverlayHandled(overlayScopeKey, "passkey", "deferred"); clearFirstRunPasskeyPrompt(); }} /></Suspense> : null}
      {activeAssistantOnboardingMode ? <Suspense fallback={null}><AssistantOnboardingModal open mode={activeAssistantOnboardingMode} onClose={() => { if (overlayScopeKey) { markAssistantPageOnboardingSeen(overlayScopeKey, "dismissed"); if (activeAssistantOnboardingMode === "auto") markFirstRunAutoOverlayHandled(overlayScopeKey, "assistant_onboarding", "dismissed"); } closeAssistantOnboardingModal(); }} onEnterAssistant={() => { if (mobileRef.current) setTab("assistant"); else setWorkbenchMode("assistant"); }} /></Suspense> : null}
      <ProjectBotDrawer />
      <BotActivityPanel />
      {activeTutorialMode ? (
        <TutorialSandboxStage
          mode={activeTutorialMode}
          mobileLayout={mobileLayout}
          mobileTab={tab}
          isDemo={Boolean(server && isMockServer(server))}
          sidebarCollapsed={rail}
          canToggleSidebar={tier !== "rail"}
          onSetSidebarCollapsed={(next) => updateSettings({ sidebarCollapsed: next })}
          onComplete={() => {
            if (activeTutorialMode === "replay") {
              closeInteractiveTutorialReplay();
              return;
            }
            markFirstRunAutoOverlayHandled(overlayScopeKey, "tutorial", "completed");
            if (!isMockServer(server)) void setTutorialStatus(2);
            toast("新手引导已完成，开始使用工作台吧");
          }}
          onSkip={() => {
            if (activeTutorialMode === "replay") {
              closeInteractiveTutorialReplay();
              return;
            }
            markFirstRunAutoOverlayHandled(overlayScopeKey, "tutorial", "dismissed");
            if (!isMockServer(server)) void setTutorialStatus(1);
          }}
        />
      ) : null}
    </>
  );

  const fontSize = `${Math.round(14 * textScale)}px`;

  // Keep `overlays` mounted at a stable sibling position outside the `mobileLayout` conditional
  // so resizing across the 860px breakpoint NEVER unmounts open modals (such as AssistantOnboardingModal).
  // Mobile tab rendering (`tab === "assistant" ? <AssistantView ... /> : null`) is delegated to MobileAppShell.
  return (
    <>
      {mobileLayout ? (
        <Suspense fallback={null}>
          <MobileAppShell
            tab={tab}
            onTab={handleMobileTab}
            selectedAgentKey={selectedAgent}
            onSelectAgent={setSelectedAgent}
            workbenchAgent={workbenchAgent}
            onOpenWorkbench={(key) => {
              setWorkbenchAgent(key);
              setTab("workbench");
            }}
            onPairPhone={handlePairPhone}
            onConnectRelay={handleConnectRelay}
            banner={banner}
            overlays={null}
            fontSize={fontSize}
          />
        </Suspense>
      ) : (
        <div className="v3-root" style={{ fontSize }}>
          {firstGuide ?? (
            <DesktopShell
              collapsed={rail}
              canToggleSidebar={tier !== "rail"}
              onToggleSidebar={handleToggleSidebar}
              onPairPhone={handlePairPhone}
              onConnectRelay={handleConnectRelay}
              onReopenGuide={handleReopenGuide}
            />
          )}
        </div>
      )}
      <div className="v3-overlay-host" style={{ display: "contents", fontSize }}>
        {overlays}
      </div>
    </>
  );
}

/**
 * Views without the v3 sidebar (boot, the phone layout below 860 px, the phone guide) have no
 * brand row or tabs bar to drag. Under the macOS overlay title bar this strip moves the window;
 * --safe-top keeps their content below it and the traffic lights. Hidden everywhere else.
 */
function TitlebarStrip() {
  const inert = overlayStore.use((s) => s.open > 0);
  return (
    <div
      className={`titlebar-strip${inert ? " is-inert" : ""}`}
      data-tauri-drag-region={inert ? undefined : true}
      aria-hidden="true"
    />
  );
}

const officialReturn = forwardOfficialBrowserReturn();
export function App() {
  if (officialReturn) return <p role="status">请返回原来的窗口查看登录结果。</p>;
  return (
    <ToastProvider>
      <PocketErrorBoundary title="界面渲染出错">
        <SourceLinkViewer><PocketAppShell /></SourceLinkViewer>
      </PocketErrorBoundary>
    </ToastProvider>
  );
}
