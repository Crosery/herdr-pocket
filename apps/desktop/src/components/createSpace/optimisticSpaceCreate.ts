import type { Agent, Device, SpaceInfo } from "@herdr-pocket/protocol";
import { beginPendingSpawn, completePendingSpawn, failPendingSpawn, registerOptimisticAgent } from "../../lib/optimisticAgents";
import {
  clearOptimisticSpaceCreate,
  reconcileHostSpacesWithOptimistic,
  registerOptimisticSpaceCreate,
} from "../../lib/optimisticSpaceState";
import { ensureDirectLinkNow, rpcCall } from "../../lib/relay";
import { getAgentByKeyIndex, liveStore } from "../../lib/store";
import { pullHostDocNow, registerPendingTabPlacement } from "../../shell/herdrDocSync";
import {
  closeTab,
  openAgentTab,
  renameSpaceInShellStore,
  replaceAgentTabInPlace,
  setSelectedSpace,
  shellStore,
} from "../../shell/shellStore";
import type { CreatedAgentInfo } from "./spaceCreateCache";

export interface OptimisticCreateSpaceRequest {
  readonly hostId: string;
  readonly spaceId?: string;
  readonly spaceName: string;
  readonly folder?: string;
  readonly launcher: string;
  readonly task?: string;
  readonly worktreeBranch?: string;
}

type ToastFn = (text: string, isError?: boolean) => void;

let optimisticCreateSeq = 0;

/**
 * Resolves the best default host when opening "新建空间":
 * 1. Explicit host passed by caller (e.g., clicking `+` on a specific machine row in the sidebar)
 * 2. The currently selected space's host (if it exists and is online) — avoids snapping back to local Mac
 * 3. Falls back to `explicitHost ?? null`.
 */
export function resolveDefaultNewSpaceHostId(
  explicitHost: string | null | undefined,
  selectedSpace: string | null | undefined,
  devices: Record<string, Device>,
): string | null {
  if (explicitHost && devices[explicitHost]) return explicitHost;
  if (selectedSpace) {
    const sep = selectedSpace.indexOf("\u0000");
    const selHost = sep > 0 ? selectedSpace.slice(0, sep) : "";
    if (selHost && devices[selHost]?.kind === "host" && devices[selHost]?.online) {
      return selHost;
    }
  }
  return explicitHost ?? null;
}

/** Commits an already-created agent/space into `liveStore` + `shellStore` and triggers background sync. */
export function commitCreatedDesktopSpace(info: CreatedAgentInfo, toast: ToastFn): void {
  const isShell = info.launcher === "shell";
  const folderBase = (info.folder ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || "";
  const resolvedSpaceName = info.spaceName?.trim() || folderBase || "workspace";
  const localId = info.terminalId || info.agentKey.split("/").pop()?.replace(/^hc:/, "") || info.agentKey;
  const optimisticCreatedAgent: Agent = {
    key: info.agentKey,
    deviceId: info.hostId,
    source: "hc",
    localId,
    harness: isShell ? "zsh" : info.launcher,
    title: isShell ? "终端" : "新建 Agent",
    where: resolvedSpaceName,
    cwd: info.folder,
    status: isShell ? "idle" : "working",
    statusSince: Date.now(),
    isShell,
    updatedAt: Date.now(),
  };
  registerOptimisticAgent(optimisticCreatedAgent);
  const optimisticSpace: SpaceInfo = {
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
}

/**
 * 0ms optimistic space/tab creation flow (matching `Cmd+T` instant UX):
 * immediately adds the optimistic space + pending tab, switches focus, closes the modal, and
 * reconciles seamlessly in-place once remote `agent.create` resolves (or rolls back cleanly on error).
 */
export function startOptimisticDesktopSpaceCreate(
  req: OptimisticCreateSpaceRequest,
  toast: ToastFn,
  deps?: {
    callRpc?: typeof rpcCall;
    ensureDirect?: typeof ensureDirectLinkNow;
  },
): boolean {
  const hostId = req.hostId.trim();
  if (!hostId) return false;
  const callRpc = deps?.callRpc ?? rpcCall;
  const ensureDirect = deps?.ensureDirect ?? ensureDirectLinkNow;
  const seq = ++optimisticCreateSeq;
  const isShell = req.launcher === "shell";
  const folderBase = (req.folder ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || "";
  const resolvedSpaceName = req.spaceName.trim() || folderBase || "workspace";
  const pendingLocalId = `pending-space-${seq}-${Date.now().toString(36)}`;
  const pendingAgentKey = `${hostId}/pending:${pendingLocalId}`;
  const isNewSpace = !req.spaceId;
  const pendingSpaceId = req.spaceId || `sp-opt-${seq}-${Date.now().toString(36)}`;
  const prevSelectedSpace = shellStore.get().selectedSpace;
  const now = Date.now();

  const pendingAgent: Agent = {
    key: pendingAgentKey,
    deviceId: hostId,
    source: "hc",
    localId: pendingLocalId,
    harness: isShell ? "zsh" : req.launcher,
    title: isShell ? "正在创建终端…" : "正在启动 Agent…",
    where: resolvedSpaceName,
    cwd: req.folder,
    status: "working",
    statusSince: now,
    isShell,
    updatedAt: now,
  };
  const optimisticSpace: SpaceInfo = {
    id: pendingSpaceId,
    name: resolvedSpaceName,
    ...(req.folder ? { folder: req.folder } : {}),
    ...(req.worktreeBranch ? { isWorktree: true } : {}),
    tabs: 1,
    terminals: 1,
    active: true,
  };

  beginPendingSpawn(pendingAgent, now);
  if (isNewSpace) registerOptimisticSpaceCreate(hostId, optimisticSpace, now);
  liveStore.set((prev) => {
    const curAgents = prev.agents[hostId] ?? [];
    const curSpaces = prev.spaces[hostId] ?? [];
    const hasSpace = curSpaces.some(
      (sp) => (req.spaceId && sp.id === req.spaceId) || sp.name === resolvedSpaceName,
    );
    const nextSpaces = hasSpace
      ? curSpaces.map((sp) => ({
          ...sp,
          active: (req.spaceId && sp.id === req.spaceId) || sp.name === resolvedSpaceName,
        }))
      : [...curSpaces.map((sp) => ({ ...sp, active: false })), optimisticSpace];
    return {
      ...prev,
      agents: { ...prev.agents, [hostId]: [pendingAgent, ...curAgents] },
      spaces: { ...prev.spaces, [hostId]: nextSpaces },
      rev: prev.rev + 1,
    };
  });

  const lookupNow = (k: string) => getAgentByKeyIndex(liveStore.get().agents).get(k);
  openAgentTab(pendingAgentKey, "term", {
    followSpace: true,
    lookupAgent: lookupNow,
    spacesMap: liveStore.get().spaces,
    docMeta: {
      docHostId: hostId,
      docSpaceId: pendingSpaceId,
      docSpaceName: resolvedSpaceName,
    },
  });

  ensureDirect(hostId, false);

  void callRpc(
    hostId,
    "agent.create",
    {
      space: req.spaceId || undefined,
      spaceName: req.spaceId ? undefined : resolvedSpaceName,
      folder: req.folder || undefined,
      launcher: req.launcher,
      task: req.task,
      ...(!req.spaceId && req.worktreeBranch ? { worktreeBranch: req.worktreeBranch } : {}),
    },
    30_000,
  )
    .then((res) => {
      if (!res || typeof res.agent !== "string" || !res.agent.trim()) {
        throw new Error("创建失败：服务端未返回有效实例标识");
      }
      const realSpaceId = res.space || req.spaceId || pendingSpaceId;
      const realLocalId = res.terminal || res.agent.split("/").pop()?.replace(/^hc:/, "") || res.agent;
      const realFolder = res.folder || req.folder;
      const realAgent: Agent = {
        key: res.agent,
        deviceId: hostId,
        source: "hc",
        localId: realLocalId,
        harness: isShell ? "zsh" : req.launcher,
        title: isShell ? "终端" : "新建 Agent",
        where: resolvedSpaceName,
        cwd: realFolder,
        status: isShell ? "idle" : "working",
        statusSince: Date.now(),
        isShell,
        updatedAt: Date.now(),
      };
      completePendingSpawn(pendingAgentKey, realAgent);
      if (isNewSpace) {
        clearOptimisticSpaceCreate(hostId, pendingSpaceId);
        registerOptimisticSpaceCreate(hostId, {
          ...optimisticSpace,
          id: realSpaceId,
          ...(realFolder ? { folder: realFolder } : {}),
        });
      }
      liveStore.set((prev) => {
        const curAgents = (prev.agents[hostId] ?? []).filter((a) => a.key !== pendingAgentKey);
        const nextAgents = curAgents.some((a) => a.key === res.agent) ? curAgents : [realAgent, ...curAgents];
        const curSpaces = prev.spaces[hostId] ?? [];
        const nextSpaces = curSpaces.map((sp) =>
          sp.id === pendingSpaceId
            ? { ...sp, id: realSpaceId, ...(realFolder ? { folder: realFolder } : {}), active: true }
            : sp,
        );
        return {
          ...prev,
          agents: { ...prev.agents, [hostId]: nextAgents },
          spaces: { ...prev.spaces, [hostId]: nextSpaces },
          rev: prev.rev + 1,
        };
      });
      if (realLocalId) {
        registerPendingTabPlacement(hostId, {
          terminalId: realLocalId,
          agentKey: res.agent,
          docSpaceId: realSpaceId,
          docSpaceName: resolvedSpaceName,
          ...(res.tab ? { docTabId: res.tab } : {}),
          mode: "term",
        });
      }
      replaceAgentTabInPlace(pendingAgentKey, res.agent, "term", {
        docHostId: hostId,
        docSpaceId: realSpaceId,
        docSpaceName: resolvedSpaceName,
        ...(res.tab ? { docTabId: res.tab } : {}),
      });
      void pullHostDocNow(hostId);
      void callRpc(hostId, "spaces.list", {})
        .then((listRes) => {
          const mergedSpaces = reconcileHostSpacesWithOptimistic(hostId, listRes.spaces);
          liveStore.set((prev) => ({ ...prev, spaces: { ...prev.spaces, [hostId]: mergedSpaces }, rev: prev.rev + 1 }));
          const serverSpace = mergedSpaces.find((sp) => sp.id === realSpaceId);
          if (serverSpace && serverSpace.name && serverSpace.name !== resolvedSpaceName) {
            renameSpaceInShellStore(hostId, serverSpace.id, resolvedSpaceName, serverSpace.name);
          }
        })
        .catch(() => {});
      toast(isShell ? "已创建并打开终端" : "已创建并在终端中启动 Agent");
    })
    .catch((err: unknown) => {
      const pendingTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === pendingAgentKey);
      if (pendingTab) closeTab(pendingTab.id);
      failPendingSpawn(pendingAgentKey);
      if (isNewSpace) clearOptimisticSpaceCreate(hostId, pendingSpaceId);
      liveStore.set((prev) => {
        const nextAgents = (prev.agents[hostId] ?? []).filter((a) => a.key !== pendingAgentKey);
        const nextSpaces = isNewSpace
          ? (prev.spaces[hostId] ?? []).filter((sp) => sp.id !== pendingSpaceId)
          : (prev.spaces[hostId] ?? []);
        return {
          ...prev,
          agents: { ...prev.agents, [hostId]: nextAgents },
          spaces: { ...prev.spaces, [hostId]: nextSpaces },
          rev: prev.rev + 1,
        };
      });
      if (prevSelectedSpace && shellStore.get().selectedSpace === `${hostId}\u0000${resolvedSpaceName}`) {
        setSelectedSpace(prevSelectedSpace, (k) => getAgentByKeyIndex(liveStore.get().agents).get(k), liveStore.get().spaces);
      }
      toast((err as Error)?.message || "创建空间失败", true);
    });

  return true;
}
