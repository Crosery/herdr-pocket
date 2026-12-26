import type { Agent, AgentStatus, Device } from "@herdr-pocket/protocol";
import { agentTitle } from "../lib/store";
import type { DirtyFilePaneEntry } from "../views/WorkbenchView";
import { tabLeaves, type ShellTab } from "./shellStore";

export interface DeviceWithGuardCapabilities {
  capabilities?: {
    guardedIdleClose?: boolean;
    workspaceImport?: boolean;
  };
}

export type GuardedIdleCloseRpcOutcome =
  | "closed"
  | "notEligible"
  | "staleTarget"
  | "unsupported"
  | "unknownOutcome";

export interface GuardedIdleCloseRpcParams {
  agent: string;
  operationId: string;
  expectedStatus: "idle" | "done";
  expectedSessionKey?: string;
  expectedClearBoundaryTs?: number;
}

export interface GuardedIdleCloseRpcResult {
  outcome?: GuardedIdleCloseRpcOutcome | string;
  currentStatus?: AgentStatus;
  reason?: string;
}

export type GuardedIdleCloseDecision = "closed" | "fallback_confirm";

export type GuardedIdleCloseRpcCaller = (
  deviceId: string,
  method: string,
  params: GuardedIdleCloseRpcParams,
) => Promise<unknown>;

let guardedIdleCloseOpSeq = 0;

export function createGuardedIdleCloseOperationId(agentKey: string): string {
  guardedIdleCloseOpSeq += 1;
  const suffix = agentKey.replace(/[^A-Za-z0-9_-]/g, "_").slice(-24) || "agent";
  return `gic-${Date.now().toString(36)}-${guardedIdleCloseOpSeq}-${suffix}`;
}

/**
 * True ONLY when the host explicitly advertises `capabilities.guardedIdleClose === true`.
 * Older hosts and hosts without safe guarded termination return `false`.
 */
export function hostSupportsGuardedIdleClose(device: Device | undefined | null): boolean {
  return Boolean(
    (device as (Device & DeviceWithGuardCapabilities) | null | undefined)?.capabilities?.guardedIdleClose === true,
  );
}

/**
 * Strict eligibility predicate for capability-negotiated guarded idle close.
 * Returns `true` ONLY when ALL conditions hold:
 * 1. Live non-bare-shell Agent (`isLiveTerminalAgent && !isBareShellAgentTarget`)
 * 2. Status is STRICTLY `"idle"` or `"done"` (NEVER `"unknown"`, `"working"`, or `"blocked"`)
 * 3. Zero active working subagents (`(agent.subagentsWorking ?? 0) === 0`)
 * 4. Zero unsaved dirty files (`!opts.hasDirtyFiles`)
 * 5. Target host explicitly supports `capabilities.guardedIdleClose === true`
 */
export function isEligibleForGuardedIdleClose(
  agent: Agent | undefined | null,
  opts: { device?: Device | null; hasDirtyFiles?: boolean },
): agent is Agent & { status: "idle" | "done" } {
  if (!isLiveTerminalAgent(agent) || isBareShellAgentTarget(agent)) return false;
  if (agent.status !== "idle" && agent.status !== "done") return false;
  if ((agent.subagentsWorking ?? 0) !== 0) return false;
  if (opts.hasDirtyFiles) return false;
  return hostSupportsGuardedIdleClose(opts.device);
}

/**
 * Calls hostd `terminal.closeIfIdle` and returns `"closed"` ONLY when the host
 * explicitly confirms `{ outcome: "closed" }`.
 * Any other outcome (`notEligible`, `staleTarget`, `unsupported`, `unknownOutcome`,
 * malformed payloads) or thrown error returns `"fallback_confirm"` and NEVER falls back
 * to bare `terminal.kill`.
 */
export async function attemptGuardedIdleClose(
  agent: Agent,
  opts: {
    callRpc: GuardedIdleCloseRpcCaller;
    operationId?: string;
  },
): Promise<GuardedIdleCloseDecision> {
  if (!isLiveTerminalAgent(agent) || isBareShellAgentTarget(agent)) {
    return "fallback_confirm";
  }
  if (agent.status !== "idle" && agent.status !== "done") {
    return "fallback_confirm";
  }
  if ((agent.subagentsWorking ?? 0) !== 0) {
    return "fallback_confirm";
  }
  const params: GuardedIdleCloseRpcParams = {
    agent: agent.key,
    operationId: opts.operationId ?? createGuardedIdleCloseOperationId(agent.key),
    expectedStatus: agent.status,
    ...(typeof agent.sessionKey === "string" && agent.sessionKey.length > 0
      ? { expectedSessionKey: agent.sessionKey }
      : {}),
    ...(typeof agent.sessionClearedAt === "number"
      ? { expectedClearBoundaryTs: agent.sessionClearedAt }
      : {}),
  };
  try {
    const raw = await opts.callRpc(agent.deviceId, "terminal.closeIfIdle", params);
    if (raw && typeof raw === "object" && (raw as GuardedIdleCloseRpcResult).outcome === "closed") {
      return "closed";
    }
    return "fallback_confirm";
  } catch {
    return "fallback_confirm";
  }
}

/**
 * Returns the single eligible idle/done live Agent when `confirm` represents a single-target
 * close confirmation on a host with `capabilities.guardedIdleClose === true` and 0 dirty files.
 */
export function getSingleGuardedIdleCloseTarget(
  confirm: CloseConfirmState,
  devices: Readonly<Record<string, Device | undefined>>,
): (Agent & { status: "idle" | "done" }) | null {
  if (!confirm) return null;
  if (confirm.kind === "pane") {
    if (!confirm.protectedAgent || confirm.dirtyFile) return null;
    const device = devices[confirm.protectedAgent.deviceId];
    return isEligibleForGuardedIdleClose(confirm.protectedAgent, { device, hasDirtyFiles: false })
      ? confirm.protectedAgent
      : null;
  }
  if (confirm.closeMode === "hideOnly") return null;
  if (confirm.protectedAgents.length !== 1 || confirm.dirtyFiles.length !== 0) return null;
  const candidate = confirm.protectedAgents[0]!;
  const device = devices[candidate.deviceId];
  return isEligibleForGuardedIdleClose(candidate, { device, hasDirtyFiles: false }) ? candidate : null;
}

/** Maximum displayed name length in single-target close confirmation headings. */
export const CLOSE_CONFIRM_SINGLE_TITLE_MAX_CHARS = 48;

/** Maximum displayed name length in multi-tab close confirmation headings. */
export const CLOSE_CONFIRM_BATCH_TITLE_MAX_CHARS = 32;

/** Maximum number of unsaved file names listed inline in modal subtitles. */
export const CLOSE_CONFIRM_INLINE_DIRTY_NAME_LIMIT = 2;

/** Standard modal width (px) for 3-action close confirmations. */
export const TAB_CLOSE_MODAL_WIDTH_PX = 460;

/** Expanded modal width (px) when both live agents and saveable unsaved files coexist. */
export const TAB_CLOSE_MODAL_MIXED_WIDTH_PX = 500;

export type AgentCloseStatusCategory = "blocked" | "working" | "alive_done" | "alive_idle";

export type CloseConfirmMode = "killLive" | "hideOnly";

export type CloseConfirmState =
  | {
      kind: "tabs";
      tabs: ShellTab[];
      protectedAgents: Agent[];
      dirtyFiles: DirtyFilePaneEntry[];
      /** When `"hideOnly"`, closing keeps backend terminals alive (e.g. hide tab that also holds a dirty file). */
      closeMode?: CloseConfirmMode;
    }
  | {
      kind: "pane";
      tabId: string;
      paneId: string;
      protectedAgent?: Agent;
      dirtyFile?: DirtyFilePaneEntry;
    }
  | null;

export interface CountAgentPanesOutsideExclusion {
  tabIds?: ReadonlySet<string>;
  tabId?: string;
  paneId?: string;
}

export interface CollectProtectedCloseOptions {
  allTabs: readonly ShellTab[];
  findAgentByKey: (agentKey: string) => Agent | undefined;
  dirtyFilesByPaneId?: Readonly<Record<string, DirtyFilePaneEntry | undefined>>;
}

export interface CollectedCloseGuards {
  protectedAgents: Agent[];
  dirtyFiles: DirtyFilePaneEntry[];
}

export interface TabCloseConfirmCopy {
  title: string;
  subtitle: string;
  hideLabel: string;
}

/** True when `agent` is backed by a live host terminal (`hc` or `herdr`), never read-only `uniflo` history. */
export function isLiveTerminalAgent(agent: Agent | undefined | null): agent is Agent {
  return Boolean(agent && (agent.source === "hc" || agent.source === "herdr"));
}

/** True when an agent or terminal foreground command is actively working or awaiting confirmation. */
export function isBusyAgentStatus(agent: Pick<Agent, "status">): boolean {
  return agent.status === "working" || agent.status === "blocked";
}

/** True when the terminal is a bare shell or an agent pane that has already exited back to a bare shell. */
export function isBareShellAgentTarget(agent: Pick<Agent, "isShell" | "exitedToShell">): boolean {
  return Boolean(agent.isShell || agent.exitedToShell);
}

/**
 * Pure guard predicate deciding whether closing the last open pane of `agent`
 * MUST prompt with `TabCloseConfirmModal` before terminating the backend process.
 *
 * Protected targets (`true`):
 * - Any live non-bare-shell Agent (`isLiveTerminalAgent(agent) && !agent.isShell && !agent.exitedToShell`),
 *   regardless of status (`working`, `blocked`, `idle`, `done`, or `unknown`), so waiting/finished
 *   sessions are never accidentally terminated.
 * - Any live bare Shell (`isShell || exitedToShell`) running an active foreground task
 *   (`status === "working" || status === "blocked"`).
 *
 * Direct 1-click close (`false`):
 * - Missing / already-ended agents
 * - Read-only history sessions (`source === "uniflo"`)
 * - Idle / finished bare Shells (`isShell || exitedToShell` and not `working`/`blocked`)
 */
export function shouldConfirmClosingAgentTab(agent: Agent | undefined | null): agent is Agent {
  if (!isLiveTerminalAgent(agent)) return false;
  if (!isBareShellAgentTarget(agent)) return true;
  return isBusyAgentStatus(agent);
}

export function classifyProtectedAgentCloseStatus(agent: Pick<Agent, "status">): AgentCloseStatusCategory {
  if (agent.status === "blocked") return "blocked";
  if (agent.status === "working") return "working";
  if (agent.status === "done") return "alive_done";
  return "alive_idle";
}

/** Counts how many panes outside `excluded` still display `agentKey`. */
export function countAgentPanesOutsideTabs(
  allTabs: readonly ShellTab[],
  excluded: CountAgentPanesOutsideExclusion,
  agentKey: string,
): number {
  let count = 0;
  for (const tab of allTabs) {
    if (excluded.tabIds?.has(tab.id)) continue;
    for (const leaf of tabLeaves(tab)) {
      if (excluded.tabId === tab.id && excluded.paneId === leaf.id) continue;
      if (leaf.content.kind === "agent" && leaf.content.agentKey === agentKey) {
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Collects unique live agents inside `closingTabs` that require close confirmation,
 * skipping any agent that remains open in another pane outside `closingTabs`.
 */
export function collectProtectedCloseAgents(
  closingTabs: readonly ShellTab[],
  opts: Omit<CollectProtectedCloseOptions, "dirtyFilesByPaneId">,
): Agent[] {
  const closingIds = new Set(closingTabs.map((t) => t.id));
  const protectedAgents: Agent[] = [];
  const seen = new Set<string>();
  for (const tab of closingTabs) {
    for (const leaf of tabLeaves(tab)) {
      if (leaf.content.kind !== "agent") continue;
      if (seen.has(leaf.content.agentKey)) continue;
      if (countAgentPanesOutsideTabs(opts.allTabs, { tabIds: closingIds }, leaf.content.agentKey) > 0) {
        continue;
      }
      const agent = opts.findAgentByKey(leaf.content.agentKey);
      if (shouldConfirmClosingAgentTab(agent)) {
        seen.add(agent.key);
        protectedAgents.push(agent);
      }
    }
  }
  return protectedAgents;
}

/**
 * Collects both protected live agents AND unsaved dirty file panes across `closingTabs`
 * without letting either guard swallow the other.
 */
export function collectTabCloseGuards(
  closingTabs: readonly ShellTab[],
  opts: CollectProtectedCloseOptions,
): CollectedCloseGuards {
  const protectedAgents = collectProtectedCloseAgents(closingTabs, opts);
  const dirtyFiles: DirtyFilePaneEntry[] = [];
  const seenDirtyPanes = new Set<string>();
  const dirtyMap = opts.dirtyFilesByPaneId ?? {};
  for (const tab of closingTabs) {
    for (const leaf of tabLeaves(tab)) {
      if (leaf.content.kind !== "file") continue;
      if (seenDirtyPanes.has(leaf.id)) continue;
      const entry = dirtyMap[leaf.id];
      if (entry) {
        seenDirtyPanes.add(leaf.id);
        dirtyFiles.push(entry);
      }
    }
  }
  return { protectedAgents, dirtyFiles };
}

/** Evaluates close guards for a single pane inside a multi-pane split tab. */
export function collectPaneCloseGuards(
  tab: ShellTab,
  paneId: string,
  opts: CollectProtectedCloseOptions,
): { protectedAgent?: Agent; dirtyFile?: DirtyFilePaneEntry } {
  const leaf = tabLeaves(tab).find((l) => l.id === paneId);
  if (!leaf) return {};
  if (leaf.content.kind === "file") {
    const dirtyFile = opts.dirtyFilesByPaneId?.[leaf.id];
    return dirtyFile ? { dirtyFile } : {};
  }
  if (leaf.content.kind === "agent") {
    if (countAgentPanesOutsideTabs(opts.allTabs, { tabId: tab.id, paneId: leaf.id }, leaf.content.agentKey) > 0) {
      return {};
    }
    const agent = opts.findAgentByKey(leaf.content.agentKey);
    if (shouldConfirmClosingAgentTab(agent)) {
      return { protectedAgent: agent };
    }
  }
  return {};
}

export function clipCloseConfirmTitleName(
  name: string,
  max = CLOSE_CONFIRM_SINGLE_TITLE_MAX_CHARS,
): string {
  return name.length > max ? `${name.slice(0, max)}…` : name;
}

function formatDirtyFileNames(dirtyFiles: readonly DirtyFilePaneEntry[]): string {
  const listed = dirtyFiles
    .slice(0, CLOSE_CONFIRM_INLINE_DIRTY_NAME_LIMIT)
    .map((entry) => `「${clipCloseConfirmTitleName(entry.title, CLOSE_CONFIRM_BATCH_TITLE_MAX_CHARS)}」`);
  if (dirtyFiles.length > CLOSE_CONFIRM_INLINE_DIRTY_NAME_LIMIT) {
    return `${listed.join("、")} 等`;
  }
  return listed.join("、");
}

function summarizeProtectedAgentStatuses(agents: readonly Agent[]): string {
  let workingCount = 0;
  let blockedCount = 0;
  let aliveIdleCount = 0;
  for (const agent of agents) {
    const category = classifyProtectedAgentCloseStatus(agent);
    if (category === "working") workingCount += 1;
    else if (category === "blocked") blockedCount += 1;
    else aliveIdleCount += 1;
  }
  const parts: string[] = [];
  if (workingCount > 0) parts.push(`${workingCount} 个正在运行`);
  if (blockedCount > 0) parts.push(`${blockedCount} 个正在等待确认`);
  if (aliveIdleCount > 0) parts.push(`${aliveIdleCount} 个当前会话仍在后台存活`);
  return parts.join("、");
}

/** Builds accurate, status-aware Chinese confirmation copy for `TabCloseConfirmModal`. */
export function buildTabCloseConfirmCopy(confirm: NonNullable<CloseConfirmState>): TabCloseConfirmCopy {
  const isPane = confirm.kind === "pane";
  const unit = isPane ? "分屏" : "标签";
  const hideLabel = isPane ? "仅收起分屏" : "仅收起标签";
  const protectedAgents =
    confirm.kind === "pane"
      ? confirm.protectedAgent
        ? [confirm.protectedAgent]
        : []
      : confirm.protectedAgents;
  const dirtyFiles =
    confirm.kind === "pane"
      ? confirm.dirtyFile
        ? [confirm.dirtyFile]
        : []
      : confirm.dirtyFiles;
  const tabCount = confirm.kind === "tabs" ? confirm.tabs.length : 1;
  const hideOnlyMode = confirm.kind === "tabs" && confirm.closeMode === "hideOnly";
  const canSaveAllDirty =
    dirtyFiles.length > 0 && dirtyFiles.every((entry) => typeof entry.saveEdit === "function");

  if (protectedAgents.length === 0 && dirtyFiles.length > 0) {
    const singleDirty = dirtyFiles.length === 1 ? dirtyFiles[0]! : null;
    if (singleDirty && (isPane || tabCount === 1)) {
      return {
        title: `文件「${clipCloseConfirmTitleName(singleDirty.title, CLOSE_CONFIRM_SINGLE_TITLE_MAX_CHARS)}」有未保存的修改`,
        subtitle: hideOnlyMode
          ? "收起该标签前，你可以先保存改动，或直接放弃未保存的修改（后台终端进程不会被结束）。"
          : `关闭该${unit}前，你可以先保存改动，或直接放弃未保存的修改。`,
        hideLabel,
      };
    }
    if (singleDirty) {
      return {
        title: `关闭 ${tabCount} 个标签（含未保存文件「${clipCloseConfirmTitleName(singleDirty.title, CLOSE_CONFIRM_BATCH_TITLE_MAX_CHARS)}」）？`,
        subtitle: "该文件包含尚未保存的改动，你可以先保存后关闭，或直接放弃未保存的修改。",
        hideLabel,
      };
    }
    return {
      title: `关闭 ${tabCount} 个标签（含 ${dirtyFiles.length} 个未保存文件）？`,
      subtitle: `这些文件（${formatDirtyFileNames(dirtyFiles)}）包含尚未保存的改动，直接关闭将丢失未保存的内容。`,
      hideLabel,
    };
  }

  if (protectedAgents.length > 0 && dirtyFiles.length > 0) {
    const statusSummary = summarizeProtectedAgentStatuses(protectedAgents);
    const dirtyNames = formatDirtyFileNames(dirtyFiles);
    const title =
      tabCount === 1
        ? `关闭分屏标签（含 ${protectedAgents.length} 个存活会话与 ${dirtyFiles.length} 个未保存文件）？`
        : `关闭 ${tabCount} 个标签（含 ${protectedAgents.length} 个存活会话与 ${dirtyFiles.length} 个未保存文件）？`;
    const subtitle = canSaveAllDirty
      ? `其中包含 ${statusSummary}，且有 ${dirtyFiles.length} 个未保存文件（${dirtyNames}）。可先「保存文件并收起」保留后台会话且不丢失改动；直接「${hideLabel}」或「关闭并结束」将放弃未保存修改。`
      : `其中包含 ${statusSummary}，且有 ${dirtyFiles.length} 个未保存文件（${dirtyNames}）。选择「${hideLabel}」会保留后台会话但放弃未保存文件改动，选择「关闭并结束」将同时终止后台进程并放弃未保存改动。`;
    return { title, subtitle, hideLabel };
  }

  if (protectedAgents.length === 1) {
    const single = protectedAgents[0]!;
    const category = classifyProtectedAgentCloseStatus(single);
    const isShell = isBareShellAgentTarget(single);
    if (isPane || tabCount === 1) {
      const name = clipCloseConfirmTitleName(agentTitle(single), CLOSE_CONFIRM_SINGLE_TITLE_MAX_CHARS);
      if (category === "blocked") {
        return {
          title: `关闭正在等待确认的${unit}「${name}」？`,
          subtitle: isShell
            ? `该终端正在等待确认。你可以${hideLabel}让它在后台继续，或选择「关闭并结束」终止后台进程。`
            : `该 Agent 正在等待确认或回复。你可以${hideLabel}让它在后台继续，或选择「关闭并结束」终止后台进程。`,
          hideLabel,
        };
      }
      if (category === "working") {
        return {
          title: `关闭正在运行的${unit}「${name}」？`,
          subtitle: isShell
            ? `该终端正在运行前台命令。你可以${hideLabel}让它在后台继续，或选择「关闭并结束」终止后台进程。`
            : `该 Agent 正在运行中。你可以${hideLabel}让它在后台继续，或选择「关闭并结束」终止后台进程。`,
          hideLabel,
        };
      }
      if (category === "alive_done") {
        return {
          title: `关闭存活的 Agent ${unit}「${name}」？`,
          subtitle: `该 Agent 已完成本轮输出，当前会话仍在后台存活。你可以${hideLabel}让它在后台继续，或选择「关闭并结束」终止后台进程。`,
          hideLabel,
        };
      }
      return {
        title: `关闭存活的 Agent ${unit}「${name}」？`,
        subtitle: `该 Agent 当前会话仍在后台存活。你可以${hideLabel}让它在后台继续，或选择「关闭并结束」终止后台进程。`,
        hideLabel,
      };
    }

    const name = clipCloseConfirmTitleName(agentTitle(single), CLOSE_CONFIRM_BATCH_TITLE_MAX_CHARS);
    const others = tabCount - 1;
    if (category === "blocked") {
      return {
        title: `关闭正在等待确认的标签「${name}」及其他 ${others} 个标签？`,
        subtitle: "其中 1 个会话正在等待确认：选择「仅收起标签」会保留进程在后台继续，选择「关闭并结束」将终止后台进程。",
        hideLabel,
      };
    }
    if (category === "working") {
      return {
        title: `关闭正在运行的标签「${name}」及其他 ${others} 个标签？`,
        subtitle: "其中 1 个会话正在运行：选择「仅收起标签」会保留进程在后台继续，选择「关闭并结束」将终止后台进程。",
        hideLabel,
      };
    }
    return {
      title: `关闭存活的 Agent 标签「${name}」及其他 ${others} 个标签？`,
      subtitle: "其中 1 个 Agent 当前会话仍在后台存活：选择「仅收起标签」会保留进程在后台继续，选择「关闭并结束」将终止后台进程。",
      hideLabel,
    };
  }

  const statusSummary = summarizeProtectedAgentStatuses(protectedAgents);
  const title =
    tabCount === 1
      ? `关闭该分屏标签（含 ${protectedAgents.length} 个存活会话）？`
      : `关闭 ${tabCount} 个标签（含 ${protectedAgents.length} 个存活会话）？`;
  return {
    title,
    subtitle: `其中包含 ${statusSummary}：选择「${hideLabel}」会保留这些会话在后台继续，选择「关闭并结束」将终止后台进程。`,
    hideLabel,
  };
}
