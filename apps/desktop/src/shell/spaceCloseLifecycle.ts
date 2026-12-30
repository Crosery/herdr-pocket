/**
 * Non-blocking desktop & H5 space-close lifecycle controller.
 *
 * Guarantees:
 * - Confirm dismisses the modal on the same event tick and yields focus to a surviving space
 *   without locking the workbench or waiting on host RPC completion.
 * - Never writes deletion tombstones before host confirmation; failures and timeouts keep the
 *   target recoverable in place without stealing focus or fabricating success.
 * - Pins close/retry/settlement operations to `(deviceId, spaceId)` so a newly created same-name
 *   space on the same host (or another host) is never cleared, defocused, tombstoned, or retried.
 */
import type { Agent, SpaceInfo } from "@herdr-pocket/protocol";
import { markSpaceDeleted } from "../lib/deletionTombstones";
import { refreshHostSpaces, rpcCall } from "../lib/relay";
import { removeSpaceFromGroup, spaceGroupsStore } from "../lib/spaceGroupsStore";
import { agentSpace, liveStore, settingsStore } from "../lib/store";
import { recordLocalFocusPosition, syncedUiStateStore } from "../lib/uiStateSync";
import { flushWorkspaceStateNow } from "../lib/workspacePersist";
import { dirtyFilePanesStore } from "./dirtyFilePanes";
import { pullHostDocNow } from "./herdrDocSync";
import {
  clearSpaceCloseStoreForTest, clearUnverifiedCloseLock, dismissSpaceCloseEntry, evaluateDesktopSpaceCloseScope,
  findPendingSpaceCloseLock, findSpaceCloseEntry, isSpaceCloseMenuBlocked, isSpaceClosing, isUnverifiedCloseError,
  matchDesktopAgentSpaces, parseVerifiedDesktopSpacesList, resolveDesktopAgentSpace, resolveSpaceCloseEntry,
  setSpaceCloseEntry, spaceCloseEntryKey, spaceCloseStore,
  type DesktopSpaceCloseTarget, type DesktopSpaceCloseVerdict, type SpaceCloseEntry, type SpaceClosePhase,
} from "./spaceCloseState";
import {
  closeTab, closeTabsForSpace, flushShellPersistenceNow, hasDirtyFileLeaf, setSelectedSpace,
  shellStore, tabLeaves, tabSpaceKey, type AgentSpaceRef, type ShellTab,
} from "./shellStore";
import type { SidebarSpace } from "./spaceSync";

export {
  dismissSpaceCloseEntry, findPendingSpaceCloseLock, findSpaceCloseEntry, isSpaceCloseMenuBlocked, isSpaceClosing,
  isUnverifiedCloseError, matchDesktopAgentSpaces, parseVerifiedDesktopSpacesList, spaceCloseEntryKey, spaceCloseStore,
  type DesktopSpaceCloseTarget, type DesktopSpaceCloseVerdict, type SpaceCloseEntry, type SpaceClosePhase,
};

const VERIFY_SPACES_TIMEOUT_MS = 8_000;
let nextAttemptId = 0;

export function countDirtyFilesInSpace(
  target: Pick<SidebarSpace, "id" | "deviceId" | "spaceId" | "name">,
  tabs: readonly ShellTab[],
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
): number {
  const dirtyMap = dirtyFilePanesStore.get();
  let count = 0;
  for (const tab of tabs) {
    if (tab.docHostId === target.deviceId && tab.docSpaceId && target.spaceId && tab.docSpaceId !== target.spaceId) {
      continue;
    }
    const belongs = tabSpaceKey(tab, lookupAgent, spacesMap) === target.id;
    for (const leaf of tabLeaves(tab)) {
      if (leaf.content.kind !== "file" || !dirtyMap[leaf.id]) continue;
      if (leaf.content.spaceKey === target.id || (leaf.content.spaceKey === undefined && belongs)) {
        count += 1;
      }
    }
  }
  return count;
}

function collectDocTabAgentKeysForSpace(
  target: Pick<DesktopSpaceCloseTarget, "deviceId" | "spaceId">,
  tabs: readonly ShellTab[],
): Set<string> {
  const out = new Set<string>();
  if (!target.spaceId) return out;
  for (const tab of tabs) {
    if (tab.docHostId !== target.deviceId || tab.docSpaceId !== target.spaceId) continue;
    for (const leaf of tabLeaves(tab)) {
      if (leaf.content.kind === "agent" && leaf.content.agentKey) out.add(leaf.content.agentKey);
    }
  }
  return out;
}

export function evaluateSpaceCloseTarget(
  target: DesktopSpaceCloseTarget,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name" | "terminals">[] | undefined>,
  agentsMap: Record<string, readonly Agent[] | undefined>,
  tabs: readonly ShellTab[],
): DesktopSpaceCloseVerdict {
  return evaluateDesktopSpaceCloseScope(target, spacesMap, agentsMap, collectDocTabAgentKeysForSpace(target, tabs));
}

export function prepareSpaceCloseTarget(
  space: SidebarSpace,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name" | "terminals">[] | undefined>,
  agentsMap: Record<string, readonly Agent[] | undefined>,
  tabs: readonly ShellTab[],
): DesktopSpaceCloseTarget {
  const verdict = evaluateSpaceCloseTarget(space, spacesMap, agentsMap, tabs);
  return {
    ...space,
    ...(verdict.resolvedSpaceId && !space.spaceId ? { spaceId: verdict.resolvedSpaceId } : {}),
    count: verdict.totalCount,
    expectedAgentKeys: verdict.agentKeys,
    openedAtHasSpaces: Array.isArray(spacesMap[space.deviceId]),
  };
}

export function isSpaceCloseConfirmDisabled(
  target: DesktopSpaceCloseTarget,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name" | "terminals">[] | undefined>,
  agentsMap: Record<string, readonly Agent[] | undefined>,
  tabs: readonly ShellTab[],
): boolean {
  if (findPendingSpaceCloseLock(target)) return true;
  const status = evaluateSpaceCloseTarget(target, spacesMap, agentsMap, tabs).status;
  return status === "identity_changed" || status === "ambiguous" || status === "unknown";
}

export function describeSpaceCloseDialog(
  target: DesktopSpaceCloseTarget,
  tabs: readonly ShellTab[],
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name" | "terminals">[]>,
  agentsMap?: Record<string, readonly Agent[] | undefined>,
): string {
  const verdict = evaluateSpaceCloseTarget(target, spacesMap, agentsMap ?? liveStore.get().agents, tabs);
  if (verdict.status === "identity_changed" || verdict.status === "ambiguous" || verdict.status === "unknown") {
    return verdict.reason ?? "空间状态已变化，请刷新后再试。";
  }
  const dirtyCount = countDirtyFilesInSpace(target, tabs, lookupAgent, spacesMap);
  const runningCount = Math.max(0, verdict.totalCount);
  const changedPrefix = verdict.status === "grew" ? "空间内容已变化：" : "";
  const reconfirmSuffix = verdict.status === "grew" ? "请核对后再次点击确认。" : "";
  if (runningCount === 0 && dirtyCount === 0 && verdict.status === "ready") {
    return "仅从工作台移除这个空空间，不会删除磁盘上的任何文件夹或代码文件。";
  }
  const parts: string[] = [];
  if (runningCount > 0) {
    parts.push(`${changedPrefix}将关闭这个空间并结束其中 ${runningCount} 个运行中的终端或会话`);
  } else {
    parts.push(`${changedPrefix}仅从工作台移除这个空空间`);
  }
  if (dirtyCount > 0) {
    parts.push(`${dirtyCount} 个未保存的文件编辑会原样保留（不会自动保存或丢弃）`);
  }
  parts.push("磁盘上的文件夹与代码文件不会被删除");
  return `${parts.join("；")}。${reconfirmSuffix}`;
}

function setEntry(entry: SpaceCloseEntry): void {
  setSpaceCloseEntry(entry);
}

function isPinnedSpacePresent(
  spaces: readonly SpaceInfo[] | undefined,
  spaceId: string | undefined,
  spaceName: string,
): boolean {
  if (!Array.isArray(spaces) || spaces.length === 0) return false;
  if (spaceId) return spaces.some((sp) => sp && sp.id === spaceId);
  const cleanName = spaceName.trim();
  return Boolean(cleanName && spaces.some((sp) => sp && sp.name.trim() === cleanName));
}

function hasLiveSuccessorSpace(
  deviceId: string,
  spaceId: string | undefined,
  spaceName: string,
  overrideHostSpaces?: readonly SpaceInfo[],
): boolean {
  const cleanId = spaceId?.trim();
  const cleanName = spaceName.trim();
  if (!cleanId || !cleanName) return false;
  const hostSpaces = overrideHostSpaces ?? liveStore.get().spaces[deviceId] ?? [];
  if (hostSpaces.some((sp) => sp && sp.id && sp.id !== cleanId && sp.name.trim() === cleanName)) {
    return true;
  }
  return shellStore.get().tabs.some(
    (t) =>
      t.docHostId === deviceId &&
      Boolean(t.docSpaceId) &&
      t.docSpaceId !== cleanId &&
      (t.docSpaceName ?? "").trim() === cleanName,
  );
}

/** Drops stale failed/unverified indicators once the pinned space disappears or is replaced on the host. */
export function reconcileSpaceCloseEntries(
  spacesMap: Record<string, readonly SpaceInfo[]>,
  agentsMap?: Record<string, readonly Agent[]>,
): void {
  const curState = spaceCloseStore.get();
  const cur = curState.entries;
  const curLocks = curState.unverifiedLocks;
  const keys = Object.keys(cur);
  const lockKeys = Object.keys(curLocks);
  if (keys.length === 0 && lockKeys.length === 0) return;
  let changed = false;
  const next: Record<string, SpaceCloseEntry> = { ...cur };
  const nextLocks: Record<string, SpaceCloseEntry> = { ...curLocks };
  const hasSurvivingEntryAgent = (entry: SpaceCloseEntry): boolean => {
    if (!entry.agentKeys?.length) return false;
    const hostAgents = agentsMap?.[entry.deviceId] ?? liveStore.get().agents[entry.deviceId] ?? [];
    return hostAgents.some((a) => entry.agentKeys!.includes(a.key));
  };
  for (const key of keys) {
    const entry = cur[key]!;
    if (entry.phase === "closing") continue;
    const hostSpaces = spacesMap[entry.deviceId];
    if (entry.spaceId) {
      if (Array.isArray(hostSpaces) && !isPinnedSpacePresent(hostSpaces, entry.spaceId, entry.spaceName)) {
        delete next[key];
        changed = true;
      }
    } else if (Array.isArray(hostSpaces)) {
      const hasSpace = isPinnedSpacePresent(hostSpaces, undefined, entry.spaceName);
      const hostAgents = agentsMap?.[entry.deviceId] ?? liveStore.get().agents[entry.deviceId] ?? [];
      const hasAgent = hostAgents.some((a) => (resolveDesktopAgentSpace(a, hostSpaces) ?? "").trim() === entry.spaceName.trim());
      if (!hasSpace && !hasAgent) {
        delete next[key];
        changed = true;
      }
    }
  }
  for (const key of lockKeys) {
    const lock = curLocks[key]!;
    const hostSpaces = spacesMap[lock.deviceId];
    if (!Array.isArray(hostSpaces)) continue;
    if (lock.spaceId) {
      if (!isPinnedSpacePresent(hostSpaces, lock.spaceId, lock.spaceName) && !hasSurvivingEntryAgent(lock)) {
        delete nextLocks[key];
        changed = true;
      }
    } else {
      const hasSpace = isPinnedSpacePresent(hostSpaces, undefined, lock.spaceName);
      const hostAgents = agentsMap?.[lock.deviceId] ?? liveStore.get().agents[lock.deviceId] ?? [];
      const hasAgent = hostAgents.some((a) => (resolveDesktopAgentSpace(a, hostSpaces) ?? "").trim() === lock.spaceName.trim());
      if (!hasSpace && !hasAgent) {
        delete nextLocks[key];
        changed = true;
      }
    }
  }
  if (changed) spaceCloseStore.set({ entries: next, unverifiedLocks: nextLocks });
}

function findSurvivingSpaceKey(
  target: Pick<SidebarSpace, "deviceId" | "spaceId" | "name" | "id">,
  spacesMap: Record<string, readonly SpaceInfo[]>,
  closingEntries: Readonly<Record<string, SpaceCloseEntry>>,
): string | null {
  const sameHost = spacesMap[target.deviceId] ?? [];
  for (const sp of sameHost) {
    if (!sp?.name?.trim()) continue;
    if (target.spaceId && sp.id === target.spaceId) continue;
    if (!target.spaceId && sp.name.trim() === target.name.trim()) continue;
    const candKey = spaceCloseEntryKey(target.deviceId, sp.id, sp.name);
    if (closingEntries[candKey]?.phase === "closing") continue;
    const canonical = `${target.deviceId}\u0000${sp.name.trim()}`;
    if (canonical !== target.id) return canonical;
  }
  return null;
}

export interface SpaceCloseRpcDeps {
  rpcCall?: typeof rpcCall;
  refreshHostSpaces?: typeof refreshHostSpaces;
  pullHostDocNow?: typeof pullHostDocNow;
}

function settleConfirmedSpaceClose(opts: {
  target: SidebarSpace;
  entryKey: string;
  attemptId: number;
  preSpacesMap: Record<string, readonly SpaceInfo[]>;
  preAgentsByKey: ReadonlyMap<string, Agent>;
  preSpaceAgentKeys: ReadonlySet<string>;
  toast: (message: string, isError?: boolean) => void;
  verifiedHostSpaces?: readonly SpaceInfo[];
  deps?: SpaceCloseRpcDeps;
}): void {
  const { target, entryKey, attemptId, preSpacesMap, preAgentsByKey, preSpaceAgentKeys, toast, verifiedHostSpaces, deps } = opts;
  const callRpc = deps?.rpcCall ?? rpcCall;
  const refreshSpaces = deps?.refreshHostSpaces ?? refreshHostSpaces;
  const pullDoc = deps?.pullHostDocNow ?? pullHostDocNow;
  const state = spaceCloseStore.get();
  const activeEntry = state.entries[entryKey] ?? state.unverifiedLocks[entryKey];
  if (activeEntry && activeEntry.attemptId !== attemptId) return;

  const hasSuccessor = hasLiveSuccessorSpace(target.deviceId, target.spaceId, target.name, verifiedHostSpaces);
  const lookupAgent = (k: string) => preAgentsByKey.get(k);
  let preservedDirtyCount = 0;

  const targetNameTrimmed = target.name.trim();
  const shouldPruneAgent = (a: Agent | undefined): boolean => {
    if (!a) return false;
    if (a.spaceId?.trim() && target.spaceId && a.spaceId.trim() !== target.spaceId) return false;
    const liveSp = (resolveDesktopAgentSpace(a, verifiedHostSpaces ?? liveStore.get().spaces[target.deviceId]) ?? "").trim();
    // Re-check current live ownership at settlement time: if this agent moved to another space, never remove it.
    if (liveSp && targetNameTrimmed && liveSp !== targetNameTrimmed) return false;
    if (hasSuccessor) return preSpaceAgentKeys.has(a.key);
    if (preSpaceAgentKeys.size > 0) return preSpaceAgentKeys.has(a.key);
    return Boolean(targetNameTrimmed && liveSp === targetNameTrimmed);
  };

  if (hasSuccessor) {
    // A freshly created space now owns `(deviceId, spaceName)`: tombstone ONLY the old `spaceId`
    // and prune ONLY provably owned old doc tabs/agents without touching the successor's tabs, agents, or focus.
    if (target.spaceId) {
      markSpaceDeleted({ deviceId: target.deviceId, spaceId: target.spaceId });
    }
    for (const tab of shellStore.get().tabs) {
      if (tab.docHostId === target.deviceId && target.spaceId && tab.docSpaceId === target.spaceId && !hasDirtyFileLeaf(tab)) {
        closeTab(tab.id);
      }
    }
    flushShellPersistenceNow();
    void flushWorkspaceStateNow();
    liveStore.set((prev) => {
      const curSpaces = prev.spaces[target.deviceId] ?? [];
      const curAgents = prev.agents[target.deviceId];
      const nextSpaces = target.spaceId ? curSpaces.filter((sp) => sp.id !== target.spaceId) : curSpaces;
      const nextAgents =
        Array.isArray(curAgents) && preSpaceAgentKeys.size > 0
          ? curAgents.filter((a) => !shouldPruneAgent(a))
          : curAgents;
      const spacesChanged = nextSpaces.length !== curSpaces.length;
      const agentsChanged = Array.isArray(curAgents) && Array.isArray(nextAgents) && nextAgents.length !== curAgents.length;
      if (!spacesChanged && !agentsChanged) return prev;
      return {
        ...prev,
        ...(spacesChanged ? { spaces: { ...prev.spaces, [target.deviceId]: nextSpaces } } : {}),
        ...(agentsChanged ? { agents: { ...prev.agents, [target.deviceId]: nextAgents } } : {}),
        rev: prev.rev + 1,
      };
    });
  } else {
    markSpaceDeleted({
      deviceId: target.deviceId,
      spaceId: target.spaceId,
      spaceName: target.name,
      spaceKey: target.id,
    });
    const group = spaceGroupsStore.get().groups.find((g) => g.spaceKeys.includes(target.id));
    if (group) removeSpaceFromGroup(group.id, target.id);
    const closedRes = closeTabsForSpace(target.id, lookupAgent, preSpacesMap);
    preservedDirtyCount = closedRes.preservedDirtyCount;
    for (const t of shellStore.get().tabs) {
      if (t.docHostId === target.deviceId && t.docSpaceId && target.spaceId && t.docSpaceId !== target.spaceId) {
        continue;
      }
      if (tabSpaceKey(t, lookupAgent, preSpacesMap) === target.id && !hasDirtyFileLeaf(t)) {
        closeTab(t.id);
      }
    }
    if (syncedUiStateStore.get().state.lastFocus?.selectedSpaceKey === target.id) {
      recordLocalFocusPosition({ selectedSpaceKey: shellStore.get().selectedSpace });
    }
    flushShellPersistenceNow();
    void flushWorkspaceStateNow();
    liveStore.set((prev) => {
      const curSpaces = prev.spaces[target.deviceId] ?? [];
      const curAgents = prev.agents[target.deviceId];
      const nextSpaces = curSpaces.filter((sp) => (target.spaceId ? sp.id !== target.spaceId : sp.name !== target.name));
      const nextAgents = Array.isArray(curAgents) ? curAgents.filter((a) => !shouldPruneAgent(a)) : null;
      return {
        ...prev,
        spaces: curSpaces.length > 0 ? { ...prev.spaces, [target.deviceId]: nextSpaces } : prev.spaces,
        agents: nextAgents !== null ? { ...prev.agents, [target.deviceId]: nextAgents } : prev.agents,
        rev: prev.rev + 1,
      };
    });
  }

  resolveSpaceCloseEntry(entryKey);
  refreshSpaces(target.deviceId);
  void pullDoc(target.deviceId);
  const revBeforeList = liveStore.get().rev;
  void callRpc(target.deviceId, "agents.list", { includeShells: true })
    .then((res) => {
      const valid = Array.isArray(res?.agents)
        ? res.agents.filter((a): a is Agent => Boolean(a && typeof a === "object" && typeof a.key === "string" && a.key))
        : null;
      if (valid) {
        liveStore.set((prev) =>
          prev.rev > revBeforeList ? prev : { ...prev, agents: { ...prev.agents, [target.deviceId]: valid }, rev: prev.rev + 1 },
        );
      }
    })
    .catch(() => {});

  toast(
    preservedDirtyCount > 0
      ? `已关闭空间「${target.name || "空间"}」，已保留 ${preservedDirtyCount} 个未保存文件`
      : `已关闭空间「${target.name || "空间"}」`,
  );
}

function verifyUnverifiedSpaceClose(opts: {
  target: SidebarSpace;
  entryKey: string;
  attemptId: number;
  preSpacesMap: Record<string, readonly SpaceInfo[]>;
  preAgentsByKey: ReadonlyMap<string, Agent>;
  preSpaceAgentKeys: ReadonlySet<string>;
  toast: (message: string, isError?: boolean) => void;
  deps?: SpaceCloseRpcDeps;
}): Promise<void> {
  const { target, entryKey, attemptId, deps } = opts;
  const callRpc = deps?.rpcCall ?? rpcCall;
  const refreshSpaces = deps?.refreshHostSpaces ?? refreshHostSpaces;
  const pullDoc = deps?.pullHostDocNow ?? pullHostDocNow;
  refreshSpaces(target.deviceId);
  void pullDoc(target.deviceId);
  return callRpc(target.deviceId, "spaces.list", {}, VERIFY_SPACES_TIMEOUT_MS)
    .then((res) => {
      const state = spaceCloseStore.get();
      const visible = state.entries[entryKey];
      const cur = visible ?? state.unverifiedLocks[entryKey];
      if (!cur || cur.attemptId !== attemptId) return;
      const spaces = parseVerifiedDesktopSpacesList(res);
      if (!spaces) {
        if (visible) {
          setEntry({ ...visible, phase: "unverified", verifiedPresent: false, message: "仍未能核实空间是否已关闭，请重新核实" });
        }
        return;
      }
      if (!isPinnedSpacePresent(spaces, target.spaceId, target.name)) {
        settleConfirmedSpaceClose({ ...opts, verifiedHostSpaces: spaces });
      } else if (visible) {
        setEntry({ ...visible, phase: "unverified", verifiedPresent: true, message: "仍在运行，未关闭" });
        opts.toast(`空间「${target.name || "空间"}」仍在运行，未关闭`, true);
      } else {
        clearUnverifiedCloseLock(entryKey);
        opts.toast(`空间「${target.name || "空间"}」仍在运行，未关闭`, true);
      }
    })
    .catch(() => {
      const visible = spaceCloseStore.get().entries[entryKey];
      if (!visible || visible.attemptId !== attemptId) return;
      setEntry({ ...visible, phase: "unverified", verifiedPresent: false, message: "仍未能核实空间是否已关闭，请重新核实" });
    });
}

function findDirtyTabInSpace(
  target: Pick<SidebarSpace, "id" | "deviceId" | "spaceId" | "name">,
  tabs: readonly ShellTab[],
  activeTabId: string | null,
  lookupAgent: (agentKey: string) => AgentSpaceRef | undefined,
  spacesMap: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
): ShellTab | null {
  const dirtyMap = dirtyFilePanesStore.get();
  let firstMatch: ShellTab | null = null;
  for (const tab of tabs) {
    if (tab.docHostId === target.deviceId && tab.docSpaceId && target.spaceId && tab.docSpaceId !== target.spaceId) {
      continue;
    }
    const belongs = tabSpaceKey(tab, lookupAgent, spacesMap) === target.id;
    const hasMatchingDirty = tabLeaves(tab).some(
      (leaf) =>
        leaf.content.kind === "file" &&
        Boolean(dirtyMap[leaf.id]) &&
        (leaf.content.spaceKey === target.id || (leaf.content.spaceKey === undefined && belongs)),
    );
    if (!hasMatchingDirty) continue;
    if (tab.id === activeTabId) return tab;
    if (!firstMatch) firstMatch = tab;
  }
  return firstMatch;
}

function handoffFocusFromClosingSpace(
  target: SidebarSpace,
  preAgentsByKey: ReadonlyMap<string, Agent>,
  preSpacesMap: Record<string, readonly SpaceInfo[]>,
): void {
  const cur = shellStore.get();
  const lookup = (k: string) => preAgentsByKey.get(k);
  const activeTab = cur.active ? cur.tabs.find((t) => t.id === cur.active) : undefined;
  const activeIsClosing = Boolean(
    activeTab &&
      ((activeTab.docHostId === target.deviceId && target.spaceId && activeTab.docSpaceId === target.spaceId) ||
        tabSpaceKey(activeTab, lookup, preSpacesMap) === target.id),
  );
  if (cur.selectedSpace !== target.id && !activeIsClosing) return;

  // 1. Prioritize an unsaved dirty draft belonging to this space so it stays immediately visible and editable.
  const dirtyTab = findDirtyTabInSpace(target, cur.tabs, cur.active, lookup, preSpacesMap);
  if (dirtyTab) {
    shellStore.set((s) => ({
      ...s,
      selectedSpace: null,
      active: dirtyTab.id,
      activeBySpace: { ...s.activeBySpace, __all__: dirtyTab.id },
    }));
    return;
  }

  // 2. Otherwise switch to a surviving non-closing space on the same host (never auto-jump to another host).
  const sameHostFallback = findSurvivingSpaceKey(target, preSpacesMap, spaceCloseStore.get().entries);
  if (sameHostFallback) {
    setSelectedSpace(sameHostFallback, lookup, preSpacesMap, { trigger: "auto" });
    return;
  }

  // 3. Last space on this host with no dirty draft: release closing terminal focus cleanly without jumping hosts.
  shellStore.set((s) => ({
    ...s,
    selectedSpace: null,
    active: null,
    activeBySpace: { ...s.activeBySpace, __all__: null },
  }));
}

export function startSpaceClose(opts: {
  target: DesktopSpaceCloseTarget;
  allByKey: ReadonlyMap<string, Agent>;
  toast: (message: string, isError?: boolean) => void;
  deps?: SpaceCloseRpcDeps;
}): Promise<void> {
  const { target: rawTarget, allByKey, toast, deps } = opts;
  const callRpc = deps?.rpcCall ?? rpcCall;
  const preSpacesMap = liveStore.get().spaces;
  const preAgentsMap = liveStore.get().agents;
  const preTabs = shellStore.get().tabs;
  const blocking = findPendingSpaceCloseLock(rawTarget);
  if (blocking) {
    if (blocking.phase === "closing") return Promise.resolve();
    const verifyTarget = blocking.spaceId && !rawTarget.spaceId ? { ...rawTarget, spaceId: blocking.spaceId } : rawTarget;
    if (!spaceCloseStore.get().entries[blocking.entryKey]) {
      setEntry({ ...blocking, phase: "unverified", verifiedPresent: false });
    }
    return reverifySpaceClose({ entryKey: blocking.entryKey, currentSpace: verifyTarget as SidebarSpace, allByKey, toast, deps });
  }

  const verdict = evaluateSpaceCloseTarget(rawTarget, preSpacesMap, preAgentsMap, preTabs);
  if (verdict.status !== "ready") {
    if (verdict.reason) toast(verdict.reason, true);
    const refresh = deps?.refreshHostSpaces ?? (typeof refreshHostSpaces === "function" ? refreshHostSpaces : undefined);
    refresh?.(rawTarget.deviceId);
    return Promise.resolve();
  }

  const target: SidebarSpace = {
    ...(rawTarget as SidebarSpace),
    ...(verdict.resolvedSpaceId && !rawTarget.spaceId ? { spaceId: verdict.resolvedSpaceId } : {}),
    count: verdict.totalCount,
  };
  const entryKey = spaceCloseEntryKey(target.deviceId, target.spaceId, target.name);
  const attemptId = ++nextAttemptId;
  const preAgentsByKey = new Map(allByKey);
  const preSpaceAgentKeys = new Set<string>(verdict.agentKeys);

  setEntry({
    entryKey,
    attemptId,
    deviceId: target.deviceId,
    spaceId: target.spaceId,
    spaceName: target.name,
    spaceKey: target.id,
    folder: target.folder,
    count: target.count,
    phase: "closing",
    agentKeys: [...preSpaceAgentKeys],
    startedAt: Date.now(),
  });

  // Immediately remove from navigation & hand off focus: dirty draft first, then surviving same-host space,
  // never leaving the closing terminal active or auto-jumping to an unclicked remote host.
  handoffFocusFromClosingSpace(target, preAgentsByKey, preSpacesMap);

  const toLocalTerm = (k: string) => { const t = k.trim(), h = t.indexOf("/hc:"), r = h < 0 ? t.indexOf("/herdr:") : -1; return (h >= 0 ? t.slice(h + 4) : r >= 0 ? t.slice(r + 7) : t.startsWith("hc:") ? t.slice(3) : t.startsWith("herdr:") ? t.slice(6) : t).trim(); };
  const expectedTerminals = Array.isArray(rawTarget.expectedAgentKeys) ? [...new Set(rawTarget.expectedAgentKeys.map(toLocalTerm).filter(Boolean))] : undefined;
  const expectedTerminalGenerations = Array.isArray(rawTarget.expectedAgentKeys)
    ? Object.fromEntries(rawTarget.expectedAgentKeys.flatMap((k) => {
        const ag = preAgentsByKey.get(k) ?? (preAgentsMap[target.deviceId] ?? []).find((a) => a.key === k);
        const local = toLocalTerm(k);
        const cm = typeof ag?.terminalCreatedMs === "number" && Number.isFinite(ag.terminalCreatedMs) ? ag.terminalCreatedMs : undefined;
        const tp = typeof ag?.terminalPid === "number" && Number.isFinite(ag.terminalPid) ? ag.terminalPid : undefined;
        return local && (cm !== undefined || tp !== undefined) ? [[local, { ...(cm !== undefined ? { createdMs: cm } : {}), ...(tp !== undefined ? { pid: tp } : {}) }]] : [];
      }))
    : undefined;
  const hasGen = Boolean(expectedTerminalGenerations && Object.keys(expectedTerminalGenerations).length > 0);
  const payload = {
    ...(target.spaceId ? { spaceId: target.spaceId } : {}),
    ...(target.name ? { spaceName: target.name } : {}),
    ...(typeof expectedTerminals !== "undefined" ? { expectedTerminals } : {}),
    ...(typeof hasGen !== "undefined" && hasGen ? { expectedTerminalGenerations } : {}),
  };

  return (async () => {
    const interpretResult = (res: unknown): { outcome: "confirmed" | "failed" | "unverified"; failMessage: string } => {
      if (res && typeof res === "object" && (res as { ok?: unknown }).ok === true) {
        return { outcome: "confirmed", failMessage: "" };
      }
      if (res && typeof res === "object" && (res as { ok?: unknown }).ok === false) {
        const r = res as { message?: unknown; error?: unknown };
        const msg =
          typeof r.message === "string" && r.message.trim()
            ? r.message.trim()
            : typeof r.error === "string" && r.error.trim()
              ? r.error.trim()
              : "关闭空间失败";
        return { outcome: "failed", failMessage: msg };
      }
      return { outcome: "unverified", failMessage: `未收到空间「${target.name || "空间"}」的关闭确认` };
    };

    let outcome: "confirmed" | "failed" | "unverified" = "unverified";
    let failMessage = "";
    let failCode = "";

    try {
      const res = await callRpc(target.deviceId, "space.delete", payload);
      ({ outcome, failMessage } = interpretResult(res));
    } catch (e) {
      const err = e as { code?: string; message?: string; uncertain?: boolean };
      failCode = typeof err?.code === "string" ? err.code : "";
      // Only fall back to legacy `herdr.command(space.close)` when:
      // 1) The request does NOT carry confirmed member/generation guards (legacy `space.close` cannot enforce them!),
      // 2) The error explicitly states `space.delete` is an unknown/unsupported RPC method (never `"无法保存空间布局"`),
      // 3) The exact pinned `spaceId` is still live.
      const pRec = payload as { expectedTerminals?: unknown; expectedTerminalGenerations?: unknown };
      const hasConfirmedMemberGuard = Array.isArray(pRec.expectedTerminals) || Boolean(pRec.expectedTerminalGenerations);
      const errMsg = (err?.message ?? "").trim();
      const isUnknownDeleteMethod =
        /^(?:unsupported|unknown\s+method|method\s+not\s+(?:found|supported))|unknown\s+method\s+space\.delete|unsupported\s+(?:rpc|method)|不支持.*space\.delete/i.test(errMsg);
      const isUnsupportedMethod = !hasConfirmedMemberGuard && (err?.code === "unsupported" || err?.code === "bad_request") && isUnknownDeleteMethod;
      const latestForFallback = liveStore.get().spaces[target.deviceId];
      const sameIdStillLive =
        Boolean(target.spaceId) &&
        (!Array.isArray(latestForFallback) || isPinnedSpacePresent(latestForFallback, target.spaceId, target.name));
      if (isUnsupportedMethod && sameIdStillLive) {
        try {
          const fbRes = await callRpc(target.deviceId, "herdr.command", {
            command: "space.close",
            args: { id: target.spaceId! },
          });
          ({ outcome, failMessage } = interpretResult(fbRes));
        } catch (fbErr) {
          const fe = fbErr as { code?: string; message?: string; uncertain?: boolean };
          outcome = isUnverifiedCloseError(fe) ? "unverified" : "failed";
          failMessage = fe?.message || "关闭空间失败";
        }
      } else {
        outcome = isUnverifiedCloseError(err) ? "unverified" : "failed";
        failMessage = err?.message || "关闭空间失败";
      }
    }

    const active = spaceCloseStore.get().entries[entryKey];
    if (active && active.attemptId !== attemptId) return;

    if (outcome === "confirmed") {
      settleConfirmedSpaceClose({
        target,
        entryKey,
        attemptId,
        preSpacesMap,
        preAgentsByKey,
        preSpaceAgentKeys,
        toast,
        deps,
      });
      return;
    }

    // Never tombstone, never steal focus, and never offer retry if the pinned space was already replaced/removed.
    const latestHostSpaces = liveStore.get().spaces[target.deviceId];
    if (target.spaceId && Array.isArray(latestHostSpaces) && !isPinnedSpacePresent(latestHostSpaces, target.spaceId, target.name)) {
      resolveSpaceCloseEntry(entryKey);
      if (outcome === "failed") toast(failMessage || "关闭空间失败", true);
      return;
    }

    if (outcome === "unverified") {
      const msg = failMessage || `未能确认空间「${target.name || "空间"}」是否已关闭`;
      setEntry({
        entryKey,
        attemptId,
        deviceId: target.deviceId,
        spaceId: target.spaceId,
        spaceName: target.name,
        spaceKey: target.id,
        folder: target.folder,
        count: target.count,
        phase: "unverified",
        verifiedPresent: false,
        agentKeys: [...preSpaceAgentKeys],
        message: msg,
        startedAt: active?.startedAt ?? Date.now(),
      });
      toast(`未能确认空间「${target.name || "空间"}」是否已关闭，请在侧栏核实或重试`, true);
      void verifyUnverifiedSpaceClose({
        target,
        entryKey,
        attemptId,
        preSpacesMap,
        preAgentsByKey,
        preSpaceAgentKeys,
        toast,
        deps,
      });
      return;
    }

    const msg = failMessage || "关闭空间失败";
    const nonRetryable = failCode === "forbidden" || /只允许查看|只读模式|无权/.test(msg);
    setEntry({
      entryKey,
      attemptId,
      deviceId: target.deviceId,
      spaceId: target.spaceId,
      spaceName: target.name,
      spaceKey: target.id,
      folder: target.folder,
      count: target.count,
      phase: "failed",
      verifiedPresent: true,
      ...(nonRetryable ? { nonRetryable: true } : {}),
      agentKeys: [...preSpaceAgentKeys],
      message: msg,
      startedAt: active?.startedAt ?? Date.now(),
    });
    if (failCode === "conflict") {
      const refresh = deps?.refreshHostSpaces ?? (typeof refreshHostSpaces === "function" ? refreshHostSpaces : undefined);
      const pullDoc = deps?.pullHostDocNow ?? (typeof pullHostDocNow === "function" ? pullHostDocNow : undefined);
      refresh?.(target.deviceId);
      void pullDoc?.(target.deviceId);
    }
    if (!nonRetryable || Boolean(settingsStore?.get?.()?.sidebarCollapsed)) {
      toast(msg, true);
    }
  })();
}

/** Re-runs read-only `spaces.list` verification for an unverified close without ever resending `space.delete`. */
export function reverifySpaceClose(opts: {
  entryKey: string;
  currentSpace: SidebarSpace;
  allByKey: ReadonlyMap<string, Agent>;
  toast: (message: string, isError?: boolean) => void;
  deps?: SpaceCloseRpcDeps;
}): Promise<void> {
  const { entryKey, currentSpace, allByKey, toast, deps } = opts;
  const state = spaceCloseStore.get();
  const entry = state.entries[entryKey] ?? state.unverifiedLocks[entryKey];
  if (!entry || entry.phase === "closing") return Promise.resolve();
  if ((entry.spaceId ?? "") !== (currentSpace.spaceId ?? "") || entry.deviceId !== currentSpace.deviceId) {
    resolveSpaceCloseEntry(entryKey);
    return Promise.resolve();
  }
  const attemptId = ++nextAttemptId;
  setEntry({ ...entry, phase: "unverified", verifiedPresent: false, attemptId, message: "正在重新核实空间状态…" });
  return verifyUnverifiedSpaceClose({
    target: currentSpace,
    entryKey,
    attemptId,
    preSpacesMap: liveStore.get().spaces,
    preAgentsByKey: new Map(allByKey),
    preSpaceAgentKeys: new Set(entry.agentKeys ?? []),
    toast,
    deps,
  });
}

/**
 * Retries a failed/verified-still-live close ONLY if the exact pinned space is still live on the host.
 * While an uncertain/post-send close has NOT yet been confirmed present by read-back, retries read-only
 * `spaces.list` instead of resending `space.delete`.
 */
export function retrySpaceClose(opts: {
  entryKey: string;
  currentSpace: SidebarSpace;
  allByKey: ReadonlyMap<string, Agent>;
  toast: (message: string, isError?: boolean) => void;
  deps?: SpaceCloseRpcDeps;
}): Promise<void> {
  const { entryKey, currentSpace, allByKey, toast, deps } = opts;
  const state = spaceCloseStore.get();
  const entry = state.entries[entryKey] ?? state.unverifiedLocks[entryKey];
  if (!entry || entry.phase === "closing") return Promise.resolve();
  if ((entry.spaceId ?? "") !== (currentSpace.spaceId ?? "")) {
    resolveSpaceCloseEntry(entryKey);
    return Promise.resolve();
  }
  if (entry.deviceId !== currentSpace.deviceId) return Promise.resolve();
  if (entry.nonRetryable) return Promise.resolve();
  if (entry.phase === "unverified" && !entry.verifiedPresent) {
    return reverifySpaceClose(opts);
  }
  return startSpaceClose({ target: currentSpace, allByKey, toast, deps });
}

export function resetSpaceCloseStateForTest(): void {
  nextAttemptId = 0;
  clearSpaceCloseStoreForTest();
}
