import { Suspense, lazy, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ArrowLeft, Bell, Calendar, Check, ChevronDown, ChevronRight, Columns2, Copy, Equal, ExternalLink, EyeOff, File, FileText, FolderInput, FolderOpen, FolderTree, Gauge, GitBranch, Globe, GripHorizontal, HelpCircle, Keyboard, Layers, LayoutGrid, Lock, Maximize2, MessageSquare, Minimize2, MoreHorizontal, PanelRight, PanelTop, Pencil, Pin, PinOff, Plus, RotateCcw, Rows2, Save, ScreenShare, Search, ShieldAlert, Sparkles, SquareArrowOutUpRight, Terminal, Trash2, X } from "lucide-react";
import type { Agent, ConvEvent, FocusedQuotaAgentContext, SpaceInfo, SubSession } from "@herdr-pocket/protocol";
import { ModalOverlayDepthContext, PocketButton, PocketHintButton, PocketErrorBoundary, PocketInput, PocketModal, PocketSelect, dismissScopedToasts, overlayStore, useToast } from "../components/PocketUI";
import { InstanceRuntimePopover } from "../components/InstanceRuntimePopover";
import { ProcessDetailModalHost } from "../components/ProcessDetailModal";
import { ChatTimelineRows } from "../components/ChatTimeline";
import { DiffTabView, GitPanel } from "../components/GitPanel";
import { FileTypeIcon } from "../components/FileTypeIcon";
import { XiaoyangOrb, VendorIcon, mascotAssetPath, resolveCallMascotMood, resolveVendor } from "../components/MascotAndVendor";
const PortalTabPane = lazy(() => import("../components/PortalTabPane").then((m) => ({ default: m.PortalTabPane })));
import { AiBrowserFloatingPiP } from "../components/AiBrowserFloatingPiP";
const AiBrowserTabPane = lazy(() => import("../components/AiBrowserTabPane").then((m) => ({ default: m.AiBrowserTabPane })));
import { countBrowserTopbarSummary } from "../lib/browserTabBadges";
import {
  expandAll, floatingDockStore, FLOATING_DOCK_WORKSPACE_KEY,
  isSpaceFloatingTucked,
  makeFloatingDockSpaceKey,
} from "../lib/floatingDock";
import { logBadgeReconcile } from "../lib/browserDiagTelemetry";
import {
  browserHubCacheStore,
  countBrowserAgentSpacesFromKey,
  getDeletedHubSpaceKeys,
  markHubSpaceDeleted,
  selectBrowserHandoffKey,
} from "../components/BrowserSpacesHub";
import {
  hasAutoResumingHostFromKey,
  restoreCacheStore,
  selectAutoResumingKey,
} from "../components/SessionRecoveryModal";
const PortalViewerModal = lazy(() => import("../components/PortalViewerModal").then((m) => ({ default: m.PortalViewerModal })));
import { TabCloseGuardedRow } from "./TabCloseGuardedRow";
import { handOffTerminalTabClick } from "./tabTerminalFocus";
import { StatusQuotaStrip } from "../components/StatusQuotaStrip";
import { StatusRightTelemetry } from "../components/StatusRightTelemetry";
import { ChatTerminalModeSwitch } from "../components/ChatTerminalModeSwitch";
import { PaneHeadOverflowMenuItems } from "../components/paneHeadOverflowMenu";
import { toggleTuck as toggleFloatingOverlayTuck } from "../lib/floatingDock";
import type { HostQuotaTarget } from "../lib/hostQuotasStore";
import {
  SubagentComposerBar,
  SubagentHeaderLineage,
  subLabel,
  type SubagentOptimisticNotice,
} from "../components/SubagentNav";
import { prettyHotkey } from "../components/VoiceInput";
import { shouldShowWorkbenchToolboxDrawer } from "../lib/agentSeenOptimistic";
import { AgentDetailPanel, type SubagentHeadInfo } from "../views/AgentsView";
import { useAgentInlineQuota, useAgentUsageSnapshot } from "../lib/agentUsageStore";
import { dirtyFilePanesStore, setDirtyFilePaneState, type DirtyFilePaneEntry } from "./dirtyFilePanes";
import { matchesDeletedFilePath } from "./fileTabDedupe";
import { FileTree, FileViewer, WebPane, type FileViewerHeadState } from "../views/WorkbenchSurfaces";
import { assistantActionError, assistantStore, loadAssistant } from "../lib/assistant";
import { browserSpacesStore, closeBrowserTab, deleteBrowserSpace, openBrowserTab, selectBrowserTab, updateBrowserTab, useBrowserSpaces } from "../lib/browserSpaces";
import { FluidSegThumb } from "../components/FluidSegThumb";
import { assetUrl, copyToClipboard, detectPlatform, isH5Web } from "../lib/bridge";
import { clientConfigStore } from "../lib/config";
import { isDesktopUpdateBadgeVisible, restoreUpdatePrompt, updateStore } from "../lib/updates";
import {
  ATTENTION_CATEGORY_META,
  attentionStore,
  clearAllAttentionItems,
  dismissAttentionItem,
  isRuntimeAgentAttentionDismissed,
  jumpToAttentionAgent,
  jumpToNextAttentionItem,
  type AttentionCategory,
} from "../lib/attentionCenter";
import { foldConvEvents } from "../lib/chatFold";
import { useCompactTraceStyle } from "../lib/compactTraceMode";
import { resolveEffectiveChatFoldMode } from "../lib/compactTraceChips";
import { useSubagentSessionStream } from "../lib/useSubagentSessionStream";
import { getComposerDraft, setComposerDraftText } from "../lib/composerDrafts";
import { useClientConfig } from "../lib/config";
import { endPaneDrag, endPanelDrag, endTabDrag, endWorkspaceDrag, hasPaneDrag, hasPanelDrag, hasTabDrag, hasWorkspaceDrag, readPaneDrag, readPanelDrag, readTabDrag, readWorkspaceDrag, startPaneDrag, startTabDrag } from "../lib/fileDrag";
import { localHostIdStore, useLocalHostDeviceId } from "../lib/fonts";
import { canActOnLocalFile, isAbsoluteOrHomePath, openLocalFileDefault, openLocalFileInBuiltinBrowser, revealInFolderLabel, revealInFolderShortLabel, revealLocalFile } from "../lib/localFileActions";
import { isAgentHiddenBySpaceClose, isSpaceClosing, spaceCloseStore } from "./spaceCloseState";
import { logAction } from "../lib/log";
import { isMockServer } from "../lib/mock";
import {
  beginSplitMotion,
  collapsedEntryUnitRect,
  easeOutQuart,
  isInteractiveResizeActive,
  isSplitMotionActive,
  lerpUnitRect,
  setInteractiveResizeActive,
  SPLIT_MOTION_MS,
  unitRectToCss,
} from "./splitMotion";
import { registerMountedTabsCounter, reportSplitTransitionPerf } from "../lib/perfTelemetry";
import { popL3Surface, pushL3Surface } from "../lib/pageTelemetry";
import { resizeSplitPair, type CssRect, type SplitNode, type UnitRect } from "./splitTree";
import { native } from "../lib/native";
import { openAgentFileTarget } from "../lib/openFileTarget";
import { dispatchPaneFind } from "../lib/paneFind";
import { clearOptimisticAgent, getOptimisticAgentsVersion, isOptimisticAgentKey, subscribeOptimisticAgents } from "../lib/optimisticAgents";
import { resolveMissingAgentPresentation } from "../lib/spawnLifecycle";
import { portalStore, selectPortalItem } from "../lib/portalClient";
import { pingRelay, refreshHostSpaces, rpcCall } from "../lib/relay";
import { agentSpace, agentTitle, allAgents, createStore, findAgent, getAgentByKeyIndex, liveStore, lookupAgentByKey, settingsStore, spacedTitle, updateSettings } from "../lib/store";
import { isLinuxWebKitUserAgent } from "../lib/terminalWebglPool";
import { dismissVoiceMessage, hangupVoiceCall, startVoiceCall, voiceCallStore } from "../lib/voiceCall";
import {
  AUTO_CHAT_UNDO_TOAST_DURATION_MS,
  attachAutoChatBlurDisarmListeners,
  autoChatSwitchController,
  buildAutoChatDeferTelemetry,
  buildAutoChatSwitchTelemetry,
  isBareShellAgent,
  isForegroundWindowFocused,
} from "../lib/autoChatSwitchController";
import {
  canUseChatUi,
  homeFolder, listGroup, readAgentErrorMeta,
  shouldAutoSwitchShellToChat,
  type ListGroup,
} from "./agentInfo";
import { hasPromptEvidence } from "../lib/agentPromptEvidence";
import { formatHerdrTabLabel } from "./herdrDoc";
import { StatusIndicatorGlyph } from "../components/StatusIndicator";
import { StatusMark } from "./ShellSidebar";
import { buildHostSpaces, sanitizeSidebarDisplayName } from "./spaceSync";
import {
  TAB_FLIP_MAX_ANIMATED_TABS,
  detectTailAppendedTabId,
  isSingleInPlaceTabIdSwap,
  shouldSkipTabStripFlip,
} from "./tabStripMotion";
import {
  TAB_CLOSE_MODAL_MIXED_WIDTH_PX, TAB_CLOSE_MODAL_WIDTH_PX, attemptGuardedIdleClose, buildTabCloseConfirmCopy,
  collectPaneCloseGuards, collectTabCloseGuards, countAgentPanesOutsideTabs, createGuardedIdleCloseOperationId,
  getSingleGuardedIdleCloseTarget, isEligibleForGuardedIdleClose, isLiveTerminalAgent,
  type CloseConfirmMode, type CloseConfirmState,
} from "./tabCloseGuard";
export * from "./tabCloseGuard";
export { TAB_FLIP_MAX_ANIMATED_TABS, detectTailAppendedTabId, isSingleInPlaceTabIdSwap, shouldSkipTabStripFlip };
import { flushWorkspaceStateNow } from "../lib/workspacePersist";
import {
  clearLocalEphemeralAgentViewMode,
  localEphemeralAgentModesStore,
  resolveSyncedAgentPaneMode,
  setLocalEphemeralAgentViewMode,
  syncedUiStateStore,
  withoutOutboundUiStateSync,
} from "../lib/uiStateSync";
import { openAssistantPhoneSettings } from "./assistantSettingsNav";
import {
  activeTabIdForSpace,
  closeBrowserSpaceTabs,
  closeTab,
  closeTabPane,
  commitTabSplitRoot,
  computeSplitLayout,
  cycleTab,
  detachPaneToTab,
  dismissAssistantReturnHint,
  equalizeTabSplits,
  flushShellPersistenceNow,
  focusedLeafOfTab,
  isBackgroundRetainableNonAgentTab,
  pickSplitPartnerAgentKey,
  focusTabPane,
  mergeTabIntoSplit,
  moveTab,
  moveTabPaneToEdge,
  moveTabRelative,
  moveTabToSpace,
  openAgentTab,
  openAiBrowserTab,
  openBrowserHub,
  openFileTab,
  openRecoveryModal,
  openSettingsFrame,
  openTasksPage,
  openWebTab,
  rebindFileTabToAgent,
  renameShellTab,
  setActiveTab,
  setPalette,
  setPaneAgentMode,
  setPanelWidth,
  setPeek,
  setWorkbenchMode,
  shellStore,
  showPanel,
  spaceKeyFromAgent,
  splitActivePaneWithContent,
  splitTabPane,
  stableSplitLeafKeys,
  swapTabPanes,
  tabLeaves,
  tabRootNode,
  tabSpaceKey,
  toggleBrowserHub,
  togglePanel,
  toggleZoomTabPane,
  undoAutoChatSwitchInPane,
  unsplitTabToTabs,
  updatePortalTabActive,
  updateWebPane,
  visibleTabsForSpace,
  type AgentPaneMode,
  type PaneContent,
  type PanelId,
  type ShellTab,
  type SplitDirection,
  type SplitLeafLayout,
  type SplitLeafNode,
  type SplitSashLayout,
} from "./shellStore";
import { shortcutText, type ShortcutId } from "./shortcuts";
import { ASSISTANT_CU_AGENT_KEY, isAssistantPortalAgentKey } from "../lib/aiBrowserPip";
import { modifierChordStore, SpatialHint } from "./useModifierHoldHints";
import "../styles/btw-slash.css";
import { AssistantView } from "../views/AssistantView";

const TaskBoardView = lazy(() => import("../views/TaskBoardView").then((m) => ({ default: m.TaskBoardView })));
import { taskBoardStore } from "../lib/taskBoardStore";

function useAgent(key: string | null | undefined): Agent | undefined {
  return liveStore.use((s) => lookupAgentByKey(s.agents, key));
}

const TAB_GROUP_RANK: Record<ListGroup, number> = { blocked: 4, working: 3, done: 2, idle: 1, offline: 0 };
const EMPTY_TABS: ShellTab[] = [];
const EMPTY_STRING_ARRAY: string[] = [];

/**
 * Single-agent pane subscription that stays live while visible (`active === true`), and freezes
 * cosmetic/heartbeat churn (`updatedAt`, `preview`, `turn`, `costUsd`, `runtime`, `todoList`, etc.)
 * while the hosting tab/pane is hidden — waking only on lifecycle transitions (`status`, `sessionKey`,
 * `sessionClearedAt`, `isShell`, `exitedToShell`, `queued`, `cwd`, or mount/unmount).
 */
function useAgentForPane(key: string | null | undefined, active: boolean): Agent | undefined {
  const cachedRef = useRef<Agent | undefined>(undefined);
  return liveStore.use((s) => {
    const next = lookupAgentByKey(s.agents, key);
    if (active) {
      if (cachedRef.current !== next) cachedRef.current = next;
      return next;
    }
    const prev = cachedRef.current;
    if (
      prev === next ||
      (prev &&
        next &&
        prev.key === next.key &&
        prev.deviceId === next.deviceId &&
        prev.status === next.status && hasPromptEvidence(prev) === hasPromptEvidence(next) &&
        prev.sessionKey === next.sessionKey &&
        prev.sessionClearedAt === next.sessionClearedAt &&
        prev.isShell === next.isShell &&
        prev.exitedToShell === next.exitedToShell &&
        prev.harness === next.harness &&
        prev.queued === next.queued &&
        prev.cwd === next.cwd)
    ) {
      return prev;
    }
    cachedRef.current = next;
    return next;
  });
}

/** The store retires web panels after removing leaves, never before knowing what remains. */
export function closeShellTab(tab: ShellTab): void {
  closeTab(tab.id);
}

function normalizeFileAbsPath(rawPath: string, cwd?: string): string | null {
  const norm = rawPath.trim().replace(/\\/g, "/");
  if (!norm) return null;
  const isAbs = /^(\/|~\/|[A-Za-z]:\/)/.test(norm);
  let full = norm;
  if (!isAbs) {
    const cleanCwd = (cwd || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!cleanCwd) return null;
    full = `${cleanCwd}/${norm.replace(/^\.\//, "")}`;
  }
  const collapsed = full.replace(/\/{2,}/g, "/").replace(/\/\.\//g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/** Closes any open file tabs/panes (same agent or matching normalized absPath across agents) for a deleted file or folder. */
export function closeDeletedFileTabsInShell(
  agentKey: string,
  deletedPath: string,
  isDir: boolean,
  agentCwd?: string,
): number {
  const tabs = shellStore.get().tabs;
  const deletedAbs = normalizeFileAbsPath(deletedPath, agentCwd);
  let closed = 0;
  for (const tab of tabs) {
    const leaves = tabLeaves(tab);
    const matchingLeafIds = leaves
      .filter((leaf) => {
        if (leaf.content.kind !== "file") return false;
        if (leaf.content.agentKey === agentKey && matchesDeletedFilePath(leaf.content.path, deletedPath, isDir, agentCwd)) {
          return true;
        }
        if (!deletedAbs) return false;
        const leafCwd = leaf.content.agentKey === agentKey ? agentCwd : findAgent(leaf.content.agentKey)?.cwd;
        const leafAbs = normalizeFileAbsPath(leaf.content.absPath || leaf.content.path, leafCwd);
        return Boolean(leafAbs && (leafAbs === deletedAbs || (isDir && leafAbs.startsWith(`${deletedAbs}/`))));
      })
      .map((leaf) => leaf.id);
    if (matchingLeafIds.length === 0) continue;
    if (matchingLeafIds.length >= leaves.length) {
      closeShellTab(tab);
      closed += matchingLeafIds.length;
    } else {
      for (const paneId of matchingLeafIds) { closeTabPane(tab.id, paneId); closed += 1; }
    }
  }
  return closed;
}

export const closeConfirmStore = createStore<CloseConfirmState>(null);
const inFlightGuardedIdleClose = new Set<string>();
let reportCloseError: (message: string) => void = () => {};

function countAgentPanesOutside(excluded: { tabIds?: ReadonlySet<string>; tabId?: string; paneId?: string }, agentKey: string): number {
  return countAgentPanesOutsideTabs(shellStore.get().tabs, excluded, agentKey);
}

function removeAgentFromLiveStore(agent: Agent): void {
  liveStore.set((prev) => {
    const list = prev.agents[agent.deviceId];
    if (!list || !list.some((a) => a.key === agent.key)) return prev;
    return {
      ...prev,
      agents: {
        ...prev.agents,
        [agent.deviceId]: list.filter((a) => a.key !== agent.key),
      },
      rev: prev.rev + 1,
    };
  });
}

function restoreAgentToLiveStore(agent: Agent): void {
  liveStore.set((prev) => {
    const list = prev.agents[agent.deviceId] ?? [];
    if (list.some((a) => a.key === agent.key)) return prev;
    return {
      ...prev,
      agents: {
        ...prev.agents,
        [agent.deviceId]: [agent, ...list],
      },
      rev: prev.rev + 1,
    };
  });
}

function clearAgentOverlays(agentKey: string): void {
  const s = shellStore.get();
  if (s.peek === agentKey) setPeek(null);
  if (s.subagentAside?.agentKey === agentKey) {
    shellStore.set({
      subagentAside: null,
      ...(s.panel === "subagent" ? { panel: null } : {}),
    });
  }
}

function killLiveAgent(agent: Agent, devicesToRefresh: Set<string>): void {
  clearOptimisticAgent(agent.key);
  removeAgentFromLiveStore(agent);
  clearAgentOverlays(agent.key);
  void rpcCall(agent.deviceId, "terminal.kill", { agent: agent.key })
    .then(() => {
      if (!devicesToRefresh.has(agent.deviceId)) {
        devicesToRefresh.add(agent.deviceId);
        refreshHostSpaces(agent.deviceId);
      }
    })
    .catch((err: unknown) => {
      const code = (err as { code?: string } | null)?.code;
      if (code === "not_found") { refreshHostSpaces(agent.deviceId); return; }
      restoreAgentToLiveStore(agent);
      reportCloseError((err as Error)?.message || "关闭终端失败");
    });
}

function executeCloseTabs(tabs: ShellTab[], mode: CloseConfirmMode): void {
  const closingIds = new Set(tabs.map((t) => t.id));
  const candidates: string[] = [];
  for (const tab of tabs) {
    for (const leaf of tabLeaves(tab)) {
      if (leaf.content.kind === "agent") candidates.push(leaf.content.agentKey);
      else if (leaf.content.kind === "file") setDirtyFilePaneState(leaf.id, null);
    }
    closeShellTab(tab);
  }
  if (mode !== "killLive") return;
  const killedKeys = new Set<string>();
  const devicesToRefresh = new Set<string>();
  for (const agentKey of candidates) {
    if (killedKeys.has(agentKey)) continue;
    if (countAgentPanesOutside({ tabIds: closingIds }, agentKey) > 0) continue;
    const agent = findAgent(agentKey);
    if (!isLiveTerminalAgent(agent)) continue;
    killedKeys.add(agent.key);
    killLiveAgent(agent, devicesToRefresh);
  }
}

function executeClosePane(tabId: string, paneId: string, mode: CloseConfirmMode): void {
  const tab = shellStore.get().tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const leaf = tabLeaves(tab).find((l) => l.id === paneId);
  if (!leaf) return;
  if (leaf.content.kind === "file") {
    setDirtyFilePaneState(leaf.id, null);
  }
  const agentKey = leaf.content.kind === "agent" ? leaf.content.agentKey : null;
  const agent = agentKey ? findAgent(agentKey) : undefined;
  const keepShared = agentKey ? countAgentPanesOutside({ tabId, paneId }, agentKey) > 0 : false;
  closeTabPane(tabId, paneId);
  if (mode === "killLive" && !keepShared && isLiveTerminalAgent(agent)) {
    killLiveAgent(agent, new Set<string>());
  }
}

function finishGuardedIdleClosedAgent(agent: Agent): void {
  clearOptimisticAgent(agent.key); removeAgentFromLiveStore(agent); clearAgentOverlays(agent.key); refreshHostSpaces(agent.deviceId);
}

function isSameGuardedAgentInstance(original: Agent, latest: Agent | undefined): boolean {
  if (!latest) return true;
  return latest.key === original.key && latest.sessionKey === original.sessionKey && latest.sessionClearedAt === original.sessionClearedAt;
}

function tryGuardedIdleCloseAgent(agent: Agent, onClosed: () => void, onFallback: (latestAgent: Agent) => void): boolean {
  if (!settingsStore.get().closeIdleAgentWithoutConfirm) return false;
  if (!isEligibleForGuardedIdleClose(agent, { device: liveStore.get().devices[agent.deviceId], hasDirtyFiles: false })) return false;
  if (inFlightGuardedIdleClose.has(agent.key)) return true;
  inFlightGuardedIdleClose.add(agent.key);
  const operationId = createGuardedIdleCloseOperationId(agent.key);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  void attemptGuardedIdleClose(agent, { operationId, callRpc: (devId, method, params) => rpcCall(devId, method as any, params as any) })
    .then((decision) => {
      const latest = findAgent(agent.key);
      if (!isSameGuardedAgentInstance(agent, latest)) return;
      if (decision === "closed") { onClosed(); finishGuardedIdleClosedAgent(agent); return; }
      onFallback(latest ?? agent);
    })
    .finally(() => { inFlightGuardedIdleClose.delete(agent.key); });
  return true;
}

/**
 * Closes one or more tabs with unified live-agent & dirty-file protection:
 * - Clean file/diff/web/missing/`uniflo` history/shared-agent tabs and idle bare shells close immediately.
 * - Any unshared live non-bare-shell Agent (`working`/`blocked`/`idle`/`done`), any busy bare shell
 *   (`working`/`blocked`), or any unsaved dirty file pane opens `TabCloseConfirmModal`.
 */
export function requestCloseShellTabs(tabs: ShellTab[]): void {
  if (!tabs.length) return;
  const { protectedAgents, dirtyFiles } = collectTabCloseGuards(tabs, {
    allTabs: shellStore.get().tabs,
    findAgentByKey: findAgent,
    dirtyFilesByPaneId: dirtyFilePanesStore.get(),
  });
  if (protectedAgents.length > 0 || dirtyFiles.length > 0) {
    if (tabs.length === 1 && protectedAgents.length === 1 && dirtyFiles.length === 0) {
      const targetTab = tabs[0]!;
      const targetAgent = protectedAgents[0]!;
      const dispatched = tryGuardedIdleCloseAgent(
        targetAgent,
        () => {
          const liveTab = shellStore.get().tabs.find((t) => t.id === targetTab.id);
          if (liveTab && tabLeaves(liveTab).some((l) => l.content.kind === "agent" && l.content.agentKey === targetAgent.key)) {
            executeCloseTabs([liveTab], "hideOnly");
          }
        },
        (latestAgent) => {
          const liveTab = shellStore.get().tabs.find((t) => t.id === targetTab.id);
          if (!liveTab || !tabLeaves(liveTab).some((l) => l.content.kind === "agent" && l.content.agentKey === targetAgent.key)) return;
          closeConfirmStore.set({ kind: "tabs", tabs: [liveTab], protectedAgents: [latestAgent], dirtyFiles: [], closeMode: "killLive" });
        },
      );
      if (dispatched) return;
    }
    closeConfirmStore.set({ kind: "tabs", tabs, protectedAgents, dirtyFiles, closeMode: "killLive" });
    return;
  }
  executeCloseTabs(tabs, "killLive");
}

/** Closes one tab through the unified live-agent & dirty-file confirmation guard. */
export function requestCloseShellTab(tab: ShellTab): void {
  requestCloseShellTabs([tab]);
}

/**
 * Hides a tab from the tab strip without terminating any live agent process.
 * Closes immediately unless a split pane inside the tab holds an unsaved dirty file.
 */
export function requestHideShellTab(tab: ShellTab): void {
  const dirtyMap = dirtyFilePanesStore.get();
  const dirtyFiles: DirtyFilePaneEntry[] = [];
  for (const leaf of tabLeaves(tab)) {
    if (leaf.content.kind === "file") {
      const entry = dirtyMap[leaf.id];
      if (entry) dirtyFiles.push(entry);
    }
  }
  if (dirtyFiles.length > 0) {
    closeConfirmStore.set({
      kind: "tabs",
      tabs: [tab],
      protectedAgents: [],
      dirtyFiles,
      closeMode: "hideOnly",
    });
    return;
  }
  executeCloseTabs([tab], "hideOnly");
}

/** Closes one pane inside a tab (validates paneId exists first; delegates to requestCloseShellTab when only one pane remains). */
export function requestClosePane(tabId: string, paneId: string): void {
  const tab = shellStore.get().tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const leaves = tabLeaves(tab);
  if (!leaves.some((l) => l.id === paneId)) return;
  if (leaves.length <= 1) { requestCloseShellTab(tab); return; }
  const { protectedAgent, dirtyFile } = collectPaneCloseGuards(tab, paneId, {
    allTabs: shellStore.get().tabs, findAgentByKey: findAgent, dirtyFilesByPaneId: dirtyFilePanesStore.get(),
  });
  if (dirtyFile || protectedAgent) {
    if (!dirtyFile && protectedAgent) {
      const dispatched = tryGuardedIdleCloseAgent(
        protectedAgent,
        () => {
          const liveTab = shellStore.get().tabs.find((t) => t.id === tabId);
          const leaf = liveTab ? tabLeaves(liveTab).find((l) => l.id === paneId) : undefined;
          if (leaf && leaf.content.kind === "agent" && leaf.content.agentKey === protectedAgent.key) {
            executeClosePane(tabId, paneId, "hideOnly");
          }
        },
        (latestAgent) => {
          const liveTab = shellStore.get().tabs.find((t) => t.id === tabId);
          const leaf = liveTab ? tabLeaves(liveTab).find((l) => l.id === paneId) : undefined;
          if (!leaf || leaf.content.kind !== "agent" || leaf.content.agentKey !== protectedAgent.key) return;
          closeConfirmStore.set({ kind: "pane", tabId, paneId, protectedAgent: latestAgent });
        },
      );
      if (dispatched) return;
    }
    closeConfirmStore.set({ kind: "pane", tabId, paneId, ...(protectedAgent ? { protectedAgent } : {}), ...(dirtyFile ? { dirtyFile } : {}) });
    return;
  }
  executeClosePane(tabId, paneId, "killLive");
}

async function saveDirtyEntriesBeforeClose(entries: readonly DirtyFilePaneEntry[]): Promise<boolean> {
  for (const entry of entries) {
    if (typeof entry.saveEdit !== "function") return false;
    try {
      const ok = await entry.saveEdit();
      if (ok === false) return false;
      setDirtyFilePaneState(entry.paneId, null);
    } catch (err: unknown) {
      reportCloseError((err as Error)?.message || `保存文件「${entry.title}」失败`);
      return false;
    }
  }
  return true;
}

export function TabCloseConfirmModal() {
  const confirm = closeConfirmStore.use((s) => s);
  const guardedIdleTarget = liveStore.use((s) => (confirm ? getSingleGuardedIdleCloseTarget(confirm, s.devices) : null));
  const [savingAndClosing, setSavingAndClosing] = useState(false);
  const [rememberSkipIdle, setRememberSkipIdle] = useState(false);
  useEffect(() => { setRememberSkipIdle(false); }, [confirm]);
  if (!confirm) return null;

  const dirtyList = confirm.kind === "pane" ? (confirm.dirtyFile ? [confirm.dirtyFile] : []) : confirm.dirtyFiles;
  const protectedCount = confirm.kind === "pane" ? (confirm.protectedAgent ? 1 : 0) : confirm.protectedAgents.length;
  const isDirtyOnly = protectedCount === 0 && dirtyList.length > 0;
  const isMixed = protectedCount > 0 && dirtyList.length > 0;
  const hideOnlyMode = confirm.kind === "tabs" && confirm.closeMode === "hideOnly";
  const canSaveAllDirty = dirtyList.length > 0 && dirtyList.every((entry) => typeof entry.saveEdit === "function");
  const { title, subtitle, hideLabel } = buildTabCloseConfirmCopy(confirm);
  const modalWidth = isMixed && canSaveAllDirty ? TAB_CLOSE_MODAL_MIXED_WIDTH_PX : TAB_CLOSE_MODAL_WIDTH_PX;

  return (
    <PocketModal
      open
      onOpenChange={(open) => { if (!open && !savingAndClosing) closeConfirmStore.set(null); }}
      title={title}
      subtitle={subtitle}
      width={modalWidth}
      className="tab-close-confirm-modal"
    >
      {guardedIdleTarget ? (
        <TabCloseGuardedRow checked={rememberSkipIdle} onCheckedChange={setRememberSkipIdle} disabled={savingAndClosing} />
      ) : null}
      <div className="row wrap" data-testid="tab-close-confirm-actions" style={{ justifyContent: "flex-end", gap: 8 }}>
        <PocketButton variant="ghost" data-testid="tab-close-cancel" disabled={savingAndClosing} onClick={() => closeConfirmStore.set(null)}>
          取消
        </PocketButton>
        {isDirtyOnly ? (
          <>
            <PocketButton
              variant="danger"
              data-testid="tab-close-discard"
              disabled={savingAndClosing}
              onClick={() => {
                const pending = closeConfirmStore.get();
                closeConfirmStore.set(null);
                if (!pending) return;
                if (pending.kind === "pane") {
                  setDirtyFilePaneState(pending.paneId, null);
                  executeClosePane(pending.tabId, pending.paneId, "killLive");
                } else {
                  for (const entry of pending.dirtyFiles) setDirtyFilePaneState(entry.paneId, null);
                  executeCloseTabs(pending.tabs, pending.closeMode ?? "killLive");
                }
              }}
            >
              {hideOnlyMode ? "放弃并收起" : "放弃并关闭"}
            </PocketButton>
            {canSaveAllDirty ? (
              <PocketButton
                variant="primary"
                data-testid="tab-close-save-and-close"
                disabled={savingAndClosing}
                onClick={async () => {
                  const pending = closeConfirmStore.get();
                  if (!pending) return;
                  const entries = pending.kind === "pane" ? (pending.dirtyFile ? [pending.dirtyFile] : []) : pending.dirtyFiles;
                  setSavingAndClosing(true);
                  try {
                    const ok = await saveDirtyEntriesBeforeClose(entries);
                    closeConfirmStore.set(null);
                    if (ok) {
                      if (pending.kind === "pane") executeClosePane(pending.tabId, pending.paneId, "killLive");
                      else executeCloseTabs(pending.tabs, pending.closeMode ?? "killLive");
                    }
                  } finally { setSavingAndClosing(false); }
                }}
              >
                {savingAndClosing ? "保存中…" : hideOnlyMode ? (dirtyList.length > 1 ? "全部保存并收起" : "保存并收起") : (dirtyList.length > 1 ? "全部保存并关闭" : "保存并关闭")}
              </PocketButton>
            ) : null}
          </>
        ) : (
          <>
            {isMixed && canSaveAllDirty ? (
              <PocketButton
                variant="primary"
                data-testid="tab-close-save-and-hide"
                disabled={savingAndClosing}
                onClick={async () => {
                  const pending = closeConfirmStore.get();
                  if (!pending || pending.kind !== "tabs") return;
                  setSavingAndClosing(true);
                  try {
                    const ok = await saveDirtyEntriesBeforeClose(pending.dirtyFiles);
                    closeConfirmStore.set(null);
                    if (ok) executeCloseTabs(pending.tabs, "hideOnly");
                  } finally { setSavingAndClosing(false); }
                }}
              >
                {savingAndClosing ? "保存中…" : "保存文件并收起"}
              </PocketButton>
            ) : null}
            <PocketButton
              variant="soft"
              data-testid="tab-close-hide-only"
              disabled={savingAndClosing}
              onClick={() => {
                const pending = closeConfirmStore.get();
                closeConfirmStore.set(null);
                if (!pending) return;
                if (pending.kind === "pane") executeClosePane(pending.tabId, pending.paneId, "hideOnly");
                else executeCloseTabs(pending.tabs, "hideOnly");
              }}
            >
              {hideLabel}
            </PocketButton>
            <PocketButton
              variant="danger"
              data-testid="tab-close-kill"
              disabled={savingAndClosing}
              onClick={() => {
                const pending = closeConfirmStore.get();
                closeConfirmStore.set(null);
                if (!pending) return;
                if (guardedIdleTarget && rememberSkipIdle) updateSettings({ closeIdleAgentWithoutConfirm: true });
                if (pending.kind === "pane") executeClosePane(pending.tabId, pending.paneId, "killLive");
                else executeCloseTabs(pending.tabs, "killLive");
              }}
            >
              关闭并结束
            </PocketButton>
          </>
        )}
      </div>
    </PocketModal>
  );
}

// Tabs bar ---------------------------------------------------------------------

function contentTitle(content: PaneContent, agent: Agent | undefined, connecting = false): string {
  if (content.kind === "agent") return agent ? agentTitle(agent) : resolveMissingAgentPresentation({ agentKey: content.agentKey, waitingInitialSync: connecting }).shortLabel;
  if (content.kind === "web") return content.title === "about:blank" ? "新网页" : content.title;
  return content.title;
}

const TabChip = memo(function TabChip({
  tab, index, total,
  active,
  hasSpaceFilter,
  isRenaming,
  isDragging,
  dropSide,
  registerTabRef,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onDragStartTab,
  onDragEndTab,
  onDragOverTab,
  onDropTab,
  onMenu,
}: {
  tab: ShellTab;
  index: number;
  total: number;
  active: boolean;
  hasSpaceFilter: boolean;
  isRenaming: boolean;
  isDragging: boolean;
  dropSide: "before" | "after" | null;
  registerTabRef: (id: string, el: HTMLDivElement | null) => void;
  onStartRename: (id: string) => void;
  onCommitRename: (id: string, name: string) => void;
  onCancelRename: () => void;
  onDragStartTab: (e: ReactDragEvent<HTMLDivElement>, id: string) => void;
  onDragEndTab: () => void;
  onDragOverTab: (e: ReactDragEvent<HTMLDivElement>, id: string) => void;
  onDropTab: (e: ReactDragEvent<HTMLDivElement>, index: number) => void;
  onMenu: (e: ReactMouseEvent, tab: ShellTab) => void;
}) {
  const leaves = useMemo(() => tabLeaves(tab), [tab]);
  const primary = focusedLeafOfTab(tab);
  const primaryContent = primary.content;
  const leadLeaf = useMemo(
    () => (primaryContent.kind === "agent" ? primary : leaves.find((l) => l.content.kind === "agent") ?? primary),
    [leaves, primary, primaryContent.kind],
  );
  const leadContent = leadLeaf.content;
  const leadAgentKey = leadContent.kind === "agent" ? leadContent.agentKey : null;
  const agentLeafKeys = useMemo(() => {
    const keys: string[] = [];
    for (const leaf of leaves) {
      if (leaf.content.kind === "agent") keys.push(leaf.content.agentKey);
    }
    return keys.length > 0 ? keys : EMPTY_STRING_ARRAY;
  }, [leaves]);
  const leadDisplaySig = liveStore.use((s) => {
    if (!leadAgentKey) return "";
    const a = lookupAgentByKey(s.agents, leadAgentKey);
    if (!a) return "\u0000gone";
    return `${a.name ?? ""}\u0000${a.title ?? ""}\u0000${a.harness ?? ""}\u0000${a.localId ?? ""}\u0000${a.where ?? ""}\u0000${a.isShell ? 1 : 0}`;
  });
  const agent = useMemo(() => {
    return leadDisplaySig ? lookupAgentByKey(liveStore.get().agents, leadAgentKey) : undefined;
  }, [leadAgentKey, leadDisplaySig]);
  const group = liveStore.use((s): ListGroup | null => {
    if (agentLeafKeys.length === 0) return null;
    const byKey = getAgentByKeyIndex(s.agents);
    let best: ListGroup | null = null;
    for (let i = 0; i < agentLeafKeys.length; i += 1) {
      const a = byKey.get(agentLeafKeys[i]!);
      if (!a) continue;
      const g = listGroup(a, s.devices);
      if (!best || TAB_GROUP_RANK[g] > TAB_GROUP_RANK[best]) best = g;
    }
    return best;
  });
  const attachTabRef = useCallback(
    (el: HTMLDivElement | null) => registerTabRef(tab.id, el),
    [registerTabRef, tab.id],
  );
  const waitingInitialSync = liveStore.use((s) => !s.hasSnapshot && (s.link === "connecting" || s.link === "idle"));
  useSyncExternalStore(subscribeOptimisticAgents, getOptimisticAgentsVersion, getOptimisticAgentsVersion);
  const aiPortalId =
    primaryContent.kind === "ai-browser"
      ? (primaryContent.portalId || `ptl-aib-${primaryContent.spaceId}`)
      : null;
  const aiHostId = primaryContent.kind === "ai-browser" ? primaryContent.hostId : "";
  const aiHandoff = portalStore.use((s) =>
    aiPortalId ? selectPortalItem(s, aiHostId, aiPortalId)?.aiBrowserOwnership === "agentHandoff" : false,
  );
  const aiWorking = portalStore.use((s) =>
    aiPortalId ? selectPortalItem(s, aiHostId, aiPortalId)?.aiBrowserOwnership === "agentWorking" : false,
  );
  const isGlobalAiBrowser =
    (primaryContent.kind === "ai-browser" || primaryContent.kind === "web") && Boolean(primaryContent.globalPinned);
  const hasDirtyFile = dirtyFilePanesStore.use((m) => leaves.some((l) => Boolean(m[l.id])));
  const leadMissing = leadContent.kind === "agent" && !agent ? resolveMissingAgentPresentation({ agentKey: leadContent.agentKey, waitingInitialSync }) : null;
  const title = contentTitle(primaryContent, agent, waitingInitialSync);
  const primaryProgram = leadContent.kind === "agent" ? (agent ? (agent.isShell ? "Terminal" : resolveVendor(agent.harness, false).label) : leadMissing!.shortLabel) : undefined;
  const primaryLiveTitle = leadContent.kind === "agent" && agent ? (agent.name || agent.title) : undefined;
  const isHerdrTab = Boolean(tab.docTabId || leadContent.kind === "agent" || hasSpaceFilter);
  const rawShownLabel = isHerdrTab && (tab.docTabId || leadContent.kind === "agent")
    ? formatHerdrTabLabel(
        { name: tab.docTabName ?? (tab.docTabId ? "" : undefined) },
        { programName: primaryProgram, liveTitle: primaryLiveTitle, index },
        Boolean(tab.split?.zoomedPaneId),
      )
    : (tab.docTabName || title);
  const shownLabel = sanitizeSidebarDisplayName(rawShownLabel) || rawShownLabel;
  const [draft, setDraft] = useState(tab.docTabName ?? "");
  useEffect(() => {
    if (isRenaming) setDraft(tab.docTabName ?? "");
  }, [isRenaming, tab.docTabName]);
  return (
    <div
      ref={attachTabRef}
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      draggable={!isRenaming}
      data-tauri-drag-region="false"
      className={`v3-tab${active ? " active" : ""}${primaryContent.kind === "agent" && !agent && leadMissing?.kind !== "spawning" ? " gone" : ""}${isDragging ? " dragging" : ""}${dropSide ? ` drop-${dropSide}` : ""}`}
      title={
        leaves.length > 1
          ? `${title}（共 ${leaves.length} 个分屏）`
          : primaryContent.kind === "agent"
            ? agent
              ? spacedTitle(agent)
              : title
            : primaryContent.kind === "file"
              ? primaryContent.path
                : primaryContent.kind === "diff"
                  ? `${primaryContent.path} (${primaryContent.staged ? "已暂存" : "工作区"})`
                  : primaryContent.kind === "portal"
                    ? primaryContent.title
                    : primaryContent.kind === "ai-browser"
                      ? `${primaryContent.title}（AI 浏览器）`
                      : primaryContent.kind === "tasks"
                        ? primaryContent.title
                        : primaryContent.url
      }
      onMouseDown={(e) => {
        if (e.button !== 0 || isRenaming || (e.target as HTMLElement | null)?.closest(".v3-tab-x")) return;
        setActiveTab(tab.id, { trigger: "click" });
      }}
      onClick={(e) => {
        if (isRenaming) return;
        setActiveTab(tab.id, { trigger: "click" });
        handOffTerminalTabClick(e, overlayStore.get().open);
      }}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement | null)?.closest(".v3-tab-x")) return;
        e.stopPropagation();
        onStartRename(tab.id);
      }}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          requestCloseShellTab(tab);
        }
      }}
      onContextMenu={(e) => onMenu(e, tab)}
      onDragStart={(e) => onDragStartTab(e, tab.id)}
      onDragEnd={onDragEndTab}
      onDragOver={(e) => onDragOverTab(e, tab.id)}
      onDrop={(e) => onDropTab(e, index)}
    >
      {primaryContent.kind === "agent" ? (
        agent ? <VendorIcon harness={agent.harness} isShell={agent.isShell} size={14} /> : <File size={14} />
      ) : primaryContent.kind === "file" ? (
        <FileTypeIcon name={primaryContent.title || primaryContent.path} size={14} />
      ) : primaryContent.kind === "diff" ? (
        <GitBranch size={14} />
      ) : primaryContent.kind === "portal" ? (
        <PanelTop size={14} />
      ) : primaryContent.kind === "ai-browser" ? (
        <Sparkles size={14} style={{ color: "var(--primary)" }} />
      ) : primaryContent.kind === "tasks" ? (
        <Calendar size={14} style={{ color: "var(--accent-text)" }} />
      ) : (
        <Globe size={14} />
      )}
      {isRenaming ? (
        <input
          type="text"
          className="v3-tab-rename-input"
          autoFocus
          value={draft}
          placeholder={String(index + 1)}
          aria-label="重命名标签"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => onCommitRename(tab.id, draft)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onCommitRename(tab.id, draft);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onCancelRename();
            }
          }}
        />
      ) : (
        <span className="v3-tab-label truncate">{shownLabel}</span>
      )}
      {(() => {
        const tabErr = readAgentErrorMeta(agent);
        return (
          <>
            {tabErr.errored && group !== "offline" ? <StatusIndicatorGlyph kind="error" compact size="sm" label="出错了" /> : null}
            {!tabErr.errored && (group === "working" || aiWorking) ? <StatusIndicatorGlyph kind="working" size="sm" label="运行中" /> : null}
            {!tabErr.errored && (group === "blocked" || aiHandoff) ? <StatusIndicatorGlyph kind="blocked" compact size="sm" label="需要你" /> : null}
            {!tabErr.errored && group === "done" ? <StatusIndicatorGlyph kind="done" size="sm" label="已完成" /> : null}
            {group !== "offline" && tabErr.subagentsFailed > 0 ? <span className="v3-tab-fail-badge mono num" data-testid="tab-swarm-failed-badge" title={tabErr.warningNote || `${tabErr.subagentsFailed} 个子代理失败`}>{tabErr.subagentsFailed}</span> : null}
          </>
        );
      })()}
      {hasDirtyFile ? (
        <span className="v3-tab-dirty-dot" data-testid="tab-dirty-dot" title="包含未保存的修改" aria-label="未保存" />
      ) : null}
      {isGlobalAiBrowser ? (
        <span className="bhub-tab-pin" title="全局固定（所有空间可见）">
          <Pin size={10} />
        </span>
      ) : null}
      <SpatialHint
        text={index < 8 ? String(index + 1) : total >= 9 && index === total - 1 ? "9" : ""}
        corner="left"
        className="v3-tab-hint"
      />
      {active ? <SpatialHint shortcut="closeWholeTab" corner="right" /> : null}
      <button
        className="v3-tab-x"
        type="button"
        draggable={false}
        data-tauri-drag-region="false"
        onDragStart={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        aria-label={`关闭 ${title}`}
        title={`关闭整个标签（${shortcutText("closeWholeTab")}）`}
        onClick={(e) => {
          e.stopPropagation();
          requestCloseShellTab(tab);
        }}
      >
        <X size={12} />
      </button>
    </div>
  );
});

function Popup({ x, y, onClose, children, width = 220, dataTour, telemetrySurface = "popover:menu" }: { x: number; y: number; onClose: () => void; children: React.ReactNode; width?: number; dataTour?: string; telemetrySurface?: string }) {
  useEffect(() => {
    const off = (e?: Event) => {
      if ((e?.target as HTMLElement | null)?.closest?.('[data-tour-ui="true"]')) return;
      onClose();
    };
    const closeAll = () => onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("pointerdown", off);
    window.addEventListener("blur", closeAll);
    window.addEventListener("keydown", esc);
    window.addEventListener("pocket:close-popovers", closeAll);
    overlayStore.set((p) => ({ open: p.open + 1 }));
    pushL3Surface(telemetrySurface);
    return () => {
      popL3Surface(telemetrySurface);
      window.removeEventListener("pointerdown", off);
      window.removeEventListener("blur", closeAll);
      window.removeEventListener("keydown", esc);
      window.removeEventListener("pocket:close-popovers", closeAll);
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    };
  }, [onClose, telemetrySurface]);
  const menuEl = (
    <div
      className="ctx-menu v3-popup"
      role="menu"
      data-tour={dataTour}
      // Menus open inside header/tabs bars: a press on a menu must not move the window.
      data-tauri-drag-region="false"
      style={{
        left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
        top: Math.max(8, Math.min(y, window.innerHeight - 280)),
        width,
        maxHeight: "calc(100vh - 20px)",
        overflowY: "auto",
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
  return typeof document !== "undefined" ? createPortal(menuEl, document.body) : menuEl;
}

function MenuItem({ label, keys, icon: Icon, onClick, disabled }: { label: string; keys?: string; icon?: typeof Plus; onClick: () => void; disabled?: boolean }) {
  return (
    <button className="menu-item v3-menu-item" role="menuitem" disabled={disabled} onClick={onClick}>
      {Icon ? <Icon size={14} /> : null}
      <span className="grow">{label}</span>
      {keys ? <span className="v3-keys-text">{keys}</span> : null}
    </button>
  );
}

export /** True when a file tab was explicitly detached from a closed space (`spaceKey === null`) to preserve unsaved edits. */
function isDetachedDirtyFileTab(t: ShellTab, dirtyMap: Readonly<Record<string, unknown>>): boolean {
  return !t.docHostId && tabLeaves(t).some((l) => l.content.kind === "file" && l.content.spaceKey === null && Boolean(dirtyMap[l.id]));
}

function visibleTabsWithDetachedDirty(
  tabs: ShellTab[], selectedSpace: string | null, lookup: (k: string) => Agent | undefined,
  spacesMap: Record<string, readonly SpaceInfo[]>, dirtyMap: Readonly<Record<string, unknown>>,
): ShellTab[] {
  const base = visibleTabsForSpace(tabs, selectedSpace, lookup, spacesMap);
  if (!selectedSpace) return base;
  const seen = new Set(base.map((t) => t.id));
  const closing = Object.values(spaceCloseStore.get().entries).filter((e) => e.phase === "closing");
  const isClosingDirty = (t: ShellTab) =>
    !t.docHostId &&
    closing.length > 0 &&
    tabLeaves(t).some((l) => {
      if (l.content.kind !== "file" || !dirtyMap[l.id] || !l.content.spaceKey) return false;
      const sep = l.content.spaceKey.indexOf("\u0000");
      if (sep <= 0) return false;
      const devId = l.content.spaceKey.slice(0, sep), spName = l.content.spaceKey.slice(sep + 1).trim();
      const hs = spacesMap[devId];
      return closing.some((e) => e.deviceId === devId && e.spaceName.trim() === spName && !(e.spaceId && Array.isArray(hs) && hs.some((sp) => sp?.id && sp.id !== e.spaceId && sp.name.trim() === spName)));
    });
  const extra = tabs.filter((t) => !seen.has(t.id) && (isDetachedDirtyFileTab(t, dirtyMap) || isClosingDirty(t)));
  return extra.length > 0 ? [...base, ...extra] : base;
}

function activeTabWithDetachedDirty(
  tabs: ShellTab[], rawActive: string | null, selectedSpace: string | null, activeBySpace: Record<string, string | null>,
  lookup: (k: string) => Agent | undefined, spacesMap: Record<string, readonly SpaceInfo[]>, dirtyMap: Readonly<Record<string, unknown>>,
): string | null {
  if (rawActive) {
    const rawTab = tabs.find((t) => t.id === rawActive);
    if (rawTab && isDetachedDirtyFileTab(rawTab, dirtyMap)) return rawActive;
  }
  return activeTabIdForSpace({ tabs, active: rawActive, selectedSpace, activeBySpace }, lookup, spacesMap) ?? tabs.find((t) => isDetachedDirtyFileTab(t, dirtyMap))?.id ?? null;
}

export const ShellTabs = memo(function ShellTabs({ onNewTerminal, onNewAgent, onNewSpace, padForLights }: { onNewTerminal: () => void; onNewAgent: () => void; onNewSpace?: () => void; padForLights: boolean }) {
  const toast = useToast();
  const tabs = shellStore.use((s) => s.tabs);
  const rawActive = shellStore.use((s) => s.active);
  const selectedSpace = shellStore.use((s) => s.selectedSpace);
  const activeBySpace = shellStore.use((s) => s.activeBySpace);
  const panel = shellStore.use((s) => s.panel);
  const browserHubOpen = shellStore.use((s) => s.browserHubOpen);
  const onlineHostIdsKey = liveStore.use((s) => {
    const ids: string[] = [];
    for (const d of Object.values(s.devices)) {
      if (d.kind === "host" && d.online) ids.push(d.id);
    }
    if (ids.length <= 1) return ids[0] ?? "";
    ids.sort();
    return ids.join(",");
  });
  const dirtyFilePanes = dirtyFilePanesStore.use((s) => s);
  const spaceCloseEntries = spaceCloseStore.use((s) => s.entries);
  const visibleAndActiveSig = liveStore.use((s) => {
    const byKey = getAgentByKeyIndex(s.agents);
    const lookup = (k: string) => byKey.get(k);
    const vis = visibleTabsWithDetachedDirty(tabs, selectedSpace, lookup, s.spaces, dirtyFilePanes);
    const act = activeTabWithDetachedDirty(tabs, rawActive, selectedSpace, activeBySpace, lookup, s.spaces, dirtyFilePanes);
    let sig = `${spaceCloseEntries.length}\u0002${act ?? ""}`;
    for (let i = 0; i < vis.length; i += 1) sig += "\u0001" + vis[i]!.id;
    return sig;
  });
  const portalItems = portalStore.use((s) => s.itemsByKey);
  const hubSpacesByHost = browserHubCacheStore.use((s) => s.spacesByHost);
  const hubPolledHosts = browserHubCacheStore.use((s) => s.polledHosts);
  const hubDeletedVersion = browserHubCacheStore.use((s) => s.deletedVersion ?? 0);
  const hubHandoffKey = browserHubCacheStore.use(selectBrowserHandoffKey);
  const nativeBrowserSpaces = useBrowserSpaces().spaces;
  const autoResumingKey = restoreCacheStore.use(selectAutoResumingKey);
  const onlineHostIds = useMemo(
    () => new Set(onlineHostIdsKey ? onlineHostIdsKey.split(",") : []),
    [onlineHostIdsKey],
  );
  const anyHostAutoResuming = useMemo(
    () => hasAutoResumingHostFromKey(autoResumingKey, onlineHostIds),
    [autoResumingKey, onlineHostIds],
  );
  const polledHostIds = useMemo(
    () => new Set(Object.keys(hubPolledHosts ?? {})),
    [hubPolledHosts],
  );
  const deletedSpaceKeys = useMemo(
    () => (hubDeletedVersion >= 0 ? getDeletedHubSpaceKeys() : getDeletedHubSpaceKeys()),
    [hubDeletedVersion],
  );
  const livePortalItemsMap = useMemo(() => {
    const out: Record<string, (typeof portalItems)[string]> = {};
    for (const [id, item] of Object.entries(portalItems)) {
      if (item.hostId && !onlineHostIds.has(item.hostId)) continue;
      if (item.aiBrowserSpaceId) {
        const key = `${item.hostId}:${item.aiBrowserSpaceId}`;
        if (deletedSpaceKeys.has(key)) continue;
        const hostAuthoritative = Boolean(
          !item.hostId ||
            polledHostIds.has(item.hostId) ||
            Object.prototype.hasOwnProperty.call(hubSpacesByHost, item.hostId),
        );
        const known = item.hostId ? (hubSpacesByHost[item.hostId] ?? []) : [];
        if (hostAuthoritative && !known.some((sp) => sp.id === item.aiBrowserSpaceId)) continue;
      }
      out[id] = item;
    }
    return out;
  }, [deletedSpaceKeys, hubSpacesByHost, onlineHostIds, polledHostIds, portalItems]);
  const filteredHandoffKey = useMemo(() => {
    if (!hubHandoffKey) return "";
    return hubHandoffKey
      .split("\u0001")
      .filter((k) => {
        if (!k || deletedSpaceKeys.has(k)) return false;
        const idx = k.indexOf(":");
        const hid = idx > 0 ? k.slice(0, idx) : "";
        return !hid || onlineHostIds.has(hid);
      })
      .join("\u0001");
  }, [deletedSpaceKeys, hubHandoffKey, onlineHostIds]);
  const browserAgentSpaces = useMemo(
    () => countBrowserAgentSpacesFromKey(livePortalItemsMap, filteredHandoffKey),
    [filteredHandoffKey, livePortalItemsMap],
  );
  const visibleNativeBrowserSpaces = useMemo(
    () =>
      native.browserSupported() ||
      nativeBrowserSpaces.some(
        (sp) => sp.id !== "default" || sp.tabs.some((t) => Boolean(t.url && t.url !== "about:blank")),
      )
        ? nativeBrowserSpaces
        : [],
    [nativeBrowserSpaces],
  );
  const browserTopbarSummary = useMemo(
    () =>
      countBrowserTopbarSummary(
        Object.values(portalItems) as unknown as Array<Record<string, unknown>>,
        hubSpacesByHost as unknown as Record<string, ReadonlyArray<Record<string, unknown>>>,
        visibleNativeBrowserSpaces as unknown as ReadonlyArray<Record<string, unknown>>,
        tabs,
        { onlineHostIds, deletedSpaceKeys, polledHostIds },
      ),
    [deletedSpaceKeys, hubSpacesByHost, onlineHostIds, polledHostIds, portalItems, tabs, visibleNativeBrowserSpaces],
  );
  const tuckedFloatingMode = floatingDockStore.use((dock): "" | "normal" | "urgent" => {
    const portals = Object.values(livePortalItemsMap);
    let tuckedCount = 0;
    let urgent = false;
    for (const it of portals) {
      if (!it.aiBrowserSpaceId && !it.computerUse) continue;
      const isAsst = isAssistantPortalAgentKey(it.agentKey);
      const key = isAsst ? ASSISTANT_CU_AGENT_KEY : it.agentKey || FLOATING_DOCK_WORKSPACE_KEY;
      const spaceKey = makeFloatingDockSpaceKey(
        it.hostId,
        it.aiBrowserSpaceId ?? it.computerUse?.sessionId ?? it.id,
      );
      if (
        dock.tuckedByAgent[key] ||
        (it.agentKey ? dock.tuckedByAgent[it.agentKey] : false) ||
        dock.tuckedByAgent[FLOATING_DOCK_WORKSPACE_KEY] ||
        isSpaceFloatingTucked(dock, spaceKey)
      ) {
        tuckedCount += 1;
        if ((it.computerUse?.ownership ?? it.aiBrowserOwnership) === "agentHandoff") urgent = true;
      }
    }
    return tuckedCount > 0 ? (urgent ? "urgent" : "normal") : "";
  });
  const browserRunningCount = Math.max(browserAgentSpaces.running, browserTopbarSummary.running);
  const browserHandoffCount = Math.max(browserAgentSpaces.handoff, browserTopbarSummary.handoff);
  const browserTotalCount = Math.max(browserTopbarSummary.totalSpaces, browserRunningCount);
  useEffect(() => {
    let portalSpaces = 0;
    for (const item of Object.values(livePortalItemsMap)) {
      if (item.aiBrowserSpaceId) portalSpaces += 1;
    }
    let hubCachedSpaces = 0;
    for (const [hid, list] of Object.entries(hubSpacesByHost)) {
      if (!onlineHostIds.has(hid)) continue;
      for (const sp of list) {
        if (!deletedSpaceKeys.has(`${hid}:${sp.id}`)) hubCachedSpaces += 1;
      }
    }
    logBadgeReconcile({
      totalSpaces: browserTotalCount,
      running: browserRunningCount,
      handoff: browserHandoffCount,
      totalPages: browserTopbarSummary.totalPages,
      portalSpaces,
      hubCachedSpaces,
      nativeSpaces: visibleNativeBrowserSpaces.length,
    });
  }, [
    browserHandoffCount,
    browserRunningCount,
    browserTopbarSummary.totalPages,
    browserTotalCount,
    deletedSpaceKeys,
    hubSpacesByHost,
    livePortalItemsMap,
    onlineHostIds,
    visibleNativeBrowserSpaces.length,
  ]);
  const browserRunningAriaLabel =
    browserHandoffCount > 0
      ? `共 ${browserTotalCount} 个浏览器空间，其中 ${browserRunningCount} 个由 AI 运行、${browserHandoffCount} 个待你处理`
      : `共 ${browserTotalCount} 个浏览器空间，其中 ${browserRunningCount} 个由 AI 在后台运行`;
  const browserRunningTitle =
    browserHandoffCount > 0
      ? `共 ${browserTotalCount} 个浏览器空间 · ${browserHandoffCount} 个待你处理，点击查看`
      : `共 ${browserTotalCount} 个浏览器空间 · ${browserRunningCount} 个由 AI 在后台运行，点击查看`;
  const homePage = useClientConfig().browser.homePage;
  const [menu, setMenu] = useState<{ x: number; y: number; tab: ShellTab } | null>(null);
  const [showMoveSpaces, setShowMoveSpaces] = useState(false);
  const [newMenu, setNewMenu] = useState<{ x: number; y: number } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; side: "before" | "after" } | null>(null);
  const [fileDropOver, setFileDropOver] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const wheelLockRef = useRef(0);
  const tabElsRef = useRef(new Map<string, HTMLDivElement>());
  const prevRectsRef = useRef(new Map<string, number>());
  const prevTabSpaceRef = useRef<string | null>(selectedSpace);
  const prevTabIdsRef = useRef<string[]>([]);
  const prevTabIdsKeyRef = useRef<string>("");
  const tabAnimsRef = useRef(new WeakMap<HTMLDivElement, Animation>());

  const { visibleTabs, active } = useMemo(() => {
    const live = visibleAndActiveSig ? liveStore.get() : liveStore.get();
    const byKey = getAgentByKeyIndex(live.agents);
    const lookup = (k: string) => byKey.get(k);
    return {
      visibleTabs: visibleTabsWithDetachedDirty(tabs, selectedSpace, lookup, live.spaces, dirtyFilePanes),
      active: activeTabWithDetachedDirty(tabs, rawActive, selectedSpace, activeBySpace, lookup, live.spaces, dirtyFilePanes),
    };
  }, [activeBySpace, dirtyFilePanes, rawActive, selectedSpace, spaceCloseEntries, tabs, visibleAndActiveSig]);

  const tabEnterCleanupRef = useRef<(() => void) | null>(null);
  const lastTailAppendedIdRef = useRef<string | null>(null);
  useEffect(() => () => {
    tabEnterCleanupRef.current?.();
    tabEnterCleanupRef.current = null;
  }, []);

  // Keep the active chip in view via container-local scrollLeft (never scrollIntoView walking ancestors).
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let revealRaf = 0;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const revealActive = () => {
      const activeEl = active ? tabElsRef.current.get(active) : scroller.querySelector<HTMLElement>(".v3-tab.active");
      if (!activeEl) return;
      const chipLeft = activeEl.offsetLeft;
      const chipRight = chipLeft + activeEl.offsetWidth;
      const viewLeft = scroller.scrollLeft;
      const viewRight = viewLeft + scroller.clientWidth;
      const smoothTail = Boolean(active && lastTailAppendedIdRef.current === active && !reduced);
      if (chipLeft < viewLeft) {
        if (smoothTail && typeof scroller.scrollTo === "function") {
          scroller.scrollTo({ left: chipLeft, behavior: "smooth" });
        } else {
          scroller.scrollLeft = chipLeft;
        }
      } else if (chipRight > viewRight) {
        const nextLeft = Math.max(0, chipRight - scroller.clientWidth);
        if (smoothTail && typeof scroller.scrollTo === "function") {
          scroller.scrollTo({ left: nextLeft, behavior: "smooth" });
        } else {
          scroller.scrollLeft = nextLeft;
        }
      }
    };
    revealRaf = requestAnimationFrame(() => {
      revealRaf = 0;
      revealActive();
    });
    if (typeof ResizeObserver === "undefined") {
      return () => {
        if (revealRaf) cancelAnimationFrame(revealRaf);
      };
    }
    let roRaf = 0;
    const ro = new ResizeObserver(() => {
      if (roRaf) cancelAnimationFrame(roRaf);
      roRaf = requestAnimationFrame(() => {
        roRaf = 0;
        revealActive();
      });
    });
    ro.observe(scroller);
    return () => {
      if (revealRaf) cancelAnimationFrame(revealRaf);
      if (roRaf) cancelAnimationFrame(roRaf);
      ro.disconnect();
    };
  }, [active, visibleTabs.length]);

  useEffect(() => {
    reportCloseError = (msg) => toast(msg, true);
    return () => {
      reportCloseError = () => {};
    };
  }, [toast]);

  // Smooth FLIP slide animation only when intra-space chips actually shift (skips Cmd+T tail-append & huge strips).
  useLayoutEffect(() => {
    const nextTabIds = visibleTabs.map((t) => t.id);
    const nextTabIdsKey = nextTabIds.join("\u0001");
    const prevTabIds = prevTabIdsRef.current;
    const sameSpace = prevTabSpaceRef.current === selectedSpace;
    const idsChanged = prevTabIdsKeyRef.current !== "" && nextTabIdsKey !== prevTabIdsKeyRef.current;
    prevTabSpaceRef.current = selectedSpace;
    prevTabIdsRef.current = nextTabIds;
    prevTabIdsKeyRef.current = nextTabIdsKey;

    const reduced = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const tailAppendedId = sameSpace && idsChanged ? detectTailAppendedTabId(prevTabIds, nextTabIds) : null;
    lastTailAppendedIdRef.current = tailAppendedId;
    if (tailAppendedId && !reduced) {
      tabEnterCleanupRef.current?.();
      tabEnterCleanupRef.current = null;
      const addedEl = tabElsRef.current.get(tailAppendedId);
      if (addedEl) {
        addedEl.classList.remove("is-tail-entering");
        // Single-element rightward grow animation from the right edge of the last tab (zero O(N) DOM reads).
        addedEl.classList.add("is-tail-entering");
        let done = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (done) return;
          done = true;
          addedEl.classList.remove("is-tail-entering");
          addedEl.removeEventListener("animationend", finish);
          if (fallbackTimer !== null) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          if (tabEnterCleanupRef.current === finish) tabEnterCleanupRef.current = null;
        };
        fallbackTimer = setTimeout(finish, 260);
        addedEl.addEventListener("animationend", finish, { once: true });
        tabEnterCleanupRef.current = finish;
      }
    }
    const skipFlip = shouldSkipTabStripFlip(prevTabIds, nextTabIds);
    const shouldAnimate = !reduced && sameSpace && idsChanged && !skipFlip && prevRectsRef.current.size > 0;
    if (!shouldAnimate) {
      if (idsChanged || !sameSpace || prevRectsRef.current.size === 0) {
        const raf = requestAnimationFrame(() => {
          if (visibleTabs.length > TAB_FLIP_MAX_ANIMATED_TABS) {
            prevRectsRef.current = new Map();
            return;
          }
          const nextRects = new Map<string, number>();
          for (const t of visibleTabs) {
            const el = tabElsRef.current.get(t.id);
            if (el) nextRects.set(t.id, el.getBoundingClientRect().left);
          }
          prevRectsRef.current = nextRects;
        });
        return () => cancelAnimationFrame(raf);
      }
      return;
    }

    const scroller = scrollRef.current;
    const stripRect = scroller ? scroller.getBoundingClientRect() : null;
    const nextRects = new Map<string, number>();
    for (const t of visibleTabs) {
      const el = tabElsRef.current.get(t.id);
      if (!el) continue;
      tabAnimsRef.current.get(el)?.cancel();
      tabAnimsRef.current.delete(el);
      nextRects.set(t.id, el.getBoundingClientRect().left);
    }
    for (const t of visibleTabs) {
      const el = tabElsRef.current.get(t.id);
      const prevLeft = prevRectsRef.current.get(t.id);
      const nextLeft = nextRects.get(t.id);
      if (!el || prevLeft === undefined || nextLeft === undefined) continue;
      if (stripRect && (nextLeft > stripRect.right + 220 || nextLeft + 220 < stripRect.left)) continue;
      const dx = prevLeft - nextLeft;
      if (Math.abs(dx) < 1 || typeof el.animate !== "function") continue;
      const anim = el.animate(
        [{ transform: `translateX(${dx}px)` }, { transform: "translateX(0px)" }],
        { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );
      tabAnimsRef.current.set(el, anim);
      anim.onfinish = () => {
        if (tabAnimsRef.current.get(el) === anim) tabAnimsRef.current.delete(el);
      };
    }
    prevRectsRef.current = nextRects;
  }, [selectedSpace, visibleTabs]);

  const [toolboxOpen, setToolboxOpen] = useState(false);
  const [toolboxExpandedBar, setToolboxExpandedBar] = useState<boolean>(() => {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem("herdr-pocket-topbar-expanded-v1") === "1";
    } catch {
      return false;
    }
  });
  const toolboxTriggerRef = useRef<HTMLButtonElement>(null);
  const toolboxMenuRef = useRef<HTMLDivElement>(null);
  const [toolboxCoords, setToolboxCoords] = useState<{ right: number; top: number } | null>(null);
  const returnToAssistantFromAgent = shellStore.use((s) => s.returnToAssistantFromAgent);
  const workbenchMode = shellStore.use((s) => s.workbenchMode);
  const taskBoardCount = taskBoardStore.use((s) => s.tasks.filter((t) => t.status !== "done").length);
  const hasTasksTabActive = workbenchMode === "tasks";
  useEffect(() => { if (workbenchMode !== "work") setToolboxOpen(false); }, [workbenchMode]);

  useEffect(() => {
    if (!toolboxOpen) return;
    const syncPos = () => {
      const r = toolboxTriggerRef.current?.getBoundingClientRect();
      if (!r) return;
      setToolboxCoords({
        right: Math.max(8, Math.round(window.innerWidth - r.right)),
        top: Math.round(r.bottom + 6),
      });
    };
    syncPos();
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (toolboxTriggerRef.current?.contains(target) || toolboxMenuRef.current?.contains(target)) return;
      setToolboxOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setToolboxOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", syncPos);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", syncPos);
    };
  }, [toolboxOpen]);

  const toggleToolboxExpandedPref = () => {
    const next = !toolboxExpandedBar;
    setToolboxExpandedBar(next);
    setToolboxOpen(false);
    try {
      localStorage.setItem("herdr-pocket-topbar-expanded-v1", next ? "1" : "0");
    } catch {
      // ignore
    }
  };

  const panelBtn = (
    id: PanelId,
    label: string,
    Icon: typeof Plus,
    keys?: string,
    hintCorner: "bottom" | "bottom-right" = "bottom",
  ) => (
    <PocketHintButton
      className={`v3-panel-btn has-hint${panel === id ? " on" : ""}`}
      aria-pressed={panel === id}
      tooltip={`${panel === id ? "收起" : "打开"}${label}面板${keys ? `（${keys}）` : ""}`}
      onClick={() => togglePanel(id)}
    >
      <Icon size={14} />
      <span>{label}</span>
      {keys ? <SpatialHint text={keys} corner={hintCorner} /> : null}
    </PocketHintButton>
  );

  const registerTabRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) tabElsRef.current.set(id, el);
    else tabElsRef.current.delete(id);
  }, []);

  const handleStartRename = useCallback((id: string) => setRenamingId(id), []);
  const handleCommitRename = useCallback((id: string, nextName: string) => {
    setRenamingId(null);
    renameShellTab(id, nextName);
  }, []);
  const handleCancelRename = useCallback(() => setRenamingId(null), []);
  const handleTabMenu = useCallback((e: ReactMouseEvent, tab: ShellTab) => {
    e.preventDefault();
    setShowMoveSpaces(false);
    setMenu({ x: e.clientX, y: e.clientY, tab });
  }, []);

  const draggingIdRef = useRef(draggingId);
  draggingIdRef.current = draggingId;
  const visibleTabsRef = useRef(visibleTabs);
  visibleTabsRef.current = visibleTabs;
  const dropTargetRef = useRef(dropTarget);
  dropTargetRef.current = dropTarget;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const selectedSpaceRef = useRef(selectedSpace);
  selectedSpaceRef.current = selectedSpace;

  const onDragStartTab = useCallback((e: ReactDragEvent<HTMLDivElement>, id: string) => {
    if ((e.target as HTMLElement | null)?.closest(".v3-tab-x")) {
      e.preventDefault();
      logAction("ui", "ui.tab.close_drag_blocked", { tabId: id });
      return;
    }
    setDraggingId(id);
    startTabDrag(e, id);
  }, []);

  const onDragEndTab = useCallback(() => {
    setDraggingId(null);
    setDropTarget(null);
    endTabDrag();
  }, []);

  const onDragOverTab = useCallback((e: ReactDragEvent<HTMLDivElement>, id: string) => {
    if (hasWorkspaceDrag(e)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setFileDropOver(true);
      return;
    }
    if (!hasTabDrag(e) && !hasPanelDrag(e) && !hasPaneDrag(e)) return;
    if (id === draggingIdRef.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const rect = e.currentTarget.getBoundingClientRect();
    const side: "before" | "after" = e.clientX - rect.left < rect.width / 2 ? "before" : "after";
    setDropTarget((prev) => (prev?.id === id && prev.side === side ? prev : { id, side }));
  }, []);

  const handleDropAt = useCallback((e: ReactDragEvent<HTMLDivElement>, targetTabId?: string, side?: "before" | "after") => {
    const curTabs = tabsRef.current;
    const curVisible = visibleTabsRef.current;
    const curSpace = selectedSpaceRef.current;
    setFileDropOver(false);
    const paneItem = readPaneDrag(e);
    if (paneItem) {
      e.preventDefault();
      e.stopPropagation();
      endPaneDrag();
      setDropTarget(null);
      let insertBeforeTabId: string | undefined;
      if (targetTabId && side) {
        const idx = curTabs.findIndex((t) => t.id === targetTabId);
        if (idx >= 0) {
          insertBeforeTabId = side === "before" ? targetTabId : curTabs[idx + 1]?.id;
        }
      }
      detachPaneToTab(paneItem.tabId, paneItem.paneId, { insertBeforeTabId });
      return;
    }

    const wsItem = readWorkspaceDrag(e);
    if (wsItem) {
      e.preventDefault();
      e.stopPropagation();
      endWorkspaceDrag();
      if (wsItem.kind === "file") {
        openFileTab(wsItem.agentKey, wsItem.relPath, wsItem.name, { absPath: wsItem.absPath, spaceKey: curSpace });
      } else {
        toast("拖入文件可直接打开标签，文件夹请拖入对话输入框引用");
      }
      return;
    }

    const panelItem = readPanelDrag(e);
    if (panelItem) {
      e.preventDefault();
      e.stopPropagation();
      endPanelDrag();
      setDropTarget(null);
      let insertBeforeId: string | undefined;
      if (targetTabId && side) {
        const idx = curTabs.findIndex((t) => t.id === targetTabId);
        if (idx >= 0) {
          insertBeforeId = side === "before" ? targetTabId : curTabs[idx + 1]?.id;
        }
      }
      if (panelItem.kind === "browser") {
        openWebTab(panelItem.url, panelItem.title, {
          spaceKey: panelItem.spaceKey ?? curSpace,
          insertBeforeId,
        });
      } else if (panelItem.kind === "agent") {
        openAgentTab(panelItem.agentKey);
        if (targetTabId && side) {
          moveTabRelative(`a:${panelItem.agentKey}`, targetTabId, side);
        }
      }
      return;
    }

    const fromId = readTabDrag(e) ?? draggingIdRef.current;
    if (!fromId) return;
    e.preventDefault();
    e.stopPropagation();
    if (targetTabId && side) {
      moveTabRelative(fromId, targetTabId, side);
    } else if (curVisible.length > 0) {
      moveTabRelative(fromId, curVisible[curVisible.length - 1]!.id, "after");
    } else {
      moveTab(fromId, curTabs.length - 1);
    }
    onDragEndTab();
  }, [onDragEndTab, toast]);

  const onDropTab = useCallback((e: ReactDragEvent<HTMLDivElement>, targetIdx: number) => {
    const target = visibleTabsRef.current[targetIdx];
    const curDrop = dropTargetRef.current;
    const side = target && curDrop?.id === target.id ? curDrop.side : "before";
    handleDropAt(e, target?.id, side);
  }, [handleDropAt]);

  const openPickedLocalFile = async () => {
    const path = await native.pickFile();
    if (!path) return;
    const title = path.split(/[\\/]/).pop() || path;
    openFileTab("local", path, title, { absPath: path, spaceKey: selectedSpace });
  };

  return (
    <div
      className={`v3-tabs${padForLights ? " lights" : ""}${fileDropOver ? " drop-over" : ""}`}
      data-tauri-drag-region="deep"
      onDragOver={(e) => {
        if (hasWorkspaceDrag(e)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setFileDropOver(true);
        } else if (hasTabDrag(e) || hasPanelDrag(e) || hasPaneDrag(e)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFileDropOver(false);
          setDropTarget(null);
        }
      }}
      onDrop={(e) => handleDropAt(e)}
    >
      <div
        ref={scrollRef}
        className="v3-tab-scroll"
        role="tablist"
        aria-label="标签"
        data-tauri-drag-region="false"
        onWheel={(e) => {
          if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
            e.currentTarget.scrollLeft += e.deltaX;
            return;
          }
          if (Math.abs(e.deltaY) >= 4 && visibleTabs.length > 1) {
            const nowMs = Date.now();
            if (nowMs - wheelLockRef.current < 160) return;
            wheelLockRef.current = nowMs;
            cycleTab(e.deltaY > 0 ? 1 : -1, visibleTabs);
          }
        }}
      >
        {visibleTabs.map((t, i) => (
          <TabChip
            key={t.id}
            tab={t}
            index={i}
            total={visibleTabs.length}
            active={t.id === active}
            hasSpaceFilter={Boolean(selectedSpace)}
            isRenaming={renamingId === t.id}
            isDragging={draggingId === t.id}
            dropSide={dropTarget?.id === t.id ? dropTarget.side : null}
            registerTabRef={registerTabRef}
            onStartRename={handleStartRename}
            onCommitRename={handleCommitRename}
            onCancelRename={handleCancelRename}
            onDragStartTab={onDragStartTab}
            onDragEndTab={onDragEndTab}
            onDragOverTab={onDragOverTab}
            onDropTab={onDropTab}
            onMenu={handleTabMenu}
          />
        ))}
      </div>
      <div className="v3-tabs-new-group" data-tour="tabs-new-group" style={{ display: "inline-flex", alignItems: "center", gap: 2, flex: "none" }}>
        <button
          className="v3-icon-btn has-hint"
          aria-label="新建终端"
          title={`新建终端（${shortcutText("newAgent")}）· 右键查看更多`}
          onClick={onNewTerminal}
          onContextMenu={(e) => {
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            setNewMenu({ x: r.left, y: r.bottom + 4 });
          }}
        >
          <Plus size={16} />
          <SpatialHint text={shortcutText("newAgent")} corner="center" />
        </button>
        <button
          className="v3-icon-btn small"
          aria-label="更多新建选项"
          title="新建终端、Agent、网页或文件…"
          data-tour="tabs-new-dropdown-btn"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setNewMenu(newMenu ? null : { x: r.left, y: r.bottom + 4 });
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <ChevronDown size={13} />
        </button>
      </div>
      <div className="v3-tabs-drag-gap" aria-hidden="true" />
      <div className="v3-tabs-right" data-tour="tabs-right-panels">
        {tuckedFloatingMode ? (
          <button
            type="button"
            className={`v3-panel-btn v3-asst-pip-restore${tuckedFloatingMode === "urgent" ? " is-urgent" : ""}`}
            data-testid="workbench-pip-restore-btn"
            title="一键展开已收起的悬浮窗"
            aria-label={tuckedFloatingMode === "urgent" ? "展开等你接管悬浮窗" : "展开悬浮窗"}
            onClick={() => expandAll()}
          >
            <span className="v3-asst-pip-restore-dot" aria-hidden="true" />
            <span>{tuckedFloatingMode === "urgent" ? "等你接管 · 展开浮窗" : "展开浮窗"}</span>
          </button>
        ) : null}
        {returnToAssistantFromAgent ? (
          <button
            type="button"
            className="v3-panel-btn v3-return-asst-pill"
            data-testid="return-assistant-mode-pill"
            title="回到纯助理模式继续与小羊对话"
            onClick={() => {
              dismissAssistantReturnHint();
              setWorkbenchMode("assistant");
            }}
          >
            <ArrowLeft size={12.5} />
            <span>返回助理</span>
          </button>
        ) : null}
        {toolboxExpandedBar ? (
          <>
            <PocketHintButton
              type="button"
              className={`v3-panel-btn${hasTasksTabActive ? " on" : ""}`}
              tooltip="打开任务"
              onClick={() => openTasksPage()}
            >
              <Calendar size={14} />
              <span>任务</span>
              {taskBoardCount > 0 ? <span className="v3-toolbox-mini-count mono num">{taskBoardCount}</span> : null}
            </PocketHintButton>
            {panelBtn("files", "文件", FolderTree, shortcutText("togglePanel"))}
            {panelBtn("git", "Git", GitBranch, shortcutText("toggleGit"))}
            <PocketHintButton
              type="button"
              className={`v3-panel-btn has-hint${browserHubOpen ? " on" : ""}`}
              aria-pressed={browserHubOpen}
              tooltip={`${browserHubOpen ? "关闭" : "打开"}浏览器空间（${shortcutText("toggleBrowser")}）${browserRunningCount ? ` · ${browserRunningTitle}` : ""}`}
              onClick={() => toggleBrowserHub()}
            >
              <Globe size={14} />
              <span>浏览器</span>
              {browserRunningCount > 0 ? (
                <span
                  className={`bhub-nav-badge${browserHandoffCount > 0 ? "" : " is-running"}`}
                  aria-label={browserRunningAriaLabel}
                >
                  <span className="bhub-nav-pulse" aria-hidden="true" />
                  {browserTotalCount}
                </span>
              ) : browserTotalCount > 0 ? (
                <span
                  className="bhub-nav-badge is-neutral"
                  aria-label={`当前已打开 ${browserTotalCount} 个浏览器空间（共 ${browserTopbarSummary.totalPages} 个标签页）`}
                >
                  {browserTotalCount}
                </span>
              ) : null}
              <SpatialHint text={shortcutText("toggleBrowser")} corner="bottom" />
            </PocketHintButton>
            {panelBtn("assistant", "小羊", Sparkles, shortcutText("assistant"), "bottom-right")}
            <button
              type="button"
              className="v3-icon-btn small"
              title="收敛右上角工具栏为单入口"
              aria-label="收敛右上角工具栏"
              onClick={toggleToolboxExpandedPref}
            >
              <Minimize2 size={12.5} />
            </button>
          </>
        ) : (() => {
          const activeLabel =
            panel === "files"
              ? "文件"
              : panel === "git"
                ? "Git"
                : panel === "assistant"
                  ? "小羊"
                  : browserHubOpen
                    ? "浏览器"
                    : hasTasksTabActive
                      ? "任务"
                      : "工具";
          const ActiveIcon =
            panel === "files"
              ? FolderTree
              : panel === "git"
                ? GitBranch
                : panel === "assistant"
                  ? Sparkles
                  : browserHubOpen
                    ? Globe
                    : hasTasksTabActive
                      ? Calendar
                      : PanelRight;
          const isAnyActive = Boolean(panel || browserHubOpen || hasTasksTabActive);
          return (
            <button
              ref={toolboxTriggerRef}
              type="button"
              className={`v3-toolbox-trigger${toolboxOpen ? " is-open" : ""}${isAnyActive ? " is-active" : ""}`}
              data-testid="topbar-toolbox-trigger"
              aria-haspopup="menu"
              aria-expanded={toolboxOpen}
              title="工具抽屉（任务 / 文件 / Git / 浏览器 / 小羊助理）"
              onClick={() => setToolboxOpen((v) => !v)}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <ActiveIcon size={13.5} />
              <span>{activeLabel}</span>
              <ChevronDown size={11.5} className={`v3-toolbox-chev${toolboxOpen ? " is-open" : ""}`} />
            </button>
          );
        })()}
      </div>

      {shouldShowWorkbenchToolboxDrawer({ toolboxOpen, workbenchMode }) && toolboxCoords && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={toolboxMenuRef}
              className="v3-toolbox-menu"
              role="menu"
              data-testid="topbar-toolbox-menu"
              data-tauri-drag-region="false"
              style={{ right: toolboxCoords.right, top: toolboxCoords.top }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div className="v3-toolbox-sec-hd">工作台工具</div>
              <button
                type="button"
                role="menuitem"
                className={`v3-toolbox-item${hasTasksTabActive ? " is-on" : ""}`}
                data-testid="toolbox-item-tasks"
                style={{ "--tb-i": 0 } as React.CSSProperties}
                onClick={() => {
                  setToolboxOpen(false);
                  openTasksPage();
                }}
              >
                <span className="v3-toolbox-ic"><Calendar size={14} /></span>
                <span className="v3-toolbox-txt">
                  <strong>任务</strong>
                  <small>月历视图 · 排期 · 云端执行追溯</small>
                </span>
                {taskBoardCount > 0 ? <span className="v3-toolbox-pill mono num">{taskBoardCount}</span> : null}
              </button>
              <button
                type="button"
                role="menuitem"
                className={`v3-toolbox-item${panel === "files" ? " is-on" : ""}`}
                data-testid="toolbox-item-files"
                style={{ "--tb-i": 1 } as React.CSSProperties}
                onClick={() => {
                  setToolboxOpen(false);
                  togglePanel("files");
                }}
              >
                <span className="v3-toolbox-ic"><FolderTree size={14} /></span>
                <span className="v3-toolbox-txt">
                  <strong>工作区文件</strong>
                  <small>浏览与预览代码文件</small>
                </span>
                <span className="v3-keys-text">{shortcutText("togglePanel")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={`v3-toolbox-item${panel === "git" ? " is-on" : ""}`}
                data-testid="toolbox-item-git"
                style={{ "--tb-i": 2 } as React.CSSProperties}
                onClick={() => {
                  setToolboxOpen(false);
                  togglePanel("git");
                }}
              >
                <span className="v3-toolbox-ic"><GitBranch size={14} /></span>
                <span className="v3-toolbox-txt">
                  <strong>Git 变更</strong>
                  <small>Diff 审核与提交</small>
                </span>
                <span className="v3-keys-text">{shortcutText("toggleGit")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={`v3-toolbox-item${browserHubOpen ? " is-on" : ""}`}
                data-testid="toolbox-item-browser"
                style={{ "--tb-i": 3 } as React.CSSProperties}
                onClick={() => {
                  setToolboxOpen(false);
                  toggleBrowserHub();
                }}
              >
                <span className="v3-toolbox-ic"><Globe size={14} /></span>
                <span className="v3-toolbox-txt">
                  <strong>浏览器空间</strong>
                  <small>原生与 AI 浏览器标签</small>
                </span>
                {browserTotalCount > 0 ? (
                  <span className={`v3-toolbox-pill mono num${browserRunningCount > 0 ? " is-live" : ""}`}>
                    {browserTotalCount}
                  </span>
                ) : (
                  <span className="v3-keys-text">{shortcutText("toggleBrowser")}</span>
                )}
              </button>
              <button
                type="button"
                role="menuitem"
                className={`v3-toolbox-item${panel === "assistant" ? " is-on" : ""}`}
                data-testid="toolbox-item-assistant"
                style={{ "--tb-i": 4 } as React.CSSProperties}
                onClick={() => {
                  setToolboxOpen(false);
                  togglePanel("assistant");
                }}
              >
                <span className="v3-toolbox-ic"><Sparkles size={14} /></span>
                <span className="v3-toolbox-txt">
                  <strong>小羊助理</strong>
                  <small>侧栏对话 · 模型/Agent 双驱动</small>
                </span>
                <span className="v3-keys-text">{shortcutText("assistant")}</span>
              </button>
              <div className="v3-toolbox-foot">
                <button
                  type="button"
                  className="v3-toolbox-foot-btn"
                  onClick={() => {
                    setToolboxOpen(false);
                    setWorkbenchMode("assistant");
                  }}
                >
                  <Sparkles size={11.5} />
                  <span>进入纯助理模式</span>
                </button>
                <button
                  type="button"
                  className="v3-toolbox-foot-btn"
                  onClick={toggleToolboxExpandedPref}
                >
                  <Maximize2 size={11.5} />
                  <span>平铺按钮</span>
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}

      {newMenu ? (
        <Popup x={newMenu.x} y={newMenu.y} onClose={() => setNewMenu(null)} dataTour="tabs-new-popup" telemetrySurface="popover:new-tab">
          <MenuItem label="新建终端" icon={Terminal} keys={shortcutText("newAgent")} onClick={() => (setNewMenu(null), onNewTerminal())} />
          <MenuItem label="新建 Agent…" icon={Plus} keys={shortcutText("newAgentDialog")} onClick={() => (setNewMenu(null), onNewAgent())} />
          {onNewSpace ? <MenuItem label="新建空间…" icon={Layers} keys={shortcutText("newSpace")} onClick={() => (setNewMenu(null), onNewSpace())} /> : null}
          <MenuItem label="打开任务" icon={Calendar} onClick={() => (setNewMenu(null), openTasksPage())} />
          <MenuItem
            label={anyHostAutoResuming ? "历史会话归档（自动恢复中…）" : "历史会话归档…"}
            icon={RotateCcw}
            onClick={() => (setNewMenu(null), openRecoveryModal())}
          />

          <MenuItem
            label="浏览器空间总览…"
            icon={LayoutGrid}
            keys={shortcutText("toggleBrowser")}
            onClick={() => {
              setNewMenu(null);
              openBrowserHub();
            }}
          />
          <MenuItem label="新建原生网页标签" icon={Globe} onClick={() => (setNewMenu(null), openWebTab(homePage || "about:blank", undefined, { spaceKey: selectedSpace }))} />
          {native.available() ? (
            <MenuItem label="打开本地文件…" icon={FolderOpen} onClick={() => { setNewMenu(null); void openPickedLocalFile(); }} />
          ) : null}
          <MenuItem label="浏览工作区文件" icon={FolderTree} onClick={() => (setNewMenu(null), showPanel("files"))} />
        </Popup>
      ) : null}
      {menu ? (() => {
        const liveNow = liveStore.get();
        const menuAgentsMap = liveNow.agents;
        const menuDevices = liveNow.devices;
        const menuSpacesMap = liveNow.spaces;
        const agentByKey = getAgentByKeyIndex(menuAgentsMap);
        const menuFocused = focusedLeafOfTab(menu.tab).content;
        const menuLeaves = tabLeaves(menu.tab);
        const menuFileLeaf = menuFocused.kind === "file" ? menuFocused : menuLeaves.find((l) => l.content.kind === "file")?.content;
        const menuFileAgent = menuFileLeaf && menuFileLeaf.kind === "file" ? agentByKey.get(menuFileLeaf.agentKey) : undefined;
        const menuPlatform = detectPlatform();
        const menuLocalHostId = localHostIdStore.get();
        const canMenuFileLocal = Boolean(
          menuFileLeaf &&
            menuFileLeaf.kind === "file" &&
            canActOnLocalFile({
              nativeAvailable: native.available(),
              agentDeviceId: menuFileAgent?.deviceId,
              agentCwd: menuFileAgent?.cwd,
              localHostId: menuLocalHostId,
              path: menuFileLeaf.path,
              absPath: menuFileLeaf.absPath,
            }),
        );
        const isLive = menuLeaves.some((l) => l.content.kind === "agent" && isLiveTerminalAgent(agentByKey.get(l.content.agentKey)));
        const idx = visibleTabs.findIndex((t) => t.id === menu.tab.id);
        const otherTabs = visibleTabs.filter((t) => t.id !== menu.tab.id);
        const rightTabs = idx >= 0 ? visibleTabs.slice(idx + 1) : [];
        const canMergeIntoActive = Boolean(active && menu.tab.id !== active && visibleTabs.some((t) => t.id === active));
        const isMultiPane = menuLeaves.length > 1;
        const aiLeaf =
          menuFocused.kind === "ai-browser" || menuFocused.kind === "web"
            ? menuFocused
            : (menuLeaves.find((l) => l.content.kind === "ai-browser" || l.content.kind === "web")?.content ?? null);
        const isAiBrowserTab = Boolean(aiLeaf && (aiLeaf.kind === "ai-browser" || aiLeaf.kind === "web"));
        const isGlobalAiTab = Boolean(
          aiLeaf && (aiLeaf.kind === "ai-browser" || aiLeaf.kind === "web") && aiLeaf.globalPinned,
        );
        const currentAiSpaceKey =
          aiLeaf && (aiLeaf.kind === "ai-browser" || aiLeaf.kind === "web") ? (aiLeaf.spaceKey ?? null) : null;
        const allAvailableSpaces = isAiBrowserTab
          ? (() => {
              const allAgentsList = allAgents(menuAgentsMap);
              const hostIds = new Set<string>([
                ...Object.values(menuDevices)
                  .filter((d) => d.kind === "host")
                  .map((d) => d.id),
                ...allAgentsList.map((a) => a.deviceId),
              ]);
              const sortedHosts = [...hostIds].sort(
                (a, b) =>
                  Number(a === menuLocalHostId) === Number(b === menuLocalHostId)
                    ? Number(Boolean(menuDevices[b]?.online)) - Number(Boolean(menuDevices[a]?.online)) ||
                      (menuDevices[a]?.name ?? a).localeCompare(menuDevices[b]?.name ?? b)
                    : Number(b === menuLocalHostId) - Number(a === menuLocalHostId),
              );
              const multi = sortedHosts.length > 1;
              return sortedHosts.flatMap((hid) =>
                buildHostSpaces(hid, menuSpacesMap[hid], allAgentsList, menuDevices).map((sp) => ({
                  id: sp.id,
                  name: sp.name,
                  hostName: multi ? (menuDevices[hid]?.name ?? hid) : "",
                })),
              );
            })()
          : [];
        const splitAiTab = (direction: "right" | "down") => {
          const target = menu.tab;
          setMenu(null);
          if (canMergeIntoActive && active) {
            mergeTabIntoSplit(target.id, active, null, direction);
            return;
          }
          const peerAgentTab = visibleTabs.find((t) => t.id !== target.id && t.kind === "agent");
          if (peerAgentTab) {
            mergeTabIntoSplit(peerAgentTab.id, target.id, null, direction);
            return;
          }
          const partnerKey = pickSplitPartnerAgentKey(
            shellStore.get().tabs,
            selectedSpace,
            allAgents(liveStore.get().agents),
            liveStore.get().spaces,
            target.id,
          );
          if (partnerKey) {
            splitTabPane(target.id, null, direction, { kind: "agent", agentKey: partnerKey });
            return;
          }
          toast("当前空间暂无可并排的 Agent，可直接拖动其他标签到此窗格分屏");
        };
        return (
          <Popup
            x={menu.x}
            y={menu.y}
            onClose={() => {
              setMenu(null);
              setShowMoveSpaces(false);
            }}
            width={244}
            telemetrySurface="popover:tab-menu"
          >
            {isAiBrowserTab ? (
              <>
                <MenuItem
                  label="打开浏览器空间总览"
                  icon={LayoutGrid}
                  onClick={() => {
                    setMenu(null);
                    openBrowserHub();
                  }}
                />
                <MenuItem
                  label="向右分屏"
                  icon={Columns2}
                  onClick={() => splitAiTab("right")}
                />
                <MenuItem
                  label="向下分屏"
                  icon={Rows2}
                  onClick={() => splitAiTab("down")}
                />
                <MenuItem
                  label={isGlobalAiTab ? "仅当前空间显示" : "全局固定（所有空间可见）"}
                  icon={isGlobalAiTab ? PinOff : Pin}
                  disabled={isGlobalAiTab && !selectedSpace}
                  onClick={() => {
                    const targetId = menu.tab.id;
                    const nextScope = isGlobalAiTab ? selectedSpace : null;
                    setMenu(null);
                    moveTabToSpace(targetId, nextScope);
                    toast(nextScope === null ? "已全局固定，所有空间均可见" : "已设为仅当前空间显示");
                  }}
                />
                <button
                  type="button"
                  className="menu-item v3-menu-item"
                  role="menuitem"
                  aria-expanded={showMoveSpaces}
                  disabled={allAvailableSpaces.length === 0}
                  onClick={() => setShowMoveSpaces((v) => !v)}
                >
                  <FolderInput size={14} />
                  <span className="grow">移动到空间</span>
                  <ChevronRight
                    size={13}
                    style={{
                      transform: showMoveSpaces ? "rotate(90deg)" : undefined,
                      transition: "transform 120ms ease",
                    }}
                  />
                </button>
                {showMoveSpaces && allAvailableSpaces.length > 0 ? (
                  <div className="bhub-menu-space-list" role="group" aria-label="选择目标空间">
                    {allAvailableSpaces.map((sp) => (
                      <button
                        key={sp.id}
                        type="button"
                        className={`bhub-menu-space-item${currentAiSpaceKey === sp.id ? " is-current" : ""}`}
                        onClick={() => {
                          const targetId = menu.tab.id;
                          setMenu(null);
                          setShowMoveSpaces(false);
                          moveTabToSpace(targetId, sp.id);
                          toast(`已移至空间「${sp.name}」`);
                        }}
                      >
                        <span className="truncate grow">{sp.name}</span>
                        {sp.hostName ? <span className="bhub-menu-space-host">{sp.hostName}</span> : null}
                      </button>
                    ))}
                  </div>
                ) : null}
                <div className="menu-sep" />
              </>
            ) : null}
            <MenuItem
              label={isLive ? "关闭并结束" : "关闭"}
              icon={X}
              keys={shortcutText(isMultiPane ? "closeWholeTab" : "closeTab")}
              onClick={() => {
                const target = menu.tab;
                setMenu(null);
                requestCloseShellTab(target);
              }}
            />
            {isLive ? (
              <MenuItem
                label="仅从标签栏收起"
                icon={EyeOff}
                onClick={() => {
                  const target = menu.tab;
                  setMenu(null);
                  requestHideShellTab(target);
                }}
              />
            ) : null}
            <MenuItem
              label="重命名标签"
              icon={Pencil}
              onClick={() => {
                const id = menu.tab.id;
                setMenu(null);
                setRenamingId(id);
              }}
            />
            {canMenuFileLocal && menuFileLeaf && menuFileLeaf.kind === "file" ? (
              <>
                <div className="menu-sep" />
                <MenuItem
                  label="用内置浏览器打开"
                  icon={Globe}
                  onClick={() => {
                    const target = menuFileLeaf;
                    const ag = menuFileAgent;
                    setMenu(null);
                    void openLocalFileInBuiltinBrowser({
                      path: target.path,
                      absPath: target.absPath,
                      agentCwd: ag?.cwd,
                      title: target.title,
                      spaceKey: selectedSpace,
                    }).catch((e: Error) => toast(e.message || "无法用内置浏览器打开", true));
                  }}
                />
                <MenuItem
                  label="用系统默认应用打开"
                  icon={ExternalLink}
                  onClick={() => {
                    const target = menuFileLeaf;
                    const ag = menuFileAgent;
                    setMenu(null);
                    void openLocalFileDefault({
                      path: target.path,
                      absPath: target.absPath,
                      agentCwd: ag?.cwd,
                    }).catch((e: Error) => toast(e.message || "无法用系统默认应用打开", true));
                  }}
                />
                <MenuItem
                  label={revealInFolderLabel(menuPlatform)}
                  icon={FolderOpen}
                  onClick={() => {
                    const target = menuFileLeaf;
                    const ag = menuFileAgent;
                    setMenu(null);
                    void revealLocalFile({
                      path: target.path,
                      absPath: target.absPath,
                      agentCwd: ag?.cwd,
                    }).catch((e: Error) => toast(e.message || "打开所在目录失败", true));
                  }}
                />
              </>
            ) : null}
            <div className="menu-sep" />
            {canMergeIntoActive ? (
              <>
                <MenuItem
                  label="并入当前标签右侧分屏"
                  icon={Columns2}
                  onClick={() => {
                    const target = menu.tab;
                    setMenu(null);
                    mergeTabIntoSplit(target.id, active!, null, "right");
                  }}
                />
                <MenuItem
                  label="并入当前标签下方分屏"
                  icon={Rows2}
                  onClick={() => {
                    const target = menu.tab;
                    setMenu(null);
                    mergeTabIntoSplit(target.id, active!, null, "down");
                  }}
                />
                <div className="menu-sep" />
              </>
            ) : null}
            {isMultiPane ? (
              <>
                <MenuItem
                  label="均分分屏尺寸"
                  icon={Equal}
                  onClick={() => {
                    const target = menu.tab;
                    setMenu(null);
                    equalizeTabSplits(target.id);
                  }}
                />
                <MenuItem
                  label="拆分为多个标签页"
                  icon={SquareArrowOutUpRight}
                  onClick={() => {
                    const target = menu.tab;
                    setMenu(null);
                    unsplitTabToTabs(target.id);
                  }}
                />
                <div className="menu-sep" />
              </>
            ) : null}
            <MenuItem
              label="关闭其他"
              disabled={otherTabs.length === 0}
              onClick={() => {
                setMenu(null);
                requestCloseShellTabs(otherTabs);
              }}
            />
            <MenuItem
              label="关闭右侧"
              disabled={rightTabs.length === 0}
              onClick={() => {
                setMenu(null);
                requestCloseShellTabs(rightTabs);
              }}
            />
            <MenuItem
              label="关闭全部"
              disabled={visibleTabs.length === 0}
              onClick={() => {
                setMenu(null);
                requestCloseShellTabs(visibleTabs);
              }}
            />
            {menuFocused.kind !== "agent" ? <div className="menu-sep" /> : null}
            {menuFocused.kind === "file" || menuFocused.kind === "diff" ? (
              <MenuItem
                label="复制路径"
                icon={Copy}
                onClick={() => {
                  const path = menuFocused.kind === "file" ? (menuFocused.absPath || menuFocused.path) : menuFocused.path;
                  setMenu(null);
                  void copyToClipboard(path).then((ok) => toast(ok ? "路径已复制" : "复制失败", !ok));
                }}
              />
            ) : null}
            {menuFocused.kind === "web" ? (
              <MenuItem
                label="复制网址"
                icon={Copy}
                onClick={() => {
                  const url = menuFocused.url;
                  setMenu(null);
                  void copyToClipboard(url).then((ok) => toast(ok ? "网址已复制" : "复制失败", !ok));
                }}
              />
            ) : null}
          </Popup>
        );
      })() : null}
      <TabCloseConfirmModal />
    </div>
  );
});

// Panes ----------------------------------------------------------------------------

function resolveAgentMode(tabMode: AgentPaneMode | undefined, agent: Agent | undefined): AgentPaneMode {
  return resolveSyncedAgentPaneMode(agent?.key, agent ? canUseChatUi(agent) : true, tabMode, "term");
}

function ModeSwitchIcons({
  mode,
  onModeChange,
  termAttention = false,
}: {
  mode: AgentPaneMode;
  onModeChange: (m: AgentPaneMode) => void;
  termAttention?: boolean;
}) {
  return (
    <div className="v3-mode-switch" role="group" aria-label="视图模式">
      <button
        type="button"
        className={`v3-mode-btn${mode === "chat" ? " on" : ""}`}
        aria-pressed={mode === "chat"}
        aria-label="对话模式"
        title="对话模式"
        onClick={() => onModeChange("chat")}
      >
        <MessageSquare size={13} />
      </button>
      <button
        type="button"
        className={`v3-mode-btn${mode === "term" ? " on" : ""}`}
        aria-pressed={mode === "term"}
        aria-label="终端模式"
        title={termAttention ? "终端模式（当前有子面板或等待输入）" : "终端模式"}
        onClick={() => onModeChange("term")}
      >
        <Terminal size={13} />
        {termAttention ? <span className="term-attn-dot" aria-hidden /> : null}
      </button>
    </div>
  );
}

const PaneHead = memo(function PaneHead({
  tabId,
  paneId,
  content,
  agent,
  mode,
  onModeChange,
  subHead,
  fileHead,
  isSplit,
  isFocused = true,
  isZoomed,
  onDraggingPaneChange,
  onSplitNewTerminal,
  onToggleZoom,
  onEqualize,
  onDetach,
  onClose,
}: {
  tabId: string;
  paneId: string;
  content: PaneContent;
  agent: Agent | undefined;
  mode?: AgentPaneMode;
  onModeChange?: (m: AgentPaneMode) => void;
  subHead?: SubagentHeadInfo | null;
  fileHead?: FileViewerHeadState | null;
  isSplit: boolean;
  isFocused?: boolean;
  isZoomed: boolean;
  onDraggingPaneChange: (paneId: string | null) => void;
  onSplitNewTerminal: (tabId: string, paneId: string, direction: SplitDirection) => void;
  onToggleZoom: () => void;
  onEqualize: () => void;
  onDetach: () => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const agentHostOffline = liveStore.use((s) =>
    content.kind === "agent" && agent ? !s.devices[agent.deviceId]?.online : false,
  );
  const aiBrowserHostName = liveStore.use((s) =>
    content.kind === "ai-browser" ? (s.devices[content.hostId]?.name ?? "") : "",
  );
  const inlineQuota = useAgentInlineQuota(
    content.kind === "agent" && agent && !agent.isShell ? agent.key : undefined,
    agent?.harness,
    agent?.model,
  );
  const homePage = useClientConfig().browser.homePage;
  const localHostId = useLocalHostDeviceId();
  const [paneMenu, setPaneMenu] = useState<{ x: number; y: number } | null>(null);
  const platform = detectPlatform();
  const revealLabel = revealInFolderLabel(platform);
  const revealShortLabel = revealInFolderShortLabel(platform);
  const waitingInitialSync = liveStore.use((s) => !s.hasSnapshot && (s.link === "connecting" || s.link === "idle"));
  useSyncExternalStore(subscribeOptimisticAgents, getOptimisticAgentsVersion, getOptimisticAgentsVersion);
  const inferredFileDeviceId =
    content.kind === "file"
      ? agent?.deviceId ??
        (content.agentKey && content.agentKey.includes("/")
          ? content.agentKey.slice(0, content.agentKey.indexOf("/"))
          : undefined)
      : undefined;
  const canRevealLocal =
    content.kind === "file" &&
    canActOnLocalFile({
      nativeAvailable: native.available(),
      agentDeviceId: inferredFileDeviceId,
      agentCwd: agent?.cwd,
      localHostId,
      path: content.path,
      absPath: content.absPath,
    });
  const handleReveal =
    content.kind === "file"
      ? () => {
          void revealLocalFile({
            path: content.path,
            absPath: content.absPath,
            agentCwd: agent?.cwd,
          }).catch((e: Error) => toast(e.message || "打开所在目录失败", true));
        }
      : undefined;
  const handleOpenDefault =
    content.kind === "file"
      ? () => {
          void openLocalFileDefault({
            path: content.path,
            absPath: content.absPath,
            agentCwd: agent?.cwd,
          }).catch((e: Error) => toast(e.message || "无法用系统默认应用打开", true));
        }
      : undefined;
  const handleOpenBuiltinBrowser =
    content.kind === "file"
      ? () => {
          if (fileHead?.openInBrowserUrl && !canRevealLocal) {
            openWebTab(fileHead.openInBrowserUrl, content.title, { spaceKey: shellStore.get().selectedSpace });
            return;
          }
          void openLocalFileInBuiltinBrowser({
            path: content.path,
            absPath: content.absPath,
            agentCwd: agent?.cwd,
            title: content.title,
            spaceKey: shellStore.get().selectedSpace,
          }).catch((e: Error) => toast(e.message || "无法用内置浏览器打开", true));
        }
      : undefined;
  let icon: React.ReactNode;
  let name: string;
  let sub: string;
  let subTitle = "";
  if (content.kind === "agent") {
    icon = agent ? <VendorIcon harness={agent.harness} isShell={agent.isShell} size={14} /> : <File size={14} />;
    name = agent ? spacedTitle(agent) : resolveMissingAgentPresentation({ agentKey: content.agentKey, waitingInitialSync }).headerLabel;
    sub = agent ? homeFolder(agent.cwd) || agent.where || "" : "";
    subTitle = sub;
  } else if (content.kind === "file") {
    icon = <FileTypeIcon name={content.title || content.path} size={15} />;
    name = content.title;
    const normPath = content.path.replace(/\\/g, "/");
    const slash = normPath.lastIndexOf("/");
    sub = slash > 0 ? normPath.slice(0, slash) : "";
    subTitle = content.absPath || content.path;
  } else if (content.kind === "diff") {
    icon = <GitBranch size={14} />;
    name = content.title;
    sub = content.commit ? `提交 ${content.commit.slice(0, 7)}` : content.staged ? "暂存区变更" : "工作区变更";
    subTitle = content.path;
  } else if (content.kind === "portal") {
    icon = <PanelTop size={14} />;
    name = content.title;
    sub = agent ? spacedTitle(agent) : "实时预览合集";
    subTitle = sub;
  } else if (content.kind === "ai-browser") {
    icon = <Sparkles size={14} style={{ color: "var(--primary)" }} />;
    name = content.title || "AI 浏览器";
    const remoteHostName =
      localHostId && content.hostId === localHostId
        ? ""
        : aiBrowserHostName;
    sub = remoteHostName;
    subTitle = remoteHostName ? `${name} · ${remoteHostName}` : name;
  } else if (content.kind === "tasks") {
    icon = <Calendar size={14} style={{ color: "var(--accent-text)" }} />;
    name = content.title || "任务看板";
    sub = "月历 · 待办与云端追溯";
    subTitle = "任务 · 月历视图与云端执行追溯";
  } else {
    icon = <Globe size={14} />;
    name = content.title === "about:blank" ? "新网页" : content.title;
    sub = content.url === "about:blank" ? "" : content.url;
    subTitle = sub;
  }
  const lineBadge =
    content.kind === "file" && content.line
      ? content.endLine && content.endLine !== content.line
        ? `L${content.line}–${content.endLine}`
        : `L${content.line}`
      : null;
  const sizeText =
    content.kind === "file" && fileHead && fileHead.size !== null
      ? fileHead.size >= 1024
        ? `${Math.round(fileHead.size / 1024)} KB`
        : `${fileHead.size} B`
      : null;
  const inSubView = Boolean(content.kind === "agent" && agent && subHead && subHead.trail.length > 0);
  const previewToggleable = Boolean(content.kind === "file" && (fileHead?.canPreview || fileHead?.isMd));
  const oppositeMode: AgentPaneMode = mode === "term" ? "chat" : "term";

  const canDragHead = isSplit && !isZoomed;

  return (
    <div
      className={`v3-pane-head${canDragHead ? " draggable" : ""}`}
      draggable={canDragHead}
      data-menu-open={paneMenu ? "true" : undefined}
      data-tauri-drag-region="false"
      onDragStart={(e) => {
        if (!canDragHead) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("button, input, a, [role='button']")) {
          e.preventDefault();
          return;
        }
        e.stopPropagation();
        startPaneDrag(e, { tabId, paneId });
        onDraggingPaneChange(paneId);
      }}
      onDragEnd={() => {
        endPaneDrag();
        onDraggingPaneChange(null);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        setPaneMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      {icon}
      {inSubView && agent && subHead ? (
        <SubagentHeaderLineage
          mainTitle={name}
          trail={subHead.trail}
          rootSubs={subHead.rootSubs}
          activeSubs={subHead.activeSubs}
          deviceId={agent.deviceId}
          agentKey={agent.key}
          onGoRoot={subHead.onGoRoot}
          onSelectCrumbIndex={subHead.onSelectCrumbIndex}
          onSelectSub={subHead.onSelectSub}
          onOpenAside={subHead.onOpenAside}
        />
      ) : (
        <>
          <span className="v3-pane-name truncate" title={subTitle || name}>{name}</span>
          {canRevealLocal && sub ? (
            <button
              type="button"
              className="v3-pane-sub v3-pane-sub-btn truncate"
              title={`${revealLabel}（${subTitle}）`}
              onClick={handleReveal}
            >
              {sub}
            </button>
          ) : sub ? (
            <span className="v3-pane-sub truncate" title={subTitle}>{sub}</span>
          ) : null}
        </>
      )}
      <div className="v3-pane-right" data-tour="pane-actions" data-tour-focused={isFocused ? "true" : undefined}>
        {lineBadge ? <span className="v3-pane-pill accent">{lineBadge}</span> : null}
        {content.kind === "file" && fileHead?.editing && fileHead.dirty ? (
          <span className="file-head-dirty-pill">
            <span className="file-head-dirty-dot" aria-hidden="true" />
            <span>未保存</span>
          </span>
        ) : null}
        {sizeText && !fileHead?.editing ? <span className="v3-pane-pill num">{sizeText}</span> : null}
        {content.kind === "agent" && agentHostOffline ? <span className="v3-pane-off">电脑离线</span> : null}
        {content.kind === "agent" && agent && !inSubView ? (
          <InstanceRuntimePopover agent={agent} subHead={subHead} tabId={tabId} paneId={paneId} />
        ) : null}
        {previewToggleable && fileHead ? (
          <div className="v3-mode-switch" data-fluid-thumb="1" role="group" aria-label="视图">
            <FluidSegThumb activeKey={fileHead.editing ? "edit" : fileHead.preview ? "preview" : "source"} activeSelector=".v3-mode-btn.on" insetPx={0} className="v3-seg-thumb" />
            <button
              type="button"
              className={`v3-mode-btn v3-pane-mode-text${!fileHead.editing && fileHead.preview ? " on" : ""}`}
              aria-pressed={!fileHead.editing && fileHead.preview}
              onClick={() => fileHead.setPreview(true)}
            >
              {fileHead.previewLabel || "预览"}
            </button>
            {!fileHead.canEdit || !fileHead.startEdit ? (
              <button
                type="button"
                className={`v3-mode-btn v3-pane-mode-text${!fileHead.editing && !fileHead.preview ? " on" : ""}`}
                aria-pressed={!fileHead.editing && !fileHead.preview}
                onClick={() => fileHead.setPreview(false)}
              >
                源码
              </button>
            ) : null}
            {fileHead.canEdit && fileHead.startEdit ? (
              <button
                type="button"
                className={`v3-mode-btn v3-pane-mode-text${fileHead.editing ? " on" : ""}`}
                aria-pressed={Boolean(fileHead.editing)}
                onClick={() => {
                  if (!fileHead.editing) fileHead.startEdit?.();
                }}
              >
                编辑
              </button>
            ) : null}
          </div>
        ) : content.kind === "file" && fileHead?.canEdit && !fileHead.editing && fileHead.startEdit ? (
          <button
            type="button"
            className="file-head-btn soft"
            title="在线编辑该文件"
            onClick={() => fileHead.startEdit?.()}
          >
            <Pencil size={12} />
            <span>编辑</span>
          </button>
        ) : null}
        {content.kind === "file" && fileHead?.readOnlyReason ? (
          <button
            type="button"
            className="file-head-readonly-pill"
            data-testid="file-readonly-badge"
            title={`只读：${fileHead.readOnlyReason}`}
            aria-label={`只读：${fileHead.readOnlyReason}`}
            onClick={() => toast(`只读：${fileHead.readOnlyReason}`)}
          >
            <Lock size={11} aria-hidden="true" />
            <span>只读</span>
          </button>
        ) : null}
        {content.kind === "file" && fileHead?.editing ? (
          <>
            {fileHead.dirty ? (
              <button
                type="button"
                className="file-head-btn"
                disabled={Boolean(fileHead.saving)}
                title="放弃未保存的修改"
                onClick={() => fileHead.cancelEdit?.()}
              >
                <X size={12} />
                <span>放弃修改</span>
              </button>
            ) : null}
            <button
              type="button"
              className="file-head-btn primary"
              disabled={Boolean(fileHead.saving) || !fileHead.dirty}
              title={`保存（${platform === "macos" ? "⌘S" : "Ctrl+S"}）`}
              onClick={() => fileHead.saveEdit?.()}
            >
              <Save size={12} />
              <span>{fileHead.saving ? "保存中…" : "保存"}</span>
            </button>
          </>
        ) : null}
        {canRevealLocal && content.kind === "file" ? (
          <>
            <button
              type="button"
              className="v3-pane-tool-btn"
              title="用内置浏览器打开"
              onClick={handleOpenBuiltinBrowser}
            >
              <Globe size={12} />
              <span>内置浏览器</span>
            </button>
            <button
              type="button"
              className="v3-pane-tool-btn"
              title="用系统默认应用打开"
              onClick={handleOpenDefault}
            >
              <ExternalLink size={12} />
              <span>系统打开</span>
            </button>
            <button
              type="button"
              className="v3-pane-tool-btn"
              aria-label={revealShortLabel}
              title={`${revealLabel}（${content.absPath || content.path}）`}
              onClick={handleReveal}
            >
              <FolderOpen size={12} />
              <span>{platform === "macos" ? "访达" : "目录"}</span>
            </button>
          </>
        ) : !canRevealLocal && content.kind === "file" && fileHead?.openInBrowserUrl ? (
          <button
            type="button"
            className="v3-pane-tool-btn"
            title="用内置浏览器打开"
            onClick={handleOpenBuiltinBrowser}
          >
            <Globe size={12} />
            <span>内置浏览器</span>
          </button>
        ) : null}
        {content.kind === "agent" && agent && !agent.isShell && !inSubView && mode === "term" && inlineQuota ? (
          <button
            type="button"
            className={`v3-pane-quota-chip mono tone-${inlineQuota.tone}`}
            data-testid="pane-head-quota-chip"
            aria-label={`OAuth 额度 ${inlineQuota.compactText}`}
            title={`${inlineQuota.tooltip}\n点击查看用量与额度详情（${shortcutText("openUsageCard")}）`}
            onClick={(e) => {
              const targetEl = e.currentTarget;
              const r = targetEl.getBoundingClientRect();
              const anchorRect = {
                left: r.left,
                top: r.top,
                right: r.right,
                bottom: r.bottom,
                width: r.width,
                height: r.height,
              };
              if (!isFocused) focusTabPane(tabId, paneId);
              const emit = () => {
                if (typeof window !== "undefined") {
                  window.dispatchEvent(
                    new CustomEvent("pocket:agent-action", {
                      detail: {
                        agentKey: agent.key,
                        action: "openUsageCard",
                        toggle: true,
                        anchorEl: targetEl,
                        anchorRect,
                      },
                    }),
                  );
                }
              };
              if (!isFocused && typeof requestAnimationFrame === "function") {
                requestAnimationFrame(emit);
              } else {
                emit();
              }
            }}
          >
            <Gauge size={11} className="v3-pane-quota-ic" aria-hidden="true" />
            <span className="v3-pane-quota-text">{inlineQuota.shortText}</span>
          </button>
        ) : null}
        <div className="v3-pane-actions">
          {content.kind === "agent" && agent && canUseChatUi(agent) && mode && onModeChange ? (
            <ChatTerminalModeSwitch
              mode={mode}
              onChange={onModeChange}
              shortcutLabel={shortcutText("togglePaneMode")}
              termAttention={Boolean(agent.subscreen) || hasPromptEvidence(agent)}
              termTitle={`${
                agent.subscreen
                  ? "切换到终端视图（终端正打开子面板，发消息将自动返回）"
                  : hasPromptEvidence(agent)
                    ? "切换到终端视图（终端正等待输入）"
                    : "切换到终端视图"
              }（${shortcutText("togglePaneMode")}）`}
            />
          ) : null}
          {content.kind === "agent" && agent ? (
            <PocketHintButton
              type="button"
              className="v3-icon-btn small v3-act-secondary"
              aria-label="跨端窗口、浏览器与文件回传"
              tooltip="回传窗口、网页或文件"
              onClick={() => {
                if (typeof window !== "undefined") {
                  window.dispatchEvent(
                    new CustomEvent("pocket:agent-action", {
                      detail: { agentKey: agent.key, action: "openPortalLauncher" },
                    }),
                  );
                }
              }}
            >
              <ScreenShare size={13} />
            </PocketHintButton>
          ) : null}
          {((content.kind === "agent" && Boolean(agent)) || content.kind === "file" || content.kind === "diff") ? (() => {
            const searchLabel =
              content.kind === "agent"
                ? mode === "term"
                  ? "在终端中搜索"
                  : "在对话中搜索"
                : content.kind === "diff"
                  ? "在差异中搜索"
                  : "在文件中搜索";
            return (
              <PocketHintButton
                type="button"
                className="v3-icon-btn small has-hint v3-act-secondary"
                aria-label={searchLabel}
                tooltip={`${searchLabel}（${shortcutText("terminalSearch")}）`}
                onClick={() => {
                  if (!isFocused) focusTabPane(tabId, paneId);
                  const emit = () => {
                    dispatchPaneFind({
                      action: "open",
                      targetPaneId: paneId,
                      targetTabId: tabId,
                      ...(content.kind === "agent" && agent ? { targetAgentKey: agent.key } : {}),
                    });
                  };
                  if (!isFocused && typeof requestAnimationFrame === "function") {
                    requestAnimationFrame(emit);
                  } else {
                    emit();
                  }
                }}
              >
                <Search size={13} />
                {isFocused ? <SpatialHint shortcut="terminalSearch" corner="center" /> : null}
              </PocketHintButton>
            );
          })() : null}
          {content.kind === "file" ? (
            <PocketHintButton
              type="button"
              className="v3-icon-btn small v3-act-secondary"
              aria-label="复制路径"
              tooltip={`复制路径（${content.absPath || content.path}）`}
              onClick={() => {
                void copyToClipboard(content.absPath || content.path).then((ok) => toast(ok ? "路径已复制" : "复制失败", !ok));
              }}
            >
              <Copy size={13} />
            </PocketHintButton>
          ) : null}
          <PocketHintButton
            type="button"
            className="v3-icon-btn small has-hint v3-act-split"
            aria-label="向右分屏"
            tooltip={`向右分屏（${shortcutText("splitRight")}）`}
            onClick={() => onSplitNewTerminal(tabId, paneId, "right")}
          >
            <Columns2 size={13} />
            {isFocused ? <SpatialHint text={shortcutText("splitRight")} corner="center" /> : null}
          </PocketHintButton>
          <PocketHintButton
            type="button"
            className="v3-icon-btn small has-hint v3-act-split"
            aria-label="向下分屏"
            tooltip={`向下分屏（${shortcutText("splitDown")}）`}
            onClick={() => onSplitNewTerminal(tabId, paneId, "down")}
          >
            <Rows2 size={13} />
            {isFocused ? <SpatialHint text={shortcutText("splitDown")} corner="center" /> : null}
          </PocketHintButton>
          {isSplit || isZoomed ? (
            <PocketHintButton
              type="button"
              className={`v3-icon-btn small has-hint v3-act-zoom${isZoomed ? " on" : ""}`}
              aria-label={isZoomed ? "还原分屏布局" : "最大化此分屏"}
              tooltip={`${isZoomed ? "还原分屏布局" : "最大化此分屏"}（${shortcutText("zoomPane")}）`}
              onClick={onToggleZoom}
            >
              {isZoomed ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              {isFocused ? <SpatialHint shortcut="zoomPane" corner="center" /> : null}
            </PocketHintButton>
          ) : null}
          <PocketHintButton
            type="button"
            className="v3-icon-btn small v3-act-more"
            aria-label="更多分屏操作"
            tooltip="更多分屏操作"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setPaneMenu(paneMenu ? null : { x: r.left, y: r.bottom + 4 });
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <MoreHorizontal size={13} />
          </PocketHintButton>
          <PocketHintButton
            type="button"
            className="v3-icon-btn small has-hint v3-act-close"
            aria-label={isSplit ? "关闭此分屏" : "关闭标签"}
            tooltip={`${isSplit ? "关闭此分屏" : "关闭标签"}（${shortcutText("closeTab")}）`}
            onClick={onClose}
          >
            <X size={13} />
            {isFocused ? <SpatialHint text={shortcutText("closeTab")} corner="bottom-right" /> : null}
            {isFocused && isSplit ? <SpatialHint shortcut="unsplitTab" corner="bottom-right" className="hide-on-bare-mod" /> : null}
          </PocketHintButton>
        </div>
      </div>
      {paneMenu ? (
        <Popup x={paneMenu.x} y={paneMenu.y} onClose={() => setPaneMenu(null)} width={236} telemetrySurface="popover:pane-menu">
          <MenuItem
            label="向右分屏新建终端"
            icon={Columns2}
            keys={shortcutText("splitRight")}
            onClick={() => {
              setPaneMenu(null);
              onSplitNewTerminal(tabId, paneId, "right");
            }}
          />
          <MenuItem
            label="向下分屏新建终端"
            icon={Rows2}
            keys={shortcutText("splitDown")}
            onClick={() => {
              setPaneMenu(null);
              onSplitNewTerminal(tabId, paneId, "down");
            }}
          />
          {content.kind === "agent" && agent ? (
            <MenuItem
              label={oppositeMode === "term" ? "右侧对照打开终端视图" : "右侧对照打开对话视图"}
              icon={oppositeMode === "term" ? Terminal : MessageSquare}
              onClick={() => {
                setPaneMenu(null);
                splitTabPane(tabId, paneId, "right", { kind: "agent", agentKey: agent.key, mode: oppositeMode });
              }}
            />
          ) : null}
          <MenuItem
            label="向右分屏打开网页"
            icon={Globe}
            onClick={() => {
              setPaneMenu(null);
              const url = homePage || "about:blank";
              splitTabPane(tabId, paneId, "right", {
                kind: "web",
                webId: `w:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
                url,
                title: url === "about:blank" ? "新网页" : url,
                spaceKey: shellStore.get().selectedSpace,
              });
            }}
          />
          {canRevealLocal && content.kind === "file" ? (
            <>
              <div className="menu-sep" />
              <MenuItem
                label="用内置浏览器打开"
                icon={Globe}
                onClick={() => {
                  setPaneMenu(null);
                  handleOpenBuiltinBrowser?.();
                }}
              />
              <MenuItem
                label="用系统默认应用打开"
                icon={ExternalLink}
                onClick={() => {
                  setPaneMenu(null);
                  handleOpenDefault?.();
                }}
              />
              <MenuItem
                label={revealLabel}
                icon={FolderOpen}
                onClick={() => {
                  setPaneMenu(null);
                  handleReveal?.();
                }}
              />
            </>
          ) : !canRevealLocal && content.kind === "file" && fileHead?.openInBrowserUrl ? (
            <>
              <div className="menu-sep" />
              <MenuItem
                label="用内置浏览器打开"
                icon={Globe}
                onClick={() => {
                  setPaneMenu(null);
                  handleOpenBuiltinBrowser?.();
                }}
              />
            </>
          ) : null}
          {content.kind === "agent" && agent && !inSubView ? (
            <PaneHeadOverflowMenuItems
              agentKey={agent.key}
              mode={mode}
              canSwitchMode={canUseChatUi(agent)}
              onModeChange={onModeChange}
              onToggleOverlays={toggleFloatingOverlayTuck}
              onCloseMenu={() => setPaneMenu(null)}
              MenuItem={MenuItem}
            />
          ) : null}
          {isSplit || isZoomed ? (
            <>
              <div className="menu-sep" />
              <MenuItem
                label={isZoomed ? "还原分屏布局" : "最大化此分屏"}
                icon={isZoomed ? Minimize2 : Maximize2}
                keys={shortcutText("zoomPane")}
                onClick={() => {
                  setPaneMenu(null);
                  onToggleZoom();
                }}
              />
              {isSplit ? (
                <>
                  <MenuItem
                    label="均分分屏尺寸"
                    icon={Equal}
                    onClick={() => {
                      setPaneMenu(null);
                      onEqualize();
                    }}
                  />
                  <MenuItem
                    label="拆分为独立标签页"
                    icon={SquareArrowOutUpRight}
                    onClick={() => {
                      setPaneMenu(null);
                      onDetach();
                    }}
                  />
                </>
              ) : null}
            </>
          ) : null}
          <div className="menu-sep" />
          <MenuItem
            label={isSplit ? "关闭此分屏" : "关闭标签"}
            icon={X}
            keys={shortcutText("closeTab")}
            onClick={() => {
              setPaneMenu(null);
              onClose();
            }}
          />
        </Popup>
      ) : null}
    </div>
  );
});

type SplitDropZone = SplitDirection | "center";

function detectSplitDropZone(
  e: ReactDragEvent<HTMLElement>,
  rect: DOMRect,
  allowCenter: boolean,
): SplitDropZone {
  const rx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
  const ry = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
  if (allowCenter && rx > 0.25 && rx < 0.75 && ry > 0.25 && ry < 0.75) {
    return "center";
  }
  const distances: Array<[SplitDirection, number]> = [
    ["left", rx],
    ["right", 1 - rx],
    ["up", ry],
    ["down", 1 - ry],
  ];
  distances.sort((a, b) => a[1] - b[1]);
  return distances[0]![0];
}

function SplitSash({
  tabId,
  sash,
  stageRef,
  sashElsRef,
  onStartDrag,
  onMoveDrag,
  onEndDrag,
  onDraggingChange,
}: {
  tabId: string;
  sash: SplitSashLayout;
  stageRef: React.RefObject<HTMLDivElement | null>;
  sashElsRef: React.MutableRefObject<Map<string, HTMLDivElement>>;
  onStartDrag: () => void;
  onMoveDrag: (branchId: string, index: number, deltaFraction: number) => void;
  onEndDrag: () => void;
  onDraggingChange?: (dragging: boolean) => void;
}) {
  const dragRef = useRef<{ lastPos: number; spanPx: number } | null>(null);
  const pendingDeltaRef = useRef(0);
  const rafIdRef = useRef(0);
  const [dragging, setDragging] = useState(false);

  const attachRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (el) sashElsRef.current.set(sash.id, el);
      else sashElsRef.current.delete(sash.id);
    },
    [sash.id, sashElsRef],
  );

  const flushDragDelta = useCallback(() => {
    rafIdRef.current = 0;
    const d = dragRef.current;
    const delta = pendingDeltaRef.current;
    pendingDeltaRef.current = 0;
    if (!d || Math.abs(delta) < 0.25) return;
    onMoveDrag(sash.branchId, sash.index, delta / d.spanPx);
  }, [onMoveDrag, sash.branchId, sash.index]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      pendingDeltaRef.current = 0;
      if (dragRef.current) {
        dragRef.current = null;
        delete document.documentElement.dataset.splitResizing;
        onEndDrag();
        onDraggingChange?.(false);
        overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
      }
    };
  }, [onDraggingChange, onEndDrag]);

  const endDrag = () => {
    if (!dragRef.current) return;
    if (rafIdRef.current) {
      cancelAnimationFrame(rafIdRef.current);
      flushDragDelta();
    }
    dragRef.current = null;
    delete document.documentElement.dataset.splitResizing;
    setDragging(false);
    onEndDrag();
    onDraggingChange?.(false);
    overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
  };

  return (
    <div
      ref={attachRef}
      className={`v3-split-sash ${sash.axis}${dragging ? " dragging" : ""}`}
      role="separator"
      aria-orientation={sash.axis === "row" ? "vertical" : "horizontal"}
      aria-label="拖动调整分屏大小，双击均分"
      title="拖动调整分屏大小（双击恢复均分）"
      style={sash.css}
      onDoubleClick={() => equalizeTabSplits(tabId, sash.branchId)}
      onPointerDown={(e: ReactPointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        window.getSelection()?.removeAllRanges();
        const rect = stageRef.current?.getBoundingClientRect();
        const totalPx = sash.axis === "row" ? (rect?.width ?? window.innerWidth) : (rect?.height ?? window.innerHeight);
        const spanPx = Math.max(140, totalPx * Math.max(0.1, sash.branchSpanScale));
        dragRef.current = { lastPos: sash.axis === "row" ? e.clientX : e.clientY, spanPx };
        pendingDeltaRef.current = 0;
        document.documentElement.dataset.splitResizing = sash.axis;
        setDragging(true);
        onStartDrag();
        onDraggingChange?.(true);
        overlayStore.set((p) => ({ open: p.open + 1 }));
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e: ReactPointerEvent<HTMLDivElement>) => {
        const d = dragRef.current;
        if (!d) return;
        const pos = sash.axis === "row" ? e.clientX : e.clientY;
        const deltaPx = pos - d.lastPos;
        if (Math.abs(deltaPx) < 0.5) return;
        d.lastPos = pos;
        pendingDeltaRef.current += deltaPx;
        if (!rafIdRef.current) {
          rafIdRef.current = requestAnimationFrame(flushDragDelta);
        }
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    />
  );
}

function directionalShortcutsForSibling(
  focusedUnit: UnitRect,
  siblingUnit: UnitRect,
): [ShortcutId, ShortcutId] {
  const dx = siblingUnit.x + siblingUnit.w / 2 - (focusedUnit.x + focusedUnit.w / 2);
  const dy = siblingUnit.y + siblingUnit.h / 2 - (focusedUnit.y + focusedUnit.h / 2);
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? ["focusPaneRight", "swapPaneRight"] : ["focusPaneLeft", "swapPaneLeft"];
  }
  return dy >= 0 ? ["focusPaneDown", "swapPaneDown"] : ["focusPaneUp", "swapPaneUp"];
}

const SplitPaneSlot = memo(function SplitPaneSlot({
  tabId,
  paneKey,
  item,
  isSplit,
  splitPaneCount,
  isFocused,
  isZoomed,
  focusedUnit,
  tabActive,
  portalHost = true,
  draggingPaneId,
  slotElsRef,
  onDraggingPaneChange,
  onSplitNewTerminal,
}: {
  tabId: string;
  paneKey: string;
  item: SplitLeafLayout;
  isSplit: boolean;
  splitPaneCount: number;
  isFocused: boolean;
  isZoomed: boolean;
  focusedUnit?: UnitRect | null;
  tabActive: boolean;
  portalHost?: boolean;
  draggingPaneId: string | null;
  slotElsRef?: React.MutableRefObject<Map<string, HTMLDivElement>>;
  onDraggingPaneChange: (paneId: string | null) => void;
  onSplitNewTerminal: (tabId: string, paneId: string, direction: SplitDirection) => void;
}) {
  const { leaf, visible, css } = item;
  const { content } = leaf;
  const workbenchMode = shellStore.use((s) => s.workbenchMode);
  const toast = useToast();
  const agentKey =
    content.kind === "agent" || content.kind === "file" || content.kind === "portal"
      ? content.agentKey
      : content.kind === "diff"
        ? content.agentKey
        : undefined;
  const agent = useAgentForPane(agentKey, visible && tabActive);
  // Retain the last resolved agent metadata for an open file pane so closing its owning space
  // never wipes unsaved in-progress file editor drafts before the user saves or discards them.
  const lastFileAgentRef = useRef<Agent | undefined>(undefined);
  if (content.kind === "file") {
    if (agent) lastFileAgentRef.current = agent;
    else if (lastFileAgentRef.current && lastFileAgentRef.current.key !== agentKey) lastFileAgentRef.current = undefined;
  }
  const fileViewerAgent = content.kind === "file" ? (agent ?? lastFileAgentRef.current) : agent;
  const handleRebindFileAgent = useCallback((nextAgent: Agent) => {
    if (content.kind === "file") rebindFileTabToAgent(tabId, leaf.id, nextAgent);
  }, [content.kind, leaf.id, tabId]);
  const hostDeviceId = agentKey ? (agentKey.split("/")[0] ?? "") : "";
  const hostOffline = liveStore.use((s) => (hostDeviceId ? s.devices[hostDeviceId]?.online === false : false));
  const waitingInitialSync = liveStore.use((s) => !s.hasSnapshot && (s.link === "connecting" || s.link === "idle"));
  useSyncExternalStore(subscribeOptimisticAgents, getOptimisticAgentsVersion, getOptimisticAgentsVersion);
  const missingAgentPres = content.kind === "agent" && !agent ? resolveMissingAgentPresentation({ agentKey, waitingInitialSync, hostOffline }) : null;
  const [subHead, setSubHead] = useState<SubagentHeadInfo | null>(null);
  const inInlineSubView = Boolean(tabActive && isFocused && subHead && subHead.trail.length > 0);
  useEffect(() => {
    if (!inInlineSubView) return;
    pushL3Surface("aside:subagent", { inline: true, depth: subHead?.trail.length ?? 1 });
    return () => {
      popL3Surface("aside:subagent");
    };
  }, [inInlineSubView, subHead?.trail.length]);
  const [fileHead, setFileHead] = useState<FileViewerHeadState | null>(null);
  const fileTitle = content.kind === "file" ? content.title : "";
  const filePath = content.kind === "file" ? content.path : "";
  const isFilePane = content.kind === "file";
  useEffect(() => {
    if (!isFilePane) { setDirtyFilePaneState(leaf.id, null); return; }
    if (!fileHead) return;
    if (!fileHead.dirty) { setDirtyFilePaneState(leaf.id, null); return; }
    setDirtyFilePaneState(leaf.id, { title: fileTitle || filePath, path: filePath, saveEdit: fileHead.saveEdit });
  }, [fileHead, filePath, fileTitle, isFilePane, leaf.id]);
  useEffect(() => () => {
    setDirtyFilePaneState(leaf.id, null);
  }, [leaf.id]);
  const [dropZone, setDropZone] = useState<SplitDropZone | null>(null);
  const [expandedPortalModal, setExpandedPortalModal] = useState<{ hostId: string; portalId: string | null; agent?: Agent } | null>(null);
  const slotSelectionCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    slotSelectionCleanupRef.current?.();
  }, []);
  const attachSlotRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (!slotElsRef) return;
      if (el) slotElsRef.current.set(leaf.id, el);
      else slotElsRef.current.delete(leaf.id);
    },
    [leaf.id, slotElsRef],
  );

  useEffect(() => {
    if (!dropZone) return;
    const clear = () => setDropZone(null);
    window.addEventListener("dragend", clear, true);
    window.addEventListener("drop", clear, true);
    return () => {
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("drop", clear, true);
    };
  }, [dropZone]);

  const label = content.kind === "agent" ? (agent ? spacedTitle(agent) : missingAgentPres!.shortLabel) : content.kind === "web" ? (content.title === "about:blank" ? "新网页" : content.title) : content.title;

  syncedUiStateStore.use((s) => s.state.defaultAgentViewMode);
  syncedUiStateStore.use((s) => (agentKey ? s.state.agentViewModes?.[agentKey] : undefined));
  localEphemeralAgentModesStore.use((m) => (agentKey ? m[agentKey] : undefined));
  const mode = content.kind === "agent" ? resolveAgentMode(content.mode, agent) : undefined;
  const layoutKey = `${css.left}|${css.top}|${css.width}|${css.height}|${visible ? 1 : 0}`;
  const isAgentPane = content.kind === "agent";
  const autoSwitchToChat = useClientConfig().terminal.autoSwitchToChat;

  useEffect(() => {
    if (!isAgentPane || !agentKey) return;
    return attachAutoChatBlurDisarmListeners(agentKey);
  }, [agentKey, isAgentPane]);

  const autoChatToastScope = `auto-chat:${tabId}:${leaf.id}`;
  useEffect(() => { if (!tabActive || !visible || mode !== "chat") dismissScopedToasts(autoChatToastScope); }, [autoChatToastScope, mode, tabActive, visible]);
  useEffect(() => () => dismissScopedToasts(autoChatToastScope), [autoChatToastScope]);

  useEffect(() => {
    if (!isAgentPane || !agentKey) return;
    if (!agent) { autoChatSwitchController.disarm(agentKey, "agent_absent"); return; }
    if (!mode) return;
    if (isBareShellAgent(agent)) {
      clearLocalEphemeralAgentViewMode(agentKey);
    }
    const fg = isForegroundWindowFocused();
    const decision = autoChatSwitchController.evaluate({
      agentKey,
      agent,
      autoSwitchEnabled: autoSwitchToChat,
      currentMode: mode,
      paneVisible: visible,
      tabActive,
      paneFocused: isFocused,
      documentVisible: fg.documentVisible,
      windowFocused: fg.windowFocused,
    });

    if (decision.action === "defer_to_term") {
      logAction("ui", "ui.auto_chat_defer_startup_gate", buildAutoChatDeferTelemetry(decision));
      withoutOutboundUiStateSync(() => {
        setLocalEphemeralAgentViewMode(decision.agentKey, "term");
        setPaneAgentMode(tabId, leaf.id, "term");
      });
      return;
    }

    if (
      decision.action === "switch_to_chat" &&
      shouldAutoSwitchShellToChat(false, true, autoSwitchToChat, mode)
    ) {
      logAction("ui", "ui.auto_chat_switch", buildAutoChatSwitchTelemetry(decision));
      withoutOutboundUiStateSync(() => {
        setLocalEphemeralAgentViewMode(decision.agentKey, "chat");
        setPaneAgentMode(tabId, leaf.id, "chat");
      });
      toast("已自动切入对话视图", {
        tone: "info", duration: AUTO_CHAT_UNDO_TOAST_DURATION_MS, scopeKey: autoChatToastScope,
        action: { label: "切回终端", onClick: () => undoAutoChatSwitchInPane(tabId, leaf.id, decision.agentKey, decision.programPid, decision.sessionKey) },
      });
    }
  }, [agent, agentKey, autoSwitchToChat, isAgentPane, isFocused, leaf.id, mode, tabActive, tabId, toast, visible]);

  const agentRef = useRef(agent);
  agentRef.current = agent;
  const handleAgentModeChange = useCallback(
    (m: AgentPaneMode) => {
      if (m === "chat" && agentRef.current && !canUseChatUi(agentRef.current)) return;
      if (agentKey) {
        if (m === "term") {
          autoChatSwitchController.recordManualTermLock(
            agentKey,
            agentRef.current?.programPid ?? null,
            agentRef.current?.sessionKey ?? null,
          );
        } else {
          autoChatSwitchController.disarm(agentKey, "manual_chat_mode");
        }
      }
      setPaneAgentMode(tabId, leaf.id, m);
    },
    [agentKey, leaf.id, tabId],
  );
  const handleAgentBack = useCallback(
    () => requestClosePane(tabId, leaf.id),
    [leaf.id, tabId],
  );
  const handleToggleZoom = useCallback(
    () => toggleZoomTabPane(tabId, leaf.id),
    [leaf.id, tabId],
  );
  const handleEqualize = useCallback(
    () => equalizeTabSplits(tabId),
    [tabId],
  );
  const handleDetach = useCallback(
    () => detachPaneToTab(tabId, leaf.id),
    [leaf.id, tabId],
  );
  const handleOpenWorkbench = useCallback(() => showPanel("files"), []);

  const acceptsSplitDrop = (e: ReactDragEvent<HTMLElement>): { ok: boolean; allowCenter: boolean } => {
    if (hasPaneDrag(e)) {
      const paneDrag = readPaneDrag(e);
      if (paneDrag && paneDrag.tabId === tabId && paneDrag.paneId === leaf.id) return { ok: false, allowCenter: false };
      return { ok: true, allowCenter: Boolean(paneDrag && paneDrag.tabId === tabId) };
    }
    if (hasTabDrag(e) || hasPanelDrag(e)) return { ok: true, allowCenter: false };
    if (hasWorkspaceDrag(e)) {
      const overHead = Boolean((e.target as HTMLElement | null)?.closest(".v3-pane-head"));
      if (!isAgentPane || e.altKey || overHead) return { ok: true, allowCenter: false };
    }
    return { ok: false, allowCenter: false };
  };

  const handleDragOver = (e: ReactDragEvent<HTMLElement>) => {
    const check = acceptsSplitDrop(e);
    if (!check.ok) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = hasWorkspaceDrag(e) ? "copy" : "move";
    const zone = detectSplitDropZone(e, e.currentTarget.getBoundingClientRect(), check.allowCenter);
    setDropZone((prev) => (prev === zone ? prev : zone));
  };

  const handleDrop = (e: ReactDragEvent<HTMLElement>) => {
    const check = acceptsSplitDrop(e);
    if (!check.ok) return;
    const zone = detectSplitDropZone(e, e.currentTarget.getBoundingClientRect(), check.allowCenter);
    setDropZone(null);

    const paneDrag = readPaneDrag(e);
    if (paneDrag) {
      e.preventDefault();
      e.stopPropagation();
      endPaneDrag();
      onDraggingPaneChange(null);
      if (paneDrag.tabId === tabId) {
        if (zone === "center") swapTabPanes(tabId, paneDrag.paneId, leaf.id);
        else moveTabPaneToEdge(tabId, paneDrag.paneId, leaf.id, zone);
      } else {
        const detachedId = detachPaneToTab(paneDrag.tabId, paneDrag.paneId);
        if (detachedId) mergeTabIntoSplit(detachedId, tabId, leaf.id, zone === "center" ? "right" : zone);
      }
      return;
    }

    const tabDragId = readTabDrag(e);
    if (tabDragId && tabDragId !== tabId) {
      e.preventDefault();
      e.stopPropagation();
      endTabDrag();
      mergeTabIntoSplit(tabDragId, tabId, leaf.id, zone === "center" ? "right" : zone);
      return;
    }

    const panelItem = readPanelDrag(e);
    if (panelItem) {
      e.preventDefault();
      e.stopPropagation();
      endPanelDrag();
      const dir: SplitDirection = zone === "center" ? "right" : zone;
      if (panelItem.kind === "browser") {
        splitTabPane(tabId, leaf.id, dir, {
          kind: "web",
          webId: `w:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          url: panelItem.url,
          title: panelItem.title,
          ...(panelItem.spaceKey ? { spaceKey: panelItem.spaceKey } : {}),
        });
      } else if (panelItem.kind === "agent") {
        const targetAgent = lookupAgentByKey(liveStore.get().agents, panelItem.agentKey);
        splitTabPane(
          tabId,
          leaf.id,
          dir,
          {
            kind: "agent",
            agentKey: panelItem.agentKey,
            ...(targetAgent?.isShell ? { mode: "term" } : {}),
          },
          { dedupeOtherTabs: true },
        );
      }
      return;
    }

    const wsItem = readWorkspaceDrag(e);
    if (wsItem) {
      e.preventDefault();
      e.stopPropagation();
      endWorkspaceDrag();
      if (wsItem.kind === "file") {
        const dir: SplitDirection = zone === "center" ? "right" : zone;
        splitTabPane(tabId, leaf.id, dir, {
          kind: "file",
          agentKey: wsItem.agentKey,
          path: wsItem.relPath,
          title: wsItem.name,
          ...(wsItem.absPath ? { absPath: wsItem.absPath } : {}),
          spaceKey: shellStore.get().selectedSpace,
        });
      }
    }
  };

  const navPair =
    isSplit && !isFocused && !isZoomed && focusedUnit && visible
      ? directionalShortcutsForSibling(focusedUnit, item.unit)
      : null;

  const handleSendBrowserToAgent = useCallback(
    async (text: string, opts?: { imageDataUrl?: string }): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      const s = shellStore.get();
      const live = liveStore.get();
      const partnerKey = pickSplitPartnerAgentKey(
        s.tabs,
        s.selectedSpace,
        allAgents(live.agents),
        live.spaces,
        tabId,
      );
      const payloadText =
        opts?.imageDataUrl && !trimmed.includes(opts.imageDataUrl)
          ? `${trimmed}\n\n![浏览器标注截图](${opts.imageDataUrl})`
          : trimmed;
      if (partnerKey) {
        const prev = getComposerDraft(partnerKey).text;
        const merged = prev.trim() ? `${prev.trimEnd()}\n\n${payloadText}` : payloadText;
        setComposerDraftText(partnerKey, merged);
        const curTab = s.tabs.find((t) => t.id === tabId);
        const alreadyInTab = curTab
          ? tabLeaves(curTab).some(
              (lf) => lf.content.kind === "agent" && lf.content.agentKey === partnerKey,
            )
          : false;
        if (!alreadyInTab) {
          splitActivePaneWithContent("left", { kind: "agent", agentKey: partnerKey });
        }
        toast("已写入配对 Agent 输入框，可直接发送");
        return true;
      }
      await copyToClipboard(payloadText).catch(() => {});
      toast("当前空间暂无配对 Agent，已复制到剪贴板");
      return true;
    },
    [tabId, toast],
  );

  return (
    <div
      ref={attachSlotRef}
      className="v3-split-slot"
      style={visible ? css : { ...css, display: "none" }}
      onPointerDownCapture={(e) => {
        if (!isFocused) focusTabPane(tabId, leaf.id);
        if (!isSplit || e.button !== 0) return;
        slotSelectionCleanupRef.current?.();
        const slotEl = e.currentTarget;
        const stageEl = slotEl.parentElement;
        if (!stageEl) return;
        slotEl.classList.add("is-select-owner");
        stageEl.classList.add("is-select-locked");
        const unlock = () => {
          slotEl.classList.remove("is-select-owner");
          stageEl.classList.remove("is-select-locked");
          window.removeEventListener("pointerup", unlock, true);
          window.removeEventListener("pointercancel", unlock, true);
          window.removeEventListener("dragstart", unlock, true);
          window.removeEventListener("blur", unlock);
          if (slotSelectionCleanupRef.current === unlock) {
            slotSelectionCleanupRef.current = null;
          }
        };
        slotSelectionCleanupRef.current = unlock;
        window.addEventListener("pointerup", unlock, true);
        window.addEventListener("pointercancel", unlock, true);
        window.addEventListener("dragstart", unlock, true);
        window.addEventListener("blur", unlock);
      }}
      onDragOver={handleDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropZone(null);
      }}
      onDrop={handleDrop}
    >
      <section
        className={`v3-pane${isSplit ? " is-split" : ""}${isFocused ? " is-focused" : ""}${isZoomed ? " is-zoomed" : ""}`}
        data-pane-id={leaf.id}
        aria-label={label}
      >
        {(content.kind === "ai-browser" || content.kind === "web") && !isSplit ? null : (
          <PaneHead
            tabId={tabId}
            paneId={leaf.id}
            content={content}
            agent={agent}
            mode={content.kind === "agent" && agent && !canUseChatUi(agent) ? "term" : mode}
            subHead={subHead}
            fileHead={fileHead}
            isSplit={isSplit}
            isFocused={isFocused}
            isZoomed={isZoomed}
            onDraggingPaneChange={onDraggingPaneChange}
            onModeChange={content.kind === "agent" ? handleAgentModeChange : undefined}
            onSplitNewTerminal={onSplitNewTerminal}
            onToggleZoom={handleToggleZoom}
            onEqualize={handleEqualize}
            onDetach={handleDetach}
            onClose={handleAgentBack}
          />
        )}
        {isSplit && !isZoomed ? (
          <div
            className="v3-pane-grip"
            draggable
            data-tauri-drag-region="false"
            title="拖动可移动或交换此分屏；拖到顶部标签栏可拆分为独立标签"
            onDragStart={(e) => {
              e.stopPropagation();
              startPaneDrag(e, { tabId, paneId: leaf.id });
              onDraggingPaneChange(leaf.id);
            }}
            onDragEnd={() => {
              endPaneDrag();
              onDraggingPaneChange(null);
              setDropZone(null);
            }}
          >
            <GripHorizontal size={12} />
          </div>
        ) : null}
        <div className="v3-pane-body">
          {content.kind === "file" ? (
            <PocketErrorBoundary resetKey={paneKey} title="文件预览加载出错">
              <FileViewer key={paneKey} tab={content} agent={fileViewerAgent} embedded active={visible && tabActive} onHeadState={setFileHead} onRebindAgent={handleRebindFileAgent} />
            </PocketErrorBoundary>
          ) : content.kind === "tasks" ? (
            <PocketErrorBoundary resetKey={paneKey} title="任务视图加载出错">
              <Suspense fallback={<div className="muted" style={{ padding: 20 }}>正在加载任务看板…</div>}>
                <TaskBoardView />
              </Suspense>
            </PocketErrorBoundary>
          ) : content.kind === "diff" ? (
            <PocketErrorBoundary resetKey={paneKey} title="差异对比加载出错">
              <DiffTabView
                key={paneKey}
                tab={{ id: leaf.id, ...content }}
              />
            </PocketErrorBoundary>
          ) : content.kind === "portal" ? (
            <PocketErrorBoundary resetKey={paneKey} title="预览合集加载出错">
              <Suspense fallback={null}>
              <PortalTabPane
                hostId={content.hostId}
                agentKey={content.agentKey}
                agent={agent}
                activePortalId={content.activePortalId}
                onSelectPortalId={(pid) => updatePortalTabActive(tabId, leaf.id, pid)}
                onExpandModal={(pid, hid) => {
                  setExpandedPortalModal({ hostId: hid, portalId: pid, agent });
                }}
              />
              </Suspense>
            </PocketErrorBoundary>
          ) : content.kind === "ai-browser" ? (
            <PocketErrorBoundary resetKey={paneKey} title="AI 浏览器加载出错">
              <Suspense fallback={null}>
              <AiBrowserTabPane
                hostId={content.hostId}
                spaceId={content.spaceId}
                portalId={content.portalId}
                title={content.title}
                active={visible && tabActive}
                onSendToAgent={handleSendBrowserToAgent}
                onSplitBeside={() => {
                  const s = shellStore.get();
                  const live = liveStore.get();
                  const partnerKey = pickSplitPartnerAgentKey(
                    s.tabs,
                    s.selectedSpace,
                    allAgents(live.agents),
                    live.spaces,
                    tabId,
                  );
                  if (partnerKey) {
                    splitActivePaneWithContent("left", { kind: "agent", agentKey: partnerKey });
                    return;
                  }
                  toast("当前空间暂无可并排的 Agent，可直接拖动其他标签到此窗格分屏");
                }}
                onClosedSpace={() => {
                  markHubSpaceDeleted(content.hostId, content.spaceId);
                  if (!content.hostId || content.hostId === "__local__") {
                    deleteBrowserSpace(content.spaceId, { hostId: content.hostId || "__local__" });
                  }
                  closeBrowserSpaceTabs({ kind: "ai", hostId: content.hostId, spaceId: content.spaceId });
                  closeTabPane(tabId, leaf.id);
                  flushShellPersistenceNow();
                  void flushWorkspaceStateNow();
                }}
              />
              </Suspense>
            </PocketErrorBoundary>
          ) : content.kind === "web" ? (
            <PocketErrorBoundary resetKey={paneKey} title="网页加载出错">
              <NativeWebSpaceTabHost
                tabId={tabId}
                leafId={leaf.id}
                webId={content.webId}
                url={content.url}
                browserSpaceId={content.browserSpaceId}
                active={visible && tabActive}
                layoutKey={layoutKey}
                onSendToAgent={handleSendBrowserToAgent}
                onSplitBeside={() => {
                  const s = shellStore.get();
                  const live = liveStore.get();
                  const partnerKey = pickSplitPartnerAgentKey(
                    s.tabs,
                    s.selectedSpace,
                    allAgents(live.agents),
                    live.spaces,
                    tabId,
                  );
                  if (partnerKey) {
                    splitActivePaneWithContent("left", { kind: "agent", agentKey: partnerKey });
                    return;
                  }
                  toast("当前空间暂无可并排的 Agent，可直接拖动其他标签到此窗格分屏");
                }}
              />
            </PocketErrorBoundary>
          ) : (
            <PocketErrorBoundary resetKey={paneKey} title="会话视图加载出错">
              {agent ? (
                <AgentDetailPanel
                  key={agent.key}
                  agent={agent}
                  embedded
                  portalHost={portalHost}
                  splitPaneCount={splitPaneCount}
                  visible={visible && tabActive && workbenchMode === "work"}
                  focused={isFocused && visible && tabActive && workbenchMode === "work"}
                  mode={canUseChatUi(agent) ? mode : "term"}
                  onModeChange={handleAgentModeChange}
                  onSubHeadChange={setSubHead}
                  onBack={handleAgentBack}
                  onOpenWorkbench={handleOpenWorkbench}
                />
              ) : missingAgentPres?.kind === "spawning" ? (
                <div className="v3-pane-empty" data-testid="pane-spawning-state"><p>{missingAgentPres.emptyBody}</p></div>
              ) : waitingInitialSync ? (
                <div className="v3-pane-empty">
                  <p>{missingAgentPres?.emptyBody ?? "正在连接服务器并同步 Agent 列表…"}</p>
                  <PocketButton size="sm" variant="soft" onClick={() => pingRelay()}>立即重连</PocketButton>
                </div>
              ) : (
                <div className="v3-pane-empty" data-testid="pane-exited-state">
                  <p>{missingAgentPres?.emptyBody ?? (hostOffline ? "这台电脑暂时离线了。" : "这个 Agent 已经结束，或者它的电脑离线了。")}</p>
                  <PocketButton size="sm" variant="soft" onClick={() => requestClosePane(tabId, leaf.id)}>
                    {isSplit ? "关闭此分屏" : "关闭标签"}
                  </PocketButton>
                </div>
              )}
            </PocketErrorBoundary>
          )}
        </div>
        {dropZone && draggingPaneId !== leaf.id ? (
          <div className="v3-split-drop-preview" data-zone={dropZone} aria-hidden />
        ) : null}
        {navPair ? (
          <div className="v3-pane-nav-hint-stack" aria-hidden="true">
            <SpatialHint shortcut={navPair[0]} corner="stack" className="v3-pane-nav-hint" />
            <SpatialHint shortcut={navPair[1]} corner="stack" className="v3-pane-nav-hint" />
          </div>
        ) : null}
        {content.kind === "agent" && agent ? <ProcessDetailModalHost agent={agent} /> : null}
      </section>
      {expandedPortalModal ? (
        <Suspense fallback={null}>
        <PortalViewerModal
          open
          onOpenChange={(next) => {
            if (!next) setExpandedPortalModal(null);
          }}
          hostId={expandedPortalModal.hostId}
          agent={expandedPortalModal.agent}
          activePortalId={expandedPortalModal.portalId}
          onSelectPortalId={(pid) =>
            setExpandedPortalModal((prev) => (prev ? { ...prev, portalId: pid } : null))
          }
        />
        </Suspense>
      ) : null}
    </div>
  );
});

function EmptyMain({ onNewTerminal, onNewAgent }: { onNewTerminal: () => void; onNewAgent: () => void }) {
  const homePage = useClientConfig().browser.homePage;
  const [dropOver, setDropOver] = useState(false);
  const rows: Array<{ label: string; keys?: string; run: () => void }> = [
    { label: "新建终端", keys: shortcutText("newAgent"), run: onNewTerminal },
    { label: "新建 Agent…", keys: shortcutText("newAgentDialog"), run: onNewAgent },
    { label: "打开网页", run: () => openWebTab(homePage || "about:blank") },
    { label: "命令面板", keys: shortcutText("palette"), run: () => setPalette("command") },
  ];
  return (
    <section
      className={`v3-pane v3-pane-blank${dropOver ? " drop-over" : ""}`}
      aria-label="没有打开的标签"
      onDragOver={(e) => {
        if (!hasWorkspaceDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setDropOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOver(false);
      }}
      onDrop={(e) => {
        setDropOver(false);
        const wsItem = readWorkspaceDrag(e);
        if (!wsItem) return;
        e.preventDefault();
        endWorkspaceDrag();
        if (wsItem.kind === "file") {
          openFileTab(wsItem.agentKey, wsItem.relPath, wsItem.name, { absPath: wsItem.absPath });
        }
      }}
    >
      <div className="v3-blank" data-tour="shell-main-empty">
        <div className="v3-blank-mascot">
          <XiaoyangOrb mood="hello" size={72} />
        </div>
        <h2>没有打开的标签</h2>
        <p>在左边的 Agent 列表点一个，它会在这里以标签打开。</p>
        <div className="v3-blank-actions">
          {rows.map((r) => (
            <button key={r.label} className="v3-blank-row" onClick={r.run}>
              <span className="grow">{r.label}</span>
              {r.keys ? <span className="v3-keys-text">{r.keys}</span> : null}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

const MAX_KEPT_AGENT_TABS = 64;
export const MAX_HOT_MOUNTED_AGENT_TABS = 10;
export const MAX_LINUX_WEBKIT_HOT_AGENT_TABS = 3;
export const SOFT_MEMORY_PRESSURE_HOT_AGENT_TABS = 3;
export const MEMORY_PRESSURE_HOT_AGENT_TABS = 1;
export const MAX_HOT_MOUNTED_TOTAL_PANES = 16;
export const MAX_LINUX_WEBKIT_HOT_TOTAL_PANES = 6;
export const SOFT_MEMORY_PRESSURE_HOT_TOTAL_PANES = 6;
export const MEMORY_PRESSURE_HOT_TOTAL_PANES = 1;
export const MAX_HOT_MOUNTED_NON_AGENT_TABS = 6;
const MAX_KEPT_NON_AGENT_TABS = 6;
const MAX_PREWARMED_AGENT_TABS = 0;
const BOOT_HYDRATE_IDLE_MS = 300;

export function resolveHotAgentTabCap(opts?: {
  userAgent?: string;
  platform?: string;
  memoryPressure?: boolean;
  softMemoryPressure?: boolean;
}): number {
  if (opts?.memoryPressure) return MEMORY_PRESSURE_HOT_AGENT_TABS;
  const baseCap = isLinuxWebKitUserAgent(opts?.userAgent, opts?.platform)
    ? MAX_LINUX_WEBKIT_HOT_AGENT_TABS
    : MAX_HOT_MOUNTED_AGENT_TABS;
  if (opts?.softMemoryPressure) {
    return Math.min(baseCap, SOFT_MEMORY_PRESSURE_HOT_AGENT_TABS);
  }
  return baseCap;
}

export function resolveHotTotalPaneCap(opts?: {
  userAgent?: string;
  platform?: string;
  memoryPressure?: boolean;
  softMemoryPressure?: boolean;
}): number {
  if (opts?.memoryPressure) return MEMORY_PRESSURE_HOT_TOTAL_PANES;
  const baseCap = isLinuxWebKitUserAgent(opts?.userAgent, opts?.platform)
    ? MAX_LINUX_WEBKIT_HOT_TOTAL_PANES
    : MAX_HOT_MOUNTED_TOTAL_PANES;
  if (opts?.softMemoryPressure) {
    return Math.min(baseCap, SOFT_MEMORY_PRESSURE_HOT_TOTAL_PANES);
  }
  return baseCap;
}

/**
 * Selects the bounded hot-DOM mounted tab set inside the 64-tab logical keep-alive history:
 * - Always mounts `activeId` (zero-flash foreground), regardless of its split pane count.
 * - Keeps at most `maxHotAgentTabs` most-recently-active agent tabs + `maxHotNonAgentTabs` non-agent tabs
 *   live in the DOM, and when `paneCountByTab` / `maxHotTotalPanes` is provided, stops mounting background
 *   tabs once `totalPanes + tabPaneCount > paneCap` so split-heavy tabs cannot blow past the total pane budget.
 * - Logical tabs ranked beyond the hot window remain tracked in `keptAgentIds` (up to `MAX_KEPT_AGENT_TABS = 64`)
 *   and rehydrate ChatUI synchronously from `sessionEventsCache` on Frame 0 when re-entered.
 */
export function selectHotMountedTabIds(opts: {
  activeId: string | null;
  bootHydrated: boolean;
  keptAgentIds: readonly string[];
  keptNonAgentIds: readonly string[];
  maxHotAgentTabs?: number;
  maxHotNonAgentTabs?: number;
  paneCountByTab?: ReadonlyMap<string, number>;
  maxHotTotalPanes?: number;
}): Set<string> {
  if (!opts.bootHydrated && opts.activeId) return new Set([opts.activeId]);
  const agentCap = Math.max(1, opts.maxHotAgentTabs ?? MAX_HOT_MOUNTED_AGENT_TABS);
  const nonAgentCap = Math.max(1, opts.maxHotNonAgentTabs ?? MAX_HOT_MOUNTED_NON_AGENT_TABS);
  const enforcePaneCap = opts.paneCountByTab !== undefined || opts.maxHotTotalPanes !== undefined;
  const rawPaneCap = opts.maxHotTotalPanes ?? MAX_HOT_MOUNTED_TOTAL_PANES;
  const paneCap = Number.isFinite(rawPaneCap) ? Math.max(1, Math.floor(rawPaneCap)) : MAX_HOT_MOUNTED_TOTAL_PANES;
  const paneCountOf = (id: string): number => {
    const raw = opts.paneCountByTab?.get(id);
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return 1;
    return Math.floor(raw);
  };
  const set = new Set<string>();
  let agentCount = 0;
  let nonAgentCount = 0;
  let totalPanes = 0;
  if (opts.activeId) {
    set.add(opts.activeId);
    if (opts.keptAgentIds.includes(opts.activeId)) agentCount += 1;
    else if (opts.keptNonAgentIds.includes(opts.activeId)) nonAgentCount += 1;
    totalPanes += paneCountOf(opts.activeId);
  }
  for (const id of opts.keptAgentIds) {
    if (set.has(id)) continue;
    if (agentCount >= agentCap) break;
    const panes = paneCountOf(id);
    if (enforcePaneCap && totalPanes + panes > paneCap) continue;
    set.add(id);
    agentCount += 1;
    totalPanes += panes;
  }
  for (const id of opts.keptNonAgentIds) {
    if (set.has(id)) continue;
    if (nonAgentCount >= nonAgentCap) break;
    const panes = paneCountOf(id);
    if (enforcePaneCap && totalPanes + panes > paneCap) continue;
    set.add(id);
    nonAgentCount += 1;
    totalPanes += panes;
  }
  return set;
}

function areTabStageLayoutsEqual(a: ShellTab, b: ShellTab): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.kind !== b.kind || a.primaryPaneId !== b.primaryPaneId) return false;
  if (a.split !== b.split) {
    if (!a.split || !b.split) return false;
    if (
      a.split.root !== b.split.root ||
      a.split.focusedPaneId !== b.split.focusedPaneId ||
      a.split.zoomedPaneId !== b.split.zoomedPaneId
    ) {
      return false;
    }
  }
  if (a.split) return true;
  if (a.kind === "agent" && b.kind === "agent") {
    return a.agentKey === b.agentKey && a.mode === b.mode;
  }
  if (a.kind === "file" && b.kind === "file") {
    return (
      a.agentKey === b.agentKey &&
      a.path === b.path &&
      a.title === b.title &&
      a.absPath === b.absPath &&
      a.line === b.line &&
      a.endLine === b.endLine &&
      a.spaceKey === b.spaceKey
    );
  }
  if (a.kind === "diff" && b.kind === "diff") {
    return (
      a.deviceId === b.deviceId &&
      a.agentKey === b.agentKey &&
      a.cwd === b.cwd &&
      a.path === b.path &&
      a.staged === b.staged &&
      a.commit === b.commit &&
      a.title === b.title &&
      a.spaceKey === b.spaceKey
    );
  }
  if (a.kind === "portal" && b.kind === "portal") {
    return (
      a.hostId === b.hostId &&
      a.agentKey === b.agentKey &&
      a.title === b.title &&
      a.activePortalId === b.activePortalId &&
      a.spaceKey === b.spaceKey
    );
  }
  if (a.kind === "ai-browser" && b.kind === "ai-browser") {
    return (
      a.hostId === b.hostId &&
      a.spaceId === b.spaceId &&
      a.title === b.title &&
      a.portalId === b.portalId &&
      a.spaceKey === b.spaceKey &&
      a.globalPinned === b.globalPinned
    );
  }
  if (a.kind === "web" && b.kind === "web") {
    return (
      a.webId === b.webId &&
      a.url === b.url &&
      a.title === b.title &&
      a.browserSpaceId === b.browserSpaceId &&
      a.spaceKey === b.spaceKey &&
      a.globalPinned === b.globalPinned
    );
  }
  return false;
}

const TabStage = memo(
  function TabStage({
    tab,
    tabActive,
    draggingPaneId,
    onDraggingPaneChange,
    onSplitNewTerminal,
  }: {
    tab: ShellTab;
    tabActive: boolean;
    draggingPaneId: string | null;
    onDraggingPaneChange: (paneId: string | null) => void;
    onSplitNewTerminal: (tabId: string, paneId: string, direction: SplitDirection) => void;
  }) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const splitRoot = tab.split?.root;
  const splitZoomed = tab.split?.zoomedPaneId;
  const standaloneTabDep = splitRoot ? null : tab;
  const splitLayout = useMemo(
    () => computeSplitLayout(splitRoot ?? tabRootNode(tab), splitZoomed),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [splitRoot, splitZoomed, tab.kind, tab.id, standaloneTabDep],
  );
  const modHeld = modifierChordStore.use((c) => c !== null);
  const portalShellSig = liveStore.use((s) => {
    if (!tabActive) return "";
    const parts: string[] = [];
    for (const item of splitLayout.leaves) {
      if (!item.visible || item.leaf.content.kind !== "agent") continue;
      const key = item.leaf.content.agentKey;
      if (!key) continue;
      parts.push(`${key}:${lookupAgentByKey(s.agents, key)?.isShell ? 1 : 0}`);
    }
    return parts.join("|");
  });
  const slotKeys = useMemo(
    () => stableSplitLeafKeys(splitLayout.leaves.map((x) => x.leaf)),
    [splitLayout.leaves],
  );
  const portalHostPaneIds = useMemo(() => {
    const hosts = new Set<string>();
    if (!tabActive) return hosts;
    const agentsMap = liveStore.get().agents;
    const byAgent = new Map<string, Array<{ id: string; mode: AgentPaneMode }>>();
    for (const item of splitLayout.leaves) {
      if (!item.visible || item.leaf.content.kind !== "agent") continue;
      const key = item.leaf.content.agentKey;
      if (!key) continue;
      const resolvedMode = resolveAgentMode(item.leaf.content.mode, lookupAgentByKey(agentsMap, key));
      const list = byAgent.get(key) ?? [];
      list.push({ id: item.leaf.id, mode: resolvedMode });
      byAgent.set(key, list);
    }
    for (const list of byAgent.values()) {
      const picked = list.find((x) => x.mode === "term") ?? list[0];
      if (picked) hosts.add(picked.id);
    }
    return hosts;
  }, [portalShellSig, splitLayout.leaves, tabActive]);
  const focusedId = focusedLeafOfTab(tab).id;
  const focusedUnit = useMemo(
    () => splitLayout.leaves.find((x) => x.leaf.id === focusedId)?.unit ?? null,
    [focusedId, splitLayout.leaves],
  );
  const isSplit = splitLayout.leaves.length > 1;
  const zoomedId = tab.split?.zoomedPaneId ?? null;
  const [sashDragging, setSashDragging] = useState(false);
  const prevUnitsRef = useRef<Map<string, UnitRect> | null>(null);
  const prevFocusedIdRef = useRef<string | null>(null);
  const slotElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const sashElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const liveRootRef = useRef<SplitNode>(tabRootNode(tab));
  const motionRafRef = useRef<number>(0);

  if (!sashDragging) {
    liveRootRef.current = tabRootNode(tab);
  }

  const applyDirectSplitCss = useCallback(
    (root: SplitNode) => {
      const computed = computeSplitLayout(root, zoomedId);
      for (const item of computed.leaves) {
        const el = slotElsRef.current.get(item.leaf.id);
        if (!el) continue;
        el.style.left = item.css.left;
        el.style.top = item.css.top;
        el.style.width = item.css.width;
        el.style.height = item.css.height;
      }
      for (const sh of computed.sashes) {
        const el = sashElsRef.current.get(sh.id);
        if (!el) continue;
        el.style.left = sh.css.left;
        el.style.top = sh.css.top;
        el.style.width = sh.css.width;
        el.style.height = sh.css.height;
      }
    },
    [zoomedId],
  );

  const handleSashStart = useCallback(() => {
    liveRootRef.current = tabRootNode(tab);
    applyDirectSplitCss(liveRootRef.current);
    setInteractiveResizeActive(true);
  }, [applyDirectSplitCss, tab]);

  const handleSashMove = useCallback(
    (branchId: string, index: number, deltaFraction: number) => {
      const nextRoot = resizeSplitPair(liveRootRef.current, branchId, index, deltaFraction);
      if (nextRoot === liveRootRef.current) return;
      liveRootRef.current = nextRoot;
      applyDirectSplitCss(nextRoot);
    },
    [applyDirectSplitCss],
  );

  const handleSashEnd = useCallback(() => {
    const finalRoot = liveRootRef.current;
    if (finalRoot !== tabRootNode(tab)) {
      commitTabSplitRoot(tab.id, finalRoot);
    }
    setInteractiveResizeActive(false);
  }, [tab]);

  useLayoutEffect(() => {
    const prevUnits = prevUnitsRef.current;
    const prevFocusedId = prevFocusedIdRef.current;
    const nextUnits = new Map<string, UnitRect>();
    for (const item of splitLayout.leaves) {
      nextUnits.set(item.leaf.id, item.unit);
    }
    prevUnitsRef.current = nextUnits;
    prevFocusedIdRef.current = focusedId;

    if (motionRafRef.current) {
      cancelAnimationFrame(motionRafRef.current);
      motionRafRef.current = 0;
    }
    const stageEl = stageRef.current;
    if (stageEl) delete stageEl.dataset.splitAnimating;

    const applyRect = (el: HTMLDivElement, css: CssRect) => {
      if (el.style.left !== css.left) el.style.left = css.left;
      if (el.style.top !== css.top) el.style.top = css.top;
      if (el.style.width !== css.width) el.style.width = css.width;
      if (el.style.height !== css.height) el.style.height = css.height;
    };

    const syncAuthoritativeCss = () => {
      for (const item of splitLayout.leaves) {
        const el = slotElsRef.current.get(item.leaf.id);
        if (!el) continue;
        applyRect(el, item.css);
      }
    };

    const reducedMotion =
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    if (!stageEl || !prevUnits || sashDragging || zoomedId || reducedMotion || prevUnits.size === nextUnits.size) {
      if (!sashDragging) syncAuthoritativeCss();
      return;
    }

    const prevFocusedUnit = prevFocusedId ? prevUnits.get(prevFocusedId) : undefined;
    const tracks: Array<{ el: HTMLDivElement; from: UnitRect; to: UnitRect; finalCss: CssRect }> = [];
    for (const item of splitLayout.leaves) {
      if (!item.visible) continue;
      const el = slotElsRef.current.get(item.leaf.id);
      if (!el) continue;
      const from = prevUnits.get(item.leaf.id) ?? collapsedEntryUnitRect(item.unit, prevFocusedUnit);
      tracks.push({ el, from, to: item.unit, finalCss: item.css });
    }
    if (!tracks.length) {
      syncAuthoritativeCss();
      return;
    }

    beginSplitMotion(SPLIT_MOTION_MS + 25);
    reportSplitTransitionPerf(nextUnits.size > prevUnits.size ? "open" : "close", nextUnits.size);

    stageEl.dataset.splitAnimating = "true";
    // Paint t=0 synchronously before browser composite so there is zero 1-frame snap.
    for (const tr of tracks) {
      applyRect(tr.el, unitRectToCss(tr.from));
    }

    const startTime = typeof performance !== "undefined" ? performance.now() : Date.now();
    const step = (now: number) => {
      const elapsed = Math.max(0, now - startTime);
      const t = Math.min(1, elapsed / SPLIT_MOTION_MS);
      const eased = easeOutQuart(t);
      if (t >= 1) {
        motionRafRef.current = 0;
        for (const tr of tracks) {
          applyRect(tr.el, tr.finalCss);
        }
        delete stageEl.dataset.splitAnimating;
        return;
      }
      for (const tr of tracks) {
        applyRect(tr.el, unitRectToCss(lerpUnitRect(tr.from, tr.to, eased)));
      }
      motionRafRef.current = requestAnimationFrame(step);
    };
    motionRafRef.current = requestAnimationFrame(step);

    return () => {
      if (motionRafRef.current) {
        cancelAnimationFrame(motionRafRef.current);
        motionRafRef.current = 0;
      }
      delete stageEl.dataset.splitAnimating;
    };
  }, [focusedId, sashDragging, splitLayout.leaves, zoomedId]);

  const handleSashDraggingChange = useCallback(
    (dragging: boolean) => {
      setSashDragging(dragging);
      if (dragging) reportSplitTransitionPerf("sash", splitLayout.leaves.length);
    },
    [splitLayout.leaves.length],
  );

  return (
    <div ref={stageRef} className="v3-split-stage" data-sash-dragging={sashDragging ? "true" : "false"}>
      {splitLayout.leaves.map((item, idx) => (
        <SplitPaneSlot
          key={slotKeys[idx]!}
          paneKey={slotKeys[idx]!}
          tabId={tab.id}
          item={item}
          isSplit={isSplit}
          splitPaneCount={splitLayout.leaves.length}
          isFocused={item.leaf.id === focusedId}
          isZoomed={zoomedId === item.leaf.id}
          focusedUnit={modHeld ? focusedUnit : null}
          tabActive={tabActive}
          portalHost={portalHostPaneIds.has(item.leaf.id)}
          draggingPaneId={tabActive ? draggingPaneId : null}
          slotElsRef={slotElsRef}
          onDraggingPaneChange={onDraggingPaneChange}
          onSplitNewTerminal={onSplitNewTerminal}
        />
      ))}
      {tabActive
        ? splitLayout.sashes.map((sash) => (
            <SplitSash
              key={sash.id}
              tabId={tab.id}
              sash={sash}
              stageRef={stageRef}
              sashElsRef={sashElsRef}
              onStartDrag={handleSashStart}
              onMoveDrag={handleSashMove}
              onEndDrag={handleSashEnd}
              onDraggingChange={handleSashDraggingChange}
            />
          ))
        : null}
    </div>
  );
  },
  (prev, next) => {
    if (prev.tabActive !== next.tabActive) return false;
    if (
      prev.onSplitNewTerminal !== next.onSplitNewTerminal ||
      prev.onDraggingPaneChange !== next.onDraggingPaneChange
    ) {
      return false;
    }
    if (!areTabStageLayoutsEqual(prev.tab, next.tab)) return false;
    // Hidden TabStages freeze completely and ignore draggingPaneId changes while inactive.
    if (!prev.tabActive && !next.tabActive) return true;
    return prev.draggingPaneId === next.draggingPaneId;
  },
);

type WorkbenchPressure = "none" | "soft" | "hard";

// The workbench unmounts in assistant mode. Listen in the persistent shell so
// a remount cannot prewarm tabs before the next native pressure sample.
export function useWorkbenchPressure(): WorkbenchPressure {
  const [level, setLevel] = useState<WorkbenchPressure>("none");
  useEffect(() => {
    if (typeof window === "undefined") return;
    // Kernel and process footprint have independent recovery signals. Retain
    // each source's strongest level until *that* source announces recovery.
    const active = new Map<"kernel" | "footprint", "hard" | "soft">();
    const update = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: string; level?: string }>).detail;
      const source = detail?.source === "macos-kernel" ? "kernel" : "footprint";
      if (event.type === "pocket:memory-pressure-clear") active.delete(source);
      else if (active.get(source) !== "hard") active.set(source, detail?.level === "soft" ? "soft" : "hard");
      setLevel(active.get("kernel") === "hard" || active.get("footprint") === "hard"
        ? "hard" : active.size ? "soft" : "none");
    };
    window.addEventListener("pocket:memory-pressure", update);
    window.addEventListener("pocket:memory-pressure-clear", update);
    return () => {
      window.removeEventListener("pocket:memory-pressure", update);
      window.removeEventListener("pocket:memory-pressure-clear", update);
    };
  }, []);
  return level;
}

export const ShellMain = memo(function ShellMain({
  hidden = false,
  memoryPressureLevel = "none",
  onNewTerminal,
  onNewAgent,
  onSplitNewTerminal,
}: {
  hidden?: boolean;
  memoryPressureLevel?: WorkbenchPressure;
  onNewTerminal: () => void;
  onNewAgent: () => void;
  onSplitNewTerminal: (tabId: string, paneId: string, direction: SplitDirection) => void;
}) {
  const tabs = shellStore.use((s) => s.tabs);
  const rawActive = shellStore.use((s) => s.active);
  const selectedSpace = shellStore.use((s) => s.selectedSpace);
  const activeBySpace = shellStore.use((s) => s.activeBySpace);
  const dirtyFilePanes = dirtyFilePanesStore.use((s) => s);
  const spaceCloseEntries = spaceCloseStore.use((s) => s.entries);
  const activeId = liveStore.use((s) => {
    const byKey = getAgentByKeyIndex(s.agents);
    return spaceCloseEntries !== undefined
      ? activeTabWithDetachedDirty(tabs, rawActive, selectedSpace, activeBySpace, (k) => byKey.get(k), s.spaces, dirtyFilePanes)
      : null;
  });
  const active = tabs.find((t) => t.id === activeId) ?? null;
  const [draggingPaneId, setDraggingPaneId] = useState<string | null>(null);
  const keptAgentIdsRef = useRef<string[]>([]);
  const keptNonAgentIdsRef = useRef<string[]>([]);
  const [prewarmedIds, setPrewarmedIds] = useState<string[]>([]);
  const memoryPressureLevelRef = useRef(memoryPressureLevel);
  memoryPressureLevelRef.current = memoryPressureLevel;
  const [bootHydrated, setBootHydrated] = useState(false);
  const mountedCountRef = useRef(0);

  useEffect(() => {
    if (memoryPressureLevel !== "none") setPrewarmedIds(prev => prev.length ? [] : prev);
  }, [memoryPressureLevel]);

  const pressureCapOpts = useMemo(
    () => ({
      memoryPressure: memoryPressureLevel === "hard",
      softMemoryPressure: memoryPressureLevel === "soft",
    }),
    [memoryPressureLevel],
  );

  useEffect(() => {
    const id = window.setTimeout(() => setBootHydrated(true), BOOT_HYDRATE_IDLE_MS);
    return () => window.clearTimeout(id);
  }, []);
  const initialActiveIdRef = useRef(activeId);
  useEffect(() => {
    if (!bootHydrated && activeId && initialActiveIdRef.current && activeId !== initialActiveIdRef.current) {
      setBootHydrated(true);
    }
  }, [activeId, bootHydrated]);

  const agentTabIds = useMemo(
    () => new Set(tabs.filter((t) => tabLeaves(t).some((l) => l.content.kind === "agent")).map((t) => t.id)),
    [tabs],
  );
  const nonAgentTabIds = useMemo(
    () => new Set(tabs.filter((t) => !agentTabIds.has(t.id)).map((t) => t.id)),
    [agentTabIds, tabs],
  );
  const retainableNonAgentTabIds = useMemo(
    () =>
      new Set(
        tabs
          .filter(
            (t) =>
              !agentTabIds.has(t.id) &&
              (isBackgroundRetainableNonAgentTab(t) ||
                tabLeaves(t).some((l) => Boolean(dirtyFilePanes[l.id]))),
          )
          .map((t) => t.id),
      ),
    [agentTabIds, dirtyFilePanes, tabs],
  );
  const keptAgentIds = useMemo(() => {
    const pruned = keptAgentIdsRef.current.filter((id) => agentTabIds.has(id));
    const ordered =
      activeId && agentTabIds.has(activeId)
        ? [activeId, ...pruned.filter((id) => id !== activeId)]
        : [...pruned];
    for (const id of prewarmedIds) {
      if (agentTabIds.has(id) && !ordered.includes(id)) {
        ordered.push(id);
      }
    }
    const next = ordered.slice(0, memoryPressureLevel === "none" ? MAX_KEPT_AGENT_TABS : resolveHotAgentTabCap(pressureCapOpts));
    keptAgentIdsRef.current = next;
    return next;
  }, [activeId, agentTabIds, prewarmedIds, memoryPressureLevel, pressureCapOpts]);

  const keptNonAgentIds = useMemo(() => {
    const pruned = keptNonAgentIdsRef.current.filter((id) => retainableNonAgentTabIds.has(id));
    const base =
      activeId && nonAgentTabIds.has(activeId)
        ? [activeId, ...pruned.filter((id) => id !== activeId)].slice(0, MAX_KEPT_NON_AGENT_TABS)
        : pruned.slice(0, MAX_KEPT_NON_AGENT_TABS);
    const next = [...base];
    for (const t of tabs) {
      if (!agentTabIds.has(t.id) && !next.includes(t.id) && tabLeaves(t).some((l) => Boolean(dirtyFilePanes[l.id]))) next.push(t.id);
    }
    keptNonAgentIdsRef.current = next.filter((id) => retainableNonAgentTabIds.has(id));
    return next;
  }, [activeId, agentTabIds, dirtyFilePanes, nonAgentTabIds, retainableNonAgentTabIds, tabs]);

  useEffect(() => {
    if (!bootHydrated || tabs.length <= 1 || isLinuxWebKitUserAgent() || memoryPressureLevel !== "none") return;
    let alive = true;
    let timer = 0;
    const activeSet = new Set(keptAgentIds);
    const livePrewarmCount = prewarmedIds.filter((id) => agentTabIds.has(id)).length;
    if (livePrewarmCount >= MAX_PREWARMED_AGENT_TABS || activeSet.size >= resolveHotAgentTabCap(pressureCapOpts)) {
      return;
    }

    const unmountedAgentTabs = tabs.filter((t) => agentTabIds.has(t.id) && !activeSet.has(t.id));
    if (unmountedAgentTabs.length === 0) return;

    const pickCandidate = (): ShellTab | undefined => {
      const live = liveStore.get();
      const byKey = getAgentByKeyIndex(live.agents);
      const lookupNow = (k: string) => byKey.get(k);
      if (selectedSpace) {
        const sameSpace = unmountedAgentTabs.find(
          (t) => tabSpaceKey(t, lookupNow, live.spaces) === selectedSpace,
        );
        if (sameSpace) return sameSpace;
      }
      const activeWork = unmountedAgentTabs.find((t) =>
        tabLeaves(t).some((l) => {
          if (l.content.kind !== "agent") return false;
          const st = lookupNow(l.content.agentKey)?.status;
          return st === "working" || st === "blocked";
        }),
      );
      return activeWork ?? unmountedAgentTabs[0];
    };

    let idleHandle = 0;
    const scheduleTick = () => {
      const runIdlePrewarm = () => {
        if (!alive || isLinuxWebKitUserAgent() || memoryPressureLevelRef.current !== "none") return;
        if (isSplitMotionActive() || isInteractiveResizeActive()) {
          scheduleTick();
          return;
        }
        const cand = pickCandidate();
        if (!cand) return;
        setPrewarmedIds((prev) => {
          const filtered = prev.filter((id) => agentTabIds.has(id));
          if (filtered.includes(cand.id) || filtered.length >= MAX_PREWARMED_AGENT_TABS) return filtered;
          return [...filtered, cand.id];
        });
      };
      if (typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(runIdlePrewarm, { timeout: 2000 });
      } else {
        timer = window.setTimeout(runIdlePrewarm, 1200);
      }
    };

    scheduleTick();
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
      if (idleHandle && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleHandle);
      }
    };
  }, [agentTabIds, bootHydrated, keptAgentIds, memoryPressureLevel, pressureCapOpts, prewarmedIds, selectedSpace, tabs]);

  const paneCountByTab = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tabs) {
      map.set(t.id, Math.max(1, tabLeaves(t).length));
    }
    return map;
  }, [tabs]);

  const mountedTabIds = useMemo(
    () =>
      hidden
        ? new Set<string>()
        : selectHotMountedTabIds({
            activeId,
            bootHydrated,
            keptAgentIds,
            keptNonAgentIds,
            maxHotAgentTabs: resolveHotAgentTabCap(pressureCapOpts),
            paneCountByTab,
            maxHotTotalPanes: resolveHotTotalPaneCap(pressureCapOpts),
          }),
    [activeId, bootHydrated, hidden, keptAgentIds, keptNonAgentIds, paneCountByTab, pressureCapOpts],
  );

  const mountedTabs = useMemo(
    () => tabs.filter((t) => mountedTabIds.has(t.id)),
    [mountedTabIds, tabs],
  );
  mountedCountRef.current = mountedTabs.length;

  useEffect(() => {
    if (typeof window !== "undefined") {
      try {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) sel.removeAllRanges();
      } catch {
        // ignore selection reset edge cases
      }
    }
  }, [activeId]);

  useEffect(() => {
    registerMountedTabsCounter(() => mountedCountRef.current);
    return () => {
      registerMountedTabsCounter(null);
    };
  }, []);

  // Keep native WebViews from unmounted inactive tabs alive in hidden containers so pages never reload on tab switch.
  const inactiveWebLeaves = useMemo(() => {
    const out: Array<{ tabId: string; leafId: string; webId: string; url: string }> = [];
    for (const t of tabs) {
      if (mountedTabIds.has(t.id)) continue;
      for (const leaf of tabLeaves(t)) {
        if (leaf.content.kind === "web") {
          out.push({ tabId: t.id, leafId: leaf.id, webId: leaf.content.webId, url: leaf.content.url });
        }
      }
    }
    return out;
  }, [mountedTabIds, tabs]);

  return (
    <div className="v3-main">
      {!active ? <EmptyMain onNewTerminal={onNewTerminal} onNewAgent={onNewAgent} /> : null}
      {mountedTabs.map((t) => {
        const isTabActive = t.id === active?.id;
        return (
          <div
            key={t.mountKey ?? t.id}
            className={isTabActive ? "v3-tab-layer is-active" : "v3-tab-layer is-hidden"}
            aria-hidden={!isTabActive}
            inert={!isTabActive || undefined}
          >
            <TabStage
              tab={t}
              tabActive={isTabActive}
              draggingPaneId={isTabActive ? draggingPaneId : null}
              onDraggingPaneChange={setDraggingPaneId}
              onSplitNewTerminal={onSplitNewTerminal}
            />
          </div>
        );
      })}
      {inactiveWebLeaves.map((w) => (
        <div key={`bg-web:${w.webId}`} style={{ display: "none" }}>
          <WebPane
            tab={{ id: w.webId, url: w.url }}
            active={false}
            onChange={(patch) => updateWebPane(w.tabId, w.leafId, patch)}
          />
        </div>
      ))}
      <AiBrowserFloatingPiP />
    </div>
  );
});

// Side panel -----------------------------------------------------------------------

const PANEL_TITLE: Record<PanelId, string> = { files: "文件", git: "Git 管理", assistant: "小羊", subagent: "子 Agent" };

function normalizeWorkspaceCwd(cwd: string | undefined): string {
  if (!cwd) return "";
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  return trimmed.replace(/[\\/]+$/, "") || "/";
}

export interface ResolveFilesTargetInput {
  allAgents: readonly Agent[];
  devices: Record<string, { online?: boolean } | undefined>;
  spacesMap?: Record<string, readonly SpaceInfo[] | undefined>;
  selectedSpace: string | null;
  tabAgentKey: string | null;
  /** Optional sibling agent keys from other leaves in the active split tab. */
  tabSiblingAgentKeys?: readonly string[];
  lastAgentKey?: string | null;
  isOptimistic?: (agentKey: string) => boolean;
}

export interface FilesTargetResult {
  agent: Agent | undefined;
  spaceName: string;
  spaceKey: string | null;
  fromSelectedSpace: boolean;
  /** Bound workspace folder of the selected space (even when 0 agents are running inside it). */
  spaceFolder?: string;
  /** Set when the focused draft/space belongs to a space currently in `phase === "closing"`. */
  closingSpaceName?: string;
}

/**
 * Pure resolver for the right-hand Files panel backing Agent.
 * Never selects an unconfirmed optimistic (or offline / cwd-less) agent while a confirmed
 * live sibling exists in the same `deviceId:cwd` or same Space, and never falls back to a
 * different Space's workspace when a valid empty Space is selected.
 */
export function resolveFilesTarget({
  allAgents: rawAll,
  devices,
  spacesMap: rawSpacesMap,
  selectedSpace,
  tabAgentKey,
  tabSiblingAgentKeys = [],
  lastAgentKey = null,
  isOptimistic = isOptimisticAgentKey,
}: ResolveFilesTargetInput): FilesTargetResult {
  const closingEntries = Object.values(spaceCloseStore.get().entries).filter((e) => e.phase === "closing");
  const spacesMap =
    rawSpacesMap && closingEntries.length > 0
      ? Object.fromEntries(Object.entries(rawSpacesMap).map(([h, list]) => [h, Array.isArray(list) ? list.filter((sp) => !isSpaceClosing(h, sp.id, sp.name)) : list]))
      : rawSpacesMap;
  const all = rawAll.filter((a) => !isAgentHiddenBySpaceClose(a, rawSpacesMap?.[a.deviceId]));
  if (closingEntries.length > 0) {
    if (selectedSpace) {
      const sep = selectedSpace.indexOf("\u0000");
      if (sep > 0) {
        const devId = selectedSpace.slice(0, sep), spName = selectedSpace.slice(sep + 1).trim();
        const hs = rawSpacesMap?.[devId];
        const hit = closingEntries.find((e) => e.deviceId === devId && e.spaceName.trim() === spName && !(e.spaceId && Array.isArray(hs) && hs.some((sp) => sp?.id && sp.id !== e.spaceId && sp.name.trim() === spName)));
        if (hit) return { agent: undefined, spaceName: "", spaceKey: null, fromSelectedSpace: false, closingSpaceName: hit.spaceName };
      }
    } else if (tabAgentKey) {
      const rawTabAg = rawAll.find((a) => a.key === tabAgentKey);
      const tabHidden = rawTabAg ? isAgentHiddenBySpaceClose(rawTabAg, rawSpacesMap?.[rawTabAg.deviceId]) : closingEntries.some((e) => e.agentKeys?.includes(tabAgentKey));
      if (tabHidden) {
        const hit = closingEntries.find((e) => e.agentKeys?.includes(tabAgentKey) || (rawTabAg && e.deviceId === rawTabAg.deviceId && e.spaceName.trim() === (agentSpace(rawTabAg) ?? "").trim()));
        return { agent: undefined, spaceName: "", spaceKey: null, fromSelectedSpace: false, closingSpaceName: hit?.spaceName || "空间" };
      }
    }
  }
  const hasCwd = (a: Agent | undefined): a is Agent => Boolean(a && normalizeWorkspaceCwd(a.cwd));
  const withFolder = [
    ...all.filter((a) => hasCwd(a) && !a.isShell),
    ...all.filter((a) => hasCwd(a) && a.isShell),
  ];

  const isConfirmedLive = (a: Agent): boolean =>
    !isOptimistic(a.key) && devices[a.deviceId]?.online !== false;

  const pickConfirmedLive = (pool: readonly Agent[]): Agent | undefined =>
    pool.find((a) => !isOptimistic(a.key) && devices[a.deviceId]?.online === true) ??
    pool.find((a) => !isOptimistic(a.key) && devices[a.deviceId]?.online !== false);

  const pickBest = (pool: readonly Agent[]): Agent | undefined =>
    pickConfirmedLive(pool) ??
    pool.find((a) => devices[a.deviceId]?.online === true) ??
    pool.find((a) => !isOptimistic(a.key)) ??
    pool[0];

  const findPreferredKey = (
    pool: readonly Agent[],
    keys: readonly (string | null | undefined)[],
  ): Agent | undefined => {
    for (const k of keys) {
      if (!k) continue;
      const hit = pool.find((a) => a.key === k && isConfirmedLive(a));
      if (hit) return hit;
    }
    return undefined;
  };

  const tabAgentAll = tabAgentKey ? all.find((a) => a.key === tabAgentKey) : undefined;

  let spaceExists = false;
  let selDevId = "";
  let selSpName = "";
  let selSpaceInfo: SpaceInfo | undefined;
  if (selectedSpace) {
    const [devId, spName] = selectedSpace.split("\u0000");
    selDevId = devId ?? "";
    selSpName = spName ?? "";
    selSpaceInfo = selDevId ? (spacesMap?.[selDevId] ?? []).find((sp) => sp.name === selSpName) : undefined;
    spaceExists =
      Boolean(selSpaceInfo) ||
      all.some((a) => a.deviceId === selDevId && (agentSpace(a) ?? "") === selSpName);
  }

  if (selectedSpace && spaceExists) {
    const matches = withFolder.filter((a) => a.deviceId === selDevId && (agentSpace(a) ?? "") === selSpName);
    const tabInSpace = tabAgentKey ? matches.find((a) => a.key === tabAgentKey) : undefined;
    const tabAllInSpace =
      tabAgentAll && tabAgentAll.deviceId === selDevId && (agentSpace(tabAgentAll) ?? "") === selSpName
        ? tabAgentAll
        : undefined;

    let picked: Agent | undefined;
    if (tabInSpace && isConfirmedLive(tabInSpace)) {
      picked = tabInSpace;
    } else if (tabAllInSpace) {
      const desiredCwd = normalizeWorkspaceCwd(tabAllInSpace.cwd);
      const sameSpaceSameCwd = desiredCwd
        ? matches.filter((a) => normalizeWorkspaceCwd(a.cwd) === desiredCwd)
        : [];
      const sameDeviceSameCwd = desiredCwd
        ? withFolder.filter((a) => a.deviceId === selDevId && normalizeWorkspaceCwd(a.cwd) === desiredCwd)
        : [];
      picked =
        (sameSpaceSameCwd.length
          ? findPreferredKey(sameSpaceSameCwd, [lastAgentKey, ...tabSiblingAgentKeys]) ??
            pickConfirmedLive(sameSpaceSameCwd)
          : undefined) ??
        findPreferredKey(matches, [lastAgentKey, ...tabSiblingAgentKeys]) ??
        pickConfirmedLive(matches) ??
        (sameDeviceSameCwd.length
          ? findPreferredKey(sameDeviceSameCwd, [lastAgentKey, ...tabSiblingAgentKeys]) ??
            pickConfirmedLive(sameDeviceSameCwd)
          : undefined) ??
        (tabInSpace && (devices[tabInSpace.deviceId]?.online !== false || !isOptimistic(tabInSpace.key))
          ? tabInSpace
          : undefined) ??
        pickBest(matches);
    } else {
      picked =
        findPreferredKey(matches, [lastAgentKey, ...tabSiblingAgentKeys]) ??
        pickBest(matches);
    }

    const boundFolder = selSpaceInfo?.folder?.trim() || undefined;
    return {
      agent: picked,
      spaceName: selSpName || "未分空间",
      spaceKey: selectedSpace,
      fromSelectedSpace: true,
      ...(boundFolder ? { spaceFolder: boundFolder } : {}),
    };
  }

  const fromTab = tabAgentKey ? withFolder.find((a) => a.key === tabAgentKey) : undefined;
  let picked: Agent | undefined;
  if (fromTab && isConfirmedLive(fromTab)) {
    picked = fromTab;
  } else if (tabAgentKey) {
    const desiredDevId = tabAgentAll?.deviceId ?? (tabAgentKey.includes("/") ? tabAgentKey.split("/")[0] : undefined);
    const desiredCwd = normalizeWorkspaceCwd(tabAgentAll?.cwd);
    const desiredSp = tabAgentAll ? (agentSpace(tabAgentAll) ?? "") : undefined;
    const sameDevicePool = desiredDevId ? withFolder.filter((a) => a.deviceId === desiredDevId) : [];
    const sameDeviceCwd =
      desiredDevId && desiredCwd
        ? sameDevicePool.filter((a) => normalizeWorkspaceCwd(a.cwd) === desiredCwd)
        : [];
    const sameDeviceSpace =
      desiredDevId && desiredSp
        ? sameDevicePool.filter((a) => (agentSpace(a) ?? "") === desiredSp)
        : [];
    const fromTabOnline = Boolean(fromTab && devices[fromTab.deviceId]?.online !== false);
    if (fromTabOnline && fromTab) {
      // Focused tab is an online agent with valid cwd (e.g. brand-new optimistic terminal on Device B):
      // prefer a confirmed live sibling in the same deviceId+cwd (or same non-empty space on the same device),
      // else keep `fromTab` itself — NEVER cross-device hijack to another machine!
      picked =
        (sameDeviceCwd.length
          ? findPreferredKey(sameDeviceCwd, [lastAgentKey, ...tabSiblingAgentKeys]) ??
            pickConfirmedLive(sameDeviceCwd)
          : undefined) ??
        (sameDeviceSpace.length
          ? findPreferredKey(sameDeviceSpace, [lastAgentKey, ...tabSiblingAgentKeys]) ??
            pickConfirmedLive(sameDeviceSpace)
          : undefined) ??
        fromTab;
    } else {
      const tabOnlineNoCwd = Boolean(tabAgentAll && devices[tabAgentAll.deviceId]?.online !== false);
      picked =
        (sameDeviceCwd.length
          ? findPreferredKey(sameDeviceCwd, [lastAgentKey, ...tabSiblingAgentKeys]) ??
            pickConfirmedLive(sameDeviceCwd)
          : undefined) ??
        (sameDeviceSpace.length
          ? findPreferredKey(sameDeviceSpace, [lastAgentKey, ...tabSiblingAgentKeys]) ??
            pickConfirmedLive(sameDeviceSpace)
          : undefined) ??
        (tabOnlineNoCwd && sameDevicePool.length
          ? findPreferredKey(sameDevicePool, [lastAgentKey, ...tabSiblingAgentKeys]) ??
            pickConfirmedLive(sameDevicePool)
          : undefined) ??
        findPreferredKey(withFolder, [...tabSiblingAgentKeys, lastAgentKey]) ??
        pickBest(withFolder);
    }
  } else {
    picked =
      findPreferredKey(withFolder, [...tabSiblingAgentKeys, lastAgentKey]) ??
      pickBest(withFolder);
  }

  return {
    agent: picked,
    spaceName: picked ? (agentSpace(picked) || homeFolder(picked.cwd) || "") : "",
    spaceKey: selectedSpace,
    fromSelectedSpace: false,
  };
}

export interface ResolveGitTargetInput {
  filesTarget: FilesTargetResult;
  focusedContent: PaneContent | null;
  selectedSpace: string | null;
  spacesMap: Record<string, readonly SpaceInfo[] | undefined>;
  devices: Record<string, { online?: boolean } | undefined>;
  isOptimistic?: (agentKey: string) => boolean;
}

export interface GitTargetResult {
  deviceId: string | undefined;
  agent: Agent | undefined;
  cwd: string | undefined;
  spaceName: string;
  spaceKey: string | null;
}

/**
 * Pure resolver for the right-hand Git panel target.
 * Keeps `cwd` immediately usable during split/optimistic creation while avoiding binding
 * `agent` to an unconfirmed optimistic agent key.
 */
export function resolveGitTarget({ filesTarget, focusedContent, selectedSpace, spacesMap: rawSpacesMap, devices, isOptimistic = isOptimisticAgentKey }: ResolveGitTargetInput): GitTargetResult {
  if (filesTarget.closingSpaceName) return { deviceId: undefined, agent: undefined, cwd: undefined, spaceName: "", spaceKey: null };
  const hasClosing = Object.values(spaceCloseStore.get().entries).some((e) => e.phase === "closing");
  const spacesMap = hasClosing ? Object.fromEntries(Object.entries(rawSpacesMap).map(([h, list]) => [h, Array.isArray(list) ? list.filter((sp) => !isSpaceClosing(h, sp.id, sp.name)) : list])) : rawSpacesMap;
  const confirmedAgent = filesTarget.agent && !isOptimistic(filesTarget.agent.key) ? filesTarget.agent : undefined;

  if (focusedContent?.kind === "diff") {
    return {
      deviceId: focusedContent.deviceId,
      agent: confirmedAgent,
      cwd: focusedContent.cwd,
      spaceName: focusedContent.cwd.split(/[\\/]/).filter(Boolean).pop() || "",
      spaceKey: focusedContent.spaceKey ?? selectedSpace,
    };
  }
  if (selectedSpace) {
    const [devId, spName] = selectedSpace.split("\u0000") as [string, string];
    const spInfo = (spacesMap[devId] ?? []).find((s) => s.name === spName);
    if (filesTarget.fromSelectedSpace && filesTarget.agent?.cwd) {
      return {
        deviceId: filesTarget.agent.deviceId,
        agent: confirmedAgent,
        cwd: filesTarget.agent.cwd,
        spaceName: spName || filesTarget.spaceName,
        spaceKey: selectedSpace,
      };
    }
    if (spInfo?.folder) {
      return {
        deviceId: devId,
        agent: undefined,
        cwd: spInfo.folder,
        spaceName: spInfo.name,
        spaceKey: selectedSpace,
      };
    }
    if (spInfo || filesTarget.fromSelectedSpace) {
      return {
        deviceId: devId || undefined,
        agent: undefined,
        cwd: undefined,
        spaceName: spInfo?.name || spName || filesTarget.spaceName,
        spaceKey: selectedSpace,
      };
    }
  }
  if (filesTarget.agent?.cwd) {
    return {
      deviceId: filesTarget.agent.deviceId,
      agent: confirmedAgent,
      cwd: filesTarget.agent.cwd,
      spaceName: filesTarget.spaceName,
      spaceKey: selectedSpace,
    };
  }
  for (const [devId, list] of Object.entries(spacesMap)) {
    if (devices[devId]?.online === false) continue;
    const hit = list?.find((s) => s.folder);
    if (hit) {
      return {
        deviceId: devId,
        agent: undefined,
        cwd: hit.folder,
        spaceName: hit.name,
        spaceKey: `${devId}\u0000${hit.name}`,
      };
    }
  }
  return { deviceId: undefined, agent: undefined, cwd: undefined, spaceName: "", spaceKey: selectedSpace };
}

/** Resolves the Space and backing Agent for the right-hand Files panel without any Agent dropdown. */
function useFilesTarget(enabled = true): FilesTargetResult {
  const tabs = shellStore.use((s) => (enabled ? s.tabs : EMPTY_TABS));
  const activeId = shellStore.use((s) => (enabled ? s.active : null));
  const selectedSpace = shellStore.use((s) => (enabled ? s.selectedSpace : null));
  const optimisticVersion = useSyncExternalStore(
    subscribeOptimisticAgents,
    getOptimisticAgentsVersion,
    getOptimisticAgentsVersion,
  );
  const active = enabled ? tabs.find((t) => t.id === activeId) : undefined;
  const focusedLeaf = active ? focusedLeafOfTab(active) : null;
  const focusedContent = focusedLeaf?.content ?? null;
  const tabAgentKey =
    focusedContent?.kind === "agent" || focusedContent?.kind === "file" || focusedContent?.kind === "portal"
      ? focusedContent.agentKey
      : focusedContent?.kind === "diff"
        ? focusedContent.agentKey ?? null
        : null;
  const tabSiblingAgentKeys = useMemo(() => {
    if (!active || !focusedLeaf) return EMPTY_STRING_ARRAY;
    const keys: string[] = [];
    for (const leaf of tabLeaves(active)) {
      if (leaf.id === focusedLeaf.id) continue;
      const c = leaf.content;
      const k =
        c.kind === "agent" || c.kind === "file" || c.kind === "portal"
          ? c.agentKey
          : c.kind === "diff"
            ? c.agentKey ?? null
            : null;
      if (k && !keys.includes(k)) keys.push(k);
    }
    return keys.length > 0 ? keys : EMPTY_STRING_ARRAY;
  }, [active, focusedLeaf]);
  const lastKeyRef = useRef<string | null>(null);
  const spaceCloseEntries = spaceCloseStore.use((s) => (enabled ? s.entries : null));

  const filesTargetSig = liveStore.use((s) => {
    if (!enabled) return "";
    const res = resolveFilesTarget({
      allAgents: allAgents(s.agents),
      devices: s.devices,
      spacesMap: s.spaces,
      selectedSpace,
      tabAgentKey,
      tabSiblingAgentKeys,
      lastAgentKey: lastKeyRef.current,
      isOptimistic: isOptimisticAgentKey,
    });
    return `${res.agent?.key ?? ""}\u0000${res.agent?.deviceId ?? ""}\u0000${res.agent?.cwd ?? ""}\u0000${res.spaceName}\u0000${res.spaceKey ?? ""}\u0000${res.fromSelectedSpace ? 1 : 0}\u0000${res.spaceFolder ?? ""}\u0000${res.closingSpaceName ?? ""}`;
  });

  const resolved = useMemo<FilesTargetResult>(() => {
    if (!enabled || !filesTargetSig) return { agent: undefined, spaceName: "", spaceKey: null, fromSelectedSpace: false };
    const live = optimisticVersion >= 0 && spaceCloseEntries !== undefined ? liveStore.get() : liveStore.get();
    return resolveFilesTarget({ allAgents: allAgents(live.agents), devices: live.devices, spacesMap: live.spaces, selectedSpace, tabAgentKey, tabSiblingAgentKeys, lastAgentKey: lastKeyRef.current, isOptimistic: isOptimisticAgentKey });
  }, [enabled, filesTargetSig, optimisticVersion, selectedSpace, spaceCloseEntries, tabAgentKey, tabSiblingAgentKeys]);

  useEffect(() => {
    if (enabled && resolved.agent && !isOptimisticAgentKey(resolved.agent.key)) {
      lastKeyRef.current = resolved.agent.key;
    }
  }, [enabled, resolved.agent]);

  return resolved;
}

function useGitTarget(filesTarget: ReturnType<typeof useFilesTarget>, enabled = true): GitTargetResult {
  const tabs = shellStore.use((s) => (enabled ? s.tabs : EMPTY_TABS));
  const activeId = shellStore.use((s) => (enabled ? s.active : null));
  const selectedSpace = shellStore.use((s) => (enabled ? s.selectedSpace : null));
  const optimisticVersion = useSyncExternalStore(
    subscribeOptimisticAgents,
    getOptimisticAgentsVersion,
    getOptimisticAgentsVersion,
  );
  const active = enabled ? tabs.find((t) => t.id === activeId) : undefined;
  const focusedContent = active ? focusedLeafOfTab(active).content : null;
  const spaceCloseEntries = spaceCloseStore.use((s) => (enabled ? s.entries : null));

  const gitTargetSig = liveStore.use((s) => {
    if (!enabled) return "";
    const res = resolveGitTarget({
      filesTarget,
      focusedContent,
      selectedSpace,
      spacesMap: s.spaces,
      devices: s.devices,
      isOptimistic: isOptimisticAgentKey,
    });
    return `${res.deviceId ?? ""}\u0000${res.agent?.key ?? ""}\u0000${res.cwd ?? ""}\u0000${res.spaceName}\u0000${res.spaceKey ?? ""}`;
  });

  return useMemo<GitTargetResult>(() => {
    if (!enabled || !gitTargetSig) return { deviceId: undefined, agent: undefined, cwd: undefined, spaceName: "", spaceKey: null };
    const live = optimisticVersion >= 0 && spaceCloseEntries !== undefined ? liveStore.get() : liveStore.get();
    return resolveGitTarget({ filesTarget, focusedContent, selectedSpace, spacesMap: live.spaces, devices: live.devices, isOptimistic: isOptimisticAgentKey });
  }, [enabled, filesTarget, focusedContent, gitTargetSig, optimisticVersion, selectedSpace, spaceCloseEntries]);
}

function joinAgentAbsPath(cwd: string | undefined, relPath: string): string | undefined {
  const trimmedRel = relPath.trim();
  if (!trimmedRel) return undefined;
  if (isAbsoluteOrHomePath(trimmedRel)) return trimmedRel;
  const cleanCwd = cwd?.trim().replace(/[\\/]+$/, "");
  if (!cleanCwd) return undefined;
  const cleanRel = trimmedRel.replace(/^\.\//, "");
  return `${cleanCwd}/${cleanRel}`;
}

function FilesPanel({ agent, spaceName, spaceKey, fromSelectedSpace, spaceFolder, closingSpaceName }: ReturnType<typeof useFilesTarget>) {
  if (!agent) {
    return (
      <div className="v3-empty-line">
        {closingSpaceName
          ? `「${closingSpaceName}」正在关闭，该空间文件浏览已暂停；未保存的草稿已保留，选择其他空间后可继续浏览文件。`
          : fromSelectedSpace
            ? spaceFolder
              ? `「${spaceName}」（${spaceFolder}）当前没有运行中的终端或 Agent。在该空间新建终端或 Agent 后，这里会显示本空间文件。`
              : `「${spaceName}」还没有带工作目录的 Agent。在该空间打开一个 Agent 后，这里会显示本空间文件。`
            : "还没有带工作目录的 Agent。开一个 Agent 后，这里会列出它的文件。"}
      </div>
    );
  }
  const normalizedCwd = normalizeWorkspaceCwd(agent.cwd);
  return (
    <div className="v3-files">
      <FileTree
        key={`${agent.deviceId}:${normalizedCwd}`}
        agent={agent}
        onOpen={(path, name, absPath, opts) =>
          openFileTab(agent.key, path, name, {
            absPath: absPath ?? joinAgentAbsPath(agent.cwd, path),
            spaceKey,
            ...(opts?.line !== undefined ? { line: opts.line } : {}),
            ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
          })
        }
        onOpenSplit={(path, name, direction, absPath, opts) =>
          splitActivePaneWithContent(direction, {
            kind: "file",
            agentKey: agent.key,
            path,
            title: name,
            ...(absPath ?? joinAgentAbsPath(agent.cwd, path)
              ? { absPath: absPath ?? joinAgentAbsPath(agent.cwd, path) }
              : {}),
            ...(opts?.line !== undefined ? { line: opts.line } : {}),
            ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
            spaceKey: spaceKey ?? shellStore.get().selectedSpace,
          })
        }
        onDeleted={(deletedPath, isDir) => {
          closeDeletedFileTabsInShell(agent.key, deletedPath, isDir, agent.cwd);
        }}
      />
    </div>
  );
}

function NativeWebSpaceTabHost({
  tabId,
  leafId,
  webId,
  url,
  browserSpaceId,
  active,
  layoutKey,
  onSplitBeside,
  onSendToAgent,
}: {
  tabId: string;
  leafId: string;
  webId: string;
  url: string;
  browserSpaceId?: string;
  active: boolean;
  layoutKey?: string;
  onSplitBeside: () => void;
  onSendToAgent?: (text: string, opts?: { imageDataUrl?: string }) => Promise<boolean> | boolean;
}) {
  const bState = useBrowserSpaces();
  const boundSpace = browserSpaceId
    ? bState.spaces.find((sp) => sp.id === browserSpaceId)
    : undefined;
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
      layoutKey={layoutKey}
      onOpenHub={openBrowserHub}
      onSplitBeside={onSplitBeside}
      onSendToAgent={onSendToAgent}
      onSelectSubTab={
        boundSpace
          ? (subId, subUrl, subTitle) => {
              selectBrowserTab(boundSpace.id, subId);
              updateWebPane(tabId, leafId, {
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
              updateWebPane(tabId, leafId, {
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
              updateWebPane(tabId, leafId, {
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
                updateWebPane(tabId, leafId, {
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
            }
          : undefined
      }
      onChange={(patch) => {
        if (boundSpace) {
          updateBrowserTab(effectiveWebId, patch);
          updateWebPane(tabId, leafId, {
            ...(patch.url ? { url: patch.url } : {}),
            title: boundSpace.name || patch.title || "浏览器",
          });
        } else {
          updateWebPane(tabId, leafId, patch);
        }
      }}
    />
  );
}

function SubagentAsidePanel() {
  const aside = shellStore.use((s) => s.subagentAside);
  const parentAgent = useAgent(aside?.agentKey);
  const chatDisplayMode = resolveEffectiveChatFoldMode(settingsStore.use((s) => s.chatDisplayMode), useCompactTraceStyle());
  const [trail, setTrail] = useState<SubSession[]>(aside?.trail ?? []);
  const [rootSubs, setRootSubs] = useState<SubSession[]>([]);
  const [optimisticNotices, setOptimisticNotices] = useState<SubagentOptimisticNotice[]>([]);

  useEffect(() => {
    setTrail(aside?.trail ?? (aside?.sub ? [aside.sub] : []));
  }, [aside]);

  const current = trail[trail.length - 1] ?? aside?.sub ?? null;
  const asideAgentKey = aside?.agentKey ?? null;
  const parentDeviceId = parentAgent?.deviceId ?? null;
  const currentSubKey = current?.key ?? null;

  useEffect(() => {
    if (!parentDeviceId || !asideAgentKey) return;
    let alive = true;
    void rpcCall(parentDeviceId, "session.children", { agent: asideAgentKey })
      .then((res) => {
        if (alive) setRootSubs(res.sessions);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [asideAgentKey, parentDeviceId]);

  const { events, childSubs } = useSubagentSessionStream({
    deviceId: parentDeviceId,
    agentKey: asideAgentKey,
    subKey: currentSubKey,
  });

  const foldedRows = useMemo(() => foldConvEvents(events, chatDisplayMode), [chatDisplayMode, events]);
  const visibleOptimistic = useMemo(
    () => (currentSubKey ? optimisticNotices.filter((n) => n.subKey === currentSubKey) : []),
    [currentSubKey, optimisticNotices],
  );
  useEffect(() => {
    if (!currentSubKey || optimisticNotices.length === 0) return;
    const latestTs = events.reduce((max, ev) => (ev.ts > max ? ev.ts : max), 0);
    if (!latestTs) return;
    setOptimisticNotices((prev) => prev.filter((n) => n.subKey !== currentSubKey || n.ts >= latestTs));
  }, [currentSubKey, events, optimisticNotices.length]);

  if (!aside || !parentAgent || !current) {
    return <div className="v3-empty-line">从对话里的子 Agent 树或工具卡片右上角点开后，可在这里并排查看运行记录。</div>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <div className="sub-aside-bar">
        <SubagentHeaderLineage
          mainTitle={spacedTitle(parentAgent)}
          trail={trail}
          rootSubs={rootSubs}
          activeSubs={childSubs}
          deviceId={parentAgent.deviceId}
          agentKey={aside.agentKey}
          onGoRoot={() => {
            openAgentTab(aside.agentKey, "chat");
            showPanel(null);
          }}
          onSelectCrumbIndex={(idx) => setTrail((prev) => prev.slice(0, idx + 1))}
          onSelectSub={(s, anc) => setTrail([...anc, s])}
          onOpenAside={(s, anc) => setTrail([...anc, s])}
        />
      </div>
      <div className="chat-scroll agent-chat" style={{ flex: 1, minHeight: 0 }}>
        {foldedRows.length === 0 ? (
          <div className="v3-empty-line">正在同步子 Agent「{subLabel(current)}」的对白与工具步骤…</div>
        ) : (
          <ChatTimelineRows
            rows={foldedRows}
            subs={childSubs}
            agentKey={parentAgent.key}
            deviceId={parentAgent.deviceId}
            cwd={parentAgent.cwd}
            onOpenSub={(s) => setTrail((prev) => [...prev, s])}
            onOpenSubAside={(s) => setTrail((prev) => [...prev, s])}
            onOpenFile={(target) => {
              openAgentFileTarget(parentAgent, target);
            }}
          />
        )}
        {visibleOptimistic.map((item) => (
          <div key={item.id} className="sub-optimistic-pill" role="status">
            <div className="sub-optimistic-meta">
              <span>
                {item.delivery === "direct"
                  ? `已直达 ${item.targetLabel}`
                  : item.queued
                    ? `已排队等待主协调者转达 → ${item.targetLabel}`
                    : `已转交主协调者 → ${item.targetLabel}`}
              </span>
            </div>
            <div className="sub-optimistic-body">{item.text}</div>
          </div>
        ))}
      </div>
      <SubagentComposerBar
        key={`${parentAgent.key}:${current.key}`}
        agent={parentAgent}
        current={current}
        inSidebar
        onBackMain={() => {
          openAgentTab(aside.agentKey, "chat");
          showPanel(null);
        }}
        onSentOptimistic={(notice) => {
          setOptimisticNotices((prev) => [...prev.slice(-9), notice]);
        }}
      />
    </div>
  );
}

export const ShellPanel = memo(function ShellPanel() {
  const panel = shellStore.use((s) => s.panel);

  if (!panel) return null;
  return <ShellPanelOpen panel={panel} />;
});

function ShellPanelOpen({ panel }: { panel: PanelId }) {
  const width = shellStore.use((s) => s.panelWidth);
  const aside = shellStore.use((s) => s.subagentAside);
  const settingsOpen = shellStore.use((s) => s.settings !== null);
  const filesTarget = useFilesTarget(panel === "files" || panel === "git");
  const gitTarget = useGitTarget(filesTarget, panel === "git");
  const drag = useRef<{ x: number; w: number } | null>(null);
  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    drag.current = { x: e.clientX, w: width };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current) setPanelWidth(drag.current.w + (drag.current.x - e.clientX));
  };
  const onUp = () => {
    drag.current = null;
  };
  const subTitleText =
    panel === "files" && filesTarget.spaceName
      ? filesTarget.spaceName
      : panel === "git" && gitTarget.spaceName
        ? gitTarget.spaceName
        : panel === "subagent" && aside
          ? subLabel(aside.sub)
          : "";
  const showSub = Boolean(subTitleText);

  return (
    <aside className="v3-panel" data-tour="shell-panel" style={{ width }} aria-label={PANEL_TITLE[panel]}>
      <div
        className="v3-panel-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整面板宽度"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onDoubleClick={() => setPanelWidth(368)}
      />
      <div className="v3-pane-head">
        {panel === "files" ? (
          <FolderTree size={14} />
        ) : panel === "git" ? (
          <GitBranch size={14} />
        ) : panel === "subagent" ? (
          <GitBranch size={14} />
        ) : (
          <Sparkles size={14} />
        )}
        <span className={`v3-pane-name${showSub ? "" : " grow"}`}>{PANEL_TITLE[panel]}</span>
        {showSub ? <span className="v3-pane-sub grow truncate" title={subTitleText}>{subTitleText}</span> : null}
        <button className="v3-icon-btn small" aria-label="关闭面板" onClick={() => showPanel(null)}>
          <X size={13} />
        </button>
      </div>
      <div className={`v3-pane-body v3-panel-body ${panel}`}>
        {panel === "files" ? <FilesPanel {...filesTarget} /> : null}
        {panel === "git" ? (
          <GitPanel
            deviceId={gitTarget.deviceId}
            agent={gitTarget.agent}
            initialCwd={gitTarget.cwd}
            spaceKey={gitTarget.spaceKey}
          />
        ) : null}
        {panel === "subagent" ? <SubagentAsidePanel key={aside ? `${aside.agentKey}:${aside.sub.key}` : "empty"} /> : null}
        {panel === "assistant" ? <AssistantView onOpenAgent={openAgentTab} parked={typeof settingsOpen === "boolean" && settingsOpen} /> : null}
      </div>
    </aside>
  );
}

// Status bar -----------------------------------------------------------------------

function UpdateStatusSegment() {
  const st = updateStore.use((s) => s);
  clientConfigStore.use((s) => s.config.update.channel);
  if (isH5Web()) return null;
  if (st.checking) {
    return (
      <span className="v3-status-item" title="正在检查新版本">
        <StatusIndicatorGlyph kind="working" size="sm" decorative />
        <span>检查更新…</span>
      </span>
    );
  }
  if (!isDesktopUpdateBadgeVisible(st) || !st.info) return null;
  const busy =
    st.installPhase === "downloading" ||
    st.installPhase === "verifying" ||
    st.installPhase === "staging";
  const pct = st.progress?.percent;
  const label =
    st.installPhase === "ready"
      ? `v${st.info.latest} 已就绪 · 重启更新`
      : busy
        ? `更新中${pct !== null && pct !== undefined ? ` ${pct}%` : "…"}`
        : `新版本 v${st.info.latest}`;
  return (
    <button
      type="button"
      className="v3-status-item v3-status-btn update-pill"
      title={`查看更新 v${st.info.current} → v${st.info.latest}`}
      onClick={() => restoreUpdatePrompt()}
    >
      <span className={`v3-dot ${st.installPhase === "ready" ? "ok" : "warn"}`} />
      <span className="truncate">{label}</span>
    </button>
  );
}

export const ShellStatus = memo(function ShellStatus({ onConnectRelay }: { onConnectRelay: () => void }) {
  const toast = useToast();
  const link = liveStore.use((s) => s.link);
  const server = settingsStore.use((s) => s.server);
  const showShells = settingsStore.use((s) => s.showShells);
  const tabs = shellStore.use((s) => s.tabs);
  const rawActive = shellStore.use((s) => s.active);
  const selectedSpace = shellStore.use((s) => s.selectedSpace);
  const activeBySpace = shellStore.use((s) => s.activeBySpace);
  const localHostId = useLocalHostDeviceId();
  const attentionDismissSeq = attentionStore.use((s) => s.dismissSeq);
  const statusSummarySig = liveStore.use((s) => {
    const byKey = getAgentByKeyIndex(s.agents);
    const statusActiveId = activeTabIdForSpace(
      { tabs, active: rawActive, selectedSpace, activeBySpace },
      (k) => byKey.get(k),
      s.spaces,
    );
    const activeTab = statusActiveId ? tabs.find((t) => t.id === statusActiveId) ?? null : null;
    const focusedTabContent = activeTab ? focusedLeafOfTab(activeTab).content : null;
    const focusedAgentKey =
      focusedTabContent &&
      focusedTabContent.kind !== "web" &&
      focusedTabContent.kind !== "ai-browser" &&
      focusedTabContent.kind !== "tasks"
        ? (focusedTabContent.agentKey ?? null)
        : null;
    const ag = focusedAgentKey ? byKey.get(focusedAgentKey) : undefined;

    const blockedKeys: string[] = [];
    const [selDevice, selSpace] = selectedSpace ? (selectedSpace.split("\u0000") as [string, string]) : [null, null];
    let hasSpaceAgent = false;
    for (const list of Object.values(s.agents)) {
      for (let i = 0; i < list.length; i += 1) {
        const a = list[i]!;
        if (!showShells && a.isShell) continue;
        if (listGroup(a, s.devices) === "blocked") blockedKeys.push(a.key);
        if (!hasSpaceAgent && selDevice && a.deviceId === selDevice && (agentSpace(a) ?? "") === selSpace) {
          hasSpaceAgent = true;
        }
      }
    }
    const validSpace = Boolean(
      selectedSpace &&
        selDevice &&
        (hasSpaceAgent || s.spaces[selDevice]?.some((sp) => sp.name === selSpace)),
    );
    const host = ag
      ? s.devices[ag.deviceId]
      : validSpace && selDevice
        ? s.devices[selDevice]
        : (localHostId && s.devices[localHostId]?.online ? s.devices[localHostId] : undefined) ??
          Object.values(s.devices).find((d) => d.kind === "host" && d.online);
    const focusedSig = ag
      ? `${ag.key}\u0002${ag.harness ?? ""}\u0002${ag.model ?? ""}\u0002${ag.deviceId}\u0002${ag.isShell || ag.exitedToShell ? "1" : "0"}\u0002${typeof ag.costUsd === "number" && Number.isFinite(ag.costUsd) ? ag.costUsd.toFixed(4) : ""}`
      : "";
    return `${blockedKeys.join("\u0001")}\u0000${host?.id ?? ""}\u0000${focusedSig}`;
  });
  const [blockedKeysSig = "", hostId = "", focusedAgentSig = ""] = statusSummarySig.split("\u0000");
  const blocked = useMemo(() => {
    if (!blockedKeysSig || attentionDismissSeq < 0) return 0;
    const byKey = getAgentByKeyIndex(liveStore.get().agents);
    let count = 0;
    for (const key of blockedKeysSig.split("\u0001")) {
      if (!key) continue;
      const agent = byKey.get(key);
      if (agent && !isRuntimeAgentAttentionDismissed(agent)) {
        count += 1;
      }
    }
    return count;
  }, [attentionDismissSeq, blockedKeysSig]);
  const focusedAgentKeyFromSig = focusedAgentSig ? focusedAgentSig.split("\u0002")[0] || undefined : undefined;
  const focusedUsageReport = useAgentUsageSnapshot(focusedAgentKeyFromSig);
  const focusedQuotaAgent = useMemo<FocusedQuotaAgentContext | null>(() => {
    if (!focusedAgentSig) return null;
    const [key = "", harness = "", model = "", deviceId = "", isShellFlag = "0", costRaw = ""] = focusedAgentSig.split("\u0002");
    if (!key) return null;
    const parsedCost = costRaw ? Number(costRaw) : NaN;
    return {
      key,
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
      ...(deviceId ? { deviceId } : {}),
      isShell: isShellFlag === "1",
      ...(Number.isFinite(parsedCost) && parsedCost > 0 ? { costUsd: parsedCost } : {}),
      ...(focusedUsageReport?.authMode ? { authMode: focusedUsageReport.authMode } : {}),
    };
  }, [focusedAgentSig, focusedUsageReport?.authMode]);
  const effectiveQuotaHostId = hostId || localHostId || undefined;
  const onlineHostsSig = liveStore.use((s) =>
    Object.values(s.devices)
      .filter((d) => d.kind === "host" && d.online)
      .map((d) => `${d.id}\u0000${d.name}`)
      .sort()
      .join("\u0001"),
  );
  const onlineQuotaHosts = useMemo<HostQuotaTarget[]>(() => {
    const list: HostQuotaTarget[] = [];
    if (onlineHostsSig) {
      for (const part of onlineHostsSig.split("\u0001")) {
        if (!part) continue;
        const sep = part.indexOf("\u0000");
        const id = sep >= 0 ? part.slice(0, sep) : part;
        const name = sep >= 0 ? part.slice(sep + 1) : "";
        if (id) list.push({ id, name: name || id });
      }
    }
    if (effectiveQuotaHostId && !list.some((h) => h.id === effectiveQuotaHostId)) {
      list.push({ id: effectiveQuotaHostId, name: effectiveQuotaHostId });
    }
    return list;
  }, [effectiveQuotaHostId, onlineHostsSig]);
  const voice = useClientConfig().voiceInput;
  const callStatus = voiceCallStore.use((s) => s.status);
  const callAssistant = voiceCallStore.use((s) => s.assistant);
  const callMuted = voiceCallStore.use((s) => s.muted);
  const assistantVoice = assistantStore.use((s) => s.voice);
  const [voiceSetupHint, setVoiceSetupHint] = useState<string | null>(null);
  const realtimeReady = Boolean(assistantVoice || (server && isMockServer(server)));
  useEffect(() => {
    if (realtimeReady) setVoiceSetupHint(null);
  }, [realtimeReady]);
  const attentionItems = attentionStore.use((s) => s.items);
  const [ovisOpen, setOvisOpen] = useState(false);
  const [ovisFilter, setOvisFilter] = useState<"all" | AttentionCategory>("all");
  useLayoutEffect(() => {
    if (!ovisOpen) return;
    attentionStore.set({ visibleFilter: ovisFilter });
    return () => { attentionStore.set({ visibleFilter: undefined }); };
  }, [ovisOpen, ovisFilter]);
  const ovisAnchorRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!ovisOpen) return;
    pushL3Surface("popover:attention");
    const onDown = (e: PointerEvent) => {
      if (!ovisAnchorRef.current?.contains(e.target as Node | null)) setOvisOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOvisOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onEsc, true);
    return () => {
      popL3Surface("popover:attention");
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onEsc, true);
    };
  }, [ovisOpen]);
  const hasVoiceSetupHint = Boolean(voiceSetupHint);
  useEffect(() => {
    if (!hasVoiceSetupHint) return;
    pushL3Surface("popover:voice-setup");
    return () => {
      popL3Surface("popover:voice-setup");
    };
  }, [hasVoiceSetupHint]);
  const filteredOvisItems = useMemo(
    () => (ovisFilter === "all" ? attentionItems : attentionItems.filter((i) => i.category === ovisFilter)),
    [attentionItems, ovisFilter],
  );
  const showRelayAlert = !server || link !== "online";
  const linkText = !server
    ? "未连接中转"
    : link === "connecting"
      ? "正在连接…"
      : link === "unauthorized"
        ? "授权失效，点这里重连"
        : "已断开，点这里重连";
  const linkTone = link === "connecting" ? "warn" : "off";

  const liveCallActive = callStatus === "connecting" || callStatus === "ready";
  const callMood = resolveCallMascotMood({
    status: callStatus,
    assistant: callAssistant,
    muted: callMuted,
  });
  const voiceButtonLabel = liveCallActive ? "小羊通话中 · 点此挂断" : "快速说话";
  const voiceButtonTitle = liveCallActive
    ? "小羊实时语音通话中，点击挂断"
    : voice.enabled
      ? `点击唤起小羊实时语音通话（也可按全局快捷键 ${prettyHotkey(voice.hotkey)}）`
      : "点击唤起小羊实时语音通话";

  const handleVoiceTrigger = async () => {
    if (liveCallActive) {
      hangupVoiceCall();
      return;
    }
    if (!server) {
      setVoiceSetupHint("连接服务器并选择语音模型后，就能和小羊通话。");
      return;
    }
    if (!isMockServer(server) && !assistantStore.get().loaded) {
      await loadAssistant().catch(() => {});
    }
    const fresh = assistantStore.get();
    if (fresh.voice || isMockServer(server)) {
      setVoiceSetupHint(null);
      try {
        const err = await startVoiceCall({ showHud: true });
        if (err) throw new Error(err);
      } catch (error) {
        toast(assistantActionError(error, "暂时无法开始通话"), true);
        dismissVoiceMessage();
      }
      return;
    }
    setVoiceSetupHint("先在「小羊手机 › 设置 › 名字与语音」选择语音模型，就可以通话了。");
  };

  return (
    <footer className="v3-status">
      <div className="v3-status-left">
        <div ref={ovisAnchorRef} className="v3-ovis-anchor">
          <button
            type="button"
            className={`v3-status-btn has-hint${attentionItems.length > 0 || blocked > 0 ? " v3-status-need" : ""}`}
            title={`打开小羊提醒队列（${shortcutText("jumpUrgent")} 跳转下一条）`}
            onClick={() => setOvisOpen((v) => !v)}
          >
            <Bell size={12} />
            <span className="truncate">
              {attentionItems.length > 0
                ? `${attentionItems.length} 条待处理`
                : blocked > 0
                  ? `${blocked} 个需要你`
                  : "提醒"}
            </span>
            <SpatialHint text={shortcutText("jumpUrgent")} corner="top" />
          </button>
          {ovisOpen ? (
            <div className="v3-ovis-popover" role="dialog" aria-label="小羊分类提醒队列">
              <div className="v3-ovis-head">
                <span>小羊提醒队列（{attentionItems.length}）</span>
                <button
                  type="button"
                  className="btw-icon-btn"
                  aria-label="关闭提醒列表"
                  onClick={() => setOvisOpen(false)}
                >
                  <X size={13} />
                </button>
              </div>
              <div className="v3-ovis-filters">
                {(
                  [
                    ["all", "全部"],
                    ["approval", "审批"],
                    ["question", "提问"],
                    ["error", "异常"],
                    ["completed", "完成"],
                  ] as const
                ).map(([cat, label]) => {
                  const cnt = cat === "all" ? attentionItems.length : attentionItems.filter((x) => x.category === cat).length;
                  if (cat !== "all" && cnt === 0 && ovisFilter !== cat) return null;
                  return (
                    <button
                      key={cat}
                      type="button"
                      className={`v3-ovis-chip${ovisFilter === cat ? " active" : ""}`}
                      onClick={() => setOvisFilter(cat)}
                    >
                      {label} {cnt}
                    </button>
                  );
                })}
              </div>
              <div className="v3-ovis-list">
                {filteredOvisItems.length === 0 ? (
                  <div className="v3-ovis-empty">{ovisFilter === "all" ? "暂无提醒" : "当前筛选下没有提醒"}</div>
                ) : (
                  filteredOvisItems.map((item) => (
                    <div key={item.id} className="v3-ovis-card">
                      <button
                        type="button"
                        className="v3-ovis-card-main"
                        onClick={() => { if (jumpToAttentionAgent(item.agentKey, item)) setOvisOpen(false); }}
                      >
                        <div className="v3-ovis-card-top">
                          <span className={`v3-droplet-tag is-${item.category}`}>
                            {item.category === "approval" ? (
                              <ShieldAlert size={11} />
                            ) : item.category === "question" ? (
                              <HelpCircle size={11} />
                            ) : item.category === "error" ? (
                              <AlertTriangle size={11} />
                            ) : (
                              <Check size={11} />
                            )}
                            <span>{ATTENTION_CATEGORY_META[item.category].label}</span>
                          </span>
                          <span className="v3-ovis-card-title truncate" title={item.deviceId}>
                            {item.deviceLabel ? item.deviceLabel + " · " : ""}{item.title}
                          </span>
                        </div>
                        <div className="v3-ovis-card-sub truncate">{item.subtitle}</div>
                      </button>
                      <button
                        type="button"
                        className="btw-icon-btn"
                        aria-label={`忽略 ${item.deviceLabel ? item.deviceLabel + " · " : ""}${item.title}`}
                        onClick={() => dismissAttentionItem(item.id)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  ))
                )}
              </div>
              {attentionItems.length > 0 ? (
                <div className="v3-ovis-foot">
                  <PocketButton
                    size="sm"
                    variant="soft"
                    disabled={!filteredOvisItems.length}
                    onClick={() => { if (jumpToNextAttentionItem(filteredOvisItems)) setOvisOpen(false); }}
                  >
                    跳转下一条（{shortcutText("jumpUrgent")}）
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    data-testid="ovis-clear-all"
                    disabled={!filteredOvisItems.length}
                    onClick={() => {
                      clearAllAttentionItems(filteredOvisItems);
                      setOvisOpen(false);
                    }}
                  >
                    {ovisFilter === "all" ? "全部已读" : "当前分类已读"}
                  </PocketButton>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        {showRelayAlert ? (
          <button
            type="button"
            className="v3-status-item v3-status-btn v3-status-link-alert"
            onClick={() => (!server || link === "unauthorized" ? onConnectRelay() : pingRelay())}
            title="点这里处理连接"
          >
            <span className={`v3-dot ${linkTone}`} />
            <span className="truncate">{linkText}</span>
          </button>
        ) : null}
      </div>

      <div className="v3-status-left-telemetry">
        <StatusQuotaStrip hostId={effectiveQuotaHostId} hosts={onlineQuotaHosts} focusedAgent={focusedQuotaAgent} />
        <StatusRightTelemetry hosts={onlineQuotaHosts} focusedAgentKey={focusedQuotaAgent?.key} />
      </div>

      <div className="v3-status-right">
        <UpdateStatusSegment />
        <div className="voice-wake-anchor">
          <button
            type="button"
            data-voice-trigger="true"
            className={`v3-status-item v3-status-btn${liveCallActive ? " on" : ""}`}
            title={voiceButtonTitle}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleVoiceTrigger()}
          >
            <img
              className={`status-xiaoyang-avatar${callMood === "muted" ? " is-muted" : ""}`}
              src={assetUrl(mascotAssetPath(callMood))}
              alt=""
            />
            <span className="truncate">{voiceButtonLabel}</span>
          </button>
          {voiceSetupHint ? (
            <div className="voice-wake-pop" role="dialog" aria-label="小羊语音尚未就绪">
              <div className="voice-wake-pop-head">
                <span className="row" style={{ gap: 6 }}>
                  <Sparkles size={14} style={{ color: "var(--accent-text)" }} />
                  <span>小羊语音尚未就绪</span>
                </span>
                <button
                  type="button"
                  className="btw-icon-btn"
                  aria-label="关闭语音提示"
                  onClick={() => setVoiceSetupHint(null)}
                >
                  <X size={13} />
                </button>
              </div>
              <div className="voice-wake-pop-desc">{voiceSetupHint}</div>
              <div className="row wrap" style={{ gap: 6, justifyContent: "flex-end" }}>
                {native.voiceSupported() ? (
                  <PocketButton
                    size="sm"
                    variant="soft"
                    onClick={() => {
                      setVoiceSetupHint(null);
                      openSettingsFrame("voice");
                    }}
                  >
                    语音唤醒设置
                  </PocketButton>
                ) : null}
                <PocketButton
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    setVoiceSetupHint(null);
                    openAssistantPhoneSettings("voice");
                  }}
                >
                  选择语音模型
                </PocketButton>
              </div>
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className="v3-status-item v3-status-btn v3-status-compact-key"
          style={{ flex: "none" }}
          onClick={() => {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("pocket:toggle-shortcut-help"));
            }
          }}
          title={`快捷键指南（${shortcutText("shortcutHelp")}）`}
          aria-label="快捷键指南"
        >
          <Keyboard size={13} />
          <span className="v3-keys-text" data-inline-chord="Mod">{shortcutText("shortcutHelp")}</span>
        </button>
        <button
          type="button"
          className="v3-status-item v3-status-btn v3-status-compact-key"
          style={{ flex: "none" }}
          onClick={() => setPalette("command")}
          title={`打开命令面板（${shortcutText("palette")}）`}
          aria-label="打开命令面板"
        >
          <span className="v3-keys-text" data-inline-chord="Mod">{shortcutText("palette")}</span>
        </button>
      </div>
    </footer>
  );
});

// Peek -----------------------------------------------------------------------------

/** An agent shown over the work area without opening a tab (Herdr's peek). */
export const PeekOverlay = memo(function PeekOverlay() {
  const parentOverlayDepth = useContext(ModalOverlayDepthContext);
  const key = shellStore.use((s) => s.peek);
  const agent = useAgent(key);
  const [peekMode, setPeekMode] = useState<AgentPaneMode | undefined>(undefined);
  const [subHead, setSubHead] = useState<SubagentHeadInfo | null>(null);
  const subHeadRef = useRef<SubagentHeadInfo | null>(null);
  subHeadRef.current = subHead;
  useEffect(() => {
    setPeekMode(undefined);
    setSubHead(null);
  }, [key]);
  useEffect(() => {
    if (!key) return;
    overlayStore.set((p) => ({ open: p.open + 1 }));
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const curSub = subHeadRef.current;
      if (curSub && curSub.trail.length > 0) {
        e.preventDefault();
        if (curSub.trail.length > 1) curSub.onSelectCrumbIndex(curSub.trail.length - 2);
        else curSub.onGoRoot();
        return;
      }
      setPeek(null);
    };
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("keydown", esc);
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    };
  }, [key]);
  const mode = resolveAgentMode(peekMode, agent);
  useSyncExternalStore(subscribeOptimisticAgents, getOptimisticAgentsVersion, getOptimisticAgentsVersion);
  const title = agent ? spacedTitle(agent) : resolveMissingAgentPresentation({ agentKey: key }).headerLabel;
  const inSubView = Boolean(agent && subHead && subHead.trail.length > 0);
  useEffect(() => {
    if (!key) return;
    const surface = inSubView ? "peek:subagent" : `peek:${mode}`;
    pushL3Surface(surface);
    return () => {
      popL3Surface(surface);
    };
  }, [inSubView, key, mode]);
  if (!key) return null;
  return (
    <ModalOverlayDepthContext.Provider value={parentOverlayDepth + 1}>
      <div className="v3-peek-backdrop" onPointerDown={(e) => e.target === e.currentTarget && setPeek(null)}>
      <section className="v3-pane v3-peek" role="dialog" aria-label="预览 Agent">
        <div className="v3-pane-head">
          {agent ? <VendorIcon harness={agent.harness} isShell={agent.isShell} size={14} /> : null}
          {inSubView && agent && subHead ? (
            <SubagentHeaderLineage
              mainTitle={title}
              trail={subHead.trail}
              rootSubs={subHead.rootSubs}
              activeSubs={subHead.activeSubs}
              deviceId={agent.deviceId}
              agentKey={agent.key}
              onGoRoot={subHead.onGoRoot}
              onSelectCrumbIndex={subHead.onSelectCrumbIndex}
              onSelectSub={subHead.onSelectSub}
              onOpenAside={subHead.onOpenAside}
            />
          ) : (
            <>
              <span className="v3-pane-name truncate">{title}</span>
              <span className="v3-pane-sub truncate">{agent ? homeFolder(agent.cwd) : ""}</span>
            </>
          )}
          <div className="v3-pane-right">
            {agent && !inSubView ? (
              <InstanceRuntimePopover agent={agent} subHead={subHead} />
            ) : null}
            {agent && canUseChatUi(agent) ? (
              <ModeSwitchIcons
                mode={mode}
                onModeChange={setPeekMode}
                termAttention={Boolean(agent.subscreen) || hasPromptEvidence(agent)}
              />
            ) : null}
            {agent ? (
              <button className="v3-mini-btn" onClick={() => openAgentTab(agent.key, canUseChatUi(agent) ? mode : "term")}>
                <ExternalLink size={12} />
                <span>保留为标签</span>
              </button>
            ) : null}
            <button className="v3-icon-btn small" aria-label="关闭预览" title="关闭（Esc）" onClick={() => setPeek(null)}>
              <X size={13} />
            </button>
          </div>
        </div>
        <div className="v3-pane-body">
          {agent ? (
            <AgentDetailPanel
              key={agent.key}
              agent={agent}
              embedded
              mode={canUseChatUi(agent) ? mode : "term"}
              onModeChange={(m) => {
                if (m === "chat" && !canUseChatUi(agent)) return;
                setPeekMode(m);
              }}
              onSubHeadChange={setSubHead}
              onBack={() => setPeek(null)}
            />
          ) : null}
        </div>
        {agent ? <ProcessDetailModalHost agent={agent} /> : null}
      </section>
      </div>
    </ModalOverlayDepthContext.Provider>
  );
});
