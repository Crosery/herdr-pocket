/**
 * Pure session filtering, completed-state ("已完成"), cross-device project directory
 * disambiguation, per-server persisted locator state, row subtitle, and smart collapse
 * helpers for H5 / HarmonyOS mobile sessions views.
 */
import { sessionPreview, type Agent, type AgentStatus, type Device } from "@herdr-pocket/protocol";
import { promptStatus } from "../lib/agentPromptEvidence";
import { agentSpace, agentTitle, settingsStore } from "../lib/store";

export interface WebAgentErrorMeta {
  errored: boolean;
  statusNote: string;
  subagentsFailed: number;
  warningNote: string;
}

/**
 * Self-contained error & Swarm-failure reader for H5/HarmonyOS mobile web views.
 * Avoids importing extra symbols from `../shell/agentInfo` so cross-package mobile
 * shell stub harnesses keep working without adding mock dependencies.
 */
export function readWebAgentErrorMeta(agent: Agent | null | undefined): WebAgentErrorMeta {
  if (!agent) return { errored: false, statusNote: "", subagentsFailed: 0, warningNote: "" };
  const ext = agent as Agent & { subagentsFailed?: number; warningNote?: string };
  const subagentsFailed =
    typeof ext.subagentsFailed === "number" && Number.isFinite(ext.subagentsFailed) && ext.subagentsFailed > 0
      ? Math.floor(ext.subagentsFailed)
      : 0;
  return {
    errored: Boolean(agent.errored),
    statusNote: typeof agent.statusNote === "string" ? agent.statusNote.trim() : "",
    subagentsFailed,
    warningNote: typeof ext.warningNote === "string" ? ext.warningNote.trim() : "",
  };
}

const TRANSPORT_ERROR_FALLBACKS = new Set([
  "请求过于频繁，请稍后再试",
  "可用额度不足，请检查账户",
  "登录已失效，请重新连接",
  "没有操作权限，请检查授权",
  "连接失败，请检查网络后重试",
  "服务暂时不可用，请稍后重试",
  "会话遇到问题，请打开查看详情",
]);

const sessionPreviewCompat = sessionPreview as (
  raw?: string | null,
  opts?: { completed?: boolean; errored?: boolean },
) => string;

/**
 * Formats an H5/web session preview aligned with protocol `sessionPreview(raw, { completed, errored })`.
 * Guarantees healthy completed/working/idle rows containing JSON keywords (e.g. "network", "timeout", "429")
 * NEVER display synthesized transport-error copy.
 */
export function formatWebSessionPreview(
  raw: string | null | undefined,
  opts: { completed: boolean; errored: boolean; blocked: boolean },
): string {
  const rawTrim = raw?.trim() ?? "";
  if (!rawTrim) return "";
  const formatted = sessionPreviewCompat(raw, { completed: opts.completed, errored: opts.errored });
  if (!opts.errored && !opts.blocked && formatted !== rawTrim && TRANSPORT_ERROR_FALLBACKS.has(formatted)) {
    try {
      const parsed = JSON.parse(rawTrim) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of ["summary", "message", "text", "result", "title"]) {
          const val = parsed[key];
          if (typeof val === "string" && val.trim()) return val.trim();
        }
      }
    } catch {
      // Truncated JSON on healthy non-error row: omit silently rather than showing a false error.
    }
    return "";
  }
  return formatted;
}

/** Total-session threshold at which idle/offline rows default-collapse when active sessions exist. */
export const AUTO_COLLAPSE_IDLE_THRESHOLD = 12;
/** Project-count threshold for enabling default quiet-space collapsing in space directory mode. */
export const AUTO_COLLAPSE_SPACE_COUNT_THRESHOLD = 6;
/** Total-session threshold for enabling default quiet-space collapsing in space directory mode. */
export const AUTO_COLLAPSE_SPACE_TOTAL_THRESHOLD = 15;
/** LocalStorage prefix for per-server persisted mobile locator state. */
export const MOBILE_LOCATOR_STATE_STORAGE_PREFIX = "herdr-pocket-h5-locator-state:v1:";

export type SessionGroupKind = "blocked" | "working" | "done" | "idle" | "offline";

export interface MobileProjectSelection {
  readonly space: string;
  readonly deviceId: string | null;
}

export interface PersistedMobileLocatorState {
  readonly spaceFilter: string | null;
  readonly spaceDeviceId: string | null;
  readonly doneOnly: boolean;
  readonly activeOnly: boolean;
  readonly groupMode: "space" | "status";
}

export interface SpaceFilterChipSummary {
  /** Stable unique locator id (`${deviceId}\u0000${space}`). */
  readonly id: string;
  readonly space: string;
  readonly count: number;
  readonly blocked: number;
  readonly working: number;
  readonly done: number;
  readonly unreadDone: number;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly deviceNames: readonly string[];
  /** True when the same space name appears on >= 2 distinct hosts in the current scope. */
  readonly duplicateAcrossDevices: boolean;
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

const DEFAULT_LOCATOR_STATE: PersistedMobileLocatorState = Object.freeze({
  spaceFilter: null,
  spaceDeviceId: null,
  doneOnly: false,
  activeOnly: false,
  groupMode: "space",
});
const locatorMemory = new Map<string, PersistedMobileLocatorState>();

export function normalizeMobileLocatorScope(serverOverride?: string | null): string {
  const raw =
    serverOverride !== undefined ? serverOverride ?? "" : settingsStore.get()?.server ?? "";
  return raw.trim().replace(/\/+$/, "") || "default";
}

function locatorStorageKey(scope: string): string {
  return `${MOBILE_LOCATOR_STATE_STORAGE_PREFIX}${scope}`;
}

function sanitizeLocatorState(value: unknown): PersistedMobileLocatorState {
  if (!value || typeof value !== "object") return DEFAULT_LOCATOR_STATE;
  const rec = value as Record<string, unknown>;
  const spaceFilter = typeof rec.spaceFilter === "string" && rec.spaceFilter.trim() ? rec.spaceFilter.trim() : null;
  const spaceDeviceId =
    spaceFilter && typeof rec.spaceDeviceId === "string" && rec.spaceDeviceId.trim()
      ? rec.spaceDeviceId.trim()
      : null;
  const doneOnly = rec.doneOnly === true;
  const activeOnly = !doneOnly && rec.activeOnly === true;
  const groupMode = rec.groupMode === "status" ? "status" : "space";
  return { spaceFilter, spaceDeviceId, doneOnly, activeOnly, groupMode };
}

export function loadPersistedMobileLocatorState(
  serverOverride?: string | null,
): PersistedMobileLocatorState {
  const scope = normalizeMobileLocatorScope(serverOverride);
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(locatorStorageKey(scope));
      if (raw) {
        const parsed = sanitizeLocatorState(JSON.parse(raw));
        locatorMemory.set(scope, parsed);
        return parsed;
      }
    }
  } catch {
    // Fall back to in-memory copy on restricted storage or malformed JSON.
  }
  return locatorMemory.get(scope) ?? DEFAULT_LOCATOR_STATE;
}

export function savePersistedMobileLocatorState(
  serverOverride: string | null | undefined,
  state: PersistedMobileLocatorState,
): void {
  const scope = normalizeMobileLocatorScope(serverOverride);
  const clean = sanitizeLocatorState(state);
  locatorMemory.set(scope, clean);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(locatorStorageKey(scope), JSON.stringify(clean));
    }
  } catch {
    // Gracefully swallow QuotaExceededError / private-mode storage errors.
  }
}

export function resetPersistedMobileLocatorMemoryForTests(): void {
  locatorMemory.clear();
}

export function resolveActiveProjectSelection(
  selection: MobileProjectSelection | null,
  projects: readonly ProjectDirectoryEntry[],
): ProjectDirectoryEntry | null {
  if (!selection) return null;
  if (selection.deviceId) {
    return (
      projects.find((p) => p.space === selection.space && p.deviceId === selection.deviceId) ??
      null
    );
  }
  const matches = projects.filter((p) => p.space === selection.space);
  return matches.length === 1 ? matches[0]! : null;
}

export function matchesMobileProjectSelection(
  agent: Agent,
  selection: MobileProjectSelection | null,
): boolean {
  if (!selection) return true;
  if (agentSpace(agent) !== selection.space) return false;
  if (selection.deviceId && agent.deviceId !== selection.deviceId) return false;
  return true;
}

export function formatMobileProjectLabel(entry: ProjectDirectoryEntry | null): string | null {
  if (!entry) return null;
  return entry.duplicateAcrossDevices && entry.deviceName
    ? `${entry.space} · ${entry.deviceName}`
    : entry.space;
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
  if (agent.errored) return "blocked";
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
 * When the same space name exists on >= 2 distinct devices, splits it into
 * independent `(deviceId, space)` entries with `duplicateAcrossDevices: true`
 * so users never mix or mis-send across devices sharing a project name.
 */
export function buildProjectDirectory(
  agents: readonly Agent[],
  devices: Record<string, Device>,
  query?: string,
): ProjectDirectoryEntry[] {
  const devicesPerSpace = new Map<string, Set<string>>();
  for (const agent of agents) {
    const space = agentSpace(agent);
    if (!space) continue;
    let set = devicesPerSpace.get(space);
    if (!set) {
      set = new Set<string>();
      devicesPerSpace.set(space, set);
    }
    set.add(agent.deviceId);
  }

  const buckets = new Map<
    string,
    {
      id: string;
      space: string;
      deviceId: string;
      deviceName: string;
      duplicateAcrossDevices: boolean;
      count: number;
      blocked: number;
      working: number;
      done: number;
      unreadDone: number;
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
    const duplicateAcrossDevices = (devicesPerSpace.get(space)?.size ?? 0) > 1;
    const id = `${agent.deviceId}\u0000${space}`;
    const bucketKey = duplicateAcrossDevices ? id : space;
    const ts = agentActivityTs(agent);
    const devName = devices[agent.deviceId]?.name ?? agent.deviceId;
    const entry = buckets.get(bucketKey) ?? {
      id,
      space,
      deviceId: agent.deviceId,
      deviceName: devName,
      duplicateAcrossDevices,
      count: 0,
      blocked: 0,
      working: 0,
      done: 0,
      unreadDone: 0,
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
      if (!duplicateAcrossDevices) {
        entry.deviceId = agent.deviceId;
        entry.deviceName = devName;
        entry.id = id;
      }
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
    buckets.set(bucketKey, entry);
  }

  const q = (query ?? "").trim().toLowerCase();
  const out: ProjectDirectoryEntry[] = [];
  for (const info of buckets.values()) {
    const deviceNames = [...info.deviceNames].sort((a, b) => a.localeCompare(b));
    if (q) {
      const matched =
        info.space.toLowerCase().includes(q) ||
        info.deviceName.toLowerCase().includes(q) ||
        (info.repoHint?.toLowerCase().includes(q) ?? false) ||
        deviceNames.some((n) => n.toLowerCase().includes(q)) ||
        [...info.cwds].some((c) => c.includes(q));
      if (!matched) continue;
    }
    out.push({
      id: info.id,
      space: info.space,
      count: info.count,
      blocked: info.blocked,
      working: info.working,
      done: info.done,
      unreadDone: info.unreadDone,
      deviceId: info.deviceId,
      deviceName: info.deviceName,
      deviceNames,
      duplicateAcrossDevices: info.duplicateAcrossDevices,
      repoHint: info.repoHint,
      lastActiveAt: info.lastActiveAt,
    });
  }

  return out.sort(
    (a, b) =>
      b.blocked - a.blocked ||
      b.working - a.working ||
      b.done - a.done ||
      b.lastActiveAt - a.lastActiveAt ||
      b.count - a.count ||
      a.space.localeCompare(b.space) ||
      a.deviceName.localeCompare(b.deviceName),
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
  const errMeta = readWebAgentErrorMeta(agent);
  const isCompleted = !errMeta.errored && (agent.status === "done" || hasLastTurnDone(agent));
  const formattedPreview =
    opts.includePreview !== false
      ? formatWebSessionPreview(agent.preview, {
          completed: isCompleted,
          errored: errMeta.errored,
          blocked: agent.status === "blocked",
        })
      : "";
  const priorityAlertNote =
    errMeta.errored && errMeta.statusNote
      ? errMeta.statusNote
      : errMeta.warningNote
        ? errMeta.warningNote
        : errMeta.subagentsFailed > 0
          ? `${errMeta.subagentsFailed} 个子代理失败`
          : "";
  const preview = priorityAlertNote || formattedPreview;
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
