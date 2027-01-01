import { canInterruptFocused } from "../lib/interactionScope";
import { isAgentHiddenBySpaceClose, resolveDesktopAgentSpace, resolveSpawnSpaceTarget, spaceCloseStore } from "./spaceCloseState";
import { shouldDesktopShellYieldKeyToMonaco } from "../lib/monacoSetup";
import { installPlainCopyGuard } from "../lib/plainCopyGuard";
import { PHONE_ASSISTANT_SETTINGS_COMMAND } from "./assistantSettingsNav";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ArrowDown, ArrowLeft, ArrowLeftRight, ArrowRight,
  ArrowUp,
  ArrowUpDown,
  BarChart2,
  Bell,
  BookOpen,
  Bot,
  Calendar,
  Columns2,
  Cpu,
  Equal,
  FolderTree,
  GitBranch,
  Globe,
  Keyboard,
  Layers,
  LayoutGrid,
  Maximize2,
  MessageSquare,
  Moon,
  OctagonX,
  PanelLeft,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Rows2,
  Search,
  Server,
  Sparkles,
  SquareArrowOutUpRight,
  SquareStack,
  Sun,
  Terminal,
  X,
} from "lucide-react";
import type { Agent } from "@herdr-pocket/protocol";
import { AiBrowserPluginNotice } from "../components/AiBrowserPluginNotice";
import { FirstOpenBoundary, onFirstMount } from "../components/FirstOpenBoundary";
import { WorkspaceImportModal } from "../components/WorkspaceImportModal";
import { BrowserSpacesHub, browserHubCacheStore, getDeletedHubSpaceKeys, pollBrowserHubHosts } from "../components/BrowserSpacesHub";
import {
  RESTORE_SETTLE_FOLLOWUP_DELAYS_MS,
  SessionRecoveryModal,
  countTrackedLostSessions,
  hasAutoResumingHosts,
  pollRestoreHosts,
  restoreCacheStore,
} from "../components/SessionRecoveryModal";
import { PocketDroplet } from "../components/PocketDroplet";
const AddDeviceModal = lazy(() => import("../views/DevicesView").then((m) => ({ default: m.AddDeviceModal })));
import { reconcileHostSpacesWithOptimistic, registerOptimisticSpaceCreate } from "../lib/optimisticSpaceState";
import { CreateAgentModal } from "../views/AgentsView";
import { buildSettingsNavGroups } from "../views/settings/settingsGroups";
const SettingsFrame = onFirstMount(() => import("../views/settings/SettingsFrame").then(m => m.SettingsFrame));
const SETTINGS_ITEMS = buildSettingsNavGroups().flatMap((g) => g.items);
import { openInteractiveTutorialReplay } from "../components/TutorialSandboxStage";
import { useClientConfig, clientConfigStore } from "../lib/config";
import { overlayStore, useToast } from "../components/PocketUI";
import {
  NATIVE_WINDOW_VISIBILITY_EVENT,
  isWindowEffectivelyHidden,
  setNativeWindowVisibility,
  type NativeWindowVisibilityPayload,
} from "../lib/energyClock";
import { applyMemoryPressureCacheTrim, parseMemoryPressureLevel } from "../lib/memoryPressureCleanup";
import { browserSpacesStore, installBrowserAiBridgeListeners } from "../lib/browserSpaces";
import { evictBrowserHubSpace, findStaleActiveHubHosts } from "../lib/browserHubEvict";
import { portalStore, subscribeHostPortals, subscribePortalClosed } from "../lib/portalClient";
import { isH5Web, isTauri } from "../lib/bridge";
import { refreshH5Bundle } from "../lib/pwa";
import { autoChatSwitchController } from "../lib/autoChatSwitchController";
import { logAction } from "../lib/log";
import { localHostIdStore, refreshLocalHostIdFast } from "../lib/fonts";
import { native } from "../lib/native";
import { attentionStore, jumpToNextAttentionItem, startAttentionCenter } from "../lib/attentionCenter";
import {
  assistantConfigStore,
  assistantStore,
  loadAssistant,
  loadAssistantConfig,
  loadAssistantSettings,
} from "../lib/assistant";
import { refreshHostSpaces, rpcCall } from "../lib/relay";
import {
  failCmdTTrace,
  markCmdTJsCommit,
  markCmdTOptimisticPaint,
  markCmdTRpcDone,
  startCmdTTrace,
} from "../lib/perfTelemetry";
import { beginPendingSpawn, completePendingSpawn, failPendingSpawn, registerOptimisticAgent } from "../lib/optimisticAgents";
import { MAX_RAPID_INFLIGHT_SPAWNS, resolveMissingAgentPresentation } from "../lib/spawnLifecycle";
import { checkForUpdate } from "../lib/updates";
import { agentSpace, allAgents, getAgentByKeyIndex, liveStore, settingsStore, spacedTitle, updateSettings, agentTitle } from "../lib/store";
import { terminalOwnsCtrlK } from "../lib/termKeys";
import {
  dispatchPaneFind,
  extractSingleLineSelection,
  isAnyPaneFindOpen,
  pushFocusRestore,
  restoreSavedFocus,
  buildAgentSearchTarget,
  isAgentSearchOwner,
  setPendingChatJump,
} from "../lib/paneFind";
import {
  computeExactTerminalGrid,
  getCachedActiveTerminalPaneBox,
  invalidateActiveTerminalPaneBox,
} from "../lib/terminalGrid";
import { listCachedSessionEvents, trimSessionEventsCacheForBackground } from "../lib/sessionEventsCache";
import { releaseInactiveWebglOnHide } from "../lib/terminalWebglPool";
import { getTerminalThemeSpec, resolveTerminalAppearance } from "../lib/terminalTheme";
import { canUseChatUi, GROUP_RANK, lastChange, listGroup } from "./agentInfo";
import { highlightPositionsForQuery, searchCachedConversations } from "./fuzzySearch";
import {
  buildPaletteAgentEntries,
  PALETTE_TAB_GROUP,
  type PaletteContentHit,
  type PaletteDeepSearchResult,
  type PaletteDeepSearchScope,
  type PaletteFileHit,
} from "./paletteAgents";
import { computeWorkspaceTopology, getAgentPlacement } from "./sidebarTopology";
import { flushHostNow, pullHostDocNow, registerPendingTabPlacement, useHerdrDocSync } from "./herdrDocSync";
import { ModifierChordHud } from "./ModifierChordHud";
import { Palette, type PaletteItem } from "./Palette";
const ShortcutHelpModal = lazy(() => import("./ShortcutHelpModal").then((m) => ({ default: m.ShortcutHelpModal })));
import { ShellSidebar } from "./ShellSidebar";
import { PureAssistantStage } from "../components/PureAssistantStage";
import { StandaloneTasksStage } from "../components/StandaloneTasksStage";
import { QuotaAlertDock } from "../components/QuotaAlertDock";
import { subscribeDesktopCollabSpaceEnterEvents } from "../components/CollabBotSpacePicker";
import { PeekOverlay, ShellMain, ShellPanel, ShellStatus, ShellTabs, requestClosePane, requestCloseShellTab, useWorkbenchPressure } from "./ShellWork";
import { clearPendingRemoteFocus, consumeRemoteChangedAgentModeKeys, resolveSyncedAgentPaneMode, syncedUiStateStore } from "../lib/uiStateSync";
import {
  activeTabIdForSpace,
  applyRemoteFocusPositionToShell,
  applySyncedAgentViewModes,
  closeBrowserHub,
  closeSettingsFrame,
  closeTab,
  cycleTab,
  detachPaneToTab,
  equalizeTabSplits,
  focusedLeafOfTab,
  focusPaneDirection,
  openAgentTab,
  openFileTab,
  openNativeBrowserSpaceTab,
  openRecoveryModal,
  openSettingsFrame,
  openTasksPage,
  openWebTab,
  rebalanceTabSplits,
  renameSpaceInShellStore,
  replaceAgentTabInPlace,
  setActiveTab,
  setPalette,
  setPaneAgentMode,
  setSelectedSpace,
  shellStore,
  swapPaneDirection,
  tabLeaves,
  toggleBrowserHub,
  togglePanel,
  toggleTasksPage,
  toggleZoomTabPane,
  unsplitTabToTabs,
  visibleTabsForSpace,
  type SplitDirection,
} from "./shellStore";
import { noSplitTarget, placeTerminalSplit, reserveTerminalSplit, splitAnchorHost, uncertainSplit, type SplitTarget } from "./terminalSplit";
import { IS_MAC, matchShortcut } from "./shortcuts";
import { isBlockingModalDialogOpen, isNonRepeatableShortcut, scheduleDeferredFocusRestore } from "./shortcutGuards";
import { registerStandaloneTasksHost } from "./standaloneTasksNav";
import { installBrowserSpaceLifecycle } from "./browserSpaceLifecycle";
import { installWindowFocusTelemetry } from "../lib/uiTelemetry";
import { buildHostSpaces } from "./spaceSync";
import { useModifierHoldHints } from "./useModifierHoldHints";
import "../styles/shell.css";

const PALETTE_DEEP_SEARCH_TIMEOUT_MS = 2_500;
const PALETTE_DEEP_SEARCH_PER_HOST_LIMIT = 12;
const PALETTE_DEEP_SEARCH_MAX_RESULTS = 24;
/** Caps concurrent PTY/terminal spawns so rapid Cmd+T/Cmd+D bursts stay smooth without fork-bombing. */
const MAX_INFLIGHT_SPAWNS = MAX_RAPID_INFLIGHT_SPAWNS;

function isInsideXtermTextarea(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.classList?.contains("xterm-helper-textarea")) return true;
  return Boolean(
    el.tagName === "TEXTAREA" &&
      typeof el.closest === "function" &&
      el.closest(".xterm, .term-box, .tp-term"),
  );
}

function measureTerminalGrid(splitDirection?: SplitDirection): {
  cols: number;
  rows: number;
  display: Record<string, unknown>;
} {
  const termCfg = clientConfigStore.get().config.terminal;
  const fs = Math.max(9, Number(termCfg.fontSize) || 14);
  const lh = Math.max(1.0, (Number(termCfg.lineHeight) || 115) / 100);
  const cachedBox = getCachedActiveTerminalPaneBox();
  let rawW: number;
  let rawH: number;
  if (cachedBox) {
    rawW = Math.max(320, cachedBox.width - 14);
    rawH = Math.max(180, cachedBox.height);
  } else {
    const pane =
      (document.querySelector(".v3-tab-layer.is-active .v3-pane.is-focused .tp-term-host") as HTMLElement | null) ??
      (document.querySelector(".v3-tab-layer.is-active .tp-term-host") as HTMLElement | null) ??
      (document.querySelector(".v3-main") as HTMLElement | null);
    const rect = pane?.getBoundingClientRect();
    const isHost = Boolean(pane?.classList.contains("tp-term-host"));
    rawW = Math.max(320, isHost && rect ? rect.width - 14 : (rect?.width ?? window.innerWidth - 300) - 36);
    rawH = Math.max(180, isHost && rect ? rect.height : (rect?.height ?? window.innerHeight - 100) - 70);
  }
  const availW = splitDirection === "left" || splitDirection === "right" ? Math.max(200, rawW * 0.5) : rawW;
  const availH = splitDirection === "up" || splitDirection === "down" ? Math.max(110, rawH * 0.5) : rawH;
  const { cols, rows, cellW, cellH } = computeExactTerminalGrid({
    availWidthPx: availW,
    availHeightPx: availH,
    fontSize: fs,
    lineHeightRatio: lh,
  });
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const systemDark =
    typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  const activeSpec = getTerminalThemeSpec(resolveTerminalAppearance(settingsStore.get().theme, systemDark));
  return {
    cols,
    rows,
    display: {
      fg: activeSpec.fg,
      bg: activeSpec.bg,
      cursor: activeSpec.cursor,
      cell: [Math.max(1, Math.round(cellW * dpr)), Math.max(1, Math.round(cellH * dpr))],
    },
  };
}

function currentVisibleTabs() {
  const s = shellStore.get();
  const map = getAgentByKeyIndex(liveStore.get().agents);
  return visibleTabsForSpace(s.tabs, s.selectedSpace, (k) => map.get(k), liveStore.get().spaces);
}

function currentFocusedPane() {
  const s = shellStore.get();
  const map = getAgentByKeyIndex(liveStore.get().agents);
  const activeId = activeTabIdForSpace(s, (k) => map.get(k), liveStore.get().spaces);
  const tab = s.tabs.find((x) => x.id === activeId);
  if (!tab) return null;
  const focused = focusedLeafOfTab(tab);
  return { tab, paneId: focused.id };
}

function toggleFocusedAgentMode() {
  const ref = currentFocusedPane();
  if (!ref) return;
  const content = focusedLeafOfTab(ref.tab).content;
  if (content.kind !== "agent") return;
  const targetAgent = getAgentByKeyIndex(liveStore.get().agents).get(content.agentKey);
  const canChat = canUseChatUi(targetAgent);
  const cur = resolveSyncedAgentPaneMode(content.agentKey, canChat, content.mode, "term");
  const next = cur === "chat" ? "term" : "chat";
  if (next === "chat" && !canUseChatUi(targetAgent)) return;
  if (next === "term") {
    autoChatSwitchController.recordManualTermLock(
      content.agentKey,
      targetAgent?.programPid ?? null,
      targetAgent?.sessionKey ?? null,
    );
  } else {
    autoChatSwitchController.disarm(content.agentKey, "manual_chat_mode");
  }
  logAction("ui", "ui.mode", { mode: next, via: "shortcut" });
  setPaneAgentMode(ref.tab.id, ref.paneId, next);
}

function dispatchFocusedAgentAction(
  action: "focusComposer" | "openModelPicker" | "openThinkingPicker" | "openUsageCard" | "interruptAgent",
) {
  const ref = currentFocusedPane();
  if (!ref) return;
  const content = focusedLeafOfTab(ref.tab).content;
  if (content.kind === "agent" && typeof window !== "undefined") {
    if (action === "interruptAgent") {
      const target = getAgentByKeyIndex(liveStore.get().agents).get(content.agentKey);
      if (!target || target.isShell || !canInterruptFocused(target.status, true, false)) return;
    }
    window.dispatchEvent(new CustomEvent("pocket:agent-action", { detail: { agentKey: content.agentKey, action } }));
  }
}

function cycleSpace(step: 1 | -1) {
  const live = liveStore.get();
  const visible = allAgents(live.agents).filter((a) => settingsStore.get().showShells || !a.isShell);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const hostsList = Object.values(live.devices)
    .filter((d) => d.kind === "host")
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  for (const h of hostsList) {
    for (const sp of buildHostSpaces(h.id, live.spaces[h.id], visible, live.devices)) {
      if (!seen.has(sp.id)) {
        seen.add(sp.id);
        ordered.push(sp.id);
      }
    }
  }
  if (!ordered.length) return;
  const cur = shellStore.get().selectedSpace;
  const idx = cur ? ordered.indexOf(cur) : -1;
  const nextIdx = idx < 0 ? (step > 0 ? 0 : ordered.length - 1) : (idx + step + ordered.length) % ordered.length;
  const lookup = getAgentByKeyIndex(live.agents);
  setSelectedSpace(ordered[nextIdx]!, (k) => lookup.get(k), live.spaces, { trigger: "shortcut" });
}

function closeActivePaneOrTab() {
  const ref = currentFocusedPane();
  if (ref) requestClosePane(ref.tab.id, ref.paneId);
}

function closeWholeActiveTabNow() {
  const ref = currentFocusedPane();
  if (ref) requestCloseShellTab(ref.tab);
}

const WARM_HINT_DEBOUNCE_MS = 100;

/**
 * Isolated zero-DOM subscriber owning liveStore/space/portal/doc background sync effects so
 * root `DesktopShell` never re-renders on `liveStore` heartbeats or `Cmd+T` optimistic agent pushes.
 */
const DesktopShellLiveSync = memo(function DesktopShellLiveSync() {
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const spacesMap = liveStore.use((s) => s.spaces);
  const selectedSpace = shellStore.use((s) => s.selectedSpace);
  const showShells = settingsStore.use((s) => s.showShells);
  const localId = localHostIdStore.use((s) => s);
  const link = liveStore.use((s) => s.link);

  const assistantWarmedRef = useRef(false);
  useEffect(() => {
    if (link !== "online" || assistantWarmedRef.current) return;
    assistantWarmedRef.current = true;
    if (!assistantStore.get().loaded) {
      void loadAssistant().catch(() => {});
    }
    if (!assistantConfigStore.get().loaded) {
      void loadAssistantConfig().catch(() => {});
    }
    void loadAssistantSettings().catch(() => {});
  }, [link]);

  useHerdrDocSync();

  const lastWarmHintKeyRef = useRef<string>("");
  // Keep a warm standby shell pre-positioned in the active local workspace's cwd & exact grid so Cmd+T is instant (0ms cd/Starship).
  useEffect(() => {
    if (!isTauri() || !native.available()) return;
    if (!localId) return;
    let targetFolder: string | undefined;
    if (selectedSpace) {
      const sep = selectedSpace.indexOf("\u0000");
      const selHost = sep >= 0 ? selectedSpace.slice(0, sep) : "";
      const selName = sep >= 0 ? selectedSpace.slice(sep + 1) : selectedSpace;
      if (selHost === localId) {
        const sp = (spacesMap[localId] ?? []).find((x) => x.name === selName);
        targetFolder = sp?.folder || (agentsMap[localId] ?? []).find((a) => (agentSpace(a) ?? "") === selName && a.cwd)?.cwd;
      }
    }
    if (!targetFolder) {
      const localSpaces = spacesMap[localId] ?? [];
      targetFolder = localSpaces.find((x) => x.active)?.folder ?? localSpaces[0]?.folder;
    }
    if (!targetFolder) return;
    const grid = measureTerminalGrid();
    const hintKey = `${targetFolder}:${grid.cols}x${grid.rows}`;
    if (lastWarmHintKeyRef.current === hintKey) return;
    const timer = window.setTimeout(() => {
      const nextGrid = measureTerminalGrid();
      const nextKey = `${targetFolder}:${nextGrid.cols}x${nextGrid.rows}`;
      if (lastWarmHintKeyRef.current === nextKey) return;
      lastWarmHintKeyRef.current = nextKey;
      void native.localTermSetWarmHint({ cwd: targetFolder, cols: nextGrid.cols, rows: nextGrid.rows });
    }, WARM_HINT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [agentsMap, localId, selectedSpace, spacesMap]);

  // Subscribe to host portals for all online hosts & auto-open full-width AI Browser tabs in the main workspace tab bar.
  const onlineHostIdsKey = useMemo(
    () =>
      Object.values(devices)
        .filter((d) => d.kind === "host" && d.online)
        .map((d) => d.id)
        .sort()
        .join(","),
    [devices],
  );
  useEffect(() => {
    const ids = onlineHostIdsKey ? onlineHostIdsKey.split(",") : [];
    if (!ids.length) return;
    let cancelled = false;
    let settleRefresh: ReturnType<typeof setTimeout> | null = null;
    const unsubs = ids.map((hid) => subscribeHostPortals(hid));
    void pollBrowserHubHosts(ids);
    const onlineSet = new Set(ids);
    const scheduleNextCheck = (step: number) => {
      if (cancelled || step >= RESTORE_SETTLE_FOLLOWUP_DELAYS_MS.length) return;
      const snap = restoreCacheStore.get();
      const stillWorking = hasAutoResumingHosts(snap, onlineSet) || countTrackedLostSessions(snap, onlineSet) > 0;
      if (!stillWorking) return;
      settleRefresh = setTimeout(() => {
        settleRefresh = null;
        if (cancelled) return;
        void pollRestoreHosts(ids, { includeUnifloRecent: false }).then(() => {
          scheduleNextCheck(step + 1);
        });
      }, RESTORE_SETTLE_FOLLOWUP_DELAYS_MS[step]!);
    };
    void pollRestoreHosts(ids, { includeUnifloRecent: false }).then(() => {
      scheduleNextCheck(0);
    });
    return () => {
      cancelled = true;
      if (settleRefresh) clearTimeout(settleRefresh);
      for (const fn of unsubs) fn();
    };
  }, [onlineHostIdsKey]);

  // Immediately evict destroyed AI browser spaces from `browserHubCacheStore` on the exact tick
  // `portal_event(action === "closed")` arrives, then trigger a debounced `browser.status` reconcile.
  useEffect(() => {
    const pendingPolls = new Map<string, ReturnType<typeof setTimeout>>();
    const scheduleHostPoll = (hostId: string) => {
      const existing = pendingPolls.get(hostId);
      if (existing) clearTimeout(existing);
      pendingPolls.set(
        hostId,
        setTimeout(() => {
          pendingPolls.delete(hostId);
          void pollBrowserHubHosts([hostId]);
        }, 250),
      );
    };
    const unsub = subscribePortalClosed((closedItem) => {
      const spaceId =
        typeof closedItem.aiBrowserSpaceId === "string" ? closedItem.aiBrowserSpaceId.trim() : "";
      const hostId = typeof closedItem.hostId === "string" ? closedItem.hostId.trim() : "";
      if (!spaceId || !hostId) return;
      evictBrowserHubSpace(browserHubCacheStore, hostId, spaceId, {
        portalId: closedItem.id,
        reason: "portal_closed",
      });
      scheduleHostPoll(hostId);
    });
    return () => {
      unsub();
      for (const timer of pendingPolls.values()) clearTimeout(timer);
      pendingPolls.clear();
    };
  }, []);

  // Reconcile Hub cache in both directions:
  // - New live AI-browser portal absent from Hub cache -> poll immediately (~20ms hydration).
  // - Disappeared portal or cached `agentWorking`/`agentHandoff` space absent from `portalStore` -> re-poll host cleanly.
  const prevPortalAiPairsRef = useRef<Set<string>>(new Set());
  const portalAiSyncKey = portalStore.use((s) =>
    Object.values(s.itemsByKey)
      .filter((it) => Boolean(it.aiBrowserSpaceId))
      .map((it) => `${it.hostId}:${it.aiBrowserSpaceId}`)
      .sort()
      .join(","),
  );
  useEffect(() => {
    const onlineSet = new Set(onlineHostIdsKey ? onlineHostIdsKey.split(",") : []);
    const livePairs = new Set(portalAiSyncKey ? portalAiSyncKey.split(",") : []);
    const prevPairs = prevPortalAiPairsRef.current;
    prevPortalAiPairsRef.current = livePairs;
    if (!onlineSet.size) return;

    const cachedByHost = browserHubCacheStore.get().spacesByHost;
    const deleted = getDeletedHubSpaceKeys();
    const hostsToPoll = new Set<string>();

    for (const pair of livePairs) {
      const idx = pair.indexOf(":");
      if (idx <= 0) continue;
      const hostId = pair.slice(0, idx);
      const spaceId = pair.slice(idx + 1);
      if (!onlineSet.has(hostId) || deleted.has(pair)) continue;
      const known = cachedByHost[hostId] ?? [];
      if (!known.some((sp) => sp.id === spaceId)) {
        hostsToPoll.add(hostId);
      }
    }

    for (const pair of prevPairs) {
      if (livePairs.has(pair)) continue;
      const idx = pair.indexOf(":");
      if (idx <= 0) continue;
      const hostId = pair.slice(0, idx);
      const spaceId = pair.slice(idx + 1);
      if (!onlineSet.has(hostId) || deleted.has(pair)) continue;
      const known = cachedByHost[hostId] ?? [];
      if (known.some((sp) => sp.id === spaceId)) {
        hostsToPoll.add(hostId);
      }
    }

    for (const hostId of findStaleActiveHubHosts(cachedByHost, livePairs, onlineSet, deleted)) {
      hostsToPoll.add(hostId);
    }

    if (hostsToPoll.size > 0) {
      void pollBrowserHubHosts([...hostsToPoll]);
    }
  }, [onlineHostIdsKey, portalAiSyncKey]);

  const seenUnknownSpacesRef = useRef<Map<string, number>>(new Map());
  // Only refresh spaces when a host introduces a previously unseen space name (60s TTL for CLI-only spaces).
  useEffect(() => {
    const now = Date.now();
    const spacesByHost = liveStore.get().spaces;
    for (const [hostId, list] of Object.entries(agentsMap)) {
      if (devices[hostId]?.online === false) continue;
      const known = new Set((spacesByHost[hostId] ?? []).map((s) => s.name));
      const unknown: string[] = [];
      for (const a of list) {
        const sp = agentSpace(a);
        if (sp && !known.has(sp)) unknown.push(sp);
      }
      if (unknown.length === 0) continue;
      unknown.sort();
      const cacheKey = `${hostId}:${unknown.join("|")}`;
      const lastAskedAt = seenUnknownSpacesRef.current.get(cacheKey) ?? 0;
      if (now - lastAskedAt < 60_000) continue;
      seenUnknownSpacesRef.current.set(cacheKey, now);
      if (seenUnknownSpacesRef.current.size > 64) {
        seenUnknownSpacesRef.current.clear();
        seenUnknownSpacesRef.current.set(cacheKey, now);
      }
      refreshHostSpaces(hostId);
    }
  }, [agentsMap, devices]);

  const hosts = useMemo(() => Object.values(devices).filter((d) => d.kind === "host"), [devices]);
  // Keep a valid Space selected whenever host spaces or agents exist so the tab bar stays Space-scoped like Herdr.app.
  useEffect(() => {
    const curSel = shellStore.get().selectedSpace;
    const all = allAgents(agentsMap);
    const agentByKey = getAgentByKeyIndex(agentsMap);
    if (curSel) {
      const sep = curSel.indexOf("\u0000");
      const selHost = sep >= 0 ? curSel.slice(0, sep) : "";
      const selName = sep >= 0 ? curSel.slice(sep + 1) : curSel;
      const stillExists =
        Boolean(spacesMap[selHost]?.some((sp) => sp.name === selName)) ||
        all.some((a) => a.deviceId === selHost && (agentSpace(a) ?? "") === selName);
      if (stillExists) return;
      const prevDocSpaceIds = new Set(
        shellStore
          .get()
          .tabs.filter((t) => t.docHostId === selHost && t.docSpaceName === selName && t.docSpaceId)
          .map((t) => t.docSpaceId!),
      );
      const renamedSpace = spacesMap[selHost]?.find((sp) => sp.id && prevDocSpaceIds.has(sp.id) && sp.name);
      if (renamedSpace) {
        setSelectedSpace(`${selHost}\u0000${renamedSpace.name}`, (k) => agentByKey.get(k), spacesMap, { trigger: "auto" });
        return;
      }
    }

    const localId = localHostIdStore.get();
    const candidateHosts = [
      ...(localId ? [localId] : []),
      ...hosts.filter((h) => h.online && h.id !== localId).map((h) => h.id),
      ...Object.keys(spacesMap),
      ...hosts.filter((h) => !h.online && h.id !== localId).map((h) => h.id),
    ];
    for (const hid of candidateHosts) {
      const list = spacesMap[hid];
      if (list?.length) {
        const pick = list.find((sp) => sp.active) ?? list.find((sp) => sp.terminals > 0) ?? list[0];
        if (pick) {
          setSelectedSpace(`${hid}\u0000${pick.name}`, (k) => agentByKey.get(k), spacesMap, { trigger: "auto" });
          return;
        }
      }
      const fallbackAgent = all.find((a) => a.deviceId === hid && agentSpace(a));
      const fallbackSpace = fallbackAgent ? agentSpace(fallbackAgent) : undefined;
      if (fallbackSpace) {
        setSelectedSpace(`${hid}\u0000${fallbackSpace}`, (k) => agentByKey.get(k), spacesMap, { trigger: "auto" });
        return;
      }
    }
  }, [agentsMap, hosts, spacesMap]);

  const agents = useMemo(() => allAgents(agentsMap).filter((a) => showShells || !a.isShell), [agentsMap, showShells]);
  const hasSnapshot = liveStore.use((s) => s.hasSnapshot);
  const remoteHydrationSeq = syncedUiStateStore.use((s) => s.remoteHydrationSeq);
  const pendingRemoteFocus = syncedUiStateStore.use((s) => s.pendingRemoteFocus);

  useEffect(() => {
    if (remoteHydrationSeq === 0) return;
    const changedKeys = consumeRemoteChangedAgentModeKeys();
    if (changedKeys.length === 0) return;
    applySyncedAgentViewModes(syncedUiStateStore.get().state, undefined, { onlyKeys: changedKeys });
  }, [remoteHydrationSeq]);

  // The first time agents arrive with nothing open, open the most urgent one, so the work
  // area shows something useful. Closing every tab afterwards leaves it empty.
  const autoOpened = useRef(shellStore.get().tabs.length > 0);

  useEffect(() => {
    if (!pendingRemoteFocus || !hasSnapshot) return;
    const { localLastInteractionAt } = syncedUiStateStore.get();
    if (localLastInteractionAt > 0 && typeof document !== "undefined" && document.hasFocus?.()) {
      const el = document.activeElement as HTMLElement | null;
      if (
        el &&
        (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)
      ) {
        return;
      }
    }
    const agentsByKey = getAgentByKeyIndex(agentsMap);
    applyRemoteFocusPositionToShell(pendingRemoteFocus, { agentsByKey, spacesMap });
    if (shellStore.get().tabs.length > 0) {
      autoOpened.current = true;
    }
    clearPendingRemoteFocus();
  }, [agentsMap, hasSnapshot, pendingRemoteFocus, spacesMap]);

  useEffect(() => {
    if (autoOpened.current || !agents.length) return;
    autoOpened.current = true;
    const pick = [...agents].sort(
      (x, y) => GROUP_RANK[listGroup(x, devices)] - GROUP_RANK[listGroup(y, devices)] || lastChange(y) - lastChange(x),
    )[0];
    if (pick && shellStore.get().tabs.length === 0) {
      const initialMode = resolveSyncedAgentPaneMode(pick.key, canUseChatUi(pick), undefined, "term");
      openAgentTab(pick.key, initialMode, { trigger: "auto" });
    }
  }, [agents, devices]);

  return null;
});

/** Mounted ONLY while the Command/Jump Palette is open so closed state pays zero liveStore/tab subscription cost. */
const DesktopPaletteHost = memo(function DesktopPaletteHost({
  mode,
  collapsed,
  onClose,
  onToggleSidebar,
  onPairPhone,
  onConnectRelay,
  onReopenGuide,
  onAddComputer,
  onOpenHelp,
  onNewAgent,
  onNewSpace,
  onSpawnTerminal,
  onSplitFocusedTerminal,
  onJumpUrgent,
  cachedContentSearch,
  onDeepSearch,
}: {
  mode: "command" | "jump";
  collapsed: boolean;
  onClose: () => void;
  onToggleSidebar: () => void;
  onPairPhone: () => void;
  onConnectRelay: () => void;
  onReopenGuide: () => void;
  onAddComputer: () => void;
  onOpenHelp: () => void;
  onNewAgent: (host?: string | null, space?: string | null) => void;
  onNewSpace: (host?: string | null) => void;
  onSpawnTerminal: () => void;
  onSplitFocusedTerminal: (direction: SplitDirection) => void;
  onJumpUrgent: () => void;
  cachedContentSearch: (query: string) => PaletteContentHit[];
  onDeepSearch: (
    query: string,
    opts: { scope: PaletteDeepSearchScope; signal: AbortSignal },
  ) => Promise<PaletteDeepSearchResult>;
}) {
  const paletteTabs = shellStore.use((s) => s.tabs);
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const spacesMap = liveStore.use((s) => s.spaces);
  const showShells = settingsStore.use((s) => s.showShells);
  const theme = settingsStore.use((s) => s.theme);
  const homePage = useClientConfig().browser.homePage;
  void spaceCloseStore.use((s) => s.entries);
  const agents = useMemo(() => allAgents(agentsMap).filter((a) => showShells || !a.isShell).filter((a) => !isAgentHiddenBySpaceClose(a, spacesMap[a.deviceId])), [agentsMap, showShells, spacesMap, spaceCloseStore.get().entries]);
  const isDark = theme === "dark" || (theme === "system" && document.documentElement.getAttribute("data-theme") === "dark");

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];
    const byKey = getAgentByKeyIndex(agentsMap);
    const topology = computeWorkspaceTopology(paletteTabs, shellStore.get().active, (k) => byKey.get(k), spacesMap, agents);
    for (const entry of buildPaletteAgentEntries(agents, devices, {
      localHostId: localHostIdStore.get(),
      pageNumberOf: (a) => getAgentPlacement(a, topology, spacesMap).pageNumber,
    })) {
      const key = entry.meta.agentKey;
      list.push({
        id: entry.id,
        group: entry.group,
        kind: "agent",
        label: entry.meta.title,
        terms: entry.terms,
        agent: entry.meta,
        run: () => openAgentTab(key),
      });
    }
    for (const t of paletteTabs) {
      const focusedContent = focusedLeafOfTab(t).content;
      const leaves = tabLeaves(t);
      if (focusedContent.kind === "agent" && leaves.length <= 1 && byKey.has(focusedContent.agentKey)) continue;
      const a = focusedContent.kind === "agent" ? byKey.get(focusedContent.agentKey) : undefined;
      const waitingInitialSync = !liveStore.get().hasSnapshot && (liveStore.get().link === "connecting" || liveStore.get().link === "idle");
      const baseLabel =
        focusedContent.kind === "agent"
          ? a
            ? agentTitle(a)
            : resolveMissingAgentPresentation({ agentKey: focusedContent.agentKey, waitingInitialSync }).shortLabel
          : focusedContent.title === "about:blank"
            ? "新网页"
            : focusedContent.title;
      const label = leaves.length > 1 ? `${baseLabel}（${leaves.length} 分屏）` : baseLabel;
      list.push({
        id: `tab:${t.id}`,
        group: PALETTE_TAB_GROUP,
        kind: "tab",
        label,
        hint:
          focusedContent.kind === "file" || focusedContent.kind === "diff"
            ? focusedContent.path
            : focusedContent.kind === "web"
              ? focusedContent.url
              : a
                ? devices[a.deviceId]?.name
                : undefined,
        icon:
          leaves.length > 1
            ? Columns2
            : focusedContent.kind === "agent"
              ? SquareStack
              : focusedContent.kind === "file"
                ? FolderTree
                : focusedContent.kind === "diff"
                  ? GitBranch
                  : Globe,
        terms: label,
        run: () => setActiveTab(t.id),
      });
    }
    list.push(
      { id: "new-terminal", group: "标签", label: "新建终端", keys: ["Mod", "T"], icon: Terminal, terms: "new terminal shell 终端", run: onSpawnTerminal },
      { id: "new-agent", group: "标签", label: "新建 Agent…", keys: ["Mod", "N"], icon: Plus, terms: "new agent claude codex", run: () => onNewAgent() },
      { id: "restore-sessions", group: "标签", label: "恢复中断 / 历史 Agent 会话…", icon: RotateCcw, terms: "restore resume uniflo crash reboot 恢复 续接 重启", run: () => openRecoveryModal() },
      { id: "new-space", group: "空间", label: "新建工作空间…", keys: ["Mod", "Shift", "N"], icon: Layers, terms: "space workspace new 空间", run: () => onNewSpace() },
      { id: "prev-space", group: "空间", label: "切换到上一个空间", keys: ["Mod", "Alt", "["], icon: Layers, terms: "space prev 空间", run: () => cycleSpace(-1) },
      { id: "next-space", group: "空间", label: "切换到下一个空间", keys: ["Mod", "Alt", "]"], icon: Layers, terms: "space next 空间", run: () => cycleSpace(1) },
      { id: "all-spaces", group: "空间", label: "显示全部空间", keys: ["Mod", "Alt", "0"], icon: Layers, terms: "space all 全部空间", run: () => setSelectedSpace(null) },
      { id: "new-web", group: "标签", label: "打开网页", icon: Globe, terms: "browser web", run: () => openWebTab(homePage || "about:blank") },
      { id: "close-tab", group: "标签", label: "关闭当前分屏或标签", keys: ["Mod", "W"], icon: X, run: () => closeActivePaneOrTab() },
      { id: "close-whole-tab", group: "标签", label: "关闭整个标签页", keys: ["Mod", "Shift", "W"], icon: X, run: () => closeWholeActiveTabNow() },
      { id: "next-tab", group: "标签", label: "下一个标签", keys: ["Mod", "Shift", "]"], run: () => cycleTab(1, currentVisibleTabs()) },
      { id: "prev-tab", group: "标签", label: "上一个标签", keys: ["Mod", "Shift", "["], run: () => cycleTab(-1, currentVisibleTabs()) },
      {
        id: "split-right",
        group: "分屏",
        label: "向右分屏新建终端",
        keys: IS_MAC ? ["Mod", "D"] : ["Mod", "Shift", "O"],
        icon: Columns2,
        terms: "split pane right column 分屏 右侧",
        run: () => onSplitFocusedTerminal("right"),
      },
      {
        id: "split-down",
        group: "分屏",
        label: "向下分屏新建终端",
        keys: ["Mod", "Shift", "D"],
        icon: Rows2,
        terms: "split pane down row 分屏 下方",
        run: () => onSplitFocusedTerminal("down"),
      },
      {
        id: "pane-zoom",
        group: "分屏",
        label: "最大化 / 还原当前分屏",
        keys: ["Mod", "Shift", "Enter"],
        icon: Maximize2,
        terms: "pane zoom maximize restore 放大 还原",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) toggleZoomTabPane(ref.tab.id, ref.paneId);
        },
      },
      {
        id: "pane-equalize",
        group: "分屏",
        label: "均分当前标签的分屏尺寸",
        keys: ["Mod", "Alt", "="],
        icon: Equal,
        terms: "equalize split balance 均分",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) equalizeTabSplits(ref.tab.id);
        },
      },
      {
        id: "pane-rebalance",
        group: "分屏",
        label: "规整当前页签分屏（等分网格）",
        icon: LayoutGrid,
        terms: "rebalance grid equal area split pane 规整 等分 网格 分屏",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) rebalanceTabSplits(ref.tab.id);
        },
      },
      {
        id: "pane-detach",
        group: "分屏",
        label: "拆分当前分屏为独立标签",
        icon: SquareArrowOutUpRight,
        terms: "detach split pane tab 拆分",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) detachPaneToTab(ref.tab.id, ref.paneId);
        },
      },
      {
        id: "pane-unsplit",
        group: "分屏",
        label: "将当前标签的所有分屏拆为独立标签",
        keys: ["Mod", "Alt", "Shift", "W"],
        icon: SquareArrowOutUpRight,
        terms: "unsplit split panes tabs 拆分全部",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) unsplitTabToTabs(ref.tab.id);
        },
      },
      {
        id: "pane-focus-left",
        group: "分屏",
        label: "焦点移到左侧分屏",
        keys: ["Mod", "Alt", "ArrowLeft"],
        icon: ArrowLeft,
        terms: "pane go focus left",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) focusPaneDirection(ref.tab.id, "left");
        },
      },
      {
        id: "pane-focus-right",
        group: "分屏",
        label: "焦点移到右侧分屏",
        keys: ["Mod", "Alt", "ArrowRight"],
        icon: ArrowRight,
        terms: "pane go focus right",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) focusPaneDirection(ref.tab.id, "right");
        },
      },
      {
        id: "pane-focus-up",
        group: "分屏",
        label: "焦点移到上方分屏",
        keys: ["Mod", "Alt", "ArrowUp"],
        icon: ArrowUp,
        terms: "pane go focus up",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) focusPaneDirection(ref.tab.id, "up");
        },
      },
      {
        id: "pane-focus-down",
        group: "分屏",
        label: "焦点移到下方分屏",
        keys: ["Mod", "Alt", "ArrowDown"],
        icon: ArrowDown,
        terms: "pane go focus down",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) focusPaneDirection(ref.tab.id, "down");
        },
      },
      {
        id: "pane-swap-left",
        group: "分屏",
        label: "与左侧分屏交换位置",
        keys: ["Mod", "Alt", "Shift", "ArrowLeft"],
        icon: ArrowLeftRight,
        terms: "pane swap left 交换",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) swapPaneDirection(ref.tab.id, "left");
        },
      },
      {
        id: "pane-swap-right",
        group: "分屏",
        label: "与右侧分屏交换位置",
        keys: ["Mod", "Alt", "Shift", "ArrowRight"],
        icon: ArrowLeftRight,
        terms: "pane swap right 交换",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) swapPaneDirection(ref.tab.id, "right");
        },
      },
      {
        id: "pane-swap-up",
        group: "分屏",
        label: "与上方分屏交换位置",
        keys: ["Mod", "Alt", "Shift", "ArrowUp"],
        icon: ArrowUpDown,
        terms: "pane swap up 交换",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) swapPaneDirection(ref.tab.id, "up");
        },
      },
      {
        id: "pane-swap-down",
        group: "分屏",
        label: "与下方分屏交换位置",
        keys: ["Mod", "Alt", "Shift", "ArrowDown"],
        icon: ArrowUpDown,
        terms: "pane swap down 交换",
        run: () => {
          const ref = currentFocusedPane();
          if (ref) swapPaneDirection(ref.tab.id, "down");
        },
      },
      {
        id: "term-search",
        group: "分屏",
        label: "在当前面板中查找",
        keys: IS_MAC ? ["Mod", "F"] : ["Mod", "Shift", "F"],
        icon: Search,
        terms: "find search terminal chat file diff browser output 查找 搜索",
        run: () => {
          const ref = currentFocusedPane();
          const content = ref ? focusedLeafOfTab(ref.tab).content : null;
          const seedQuery = extractSingleLineSelection();
          dispatchPaneFind({
            action: "open",
            ...(ref ? { targetTabId: ref.tab.id, targetPaneId: ref.paneId } : {}),
            ...(content?.kind === "agent" ? { targetAgentKey: content.agentKey } : {}),
            ...(seedQuery ? { seedQuery } : {}),
          });
        },
      },
      { id: "panel-files", group: "面板", label: "显示或隐藏文件", keys: ["Mod", "J"], icon: FolderTree, terms: "files", run: () => togglePanel("files") },
      { id: "panel-git", group: "面板", label: "显示或隐藏 Git 管理", keys: ["Mod", "Shift", "G"], icon: GitBranch, terms: "git diff commit branch", run: () => togglePanel("git") },
      { id: "ai-browser-hub", group: "面板", label: "打开或关闭浏览器空间总览", keys: ["Mod", "Alt", "B"], icon: LayoutGrid, terms: "browser web webview ai spaces hub 浏览器 网页 空间", run: () => toggleBrowserHub() },
      { id: "panel-assistant", group: "面板", label: "和小羊说话", keys: ["Mod", "Shift", "A"], icon: Sparkles, terms: "assistant 助理", run: () => togglePanel("assistant") },
      { id: "open-tasks", group: "应用", label: "打开任务页面", keys: ["Mod", "Shift", "K"], icon: Calendar, terms: "tasks calendar todo schedule 任务 日历 待办 排期", run: () => openTasksPage() },
      { id: "sidebar", group: "面板", label: collapsed ? "展开侧栏" : "收起侧栏", keys: ["Mod", "B"], icon: PanelLeft, run: onToggleSidebar },
      { id: "shortcut-help", group: "应用", label: "快捷键指南与帮助", keys: ["Mod", "/"], icon: Keyboard, terms: "shortcut help keymap 快捷键", run: onOpenHelp },
      { id: "jump-agent", group: "应用", label: "快速跳转到 Agent 或标签", keys: ["Mod", "O"], icon: Search, terms: "jump switch agent 跳转", run: () => setPalette("jump") },
      { id: "jump-urgent", group: "应用", label: "跳转到下一个需要你的 Agent", keys: ["Mod", "Shift", "U"], icon: Bell, terms: "urgent blocked waiting 阻塞 需要你", run: onJumpUrgent },
      { id: "agent-toggle-mode", group: "Agent 操作", label: "切换当前 Agent 对话 / 终端视图", keys: ["Mod", "E"], icon: MessageSquare, terms: "chat terminal mode toggle 切换视图", run: () => toggleFocusedAgentMode() },
      { id: "agent-focus-composer", group: "Agent 操作", label: "聚焦对话输入框", keys: ["Mod", "L"], icon: MessageSquare, terms: "focus composer input 输入框", run: () => dispatchFocusedAgentAction("focusComposer") },
      { id: "agent-model", group: "Agent 操作", label: "切换当前 Agent 模型", keys: ["Mod", "Alt", "M"], icon: Bot, terms: "model switch 模型", run: () => dispatchFocusedAgentAction("openModelPicker") },
      { id: "agent-thinking", group: "Agent 操作", label: "调整思考强度", keys: ["Mod", "Alt", "T"], icon: Cpu, terms: "thinking effort 思考", run: () => dispatchFocusedAgentAction("openThinkingPicker") },
      { id: "agent-usage", group: "Agent 操作", label: "查看会话用量统计", keys: ["Mod", "Alt", "U"], icon: BarChart2, terms: "usage cost 费用 用量", run: () => dispatchFocusedAgentAction("openUsageCard") },
      { id: "agent-interrupt", group: "Agent 操作", label: "中断当前 Agent 回复", keys: ["Mod", "."], icon: OctagonX, terms: "stop interrupt cancel 停止 中断", run: () => dispatchFocusedAgentAction("interruptAgent") },
      isH5Web()
        ? { id: "check-update", group: "应用", label: "刷新载入最新网页版", icon: RefreshCw, terms: "update upgrade reload 更新 版本 刷新", run: () => void refreshH5Bundle() }
        : { id: "check-update", group: "应用", label: "检查软件更新", icon: RefreshCw, terms: "update upgrade 更新 版本", run: () => void checkForUpdate("manual") },
    );
    list.push(
      { id: "pair", group: "操作", label: "扫码连接手机", icon: QrCode, terms: "phone qr", run: onPairPhone },
      { id: "relay", group: "操作", label: "连接中转服务器", icon: Server, terms: "relay server", run: onConnectRelay },
      { id: "add-computer", group: "操作", label: "添加电脑", icon: Plus, terms: "computer machine", run: onAddComputer },
      {
        id: "theme",
        group: "操作",
        label: isDark ? "切换到浅色" : "切换到暗色",
        keys: ["Mod", "Shift", "L"],
        icon: isDark ? Sun : Moon,
        terms: "theme dark light 外观",
        run: () => updateSettings({ theme: isDark ? "light" : "dark" }),
      },
      { id: "tutorial-replay", group: "操作", label: "重温新手引导", icon: BookOpen, terms: "tutorial onboarding 教程 引导 新手", run: openInteractiveTutorialReplay },
      { id: "guide", group: "操作", label: "重新打开首次接入向导", icon: BookOpen, run: onReopenGuide },
    );
    for (const f of SETTINGS_ITEMS) {
      list.push({
        id: `settings:${f.id}`,
        group: "设置",
        label: `设置：${f.title}`,
        icon: f.icon,
        keys: f.id === "look" ? ["Mod", ","] : undefined,
        terms: `settings ${f.keys} ${f.subtitle}`,
        run: () => openSettingsFrame(f.id),
      });
    }
    list.push(PHONE_ASSISTANT_SETTINGS_COMMAND);
    list.push({
      id: "term-font",
      group: "设置",
      label: "切换终端字体与字号…",
      icon: Terminal,
      terms: "font terminal 字体 字号 终端",
      run: () => openSettingsFrame("look"),
    });
    return list;
  }, [
    agents,
    agentsMap,
    collapsed,
    devices,
    homePage,
    isDark,
    onAddComputer,
    onConnectRelay,
    onJumpUrgent,
    onNewAgent,
    onNewSpace,
    onOpenHelp,
    onPairPhone,
    onReopenGuide,
    onSpawnTerminal,
    onSplitFocusedTerminal,
    onToggleSidebar,
    paletteTabs,
    spacesMap,
  ]);

  return (
    <Palette
      mode={mode}
      onClose={onClose}
      items={items}
      cachedContentSearch={cachedContentSearch}
      onDeepSearch={onDeepSearch}
    />
  );
});

/** Mounted ONLY while CreateAgentModal is open so root DesktopShell stays free of device subscriptions. */
const DesktopCreateAgentHost = memo(function DesktopCreateAgentHost({
  create,
  onClose,
}: {
  create: { host: string | null; space: string | null; preferNewSpace?: boolean };
  onClose: () => void;
}) {
  const toast = useToast();
  const devices = liveStore.use((s) => s.devices);
  const hosts = useMemo(() => Object.values(devices).filter((d) => d.kind === "host"), [devices]);

  return (
    <CreateAgentModal
      open
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
      hosts={hosts}
      defaultHost={create.host ?? null}
      defaultSpace={create.space ?? null}
      preferNewSpace={Boolean(create.preferNewSpace)}
      onOpenExistingSpace={(existingHostId, sp) => {
        const targetSpaceKey = `${existingHostId}\u0000${sp.name}`;
        const lookupNow = (k: string) => getAgentByKeyIndex(liveStore.get().agents).get(k);
        setSelectedSpace(targetSpaceKey, lookupNow, liveStore.get().spaces);
      }}
      onCreated={(info) => {
        const isShell = info.launcher === "shell";
        const folderBase = (info.folder ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || "";
        const resolvedSpaceName = info.spaceName?.trim() || folderBase || "workspace";
        const localId = info.terminalId || info.agentKey.split("/").pop()?.replace(/^hc:/, "") || info.agentKey;
        const optimisticCreatedAgent: Agent = {
          key: info.agentKey,
          deviceId: info.hostId,
          source: "hc" as const,
          localId,
          harness: isShell ? "zsh" : info.launcher,
          title: isShell ? "终端" : "新建 Agent",
          where: resolvedSpaceName,
          cwd: info.folder,
          status: isShell ? ("idle" as const) : ("working" as const),
          statusSince: Date.now(),
          isShell,
          updatedAt: Date.now(),
        };
        registerOptimisticAgent(optimisticCreatedAgent);
        const optimisticSpace = {
          id: info.spaceId || `sp-opt-${Date.now().toString(36)}`,
          name: resolvedSpaceName,
          ...(info.folder ? { folder: info.folder } : {}),
          tabs: 1,
          terminals: 1,
          active: true,
        };
        registerOptimisticSpaceCreate(info.hostId, optimisticSpace);
        liveStore.set((prev) => {
          const curAgents = prev.agents[info.hostId] ?? [];
          const nextAgents = curAgents.some((a) => a.key === info.agentKey)
            ? curAgents
            : [optimisticCreatedAgent, ...curAgents];
          const curSpaces = prev.spaces[info.hostId] ?? [];
          const hasSpace = curSpaces.some(
            (sp) => (info.spaceId && sp.id === info.spaceId) || sp.name === resolvedSpaceName,
          );
          const nextSpaces = hasSpace
            ? curSpaces.map((sp) => ({
                ...sp,
                active: (info.spaceId && sp.id === info.spaceId) || sp.name === resolvedSpaceName,
              }))
            : [...curSpaces.map((sp) => ({ ...sp, active: false })), optimisticSpace];
          return {
            ...prev,
            agents: { ...prev.agents, [info.hostId]: nextAgents },
            spaces: { ...prev.spaces, [info.hostId]: nextSpaces },
            rev: prev.rev + 1,
          };
        });
        const lookupNow = (k: string) => getAgentByKeyIndex(liveStore.get().agents).get(k);
        if (localId) {
          registerPendingTabPlacement(info.hostId, {
            terminalId: localId,
            agentKey: info.agentKey,
            ...(info.spaceId ? { docSpaceId: info.spaceId } : {}),
            docSpaceName: resolvedSpaceName,
            ...(info.tabId ? { docTabId: info.tabId } : {}),
            mode: "term",
          });
        }
        // Single atomic transition (tab creation + selectedSpace switch) avoids intermediate work/empty flash.
        openAgentTab(info.agentKey, "term", {
          followSpace: true,
          lookupAgent: lookupNow,
          spacesMap: liveStore.get().spaces,
          docMeta: {
            docHostId: info.hostId,
            ...(info.spaceId ? { docSpaceId: info.spaceId } : {}),
            docSpaceName: resolvedSpaceName,
            ...(info.tabId ? { docTabId: info.tabId } : {}),
          },
        });
        void pullHostDocNow(info.hostId);
        void rpcCall(info.hostId, "spaces.list", {})
          .then((res) => {
            const mergedSpaces = reconcileHostSpacesWithOptimistic(info.hostId, res.spaces);
            liveStore.set((prev) => ({ ...prev, spaces: { ...prev.spaces, [info.hostId]: mergedSpaces }, rev: prev.rev + 1 }));
            const serverSpace = info.spaceId ? mergedSpaces.find((sp) => sp.id === info.spaceId) : undefined;
            if (serverSpace && serverSpace.name && serverSpace.name !== resolvedSpaceName) {
              renameSpaceInShellStore(info.hostId, serverSpace.id, resolvedSpaceName, serverSpace.name);
            }
          })
          .catch(() => {});
        toast(isShell ? "已创建并打开终端" : "已创建并在终端中启动 Agent");
      }}
    />
  );
});

/**
 * Desktop shell v3 (R36): Herdr's window skeleton with our colours and words.
 * sidebar 268 (rail 44) | tabs 42 / body (padding 8, gap 8: pane + panel 368) / status 28.
 * Narrow windows and HarmonyOS keep the phone layout in App.tsx.
 */
export const DesktopShell = memo(function DesktopShell({
  collapsed,
  canToggleSidebar,
  onToggleSidebar,
  onPairPhone,
  onConnectRelay,
  onReopenGuide,
}: {
  collapsed: boolean;
  canToggleSidebar: boolean;
  onToggleSidebar: () => void;
  onPairPhone: () => void;
  onConnectRelay: () => void;
  onReopenGuide: () => void;
}) {
  const toast = useToast();
  const palette = shellStore.use((s) => s.palette);
  const settingsOpen = shellStore.use((s) => s.settings !== null);
  const memoryPressureLevel = useWorkbenchPressure();
  const browserHubOpen = shellStore.use((s) => s.browserHubOpen);
  const sidebarWidth = settingsStore.use((s) => s.sidebarWidth);
  const [create, setCreate] = useState<{ host: string | null; space: string | null; preferNewSpace?: boolean } | null>(null);
  const [addComputer, setAddComputer] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const inflightSpawnsRef = useRef(0);
  const reservedSplits = useRef(new Map<string, number>());
  const spawnSeqRef = useRef(0);
  const latestActivatedSpawnSeqRef = useRef(0);
  const paletteFocusRestoreRef = useRef<(() => void) | null>(null);
  const settingsFocusRestoreRef = useRef<(() => void) | null>(null);
  const prevPaletteOpenRef = useRef(Boolean(palette));
  const prevSettingsOpenRef = useRef(settingsOpen);

  useLayoutEffect(() => {
    const isOpen = Boolean(palette);
    const wasOpen = prevPaletteOpenRef.current;
    prevPaletteOpenRef.current = isOpen;
    if (isOpen && !wasOpen) {
      if (!paletteFocusRestoreRef.current) paletteFocusRestoreRef.current = pushFocusRestore();
    } else if (!isOpen && wasOpen) {
      const restore = paletteFocusRestoreRef.current;
      paletteFocusRestoreRef.current = null;
      return scheduleDeferredFocusRestore(restore, restoreSavedFocus);
    }
  }, [palette]);

  useLayoutEffect(() => {
    const wasOpen = prevSettingsOpenRef.current;
    prevSettingsOpenRef.current = settingsOpen;
    if (settingsOpen && !wasOpen) {
      if (!settingsFocusRestoreRef.current) settingsFocusRestoreRef.current = pushFocusRestore();
    } else if (!settingsOpen && wasOpen) {
      const restore = settingsFocusRestoreRef.current;
      settingsFocusRestoreRef.current = null;
      return scheduleDeferredFocusRestore(restore, restoreSavedFocus);
    }
  }, [settingsOpen]);

  useModifierHoldHints();
  useEffect(() => startAttentionCenter(), []);
  useEffect(() => installBrowserSpaceLifecycle(shellStore, tabLeaves), []);
  useEffect(() => installWindowFocusTelemetry(), []);
  useEffect(
    () =>
      installBrowserAiBridgeListeners(() => {
        // Open the native WebView browser space directly as a full-width topbar Tab (never the removed right drawer).
        const st = browserSpacesStore.get();
        const activeSp = st.spaces.find((sp) => sp.id === st.activeSpaceId) ?? st.spaces[0];
        if (!activeSp) return;
        const activePg = activeSp.tabs.find((t) => t.id === activeSp.activeTabId) ?? activeSp.tabs[0];
        openNativeBrowserSpaceTab(activeSp.id, activePg?.url || "about:blank", activeSp.name, {
          webId: activePg?.id,
        });
      }),
    [],
  );

  // AI browser spaces an agent opens run in the background: the topbar 浏览器 button counts them, and a space
  // becomes a tab only when the user picks it in the Browser Hub (never auto-opened, never steals focus).
  useEffect(() => {
    const onTourCommand = (ev: Event) => {
      const cmd = (ev as CustomEvent<{ action?: string }>).detail?.action;
      if (cmd === "closeModals") {
        setCreate(null);
        setAddComputer(false);
        setHelpOpen(false);
        closeBrowserHub("explicit");
        closeSettingsFrame();
        window.dispatchEvent(new CustomEvent("pocket:close-popovers", { detail: "tour" }));
      } else if (cmd === "openMachinesSettings") {
        setCreate(null);
        setAddComputer(false);
        openSettingsFrame("machines");
      } else if (cmd === "openAddComputer") {
        openSettingsFrame("machines");
        setAddComputer(true);
      } else if (cmd === "openCreateSpace") {
        closeSettingsFrame();
        setAddComputer(false);
        setCreate({ host: null, space: null, preferNewSpace: true });
      }
    };
    window.addEventListener("pocket:tour-command", onTourCommand);
    return () => window.removeEventListener("pocket:tour-command", onTourCommand);
  }, []);

  const newSpace = useCallback((host?: string | null) => {
    setCreate({ host: host ?? null, space: null, preferNewSpace: true });
  }, []);
  const newAgent = useCallback((host?: string | null, space?: string | null) => {
    if (host !== undefined || space !== undefined) {
      setCreate({ host: host ?? null, space: space ?? null });
      return;
    }
    const sel = shellStore.get().selectedSpace;
    if (sel) {
      const sep = sel.indexOf("\u0000");
      const selHost = sep >= 0 ? sel.slice(0, sep) : null;
      const selSpace = sep >= 0 ? sel.slice(sep + 1) : sel;
      setCreate({ host: selHost || null, space: selSpace || null });
    } else {
      setCreate({ host: null, space: null });
    }
  }, []);

  // Track window focus & visibility to pause background GPU animations cleanly,
  // release idle WebGL VRAM / trim session caches after 30s inactive (hidden or unfocused,
  // including Linux X11/Wayland screen-off), handle native memory-pressure events, and keep spaces synced gently.
  useEffect(() => {
    const WINDOW_IDLE_CLEANUP_MS = 30_000;
    let hiddenCleanupTimer: number | null = null;
    const syncFocusAttr = (focusedOverride?: boolean, visibleOverride?: boolean) => {
      if (typeof document === "undefined") return;
      const isHidden = visibleOverride === false || isWindowEffectivelyHidden();
      const isUnfocused =
        isHidden || (focusedOverride !== undefined ? !focusedOverride : !document.hasFocus());
      const isInactive = isHidden || isUnfocused;
      document.documentElement.dataset.appFocused = isInactive ? "false" : "true";
      if (isInactive) {
        document.documentElement.dataset.windowInactive = "true";
      } else {
        delete document.documentElement.dataset.windowInactive;
      }
      if (isHidden) {
        document.documentElement.dataset.windowHidden = "1";
      } else {
        delete document.documentElement.dataset.windowHidden;
      }
      if (isUnfocused) {
        document.documentElement.dataset.windowIdle = "1";
      } else {
        delete document.documentElement.dataset.windowIdle;
      }
      if (isInactive) {
        if (hiddenCleanupTimer === null) {
          hiddenCleanupTimer = window.setTimeout(() => {
            hiddenCleanupTimer = null;
            if (typeof document !== "undefined" && (isWindowEffectivelyHidden() || !document.hasFocus())) {
              releaseInactiveWebglOnHide();
              trimSessionEventsCacheForBackground();
              window.dispatchEvent(new CustomEvent("pocket:window-idle"));
            }
          }, WINDOW_IDLE_CLEANUP_MS);
        }
      } else if (hiddenCleanupTimer !== null) {
        window.clearTimeout(hiddenCleanupTimer);
        hiddenCleanupTimer = null;
      }
    };
    const syncSpaces = () => {
      if (typeof document !== "undefined" && (isWindowEffectivelyHidden() || !document.hasFocus())) return;
      refreshHostSpaces();
    };
    const onFocus = () => {
      syncFocusAttr(true);
      syncSpaces();
    };
    const onBlur = () => {
      syncFocusAttr(false);
    };
    const onVisibilityChange = () => {
      syncFocusAttr();
      syncSpaces();
    };
    // macOS WKWebView can fire `blur` (e.g. native context menu / sheet / child WebView) without
    // delivering a matching `focus` when the user clicks or types back in. Recover focus immediately
    // on real user interaction so `data-app-focused="false"` and `data-window-idle="1"` never latch.
    const onUserInteract = () => {
      if (typeof document === "undefined" || isWindowEffectivelyHidden()) return;
      if (
        document.documentElement.dataset.appFocused === "false" ||
        document.documentElement.dataset.windowIdle === "1" ||
        document.documentElement.dataset.windowInactive === "true"
      ) {
        syncFocusAttr(true, true);
      }
    };
    syncFocusAttr();
    const timer = window.setInterval(syncSpaces, 45_000);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerdown", onUserInteract, { passive: true, capture: true });
    window.addEventListener("keydown", onUserInteract, { passive: true, capture: true });
    window.addEventListener("resize", invalidateActiveTerminalPaneBox);
    document.addEventListener("visibilitychange", onVisibilityChange);

    let cancelled = false;
    let unlistenMemoryPressure: (() => void) | null = null;
    let unlistenMemoryPressureClear: (() => void) | null = null;
    let unlistenWindowVisibility: (() => void) | null = null;
    if (native.available()) {
      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          Promise.all([
            listen("pocket:memory-pressure", (ev) => {
              releaseInactiveWebglOnHide();
              trimSessionEventsCacheForBackground();
              applyMemoryPressureCacheTrim(parseMemoryPressureLevel(ev.payload));
              window.dispatchEvent(new CustomEvent("pocket:memory-pressure", { detail: ev.payload }));
            }),
            listen("pocket:memory-pressure-clear", (ev) => {
              window.dispatchEvent(new CustomEvent("pocket:memory-pressure-clear", { detail: ev.payload }));
            }),
            listen<NativeWindowVisibilityPayload>(NATIVE_WINDOW_VISIBILITY_EVENT, (ev) => {
              const visible = ev.payload?.visible !== false;
              const focused = typeof ev.payload?.focused === "boolean" ? ev.payload.focused : undefined;
              setNativeWindowVisibility(visible, focused);
              syncFocusAttr(focused, visible);
              if (visible && focused !== false) syncSpaces();
            }),
          ]),
        )
        .then(([unlistenPressure, unlistenClear, unlistenVis]) => {
          if (cancelled) {
            unlistenPressure();
            unlistenClear();
            unlistenVis();
          } else {
            unlistenMemoryPressure = unlistenPressure;
            unlistenMemoryPressureClear = unlistenClear;
            unlistenWindowVisibility = unlistenVis;
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      unlistenMemoryPressure?.();
      unlistenMemoryPressureClear?.();
      unlistenWindowVisibility?.();

      if (hiddenCleanupTimer !== null) window.clearTimeout(hiddenCleanupTimer);
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerdown", onUserInteract, { capture: true });
      window.removeEventListener("keydown", onUserInteract, { capture: true });
      window.removeEventListener("resize", invalidateActiveTerminalPaneBox);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (typeof document !== "undefined") {
        delete document.documentElement.dataset.windowHidden;
        delete document.documentElement.dataset.windowIdle;
        delete document.documentElement.dataset.windowInactive;
      }
    };
  }, []);

  const spawnTerminalNow = useCallback(
    async (
      preferredHost: string | null = null,
      preferredSpace: string | null = null,
      splitTarget?: SplitTarget,
    ) => {
      if (inflightSpawnsRef.current >= MAX_INFLIGHT_SPAWNS) return toast("正在新建多个终端，请完成后重试。", true);
      const release = splitTarget && reserveTerminalSplit(splitTarget, reservedSplits.current);
      if (typeof release === "string") return toast(release, true);
      const mySpawnSeq = ++spawnSeqRef.current;
      inflightSpawnsRef.current += 1;
      try {
      const { devices: devs, agents: agMap, spaces: spMap } = liveStore.get();
      const allMap = getAgentByKeyIndex(agMap);
      const lookup = (k: string) => allMap.get(k);
      const all = allAgents(agMap);
      const s = shellStore.get();
      const activeSpaceTabId = activeTabIdForSpace(s, lookup, spMap);
      const targetTab = splitTarget
        ? s.tabs.find((t) => t.id === splitTarget.tabId)
        : (activeSpaceTabId ? s.tabs.find((t) => t.id === activeSpaceTabId) : undefined);
      const targetLeaf = targetTab
        ? (splitTarget?.paneId
            ? tabLeaves(targetTab).find((l) => l.id === splitTarget.paneId)
            : undefined) ?? focusedLeafOfTab(targetTab)
        : undefined;
      const targetContent = targetLeaf?.content;
      const targetAgentKey =
        targetContent &&
        targetContent.kind !== "web" &&
        targetContent.kind !== "ai-browser" &&
        targetContent.kind !== "tasks"
          ? targetContent.agentKey
          : undefined;
      const activeAgent = targetAgentKey ? allMap.get(targetAgentKey) : undefined;
      const [selHost, selSpace] = s.selectedSpace ? (s.selectedSpace.split("\u0000") as [string, string]) : [null, null];

      const isOnlineHost = (id: string | null | undefined): id is string =>
        Boolean(id && devs[id]?.kind === "host" && devs[id]?.online);

      const localHostId = isTauri() ? localHostIdStore.get() || (await refreshLocalHostIdFast()) : null;

      const anchorHost = splitTarget && splitAnchorHost(activeAgent?.deviceId, targetAgentKey, targetTab?.docHostId);
      if (anchorHost && anchorHost !== localHostId && !isOnlineHost(anchorHost)) return toast("当前窗格的电脑已离线，未在其他电脑上创建终端。", true);
      const hostId = anchorHost ??
        (isOnlineHost(preferredHost) ? preferredHost : null) ??
        (isOnlineHost(selHost) ? selHost : null) ??
        (isOnlineHost(activeAgent?.deviceId) ? activeAgent.deviceId : null) ??
        Object.values(devs).find((d) => d.kind === "host" && d.online)?.id ??
        (isTauri() && localHostId ? localHostId : undefined);

      if (!hostId) return toast("当前没有在线的电脑，无法新建终端", true);

      const hostSpacesList = liveStore.get().spaces[hostId] ?? [];
      const targetSpaceKey = targetContent && "spaceKey" in targetContent ? targetContent.spaceKey : null;
      const spawnResolution = resolveSpawnSpaceTarget({
        hostId, hostSpacesList, splitTarget: Boolean(splitTarget), preferredSpace, selHost, selSpace, activeAgent, targetTab, targetSpaceKey,
      });
      if (spawnResolution.blockedReason !== null) return toast(spawnResolution.blockedReason, true);
      const { spaceName, matchedSpace: matchedKnownSpace } = spawnResolution;

      const folder =
        (activeAgent?.deviceId === hostId && !isAgentHiddenBySpaceClose(activeAgent, hostSpacesList) && activeAgent.cwd ? activeAgent.cwd : undefined) ??
        matchedKnownSpace?.folder ??
        all.find((a) => a.deviceId === hostId && !isAgentHiddenBySpaceClose(a, hostSpacesList) && (!spaceName || (resolveDesktopAgentSpace(a, hostSpacesList) ?? "") === spaceName) && a.cwd)?.cwd;

      const placePane = (
        key: string,
        resolvedSpaceName?: string,
        newPaneId?: string,
        localIdHint?: string,
        docMeta?: { spaceId?: string; tabId?: string },
      ) => {
        const termId = localIdHint || key.slice(`${hostId}/hc:`.length);
        if (splitTarget) {
          if (placeTerminalSplit(splitTarget, hostId, key, termId, newPaneId)) return;
          toast("原窗格已变化，新终端已保留在单独的标签中。");
        }
        const shouldActivate = !splitTarget && mySpawnSeq >= latestActivatedSpawnSeqRef.current;
        if (shouldActivate) latestActivatedSpawnSeqRef.current = mySpawnSeq;
        if (shouldActivate && resolvedSpaceName) {
          const targetSpaceKey = `${hostId}\u0000${resolvedSpaceName}`;
          if (shellStore.get().selectedSpace !== targetSpaceKey) {
            setSelectedSpace(targetSpaceKey, lookup, liveStore.get().spaces);
          }
        }
        if (termId) {
          registerPendingTabPlacement(hostId, {
            terminalId: termId,
            agentKey: key,
            ...(docMeta?.spaceId ? { docSpaceId: docMeta.spaceId } : {}),
            ...(resolvedSpaceName !== undefined ? { docSpaceName: resolvedSpaceName } : {}),
            ...(docMeta?.tabId ? { docTabId: docMeta.tabId } : {}),
            mode: "term",
          });
        }
        openAgentTab(key, "term", {
          ...(splitTarget ? { trigger: "auto" as const } : {}),
          followSpace: shouldActivate,
          activate: shouldActivate,
          ...(docMeta?.spaceId
            ? {
                docMeta: {
                  docHostId: hostId,
                  docSpaceId: docMeta.spaceId,
                  docSpaceName: resolvedSpaceName ?? "",
                  ...(docMeta.tabId ? { docTabId: docMeta.tabId } : {}),
                },
              }
            : {}),
        });
      };

      const addOptimisticShell = (
        key: string,
        terminalId: string,
        resolvedWhere: string | undefined,
        resolvedCwd: string | undefined,
        opts?: { pending?: boolean; replacingPendingKey?: string | null },
      ) => {
        const shellAgent: Agent = {
          key,
          deviceId: hostId,
          source: "hc",
          localId: terminalId,
          harness: "zsh",
          title: "终端",
          where: resolvedWhere,
          cwd: resolvedCwd,
          status: "idle",
          statusSince: Date.now(),
          isShell: true,
          updatedAt: Date.now(),
        };
        if (opts?.pending) beginPendingSpawn(shellAgent);
        else if (opts?.replacingPendingKey) completePendingSpawn(opts.replacingPendingKey, shellAgent);
        else registerOptimisticAgent(shellAgent);
        liveStore.set((prev) => {
          const list = prev.agents[hostId] ?? [];
          if (list.some((a) => a.key === key)) return prev;
          return { ...prev, agents: { ...prev.agents, [hostId]: [shellAgent, ...list] }, rev: prev.rev + 1 };
        });
      };

      // Path 1: For remote hosts, splitting an existing synced Herdr pane delegates to `herdr.command pane.split`.
      // On this local Mac, spawn directly via `localTermCreateShell` (<10ms) and push layout via `localHerdrDocSet`.
      const isLocalDesktop = isTauri() && native.available() && Boolean(localHostId && hostId === localHostId);
      const linkKind = isLocalDesktop
        ? "local"
        : (liveStore.get().directMeta[hostId]?.linkKind ?? "relay");
      const cmdTStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      const cmdTTraceId = startCmdTTrace({
        hostId,
        remote: !isLocalDesktop,
        split: Boolean(splitTarget),
        linkKind,
        startedAt: cmdTStartedAt,
      });
      const scheduleOptimisticPaintMark = () => {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => markCmdTOptimisticPaint(cmdTTraceId));
        } else {
          markCmdTOptimisticPaint(cmdTTraceId);
        }
      };

      const canUseHerdrPaneSplit = Boolean(
        !isLocalDesktop &&
          splitTarget &&
          targetTab &&
          targetLeaf &&
          targetLeaf.content.kind === "agent" &&
          activeAgent?.source === "hc" &&
          activeAgent.deviceId === hostId &&
          !targetLeaf.id.startsWith("p0:") &&
          !targetLeaf.id.startsWith("p-"),
      );
      if (canUseHerdrPaneSplit && splitTarget && targetTab && targetLeaf) {
        let createdRemotely = false;
        try {
          const splitRpcT0 = typeof performance !== "undefined" ? performance.now() : Date.now();
          const cmdRes = await rpcCall(
            hostId,
            "herdr.command",
            {
              command: "pane.split",
              args: { pane: targetLeaf.id, direction: splitTarget.direction },
            },
            10_000,
          );
          const payload = (cmdRes?.result ?? {}) as { terminal?: unknown; pane?: unknown };
          const rawTerm = typeof payload.terminal === "string" ? payload.terminal.trim() : "";
          if (rawTerm) {
            createdRemotely = true;
            const termId = rawTerm.includes("/") ? rawTerm.split("/").pop()! : rawTerm;
            const key = `${hostId}/hc:${termId}`;
            const newPaneId = typeof payload.pane === "string" && payload.pane.trim() ? payload.pane.trim() : undefined;
            const splitRpcMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - splitRpcT0;
            addOptimisticShell(key, termId, spaceName || undefined, folder || undefined);
            placePane(key, spaceName || undefined, newPaneId, termId);
            markCmdTJsCommit(cmdTTraceId);
            scheduleOptimisticPaintMark();
            markCmdTRpcDone(cmdTTraceId, {
              agentKey: key,
              rpcMs: splitRpcMs,
              linkKind: liveStore.get().directMeta[hostId]?.linkKind ?? linkKind,
            });
            refreshHostSpaces(hostId);
            return;
          }
          throw Object.assign(new Error("未收到新终端编号"), { uncertain: true });
        } catch (error) {
          if (uncertainSplit(error, createdRemotely)) {
            failCmdTTrace(cmdTTraceId, "split_unconfirmed");
            void pullHostDocNow(hostId);
            return toast("分屏结果待确认，正在刷新布局。未重复创建终端。", true);
          }
          // A rejected pane command can fall through to direct agent creation.
        }
      }
      const tryLocalShellCreate = async (): Promise<boolean> => {
        if (!isLocalDesktop) return false;
        let createdLocally = false;
        try {
          const localT0 = typeof performance !== "undefined" ? performance.now() : Date.now();
          const resolvedFolder = folder;
          const spaceId = matchedKnownSpace?.id;
          const localDocTabId =
            !splitTarget && spaceId
              ? `tb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
              : undefined;
          const grid = measureTerminalGrid(splitTarget?.direction);
          const created = await native.localTermCreateShell({
            cwd: resolvedFolder || undefined,
            cols: grid.cols,
            rows: grid.rows,
            display: grid.display,
            spaceName: spaceName || undefined,
            spaceId: spaceId || undefined,
            tabId: splitTarget ? targetTab?.docTabId : localDocTabId,
          });
          createdLocally = true;
          const key = `${hostId}/hc:${created.terminal}`;
          const localRpcMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - localT0;
          addOptimisticShell(key, created.terminal, spaceName || undefined, created.cwd || resolvedFolder || undefined);
          placePane(
            key,
            spaceName || undefined,
            undefined,
            created.terminal,
            spaceId ? { spaceId, ...(localDocTabId ? { tabId: localDocTabId } : {}) } : undefined,
          );
          markCmdTJsCommit(cmdTTraceId);
          scheduleOptimisticPaintMark();
          markCmdTRpcDone(cmdTTraceId, { agentKey: key, rpcMs: localRpcMs, hostSpawnMs: localRpcMs, linkKind: "local" });
          if (!splitTarget && spaceId) {
            void flushHostNow(hostId);
          }
          window.setTimeout(() => refreshHostSpaces(hostId), 600);
          return true;
        } catch (err) {
          if (!uncertainSplit(err, createdLocally)) return false;
          failCmdTTrace(cmdTTraceId, "local_placement_unconfirmed");
          void pullHostDocNow(hostId);
          toast("正在核对本机终端，请勿重复创建。", true);
          return true;
        }
      };

      // Always create local shells & splits directly via local `hc` channel0 without relay round-trips.
      if (isLocalDesktop) {
        if (await tryLocalShellCreate()) return;
      }

      // Remote non-split Cmd+T: open an optimistic shell tab immediately (<16ms UI response) before
      // awaiting `agent.create`, then swap its key in place once hostd returns the real terminal id.
      const pendingKey = !splitTarget ? `${hostId}/pending:${cmdTTraceId}` : null;
      const removePendingShell = () => {
        if (!pendingKey) return;
        failPendingSpawn(pendingKey);
        liveStore.set((prev) => {
          const list = prev.agents[hostId];
          if (!list || !list.some((a) => a.key === pendingKey)) return prev;
          return {
            ...prev,
            agents: { ...prev.agents, [hostId]: list.filter((a) => a.key !== pendingKey) },
            rev: prev.rev + 1,
          };
        });
      };
      if (pendingKey) {
        const shouldActivatePending = mySpawnSeq >= latestActivatedSpawnSeqRef.current;
        if (shouldActivatePending) latestActivatedSpawnSeqRef.current = mySpawnSeq;
        if (shouldActivatePending && spaceName) {
          const targetSpaceKey = `${hostId}\u0000${spaceName}`;
          if (shellStore.get().selectedSpace !== targetSpaceKey) {
            setSelectedSpace(targetSpaceKey, lookup, liveStore.get().spaces);
          }
        }
        addOptimisticShell(pendingKey, `pending-${cmdTTraceId}`, spaceName || undefined, folder || undefined, { pending: true });
        openAgentTab(pendingKey, "term", {
          followSpace: shouldActivatePending,
          activate: shouldActivatePending,
          ...(matchedKnownSpace?.id
            ? {
                docMeta: {
                  docHostId: hostId,
                  docSpaceId: matchedKnownSpace.id,
                  docSpaceName: matchedKnownSpace.name || spaceName || "",
                },
              }
            : {}),
        });
        markCmdTJsCommit(cmdTTraceId);
        scheduleOptimisticPaintMark();
      }

      try {
        // Avoid redundant serial `spaces.list` (which can stall 1.2-2.5s on remote hosts) whenever we
        // already know a space id, space name, or working folder from in-memory state.
        let spacesRpcMs = 0;
        let spRes: { spaces?: typeof hostSpacesList; folders?: string[] } | null = null;
        if (!matchedKnownSpace?.id && !spaceName && !folder) {
          const spT0 = typeof performance !== "undefined" ? performance.now() : Date.now();
          spRes = await rpcCall(hostId, "spaces.list", {}, 6_000).catch(() => null);
          spacesRpcMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - spT0;
        }
        const spacesForMatch = spRes?.spaces?.length ? spRes.spaces : hostSpacesList;
        const matchedSpace = spaceName
          ? spacesForMatch.find((sp) => sp.name === spaceName)
          : (matchedKnownSpace ?? spacesForMatch.find((sp) => sp.active) ?? spacesForMatch[0]);
        const spaceId = matchedSpace?.id ?? matchedKnownSpace?.id;
        const resolvedFolder = folder || matchedSpace?.folder || spRes?.folders?.[0];
        const createRpcT0 = typeof performance !== "undefined" ? performance.now() : Date.now();
        const created = await rpcCall(
          hostId,
          "agent.create",
          {
            space: spaceId || undefined,
            ...(!spaceId && spaceName ? { spaceName } : {}),
            // Always forward known `folder` even when `spaceId` is set so hostd skips `herdr-app ls` folder lookup.
            folder: resolvedFolder || undefined,
            launcher: "shell",
            includeTiming: true,
          },
          20_000,
        );
        const createRpcMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - createRpcT0;
        if (!created || typeof created.agent !== "string" || !created.agent.trim()) {
          throw new Error("agent_create_missing_agent");
        }
        const resolvedWhere = matchedSpace?.name || spaceName || undefined;
        addOptimisticShell(created.agent, created.terminal, resolvedWhere, resolvedFolder || undefined, { replacingPendingKey: pendingKey });
        const resolvedSpaceId = created.space || spaceId;
        if (pendingKey) {
          if (created.terminal) {
            registerPendingTabPlacement(hostId, {
              terminalId: created.terminal,
              agentKey: created.agent,
              ...(resolvedSpaceId ? { docSpaceId: resolvedSpaceId } : {}),
              ...(resolvedWhere !== undefined ? { docSpaceName: resolvedWhere } : {}),
              ...(created.tab ? { docTabId: created.tab } : {}),
              mode: "term",
            });
          }
          replaceAgentTabInPlace(
            pendingKey,
            created.agent,
            "term",
            resolvedSpaceId
              ? {
                  docHostId: hostId,
                  docSpaceId: resolvedSpaceId,
                  docSpaceName: resolvedWhere ?? "",
                  ...(created.tab ? { docTabId: created.tab } : {}),
                }
              : undefined,
          );
          removePendingShell();
        } else {
          placePane(created.agent, resolvedWhere, undefined, created.terminal, {
            spaceId: resolvedSpaceId,
            ...(created.tab ? { tabId: created.tab } : {}),
          });
          scheduleOptimisticPaintMark();
        }
        markCmdTRpcDone(cmdTTraceId, {
          agentKey: created.agent,
          rpcMs: createRpcMs,
          hostSpawnMs: typeof created.hostSpawnMs === "number" ? created.hostSpawnMs : undefined,
          spacesRpcMs,
          linkKind: liveStore.get().directMeta[hostId]?.linkKind ?? linkKind,
        });
        void pullHostDocNow(hostId);
        refreshHostSpaces(hostId);
      } catch (e) {
        if (pendingKey) {
          const pendingTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === pendingKey);
          if (pendingTab) closeTab(pendingTab.id);
          removePendingShell();
        }
        if (!splitTarget && isLocalDesktop && (await tryLocalShellCreate())) return;
        failCmdTTrace(cmdTTraceId, (e as Error)?.message || "create_failed");
        toast((e as Error).message, true);
      }
      } finally {
        release?.();
        inflightSpawnsRef.current = Math.max(0, inflightSpawnsRef.current - 1);
      }
    },
    [toast],
  );

  const splitFocusedTerminal = useCallback(
    (direction: SplitDirection) => {
      const ref = currentFocusedPane();
      if (!ref) return toast(noSplitTarget, true);
      void spawnTerminalNow(null, null, { tabId: ref.tab.id, paneId: ref.paneId, direction });
    },
    [spawnTerminalNow, toast],
  );

  const jumpUrgentAgent = useCallback(() => {
    if (jumpToNextAttentionItem()) return;
    if (attentionStore.get().visibleFilter) {
      toast("当前筛选下没有提醒");
      return;
    }
    const live = liveStore.get();
    const list = allAgents(live.agents)
      .filter((a) => listGroup(a, live.devices) === "blocked")
      .sort((a, b) => lastChange(b) - lastChange(a));
    if (!list.length) {
      toast("当前没有待处理的审批、提问、报错或完成提醒");
      return;
    }
    const ref = currentFocusedPane();
    const curKey =
      ref && focusedLeafOfTab(ref.tab).content.kind === "agent"
        ? (focusedLeafOfTab(ref.tab).content as { agentKey: string }).agentKey
        : null;
    const curIdx = curKey ? list.findIndex((a) => a.key === curKey) : -1;
    const picked = list[(curIdx + 1) % list.length]!;
    openAgentTab(picked.key, undefined, { trigger: "shortcut" });
  }, [toast]);

  const handleClosePalette = useCallback(() => setPalette(false), []);
  const handleCloseCreate = useCallback(() => setCreate(null), []);
  const handleOpenAddComputer = useCallback(() => setAddComputer(true), []);
  const handleOpenHelp = useCallback(() => setHelpOpen(true), []);
  const handleReopenGuideFromSettings = useCallback(() => {
    closeSettingsFrame();
    onReopenGuide();
  }, [onReopenGuide]);

  const jumpUrgentRef = useRef(jumpUrgentAgent);
  jumpUrgentRef.current = jumpUrgentAgent;

  useEffect(() => installPlainCopyGuard(), []);

  useEffect(() => {
    const onToggleHelp = () => setHelpOpen((prev) => !prev);
    const onJumpUrgent = () => jumpUrgentRef.current();
    window.addEventListener("pocket:toggle-shortcut-help", onToggleHelp);
    window.addEventListener("pocket:jump-urgent", onJumpUrgent);
    return () => {
      window.removeEventListener("pocket:toggle-shortcut-help", onToggleHelp);
      window.removeEventListener("pocket:jump-urgent", onJumpUrgent);
    };
  }, []);

  // Track Ctrl/Cmd modifier state for click-to-jump file links ONLY while hovering a file link.
  // Flipping `data-link-mod` on <html> during arbitrary Cmd+A/Cmd+C shortcuts invalidates root
  // styles across large open editors (~1.0-1.4s freeze per flip on 500 KiB multi-line files).
  useEffect(() => {
    let hoveredLink = false;
    const isFileLinkTarget = (target: EventTarget | null): boolean =>
      Boolean(target instanceof Element && target.closest(".md-file-chip, .md-file-link"));
    const sync = (active: boolean) => {
      const next = active && hoveredLink ? "true" : "false";
      if (document.documentElement.dataset.linkMod !== next) {
        document.documentElement.dataset.linkMod = next;
      }
    };
    const onKeyEvent = (e: KeyboardEvent) => {
      if (!hoveredLink && document.documentElement.dataset.linkMod !== "true") return;
      sync(e.ctrlKey || e.metaKey);
    };
    const onPointerOver = (e: PointerEvent) => {
      const overLink = isFileLinkTarget(e.target);
      if (overLink === hoveredLink) return;
      hoveredLink = overLink;
      sync(e.ctrlKey || e.metaKey);
    };
    const clear = () => {
      hoveredLink = false;
      sync(false);
    };
    sync(false);
    window.addEventListener("keydown", onKeyEvent, true);
    window.addEventListener("keyup", onKeyEvent, true);
    window.addEventListener("pointerover", onPointerOver, { capture: true, passive: true });
    window.addEventListener("paste", clear, true);
    window.addEventListener("copy", clear, true);
    window.addEventListener("contextmenu", clear, true);
    window.addEventListener("blur", clear);
    return () => {
      delete document.documentElement.dataset.linkMod;
      window.removeEventListener("keydown", onKeyEvent, true);
      window.removeEventListener("keyup", onKeyEvent, true);
      window.removeEventListener("pointerover", onPointerOver, true);
      window.removeEventListener("paste", clear, true);
      window.removeEventListener("copy", clear, true);
      window.removeEventListener("contextmenu", clear, true);
      window.removeEventListener("blur", clear);
    };
  }, []);

  // Window shortcuts (shell/shortcuts.ts). On Windows a focused terminal box keeps bare Ctrl+letter keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const imeBusy = e.isComposing || e.keyCode === 229 || e.key === "Process" || e.key === "Dead";
      if (!imeBusy && shouldDesktopShellYieldKeyToMonaco(e)) {
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key)) {
        const s = shellStore.get();
        const dialogUp = isBlockingModalDialogOpen() && !s.settings && !s.palette;
        if (dialogUp || s.settings || s.palette || s.browserHubOpen || s.recoveryOpen) return;
        const vis = currentVisibleTabs();
        const picked = e.key === "9" ? vis[vis.length - 1] : vis[Number(e.key) - 1];
        if (picked) {
          e.preventDefault();
          logAction("ui", "ui.shortcut", { id: e.key === "9" ? "jumpLastTab" : "jumpTabRange", slot: Number(e.key) });
          setActiveTab(picked.id, { trigger: "shortcut" });
        }
        return;
      }
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.defaultPrevented) {
        const tgt = e.target as HTMLElement | null;
        const inEditable = Boolean(tgt && (tgt.tagName === "INPUT" || tgt.tagName === "TEXTAREA" || tgt.isContentEditable));
        const s = shellStore.get();
        const dialogUp = isBlockingModalDialogOpen();
        if (!inEditable && !dialogUp && overlayStore.get().open === 0 && !s.settings && !s.palette && !s.peek && !s.browserHubOpen && !s.recoveryOpen) {
          const ref = currentFocusedPane();
          if (ref && tabLeaves(ref.tab).length === 1) {
            const leaf = focusedLeafOfTab(ref.tab);
            if (leaf.content.kind === "file" || leaf.content.kind === "diff") {
              e.preventDefault();
              requestClosePane(ref.tab.id, ref.paneId);
              return;
            }
          }
        }
      }
      const lowerKey = e.key.toLowerCase();
      const dispatchOpenPaneFind = () => {
        const cur = shellStore.get();
        if (cur.palette) return;
        const seedQuery = extractSingleLineSelection();
        if (cur.settings) {
          dispatchPaneFind({
            action: "open",
            ...(seedQuery ? { seedQuery } : {}),
          });
          return;
        }
        const ref = currentFocusedPane();
        const content = ref ? focusedLeafOfTab(ref.tab).content : null;
        dispatchPaneFind({
          action: "open",
          ...(ref ? { targetTabId: ref.tab.id, targetPaneId: ref.paneId } : {}),
          ...(content?.kind === "agent" ? { targetAgentKey: content.agentKey } : {}),
          ...(seedQuery ? { seedQuery } : {}),
        });
      };

      // Global Find Next / Prev when any pane FindBar is open (Mod+Shift+G falls through to Git panel when closed).
      if (!imeBusy && mod && !e.altKey && lowerKey === "g" && isAnyPaneFindOpen()) {
        const cur = shellStore.get();
        const dialogUp = isBlockingModalDialogOpen() && !cur.settings && !cur.palette;
        if (!dialogUp && !cur.palette) {
          e.preventDefault();
          logAction("ui", "ui.shortcut", { id: e.shiftKey ? "paneFindPrev" : "paneFindNext" });
          dispatchPaneFind({ action: e.shiftKey ? "prev" : "next" });
          return;
        }
      }

      // Windows/Linux bare Ctrl+F opens unified pane find everywhere EXCEPT inside xterm (keeps readline ^F intact).
      if (
        !imeBusy &&
        !IS_MAC &&
        mod &&
        !e.shiftKey &&
        !e.altKey &&
        lowerKey === "f" &&
        !isInsideXtermTextarea(e.target) &&
        !terminalOwnsCtrlK(e.target)
      ) {
        const cur = shellStore.get();
        const dialogUp = isBlockingModalDialogOpen() && !cur.settings && !cur.palette;
        if (!dialogUp && !cur.palette) {
          e.preventDefault();
          logAction("ui", "ui.shortcut", { id: "terminalSearch" });
          dispatchOpenPaneFind();
          return;
        }
      }

      const id = matchShortcut(e);
      if (!id) return;
      if (!IS_MAC && !e.shiftKey && !e.altKey && /^[a-z]$/i.test(e.key) && terminalOwnsCtrlK(e.target)) return;
      const s = shellStore.get();
      if (id === "interruptAgent" && (s.settings || s.palette || document.querySelector(
        '[role="dialog"]:not([data-state="closed"]):not([hidden]), [role="alertdialog"], [role="menu"][data-state="open"]',
      ))) return;
      // Another blocking modal on top (Settings, Palette, pairing, confirm, avatar picker, peek): only palette, jump, help, and settings toggles pass.
      const dialogUp = isBlockingModalDialogOpen() || Boolean(s.settings) || Boolean(s.palette);
      if (dialogUp && id !== "palette" && id !== "jumpAgent" && id !== "settings" && id !== "shortcutHelp" && !(s.settings && id === "terminalSearch")) return;
      e.preventDefault();
      if (e.repeat && isNonRepeatableShortcut(id)) return;
      logAction("ui", "ui.shortcut", { id });
      switch (id) {
        case "shortcutHelp":
          setHelpOpen((prev) => !prev);
          break;
        case "jumpAgent":
          if (s.palette === "jump") {
            setPalette(false);
          } else {
            if (!s.palette && !paletteFocusRestoreRef.current) {
              paletteFocusRestoreRef.current = pushFocusRestore();
            }
            setPalette("jump");
          }
          break;
        case "jumpUrgent":
          jumpUrgentRef.current();
          break;
        case "toggleTheme": {
          const curDark = document.documentElement.getAttribute("data-theme") === "dark";
          updateSettings({ theme: curDark ? "light" : "dark" });
          break;
        }
        case "newSpace":
          newSpace();
          break;
        case "prevSpace":
          cycleSpace(-1);
          break;
        case "nextSpace":
          cycleSpace(1);
          break;
        case "allSpaces":
          setSelectedSpace(null, undefined, undefined, { trigger: "shortcut" });
          break;
        case "newAgentDialog":
          newAgent();
          break;
        case "closeWholeTab":
          closeWholeActiveTabNow();
          break;
        case "equalizeSplits": {
          const ref = currentFocusedPane();
          if (ref) equalizeTabSplits(ref.tab.id);
          break;
        }
        case "unsplitTab": {
          const ref = currentFocusedPane();
          if (ref) unsplitTabToTabs(ref.tab.id);
          break;
        }
        case "toggleBrowser":
          toggleBrowserHub();
          break;
        case "togglePaneMode":
          toggleFocusedAgentMode();
          break;
        case "focusComposer":
          dispatchFocusedAgentAction("focusComposer");
          break;
        case "openModelPicker":
          dispatchFocusedAgentAction("openModelPicker");
          break;
        case "openThinkingPicker":
          dispatchFocusedAgentAction("openThinkingPicker");
          break;
        case "openUsageCard":
          dispatchFocusedAgentAction("openUsageCard");
          break;
        case "interruptAgent":
          dispatchFocusedAgentAction("interruptAgent");
          break;
        case "terminalSearch": {
          dispatchOpenPaneFind();
          break;
        }
        case "palette":
          if (s.palette) {
            setPalette(false);
          } else {
            if (!paletteFocusRestoreRef.current) {
              paletteFocusRestoreRef.current = pushFocusRestore();
            }
            setPalette("command");
          }
          break;
        case "settings":
          if (s.settings) {
            closeSettingsFrame();
          } else {
            if (!settingsFocusRestoreRef.current) {
              settingsFocusRestoreRef.current = pushFocusRestore();
            }
            openSettingsFrame("look");
          }
          break;
        case "newAgent":
          if (e.repeat) return;
          void spawnTerminalNow();
          break;
        case "closeTab":
          closeActivePaneOrTab();
          break;
        case "nextTab":
          cycleTab(1, currentVisibleTabs());
          break;
        case "prevTab":
          cycleTab(-1, currentVisibleTabs());
          break;
        case "splitRight":
          if (e.repeat) return;
          splitFocusedTerminal("right");
          break;
        case "splitDown":
          if (e.repeat) return;
          splitFocusedTerminal("down");
          break;
        case "zoomPane": {
          const ref = currentFocusedPane();
          if (ref) toggleZoomTabPane(ref.tab.id, ref.paneId);
          break;
        }
        case "focusPaneLeft": {
          const ref = currentFocusedPane();
          if (ref) focusPaneDirection(ref.tab.id, "left");
          break;
        }
        case "focusPaneRight": {
          const ref = currentFocusedPane();
          if (ref) focusPaneDirection(ref.tab.id, "right");
          break;
        }
        case "focusPaneUp": {
          const ref = currentFocusedPane();
          if (ref) focusPaneDirection(ref.tab.id, "up");
          break;
        }
        case "focusPaneDown": {
          const ref = currentFocusedPane();
          if (ref) focusPaneDirection(ref.tab.id, "down");
          break;
        }
        case "swapPaneLeft": {
          const ref = currentFocusedPane();
          if (ref) swapPaneDirection(ref.tab.id, "left");
          break;
        }
        case "swapPaneRight": {
          const ref = currentFocusedPane();
          if (ref) swapPaneDirection(ref.tab.id, "right");
          break;
        }
        case "swapPaneUp": {
          const ref = currentFocusedPane();
          if (ref) swapPaneDirection(ref.tab.id, "up");
          break;
        }
        case "swapPaneDown": {
          const ref = currentFocusedPane();
          if (ref) swapPaneDirection(ref.tab.id, "down");
          break;
        }
        case "toggleSidebar":
          if (canToggleSidebar) onToggleSidebar();
          break;
        case "togglePanel":
          togglePanel("files");
          break;
        case "toggleGit":
          togglePanel("git");
          break;
        case "assistant":
          togglePanel("assistant");
          break;
        case "openTasks":
          toggleTasksPage();
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canToggleSidebar, newAgent, newSpace, onToggleSidebar, spawnTerminalNow, splitFocusedTerminal]);

  const handleShellNewTerminal = useCallback(() => {
    void spawnTerminalNow();
  }, [spawnTerminalNow]);
  const handleShellNewAgent = useCallback(() => {
    newAgent();
  }, [newAgent]);
  const handleShellSplitNewTerminal = useCallback(
    (tabId: string, paneId: string, direction: SplitDirection) => {
      void spawnTerminalNow(null, null, { tabId, paneId, direction });
    },
    [spawnTerminalNow],
  );

  const handleSidebarNewTerminal = useCallback(
    (h: string | null, sp: string | null) => {
      void spawnTerminalNow(h, sp);
    },
    [spawnTerminalNow],
  );

  const cachedContentSearch = useCallback(
    (query: string): PaletteContentHit[] => {
      const cached = listCachedSessionEvents();
      if (cached.length === 0) return [];
      const live = liveStore.get();
      const localHostId = localHostIdStore.get();
      const byAgentKey = getAgentByKeyIndex(live.agents);
      const entries = cached.map((c) => {
        const a = byAgentKey.get(c.agentKey);
        const deviceId = a?.deviceId ?? c.agentKey.split("/")[0] ?? "";
        const isLocal = Boolean(localHostId && deviceId === localHostId);
        const deviceLabel = isLocal ? "本机" : (live.devices[deviceId]?.name?.trim() || deviceId || "远程");
        return {
          agentKey: c.agentKey,
          sessionKey: c.sessionKey,
          deviceId,
          deviceLabel,
          isLocal,
          harness: a?.harness || "agent",
          title: a ? agentTitle(a) : c.sessionKey,
          spaceName: a ? agentSpace(a) : null,
          cwd: a?.cwd,
          events: c.events,
        };
      });
      return searchCachedConversations(query, entries, PALETTE_DEEP_SEARCH_PER_HOST_LIMIT).map((hit) => ({
        id: hit.id,
        agentKey: hit.agentKey,
        deviceId: hit.deviceId,
        deviceLabel: hit.deviceLabel,
        isLocal: hit.isLocal,
        sessionKey: hit.sessionKey,
        harness: hit.harness,
        title: hit.title,
        spaceName: hit.spaceName,
        cwd: hit.cwd,
        eventId: hit.eventId,
        eventKind: hit.eventKind,
        snippet: hit.snippet,
        ts: hit.ts,
        score: hit.score,
        source: "cache" as const,
        run: () => {
          if (!hit.agentKey) return;
          const target = byAgentKey.get(hit.agentKey);
          const jump = buildAgentSearchTarget(hit);
          if (!jump || !target || !canUseChatUi(target) || !isAgentSearchOwner(jump, target)) {
            toast("无法定位原消息，可能已切换会话或缺少消息标识");
            return;
          }
          setPendingChatJump(hit.agentKey, jump);
          openAgentTab(hit.agentKey, "chat", { trigger: "shortcut" });
          dispatchPaneFind({ action: "open", targetAgentKey: hit.agentKey, seedQuery: jump.query, targetEventId: jump.eventId });
        },
      }));
    },
    [],
  );

  const handleDeepPaletteSearch = useCallback(
    async (
      query: string,
      opts: { scope: PaletteDeepSearchScope; signal: AbortSignal },
    ): Promise<PaletteDeepSearchResult> => {
      const startedAt = performance.now();
      const live = liveStore.get();
      const localHostId = localHostIdStore.get();
      const onlineHostIds = Object.values(live.devices)
        .filter((d) => d.kind === "host" && d.online)
        .map((d) => d.id);
      if (onlineHostIds.length === 0) {
        return { contentHits: [], fileHits: [], elapsedMs: 0, engine: "offline" };
      }

      const byAgentKey = getAgentByKeyIndex(live.agents);
      const allContent: PaletteContentHit[] = [];
      const allFiles: PaletteFileHit[] = [];
      const engines = new Set<string>();
      let partial = false;

      await Promise.all(
        onlineHostIds.map(async (hostId) => {
          if (opts.signal.aborted) return;
          try {
            const res = await rpcCall(
              hostId,
              "palette.search",
              { q: query, scope: opts.scope, limit: PALETTE_DEEP_SEARCH_PER_HOST_LIMIT },
              PALETTE_DEEP_SEARCH_TIMEOUT_MS,
            );
            if (opts.signal.aborted) return;
            if (res.engine && res.engine !== "empty" && res.engine !== "none") engines.add(res.engine);
            const isLocal = Boolean(localHostId && hostId === localHostId);
            const deviceLabel = isLocal ? "本机" : (live.devices[hostId]?.name?.trim() || hostId);

            for (const ch of res.contentHits ?? []) {
              const target = ch.agentKey ? byAgentKey.get(ch.agentKey) : undefined;
              allContent.push({
                id: `remote:${hostId}:${ch.sessionKey}:${ch.eventId ?? ch.snippet.slice(0, 24)}`,
                agentKey: ch.agentKey,
                deviceId: hostId,
                deviceLabel,
                isLocal,
                sessionKey: ch.sessionKey,
                harness: ch.harness || target?.harness || "agent",
                title: ch.title || (target ? agentTitle(target) : ch.sessionKey),
                spaceName: target ? agentSpace(target) : null,
                cwd: ch.cwd || target?.cwd,
                eventId: ch.eventId,
                eventKind: ch.eventKind,
                snippet: ch.snippet,
                ts: ch.ts,
                score: ch.score,
                source: ch.source === "live_rg" ? "live" : "uniflo",
                run: () => {
                  if (ch.agentKey && byAgentKey.has(ch.agentKey)) {
                    const jump = buildAgentSearchTarget({ ...ch, deviceId: hostId,
                      snippetPositions: highlightPositionsForQuery(ch.snippet, query, { proseMode: true, allowedFilters: ["chat"] }),
                    });
                    if (!jump || !target || !canUseChatUi(target) || !isAgentSearchOwner(jump, target)) {
                      toast("无法定位原消息，可能已切换会话或缺少消息标识");
                      return;
                    }
                    setPendingChatJump(ch.agentKey, jump);
                    openAgentTab(ch.agentKey, "chat", { trigger: "shortcut" });
                    dispatchPaneFind({ action: "open", targetAgentKey: ch.agentKey, seedQuery: jump.query, targetEventId: jump.eventId });
                  } else {
                    toast(`历史会话「${ch.title || ch.sessionKey}」当前未在运行中`);
                  }
                },
              });
            }

            for (const fh of res.fileHits ?? []) {
              const absPath = fh.root ? `${fh.root.replace(/[\\/]+$/, "")}/${fh.relPath}` : fh.relPath;
              allFiles.push({
                id: `file:${hostId}:${fh.agentKey}:${fh.relPath}`,
                deviceId: hostId,
                deviceLabel,
                isLocal,
                agentKey: fh.agentKey,
                path: absPath,
                relPath: fh.relPath,
                cwd: fh.root,
                score: fh.score,
                run: () => {
                  openFileTab(fh.agentKey, fh.relPath, fh.name, { absPath });
                },
              });
            }
          } catch {
            partial = true;
          }
        }),
      );

      allContent.sort((a, b) => b.score - a.score || (b.ts ?? 0) - (a.ts ?? 0));
      allFiles.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));

      return {
        contentHits: allContent.slice(0, PALETTE_DEEP_SEARCH_MAX_RESULTS),
        fileHits: allFiles.slice(0, PALETTE_DEEP_SEARCH_MAX_RESULTS),
        elapsedMs: Math.max(1, Math.round(performance.now() - startedAt)),
        engine: [...engines].join("+") || "fzf",
        partial,
      };
    },
    [toast],
  );

  const workbenchMode = shellStore.use((s) => s.workbenchMode);
  useLayoutEffect(() => registerStandaloneTasksHost(), []);
  useEffect(
    () => subscribeDesktopCollabSpaceEnterEvents({
      setWorkMode: () => shellStore.set({ workbenchMode: "work" }),
      setSelectedSpace,
      openAgentTab,
      canUseChatUi,
      toast,
    }),
    [toast],
  );

  return (
    <div
      className={`v3${collapsed ? " collapsed" : ""}${workbenchMode === "assistant" ? " is-assistant-mode" : ""}${workbenchMode === "tasks" ? " is-tasks-mode" : ""}`}
      style={{ "--v3-sidebar-effective": collapsed ? "48px" : `${sidebarWidth}px` } as CSSProperties}
    >
      {/* Persistent left sidebar across Work, Xiaoyang Assistant & Standalone Tasks */}
      <ShellSidebar
        collapsed={collapsed}
        canToggle={canToggleSidebar}
        onToggle={onToggleSidebar}
        onConnectRelay={onConnectRelay}
        onPairPhone={onPairPhone}
        onNewAgent={newAgent}
        onNewSpace={newSpace}
        onNewTerminal={handleSidebarNewTerminal}
      />
      <div className="v3-work">
        {workbenchMode === "assistant" ? (
          <div key="stage-assistant" className="v3-stage-surface is-assistant-enter">
            <PureAssistantStage />
          </div>
        ) : workbenchMode === "tasks" ? (
          <div key="stage-tasks" className="v3-stage-surface is-tasks-enter">
            <StandaloneTasksStage />
          </div>
        ) : null}
        <div
          key="stage-work"
          className="v3-stage-surface is-work-enter"
          hidden={workbenchMode !== "work"}
          style={workbenchMode !== "work" ? { display: "none" } : undefined}
        >
          <ShellTabs onNewTerminal={handleShellNewTerminal} onNewAgent={handleShellNewAgent} onNewSpace={() => newSpace(null)} padForLights={collapsed} />
          <div className="v3-body">
            <ShellMain
              hidden={workbenchMode !== "work"}
              memoryPressureLevel={memoryPressureLevel}
              onNewTerminal={handleShellNewTerminal}
              onNewAgent={handleShellNewAgent}
              onSplitNewTerminal={handleShellSplitNewTerminal}
            />
            <ShellPanel />
            <PeekOverlay />
          </div>
          <ShellStatus onConnectRelay={onConnectRelay} />
        </div>
      </div>
      <DesktopShellLiveSync />
      {palette ? (
        <DesktopPaletteHost mode={palette} collapsed={collapsed} onClose={handleClosePalette} onToggleSidebar={onToggleSidebar} onPairPhone={onPairPhone} onConnectRelay={onConnectRelay} onReopenGuide={onReopenGuide} onAddComputer={handleOpenAddComputer} onOpenHelp={handleOpenHelp} onNewAgent={newAgent} onNewSpace={newSpace} onSpawnTerminal={handleShellNewTerminal} onSplitFocusedTerminal={splitFocusedTerminal} onJumpUrgent={jumpUrgentAgent} cachedContentSearch={cachedContentSearch} onDeepSearch={handleDeepPaletteSearch} />
      ) : null}
      {browserHubOpen ? <BrowserSpacesHub /> : null}
      <AiBrowserPluginNotice />
      {workbenchMode === "work" ? <QuotaAlertDock variant="desktop" placement="floating-corner" /> : workbenchMode === "assistant" ? <QuotaAlertDock variant="desktop" /> : null}
      <SessionRecoveryModal />
      <ModifierChordHud />
      <PocketDroplet />
      {helpOpen ? <Suspense fallback={null}><ShortcutHelpModal open={helpOpen} onOpenChange={setHelpOpen} /></Suspense> : null}
      <FirstOpenBoundary open={settingsOpen}><SettingsFrame onPairPhone={onPairPhone} onConnectRelay={onConnectRelay} onAddComputer={handleOpenAddComputer} onReopenGuide={handleReopenGuideFromSettings} /></FirstOpenBoundary>
      <WorkspaceImportModal />
      {create !== null ? <DesktopCreateAgentHost create={create} onClose={handleCloseCreate} /> : null}
      {addComputer ? <Suspense fallback={null}><AddDeviceModal open={addComputer} onOpenChange={setAddComputer} /></Suspense> : null}
    </div>
  );
});
