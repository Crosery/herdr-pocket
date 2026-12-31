/**
 * Pure Assistant Stage — 100% unobstructed center conversation canvas:
 * - Right-side floating companion card and right-side 500px memo drawer are completely removed.
 * - Top-left: sole "对话" trigger pill expanding the spring-suction multi-session popover with hot/cold ranking.
 * - Top-right: restrained micro-controls (Voice Call / Assistant Browser / Devices / Tasks / Quick More).
 * - Left: Companion Phone OS (5-tab smartphone absorbing Messages / Partners+Team / Feed / Memory / Settings).
 * - First-entry 3-step progressive guide (non-blocking, skippable, replayable).
 * - Low-frequency full-page tools (Memory Graph / Advanced Config) open on demand in centered `PocketModal`.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowUpRight, CalendarClock, Globe, Phone, X } from "lucide-react";
import type { PortalItem } from "@herdr-pocket/protocol";
import { syncLegacyUpstreamFeedsToAssistantSources } from "../lib/assistantSourcesStore";
import { assistantActionError, assistantStore, useTeaHouseEnabled } from "../lib/assistant";
import { stopTeaHouse, teaHouseStore } from "../lib/teaHouse";
import { AssistantQuickRail } from "./AssistantQuickRail";
import { computeQuickRailClearancePx, QUICK_RAIL_MIN_STAGE_WIDTH_PX } from "../lib/assistantQuickRail";
import "../styles/assistant-topbar-and-onboarding.css";
import {
  computeStageAnchorFit,
  fitPinnedPhone,
  measureStageAnchorBounds,
  resolveStageRailReservedPx,
  sameStageAnchorMeasurement,
  type StageAnchorMeasurement,
} from "../lib/assistantStageState";
import {
  ASSISTANT_PHONE_GAP,
  ASSISTANT_PHONE_LEFT_OFFSET,
  assistantPhoneStore,
  computeAssistantPhoneLayout,
  setAssistantPhoneOpen,
} from "../lib/assistantPhoneState";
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
  AssistantInlineConfigSpace,
  AssistantInlineMemoriesSpace,
  useMotionPresence,
} from "./AssistantInlineWorkspace";
import { settingsStore } from "../lib/store";
import { useAssistantFleet } from "./useAssistantFleet";
import type { AssistantTab } from "../views/settings/AssistantSettings";
import { dismissVoiceMessage, hangupVoiceCall, startVoiceCall, voiceCallStore } from "../lib/voiceCall";
import {
  isOutboundUiStateSyncSuppressed,
  recordLocalFocusPosition,
  syncedUiStateStore,
} from "../lib/uiStateSync";
import {
  closeAssistantInlineBrowser,
  closeBrowserSpaceTabs,
  jumpFromAssistantToAgent,
  openAiBrowserTab,
  openAssistantInlineBrowser,
  openBrowserHub,
  openNativeBrowserSpaceTab,
  openPortalTab,
  openTasksPage,
  setWorkbenchMode,
  shellStore,
  updateAssistantInlineBrowser,
  type AssistantInlineBrowserTarget,
} from "../shell/shellStore";
import { taskBoardStore } from "../lib/taskBoardStore";
import { replayAssistantStageGuide } from "../lib/assistantStageGuide";
import { AssistantThreadSuctionPopover } from "./AssistantThreadSuctionPopover";
import { TopbarBrowserButton, TopbarDevicesButton, TopbarQuickMoreMenu } from "./TopbarEnvironmentPopovers";
import { AssistantFirstRunGuide } from "./AssistantFirstRunGuide";
import { useAssistantBannerSlot } from "./useAssistantBannerSlot";
import { AssistantView as FullStageChat } from "../views/AssistantView";
import { WebPane } from "../views/WorkbenchView";
import {
  PocketButton,
  PocketHintButton,
  PocketIconButton,
  PocketModal,
  useToast,
} from "./PocketUI";

type CenteredModalKind = "memories" | "config" | null;

export const AssistantHeader = memo(function AssistantHeader({
  openTasks,
  onCall,
  threadsOpen,
  onThreadsOpenChange,
  assistantPortals = [],
  onOpenPortalInline,
  tuckedBrowserLabel,
  tuckedBrowserUrgent,
  onRestoreTuckedBrowser,
  onReplayGuide,
}: {
  working?: number;
  blocked?: number;
  drawer?: unknown;
  showCard?: boolean;
  toggleCard?: () => void;
  selectSpace?: (space: unknown) => void;
  openSources?: () => void;
  openTasks: () => void;
  onCall: () => void;
  onClear?: () => void;
  threadsOpen?: boolean;
  onThreadsOpenChange?: (next: boolean) => void;
  assistantPortals?: readonly PortalItem[];
  onOpenPortalInline?: (item: PortalItem) => void;
  tuckedBrowserLabel?: string | null;
  tuckedBrowserUrgent?: boolean;
  onRestoreTuckedBrowser?: () => void;
  onReplayGuide?: () => void;
}) {
  const inCall = voiceCallStore.use((s) => s.status !== "idle");
  const openTasksCount = taskBoardStore.use((s) => s.tasks.filter((t) => t.status !== "done").length);

  return (
    <header className="v3-asst-topbar is-quiet v3-asst-topbar-minimal" data-tauri-drag-region="deep">
      <div className="v3-asst-topbar-left">
        <AssistantThreadSuctionPopover
          open={threadsOpen}
          onOpenChange={onThreadsOpenChange}
        />
      </div>
      <div className="v3-asst-topbar-right v3-asst-env-bar" role="group" aria-label="快捷控制">
        <PocketIconButton
          size="sm"
          className="v3-asst-call tbe-env-icon"
          tooltip={inCall ? "挂断通话" : "发起语音通话"}
          data-testid="assistant-call-btn"
          active={inCall}
          aria-pressed={inCall}
          onClick={onCall}
        >
          <Phone size={15} strokeWidth={1.85} />
        </PocketIconButton>

        <TopbarBrowserButton
          portals={assistantPortals}
          tuckedLabel={tuckedBrowserLabel}
          tuckedUrgent={tuckedBrowserUrgent}
          onRestoreTucked={onRestoreTuckedBrowser}
          onOpenPortalInline={onOpenPortalInline ?? (() => openBrowserHub())}
          onOpenBrowserHub={openBrowserHub}
        />

        <TopbarDevicesButton />

        <PocketIconButton
          size="sm"
          className={`tbe-env-icon${openTasksCount > 0 ? " has-dot" : ""}`}
          tooltip="打开任务日历"
          data-testid="assistant-open-tasks-btn"
          onClick={openTasks}
        >
          <CalendarClock size={15} strokeWidth={1.85} />
        </PocketIconButton>

        <TopbarQuickMoreMenu onReplayGuide={onReplayGuide ?? replayAssistantStageGuide} />
      </div>
    </header>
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

// Keep the center conversation mounted so opening popovers or phone tabs never loses drafts or streams.
const AssistantView = memo(FullStageChat);

export const PureAssistantStage = memo(function PureAssistantStage() {
  const toast = useToast();
  const fleet = useAssistantFleet();
  const teaHouseEnabled = useTeaHouseEnabled();
  const phoneOpen = assistantPhoneStore.use((s) => s.open);
  const phonePresence = assistantPhoneStore.use((s) => s.presenceMode);
  const phoneRoute = phoneNavigationStore.use((s) => s.route);
  const inlineBrowser = shellStore.use((s) => s.assistantInlineBrowser);

  const [threadsOpen, setThreadsOpen] = useState(false);
  const [modalView, setModalView] = useState<CenteredModalKind>(null);
  const [configSubTab, setConfigSubTab] = useState<AssistantTab>("reply");
  const [browserExclusive, setBrowserExclusive] = useState(false);
  const [bodyWidth, setBodyWidth] = useState(Infinity);
  const body = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    delete document.documentElement.dataset.asstDrawer;
  }, []);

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
      const rank = (x: PortalItem) =>
        (x.computerUse?.ownership ?? x.aiBrowserOwnership) === "agentHandoff" ? 2 : 1;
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
      setAgentFloatingTucked(ASSISTANT_CU_AGENT_KEY, false);
      const itemSpaceKey = makeFloatingDockSpaceKey(
        item.hostId,
        item.aiBrowserSpaceId ?? item.computerUse?.sessionId ?? item.id,
      );
      if (itemSpaceKey) setSpaceFloatingTucked(itemSpaceKey, false);
      if (opts?.takeover) captureInlineManualSelection(makeFloatingPipItemKey(item));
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
    expandAll();
    setAgentFloatingTucked(ASSISTANT_CU_AGENT_KEY, false);
    setAgentFloatingTucked(FLOATING_DOCK_WORKSPACE_KEY, false);
  }, []);

  const inlineBrowserCtx = useMemo(
    () => ({
      openInline: openInlineBrowser,
      suspended: Boolean(inlineBrowser),
      drawerOpen: false,
    }),
    [inlineBrowser, openInlineBrowser],
  );

  const lastBrowserRef = useRef<AssistantInlineBrowserTarget | null>(null);
  if (inlineBrowser) lastBrowserRef.current = inlineBrowser;
  const browserPresence = useMotionPresence(Boolean(inlineBrowser), 280);
  const renderedBrowser = inlineBrowser ?? (browserPresence.mounted ? lastBrowserRef.current : null);
  const exclusive = Boolean(renderedBrowser && browserExclusive);

  useEffect(() => {
    if (!teaHouseEnabled) {
      if (assistantPhoneStore.get().open && phoneNavigationStore.get().route === "partners") {
        setAssistantPhoneOpen(false);
      }
      stopTeaHouse();
    }
  }, [teaHouseEnabled]);

  useEffect(
    () =>
      subscribeConnectorReady((ev) => {
        const label = ev.label || ev.connectorKind;
        toast(`已连接「${label}」，正在继续任务`);
      }),
    [toast],
  );

  const teaPendingRoomId = teaHouseStore.use((s) => s.pendingOpenRoomId);
  useEffect(() => {
    if (!teaHouseEnabled || !teaPendingRoomId) return;
    if (!assistantPhoneStore.get().open) {
      launchPhoneSection("partners", "main");
    }
  }, [teaHouseEnabled, teaPendingRoomId]);

  const inPartners = phoneOpen && phoneRoute === "partners" && teaHouseEnabled;
  const wasInPartners = useRef(inPartners);
  useEffect(() => {
    if (wasInPartners.current === inPartners) return;
    wasInPartners.current = inPartners;
    if (isOutboundUiStateSyncSuppressed()) return;
    recordLocalFocusPosition({
      workbenchMode: "assistant",
      assistantSection: inPartners ? "teahouse" : "chat",
    });
  }, [inPartners]);

  const remoteHydrationSeq = syncedUiStateStore.use((s) => s.remoteHydrationSeq);
  useEffect(() => {
    const { state, localLastInteractionAt } = syncedUiStateStore.get();
    const section = state.lastFocus?.assistantSection;
    if (!section) return;
    if (localLastInteractionAt > 0 && (state.lastFocus?.updatedAt ?? 0) <= localLastInteractionAt) return;
    if (section === "teahouse" && teaHouseEnabled) {
      openPhone("partners");
    } else if (section === "memory") {
      openPhone("memo");
    }
  }, [remoteHydrationSeq, teaHouseEnabled]);

  const openSources = useCallback(() => openPhone("sources"), []);
  const openAdvancedMemories = useCallback(() => setModalView("memories"), []);
  const openAdvancedConfig = useCallback((tab: AssistantTab = "reply") => {
    setConfigSubTab(tab);
    setModalView("config");
  }, []);
  const openTasks = useCallback(() => {
    openTasksPage({ returnMode: "assistant" });
    shellStore.set((s) => ({ ...s, returnToAssistantFromAgent: "tasks" }));
  }, []);

  const onCall = useCallback(async () => {
    if (voiceCallStore.get().status !== "idle") {
      hangupVoiceCall();
      return;
    }
    if (!assistantStore.get().voice) {
      toast("先选好声音，再开始通话");
      openAdvancedConfig("voice");
      return;
    }
    try {
      const error = await startVoiceCall();
      if (error) {
        toast(assistantActionError(new Error(error), "暂时无法开始通话"), true);
        dismissVoiceMessage();
      }
    } catch (e) {
      toast(assistantActionError(e, "暂时无法开始通话"), true);
    }
  }, [openAdvancedConfig, toast]);

  const clearResidualStageSelection = useCallback((target?: EventTarget | null) => {
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return;
    if (target instanceof Element) {
      if (
        target.closest(
          '.bubble, .md-block, .pk-card, .asst-thinking-body, .asst-exec-chain, pre, code, input, textarea, [contenteditable="true"]',
        )
      ) {
        return;
      }
    }
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) sel.removeAllRanges();
  }, []);

  useLayoutEffect(() => {
    clearResidualStageSelection();
  }, [clearResidualStageSelection]);

  useEffect(() => {
    syncLegacyUpstreamFeedsToAssistantSources();
  }, []);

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
      const nextBrowserExcl = w < 984;
      setBrowserExclusive((prev) => (prev === nextBrowserExcl ? prev : nextBrowserExcl));
      syncAnchor();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  const railMode = exclusive ? "none" : inlineBrowser ? "browser" : "none";
  const phoneLayout = useMemo(() => {
    const layout = computeAssistantPhoneLayout(
      bodyWidth,
      resolveStageRailReservedPx(bodyWidth, railMode),
      phoneOpen,
    );
    return phonePresence === "pinned" ? fitPinnedPhone(layout, exclusive, Boolean(inlineBrowser)) : layout;
  }, [bodyWidth, railMode, phoneOpen, phonePresence, exclusive, inlineBrowser]);

  const leftPhoneFootprintPx =
    phoneLayout.mode === "docked"
      ? ASSISTANT_PHONE_LEFT_OFFSET + phoneLayout.phoneWidth + ASSISTANT_PHONE_GAP
      : 0;
  const quickRailHidden =
    exclusive ||
    phoneLayout.mode === "docked" ||
    (Number.isFinite(bodyWidth) && bodyWidth < QUICK_RAIL_MIN_STAGE_WIDTH_PX);
  const quickRailClearancePx = computeQuickRailClearancePx({
    stageWidth: bodyWidth,
    railVisible: !quickRailHidden,
    phoneDocked: phoneLayout.mode === "docked",
    rightReservedPx: resolveStageRailReservedPx(bodyWidth, railMode),
  });
  const effectiveLeftFootprintPx = Math.max(leftPhoneFootprintPx, quickRailClearancePx);
  useAssistantBannerSlot(body, exclusive, railMode, effectiveLeftFootprintPx);
  const anchorFit = computeStageAnchorFit(bodyWidth, railMode, anchorMetrics, effectiveLeftFootprintPx);
  const bodyStyle =
    phoneLayout.padLeft > 0 || leftPhoneFootprintPx > 0 || quickRailClearancePx > 0
      ? ({
          ...(phoneLayout.padLeft > 0 ? { "--asst-pad-left": `${phoneLayout.padLeft}px` } : {}),
          ...(effectiveLeftFootprintPx > 0 ? { "--asst-anchor-left": `${effectiveLeftFootprintPx}px` } : {}),
          ...(quickRailClearancePx > 0 ? { "--asst-quick-rail-clearance": `${quickRailClearancePx}px` } : {}),
        } as CSSProperties)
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
    <div
      className="v3-assistant-stage is-centered-dot"
      data-testid="pure-assistant-stage"
      onMouseDownCapture={(e) => clearResidualStageSelection(e.target)}
    >
      <AssistantHeader
        working={fleet.working.length}
        blocked={fleet.blocked.length}
        openTasks={openTasks}
        onCall={onCall}
        threadsOpen={threadsOpen}
        onThreadsOpenChange={setThreadsOpen}
        assistantPortals={assistantSpacePortals}
        onOpenPortalInline={openInlineBrowser}
        tuckedBrowserLabel={tuckedBrowserLabel}
        tuckedBrowserUrgent={tuckedBrowserUrgent}
        onRestoreTuckedBrowser={restoreTuckedPip}
        onReplayGuide={replayAssistantStageGuide}
      />

      <AssistantInlineBrowserContext.Provider value={inlineBrowserCtx}>
        <div
          className={`v3-asst-body is-centered${exclusive ? " is-exclusive" : ""}`}
          data-rail={railMode}
          data-anchor-fit={anchorFit}
          data-phone-dock={phoneLayout.mode === "docked" ? "open" : "closed"}
          style={bodyStyle}
          ref={body}
        >
          <AiBrowserFloatingPiP scopeAgentKeys={[ASSISTANT_CU_AGENT_KEY]} strictScopeOnly />

          <AssistantPhoneSurface
            layout={phoneLayout}
            onOpenAdvancedMemories={openAdvancedMemories}
            onOpenAdvancedConfig={() => openAdvancedConfig("reply")}
            onDismiss={() => {
              setAssistantPhoneOpen(false);
              recordLocalFocusPosition({ workbenchMode: "assistant", assistantSection: "chat" });
            }}
          />

          <AssistantQuickRail hidden={quickRailHidden} />

          <AssistantFirstRunGuide
            onPreviewThreads={() => setThreadsOpen(true)}
            onPreviewPhone={() => openPhone("messages")}
          />

          <main className="v3-asst-center">
            <AssistantView
              fullStage
              parked={exclusive}
              blockedCount={fleet.blocked.length}
              workingCount={fleet.working.length}
              onOpenAgent={jumpFromAssistantToAgent}
              onOpenSources={openSources}
              onOpenMemories={openAdvancedMemories}
              onOpenConfig={openAdvancedConfig}
              onOpenOnboarding={replayAssistantStageGuide}
              profileOpen={false}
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
        </div>
      </AssistantInlineBrowserContext.Provider>

      <PocketModal
        open={modalView === "memories"}
        onOpenChange={(open) => {
          if (!open) setModalView(null);
        }}
        title="记忆关联图谱"
        width={920}
      >
        <div style={{ height: "min(72vh, 640px)", display: "flex", flexDirection: "column" }}>
          <AssistantInlineMemoriesSpace />
        </div>
      </PocketModal>

      <PocketModal
        open={modalView === "config"}
        onOpenChange={(open) => {
          if (!open) setModalView(null);
        }}
        title="助理设置"
        width={840}
      >
        <div style={{ height: "min(72vh, 640px)", display: "flex", flexDirection: "column", overflow: "auto" }}>
          <AssistantInlineConfigSpace subTab={configSubTab} onSubTab={setConfigSubTab} />
        </div>
      </PocketModal>

      {teaHouseEnabled ? <TeaHouseModals includeFriendConfirm={false} /> : null}
    </div>
  );
});
