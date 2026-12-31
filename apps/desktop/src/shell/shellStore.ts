import {
  applyResizeWeights, availableTabId, canonicalCausalLeafKey, cleanPersistedSpaceMaps, closeSpaceLeaves, dedupeFileTabs,
  detachDirtySpaceLeaves, fileAbsPath, fileAliases, findSameFileLeafInOtherTabs, isResolvedAlias, isValidPersistedTab,
  normalizeFilePane, pruneFileFromTab, pruneShellTabsByCausalOps, pruneShellTabsToCap, pruneTombstonedShellTabs,
  remapShellIds, resolveFileInShell, retainLocalPanes, sameFile, sameOpenFile, uniqueShellTabs,
} from "./fileTabDedupe";
import { dirtyFilePanesStore } from "./dirtyFilePanes";
import { getTasksReturnMode, hasStandaloneTasksHost, prepareOpenTasksPageTransition, stripLegacyTasksTabs, type OpenTasksPageOptions } from "./standaloneTasksNav";
import { finishClosedBrowserLeaves } from "./browserSpaceLifecycle";
import { findClosingSpaceForSpaceKey, isAgentHiddenBySpaceClose, isTabHiddenBySpaceClose, resolveDesktopAgentSpace } from "./spaceCloseState";
import {
  bumpShellCausalSeq, isSpaceDeleted, isSpaceKeyDeleted, listShellCausalOpsAfter, readShellCausalSeq,
  reconcileSpaceTombstonesWithLiveSpaces, recordShellCausalOp,
} from "../lib/deletionTombstones";
import { omitPreviewLocation } from "../lib/htmlPreview";
import { surfaceModeToPaneMode, type Agent, type HerdrDoc, type SpaceInfo, type SubSession, type SyncedFocusPositionV1, type SyncedUiStateV1 } from "@herdr-pocket/protocol";
import { autoChatSwitchController } from "../lib/autoChatSwitchController";
import { browserSpacesStore, ensureUserBrowserSpaceForWebTab } from "../lib/browserSpaces";
import { localHostIdStore } from "../lib/fonts";
import { logAction } from "../lib/log";
import * as storeMod from "../lib/store";
import { makeFallbackStore } from "./dirtyFilePanes";
import * as uiStateSyncMod from "../lib/uiStateSync";
const { getAgentByKeyIndex, liveStore } = storeMod;
const createStore = typeof storeMod.createStore === "function" ? storeMod.createStore : makeFallbackStore;
const { isOutboundUiStateSyncSuppressed, recordLocalAgentViewMode, recordLocalFocusPosition, resolveSyncedAgentPaneMode, syncedUiStateStore, withoutOutboundUiStateSync } = uiStateSyncMod;
const clearLocalEphemeralAgentViewMode = uiStateSyncMod.clearLocalEphemeralAgentViewMode ?? (() => {});
const getLocalEphemeralAgentViewMode = uiStateSyncMod.getLocalEphemeralAgentViewMode ?? (() => undefined);
import { flushWorkspaceStateNow, registerWorkspaceSection, scheduleWorkspacePersist } from "../lib/workspacePersist";
import type { SettingsSection } from "../views/SettingsView";
import { canUseChatUi } from "./agentInfo";
import { herdrRootToSplitNode, splitNodeToHerdrRoot, syncedHerdrTabId } from "./herdrDoc";
import {
  computeSplitLayout,
  directionToAxis,
  equalizeSplitWeights,
  findLeaf,
  findPaneInDirection,
  getSplitTreeDepth,
  insertSplitLeaf,
  listLeaves,
  makeSplitId,
  MAX_SPLIT_DEPTH,
  MAX_SPLIT_LEAVES_PER_TAB,
  moveSplitLeaf,
  normalizeSplitNode,
  parsePersistedSplitState,
  rebalanceSplitNode,
  removeSplitLeaf,
  resizeSplitPair,
  SPLIT_GAP_PX,
  swapSplitLeaves,
  updateLeafContent,
  type CssRect,
  type PaneContent,
  type SplitAxis,
  type SplitBranchNode,
  type SplitDirection,
  type SplitGridSpec,
  type SplitLayoutResult,
  type SplitLeafLayout,
  type SplitLeafNode,
  type SplitNode,
  type SplitSashLayout,
  type TabSplitState,
  type UnitRect,
} from "./splitTree";

export {
  computeSplitLayout,
  directionToAxis,
  equalizeSplitWeights,
  findLeaf,
  findPaneInDirection,
  getSplitTreeDepth,
  insertSplitLeaf,
  listLeaves,
  makeSplitId,
  MAX_SPLIT_DEPTH,
  MAX_SPLIT_LEAVES_PER_TAB,
  moveSplitLeaf,
  normalizeSplitNode,
  parsePersistedSplitState,
  rebalanceSplitNode,
  removeSplitLeaf,
  resizeSplitPair,
  SPLIT_GAP_PX,
  swapSplitLeaves,
  updateLeafContent,
  type CssRect,
  type PaneContent,
  type SplitAxis,
  type SplitBranchNode,
  type SplitDirection,
  type SplitGridSpec,
  type SplitLayoutResult,
  type SplitLeafLayout,
  type SplitLeafNode,
  type SplitNode,
  type SplitSashLayout,
  type TabSplitState,
  type UnitRect,
};

/**
 * State of the desktop shell v3 (docs/design/desktop-v2.md, "窗口骨架"): open tabs, the
 * side panel, and the overlays drawn over the window (settings frame, palette, peek).
 * The narrow (phone/HarmonyOS) layout does not use it.
 */

/** Settings frame sections, Herdr's order first, then ours. */
export type FrameSection =
  | "look"
  | "keyboard"
  | "machines"
  | "quotas"
  | "alerts"
  | "updates"
  | "privacy"
  | "voice"
  | "assistant"
  | "plugins"
  | "browser"
  | "performance"
  | "logs"
  | "experimental"
  | "about";

/** The narrow layout's settings sections, mapped onto the frame's. */
export const FRAME_SECTION_OF: Record<SettingsSection, FrameSection> = {
  general: "look",
  connection: "machines",
  quotas: "quotas",
  voice: "voice",
  notifications: "alerts",
  assistant: "assistant",
  plugins: "plugins",
  browser: "browser",
  updates: "updates",
  performance: "performance",
  logs: "logs",
  experimental: "experimental",
  about: "about",
};

export type AgentPaneMode = "chat" | "term";

interface TabSplitFields {
  mountKey?: string;
  primaryPaneId?: string;
  split?: TabSplitState;
  docHostId?: string;
  docSpaceId?: string;
  docSpaceName?: string;
  docTabId?: string;
  docTabName?: string;
}

export type AgentTab = TabSplitFields & { id: string; kind: "agent"; agentKey: string; mode?: AgentPaneMode };
export type FileTab = TabSplitFields & {
  id: string;
  kind: "file";
  resolvedFrom?: string[];
  agentKey: string;
  path: string;
  title: string;
  absPath?: string;
  line?: number;
  endLine?: number;
  spaceKey?: string | null;
};
export type WebTab = TabSplitFields & {
  id: string;
  kind: "web";
  webId?: string;
  url: string;
  title: string;
  browserSpaceId?: string;
  spaceKey?: string | null;
  globalPinned?: boolean;
};
export type PortalTab = TabSplitFields & {
  id: string;
  kind: "portal";
  hostId: string;
  agentKey: string;
  title: string;
  activePortalId?: string;
  spaceKey?: string | null;
};
export type AiBrowserTab = TabSplitFields & {
  id: string;
  kind: "ai-browser";
  hostId: string;
  spaceId: string;
  title: string;
  portalId?: string;
  spaceKey?: string | null;
  globalPinned?: boolean;
};
export type DiffTab = TabSplitFields & {
  id: string;
  kind: "diff";
  deviceId: string;
  agentKey?: string;
  cwd: string;
  path: string;
  staged: boolean;
  commit?: string;
  title: string;
  spaceKey?: string | null;
};
export type TasksTab = TabSplitFields & {
  id: string;
  kind: "tasks";
  title: string;
  spaceKey?: string | null;
  globalPinned?: boolean;
};
export type ShellTab = AgentTab | FileTab | WebTab | DiffTab | PortalTab | AiBrowserTab | TasksTab;

/** Top-level workspace layout mode: Work, Pure Assistant, or Standalone Tasks page. */
export type WorkbenchMode = "work" | "assistant" | "tasks";

/** Side panel sections (Herdr: files / changes; ours adds git, 小羊, and subagent aside). */
export type PanelId = "files" | "git" | "assistant" | "subagent";

export interface SubagentAside {
  agentKey: string;
  sub: SubSession;
  trail: SubSession[];
}

export interface AgentSpaceRef {
  cwd?: string;
  deviceId: string;
  where?: string;
  spaceId?: string;
  spaceName?: string;
}

export const ALL_SPACES_KEY = "__all__";
/** Hard upper bound on open desktop tabs so burst opens (e.g. rapid Cmd+T) stay bounded in React & localStorage. */
export const MAX_OPEN_TABS = 200;
const MAX_SPACE_NAV_HISTORY = 64;
const MAX_PANEL_BY_SPACE_ENTRIES = 128;
const MAX_FOCUS_HISTORY_PER_TAB = MAX_SPLIT_LEAVES_PER_TAB * 2;

const focusHistoryByTab = new Map<string, string[]>();

function recordPaneFocus(tabId: string, paneId: string): void {
  const prev = focusHistoryByTab.get(tabId) ?? [];
  const next = [...prev.filter((x) => x !== paneId), paneId];
  focusHistoryByTab.set(tabId, next.length > MAX_FOCUS_HISTORY_PER_TAB ? next.slice(-MAX_FOCUS_HISTORY_PER_TAB) : next);
}

function pruneStaleFocusHistory(tabs: readonly ShellTab[]): void {
  if (focusHistoryByTab.size === 0) return;
  const liveIds = new Set<string>();
  for (const t of tabs) liveIds.add(t.id);
  for (const key of focusHistoryByTab.keys()) {
    if (!liveIds.has(key)) focusHistoryByTab.delete(key);
  }
}

function prunePanelBySpace(
  panelBySpace: Record<string, PanelId | null> | undefined,
  keepKeys?: ReadonlySet<string>,
): Record<string, PanelId | null> {
  if (!panelBySpace) return {};
  const entries = Object.entries(panelBySpace);
  if (entries.length <= MAX_PANEL_BY_SPACE_ENTRIES) return panelBySpace;
  const kept: Record<string, PanelId | null> = {};
  const overflowStart = entries.length - MAX_PANEL_BY_SPACE_ENTRIES;
  for (let i = 0; i < entries.length; i += 1) {
    const [k, v] = entries[i]!;
    if (k === ALL_SPACES_KEY || keepKeys?.has(k) || i >= overflowStart) {
      kept[k] = v;
    }
  }
  return kept;
}

function pushSpaceNavHistory(
  prevMap: Record<string, string[]> | undefined,
  scopeKey: string,
  fromTabId: string | null | undefined,
  toTabId: string,
): Record<string, string[]> {
  const base = (prevMap?.[scopeKey] ?? []).filter((id) => id !== toTabId);
  if (fromTabId && fromTabId !== toTabId) {
    const withoutFrom = base.filter((id) => id !== fromTabId);
    return {
      ...(prevMap ?? {}),
      [scopeKey]: [...withoutFrom, fromTabId, toTabId].slice(-MAX_SPACE_NAV_HISTORY),
    };
  }
  return {
    ...(prevMap ?? {}),
    [scopeKey]: [...base, toTabId].slice(-MAX_SPACE_NAV_HISTORY),
  };
}

function removeTabIdsFromNavHistory(
  prevMap: Record<string, string[]> | undefined,
  removedIds: ReadonlySet<string>,
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(prevMap ?? {})) {
    const filtered: string[] = [];
    for (const id of list) {
      if (removedIds.has(id) || filtered[filtered.length - 1] === id) continue;
      filtered.push(id);
    }
    if (filtered.length > 0) next[k] = filtered;
  }
  return next;
}

function spaceNameFromWhere(where?: string): string {
  const raw = where ?? "";
  const slash = raw.indexOf(" / ");
  return (slash >= 0 ? raw.slice(0, slash) : raw).trim();
}

export function spaceKeyFromAgent(a: AgentSpaceRef): string {
  return `${a.deviceId}\u0000${spaceNameFromWhere(a.where)}`;
}

export function resolveAgentSpaceKey(
  a: AgentSpaceRef,
  spacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
): string | null {
  const sp = resolveDesktopAgentSpace(a, spacesMap?.[a.deviceId]) ?? spaceNameFromWhere(a.where);
  if (sp) return `${a.deviceId}\u0000${sp}`;
  const activeOrFirst = spacesMap?.[a.deviceId]?.find((s) => (s as SpaceInfo).active)?.name?.trim()
    || spacesMap?.[a.deviceId]?.[0]?.name?.trim();
  return activeOrFirst ? `${a.deviceId}\u0000${activeOrFirst}` : null;
}

function makeLiveAgentLookup(): (agentKey: string) => AgentSpaceRef | undefined {
  const byKey = getAgentByKeyIndex(liveStore.get().agents);
  return (k) => byKey.get(k);
}

export function tabToPaneContent(tab: ShellTab): PaneContent {
  if (tab.kind === "agent") {
    return { kind: "agent", agentKey: tab.agentKey, ...(tab.mode ? { mode: tab.mode } : {}) };
  }
  if (tab.kind === "file") {
    return {
      kind: "file",
      agentKey: tab.agentKey,
      path: tab.path,
      title: tab.title,
      ...fileAliases(tab),
      ...(tab.absPath ? { absPath: tab.absPath } : {}),
      ...(tab.line !== undefined ? { line: tab.line } : {}),
      ...(tab.endLine !== undefined ? { endLine: tab.endLine } : {}),
      ...(tab.spaceKey !== undefined ? { spaceKey: tab.spaceKey } : {}),
    };
  }
  if (tab.kind === "diff") {
    return {
      kind: "diff",
      deviceId: tab.deviceId,
      ...(tab.agentKey ? { agentKey: tab.agentKey } : {}),
      cwd: tab.cwd,
      path: tab.path,
      staged: tab.staged,
      ...(tab.commit ? { commit: tab.commit } : {}),
      title: tab.title,
      ...(tab.spaceKey !== undefined ? { spaceKey: tab.spaceKey } : {}),
    };
  }
  if (tab.kind === "portal") {
    return {
      kind: "portal",
      hostId: tab.hostId,
      agentKey: tab.agentKey,
      title: tab.title,
      ...(tab.activePortalId ? { activePortalId: tab.activePortalId } : {}),
      ...(tab.spaceKey !== undefined ? { spaceKey: tab.spaceKey } : {}),
    };
  }
  if (tab.kind === "ai-browser") {
    return {
      kind: "ai-browser",
      hostId: tab.hostId,
      spaceId: tab.spaceId,
      title: tab.title,
      ...(tab.portalId ? { portalId: tab.portalId } : {}),
      ...(tab.spaceKey !== undefined ? { spaceKey: tab.spaceKey } : {}),
      ...(tab.globalPinned ? { globalPinned: true } : {}),
    };
  }
  if (tab.kind === "tasks") {
    return {
      kind: "tasks",
      title: tab.title,
      ...(tab.spaceKey !== undefined ? { spaceKey: tab.spaceKey } : {}),
      ...(tab.globalPinned ? { globalPinned: true } : {}),
    };
  }
  return {
    kind: "web",
    webId: tab.webId ?? tab.id,
    url: tab.url,
    title: tab.title,
    ...(tab.browserSpaceId ? { browserSpaceId: tab.browserSpaceId } : {}),
    ...(tab.spaceKey !== undefined ? { spaceKey: tab.spaceKey } : {}),
    ...(tab.globalPinned ? { globalPinned: true } : {}),
  };
}

export function tabRootNode(tab: ShellTab): SplitNode {
  if (tab.split) return tab.split.root;
  return {
    type: "leaf",
    id: tab.primaryPaneId ?? `p0:${tab.id}`,
    weight: 1,
    content: tabToPaneContent(tab),
  };
}

export function tabLeaves(tab: ShellTab): SplitLeafNode[] {
  return listLeaves(tabRootNode(tab));
}

export function tabPaneCount(tab: ShellTab): number {
  return tabLeaves(tab).length;
}

/**
 * Excludes `.html` / `.htm` file preview tabs from hidden-DOM retention (`keptNonAgentIds`) once inactive,
 * so switching away immediately releases any in-process `WebContent` layer trees, decoded images, and scripts.
 */
export function isBackgroundRetainableNonAgentTab(tab: ShellTab): boolean {
  const leaves = tabLeaves(tab);
  for (let i = 0; i < leaves.length; i += 1) {
    const c = leaves[i]!.content;
    if (c.kind === "file" && /\.html?$/i.test(c.path)) {
      return false;
    }
  }
  return true;
}

export function focusedLeafOfTab(tab: ShellTab): SplitLeafNode {
  const root = tabRootNode(tab);
  const leaves = listLeaves(root);
  if (tab.split?.focusedPaneId) {
    const hit = leaves.find((l) => l.id === tab.split!.focusedPaneId);
    if (hit) return hit;
  }
  return leaves[0]!;
}

export function paneContentSpaceKey(
  content: PaneContent,
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined,
  hostSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
): string | null {
  if (content.kind === "agent") {
    const a = lookupAgent(content.agentKey);
    return a ? resolveAgentSpaceKey(a, hostSpacesMap) : null;
  }
  if (content.kind === "file") {
    if (content.spaceKey) return content.spaceKey;
    const a = lookupAgent(content.agentKey);
    return a ? resolveAgentSpaceKey(a, hostSpacesMap) : null;
  }
  if (content.kind === "diff" || content.kind === "portal") {
    if (content.spaceKey) return content.spaceKey;
    const a = content.agentKey ? lookupAgent(content.agentKey) : undefined;
    return a ? resolveAgentSpaceKey(a, hostSpacesMap) : null;
  }
  return content.spaceKey ?? null;
}

export function tabSpaceKey(
  tab: ShellTab,
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined,
  hostSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
): string | null {
  if (tab.docHostId && tab.docSpaceName !== undefined) {
    const metaName =
      tab.docSpaceId && hostSpacesMap?.[tab.docHostId]
        ? hostSpacesMap[tab.docHostId]!.find((sp) => sp.id === tab.docSpaceId)?.name?.trim()
        : "";
    return `${tab.docHostId}\u0000${metaName || tab.docSpaceName}`;
  }
  const focused = focusedLeafOfTab(tab);
  const direct = paneContentSpaceKey(focused.content, lookupAgent, hostSpacesMap);
  if (direct !== null) return direct;
  for (const leaf of tabLeaves(tab)) {
    const k = paneContentSpaceKey(leaf.content, lookupAgent, hostSpacesMap);
    if (k !== null) return k;
  }
  return null;
}

export function visibleTabsForSpace(
  tabs: ShellTab[],
  selectedSpace: string | null,
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined,
  hostSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
): ShellTab[] {
  const dirtyMap = dirtyFilePanesStore.get();
  const liveTabs = tabs.filter((t) => !isTabHiddenBySpaceClose(t, tabLeaves(t), lookupAgent, hostSpacesMap, dirtyMap));
  if (!selectedSpace) return liveTabs;
  const sep = selectedSpace.indexOf("\u0000");
  const selHost = sep >= 0 ? selectedSpace.slice(0, sep) : "";
  const selName = sep >= 0 ? selectedSpace.slice(sep + 1) : selectedSpace;
  const matchedSpaceId = selHost ? hostSpacesMap?.[selHost]?.find((sp) => sp.name === selName)?.id : undefined;
  return liveTabs.filter((t) => {
    if (t.docHostId) {
      if (t.docHostId !== selHost) return false;
      if (matchedSpaceId && t.docSpaceId && t.docSpaceId === matchedSpaceId) return true;
      return t.docSpaceName === selName;
    }
    const leaves = tabLeaves(t);
    // Only tabs made solely of globally pinned browser panes appear across every workspace;
    // once split with a workspace-scoped agent/file pane, the tab stays scoped to that workspace.
    if (
      leaves.length > 0 &&
      leaves.every(
        (l) =>
          (l.content.kind === "ai-browser" || l.content.kind === "web" || l.content.kind === "tasks") &&
          Boolean(l.content.globalPinned),
      )
    ) {
      return true;
    }
    return leaves.some((l) => {
      if (l.content.kind === "ai-browser" && !l.content.spaceKey && !l.content.globalPinned) {
        return !selHost || l.content.hostId === selHost;
      }
      return paneContentSpaceKey(l.content, lookupAgent) === selectedSpace;
    });
  });
}

/**
 * Picks a workspace-scoped agent to split beside a browser pane without ever stealing an
 * agent that belongs to a different workspace on the same host.
 */
export function pickSplitPartnerAgentKey(
  tabs: ShellTab[],
  selectedSpace: string | null,
  agents: readonly (AgentSpaceRef & { key: string })[],
  hostSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
  excludeTabId?: string,
): string | null {
  const byKey = new Map(agents.map((a) => [a.key, a] as const));
  const lookup = (k: string) => byKey.get(k);
  const vis = visibleTabsForSpace(tabs, selectedSpace, lookup, hostSpacesMap);
  for (const t of vis) {
    if (t.id === excludeTabId) continue;
    for (const leaf of tabLeaves(t)) {
      if (leaf.content.kind !== "agent") continue;
      const ag = byKey.get(leaf.content.agentKey);
      if (!selectedSpace || (ag && spaceKeyFromAgent(ag) === selectedSpace)) {
        return leaf.content.agentKey;
      }
    }
  }
  if (!selectedSpace) return null;
  const sameSpaceAgent = agents.find((a) => spaceKeyFromAgent(a) === selectedSpace);
  return sameSpaceAgent?.key ?? null;
}

export function activeTabIdForSpace(
  state: Pick<ShellState, "tabs" | "active" | "selectedSpace" | "activeBySpace">,
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined,
  hostSpacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
): string | null {
  const visible = visibleTabsForSpace(state.tabs, state.selectedSpace, lookupAgent, hostSpacesMap);
  if (!visible.length) return null;
  if (state.active && visible.some((t) => t.id === state.active)) return state.active;
  const scopeKey = state.selectedSpace ?? ALL_SPACES_KEY;
  const remembered = state.activeBySpace[scopeKey];
  if (remembered && visible.some((t) => t.id === remembered)) return remembered;
  return visible[0]!.id;
}

export interface ShellState {
  tabs: ShellTab[];
  active: string | null;
  /** Sidebar Space filter (`${deviceId}\u0000${spaceName}`), or null when showing all spaces. */
  selectedSpace: string | null;
  /** Remembered active tab per space (`ALL_SPACES_KEY` for unfiltered view). */
  activeBySpace: Record<string, string | null>;
  /** Per-space tab navigation history stack so closing a jumped-to file/image returns strictly one level back. */
  navHistoryBySpace?: Record<string, string[]>;
  /** Transient map from opened preview tab ID -> agent key shown in PeekOverlay before opening. */
  peekReturnByTab?: Record<string, string>;
  /** The side panel's section, or null when the panel is hidden. */
  panel: PanelId | null;
  /** Remembered side panel section per space (`ALL_SPACES_KEY` for unfiltered view). */
  panelBySpace?: Record<string, PanelId | null>;
  panelWidth: number;
  /** Subagent currently opened in the right-hand side panel. */
  subagentAside: SubagentAside | null;
  /** The settings frame's section, or null when it is closed. */
  settings: FrameSection | null;
  /** Optional sub-tab hint when opening a settings section (e.g. "themes" in plugins). */
  settingsSubTab: string | null;
  /** The palette: all commands, or "jump" (agents and tabs only, from the brand row's search). */
  palette: false | "command" | "jump";
  /** Agent shown in the peek overlay (a sub-agent or a row opened without a tab). */
  peek: string | null;
  /** Browser spaces overlay open state (transient, not persisted). */
  browserHubOpen: boolean;
  /** Live interactive browser/portal docked inside Pure Assistant Stage (transient, not persisted). */
  assistantInlineBrowser: AssistantInlineBrowserTarget | null;
  /** Session Recovery / `/resume` modal open state (transient, not persisted). */
  recoveryOpen: boolean;
  /** Optional pre-scope seed passed by `/resume [query]` in ChatUI (transient, not persisted). */
  recoverySeed: RecoveryModalSeed | null;
  /** Top-left Mode Switcher: `"work"` (default workbench) vs `"assistant"` (pure Xiaoyang stage). */
  workbenchMode: WorkbenchMode;
  /** Non-null when user jumped from Pure Assistant Mode straight into an Agent in Work Mode. */
  returnToAssistantFromAgent: string | null;
}

export type AssistantInlineBrowserTarget =
  | {
      kind: "ai-browser";
      hostId: string;
      spaceId: string;
      portalId?: string;
      title: string;
      fromPip?: boolean;
    }
  | {
      kind: "native-browser";
      browserSpaceId: string;
      webId: string;
      url: string;
      title: string;
      fromPip?: boolean;
    }
  | {
      kind: "portal";
      hostId: string;
      portalId: string;
      agentKey: string;
      title: string;
      fromPip?: boolean;
    };

export interface RecoveryModalSeed {
  hostId?: string;
  hostName?: string;
  cwd?: string;
  harness?: string;
  initialQuery?: string;
  agentKey?: string;
  /** Terminal address (`agent.localId`) of the active instance for in-place `/resume`. */
  localId?: string;
  /** Space name of the active instance so resumed sessions land in the exact same space. */
  space?: string;
  agentTitle?: string;
  agentStatus?: string;
  currentSessionKey?: string;
  source?: "slash_resume" | "topbar";
}

const KEY = "herdr-pocket-shell";
export const PANEL_DEFAULT = 368;
export const PANEL_MIN = 280;
export const PANEL_MAX = 900;

type PersistedShellState = Pick<
  ShellState,
  "tabs" | "active" | "selectedSpace" | "activeBySpace" | "navHistoryBySpace" | "panel" | "panelBySpace" | "panelWidth"
>;

function docFieldsOfTab(t: Partial<TabSplitFields>): Partial<TabSplitFields> {
  return {
    ...(typeof t.mountKey === "string" && t.mountKey ? { mountKey: t.mountKey } : {}),
    ...(typeof t.docHostId === "string" && t.docHostId ? { docHostId: t.docHostId } : {}),
    ...(typeof t.docSpaceId === "string" && t.docSpaceId ? { docSpaceId: t.docSpaceId } : {}),
    ...(typeof t.docSpaceName === "string" ? { docSpaceName: t.docSpaceName } : {}),
    ...(typeof t.docTabId === "string" && t.docTabId ? { docTabId: t.docTabId } : {}),
    ...(typeof t.docTabName === "string" ? { docTabName: t.docTabName } : {}),
  };
}

function normalizePersistedTab(t: ShellTab): ShellTab {
  const primaryPaneId = typeof t.primaryPaneId === "string" && t.primaryPaneId ? t.primaryPaneId : undefined;
  const split = t.split !== undefined ? parsePersistedSplitState(t.split) : undefined;
  const docFields = docFieldsOfTab(t);
  if (t.kind === "agent") {
    return {
      id: t.id,
      kind: "agent",
      agentKey: t.agentKey,
      ...(t.mode === "chat" || t.mode === "term" ? { mode: t.mode } : {}),
      ...(primaryPaneId ? { primaryPaneId } : {}),
      ...(split ? { split } : {}),
      ...docFields,
    };
  }
  if (t.kind === "web") {
    return {
      ...t,
      ...(typeof t.webId === "string" && t.webId && t.webId !== t.id ? { webId: t.webId } : {}),
      ...(primaryPaneId ? { primaryPaneId } : {}),
      ...(split ? { split } : {}),
      ...docFields,
    };
  }
  return {
    ...t,
    ...(primaryPaneId ? { primaryPaneId } : {}),
    ...(split ? { split } : {}),
    ...docFields,
  };
}

function pruneTabsToCap(
  tabs: ShellTab[],
  activeId: string | null | undefined,
  maxTabs = MAX_OPEN_TABS,
): { tabs: ShellTab[]; removedIds: ReadonlySet<string> } {
  return pruneShellTabsToCap(tabs, activeId, maxTabs, { root: tabRootNode, apply: applyRootToTab });
}

function normalizePersistedShellState(rawInput: unknown): PersistedShellState | null {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const raw = rawInput as Partial<ShellState>;
  if (!Array.isArray(raw.tabs)) return null;
  const treeOps = { root: tabRootNode, apply: applyRootToTab };
  const parsedTabs = uniqueShellTabs(raw.tabs.filter(isValidPersistedTab).map(normalizePersistedTab));
  const { tabs: liveTabs } = pruneTombstonedShellTabs(parsedTabs, treeOps);
  let localHostId: string | null = null; try { localHostId = localHostIdStore.get(); } catch { /* circular module init */ }
  const { tabs: dedupedTabs, remap: dedupeRemap } = dedupeFileTabs(liveTabs, treeOps, { localHostId });
  const { tabs: cleanedTabs } = stripLegacyTasksTabs(dedupedTabs, treeOps);
  const rawActive = typeof raw.active === "string" ? (dedupeRemap.get(raw.active) ?? raw.active) : null;
  const { tabs } = pruneTabsToCap(cleanedTabs, rawActive, MAX_OPEN_TABS);
  const validTabIds = new Set(tabs.map((t) => t.id));
  const { activeBySpace, navHistoryBySpace } = cleanPersistedSpaceMaps(
    raw.activeBySpace, raw.navHistoryBySpace, validTabIds, dedupeRemap, MAX_SPACE_NAV_HISTORY,
  );
  const panel = raw.panel === "files" || raw.panel === "git" || raw.panel === "assistant" ? raw.panel : null;
  const rawPanelBySpace: Record<string, PanelId | null> = {};
  if (raw.panelBySpace && typeof raw.panelBySpace === "object" && !Array.isArray(raw.panelBySpace)) {
    for (const [k, v] of Object.entries(raw.panelBySpace)) {
      if (!isSpaceKeyDeleted(k) && (v === null || v === "files" || v === "git" || v === "assistant")) rawPanelBySpace[k] = v;
    }
  }
  const selectedSpace = typeof raw.selectedSpace === "string" && !isSpaceKeyDeleted(raw.selectedSpace) ? raw.selectedSpace : null;
  const panelBySpace = prunePanelBySpace(rawPanelBySpace, selectedSpace ? new Set([selectedSpace]) : undefined);
  return {
    tabs,
    active: rawActive && tabs.some((t) => t.id === rawActive) ? rawActive : (tabs[0]?.id ?? null),
    selectedSpace,
    activeBySpace,
    navHistoryBySpace,
    panel,
    panelBySpace,
    panelWidth: clampPanel(Number(raw.panelWidth) || PANEL_DEFAULT),
  };
}

let windowHydratedSeq = readShellCausalSeq();
const localLeafOpenedSeq = new Map<string, number>();

function noteLocalLeafOpened(content: PaneContent): void {
  const key = canonicalCausalLeafKey(content);
  if (key) localLeafOpenedSeq.set(key, bumpShellCausalSeq());
}

function getLeafKnownSeq(_tab: ShellTab, leaf: SplitLeafNode): number {
  const key = canonicalCausalLeafKey(leaf.content);
  return Math.max(windowHydratedSeq, key ? (localLeafOpenedSeq.get(key) ?? 0) : 0);
}

function pickPersistedShellState(s: ShellState): PersistedShellState {
  const causalOps = listShellCausalOpsAfter(windowHydratedSeq);
  let tabs = s.tabs;
  let active = s.active;
  let selectedSpace = s.selectedSpace;
  let activeBySpace = s.activeBySpace;
  let navHistoryBySpace = s.navHistoryBySpace ?? {};
  if (causalOps.length > 0) {
    const pruned = pruneShellTabsByCausalOps(tabs, { root: tabRootNode, apply: applyRootToTab }, causalOps, getLeafKnownSeq);
    if (pruned.tabs !== tabs) {
      tabs = pruned.tabs;
      const validIds = new Set(tabs.map((t) => t.id));
      if (active && !validIds.has(active)) active = tabs[0]?.id ?? null;
      const cleaned = cleanPersistedSpaceMaps(activeBySpace, navHistoryBySpace, validIds, new Map(), MAX_SPACE_NAV_HISTORY);
      activeBySpace = cleaned.activeBySpace;
      navHistoryBySpace = cleaned.navHistoryBySpace;
    }
    if (selectedSpace && isSpaceKeyDeleted(selectedSpace)) selectedSpace = null;
  }
  return { tabs, active, selectedSpace, activeBySpace, navHistoryBySpace, panel: s.panel === "subagent" ? null : s.panel, panelBySpace: s.panelBySpace ?? {}, panelWidth: s.panelWidth };
}

function load(): PersistedShellState {
  try {
    const parsed = normalizePersistedShellState(JSON.parse(localStorage.getItem(KEY) ?? "null"));
    if (parsed) return parsed;
  } catch {
    // Unreadable: start empty.
  }
  return {
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    panel: null,
    panelBySpace: {},
    panelWidth: PANEL_DEFAULT,
  };
}

export function clampPanel(px: number): number {
  return Math.round(Math.min(PANEL_MAX, Math.max(PANEL_MIN, px)));
}

const shellBacking = createStore<ShellState>({
  ...load(),
  peekReturnByTab: {},
  subagentAside: null,
  settings: null,
  settingsSubTab: null,
  palette: false,
  peek: null,
  browserHubOpen: false,
  assistantInlineBrowser: null,
  recoveryOpen: false,
  recoverySeed: null,
  workbenchMode: "work",
  returnToAssistantFromAgent: null,
});

// One write boundary for internal actions, external callers, persisted snapshots and sync.
const commit: typeof shellBacking.set = (patch) => {
  if (typeof patch !== "function" && !patch.tabs) return shellBacking.set(patch);
  shellBacking.set((prev) => {
    const next = typeof patch === "function" ? patch(prev) : { ...prev, ...patch };
    if (next.tabs === prev.tabs) return next;
    const tabs = uniqueShellTabs(next.tabs);
    const bounded = enforceOpenTabsCap(tabs === next.tabs ? next : { ...next, tabs });
    if (focusHistoryByTab.size > bounded.tabs.length) pruneStaleFocusHistory(bounded.tabs);
    return bounded;
  });
};
export const shellStore = { ...shellBacking, set: commit };
// Track a user mutation by its resulting snapshot, including an intentionally empty tab list.
// Replacing the entire store for a new session does not carry over the old session's edits.
let userMutatedTabsBeforeHydrate: ShellTab[] | undefined;
const set: typeof commit = (patch) => {
  const before = shellStore.get().tabs;
  commit(patch);
  const after = shellStore.get().tabs;
  if (before !== after) userMutatedTabsBeforeHydrate = after;
};

type CloseListener = (key: string) => void;
const closeListeners = new Set<CloseListener>();
export function onLastAgentPaneClosed(listener: CloseListener): () => void {
  closeListeners.add(listener);
  return () => closeListeners.delete(listener);
}
function noteClosedLeaves(leaves: SplitLeafNode[], causal = true): void {
  const shared = finishClosedBrowserLeaves(leaves, shellStore.get(), tabLeaves);
  for (const { content } of leaves) {
    if (causal && !(content.kind === "web" && shared?.has(content.webId))) {
      const key = canonicalCausalLeafKey(content);
      if (key && content.kind === "web") localLeafOpenedSeq.delete(key);
      if (key) recordShellCausalOp({ kind: "close_leaf", key });
    }
    if (content.kind !== "agent") continue;
    if (findTabWithLeaf(shellStore.get().tabs, (c) => c.kind === "agent" && c.agentKey === content.agentKey)) continue;
    for (const listener of closeListeners) listener(content.agentKey);
  }
}

const SHELL_PERSIST_DEBOUNCE_MS = 120;

function capturePersistedShellRefs(s: ShellState) {
  return {
    tabs: s.tabs,
    active: s.active,
    selectedSpace: s.selectedSpace,
    activeBySpace: s.activeBySpace,
    navHistoryBySpace: s.navHistoryBySpace,
    panel: s.panel === "subagent" ? null : s.panel,
    panelBySpace: s.panelBySpace,
    panelWidth: s.panelWidth,
  };
}

let lastPersistedJson = JSON.stringify(pickPersistedShellState(shellStore.get()), omitPreviewLocation);
let lastObservedPersistedRefs = capturePersistedShellRefs(shellStore.get());
let shellPersistTimer: ReturnType<typeof setTimeout> | null = null;
let hasPendingLocalShellPersist = false;

/** Flushes pending `shellStore` persistence to `localStorage` immediately (also invoked on page hide/unload). */
export function flushShellPersistenceNow(): void {
  const hadPending = hasPendingLocalShellPersist || shellPersistTimer !== null;
  hasPendingLocalShellPersist = false;
  if (shellPersistTimer !== null) {
    clearTimeout(shellPersistTimer);
    shellPersistTimer = null;
  }
  const persisted = pickPersistedShellState(shellStore.get());
  const encoded = JSON.stringify(persisted, omitPreviewLocation);
  if (!hadPending && encoded === lastPersistedJson) return;
  lastPersistedJson = encoded;
  try {
    localStorage.setItem(KEY, encoded);
  } catch {
    // Storage off: tabs last for this session.
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushShellPersistenceNow);
  window.addEventListener("beforeunload", flushShellPersistenceNow);
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushShellPersistenceNow();
  });
}

if (typeof shellStore.subscribe === "function") shellStore.subscribe(() => {
  const cur = shellStore.get();
  const nextRefs = capturePersistedShellRefs(cur);
  if (
    Object.is(nextRefs.tabs, lastObservedPersistedRefs.tabs) &&
    Object.is(nextRefs.active, lastObservedPersistedRefs.active) &&
    Object.is(nextRefs.selectedSpace, lastObservedPersistedRefs.selectedSpace) &&
    Object.is(nextRefs.activeBySpace, lastObservedPersistedRefs.activeBySpace) &&
    Object.is(nextRefs.navHistoryBySpace, lastObservedPersistedRefs.navHistoryBySpace) &&
    Object.is(nextRefs.panel, lastObservedPersistedRefs.panel) &&
    Object.is(nextRefs.panelBySpace, lastObservedPersistedRefs.panelBySpace) &&
    Object.is(nextRefs.panelWidth, lastObservedPersistedRefs.panelWidth)
  ) {
    return;
  }
  lastObservedPersistedRefs = nextRefs;
  hasPendingLocalShellPersist = true;
  if (shellPersistTimer !== null) clearTimeout(shellPersistTimer);
  shellPersistTimer = setTimeout(() => {
    shellPersistTimer = null;
    flushShellPersistenceNow();
  }, SHELL_PERSIST_DEBOUNCE_MS);
  scheduleWorkspacePersist();
});

registerWorkspaceSection("shellState", {
  serialize: () => pickPersistedShellState(shellStore.get()),
  hydrate: (raw) => {
    const parsed = normalizePersistedShellState(raw);
    if (!parsed) return;
    if (userMutatedTabsBeforeHydrate === shellStore.get().tabs) return;
    if (shellPersistTimer !== null) {
      clearTimeout(shellPersistTimer);
      shellPersistTimer = null;
    }
    hasPendingLocalShellPersist = false;
    const encoded = JSON.stringify(parsed, omitPreviewLocation);
    lastPersistedJson = encoded;
    windowHydratedSeq = Math.max(windowHydratedSeq, readShellCausalSeq());
    shellStore.set((s) => ({ ...s, ...parsed }));
    lastObservedPersistedRefs = capturePersistedShellRefs(shellStore.get());
    try {
      localStorage.setItem(KEY, encoded);
    } catch {
      /* ignore */
    }
  },
});

function enforceOpenTabsCap(state: ShellState): ShellState {
  if (state.tabs.length <= MAX_OPEN_TABS) return state;
  const pruned = pruneTabsToCap(state.tabs, state.active, MAX_OPEN_TABS);
  if (pruned.removedIds.size === 0) return state;
  for (const id of pruned.removedIds) focusHistoryByTab.delete(id);
  const cleanedActiveBySpace: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(state.activeBySpace)) {
    if (v === null || !pruned.removedIds.has(v)) cleanedActiveBySpace[k] = v;
  }
  let cleanedPeekReturn = state.peekReturnByTab;
  if (state.peekReturnByTab) {
    let peekChanged = false;
    const nextPeek: Record<string, string> = {};
    for (const [k, v] of Object.entries(state.peekReturnByTab)) {
      if (pruned.removedIds.has(k) || pruned.removedIds.has(v)) {
        peekChanged = true;
      } else {
        nextPeek[k] = v;
      }
    }
    if (peekChanged) cleanedPeekReturn = nextPeek;
  }
  return {
    ...state,
    tabs: pruned.tabs,
    activeBySpace: cleanedActiveBySpace,
    navHistoryBySpace: removeTabIdsFromNavHistory(state.navHistoryBySpace, pruned.removedIds),
    ...(cleanedPeekReturn !== state.peekReturnByTab ? { peekReturnByTab: cleanedPeekReturn } : {}),
  };
}

function spacePanelTransition(
  s: ShellState,
  nextSpace: string | null,
): Pick<ShellState, "panel" | "panelBySpace" | "subagentAside"> {
  if (nextSpace === s.selectedSpace) {
    return { panel: s.panel, panelBySpace: s.panelBySpace ?? {}, subagentAside: s.subagentAside };
  }
  const prevScope = s.selectedSpace ?? ALL_SPACES_KEY;
  const nextScope = nextSpace ?? ALL_SPACES_KEY;
  const savedPanel: PanelId | null = s.panel === "subagent" ? null : s.panel;
  const panelBySpace = prunePanelBySpace(
    { ...(s.panelBySpace ?? {}), [prevScope]: savedPanel },
    new Set([prevScope, nextScope]),
  );
  return {
    panel: panelBySpace[nextScope] ?? null,
    panelBySpace,
    subagentAside: null,
  };
}

function isDetachedDirtyFileTab(
  t: ShellTab | undefined,
  dirtyMap: Readonly<Record<string, unknown>>,
): boolean {
  return Boolean(
    t &&
      !t.docHostId &&
      tabLeaves(t).some((l) => l.content.kind === "file" && l.content.spaceKey === null && Boolean(dirtyMap[l.id])),
  );
}

export function setSelectedSpace(
  selectedSpace: string | null,
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined = makeLiveAgentLookup(),
  hostSpacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]> = liveStore.get().spaces,
  opts?: { trigger?: "user" | "auto" | "shortcut" },
): void {
  const dirtyMap = dirtyFilePanesStore.get();
  set((s) => {
    const prevScope = s.selectedSpace ?? ALL_SPACES_KEY;
    const prevVisible = visibleTabsForSpace(s.tabs, s.selectedSpace, lookupAgent, hostSpacesMap);
    const prevActive = s.active && prevVisible.some((t) => t.id === s.active) ? s.active : prevVisible[0]?.id ?? null;
    const activeBySpace = { ...s.activeBySpace, [prevScope]: prevActive };
    const nextVisible = visibleTabsForSpace(s.tabs, selectedSpace, lookupAgent, hostSpacesMap);
    const nextScope = selectedSpace ?? ALL_SPACES_KEY;
    const remembered = activeBySpace[nextScope];
    const currentActiveTab = s.active ? s.tabs.find((t) => t.id === s.active) : undefined;
    const keepActiveDetachedDirty = opts?.trigger === "auto" && isDetachedDirtyFileTab(currentActiveTab, dirtyMap);
    const nextActive =
      (keepActiveDetachedDirty ? s.active : undefined) ??
      (remembered && nextVisible.some((t) => t.id === remembered) ? remembered : undefined) ??
      nextVisible[0]?.id ??
      (isDetachedDirtyFileTab(currentActiveTab, dirtyMap) ? s.active : s.tabs.find((t) => isDetachedDirtyFileTab(t, dirtyMap))?.id) ??
      null;
    const panelPatch = spacePanelTransition(s, selectedSpace);
    if (s.selectedSpace !== selectedSpace) {
      logAction("ui", "ui.space", {
        allSpaces: selectedSpace === null,
        visibleTabs: nextVisible.length,
        hasActive: Boolean(nextActive),
        trigger: opts?.trigger ?? "user",
      });
    }
    return {
      ...s,
      selectedSpace,
      activeBySpace,
      active: nextActive,
      ...(opts?.trigger !== "auto" ? { workbenchMode: "work" as WorkbenchMode } : {}),
      ...panelPatch,
    };
  });
  if (opts?.trigger !== "auto" && !isOutboundUiStateSyncSuppressed()) {
    const after = shellStore.get();
    const activeTab = after.active ? after.tabs.find((t) => t.id === after.active) : undefined;
    const focused = activeTab ? focusedLeafOfTab(activeTab) : null;
    recordLocalFocusPosition({
      workbenchMode: "work",
      selectedSpaceKey: selectedSpace,
      ...(focused?.content.kind === "agent" ? { selectedAgentKey: focused.content.agentKey } : {}),
    });
  }
}

function standaloneTabIdForContent(content: PaneContent, existingIds: ReadonlySet<string>): string {
  const base =
    content.kind === "agent"
      ? `a:${content.agentKey}`
      : content.kind === "file"
        ? `f:${content.agentKey}:${content.path}`
        : content.kind === "diff"
          ? `d:${content.deviceId}:${content.cwd}:${content.commit ? content.commit : content.staged ? "staged" : "work"}:${content.path}`
          : content.kind === "portal"
            ? `pt:${content.agentKey}`
            : content.kind === "ai-browser"
              ? `aib:${content.hostId}:${content.spaceId}`
              : content.kind === "tasks"
                ? "tasks:calendar-board"
                : content.webId || `w:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  if (!existingIds.has(base)) return base;
  return `${base}:${makeSplitId("p")}`;
}

export function contentToStandaloneTab(content: PaneContent, id: string, primaryPaneId?: string): ShellTab {
  const paneField = primaryPaneId ? { primaryPaneId } : {};
  if (content.kind === "agent") {
    return {
      id,
      kind: "agent",
      agentKey: content.agentKey,
      ...(content.mode ? { mode: content.mode } : {}),
      ...paneField,
    };
  }
  if (content.kind === "file") {
    return {
      id,
      kind: "file",
      agentKey: content.agentKey,
      path: content.path,
      title: content.title,
      ...fileAliases(content),
      ...(content.absPath ? { absPath: content.absPath } : {}),
      ...(content.line !== undefined ? { line: content.line } : {}),
      ...(content.endLine !== undefined ? { endLine: content.endLine } : {}),
      ...(content.spaceKey !== undefined ? { spaceKey: content.spaceKey } : {}),
      ...paneField,
    };
  }
  if (content.kind === "tasks") {
    return {
      id,
      kind: "tasks",
      title: content.title,
      ...(content.spaceKey !== undefined ? { spaceKey: content.spaceKey } : {}),
      ...(content.globalPinned ? { globalPinned: true } : {}),
      ...paneField,
    };
  }
  if (content.kind === "diff") {
    return {
      id,
      kind: "diff",
      deviceId: content.deviceId,
      ...(content.agentKey ? { agentKey: content.agentKey } : {}),
      cwd: content.cwd,
      path: content.path,
      staged: content.staged,
      ...(content.commit ? { commit: content.commit } : {}),
      title: content.title,
      ...(content.spaceKey !== undefined ? { spaceKey: content.spaceKey } : {}),
      ...paneField,
    };
  }
  if (content.kind === "portal") {
    return {
      id,
      kind: "portal",
      hostId: content.hostId,
      agentKey: content.agentKey,
      title: content.title,
      ...(content.activePortalId ? { activePortalId: content.activePortalId } : {}),
      ...(content.spaceKey !== undefined ? { spaceKey: content.spaceKey } : {}),
      ...paneField,
    };
  }
  if (content.kind === "ai-browser") {
    return {
      id,
      kind: "ai-browser",
      hostId: content.hostId,
      spaceId: content.spaceId,
      title: content.title,
      ...(content.portalId ? { portalId: content.portalId } : {}),
      ...(content.spaceKey !== undefined ? { spaceKey: content.spaceKey } : {}),
      ...(content.globalPinned ? { globalPinned: true } : {}),
      ...paneField,
    };
  }
  return {
    id,
    kind: "web",
    ...(content.webId && content.webId !== id ? { webId: content.webId } : {}),
    url: content.url,
    title: content.title,
    ...(content.browserSpaceId ? { browserSpaceId: content.browserSpaceId } : {}),
    ...(content.spaceKey !== undefined ? { spaceKey: content.spaceKey } : {}),
    ...(content.globalPinned ? { globalPinned: true } : {}),
    ...paneField,
  };
}

function applyRootToTab(
  tab: ShellTab,
  nextRootRaw: SplitNode,
  desiredFocusPaneId?: string,
  desiredZoomPaneId?: string | null,
): ShellTab {
  const normalized = normalizeSplitNode(nextRootRaw);
  const leaves = listLeaves(normalized);
  const docFields = docFieldsOfTab(tab);
  if (leaves.length <= 1) {
    const sole = leaves[0]!;
    const customPrimary = sole.id === `p0:${tab.id}` ? undefined : sole.id;
    const base = contentToStandaloneTab(sole.content, tab.id, customPrimary);
    return Object.keys(docFields).length ? { ...base, ...docFields } : base;
  }
  const focusedPaneId =
    desiredFocusPaneId && leaves.some((l) => l.id === desiredFocusPaneId)
      ? desiredFocusPaneId
      : tab.split?.focusedPaneId && leaves.some((l) => l.id === tab.split!.focusedPaneId)
        ? tab.split!.focusedPaneId
        : leaves[0]!.id;
  const zoomed =
    desiredZoomPaneId !== undefined
      ? desiredZoomPaneId && leaves.some((l) => l.id === desiredZoomPaneId)
        ? desiredZoomPaneId
        : null
      : tab.split?.zoomedPaneId && leaves.some((l) => l.id === tab.split!.zoomedPaneId)
        ? tab.split!.zoomedPaneId
        : null;
  const split: TabSplitState = {
    root: normalized,
    focusedPaneId,
    ...(zoomed ? { zoomedPaneId: zoomed } : {}),
  };
  return { ...tab, ...docFields, split };
}

function activationTransition(
  s: ShellState,
  targetId: string,
  targetSpace: string | null,
  lookup: (k: string) => AgentSpaceRef | undefined,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
  opts?: { capturePeek?: boolean; baseActiveBySpace?: Record<string, string | null> },
): Pick<ShellState, "active" | "activeBySpace" | "navHistoryBySpace" | "peek" | "peekReturnByTab"> {
  const scopeKey = targetSpace ?? ALL_SPACES_KEY;
  const activeMap = opts?.baseActiveBySpace ?? s.activeBySpace;
  const prevDisplayed = activeTabIdForSpace(
    { tabs: s.tabs, active: s.active, selectedSpace: targetSpace, activeBySpace: activeMap },
    lookup,
    spacesMap,
  );
  const navHistoryBySpace = pushSpaceNavHistory(s.navHistoryBySpace, scopeKey, prevDisplayed, targetId);
  let peekReturnByTab = s.peekReturnByTab ?? {};
  if (opts?.capturePeek && s.peek) {
    peekReturnByTab = { ...peekReturnByTab, [targetId]: s.peek };
  } else if (peekReturnByTab[targetId]) {
    const next = { ...peekReturnByTab };
    delete next[targetId];
    peekReturnByTab = next;
  }
  return {
    active: targetId,
    activeBySpace: { ...activeMap, [scopeKey]: targetId },
    navHistoryBySpace,
    peek: null,
    peekReturnByTab,
  };
}

function isTabFocusNoop(tab: ShellTab, leafId: string): boolean {
  if (!tab.split) {
    return leafId === (tab.primaryPaneId ?? `p0:${tab.id}`);
  }
  const curZoom = tab.split.zoomedPaneId ?? null;
  const nextZoom = curZoom === leafId ? leafId : null;
  return tab.split.focusedPaneId === leafId && curZoom === nextZoom;
}

function focusTabAndLeaf(
  s: ShellState,
  tab: ShellTab,
  leafId: string,
  targetSpace: string | null,
  lookup: (k: string) => AgentSpaceRef | undefined,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
  updateLeaf?: (c: PaneContent) => PaneContent,
  opts?: { capturePeek?: boolean; baseActiveBySpace?: Record<string, string | null> },
): ShellState {
  recordPaneFocus(tab.id, leafId);
  const nextTabs =
    !updateLeaf && isTabFocusNoop(tab, leafId)
      ? s.tabs
      : s.tabs.map((t) => {
          if (t.id !== tab.id) return t;
          const root = updateLeaf ? updateLeafContent(tabRootNode(t), leafId, updateLeaf) : tabRootNode(t);
          const keepZoom = t.split?.zoomedPaneId === leafId ? leafId : null;
          return applyRootToTab(t, root, leafId, keepZoom);
        });
  return {
    ...s,
    tabs: nextTabs,
    ...activationTransition(s, tab.id, targetSpace, lookup, spacesMap, opts),
  };
}

function findTabWithLeaf(
  tabs: readonly ShellTab[],
  predicate: (content: PaneContent) => boolean,
): { tab: ShellTab; leaf: SplitLeafNode } | null {
  for (const preferSynced of [true, false]) {
    for (const tab of tabs) {
      if (Boolean(tab.docHostId) !== preferSynced) continue;
      for (const leaf of tabLeaves(tab)) {
        if (predicate(leaf.content)) return { tab, leaf };
      }
    }
  }
  return null;
}

function hasNonEmptySpaceName(spaceKey: string | null | undefined): spaceKey is string {
  if (!spaceKey) return false;
  const sep = spaceKey.indexOf("\u0000");
  return sep >= 0 && spaceKey.slice(sep + 1).trim().length > 0;
}

/**
 * Opens the agent as a tab, or focuses its tab/pane when already open, and automatically
 * switches `selectedSpace` to that agent's `(deviceId, spaceName)` across devices like Herdr.app.
 */
export function openAgentTab(
  agentKey: string,
  mode?: AgentPaneMode,
  opts?: {
    lookupAgent?: (key: string) => AgentSpaceRef | undefined;
    spacesMap?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>;
    followSpace?: boolean;
    activate?: boolean;
    trigger?: "user" | "auto" | "shortcut" | "attention";
    docMeta?: {
      docHostId: string;
      docSpaceId?: string;
      docSpaceName?: string;
      docTabId?: string;
    };
  },
): void {
  const s = shellStore.get();
  const lookup = opts?.lookupAgent ?? makeLiveAgentLookup();
  const spacesMap = opts?.spacesMap ?? liveStore.get().spaces;
  const agent = lookup(agentKey);
  if (agent && isAgentHiddenBySpaceClose({ ...agent, key: agentKey }, spacesMap[agent.deviceId])) return;
  const docCanonicalId =
    opts?.docMeta?.docHostId && opts.docMeta.docSpaceId && opts.docMeta.docTabId
      ? syncedHerdrTabId(opts.docMeta.docHostId, opts.docMeta.docSpaceId, opts.docMeta.docTabId)
      : null;
  const hit =
    findTabWithLeaf(s.tabs, (c) => c.kind === "agent" && c.agentKey === agentKey) ??
    (docCanonicalId ? findTabWithLeaf(s.tabs, (c) => c.kind === "agent" && s.tabs.some((t) => t.id === docCanonicalId && tabLeaves(t).some((l) => l.content === c))) : null);

  let nextSpace = s.selectedSpace;
  if (opts?.followSpace !== false) {
    const hitSpace = hit ? tabSpaceKey(hit.tab, lookup, spacesMap) : null;
    const docMetaSpace =
      opts?.docMeta?.docHostId && opts.docMeta.docSpaceName !== undefined
        ? `${opts.docMeta.docHostId}\u0000${opts.docMeta.docSpaceName}`
        : null;
    const resolvedAgentSpace = agent ? resolveAgentSpaceKey(agent, spacesMap) : null;
    if (hasNonEmptySpaceName(hitSpace)) nextSpace = hitSpace;
    else if (hasNonEmptySpaceName(docMetaSpace)) nextSpace = docMetaSpace;
    else if (hasNonEmptySpaceName(resolvedAgentSpace)) nextSpace = resolvedAgentSpace;
  }

  let activeBySpace = s.activeBySpace;
  if (nextSpace !== s.selectedSpace) {
    const prevScope = s.selectedSpace ?? ALL_SPACES_KEY;
    const prevVisible = visibleTabsForSpace(s.tabs, s.selectedSpace, lookup, spacesMap);
    const prevActive = s.active && prevVisible.some((t) => t.id === s.active) ? s.active : prevVisible[0]?.id ?? null;
    activeBySpace = { ...s.activeBySpace, [prevScope]: prevActive };
  }
  const panelPatch = spacePanelTransition(s, nextSpace);

  if (hit) {
    const nextState = focusTabAndLeaf(
      s,
      hit.tab,
      hit.leaf.id,
      nextSpace,
      lookup,
      spacesMap,
      mode && hit.leaf.content.kind === "agent" && hit.leaf.content.mode !== mode
        ? (c) => (c.kind === "agent" ? { ...c, mode } : c)
        : undefined,
      { baseActiveBySpace: activeBySpace },
    );
    set({ ...nextState, selectedSpace: nextSpace, ...panelPatch, ...(opts?.trigger !== "auto" ? { workbenchMode: "work" as WorkbenchMode } : {}) });
    if (opts?.trigger !== "auto" && !isOutboundUiStateSyncSuppressed()) {
      recordLocalFocusPosition({
        workbenchMode: "work",
        selectedAgentKey: agentKey,
        selectedSpaceKey: nextSpace,
      });
    }
    logAction("ui", "ui.tab.focus", {
      kind: hit.tab.kind,
      mode: mode ?? (hit.leaf.content.kind === "agent" ? hit.leaf.content.mode : undefined),
      spaceChanged: nextSpace !== s.selectedSpace,
      splitPanes: tabLeaves(hit.tab).length,
      totalTabs: s.tabs.length,
      trigger: opts?.trigger ?? "user",
    });
    return;
  }

  const docFields: Partial<TabSplitFields> = opts?.docMeta?.docHostId
    ? {
        docHostId: opts.docMeta.docHostId,
        ...(opts.docMeta.docSpaceId ? { docSpaceId: opts.docMeta.docSpaceId } : {}),
        ...(opts.docMeta.docSpaceName !== undefined ? { docSpaceName: opts.docMeta.docSpaceName } : {}),
        ...(opts.docMeta.docTabId ? { docTabId: opts.docMeta.docTabId } : {}),
      }
    : {};
  const liveAgentForMode = getAgentByKeyIndex(liveStore.get().agents).get(agentKey);
  const uiStateSnap = syncedUiStateStore.get().state;
  const hasSyncedModeHint = Boolean(uiStateSnap.agentViewModes?.[agentKey] || uiStateSnap.defaultAgentViewMode);
  const resolvedInitialMode: AgentPaneMode | undefined =
    mode ??
    (hasSyncedModeHint
      ? resolveSyncedAgentPaneMode(
          agentKey,
          liveAgentForMode ? canUseChatUi(liveAgentForMode) : true,
          undefined,
          "term",
        )
      : undefined);
  const tab: AgentTab = {
    id: availableTabId(docCanonicalId ?? `a:${agentKey}`, s.tabs),
    kind: "agent",
    agentKey,
    ...(resolvedInitialMode ? { mode: resolvedInitialMode } : {}),
    ...docFields,
  };
  logAction("ui", "ui.tab.open", { kind: "agent", mode: resolvedInitialMode ?? "default", tabsAfter: s.tabs.length + 1, trigger: opts?.trigger ?? "user" });
  if (opts?.activate === false && s.active) { set({ tabs: [...s.tabs, tab] }); return; }
  set({
    tabs: [...s.tabs, tab],
    selectedSpace: nextSpace,
    ...activationTransition(s, tab.id, nextSpace, lookup, spacesMap, { baseActiveBySpace: activeBySpace }),
    ...(opts?.trigger !== "auto" ? { workbenchMode: "work" as WorkbenchMode } : {}),
    ...panelPatch,
  });
  if (opts?.trigger !== "auto" && !isOutboundUiStateSyncSuppressed()) {
    recordLocalFocusPosition({
      workbenchMode: "work",
      selectedAgentKey: agentKey,
      selectedSpaceKey: nextSpace,
    });
  }
}

/**
 * Replaces `oldAgentKey` with `newAgentKey` inside its existing tab/pane in place (preserving split layout
 * and tab position) when `/resume` switches an idle instance to a restored session. Falls back to `openAgentTab`.
 */
export function replaceAgentTabInPlace(
  oldAgentKey: string,
  newAgentKey: string,
  mode: AgentPaneMode = "chat",
  docMeta?: { docHostId: string; docSpaceId: string; docSpaceName: string; docTabId?: string },
): void {
  if (!oldAgentKey || oldAgentKey === newAgentKey) {
    openAgentTab(newAgentKey, mode, docMeta ? { docMeta } : undefined);
    return;
  }
  const s = shellStore.get();
  const existingNew = findTabWithLeaf(s.tabs, (c) => c.kind === "agent" && c.agentKey === newAgentKey);
  if (existingNew) {
    openAgentTab(newAgentKey, mode, docMeta ? { docMeta } : undefined);
    return;
  }
  const hit = findTabWithLeaf(s.tabs, (c) => c.kind === "agent" && c.agentKey === oldAgentKey);
  if (!hit) {
    if (oldAgentKey.includes("/pending:")) {
      for (const listener of closeListeners) listener(newAgentKey);
      return;
    }
    openAgentTab(newAgentKey, mode, docMeta ? { docMeta } : undefined);
    return;
  }
  const tabs = s.tabs.map((t) => {
    if (t.id !== hit.tab.id) return t;
    const wasOldSingleAgent = t.kind === "agent" && t.agentKey === oldAgentKey;
    const nextRoot = updateLeafContent(tabRootNode(t), hit.leaf.id, (c) =>
      c.kind === "agent" ? { ...c, agentKey: newAgentKey, mode } : c,
    );
    const updated = applyRootToTab(t, nextRoot);
    const withMeta = docMeta ? { ...updated, ...docMeta } : updated;
    if (wasOldSingleAgent && withMeta.kind === "agent") {
      return {
        ...withMeta,
        id: withMeta.id === `a:${oldAgentKey}` ? availableTabId(`a:${newAgentKey}`, s.tabs) : withMeta.id,
        agentKey: newAgentKey,
        mode,
      };
    }
    return withMeta;
  });
  const nextTabId = tabs[s.tabs.indexOf(hit.tab)]!.id;
  const remapped = remapShellIds(s, tabs, new Map([[hit.tab.id, nextTabId]]));
  set({ ...remapped, active: s.active === hit.tab.id || !remapped.active ? nextTabId : remapped.active, peek: s.peek === oldAgentKey ? newAgentKey : s.peek });
}

export function setAgentTabMode(tabId: string, mode: AgentPaneMode): void {
  const s = shellStore.get();
  const tab = s.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const focused = focusedLeafOfTab(tab);
  setPaneAgentMode(tabId, focused.id, mode);
}

export function setPaneAgentMode(
  tabId: string,
  paneId: string,
  mode: AgentPaneMode,
  opts?: { sync?: boolean; isShell?: boolean },
): void {
  let targetAgentKey: string | null = null;
  set((s) => ({
    ...s,
    tabs: s.tabs.map((t) => {
      if (t.id !== tabId) return t;
      const root = updateLeafContent(tabRootNode(t), paneId, (c) => {
        if (c.kind === "agent") {
          targetAgentKey = c.agentKey;
          return { ...c, mode };
        }
        return c;
      });
      return applyRootToTab(t, root);
    }),
  }));
  if (targetAgentKey && !isOutboundUiStateSyncSuppressed()) {
    clearLocalEphemeralAgentViewMode(targetAgentKey);
    const liveAgent = getAgentByKeyIndex(liveStore.get().agents).get(targetAgentKey);
    if (mode === "term") {
      autoChatSwitchController.recordManualTermLock(
        targetAgentKey,
        liveAgent?.programPid ?? null,
        liveAgent?.sessionKey ?? null,
      );
    } else {
      autoChatSwitchController.disarm(targetAgentKey, "manual_chat_mode");
    }
    if (opts?.sync !== false) {
      recordLocalAgentViewMode(targetAgentKey, mode, {
        isShell: opts?.isShell ?? liveAgent?.isShell,
      });
    }
  }
}

/**
 * Safely reverts an automatic ChatUI switch from the one-click undo toast ONLY if `(tabId, paneId)`
 * still holds `expectedAgentKey`, preventing stale toasts from mutating a closed or retargeted pane.
 */
export function undoAutoChatSwitchInPane(
  tabId: string,
  paneId: string,
  expectedAgentKey: string,
  programPid?: number | null,
  sessionKey?: string | null,
): boolean {
  const s = shellStore.get();
  const tab = s.tabs.find((t) => t.id === tabId);
  if (!tab) return false;
  const leaf = tabLeaves(tab).find((l) => l.id === paneId);
  if (!leaf || leaf.content.kind !== "agent" || leaf.content.agentKey !== expectedAgentKey) {
    return false;
  }
  autoChatSwitchController.recordManualTermLock(
    expectedAgentKey,
    programPid ?? null,
    sessionKey ?? null,
  );
  logAction("ui", "ui.mode", {
    mode: "term",
    via: "auto_chat_undo_toast",
    agentKey: expectedAgentKey,
    programPid: programPid ?? null,
  });
  setPaneAgentMode(tabId, paneId, "term");
  return true;
}

export function openFileTab(
  agentKey: string,
  path: string,
  title: string,
  opts?: { absPath?: string; line?: number; endLine?: number; spaceKey?: string | null },
): void {
  const s = shellStore.get();
  const id = availableTabId(`f:${agentKey}:${path}`, s.tabs);
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const agentSpaceRef = opts?.spaceKey === undefined ? lookup(agentKey) : undefined;
  const resolvedAgentSpace = agentSpaceRef ? resolveAgentSpaceKey(agentSpaceRef, spacesMap) : null;
  const scope =
    opts?.spaceKey !== undefined
      ? opts.spaceKey
      : (s.selectedSpace ?? (hasNonEmptySpaceName(resolvedAgentSpace) ? resolvedAgentSpace : null));
  const absPath = fileAbsPath(path, opts?.absPath, lookup(agentKey)?.cwd);
  const patch = {
    ...(absPath ? { absPath } : {}),
    ...(opts?.line !== undefined ? { line: opts.line } : {}),
    ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
    ...(scope ? { spaceKey: scope } : {}),
  };
  const clearStaleEndLine = opts?.line !== undefined && opts?.endLine === undefined;
  const hit = findTabWithLeaf(s.tabs, (c) =>
    c.kind === "file" && sameOpenFile(c, agentKey, path, absPath, { existingCwd: lookup(c.agentKey)?.cwd, localHostId: localHostIdStore.get() }),
  );
  if (hit) {
    set({ ...focusTabAndLeaf(s, hit.tab, hit.leaf.id, scope, lookup, spacesMap,
      Object.keys(patch).length || clearStaleEndLine ? (c) => {
        if (c.kind !== "file") return c;
        const next = { ...c, ...patch };
        if (isResolvedAlias(c, agentKey, path)) next.absPath = c.absPath;
        if (clearStaleEndLine) { next.endLine = undefined; delete next.endLine; }
        return next;
      } : undefined,
      { capturePeek: true }), workbenchMode: "work" });
    return;
  }
  noteLocalLeafOpened({ kind: "file", agentKey, path, title, ...patch });
  set({ tabs: [...s.tabs, { id, kind: "file", agentKey, path, title, ...patch }], ...activationTransition(s, id, scope, lookup, spacesMap, { capturePeek: true }), workbenchMode: "work" });
}

/** Updates a file pane's resolved relative `path` & `absPath` after bare-filename lookup finds a subdirectory file. */
export function updateResolvedFilePanePath(
  agentKey: string,
  prevPath: string,
  resolvedPath: string,
  agentCwd?: string,
): void {
  set((s) => resolveFileInShell(s, { root: tabRootNode, apply: applyRootToTab }, agentKey, prevPath, resolvedPath,
    agentCwd ?? makeLiveAgentLookup()(agentKey)?.cwd));
}

export function moveTab(fromId: string, toIndex: number): void {
  set((s) => {
    const fromIdx = s.tabs.findIndex((t) => t.id === fromId);
    if (fromIdx < 0) return s;
    const bounded = Math.max(0, Math.min(s.tabs.length - 1, toIndex));
    if (fromIdx === bounded) return s;
    const next = [...s.tabs];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(bounded, 0, moved!);
    return { ...s, tabs: next };
  });
}

export function moveTabRelative(fromId: string, targetId: string, side: "before" | "after"): void {
  set((s) => {
    const fromIdx = s.tabs.findIndex((t) => t.id === fromId);
    const targetIdx = s.tabs.findIndex((t) => t.id === targetId);
    if (fromIdx < 0 || targetIdx < 0 || fromIdx === targetIdx) return s;
    const insertSlot = side === "before" ? targetIdx : targetIdx + 1;
    const destIdx = fromIdx < insertSlot ? insertSlot - 1 : insertSlot;
    if (fromIdx === destIdx) return s;
    const next = [...s.tabs];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(destIdx, 0, moved!);
    return { ...s, tabs: next };
  });
}

/** Opens the standalone top-level Tasks page without adding or mutating any workbench tab. */
export function openTasksPage(target?: string | OpenTasksPageOptions): void {
  const s = shellStore.get();
  const returnMode = prepareOpenTasksPageTransition(s.workbenchMode, target);
  set({
    workbenchMode: "tasks",
    peek: null,
    ...(s.settings ? { settings: null, settingsSubTab: null } : {}),
    returnToAssistantFromAgent: returnMode === "assistant" ? "tasks" : null,
  });
}

/** Returns in 1 click from the standalone Tasks page to the remembered Work or Assistant context. */
export function returnFromTasksPage(): void {
  setWorkbenchMode(getTasksReturnMode());
}

/** Toggles between the standalone Tasks page and the remembered prior top-level surface. */
export function toggleTasksPage(): void {
  if (shellStore.get().workbenchMode === "tasks") returnFromTasksPage();
  else openTasksPage();
}

export function openTasksTab(target?: string | OpenTasksPageOptions): void {
  if (hasStandaloneTasksHost()) { openTasksPage(target); return; }
  const s = shellStore.get();
  const id = availableTabId("tasks:calendar-board", s.tabs);
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const returnHint = s.workbenchMode === "assistant" ? "tasks" : s.returnToAssistantFromAgent;
  const hit = findTabWithLeaf(s.tabs, (c) => c.kind === "tasks");
  if (hit) {
    set({ ...focusTabAndLeaf(s, hit.tab, hit.leaf.id, s.selectedSpace, lookup, spacesMap, undefined, { capturePeek: true }), workbenchMode: "work", returnToAssistantFromAgent: returnHint });
    return;
  }
  const tab: TasksTab = { id, kind: "tasks", title: "任务", globalPinned: true };
  set({ tabs: [...s.tabs, tab], ...activationTransition(s, id, s.selectedSpace, lookup, spacesMap, { capturePeek: true }), workbenchMode: "work", returnToAssistantFromAgent: returnHint });
}

export function setWorkbenchMode(mode: WorkbenchMode, opts?: { sync?: boolean }): void {
  if (mode === "tasks") { openTasksPage(); return; }
  set({ workbenchMode: mode, ...(mode === "assistant" ? { returnToAssistantFromAgent: null } : {}) });
  if (opts?.sync !== false && !isOutboundUiStateSyncSuppressed()) recordLocalFocusPosition({ workbenchMode: mode });
}

/**
 * Applies synced cross-device `agentViewModes` to all currently open agent tabs/panes
 * without emitting outbound sync patches or breaking referential stability on no-ops.
 */
export function applySyncedAgentViewModes(
  uiState: SyncedUiStateV1,
  canChatLookup?: (agentKey: string) => boolean,
  opts?: { onlyKeys?: readonly string[] },
): boolean {
  const modes = uiState.agentViewModes;
  if (!modes || Object.keys(modes).length === 0) return false;
  const onlyKeySet = opts?.onlyKeys !== undefined ? new Set(opts.onlyKeys) : null;
  if (onlyKeySet && onlyKeySet.size === 0) return false;
  let anyChanged = false;
  const liveByKey = getAgentByKeyIndex(liveStore.get().agents);
  const canChat = (agentKey: string): boolean => {
    if (canChatLookup) return canChatLookup(agentKey);
    const agent = liveByKey.get(agentKey);
    return agent ? canUseChatUi(agent) : true;
  };

  withoutOutboundUiStateSync(() => {
    set((s) => {
      let tabsChanged = false;
      const nextTabs = s.tabs.map((t) => {
        const leaves = tabLeaves(t);
        let tabModified = false;
        let root = tabRootNode(t);
        for (const leaf of leaves) {
          if (leaf.content.kind !== "agent") continue;
          const agentKey = leaf.content.agentKey;
          if (onlyKeySet && !onlyKeySet.has(agentKey)) continue;
          // Preserve active local ephemeral overrides unless the key was genuinely cleared by a real remote change.
          if (getLocalEphemeralAgentViewMode(agentKey) !== undefined) continue;
          const syncedSurface = modes[agentKey];
          if (!syncedSurface) continue;
          const desiredPane = surfaceModeToPaneMode(syncedSurface);
          if (desiredPane === "chat" && !canChat(agentKey)) continue;
          const liveAgent = liveByKey.get(agentKey);
          if (desiredPane === "term") {
            autoChatSwitchController.recordManualTermLock(
              agentKey,
              liveAgent?.programPid ?? null,
              liveAgent?.sessionKey ?? null,
            );
          } else {
            autoChatSwitchController.disarm(agentKey, "synced_chat_mode");
          }
          if (leaf.content.mode === desiredPane) continue;
          root = updateLeafContent(root, leaf.id, (c) =>
            c.kind === "agent" ? { ...c, mode: desiredPane } : c,
          );
          tabModified = true;
        }
        if (!tabModified) return t;
        tabsChanged = true;
        return applyRootToTab(t, root);
      });
      if (!tabsChanged) return s;
      anyChanged = true;
      return { ...s, tabs: nextTabs };
    });
  });
  return anyChanged;
}

/**
 * Hydrates remote `lastFocus` (`workbenchMode`, `selectedSpaceKey`, `selectedAgentKey`)
 * cleanly onto Desktop shell only when referenced agents/spaces actually exist.
 */
export function applyRemoteFocusPositionToShell(
  focus: SyncedFocusPositionV1,
  deps?: {
    agentsByKey?: ReadonlyMap<string, Agent>;
    spacesMap?: Record<string, readonly SpaceInfo[]>;
    canChat?: (agent: Agent) => boolean;
  },
): boolean {
  const agentsByKey = deps?.agentsByKey ?? getAgentByKeyIndex(liveStore.get().agents);
  const spacesMap = deps?.spacesMap ?? liveStore.get().spaces;
  const canChat = deps?.canChat ?? ((a: Agent) => canUseChatUi(a));
  let applied = false;

  const spaceExists = (spaceKey: string): boolean => {
    const sep = spaceKey.indexOf("\u0000");
    if (sep <= 0) return false;
    const hostId = spaceKey.slice(0, sep);
    const spaceName = spaceKey.slice(sep + 1);
    if (!spaceName) return false;
    const hostSpaces = spacesMap[hostId];
    reconcileSpaceTombstonesWithLiveSpaces(hostId, hostSpaces);
    if (isSpaceKeyDeleted(spaceKey) || findClosingSpaceForSpaceKey(spaceKey, spacesMap)) return false;
    if (hostSpaces?.some((sp) => sp.name === spaceName || sp.id === spaceName)) return true;
    for (const agent of agentsByKey.values()) {
      if (agent.deviceId === hostId && resolveAgentSpaceKey(agent, spacesMap) === spaceKey) {
        return true;
      }
    }
    return false;
  };

  withoutOutboundUiStateSync(() => {
    if (focus.selectedSpaceKey === null) {
      setSelectedSpace(null, (k) => agentsByKey.get(k), spacesMap, { trigger: "auto" });
      applied = true;
    } else if (typeof focus.selectedSpaceKey === "string" && spaceExists(focus.selectedSpaceKey)) {
      setSelectedSpace(focus.selectedSpaceKey, (k) => agentsByKey.get(k), spacesMap, { trigger: "auto" });
      applied = true;
    }

    if (typeof focus.selectedAgentKey === "string" && focus.selectedAgentKey) {
      const target = agentsByKey.get(focus.selectedAgentKey);
      const targetSpace = target ? resolveAgentSpaceKey(target, spacesMap) : null;
      if (target && (!targetSpace || !isSpaceKeyDeleted(targetSpace)) && !isAgentHiddenBySpaceClose(target, spacesMap[target.deviceId])) {
        const mode = resolveSyncedAgentPaneMode(target.key, canChat(target), undefined, "term");
        openAgentTab(target.key, mode, {
          lookupAgent: (k) => agentsByKey.get(k),
          spacesMap,
          trigger: "auto",
        });
        applied = true;
      }
    }

    if (focus.workbenchMode === "assistant" || focus.workbenchMode === "work") {
      setWorkbenchMode(focus.workbenchMode, { sync: false });
      applied = true;
    }
  });

  return applied;
}

export function jumpFromAssistantToAgent(agentKey: string): void {
  set({ workbenchMode: "work", returnToAssistantFromAgent: agentKey });
  openAgentTab(agentKey, "chat");
}

export function dismissAssistantReturnHint(): void {
  set({ returnToAssistantFromAgent: null });
}

export function openDiffTab(opts: {
  deviceId: string;
  agentKey?: string;
  cwd: string;
  path: string;
  staged: boolean;
  commit?: string;
  spaceKey?: string | null;
}): void {
  const s = shellStore.get();
  const id = availableTabId(`d:${opts.deviceId}:${opts.cwd}:${opts.commit ? opts.commit : opts.staged ? "staged" : "work"}:${opts.path}`, s.tabs);
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const diffAgentRef = opts.spaceKey === undefined && opts.agentKey ? lookup(opts.agentKey) : undefined;
  const resolvedAgentSpace = diffAgentRef ? resolveAgentSpaceKey(diffAgentRef, spacesMap) : null;
  const scope =
    opts.spaceKey !== undefined
      ? opts.spaceKey
      : (s.selectedSpace ?? (hasNonEmptySpaceName(resolvedAgentSpace) ? resolvedAgentSpace : null));
  const title = opts.path.split(/[\\/]/).pop() || opts.path;
  const hit = findTabWithLeaf(
    s.tabs,
    (c) =>
      c.kind === "diff" &&
      c.deviceId === opts.deviceId &&
      c.cwd === opts.cwd &&
      c.path === opts.path &&
      c.staged === opts.staged &&
      (c.commit ?? "") === (opts.commit ?? ""),
  );
  if (hit) {
    set({ ...focusTabAndLeaf(s, hit.tab, hit.leaf.id, scope, lookup, spacesMap, undefined, { capturePeek: true }), workbenchMode: "work" });
    return;
  }
  const tab: DiffTab = {
    id,
    kind: "diff",
    deviceId: opts.deviceId,
    ...(opts.agentKey ? { agentKey: opts.agentKey } : {}),
    cwd: opts.cwd,
    path: opts.path,
    staged: opts.staged,
    ...(opts.commit ? { commit: opts.commit } : {}),
    title,
    ...(scope ? { spaceKey: scope } : {}),
  };
  set({ tabs: [...s.tabs, tab], ...activationTransition(s, id, scope, lookup, spacesMap, { capturePeek: true }), workbenchMode: "work" });
}

export function openPortalTab(
  hostId: string,
  agentKey: string,
  title: string,
  opts?: { activePortalId?: string; spaceKey?: string | null; focus?: boolean },
): void {
  const s = shellStore.get();
  const id = availableTabId(`pt:${agentKey}`, s.tabs);
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const agentRef = opts?.spaceKey === undefined ? lookup(agentKey) : undefined;
  const resolvedAgentSpace = agentRef ? resolveAgentSpaceKey(agentRef, spacesMap) : null;
  const scope =
    opts?.spaceKey !== undefined
      ? opts.spaceKey
      : (s.selectedSpace ?? (hasNonEmptySpaceName(resolvedAgentSpace) ? resolvedAgentSpace : null));
  const hit = findTabWithLeaf(s.tabs, (c) => c.kind === "portal" && c.agentKey === agentKey);
  if (hit) {
    if (opts?.focus === false) {
      set((prev) => ({
        ...prev,
        tabs: prev.tabs.map((t) =>
          t.id === hit.tab.id
            ? applyRootToTab(
                t,
                updateLeafContent(tabRootNode(t), hit.leaf.id, (c) =>
                  c.kind === "portal"
                    ? { ...c, title, ...(opts?.activePortalId ? { activePortalId: opts.activePortalId } : {}) }
                    : c,
                ),
              )
            : t,
        ),
      }));
      return;
    }
    set({
      ...focusTabAndLeaf(
        s, hit.tab, hit.leaf.id, scope, lookup, spacesMap,
        (c) => (c.kind === "portal" ? { ...c, title, ...(opts?.activePortalId ? { activePortalId: opts.activePortalId } : {}) } : c),
        { capturePeek: true },
      ),
      workbenchMode: "work",
    });
    return;
  }
  const tab: PortalTab = {
    id,
    kind: "portal",
    hostId,
    agentKey,
    title,
    ...(opts?.activePortalId ? { activePortalId: opts.activePortalId } : {}),
    ...(scope ? { spaceKey: scope } : {}),
  };
  if (opts?.focus === false) {
    set({ tabs: [...s.tabs, tab] });
    return;
  }
  set({ tabs: [...s.tabs, tab], ...activationTransition(s, id, scope, lookup, spacesMap, { capturePeek: true }), workbenchMode: "work" });
}

export function updatePortalTabActive(tabId: string, paneId: string, activePortalId: string): void {
  set((s) => ({
    ...s,
    tabs: s.tabs.map((t) => {
      if (t.id !== tabId) return t;
      const root = updateLeafContent(tabRootNode(t), paneId, (c) =>
        c.kind === "portal" ? { ...c, activePortalId } : c,
      );
      return applyRootToTab(t, root);
    }),
  }));
}

export function openAiBrowserTab(
  hostId: string,
  spaceId: string,
  title: string,
  opts?: { portalId?: string; spaceKey?: string | null; focus?: boolean; splitBesideActive?: boolean },
): void {
  const s = shellStore.get();
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const scope = opts?.spaceKey !== undefined ? opts.spaceKey : s.selectedSpace;
  const content: PaneContent = {
    kind: "ai-browser",
    hostId,
    spaceId,
    title: title || "AI 浏览器",
    ...(opts?.portalId ? { portalId: opts.portalId } : {}),
    spaceKey: scope ?? null,
  };
  noteLocalLeafOpened(content);

  if (opts?.splitBesideActive) {
    const activeId =
      activeTabIdForSpace(
        { tabs: s.tabs, active: s.active, selectedSpace: scope, activeBySpace: s.activeBySpace },
        lookup,
        spacesMap,
      ) ?? s.active;
    const activeTab = activeId ? s.tabs.find((t) => t.id === activeId) : undefined;
    if (activeTab) {
      const existingInActive = tabLeaves(activeTab).find(
        (l) => l.content.kind === "ai-browser" && l.content.hostId === hostId && l.content.spaceId === spaceId,
      );
      if (existingInActive) {
        set({
          ...focusTabAndLeaf(
            s, activeTab, existingInActive.id, scope, lookup, spacesMap,
            (c) => (c.kind === "ai-browser" ? { ...c, title: title || c.title, ...(opts?.portalId ? { portalId: opts.portalId } : {}) } : c),
            { capturePeek: true },
          ),
          workbenchMode: "work",
        });
        return;
      }
      splitTabPane(activeTab.id, null, "right", content);
      if (shellStore.get().workbenchMode !== "work") set({ workbenchMode: "work" });
      return;
    }
  }

  // Search only tabs/leaves already visible in `scope` so opening the same Browser Space in another workspace
  // creates an independent tab instance in that workspace without stealing tabs from other workspaces.
  const scopeHost = scope && scope.includes("\u0000") ? scope.slice(0, scope.indexOf("\u0000")) : "";
  let hit: { tab: ShellTab; leaf: SplitLeafNode } | null = null;
  for (const tab of s.tabs) {
    const tabVisibleInScope =
      scope === null || visibleTabsForSpace([tab], scope, lookup, spacesMap).length > 0;
    for (const leaf of tabLeaves(tab)) {
      const c = leaf.content;
      if (c.kind !== "ai-browser" || c.hostId !== hostId || c.spaceId !== spaceId) continue;
      const leafVisibleInScope =
        scope === null ||
        Boolean(c.globalPinned) ||
        (c.spaceKey ?? null) === scope ||
        (!c.spaceKey && (!scopeHost || c.hostId === scopeHost)) ||
        tabVisibleInScope;
      if (leafVisibleInScope) {
        hit = { tab, leaf };
        break;
      }
    }
    if (hit) break;
  }

  if (hit) {
    if (opts?.focus === false) {
      set((prev) => ({
        ...prev,
        tabs: prev.tabs.map((t) =>
          t.id === hit.tab.id
            ? applyRootToTab(
                t,
                updateLeafContent(tabRootNode(t), hit.leaf.id, (c) =>
                  c.kind === "ai-browser"
                    ? { ...c, title: title || c.title, ...(opts?.portalId ? { portalId: opts.portalId } : {}) }
                    : c,
                ),
              )
            : t,
        ),
      }));
      return;
    }
    set({
      ...focusTabAndLeaf(
        s, hit.tab, hit.leaf.id, scope, lookup, spacesMap,
        (c) => (c.kind === "ai-browser" ? { ...c, title: title || c.title, ...(opts?.portalId ? { portalId: opts.portalId } : {}) } : c),
        { capturePeek: true },
      ),
      workbenchMode: "work",
    });
    return;
  }

  const baseId = scope ? `aib:${hostId}:${spaceId}@${scope}` : `aib:${hostId}:${spaceId}`;
  const existingIds = new Set(s.tabs.map((t) => t.id));
  const id = existingIds.has(baseId) ? `${baseId}:${makeSplitId("p")}` : baseId;
  const tab: AiBrowserTab = {
    id,
    kind: "ai-browser",
    hostId,
    spaceId,
    title: title || "AI 浏览器",
    ...(opts?.portalId ? { portalId: opts.portalId } : {}),
    spaceKey: scope ?? null,
  };
  if (opts?.focus === false) {
    set({ tabs: [...s.tabs, tab] });
    return;
  }
  set({ tabs: [...s.tabs, tab], ...activationTransition(s, id, scope, lookup, spacesMap, { capturePeek: true }), workbenchMode: "work" });
}

function isMovablePaneKind(kind: PaneContent["kind"]): boolean {
  return kind === "ai-browser" || kind === "web" || kind === "file" || kind === "diff" || kind === "portal";
}

function updateMovableLeavesSpaceKey(node: SplitNode, targetSpaceKey: string | null): SplitNode {
  if (node.type === "leaf") {
    if (!isMovablePaneKind(node.content.kind)) return node;
    if (node.content.kind === "ai-browser" || node.content.kind === "web") {
      return {
        ...node,
        content: {
          ...node.content,
          spaceKey: targetSpaceKey,
          globalPinned: targetSpaceKey === null,
        },
      };
    }
    return {
      ...node,
      content: {
        ...node.content,
        spaceKey: targetSpaceKey,
      } as PaneContent,
    };
  }
  return {
    ...node,
    children: node.children.map((ch) => updateMovableLeavesSpaceKey(ch, targetSpaceKey)),
  };
}

/**
 * Moves a tab (and all movable leaves inside its split layout) to `targetSpaceKey`,
 * or pins it globally across all spaces when `targetSpaceKey === null`.
 */
export function moveTabToSpace(tabId: string, targetSpaceKey: string | null): void {
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  set((s) => {
    const target = s.tabs.find((t) => t.id === tabId);
    if (!target) return s;

    const nextTabs = s.tabs.map((t) => {
      if (t.id !== tabId) return t;
      const {
        docHostId: _docHostId,
        docSpaceId: _docSpaceId,
        docSpaceName: _docSpaceName,
        ...rest
      } = t;
      let updated: ShellTab =
        rest.kind === "ai-browser" || rest.kind === "web"
          ? { ...rest, spaceKey: targetSpaceKey, globalPinned: targetSpaceKey === null }
          : rest.kind !== "agent"
            ? ({ ...rest, spaceKey: targetSpaceKey } as ShellTab)
            : ({ ...rest } as ShellTab);
      if (updated.split) {
        updated = {
          ...updated,
          split: {
            ...updated.split,
            root: updateMovableLeavesSpaceKey(updated.split.root, targetSpaceKey),
          },
        };
      }
      return updated;
    });

    const nextBySpace: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(s.activeBySpace)) {
      if (v !== tabId) {
        nextBySpace[k] = v;
        continue;
      }
      const scope = k === ALL_SPACES_KEY ? null : k;
      const vis = visibleTabsForSpace(nextTabs, scope, lookup, spacesMap);
      nextBySpace[k] = vis.some((t) => t.id === tabId) ? tabId : (vis[0]?.id ?? null);
    }

    if (targetSpaceKey !== null) {
      nextBySpace[targetSpaceKey] = tabId;
    }

    const curScopeKey = s.selectedSpace ?? ALL_SPACES_KEY;
    const curVisible = visibleTabsForSpace(nextTabs, s.selectedSpace, lookup, spacesMap);
    const nextActive =
      s.active && curVisible.some((t) => t.id === s.active)
        ? s.active
        : (curVisible[0]?.id ?? null);
    nextBySpace[curScopeKey] = nextActive;

    logAction("ui", "ui.tab.moveSpace", {
      kind: target.kind,
      global: targetSpaceKey === null,
    });

    return {
      ...s,
      tabs: nextTabs,
      active: nextActive,
      activeBySpace: nextBySpace,
    };
  });
}

export function openWebTab(url: string, title?: string, opts?: { spaceKey?: string | null; insertBeforeId?: string; browserSpaceId?: string }): void {
  const s = shellStore.get();
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const id = `w:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const spaceKey = opts?.spaceKey !== undefined ? opts.spaceKey : s.selectedSpace;
  const requestedSpaceId = opts?.browserSpaceId?.trim();
  const existingSpace = requestedSpaceId
    ? browserSpacesStore.get().spaces.find((sp) => sp.id === requestedSpaceId)
    : undefined;
  const boundSpace = ensureUserBrowserSpaceForWebTab(
    id,
    url || "about:blank",
    title,
    existingSpace?.id ?? requestedSpaceId,
  );
  const nextTab: WebTab = {
    id,
    kind: "web",
    webId: boundSpace.activeTabId,
    url,
    title: title || url || "新网页",
    browserSpaceId: boundSpace.id,
    ...(spaceKey ? { spaceKey } : {}),
  };
  noteLocalLeafOpened(tabToPaneContent(nextTab));
  let tabs = [...s.tabs, nextTab];
  if (opts?.insertBeforeId) {
    const idx = s.tabs.findIndex((t) => t.id === opts.insertBeforeId);
    if (idx >= 0) {
      tabs = [...s.tabs.slice(0, idx), nextTab, ...s.tabs.slice(idx)];
    }
  }
  set({ tabs, ...activationTransition(s, id, spaceKey, lookup, spacesMap, { capturePeek: true }), workbenchMode: "work" });
}

/**
 * Opens or focuses a local native 60fps WebView browser space as a movable, splittable
 * workspace Tab (exact parity with `openAiBrowserTab`).
 */
export function openNativeBrowserSpaceTab(
  browserSpaceId: string,
  url: string,
  title: string,
  opts?: { webId?: string; spaceKey?: string | null; splitBesideActive?: boolean },
): void {
  const s = shellStore.get();
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const scope = opts?.spaceKey !== undefined ? opts.spaceKey : s.selectedSpace;
  const resolvedWebId = opts?.webId || `ws-${browserSpaceId}`;
  const content: PaneContent = {
    kind: "web",
    webId: resolvedWebId,
    browserSpaceId,
    url: url || "about:blank",
    title: title || "浏览器",
    spaceKey: scope ?? null,
  };

  noteLocalLeafOpened(content);
  if (opts?.splitBesideActive) {
    const activeId =
      activeTabIdForSpace(
        { tabs: s.tabs, active: s.active, selectedSpace: scope, activeBySpace: s.activeBySpace },
        lookup,
        spacesMap,
      ) ?? s.active;
    const activeTab = activeId ? s.tabs.find((t) => t.id === activeId) : undefined;
    if (activeTab) {
      const existingInActive = tabLeaves(activeTab).find(
        (l) => l.content.kind === "web" && l.content.browserSpaceId === browserSpaceId,
      );
      if (existingInActive) {
        set({
          ...focusTabAndLeaf(
            s, activeTab, existingInActive.id, scope, lookup, spacesMap,
            (c) => (c.kind === "web" ? { ...c, title: title || c.title, url: url || c.url, webId: resolvedWebId } : c),
            { capturePeek: true },
          ),
          workbenchMode: "work",
        });
        return;
      }
      splitTabPane(activeTab.id, null, "right", content);
      if (shellStore.get().workbenchMode !== "work") set({ workbenchMode: "work" });
      return;
    }
  }

  let hit: { tab: ShellTab; leaf: SplitLeafNode } | null = null;
  for (const tab of s.tabs) {
    const tabVisibleInScope =
      scope === null || visibleTabsForSpace([tab], scope, lookup, spacesMap).length > 0;
    for (const leaf of tabLeaves(tab)) {
      const c = leaf.content;
      if (c.kind !== "web" || c.browserSpaceId !== browserSpaceId) continue;
      const leafVisibleInScope =
        scope === null ||
        Boolean(c.globalPinned) ||
        (c.spaceKey ?? null) === scope ||
        tabVisibleInScope;
      if (leafVisibleInScope) {
        hit = { tab, leaf };
        break;
      }
    }
    if (hit) break;
  }

  if (hit) {
    set({
      ...focusTabAndLeaf(
        s, hit.tab, hit.leaf.id, scope, lookup, spacesMap,
        (c) => (c.kind === "web" ? { ...c, title: title || c.title, url: url || c.url, webId: resolvedWebId } : c),
        { capturePeek: true },
      ),
      workbenchMode: "work",
    });
    return;
  }

  const baseId = scope ? `websp:${browserSpaceId}@${scope}` : `websp:${browserSpaceId}`;
  const existingIds = new Set(s.tabs.map((t) => t.id));
  const id = existingIds.has(baseId) ? `${baseId}:${makeSplitId("p")}` : baseId;
  const tab: WebTab = {
    id,
    kind: "web",
    webId: resolvedWebId,
    browserSpaceId,
    url: url || "about:blank",
    title: title || "浏览器",
    spaceKey: scope ?? null,
  };
  set({ tabs: [...s.tabs, tab], ...activationTransition(s, id, scope, lookup, spacesMap, { capturePeek: true }), workbenchMode: "work" });
}

export function updateWebTab(id: string, patch: Partial<Pick<WebTab, "url" | "title" | "webId">>): void {
  const s = shellStore.get();
  const tab = s.tabs.find((t) => t.id === id);
  if (!tab) return;
  const leaves = tabLeaves(tab);
  const webLeaf = leaves.find((l) => l.content.kind === "web");
  if (!webLeaf) return;
  updateWebPane(id, webLeaf.id, patch);
}

export function updateWebPane(tabId: string, paneId: string, patch: Partial<{ url: string; title: string; webId: string }>): void {
  set((s) => ({
    ...s,
    tabs: s.tabs.map((t) => {
      if (t.id !== tabId) return t;
      const root = updateLeafContent(tabRootNode(t), paneId, (c) => (c.kind === "web" ? { ...c, ...patch } : c));
      return applyRootToTab(t, root);
    }),
  }));
}

/** Closes any open workbench tab or split pane bound to a deleted native or AI browser space. */
export function closeBrowserSpaceTabs(
  target: { kind: "native"; browserSpaceId: string } | { kind: "ai"; hostId: string; spaceId: string },
): void {
  const s = shellStore.get();
  const hits: Array<{ tabId: string; paneId: string; leafCount: number }> = [];
  for (const tab of s.tabs) {
    const leaves = tabLeaves(tab);
    for (const leaf of leaves) {
      const c = leaf.content;
      const matched =
        target.kind === "native"
          ? c.kind === "web" && c.browserSpaceId === target.browserSpaceId
          : c.kind === "ai-browser" && c.hostId === target.hostId && c.spaceId === target.spaceId;
      if (matched) {
        hits.push({ tabId: tab.id, paneId: leaf.id, leafCount: leaves.length });
      }
    }
  }
  const closedTabs = new Set<string>();
  for (const h of hits) {
    if (closedTabs.has(h.tabId)) continue;
    const latest = shellStore.get().tabs.find((t) => t.id === h.tabId);
    if (!latest) continue;
    if (tabLeaves(latest).length <= 1) {
      closedTabs.add(h.tabId);
      closeTab(h.tabId);
    } else {
      closeTabPane(h.tabId, h.paneId);
    }
  }
  const curInline = shellStore.get().assistantInlineBrowser;
  if (curInline) {
    const inlineMatched =
      target.kind === "native"
        ? curInline.kind === "native-browser" && curInline.browserSpaceId === target.browserSpaceId
        : curInline.kind === "ai-browser" &&
          curInline.hostId === target.hostId &&
          curInline.spaceId === target.spaceId;
    if (inlineMatched) {
      set({ assistantInlineBrowser: null });
    }
  }
}

export function closeTab(id: string): void {
  focusHistoryByTab.delete(id);
  const s = shellStore.get();
  const i = s.tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  logAction("ui", "ui.tab.close", {
    kind: s.tabs[i]!.kind,
    panes: tabPaneCount(s.tabs[i]!),
    totalTabsBefore: s.tabs.length,
  });

  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const scopeKey = s.selectedSpace ?? ALL_SPACES_KEY;
  const curDisplayed = activeTabIdForSpace(s, lookup, spacesMap);
  const wasDisplayed = curDisplayed === id || s.active === id;

  const visibleBefore = visibleTabsForSpace(s.tabs, s.selectedSpace, lookup, spacesMap);
  const tabs = s.tabs.filter((t) => t.id !== id);
  const visibleAfter = visibleTabsForSpace(tabs, s.selectedSpace, lookup, spacesMap);
  const nextNavHistory = removeTabIdsFromNavHistory(s.navHistoryBySpace, new Set([id]));

  let nextActive: string | null;
  if (!wasDisplayed) {
    nextActive =
      (s.active && visibleAfter.some((t) => t.id === s.active) ? s.active : null) ??
      (curDisplayed && visibleAfter.some((t) => t.id === curDisplayed) ? curDisplayed : null) ??
      visibleAfter[0]?.id ??
      null;
  } else {
    const visibleAfterSet = new Set(visibleAfter.map((t) => t.id));
    let fromHist: string | null = null;
    const scopeHist = nextNavHistory[scopeKey] ?? [];
    for (let k = scopeHist.length - 1; k >= 0; k -= 1) {
      const candidate = scopeHist[k]!;
      if (visibleAfterSet.has(candidate)) {
        fromHist = candidate;
        break;
      }
    }
    if (fromHist) {
      nextActive = fromHist;
    } else {
      const visIdx = visibleBefore.findIndex((t) => t.id === id);
      const fallbackIdx = visIdx >= 0 ? Math.min(visIdx, visibleAfter.length - 1) : 0;
      nextActive = visibleAfter[fallbackIdx]?.id ?? null;
    }
  }

  const nextBySpace: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(s.activeBySpace)) {
    if (v !== id) {
      nextBySpace[k] = v;
      continue;
    }
    const targetSpace = k === ALL_SPACES_KEY ? null : k;
    const spVis = visibleTabsForSpace(tabs, targetSpace, lookup, spacesMap);
    const spVisSet = new Set(spVis.map((t) => t.id));
    const spHist = nextNavHistory[k] ?? [];
    let spPick: string | null = null;
    for (let m = spHist.length - 1; m >= 0; m -= 1) {
      if (spVisSet.has(spHist[m]!)) {
        spPick = spHist[m]!;
        break;
      }
    }
    nextBySpace[k] = spPick ?? spVis[0]?.id ?? null;
  }
  nextBySpace[scopeKey] = nextActive;

  const restorePeek = wasDisplayed ? s.peekReturnByTab?.[id] : undefined;
  const nextPeekReturn = { ...(s.peekReturnByTab ?? {}) };
  delete nextPeekReturn[id];

  set({
    tabs,
    active: nextActive,
    activeBySpace: nextBySpace,
    navHistoryBySpace: nextNavHistory,
    peekReturnByTab: nextPeekReturn,
    ...(restorePeek ? { peek: restorePeek } : {}),
  });
  noteClosedLeaves(tabLeaves(s.tabs[i]!));
  flushShellPersistenceNow();
  void flushWorkspaceStateNow();
}

// Split-pane actions (Herdr parity) ------------------------------------------------

export function focusTabPane(tabId: string, paneId: string): void {
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const leaves = tabLeaves(tab);
    if (!leaves.some((l) => l.id === paneId)) return s;
    recordPaneFocus(tabId, paneId);
    const noop = isTabFocusNoop(tab, paneId);
    if (s.active === tabId && noop) {
      return s;
    }
    const nextTabs = noop
      ? s.tabs
      : s.tabs.map((t) => {
          if (t.id !== tabId) return t;
          if (t.split) {
            const keepZoom = t.split.zoomedPaneId === paneId ? paneId : undefined;
            return {
              ...t,
              split: {
                root: t.split.root,
                focusedPaneId: paneId,
                ...(keepZoom ? { zoomedPaneId: keepZoom } : {}),
              },
            };
          }
          const root = tabRootNode(t);
          return applyRootToTab(t, root, paneId, null);
        });
    const scopeKey = s.selectedSpace ?? ALL_SPACES_KEY;
    const navPatch =
      s.active !== tabId
        ? activationTransition(s, tabId, s.selectedSpace, lookup, spacesMap)
        : s.activeBySpace[scopeKey] === tabId
          ? {}
          : { active: tabId, activeBySpace: { ...s.activeBySpace, [scopeKey]: tabId } };
    return {
      ...s,
      tabs: nextTabs,
      ...navPatch,
    };
  });
}

function pruneAgentFromTab(tab: ShellTab, agentKey: string): ShellTab | null {
  const leaves = tabLeaves(tab);
  const target = leaves.find((l) => l.content.kind === "agent" && l.content.agentKey === agentKey);
  if (!target) return tab;
  if (leaves.length <= 1) {
    focusHistoryByTab.delete(tab.id);
    return null;
  }
  const nextRoot = removeSplitLeaf(tabRootNode(tab), target.id);
  if (!nextRoot) {
    focusHistoryByTab.delete(tab.id);
    return null;
  }
  const remaining = listLeaves(nextRoot);
  const nextFocus =
    tab.split?.focusedPaneId && tab.split.focusedPaneId !== target.id && remaining.some((l) => l.id === tab.split!.focusedPaneId)
      ? tab.split.focusedPaneId
      : remaining[0]!.id;
  const nextZoom =
    tab.split?.zoomedPaneId && tab.split.zoomedPaneId !== target.id && remaining.some((l) => l.id === tab.split!.zoomedPaneId)
      ? tab.split.zoomedPaneId
      : null;
  return applyRootToTab(tab, nextRoot, nextFocus, nextZoom);
}

export function splitTabPane(
  tabId: string,
  paneId: string | null,
  direction: SplitDirection,
  content: PaneContent,
  opts?: { newPaneId?: string; dedupeOtherTabs?: boolean },
): string | null {
  const newPaneId = opts?.newPaneId?.trim() || makeSplitId("p");
  let resultPaneId: string | null = null;
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const lookupCwd = (k: string) => lookup(k)?.cwd;
  const treeOps = { root: tabRootNode, apply: applyRootToTab };
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const root = tabRootNode(tab);
    const leaves = listLeaves(root);
    // Deduplicate a replay in its target tree, not across independent hosts: their
    // documents can legitimately use the same block ID.
    if (opts?.newPaneId && leaves.some((leaf) => leaf.id === newPaneId)) return s;
    const normalizedContent = normalizeFilePane(content, content.kind === "file" ? lookupCwd(content.agentKey) : undefined);
    const fileScope = normalizedContent.kind === "file" ? (normalizedContent.spaceKey ?? tabSpaceKey(tab, lookup, spacesMap) ?? s.selectedSpace) : null;
    const fileAbs = normalizedContent.kind === "file" ? fileAbsPath(normalizedContent.path, normalizedContent.absPath, lookupCwd(normalizedContent.agentKey)) : undefined;
    if (normalizedContent.kind === "file") {
      const existingInTab = leaves.find((l) =>
        l.content.kind === "file" && sameFile(l.content, normalizedContent.agentKey, normalizedContent.path, fileAbs, { existingCwd: lookupCwd(l.content.agentKey), localHostId: localHostIdStore.get(), spaceKey: fileScope }),
      );
      if (existingInTab) {
        resultPaneId = existingInTab.id;
        recordPaneFocus(tabId, existingInTab.id);
        const updatedRoot = updateLeafContent(root, existingInTab.id, (c) =>
          c.kind !== "file" ? c : { ...c, ...(fileAbs ? { absPath: fileAbs } : {}), ...(normalizedContent.line !== undefined ? { line: normalizedContent.line } : {}), ...(normalizedContent.endLine !== undefined ? { endLine: normalizedContent.endLine } : {}) },
        );
        const nextTabs = s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, updatedRoot, existingInTab.id, null) : t));
        return { ...s, tabs: nextTabs, ...(s.active !== tabId ? activationTransition(s, tabId, s.selectedSpace, lookup, spacesMap) : {}) };
      }
    }
    const existingOtherFile =
      normalizedContent.kind === "file" && !opts?.newPaneId
        ? findSameFileLeafInOtherTabs(s.tabs, tabId, normalizedContent.agentKey, normalizedContent.path, fileAbs, treeOps, { lookupCwd, localHostId: localHostIdStore.get(), spaceKey: fileScope })
        : null;
    const effectivePaneId = existingOtherFile && !leaves.some((l) => l.id === existingOtherFile.id) ? existingOtherFile.id : newPaneId;
    const targetId = paneId && leaves.some((l) => l.id === paneId) ? paneId : focusedLeafOfTab(tab).id;
    recordPaneFocus(tabId, targetId);
    recordPaneFocus(tabId, effectivePaneId);
    const insertedContent = normalizedContent.kind === "file" && fileScope && !normalizedContent.spaceKey ? { ...normalizedContent, spaceKey: fileScope } : normalizedContent;
    noteLocalLeafOpened(insertedContent);
    const nextRoot = insertSplitLeaf(root, targetId, direction, { type: "leaf", id: effectivePaneId, weight: 1, content: insertedContent });
    if (nextRoot === root) return s;
    resultPaneId = effectivePaneId;
    logAction("ui", "ui.split.open", { direction, contentKind: content.kind, leavesAfter: listLeaves(nextRoot).length });
    const dedupeKey = opts?.dedupeOtherTabs && content.kind === "agent" ? content.agentKey : null;
    const agentHost = dedupeKey ? dedupeKey.split("/")[0] : "";
    const targetHost = tab.docHostId || agentHost;
    const canDedupeOnHost = Boolean(dedupeKey && agentHost && targetHost === agentHost);
    const nextTabs: ShellTab[] = [];
    const removedIds = new Set<string>();
    for (const t of s.tabs) {
      if (t.id === tabId) {
        nextTabs.push(applyRootToTab(t, nextRoot, effectivePaneId, null));
        continue;
      }
      if (canDedupeOnHost && dedupeKey && (!t.docHostId || t.docHostId === targetHost)) {
        const pruned = pruneAgentFromTab(t, dedupeKey);
        if (pruned) nextTabs.push(pruned);
        else removedIds.add(t.id);
        continue;
      }
      if (normalizedContent.kind === "file") {
        const pruned = pruneFileFromTab(t, normalizedContent.agentKey, normalizedContent.path, fileAbs, treeOps, { lookupCwd, localHostId: localHostIdStore.get(), spaceKey: fileScope });
        if (pruned) nextTabs.push(pruned);
        else { focusHistoryByTab.delete(t.id); removedIds.add(t.id); }
        continue;
      }
      nextTabs.push(t);
    }
    const baseState = removedIds.size
      ? { ...s, navHistoryBySpace: removeTabIdsFromNavHistory(s.navHistoryBySpace, removedIds) }
      : s;
    const navPatch =
      s.active !== tabId
        ? activationTransition(baseState, tabId, s.selectedSpace, lookup, spacesMap)
        : {
            active: tabId,
            activeBySpace: { ...s.activeBySpace, [s.selectedSpace ?? ALL_SPACES_KEY]: tabId },
            navHistoryBySpace: baseState.navHistoryBySpace,
            peek: null as string | null,
            peekReturnByTab: s.peekReturnByTab ?? {},
          };
    return {
      ...baseState,
      tabs: nextTabs,
      ...navPatch,
    };
  });
  return resultPaneId;
}

export function splitActivePaneWithContent(direction: SplitDirection, content: PaneContent): void {
  const s = shellStore.get();
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  const activeId = activeTabIdForSpace(s, lookup, spacesMap) ?? s.active;
  if (activeId && s.tabs.some((t) => t.id === activeId)) {
    splitTabPane(activeId, null, direction, content, { dedupeOtherTabs: content.kind === "agent" });
    return;
  }
  const existingIds = new Set(s.tabs.map((t) => t.id));
  const id = standaloneTabIdForContent(content, existingIds);
  const nextTab = contentToStandaloneTab(normalizeFilePane(content, content.kind === "file" ? lookup(content.agentKey)?.cwd : undefined), id);
  set({
    ...s,
    tabs: [...s.tabs, nextTab],
    ...activationTransition(s, id, s.selectedSpace, lookup, spacesMap),
  });
}

export function replaceTabPaneContent(tabId: string, paneId: string, content: PaneContent): void {
  set((s) => ({
    ...s,
    tabs: s.tabs.map((t) => {
      if (t.id !== tabId) return t;
      const nextRoot = updateLeafContent(tabRootNode(t), paneId, () => content);
      return applyRootToTab(t, nextRoot, paneId);
    }),
  }));
}

export function closeTabPane(tabId: string, paneId: string): void {
  const s = shellStore.get();
  const tab = s.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const leaves = tabLeaves(tab);
  if (!leaves.some((l) => l.id === paneId)) return;
  if (leaves.length <= 1) {
    closeTab(tabId);
    return;
  }
  const idx = leaves.findIndex((l) => l.id === paneId);
  if (idx < 0) return;
  const nextRoot = removeSplitLeaf(tabRootNode(tab), paneId);
  if (!nextRoot) {
    closeTab(tabId);
    return;
  }
  const remaining = listLeaves(nextRoot);
  const hist = (focusHistoryByTab.get(tabId) ?? []).filter((id) => id !== paneId && remaining.some((l) => l.id === id));
  focusHistoryByTab.set(tabId, hist);
  const fallbackFocus = hist[hist.length - 1] ?? remaining[Math.min(idx, remaining.length - 1)]?.id ?? remaining[0]!.id;
  const nextFocus =
    tab.split?.focusedPaneId && tab.split.focusedPaneId !== paneId && remaining.some((l) => l.id === tab.split!.focusedPaneId)
      ? tab.split.focusedPaneId
      : fallbackFocus;
  const nextZoom =
    tab.split?.zoomedPaneId && tab.split.zoomedPaneId !== paneId && remaining.some((l) => l.id === tab.split!.zoomedPaneId)
      ? tab.split.zoomedPaneId
      : null;
  logAction("ui", "ui.split.close", {
    remainingLeaves: remaining.length,
  });
  set({
    ...s,
    tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, nextRoot, nextFocus, nextZoom) : t)),
  });
  noteClosedLeaves([leaves[idx]!]);
  flushShellPersistenceNow();
  void flushWorkspaceStateNow();
}

export function toggleZoomTabPane(tabId: string, paneId?: string): void {
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const leaves = tabLeaves(tab);
    if (leaves.length <= 1) return s;
    const targetId = paneId && leaves.some((l) => l.id === paneId) ? paneId : focusedLeafOfTab(tab).id;
    const unzoom = tab.split?.zoomedPaneId === targetId;
    const nextZoom = unzoom ? null : targetId;
    recordPaneFocus(tabId, targetId);
    logAction("ui", "ui.split.zoom", { zoomed: !unzoom, splitPanes: leaves.length });
    return {
      ...s,
      tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, tabRootNode(t), targetId, nextZoom) : t)),
    };
  });
}

export function focusPaneDirection(tabId: string, direction: SplitDirection): boolean {
  const s = shellStore.get();
  const tab = s.tabs.find((t) => t.id === tabId);
  if (!tab) return false;
  const root = tabRootNode(tab);
  const focused = focusedLeafOfTab(tab);
  const layout = computeSplitLayout(root, null);
  const targetId = findPaneInDirection(layout.leaves, focused.id, direction, focusHistoryByTab.get(tabId));
  if (!targetId) return false;
  recordPaneFocus(tabId, targetId);
  set({
    ...s,
    tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, root, targetId, null) : t)),
  });
  return true;
}

export function swapPaneDirection(tabId: string, direction: SplitDirection): boolean {
  const s = shellStore.get();
  const tab = s.tabs.find((t) => t.id === tabId);
  if (!tab) return false;
  const root = tabRootNode(tab);
  const focused = focusedLeafOfTab(tab);
  const layout = computeSplitLayout(root, null);
  // Herdr parity: pane.swap uses geometry only (no focus history bias).
  const targetId = findPaneInDirection(layout.leaves, focused.id, direction);
  if (!targetId) return false;
  const nextRoot = swapSplitLeaves(root, focused.id, targetId);
  set({
    ...s,
    tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, nextRoot, focused.id, null) : t)),
  });
  return true;
}

export function swapTabPanes(tabId: string, paneAId: string, paneBId: string): void {
  if (paneAId === paneBId) return;
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const nextRoot = swapSplitLeaves(tabRootNode(tab), paneAId, paneBId);
    recordPaneFocus(tabId, paneAId);
    return {
      ...s,
      tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, nextRoot, paneAId, null) : t)),
    };
  });
}

export function moveTabPaneToEdge(
  tabId: string,
  fromPaneId: string,
  targetPaneId: string,
  direction: SplitDirection,
): void {
  if (fromPaneId === targetPaneId) return;
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const nextRoot = moveSplitLeaf(tabRootNode(tab), fromPaneId, targetPaneId, direction);
    recordPaneFocus(tabId, fromPaneId);
    return {
      ...s,
      tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, nextRoot, fromPaneId, null) : t)),
    };
  });
}

export function resizeTabSplit(tabId: string, branchId: string, index: number, deltaFraction: number): void {
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const nextRoot = resizeSplitPair(tabRootNode(tab), branchId, index, deltaFraction);
    return {
      ...s,
      tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, nextRoot) : t)),
    };
  });
}

export function commitTabSplitRoot(tabId: string, nextRoot: SplitNode): void {
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const resized = applyResizeWeights(tabRootNode(tab), nextRoot);
    if (!resized) return s;
    return {
      ...s,
      tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, resized) : t)),
    };
  });
}

export function equalizeTabSplits(tabId: string, branchId?: string): void {
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const nextRoot = equalizeSplitWeights(tabRootNode(tab), branchId);
    return {
      ...s,
      tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, nextRoot) : t)),
    };
  });
}

export function rebalanceTabSplits(tabId: string, grid?: SplitGridSpec): void {
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const nextRoot = rebalanceSplitNode(tabRootNode(tab), grid);
    return {
      ...s,
      tabs: s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, nextRoot) : t)),
    };
  });
}

export function detachPaneToTab(
  tabId: string,
  paneId: string,
  opts?: { insertBeforeTabId?: string },
): string | null {
  let createdId: string | null = null;
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return s;
    const root = tabRootNode(tab);
    const leaves = listLeaves(root);
    if (leaves.length <= 1) return s;
    const leaf = leaves.find((l) => l.id === paneId);
    if (!leaf) return s;
    const remainRoot = removeSplitLeaf(root, paneId);
    if (!remainRoot) return s;
    const remaining = listLeaves(remainRoot);
    const remainFocus =
      tab.split?.focusedPaneId && tab.split.focusedPaneId !== paneId && remaining.some((l) => l.id === tab.split!.focusedPaneId)
        ? tab.split.focusedPaneId
        : remaining[0]!.id;
    const existingIds = new Set(s.tabs.map((t) => t.id));
    const newId = standaloneTabIdForContent(leaf.content, existingIds);
    const spaceMeta: Partial<TabSplitFields> = tab.docHostId
      ? {
          docHostId: tab.docHostId,
          ...(tab.docSpaceId ? { docSpaceId: tab.docSpaceId } : {}),
          ...(tab.docSpaceName !== undefined ? { docSpaceName: tab.docSpaceName } : {}),
        }
      : {};
    const baseNewTab = contentToStandaloneTab(leaf.content, newId, leaf.id);
    const newTab = Object.keys(spaceMeta).length ? { ...baseNewTab, ...spaceMeta } : baseNewTab;
    createdId = newId;
    const updated = s.tabs.map((t) => (t.id === tabId ? applyRootToTab(t, remainRoot, remainFocus, null) : t));
    const tabIdx = updated.findIndex((t) => t.id === tabId);
    const insertIdx = opts?.insertBeforeTabId
      ? updated.findIndex((t) => t.id === opts.insertBeforeTabId)
      : tabIdx + 1;
    const bounded = insertIdx >= 0 ? insertIdx : updated.length;
    const nextTabs = [...updated.slice(0, bounded), newTab, ...updated.slice(bounded)];
    return {
      ...s,
      tabs: nextTabs,
      ...activationTransition(s, newId, s.selectedSpace, lookup, spacesMap),
    };
  });
  return createdId;
}

export function unsplitTabToTabs(tabId: string): void {
  set((s) => {
    const tabIdx = s.tabs.findIndex((t) => t.id === tabId);
    if (tabIdx < 0) return s;
    const tab = s.tabs[tabIdx]!;
    const leaves = tabLeaves(tab);
    if (leaves.length <= 1) return s;
    const focused = focusedLeafOfTab(tab);
    const usedIds = new Set(s.tabs.map((t) => t.id));
    usedIds.delete(tabId);
    const firstDocFields = docFieldsOfTab(tab);
    const spaceMeta: Partial<TabSplitFields> = tab.docHostId
      ? {
          docHostId: tab.docHostId,
          ...(tab.docSpaceId ? { docSpaceId: tab.docSpaceId } : {}),
          ...(tab.docSpaceName !== undefined ? { docSpaceName: tab.docSpaceName } : {}),
        }
      : {};
    const expanded: ShellTab[] = leaves.map((leaf, i) => {
      if (i === 0) {
        usedIds.add(tabId);
        const firstTab = contentToStandaloneTab(leaf.content, tabId, leaf.id);
        return Object.keys(firstDocFields).length ? { ...firstTab, ...firstDocFields } : firstTab;
      }
      const nextId = standaloneTabIdForContent(leaf.content, usedIds);
      usedIds.add(nextId);
      const nextTab = contentToStandaloneTab(leaf.content, nextId, leaf.id);
      return Object.keys(spaceMeta).length ? { ...nextTab, ...spaceMeta } : nextTab;
    });
    const focusedIdx = Math.max(0, leaves.findIndex((l) => l.id === focused.id));
    const nextActiveId = expanded[focusedIdx]?.id ?? tabId;
    const nextTabs = [...s.tabs.slice(0, tabIdx), ...expanded, ...s.tabs.slice(tabIdx + 1)];
    const scopeKey = s.selectedSpace ?? ALL_SPACES_KEY;
    logAction("ui", "ui.split.unsplit", { expandedTabs: expanded.length });
    return {
      ...s,
      tabs: nextTabs,
      active: nextActiveId,
      activeBySpace: { ...s.activeBySpace, [scopeKey]: nextActiveId },
    };
  });
}

export function mergeTabIntoSplit(
  fromTabId: string,
  toTabId: string,
  targetPaneId: string | null,
  direction: SplitDirection,
): void {
  if (fromTabId === toTabId) return;
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  set((s) => {
    const fromTab = s.tabs.find((t) => t.id === fromTabId);
    const toTab = s.tabs.find((t) => t.id === toTabId);
    if (!fromTab || !toTab) return s;
    const fromLeaves = tabLeaves(fromTab);
    const insertLeaf = fromLeaves[0];
    if (!insertLeaf) return s;

    const toRoot = tabRootNode(toTab);
    const toLeaves = listLeaves(toRoot);
    const anchorId = targetPaneId && toLeaves.some((l) => l.id === targetPaneId) ? targetPaneId : focusedLeafOfTab(toTab).id;
    const c = insertLeaf.content;
    const content = normalizeFilePane(c, c.kind === "file" ? lookup(c.agentKey)?.cwd : undefined);
    const nextToRoot = insertSplitLeaf(toRoot, anchorId, direction, { ...insertLeaf, content });
    if (nextToRoot === toRoot) return s;
    recordPaneFocus(toTabId, insertLeaf.id);

    const nextTabs: ShellTab[] = [];
    const removedIds = new Set<string>();
    for (const t of s.tabs) {
      if (t.id === fromTabId) {
        if (fromLeaves.length > 1) {
          const remainRoot = removeSplitLeaf(tabRootNode(t), insertLeaf.id);
          if (remainRoot) nextTabs.push(applyRootToTab(t, remainRoot));
          else removedIds.add(t.id);
        } else {
          removedIds.add(t.id);
        }
        continue;
      }
      if (t.id === toTabId) {
        nextTabs.push(applyRootToTab(t, nextToRoot, insertLeaf.id, null));
        continue;
      }
      nextTabs.push(t);
    }
    const baseState = removedIds.size
      ? { ...s, navHistoryBySpace: removeTabIdsFromNavHistory(s.navHistoryBySpace, removedIds) }
      : s;
    return {
      ...baseState,
      tabs: nextTabs,
      ...activationTransition(baseState, toTabId, s.selectedSpace, lookup, spacesMap),
    };
  });
}

export function hasDirtyFileLeaf(tab: ShellTab): boolean {
  const dirty = dirtyFilePanesStore.get();
  return tabLeaves(tab).some((l) => l.content.kind === "file" && Boolean(dirty[l.id]));
}

/** Closes tabs belonging to `spaceKey` (preserving unsaved dirty file leaves by detaching their `spaceKey`). */
export function closeTabsForSpace(
  spaceKey: string,
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]> = liveStore.get().spaces,
): { preservedDirtyCount: number } {
  const closed: SplitLeafNode[] = [];
  const dirtyMap = dirtyFilePanesStore.get();
  let preservedDirtyCount = 0;
  set((s) => {
    const rawTabs = closeSpaceLeaves(s.tabs, closed, { root: tabRootNode, apply: applyRootToTab }, (t, l) => {
      if (l.content.kind === "file" && dirtyMap[l.id]) return false;
      const owner = paneContentSpaceKey(l.content, lookupAgent, spacesMap);
      const synced = l.content.kind === "agent" && t.docHostId && l.content.agentKey.startsWith(`${t.docHostId}/hc:`);
      return (synced || !owner ? tabSpaceKey(t, lookupAgent, spacesMap) : owner) === spaceKey;
    });
    const detachedRes = detachDirtySpaceLeaves(
      rawTabs,
      dirtyMap,
      { root: tabRootNode, apply: applyRootToTab },
      (t, l) => (paneContentSpaceKey(l.content, lookupAgent, spacesMap) ?? tabSpaceKey(t, lookupAgent, spacesMap)) === spaceKey,
    );
    preservedDirtyCount = detachedRes.preservedDirtyCount;
    const tabs = detachedRes.tabs;
    const live = new Set(tabs.map((t) => t.id));
    const removedIds = new Set(s.tabs.filter((t) => !live.has(t.id)).map((t) => t.id));
    for (const rid of removedIds) focusHistoryByTab.delete(rid);
    const selectedSpace = s.selectedSpace === spaceKey ? null : s.selectedSpace;
    const nextBySpace = { ...s.activeBySpace };
    delete nextBySpace[spaceKey];
    for (const [key, id] of Object.entries(nextBySpace)) if (id && removedIds.has(id)) nextBySpace[key] = null;
    const nextPanelBySpace = { ...(s.panelBySpace ?? {}) };
    delete nextPanelBySpace[spaceKey];
    const nextNavHistory = removeTabIdsFromNavHistory(s.navHistoryBySpace, removedIds);
    delete nextNavHistory[spaceKey];
    const nextPeekReturn = { ...(s.peekReturnByTab ?? {}) };
    for (const rid of removedIds) delete nextPeekReturn[rid];
    const activeStillThere = s.active && tabs.some((t) => t.id === s.active);
    const preservedDirtyTab = preservedDirtyCount > 0 ? tabs.find((t) => isDetachedDirtyFileTab(t, dirtyMap)) : undefined;
    const active = activeStillThere
      ? s.active
      : (preservedDirtyTab?.id ?? activeTabIdForSpace({ tabs, active: null, selectedSpace, activeBySpace: nextBySpace }, lookupAgent, spacesMap));
    return { ...s, tabs, active, selectedSpace, activeBySpace: nextBySpace, panelBySpace: nextPanelBySpace, navHistoryBySpace: nextNavHistory, peekReturnByTab: nextPeekReturn };
  });
  noteClosedLeaves(closed, false);
  flushShellPersistenceNow();
  void flushWorkspaceStateNow();
  return { preservedDirtyCount };
}

export function rebindFileTabToAgent(tabId: string, leafId: string, nextAgent: Pick<Agent, "key" | "deviceId" | "where" | "cwd">): void {
  const nextSpace = spaceKeyFromAgent(nextAgent);
  const patch = { agentKey: nextAgent.key, ...(nextSpace ? { spaceKey: nextSpace } : {}) };
  set((s) => ({
    ...s,
    tabs: s.tabs.map((t) => (t.id !== tabId ? t : { ...t, ...(t.kind === "file" ? patch : {}), ...(t.split ? { split: { ...t.split, root: updateLeafContent(t.split.root, leafId, (c) => (c.kind === "file" ? { ...c, ...patch } : c)) } } : {}) })),
    ...(nextSpace ? { selectedSpace: nextSpace } : {}), active: tabId, activeBySpace: { ...s.activeBySpace, [nextSpace ?? s.selectedSpace ?? ALL_SPACES_KEY]: tabId },
  }));
}

export function setActiveTab(id: string, opts?: { trigger?: "click" | "shortcut" | "palette" | "user" }): void {
  const lookup = makeLiveAgentLookup();
  const spacesMap = liveStore.get().spaces;
  set((s) => {
    const target = s.tabs.find((t) => t.id === id);
    if (target && isTabHiddenBySpaceClose(target, tabLeaves(target), lookup, spacesMap, dirtyFilePanesStore.get())) return s;
    const tabSp = target ? tabSpaceKey(target, lookup, spacesMap) : null;
    const nextSpace = hasNonEmptySpaceName(tabSp) ? tabSp : s.selectedSpace;
    let nextBySpace = s.activeBySpace;
    if (nextSpace !== s.selectedSpace) {
      const prevScope = s.selectedSpace ?? ALL_SPACES_KEY;
      const prevVisible = visibleTabsForSpace(s.tabs, s.selectedSpace, lookup, spacesMap);
      const prevActive = s.active && prevVisible.some((t) => t.id === s.active) ? s.active : prevVisible[0]?.id ?? null;
      nextBySpace = { ...s.activeBySpace, [prevScope]: prevActive };
    }
    const panelPatch = spacePanelTransition(s, nextSpace);
    if (s.active !== id && target) {
      logAction("ui", "ui.tab.switch", {
        kind: target.kind,
        spaceChanged: nextSpace !== s.selectedSpace,
        splitPanes: tabLeaves(target).length,
        totalTabs: s.tabs.length,
        trigger: opts?.trigger ?? "user",
      });
    }
    return {
      ...s,
      workbenchMode: "work",
      selectedSpace: nextSpace,
      ...activationTransition(s, id, nextSpace, lookup, spacesMap, { baseActiveBySpace: nextBySpace }),
      ...panelPatch,
    };
  });
  if (!isOutboundUiStateSyncSuppressed()) {
    const after = shellStore.get();
    const target = after.tabs.find((t) => t.id === id);
    const focused = target ? focusedLeafOfTab(target) : null;
    if (focused?.content.kind === "agent") {
      recordLocalFocusPosition({
        workbenchMode: "work",
        selectedAgentKey: focused.content.agentKey,
        selectedSpaceKey: after.selectedSpace,
      });
    }
  }
}

/** Moves the active tab by `step` (wraps around within `visibleTabs`, or all tabs if omitted). */
export function cycleTab(step: 1 | -1, visibleTabs?: ShellTab[]): void {
  const s = shellStore.get();
  const list = visibleTabs && visibleTabs.length ? visibleTabs : s.tabs;
  if (!list.length) return;
  const i = Math.max(0, list.findIndex((t) => t.id === s.active));
  const target = list[(i + step + list.length) % list.length]!;
  if (s.active !== target.id) {
    logAction("ui", "ui.tab.switch", {
      kind: target.kind,
      spaceChanged: false,
      splitPanes: tabLeaves(target).length,
      totalTabs: s.tabs.length,
      trigger: "shortcut",
    });
  }
  set({
    ...activationTransition(s, target.id, s.selectedSpace, makeLiveAgentLookup(), liveStore.get().spaces),
  });
}

/** Shows the panel at `id`, or hides it when `id` is already showing. */
export function togglePanel(id: PanelId): void {
  set((s) => {
    const nextPanel = s.panel === id ? null : id;
    const scope = s.selectedSpace ?? ALL_SPACES_KEY;
    return {
      ...s,
      panel: nextPanel,
      panelBySpace: prunePanelBySpace({ ...(s.panelBySpace ?? {}), [scope]: nextPanel }, new Set([scope])),
    };
  });
}

export function showPanel(id: PanelId | null): void {
  set((s) => {
    const scope = s.selectedSpace ?? ALL_SPACES_KEY;
    return {
      ...s,
      panel: id,
      ...(id !== "subagent"
        ? { panelBySpace: prunePanelBySpace({ ...(s.panelBySpace ?? {}), [scope]: id }, new Set([scope])) }
        : {}),
    };
  });
}

export function openSubagentAside(agentKey: string, sub: SubSession, trail: SubSession[]): void {
  set({ subagentAside: { agentKey, sub, trail }, panel: "subagent" });
}

export function setPanelWidth(px: number): void {
  set({ panelWidth: clampPanel(px) });
}

export function openSettingsFrame(section: FrameSection = "look", subTab: string | null = null): void {
  set({ settings: section, settingsSubTab: subTab, palette: false });
}

export function closeSettingsFrame(): void {
  set({ settings: null, settingsSubTab: null });
}

export function setPalette(open: false | "command" | "jump"): void {
  if (open) logAction("ui", "ui.palette", { mode: open });
  set({ palette: open });
}

export function setPeek(agentKey: string | null): void {
  set({ peek: agentKey });
}

const BROWSER_HUB_DISMISS_DEBOUNCE_MS = 260;
const BROWSER_HUB_ESCAPE_GUARD_MS = 80;
let lastBrowserHubDismissAt = 0;
let lastBrowserHubEscapeKeydownAt = 0;
let lastBrowserHubPointerDownAt = 0;

if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key === "Escape") {
        lastBrowserHubEscapeKeydownAt = Date.now();
      }
    },
    true,
  );
  window.addEventListener(
    "pointerdown",
    () => {
      lastBrowserHubPointerDownAt = Date.now();
      lastBrowserHubEscapeKeydownAt = 0;
    },
    true,
  );
}

export function openAssistantInlineBrowser(target: AssistantInlineBrowserTarget): void {
  logAction("ui", "ui.assistantInlineBrowser", { open: true, kind: target.kind });
  set({ assistantInlineBrowser: target, browserHubOpen: false, palette: false });
}

export function closeAssistantInlineBrowser(): void {
  set((s) => (s.assistantInlineBrowser ? { ...s, assistantInlineBrowser: null } : s));
}

export function updateAssistantInlineBrowser(
  patch: Partial<{ url: string; title: string; webId: string; portalId: string }>,
): void {
  set((s) => {
    const cur = s.assistantInlineBrowser;
    if (!cur) return s;
    if (cur.kind === "native-browser") {
      return {
        ...s,
        assistantInlineBrowser: {
          ...cur,
          ...(patch.url !== undefined ? { url: patch.url } : {}),
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.webId !== undefined ? { webId: patch.webId } : {}),
        },
      };
    }
    if (cur.kind === "portal") {
      return {
        ...s,
        assistantInlineBrowser: {
          ...cur,
          ...(patch.portalId !== undefined ? { portalId: patch.portalId } : {}),
          ...(patch.title !== undefined ? { title: patch.title } : {}),
        },
      };
    }
    return {
      ...s,
      assistantInlineBrowser: {
        ...cur,
        ...(patch.portalId !== undefined ? { portalId: patch.portalId } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
      },
    };
  });
}

export function openBrowserHub(): void {
  lastBrowserHubDismissAt = 0;
  logAction("ui", "ui.browserHub", { open: true });
  set({ browserHubOpen: true, palette: false });
}

export function closeBrowserHub(
  reason: "explicit" | "dismiss" | "escape" | "pointerdown-outside" = "dismiss",
): void {
  let closed = false;
  set((s) => {
    if (!s.browserHubOpen) return s;
    closed = true;
    return { ...s, browserHubOpen: false };
  });
  if (closed) {
    const now = Date.now();
    const closedViaEscapeKey =
      reason === "escape" ||
      (reason === "dismiss" &&
        lastBrowserHubEscapeKeydownAt > 0 &&
        now - lastBrowserHubEscapeKeydownAt <= BROWSER_HUB_ESCAPE_GUARD_MS &&
        lastBrowserHubEscapeKeydownAt >= lastBrowserHubPointerDownAt);
    const isPointerOutside =
      reason === "pointerdown-outside" || (reason === "dismiss" && !closedViaEscapeKey);
    lastBrowserHubDismissAt = isPointerOutside ? now : 0;
    if (closedViaEscapeKey) lastBrowserHubEscapeKeydownAt = 0;
    logAction("ui", "ui.browserHub", {
      open: false,
      reason: closedViaEscapeKey ? "escape" : reason,
    });
  } else if (reason === "explicit" || reason === "escape") {
    lastBrowserHubDismissAt = 0;
  }
}

export function toggleBrowserHub(): void {
  const now = Date.now();
  // When the Hub modal just closed via Radix pointerdown-outside (e.g. clicking the topbar
  // "浏览器" button while the Hub was open), absorb the trailing click so 1 click cleanly
  // closes the Hub instead of immediately re-opening it.
  if (
    !shellStore.get().browserHubOpen &&
    lastBrowserHubDismissAt > 0 &&
    now - lastBrowserHubDismissAt < BROWSER_HUB_DISMISS_DEBOUNCE_MS
  ) {
    lastBrowserHubDismissAt = 0;
    return;
  }
  set((s) => {
    const next = !s.browserHubOpen;
    if (next) lastBrowserHubDismissAt = 0;
    logAction("ui", "ui.browserHub", { open: next });
    return { ...s, browserHubOpen: next, ...(next ? { palette: false } : {}) };
  });
}

export function resetBrowserHubDismissGuardForTest(): void {
  lastBrowserHubDismissAt = 0;
  lastBrowserHubEscapeKeydownAt = 0;
  lastBrowserHubPointerDownAt = 0;
}

export function openRecoveryModal(seed?: RecoveryModalSeed): void {
  logAction("ui", "ui.recoveryModal", { open: true, source: seed?.source ?? "topbar" });
  set({ recoveryOpen: true, recoverySeed: seed ?? null, palette: false, browserHubOpen: false });
}

export function closeRecoveryModal(): void {
  set((s) => (s.recoveryOpen || s.recoverySeed ? { ...s, recoveryOpen: false, recoverySeed: null } : s));
}

/** Renames a tab (empty string clears custom name back to numbered label). */
export function renameShellTab(tabId: string, name: string): void {
  const clean = name.trim();
  set((s) => {
    let changed = false;
    const tabs = s.tabs.map((t) => {
      if (t.id !== tabId) return t;
      if ((t.docTabName ?? "") === clean) return t;
      changed = true;
      return { ...t, docTabName: clean };
    });
    return changed ? { ...s, tabs } : s;
  });
}

function sameHerdrSplitShape(a: SplitNode | null, b: SplitNode | null): boolean {
  if (!a || !b) return a === b;
  if (a.type !== b.type) return false;
  if (a.type === "leaf" && b.type === "leaf") {
    return (
      a.id === b.id &&
      Math.abs(a.weight - b.weight) < 1e-3 &&
      a.content.kind === "agent" &&
      b.content.kind === "agent" &&
      a.content.agentKey === b.content.agentKey
    );
  }
  if (a.type === "split" && b.type === "split") {
    if (a.axis !== b.axis || a.children.length !== b.children.length || Math.abs(a.weight - b.weight) >= 1e-3) {
      return false;
    }
    return a.children.every((ch, i) => sameHerdrSplitShape(ch, b.children[i]!));
  }
  return false;
}

function resolveDocSpaceName(
  space: Pick<HerdrDoc["spaces"][number], "id" | "name" | "folder">,
  convertedLeaves: readonly SplitLeafNode[],
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined,
  hostSpaces?: readonly Pick<SpaceInfo, "id" | "name" | "folder">[],
  prevSpaceName?: string,
): string {
  const direct = space.name?.trim();
  if (direct) return direct;
  const metaName = hostSpaces?.find((sp) => sp.id === space.id)?.name?.trim();
  if (metaName) return metaName;
  for (const leaf of convertedLeaves) {
    if (leaf.content.kind !== "agent") continue;
    const a = lookupAgent(leaf.content.agentKey);
    const sp = a ? spaceNameFromWhere(a.where) : "";
    if (sp) return sp;
  }
  const base = (space.folder ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop()?.trim();
  return base || prevSpaceName?.trim() || "";
}

/**
 * Updates `docSpaceName`, `selectedSpace`, and per-space state maps cleanly when a Space is renamed.
 */
export function renameSpaceInShellStore(
  hostId: string,
  spaceId: string | undefined,
  oldName: string,
  newName: string,
): void {
  const cleanHost = hostId.trim();
  const cleanOld = oldName.trim();
  const cleanNew = newName.trim();
  if (!cleanHost || !cleanNew) return;
  const oldKey = `${cleanHost}\u0000${cleanOld}`;
  const newKey = `${cleanHost}\u0000${cleanNew}`;
  set((s) => {
    let changed = false;
    const updateLeafSpaceKey = (node: SplitNode): { node: SplitNode; touched: boolean } => {
      if (node.type === "leaf") {
        if (node.content.kind !== "agent" && node.content.spaceKey === oldKey && oldKey !== newKey) {
          return { node: { ...node, content: { ...node.content, spaceKey: newKey } }, touched: true };
        }
        return { node, touched: false };
      }
      let anyTouched = false;
      const children = node.children.map((ch) => {
        const res = updateLeafSpaceKey(ch);
        if (res.touched) anyTouched = true;
        return res.node;
      });
      return anyTouched ? { node: { ...node, children }, touched: true } : { node, touched: false };
    };

    const nextTabs = s.tabs.map((t) => {
      let next = t;
      let tabTouched = false;
      const matchesDocSpace =
        Boolean(spaceId && t.docHostId === cleanHost && t.docSpaceId === spaceId) ||
        Boolean(t.docHostId === cleanHost && t.docSpaceName === cleanOld);
      if (matchesDocSpace && next.docSpaceName !== cleanNew) {
        next = { ...next, docSpaceName: cleanNew };
        tabTouched = true;
      }
      if (oldKey !== newKey) {
        if (next.kind !== "agent" && next.spaceKey === oldKey) {
          next = { ...next, spaceKey: newKey };
          tabTouched = true;
        }
        if (next.split) {
          const walked = updateLeafSpaceKey(next.split.root);
          if (walked.touched) {
            next = { ...next, split: { ...next.split, root: walked.node } };
            tabTouched = true;
          }
        }
      }
      if (tabTouched) changed = true;
      return next;
    });

    let selectedSpace = s.selectedSpace;
    let activeBySpace = s.activeBySpace;
    let panelBySpace = s.panelBySpace;
    let navHistoryBySpace = s.navHistoryBySpace;

    if (cleanOld && oldKey !== newKey) {
      if (s.selectedSpace === oldKey) {
        selectedSpace = newKey;
        changed = true;
      }
      if (Object.hasOwn(s.activeBySpace, oldKey)) {
        activeBySpace = { ...s.activeBySpace, [newKey]: s.activeBySpace[oldKey] ?? null };
        delete activeBySpace[oldKey];
        changed = true;
      }
      if (s.panelBySpace && Object.hasOwn(s.panelBySpace, oldKey)) {
        panelBySpace = { ...s.panelBySpace, [newKey]: s.panelBySpace[oldKey] ?? null };
        delete panelBySpace[oldKey];
        changed = true;
      }
      if (s.navHistoryBySpace && Object.hasOwn(s.navHistoryBySpace, oldKey)) {
        const merged = [...(s.navHistoryBySpace[newKey] ?? []), ...s.navHistoryBySpace[oldKey]!];
        navHistoryBySpace = { ...s.navHistoryBySpace, [newKey]: merged.slice(-MAX_SPACE_NAV_HISTORY) };
        delete navHistoryBySpace[oldKey];
        changed = true;
      }
    }

    return changed
      ? {
          ...s,
          tabs: nextTabs,
          selectedSpace,
          activeBySpace,
          ...(panelBySpace ? { panelBySpace } : {}),
          ...(navHistoryBySpace ? { navHistoryBySpace } : {}),
        }
      : s;
  });
}

/**
 * Updates `docSpaceName` on synced tabs when `spaces.list` resolves dynamically computed names
 * for unnamed spaces (`space.name === ""` in `herdr-app` docs).
 */
export function refreshHostDocSpaceNames(
  hostId: string,
  hostSpaces: readonly Pick<SpaceInfo, "id" | "name">[],
): void {
  if (!hostSpaces.length) return;
  const byId = new Map(hostSpaces.filter((s) => s.id && s.name?.trim()).map((s) => [s.id, s.name.trim()] as const));
  if (!byId.size) return;
  set((s) => {
    let changed = false;
    const tabs = s.tabs.map((t) => {
      if (t.docHostId !== hostId || !t.docSpaceId) return t;
      const nextName = byId.get(t.docSpaceId);
      if (!nextName || t.docSpaceName === nextName) return t;
      changed = true;
      return { ...t, docSpaceName: nextName };
    });
    return changed ? { ...s, tabs } : s;
  });
}

/**
 * Reconciles a host's `"herdr-app"` shared layout document into `shellStore.tabs`,
 * preserving Pocket-only tabs/panes (`file`/`diff`/`web`), private per-tab focus/zoom,
 * and deduplicating any standalone `a:${agentKey}` tabs already present in the doc.
 */
export function reconcileHostHerdrDoc(
  hostId: string,
  doc: HerdrDoc,
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined = makeLiveAgentLookup(),
  hostSpaces?: readonly Pick<SpaceInfo, "id" | "name" | "folder">[],
  protectedAgentKeys?: ReadonlySet<string>,
): void {
  if (!doc || !Array.isArray(doc.spaces)) return;
  set((s) => {
    const prevByDocTabKey = new Map<string, ShellTab>();
    const standaloneByAgentKey = new Map<string, ShellTab>();
    for (const t of s.tabs) {
      if (t.docHostId === hostId && t.docSpaceId && t.docTabId) {
        prevByDocTabKey.set(`${t.docSpaceId}\u0000${t.docTabId}`, t);
      } else if (!t.docHostId && t.kind === "agent" && !t.split && t.agentKey.startsWith(`${hostId}/hc:`)) {
        standaloneByAgentKey.set(t.agentKey, t);
      }
    }

    const reconciledHostTabs: ShellTab[] = [];
    const idRemap = new Map<string, string>();
    const absorbedStandaloneIds = new Set<string>();
    const retainedMixed = new Set<string>();

    for (const space of doc.spaces) {
      if (!space || typeof space !== "object" || !space.id) continue;
      if (isSpaceDeleted(hostId, space.id, space.name)) continue;
      for (const docTab of space.tabs ?? []) {
        if (!docTab || typeof docTab !== "object" || !docTab.id) continue;
        const canonicalId = syncedHerdrTabId(hostId, space.id, docTab.id);
        const docKey = `${space.id}\u0000${docTab.id}`;
        const prev = prevByDocTabKey.get(docKey) ?? s.tabs.find((t) => t.id === canonicalId);
        const converted = herdrRootToSplitNode(hostId, docTab.root, prev ? tabRootNode(prev) : undefined);
        if (!converted) continue;

        const convertedLeaves = listLeaves(converted);
        const resolvedSpaceName = resolveDocSpaceName(space, convertedLeaves, lookupAgent, hostSpaces, prev?.docSpaceName);
        if (isSpaceDeleted(hostId, space.id, resolvedSpaceName)) continue;

        let absorbedFocusLeafId: string | null = null;
        let absorbedMountKey: string | undefined;
        for (const leaf of convertedLeaves) {
          if (leaf.content.kind !== "agent") continue;
          const standalone = standaloneByAgentKey.get(leaf.content.agentKey);
          if (standalone) {
            absorbedStandaloneIds.add(standalone.id);
            idRemap.set(standalone.id, canonicalId);
            absorbedMountKey = absorbedMountKey ?? standalone.mountKey ?? standalone.id;
            if (s.active === standalone.id) absorbedFocusLeafId = leaf.id;
            if (!prev && standalone.kind === "agent" && standalone.mode) {
              leaf.content = { ...leaf.content, mode: standalone.mode };
            }
          }
        }
        const resolvedMountKey =
          prev?.mountKey ??
          (prev && prev.id !== canonicalId ? prev.id : undefined) ??
          absorbedMountKey;
        const docFields: TabSplitFields = {
          ...(resolvedMountKey && resolvedMountKey !== canonicalId ? { mountKey: resolvedMountKey } : {}),
          docHostId: hostId,
          docSpaceId: space.id,
          docSpaceName: resolvedSpaceName,
          docTabId: docTab.id,
          docTabName: docTab.name ?? "",
        };

        // Preserve mixed Pocket-only panes (`file`/`diff`/`web`) inside this tab if the hc skeleton hasn't changed.
        if (prev) {
          const prevLeaves = tabLeaves(prev);
          const hasPocketOnlyPane = prevLeaves.some((l) => l.content.kind !== "agent");
          if (hasPocketOnlyPane) {
            const prevHcProjection = splitNodeToHerdrRoot(hostId, tabRootNode(prev), docTab.root);
            const prevProjectedSplit = herdrRootToSplitNode(hostId, prevHcProjection, tabRootNode(prev));
            if (sameHerdrSplitShape(prevProjectedSplit, converted)) {
              retainedMixed.add(prev.id);
              reconciledHostTabs.push({ ...prev, id: canonicalId, ...docFields });
              if (prev.id !== canonicalId) idRemap.set(prev.id, canonicalId);
              continue;
            }
          }
        }

        const baseTab: ShellTab =
          converted.type === "leaf" && converted.content.kind === "agent"
            ? {
                id: canonicalId,
                kind: "agent",
                agentKey: converted.content.agentKey,
                ...(converted.content.mode ? { mode: converted.content.mode } : {}),
                primaryPaneId: converted.id,
                ...docFields,
              }
            : {
                id: canonicalId,
                kind: "agent",
                agentKey:
                  convertedLeaves[0]?.content.kind === "agent"
                    ? convertedLeaves[0].content.agentKey
                    : makeFallbackAgentKey(hostId, docTab.id),
                mode: "term",
                ...docFields,
                split: {
                  root: converted,
                  focusedPaneId:
                    prev?.split?.focusedPaneId && convertedLeaves.some((l) => l.id === prev.split!.focusedPaneId)
                      ? prev.split.focusedPaneId
                      : (absorbedFocusLeafId ?? convertedLeaves[0]!.id),
                  ...(prev?.split?.zoomedPaneId && convertedLeaves.some((l) => l.id === prev.split!.zoomedPaneId)
                    ? { zoomedPaneId: prev.split.zoomedPaneId }
                    : {}),
                },
              };

        if (prev && prev.id !== canonicalId) idRemap.set(prev.id, canonicalId);
        reconciledHostTabs.push(baseTab);
      }
    }

    const reconciledAgentKeys = new Set<string>();
    for (const rt of reconciledHostTabs) {
      for (const leaf of tabLeaves(rt)) {
        if (leaf.content.kind === "agent") reconciledAgentKeys.add(leaf.content.agentKey);
      }
    }
    let insertAt = -1;
    const otherTabs: ShellTab[] = [];
    for (let i = 0; i < s.tabs.length; i++) {
      const t = s.tabs[i]!;
      const belongsHere = t.docHostId === hostId || absorbedStandaloneIds.has(t.id);
      if (belongsHere) {
        if (insertAt < 0) insertAt = otherTabs.length;
        if (t.docHostId === hostId && !retainedMixed.has(t.id) && !isSpaceDeleted(hostId, t.docSpaceId, t.docSpaceName)) {
          const keepPending = tabLeaves(t).some(
            (l) => l.content.kind === "agent" && !reconciledAgentKeys.has(l.content.agentKey) && (l.content.agentKey.includes("/pending:") || Boolean(protectedAgentKeys?.has(l.content.agentKey))),
          );
          if (keepPending) { reconciledHostTabs.push(t); continue; }
          const local = retainLocalPanes(t, hostId, { root: tabRootNode, apply: applyRootToTab });
          if (local) otherTabs.push(local);
        }
      } else if (!t.docHostId || !isSpaceDeleted(t.docHostId, t.docSpaceId, t.docSpaceName)) {
        otherTabs.push(t);
      }
    }
    const rawNextTabs =
      insertAt < 0
        ? [...reconciledHostTabs, ...otherTabs]
        : [...otherTabs.slice(0, insertAt), ...reconciledHostTabs, ...otherTabs.slice(insertAt)];
    const dedupedNext = dedupeFileTabs(rawNextTabs, { root: tabRootNode, apply: applyRootToTab }, { lookupCwd: (k) => lookupAgent(k)?.cwd, localHostId: localHostIdStore.get() });
    const nextTabs = dedupedNext.tabs;
    for (const [oldId, keptId] of dedupedNext.remap) idRemap.set(oldId, keptId);

    const remapId = (id: string | null | undefined): string | null => {
      if (!id) return null;
      const mapped = idRemap.get(id) ?? id;
      return nextTabs.some((t) => t.id === mapped) ? mapped : null;
    };

    const mergedSpacesMap = hostSpaces
      ? { ...liveStore.get().spaces, [hostId]: hostSpaces }
      : liveStore.get().spaces;
    const dirtyMap = dirtyFilePanesStore.get();
    const visibleNext = visibleTabsForSpace(nextTabs, s.selectedSpace, lookupAgent, mergedSpacesMap);
    const remappedActive = remapId(s.active);
    const activeIsDetachedDirty = Boolean(remappedActive && isDetachedDirtyFileTab(nextTabs.find((t) => t.id === remappedActive), dirtyMap));
    const nextActive =
      (remappedActive && (!s.selectedSpace || activeIsDetachedDirty || visibleNext.some((t) => t.id === remappedActive))
        ? remappedActive
        : null) ??
      visibleNext[0]?.id ??
      nextTabs.find((t) => isDetachedDirtyFileTab(t, dirtyMap))?.id ??
      null;
    const nextBySpace: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(s.activeBySpace)) {
      nextBySpace[k] = remapId(v);
    }
    const nextNavHistory: Record<string, string[]> = {};
    for (const [k, list] of Object.entries(s.navHistoryBySpace ?? {})) {
      const mappedList: string[] = [];
      for (const rawId of list) {
        const mapped = remapId(rawId);
        if (mapped && mappedList[mappedList.length - 1] !== mapped) {
          mappedList.push(mapped);
        }
      }
      if (mappedList.length > 0) nextNavHistory[k] = mappedList.slice(-MAX_SPACE_NAV_HISTORY);
    }
    const nextPeekReturn: Record<string, string> = {};
    for (const [tabId, agentKey] of Object.entries(s.peekReturnByTab ?? {})) {
      const mapped = remapId(tabId);
      if (mapped) nextPeekReturn[mapped] = agentKey;
    }

    if (
      JSON.stringify(nextTabs) === JSON.stringify(s.tabs) &&
      nextActive === s.active &&
      JSON.stringify(nextBySpace) === JSON.stringify(s.activeBySpace) &&
      JSON.stringify(nextNavHistory) === JSON.stringify(s.navHistoryBySpace ?? {}) &&
      JSON.stringify(nextPeekReturn) === JSON.stringify(s.peekReturnByTab ?? {})
    ) {
      return s;
    }

    return {
      ...s,
      tabs: nextTabs,
      active: nextActive,
      activeBySpace: nextBySpace,
      navHistoryBySpace: nextNavHistory,
      peekReturnByTab: nextPeekReturn,
    };
  });
}

function makeFallbackAgentKey(hostId: string, docTabId: string): string { return `${hostId}/hc:${docTabId}`; }
queueMicrotask(() => { const run = () => { const localHostId = localHostIdStore.get(); if (!localHostId) return; const s = shellStore.get(); const { tabs, remap } = dedupeFileTabs(s.tabs, { root: tabRootNode, apply: applyRootToTab }, { localHostId }); if (tabs !== s.tabs) set(remapShellIds(s, tabs, remap)); }; run(); localHostIdStore.subscribe(run); });
export { stableSplitLeafKeys } from "./fileTabDedupe";
