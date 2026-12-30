/**
 * Pure session filtering, completed-state ("已完成"), project directory, row subtitle,
 * and smart collapse helpers for H5 / HarmonyOS mobile sessions views.
 */
import { sessionPreview, type Agent, type AgentStatus, type Device } from "@herdr-pocket/protocol";
import { promptStatus } from "../lib/agentPromptEvidence";
import { agentSpace, agentTitle } from "../lib/store";

/** Total-session threshold at which idle/offline rows default-collapse when active sessions exist. */
export const AUTO_COLLAPSE_IDLE_THRESHOLD = 12;
/** Project-count threshold for enabling default quiet-space collapsing in space directory mode. */
export const AUTO_COLLAPSE_SPACE_COUNT_THRESHOLD = 6;
/** Total-session threshold for enabling default quiet-space collapsing in space directory mode. */
export const AUTO_COLLAPSE_SPACE_TOTAL_THRESHOLD = 15;

export type SessionGroupKind = "blocked" | "working" | "done" | "idle" | "offline";

export interface SpaceFilterChipSummary {
  readonly space: string;
  readonly count: number;
  readonly blocked: number;
  readonly working: number;
  readonly done: number;
  readonly unreadDone: number;
  readonly deviceId: string;
  readonly deviceNames: readonly string[];
  readonly repoHint?: string;
  readonly lastActiveAt: number;
}

export type ProjectDirectoryEntry = SpaceFilterChipSummary;

export interface AutoCollapsePolicyInput {
  readonly totalCount: number;
  readonly activeCount: number;
  readonly hasSearch: boolean;
  readonly hasFilter: boolean;
}

export interface AutoCollapseSpaceDirectoryInput {
  readonly spaceCount: number;
  readonly totalCount: number;
  readonly hasSearch: boolean;
  readonly hasFilter: boolean;
}

export interface SessionCountSummary {
  readonly total: number;
  readonly active: number;
  readonly blocked: number;
  readonly working: number;
  readonly done: number;
}

/** Extracts the tab/pane segment after `" / "` in `agent.where` (e.g. `"proj / 酒馆"` -> `"酒馆"`). */
export function agentTab(a: Pick<Agent, "where">): string | null {
  const rest = a.where?.split(" / ").slice(1).join(" / ").trim();
  return rest || null;
}

/** Returns the trailing folder name of a path, or null when empty. */
export function cwdBasename(cwd: string | undefined): string | null {
  if (!cwd) return null;
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : null;
}

export function hasLastTurnDone(agent: Partial<Agent>): boolean {
  return Boolean((agent as { readonly lastTurnDone?: boolean }).lastTurnDone);
}

export function classifySessionGroup(agent: Agent, devices: Record<string, Device>): SessionGroupKind {
  if (!devices[agent.deviceId]?.online) return "offline";
  const status = promptStatus(agent);
  if (status === "blocked") return "blocked";
  if (status === "working" || (agent.subagentsWorking ?? 0) > 0) return "working";
  return status === "done" ? "done" : "idle";
}

/**
 * Returns true for online non-shell sessions whose turn finished:
 * either unread `done` or idle with backend-persisted `lastTurnDone: true`.
 */
export function isCompletedSession(agent: Agent, devices: Record<string, Device>): boolean {
  if (!devices[agent.deviceId]?.online) return false;
  if (agent.isShell || agent.dormant || agent.exitedToShell) return false;
  const group = classifySessionGroup(agent, devices);
  return group === "done" || (group === "idle" && hasLastTurnDone(agent));
}

/** Display group that promotes online non-shell `lastTurnDone` idle sessions to `"done"`. */
export function classifyDisplaySessionGroup(agent: Agent, devices: Record<string, Device>): SessionGroupKind {
  if (isCompletedSession(agent, devices)) return "done";
  const group = classifySessionGroup(agent, devices);
  if (group === "done") return "idle";
  return group;
}

export function isActiveSessionGroup(group: SessionGroupKind): boolean {
  return group === "blocked" || group === "working";
}

export function isQuietSessionGroup(group: SessionGroupKind): boolean {
  return group === "idle" || group === "offline";
}

export function matchesSessionStatusMode(
  group: SessionGroupKind,
  opts: { readonly activeOnly: boolean; readonly statusFilter: AgentStatus | null },
): boolean {
  if (opts.activeOnly) return isActiveSessionGroup(group);
  if (opts.statusFilter) return group === opts.statusFilter;
  return true;
}

export function summarizeSessionCounts(
  agents: readonly Agent[],
  devices: Record<string, Device>,
): SessionCountSummary {
  let active = 0;
  let blocked = 0;
  let working = 0;
  let done = 0;
  for (const agent of agents) {
    const g = classifyDisplaySessionGroup(agent, devices);
    if (g === "blocked") {
      blocked += 1;
      active += 1;
    } else if (g === "working") {
      working += 1;
      active += 1;
    } else if (g === "done") {
      done += 1;
    }
  }
  return { total: agents.length, active, blocked, working, done };
}

export function shouldAutoCollapseQuietSessions(input: AutoCollapsePolicyInput): boolean {
  return (
    input.totalCount >= AUTO_COLLAPSE_IDLE_THRESHOLD &&
    input.activeCount > 0 &&
    !input.hasSearch &&
    !input.hasFilter
  );
}

export function isQuietGroupFolded(opts: {
  readonly group: SessionGroupKind;
  readonly autoCollapseQuiet: boolean;
  readonly manualFoldOverride: boolean | undefined;
  readonly hasSearchOrFilter: boolean;
}): boolean {
  if (opts.hasSearchOrFilter) return false;
  if (opts.manualFoldOverride !== undefined) return opts.manualFoldOverride;
  return opts.autoCollapseQuiet && isQuietSessionGroup(opts.group);
}

export function shouldAutoCollapseSpaceDirectory(input: AutoCollapseSpaceDirectoryInput): boolean {
  return (
    input.spaceCount >= AUTO_COLLAPSE_SPACE_COUNT_THRESHOLD &&
    input.totalCount >= AUTO_COLLAPSE_SPACE_TOTAL_THRESHOLD &&
    !input.hasSearch &&
    !input.hasFilter
  );
}

export function isSpaceDirectoryRowFolded(opts: {
  readonly blocked: number;
  readonly working: number;
  readonly unreadDone: number;
  readonly autoCollapseDirectory: boolean;
  readonly collapseAllSpaces: boolean;
  readonly manualOverride: boolean | undefined;
  readonly hasSearchOrFilter: boolean;
}): boolean {
  if (opts.hasSearchOrFilter) return false;
  if (opts.manualOverride !== undefined) return opts.manualOverride;
  if (opts.collapseAllSpaces) return true;
  if (opts.autoCollapseDirectory) {
    return opts.blocked === 0 && opts.working === 0 && opts.unreadDone === 0;
  }
  return false;
}

function shortHomePath(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const trimmed = cwd.trim();
  if (!trimmed) return undefined;
  return trimmed
    .replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
}

function agentActivityTs(a: Agent): number {
  return a.statusSince ?? a.updatedAt ?? 0;
}

/**
 * Builds the sorted project directory (`blocked > working > done > recent`).
 * Optional `query` filters by project name, directory hint, or host name.
 */
export function buildProjectDirectory(
  agents: readonly Agent[],
  devices: Record<string, Device>,
  query?: string,
): ProjectDirectoryEntry[] {
  const bySpace = new Map<
    string,
    {
      count: number;
      blocked: number;
      working: number;
      done: number;
      unreadDone: number;
      deviceId: string;
      deviceNames: Set<string>;
      repoHint?: string;
      repoHintTs: number;
      cwds: Set<string>;
      lastActiveAt: number;
    }
  >();

  for (const agent of agents) {
    const space = agentSpace(agent);
    if (!space) continue;
    const ts = agentActivityTs(agent);
    const devName = devices[agent.deviceId]?.name ?? agent.deviceId;
    const entry = bySpace.get(space) ?? {
      count: 0,
      blocked: 0,
      working: 0,
      done: 0,
      unreadDone: 0,
      deviceId: agent.deviceId,
      deviceNames: new Set<string>(),
      repoHint: undefined,
      repoHintTs: -1,
      cwds: new Set<string>(),
      lastActiveAt: 0,
    };
    entry.count += 1;
    if (devName) entry.deviceNames.add(devName);
    if (ts >= entry.lastActiveAt) {
      entry.lastActiveAt = ts;
      entry.deviceId = agent.deviceId;
    }
    const rawGroup = classifySessionGroup(agent, devices);
    const displayGroup = classifyDisplaySessionGroup(agent, devices);
    if (displayGroup === "blocked") entry.blocked += 1;
    else if (displayGroup === "working") entry.working += 1;
    else if (displayGroup === "done") entry.done += 1;
    if (rawGroup === "done" && !agent.isShell && !agent.dormant && !agent.exitedToShell) {
      entry.unreadDone += 1;
    }
    const shortCwd = shortHomePath(agent.cwd);
    if (shortCwd) {
      entry.cwds.add(shortCwd.toLowerCase());
      if (ts >= entry.repoHintTs) {
        entry.repoHintTs = ts;
        entry.repoHint = shortCwd;
      }
    }
    bySpace.set(space, entry);
  }

  const q = (query ?? "").trim().toLowerCase();
  const list: Array<{ item: ProjectDirectoryEntry; cwds: Set<string> }> = [];
  for (const [space, info] of bySpace.entries()) {
    const deviceNames = [...info.deviceNames].sort((a, b) => a.localeCompare(b));
    if (q) {
      const matched =
        space.toLowerCase().includes(q) ||
        (info.repoHint?.toLowerCase().includes(q) ?? false) ||
        deviceNames.some((n) => n.toLowerCase().includes(q)) ||
        [...info.cwds].some((c) => c.includes(q));
      if (!matched) continue;
    }
    list.push({
      cwds: info.cwds,
      item: {
        space,
        count: info.count,
        blocked: info.blocked,
        working: info.working,
        done: info.done,
        unreadDone: info.unreadDone,
        deviceId: info.deviceId,
        deviceNames,
        repoHint: info.repoHint,
        lastActiveAt: info.lastActiveAt,
      },
    });
  }

  return list
    .map((x) => x.item)
    .sort(
      (a, b) =>
        b.blocked - a.blocked ||
        b.working - a.working ||
        b.done - a.done ||
        b.lastActiveAt - a.lastActiveAt ||
        b.count - a.count ||
        a.space.localeCompare(b.space),
    );
}

export function buildSpaceFilterChips(
  agents: readonly Agent[],
  devices: Record<string, Device>,
): SpaceFilterChipSummary[] {
  return buildProjectDirectory(agents, devices);
}

/**
 * Builds an informative, deduplicated row subtitle distinguishing multiple sessions
 * inside the same project via tab name (`agentTab`), distinct folder basename, host, and preview.
 */
export function buildSessionRowSubtitle(
  agent: Agent,
  opts: {
    readonly showSpace?: boolean;
    readonly hostName?: string | null;
    readonly statusWord?: string | null;
    readonly includePreview?: boolean;
  } = {},
): string {
  const title = agentTitle(agent);
  const space = agentSpace(agent) ?? null;
  const tab = agentTab(agent);
  const dir = cwdBasename(agent.cwd);
  const preview = opts.includePreview !== false ? sessionPreview(agent.preview) : "";
  const seen = new Set<string>([title.toLowerCase()]);
  const parts: string[] = [];
  const push = (val: string | null | undefined) => {
    const trimmed = val?.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    parts.push(trimmed);
  };

  if (opts.showSpace) push(space);
  if (tab && tab.toLowerCase() !== space?.toLowerCase()) push(tab);
  if (dir && dir.toLowerCase() !== space?.toLowerCase()) push(dir);
  push(opts.hostName);
  push(opts.statusWord);
  if (agent.turn && !preview) push(`第 ${agent.turn} 轮`);
  push(preview);

  return parts.join(" · ") || shortHomePath(agent.cwd) || agent.harness;
}
