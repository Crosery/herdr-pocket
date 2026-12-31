import type { Agent, AgentStatus, Device } from "@herdr-pocket/protocol";
import { agentSpace, agentTab, agentTitle, basename } from "./format.ts";

/** Minimum distinct project spaces before quiet spaces auto-fold in space-grouped view. */
export const MOBILE_SPACE_AUTO_FOLD_MIN_SPACES = 6;
/** Minimum total sessions before quiet spaces auto-fold in space-grouped view. */
export const MOBILE_SPACE_AUTO_FOLD_MIN_AGENTS = 15;
/** Separator encoding `(deviceId, space)` into a unique composite project scope key. */
export const PROJECT_SCOPE_KEY_SEP = "\u0000";

export type AgentWithCompletion = Agent & {
  lastTurnDone?: boolean;
  dormant?: boolean;
  exitedToShell?: boolean;
};

/**
 * Authoritative project/space scope filter:
 * - `deviceId == null`: matches the project space across single-host or non-duplicated spaces.
 * - `deviceId != null`: locks strictly to `(deviceId, space)` so same-name projects on other hosts never mix in.
 */
export interface ActiveSpaceScope {
  space: string;
  deviceId?: string | null;
}

export interface ProjectSummaryItem {
  /** Unique directory key: `name` when single-device, `${deviceId}\u0000${name}` when duplicated across devices. */
  key: string;
  name: string;
  /** Authoritative deviceId when disambiguated across multiple hosts. */
  deviceId?: string;
  /** Display host name when disambiguated across multiple hosts. */
  deviceName?: string;
  /** True when >= 2 hosts carry the same project/space name and this row was split per host. */
  duplicateAcrossDevices: boolean;
  count: number;
  blocked: number;
  working: number;
  unreadDone: number;
  completed: number;
  latestTs: number;
  /** Distinct directory basenames under this project that differ from `name`. */
  repoNames: string[];
  /** Distinct host display names running sessions under this project. */
  hostNames: string[];
  deviceIds: string[];
  tone: "blocked" | "working" | "done" | "neutral";
}

/** Encodes an `ActiveSpaceScope` into a deterministic composite string key. */
export function encodeProjectScopeKey(scope: ActiveSpaceScope): string {
  return scope.deviceId ? `${scope.deviceId}${PROJECT_SCOPE_KEY_SEP}${scope.space}` : scope.space;
}

/** Parses either `${deviceId}\u0000${space}` or a plain space name into an `ActiveSpaceScope`. */
export function parseProjectScopeKey(raw: string | null | undefined): ActiveSpaceScope | null {
  if (typeof raw !== "string") return null;
  const sepIdx = raw.indexOf(PROJECT_SCOPE_KEY_SEP);
  if (sepIdx >= 0) {
    const deviceId = raw.slice(0, sepIdx).trim();
    const space = raw.slice(sepIdx + 1).trim();
    if (!space) return null;
    return { space, deviceId: deviceId || null };
  }
  const space = raw.trim();
  return space ? { space, deviceId: null } : null;
}

/** Normalizes persisted/runtime scope values (accepts object form or legacy string/encoded key). */
export function normalizeActiveSpaceScope(raw: unknown): ActiveSpaceScope | null {
  if (!raw) return null;
  if (typeof raw === "string") return parseProjectScopeKey(raw);
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as { space?: unknown; deviceId?: unknown };
  if (typeof rec.space !== "string") return null;
  const space = rec.space.trim();
  if (!space) return null;
  const deviceId = typeof rec.deviceId === "string" ? rec.deviceId.trim() : "";
  return { space, deviceId: deviceId || null };
}

/** Exact equality comparison between two nullable project scopes. */
export function sameActiveSpaceScope(
  a: ActiveSpaceScope | null | undefined,
  b: ActiveSpaceScope | null | undefined,
): boolean {
  const na = normalizeActiveSpaceScope(a);
  const nb = normalizeActiveSpaceScope(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  return na.space === nb.space && (na.deviceId ?? null) === (nb.deviceId ?? null);
}

/** Converts a directory row into its exact selection scope (locking `deviceId` when duplicated across hosts). */
export function projectItemToScope(proj: ProjectSummaryItem): ActiveSpaceScope {
  return {
    space: proj.name,
    deviceId: proj.duplicateAcrossDevices ? (proj.deviceId ?? null) : null,
  };
}

/** True when a directory entry matches the active project scope. */
export function matchesProjectSummaryItem(
  proj: ProjectSummaryItem,
  scope: ActiveSpaceScope | null | undefined,
): boolean {
  const clean = normalizeActiveSpaceScope(scope);
  if (!clean || proj.name !== clean.space) return false;
  if (proj.duplicateAcrossDevices) {
    return Boolean(clean.deviceId && proj.deviceId === clean.deviceId);
  }
  return !clean.deviceId || proj.deviceIds.includes(clean.deviceId);
}

/** Filters an agent strictly by space AND optional locked `deviceId` to prevent cross-machine mixing. */
export function matchesActiveSpaceScope(
  agent: Agent,
  scope: ActiveSpaceScope | null | undefined,
  getSpaceName: (a: Agent) => string | null = agentSpace,
): boolean {
  const clean = normalizeActiveSpaceScope(scope);
  if (!clean) return true;
  if (getSpaceName(agent) !== clean.space) return false;
  if (clean.deviceId && agent.deviceId !== clean.deviceId) return false;
  return true;
}

/** Collects project/space names that appear on 2 or more distinct host devices. */
export function collectDuplicateSpaceNames(
  agents: readonly Agent[],
  getSpaceName: (a: Agent) => string | null = agentSpace,
): Set<string> {
  const devicesBySpace = new Map<string, Set<string>>();
  for (const agent of agents) {
    const name = getSpaceName(agent);
    if (!name) continue;
    let set = devicesBySpace.get(name);
    if (!set) {
      set = new Set<string>();
      devicesBySpace.set(name, set);
    }
    set.add(agent.deviceId);
  }
  const dups = new Set<string>();
  for (const [name, ids] of devicesBySpace) {
    if (ids.size > 1) dups.add(name);
  }
  return dups;
}

/** Formats the active project chip/pill label, appending host name whenever disambiguated by deviceId. */
export function formatActiveSpaceScopeLabel(
  scope: ActiveSpaceScope | null | undefined,
  devices: Readonly<Record<string, Pick<Device, "id" | "name">>>,
  duplicateSpaceNames?: ReadonlySet<string>,
): string | null {
  const clean = normalizeActiveSpaceScope(scope);
  if (!clean) return null;
  if (clean.deviceId && (!duplicateSpaceNames || duplicateSpaceNames.has(clean.space))) {
    const hostName = devices[clean.deviceId]?.name?.trim() || clean.deviceId;
    return `${clean.space} · ${hostName}`;
  }
  return clean.space;
}

/**
 * Determines whether a session row must expose its host `deviceName` to prevent mis-sending:
 * - Always shown when multiple hosts exist and no single host is locked (or the row belongs to a different host).
 * - Always shown when the row's project/space name exists on >= 2 hosts (even inside a locked scope or space group).
 */
export function shouldShowRowDeviceName(input: {
  agent: Agent;
  hostCount: number;
  hostFilter: string | null;
  activeScope: ActiveSpaceScope | null | undefined;
  duplicateSpaceNames: ReadonlySet<string>;
  inSpace?: boolean;
  getSpaceName?: (a: Agent) => string | null;
}): boolean {
  if (input.hostCount <= 1) return false;
  const spaceName = (input.getSpaceName ?? agentSpace)(input.agent);
  if (spaceName && input.duplicateSpaceNames.has(spaceName)) return true;
  if (input.inSpace) return false;
  const lockedDeviceId = input.hostFilter ?? input.activeScope?.deviceId ?? null;
  if (!lockedDeviceId) return true;
  return input.agent.deviceId !== lockedDeviceId;
}

/**
 * Resolves a persisted project scope against the current live project directory.
 * - While the initial snapshot has not loaded (`!snapshotReady`), keeps the persisted preference intact.
 * - Once the live host snapshot is loaded (`snapshotReady`), gracefully falls back to `全部` (`null`)
 *   and flags `shouldClearSaved: true` if the saved project no longer exists.
 */
export function resolveActiveSpaceScope(input: {
  saved: ActiveSpaceScope | null | undefined;
  directory: readonly ProjectSummaryItem[];
  hostFilter: string | null;
  snapshotReady: boolean;
}): { active: ActiveSpaceScope | null; shouldClearSaved: boolean } {
  const saved = normalizeActiveSpaceScope(input.saved);
  if (!saved) return { active: null, shouldClearSaved: false };
  if (input.hostFilter && saved.deviceId && saved.deviceId !== input.hostFilter) {
    return { active: null, shouldClearSaved: true };
  }
  const matched = input.directory.find((proj) => matchesProjectSummaryItem(proj, saved));
  if (matched) {
    return { active: saved, shouldClearSaved: false };
  }
  if (!input.snapshotReady) {
    return { active: null, shouldClearSaved: false };
  }
  return { active: null, shouldClearSaved: true };
}

/**
 * Scopes V3 "需要你" rows and inbox extras against an active project filter:
 * - When `activeScope === null`: preserves global cross-host aggregation (`allNeedsYou` + all `extraNeedsYou`).
 * - When `activeScope != null`: keeps strictly blocked agents & agent-linked extras inside that scope,
 *   guaranteeing `count === needsYou.length + extras.length` so empty `需要你 · N` headers never render.
 */
export function resolveScopedNeedsYouRows<TExtra extends { agentKey?: string }>(input: {
  activeScope: ActiveSpaceScope | null | undefined;
  allNeedsYou: readonly Agent[];
  scopedNeedsYou: readonly Agent[];
  extraNeedsYou: readonly TExtra[];
  allAgentsByKey: ReadonlyMap<string, Agent>;
  getSpaceName?: (a: Agent) => string | null;
}): { needsYou: Agent[]; extras: TExtra[]; count: number } {
  const clean = normalizeActiveSpaceScope(input.activeScope);
  if (!clean) {
    const needsYou = [...input.allNeedsYou];
    const extras = [...input.extraNeedsYou];
    return { needsYou, extras, count: needsYou.length + extras.length };
  }
  const needsYou = [...input.scopedNeedsYou];
  const extras = input.extraNeedsYou.filter((item) => {
    const target = item.agentKey ? input.allAgentsByKey.get(item.agentKey) : undefined;
    return Boolean(target && matchesActiveSpaceScope(target, clean, input.getSpaceName));
  });
  return { needsYou, extras, count: needsYou.length + extras.length };
}

export interface SessionsTriagePartition {
  needsYou: Agent[];
  working: Agent[];
  done: Agent[];
  rest: Agent[];
}

type MobileAgentStatusInput = Pick<Agent, "status" | "errored" | "subagentsWorking">;

function resolveStatus(agent: MobileAgentStatusInput): AgentStatus {
  if (agent.errored || agent.status === "blocked") return "blocked";
  if (agent.status === "working" || (agent.subagentsWorking ?? 0) > 0) return "working";
  return agent.status;
}

function recentTs(agent: Agent): number {
  return agent.statusSince ?? agent.updatedAt;
}

function byRecentDesc(a: Agent, b: Agent): number {
  return recentTs(b) - recentTs(a);
}

/**
 * True when an online non-shell agent has an unviewed completion (`status === "done"`).
 */
export function isAgentUnreadDone(agent: Agent, online = true): boolean {
  if (!online) return false;
  const ext = agent as AgentWithCompletion;
  if (ext.isShell || ext.dormant || ext.exitedToShell || ext.errored) return false;
  return resolveStatus(agent) === "done";
}

/**
 * True when an online non-shell agent represents a completed turn — either unviewed
 * (`status === "done"`) or previously viewed (`status === "idle" && lastTurnDone === true`).
 */
export function isAgentCompleted(agent: Agent, online = true): boolean {
  if (!online) return false;
  const ext = agent as AgentWithCompletion;
  if (ext.isShell || ext.dormant || ext.exitedToShell || ext.errored) return false;
  const st = resolveStatus(agent);
  if (st === "done") return true;
  return st === "idle" && ext.lastTurnDone === true;
}

/**
 * Comparator for completed agents: unviewed `status === "done"` strictly first,
 * then most recently updated (`statusSince ?? updatedAt` descending).
 */
export function compareCompletedAgents(a: Agent, b: Agent): number {
  const aUnread = isAgentUnreadDone(a, true) ? 1 : 0;
  const bUnread = isAgentUnreadDone(b, true) ? 1 : 0;
  if (aUnread !== bUnread) return bUnread - aUnread;
  return byRecentDesc(a, b);
}

/**
 * Unified V3 session triage partition:
 * - `needsYou`: online non-shell blocked agents (recent first)
 * - `working`: online working agents (including idle parents with active subagents)
 * - `done`: completed agents (`status === "done"` or `idle && lastTurnDone`), unread first
 * - `rest`: remaining online idle & offline agents
 */
export function partitionSessionsTriageCore(
  agents: readonly Agent[],
  isOnline: (a: Agent) => boolean,
): SessionsTriagePartition {
  const needsYou: Agent[] = [];
  const working: Agent[] = [];
  const done: Agent[] = [];
  const rest: Agent[] = [];

  for (const agent of agents) {
    if (!isOnline(agent)) {
      rest.push(agent);
      continue;
    }
    const ext = agent as AgentWithCompletion;
    const st = resolveStatus(agent);
    if (st === "blocked" && !ext.isShell && !ext.exitedToShell && !ext.dormant) {
      needsYou.push(agent);
    } else if (st === "working") {
      working.push(agent);
    } else if (isAgentCompleted(agent, true)) {
      done.push(agent);
    } else {
      rest.push(agent);
    }
  }

  needsYou.sort(byRecentDesc);
  working.sort(byRecentDesc);
  done.sort(compareCompletedAgents);
  rest.sort(byRecentDesc);
  return { needsYou, working, done, rest };
}

/**
 * Builds the searchable project/space directory ordered by live urgency:
 * `blocked > working > unreadDone > completed > latest activity > name`.
 *
 * Cross-device disambiguation:
 * - Single-device spaces remain a concise row with `key = spaceName`, `duplicateAcrossDevices = false`.
 * - Spaces appearing on `>= 2` devices split into independent `(deviceId, spaceName)` entries with
 *   `key = ${deviceId}\u0000${spaceName}`, `deviceId`, `deviceName`, and `duplicateAcrossDevices = true`
 *   so tapping selects strictly that host's project without mixing another machine's sessions.
 */
export function buildMobileProjectDirectory(
  agents: readonly Agent[],
  devices: Readonly<Record<string, Pick<Device, "id" | "name" | "online">>>,
  isOnline: (a: Agent) => boolean,
  getSpaceName: (a: Agent) => string | null = agentSpace,
): ProjectSummaryItem[] {
  const duplicateNames = collectDuplicateSpaceNames(agents, getSpaceName);
  const byProject = new Map<
    string,
    {
      key: string;
      name: string;
      deviceId?: string;
      deviceName?: string;
      duplicateAcrossDevices: boolean;
      count: number;
      blocked: number;
      working: number;
      unreadDone: number;
      completed: number;
      latestTs: number;
      repos: Set<string>;
      hosts: Set<string>;
      deviceIds: Set<string>;
    }
  >();

  for (const agent of agents) {
    const name = getSpaceName(agent);
    if (!name) continue;
    const duplicate = duplicateNames.has(name);
    const hostName = devices[agent.deviceId]?.name?.trim() || agent.deviceId;
    const key = duplicate ? encodeProjectScopeKey({ space: name, deviceId: agent.deviceId }) : name;
    const cur = byProject.get(key) ?? {
      key,
      name,
      deviceId: duplicate ? agent.deviceId : undefined,
      deviceName: duplicate ? hostName : undefined,
      duplicateAcrossDevices: duplicate,
      count: 0,
      blocked: 0,
      working: 0,
      unreadDone: 0,
      completed: 0,
      latestTs: 0,
      repos: new Set<string>(),
      hosts: new Set<string>(),
      deviceIds: new Set<string>(),
    };
    cur.count += 1;
    cur.latestTs = Math.max(cur.latestTs, recentTs(agent));
    cur.deviceIds.add(agent.deviceId);
    if (hostName) cur.hosts.add(hostName);

    const repoDir = agent.cwd ? basename(agent.cwd).trim() : "";
    if (repoDir && repoDir.toLowerCase() !== name.toLowerCase()) {
      cur.repos.add(repoDir);
    }

    const online = isOnline(agent);
    if (online) {
      const st = resolveStatus(agent);
      if (st === "blocked") cur.blocked += 1;
      else if (st === "working") cur.working += 1;
      if (isAgentUnreadDone(agent, true)) cur.unreadDone += 1;
      if (isAgentCompleted(agent, true)) cur.completed += 1;
    }
    byProject.set(key, cur);
  }

  const priorityRank = (item: ProjectSummaryItem): number => {
    if (item.blocked > 0) return 0;
    if (item.working > 0) return 1;
    if (item.unreadDone > 0) return 2;
    if (item.completed > 0) return 3;
    return 4;
  };

  return [...byProject.values()]
    .map((info): ProjectSummaryItem => ({
      key: info.key,
      name: info.name,
      deviceId: info.deviceId,
      deviceName: info.deviceName,
      duplicateAcrossDevices: info.duplicateAcrossDevices,
      count: info.count,
      blocked: info.blocked,
      working: info.working,
      unreadDone: info.unreadDone,
      completed: info.completed,
      latestTs: info.latestTs,
      repoNames: [...info.repos],
      hostNames: [...info.hosts],
      deviceIds: [...info.deviceIds],
      tone:
        info.blocked > 0
          ? "blocked"
          : info.working > 0
            ? "working"
            : info.completed > 0
              ? "done"
              : "neutral",
    }))
    .sort(
      (a, b) =>
        priorityRank(a) - priorityRank(b) ||
        b.latestTs - a.latestTs ||
        a.name.localeCompare(b.name) ||
        (a.deviceName ?? "").localeCompare(b.deviceName ?? ""),
    );
}

/** Instant case-insensitive project directory filter across project name, repo dir basenames, and host names. */
export function filterMobileProjectDirectory(
  projects: readonly ProjectSummaryItem[],
  query: string,
): ProjectSummaryItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...projects];
  return projects.filter(
    (proj) =>
      proj.name.toLowerCase().includes(q) ||
      (proj.deviceName ? proj.deviceName.toLowerCase().includes(q) : false) ||
      proj.repoNames.some((r) => r.toLowerCase().includes(q)) ||
      proj.hostNames.some((h) => h.toLowerCase().includes(q)),
  );
}

/**
 * Auto-folds idle/offline-only project groups once a user has many spaces (>= 6) and
 * many sessions (>= 15), keeping projects with `blocked`, `working`, or unread `done`
 * expanded. Small lists (< 6 spaces or < 15 sessions) stay 100% expanded.
 */
export function shouldAutoFoldQuietSpaceGroup(input: {
  foldKey: string;
  canFold: boolean;
  spaceCount: number;
  totalAgents: number;
  blocked: number;
  working: number;
  unreadDone: number;
  explicitlyFoldedGroups: readonly string[];
  manuallyExpandedSpaceFolds: ReadonlySet<string>;
}): boolean {
  if (!input.canFold) return false;
  if (input.explicitlyFoldedGroups.includes(input.foldKey)) return true;
  if (input.manuallyExpandedSpaceFolds.has(input.foldKey)) return false;
  if (
    input.spaceCount < MOBILE_SPACE_AUTO_FOLD_MIN_SPACES ||
    input.totalAgents < MOBILE_SPACE_AUTO_FOLD_MIN_AGENTS
  ) {
    return false;
  }
  return input.blocked === 0 && input.working === 0 && input.unreadDone === 0;
}

/**
 * Builds crisp secondary disambiguation tokens for an agent row so 10+ sessions inside
 * the same project remain immediately distinguishable:
 * - Preserves `agentTab(agent)` (e.g., `"酒馆"`, `"3"`) even in `inSpace/plainTitle` mode
 *   whenever it differs from the space name and row title.
 * - Includes `basename(agent.cwd)` when distinct from space name, tab, and title.
 * - Appends optional `deviceName` and `preview` summary without duplicate segments.
 */
export function buildSessionDisambiguatorParts(
  agent: Agent,
  options: {
    includeSpace: boolean;
    deviceName?: string | null;
    preview?: string | null;
  },
): string[] {
  const spaceName = agentSpace(agent);
  const tabName = agentTab(agent);
  const title = agentTitle(agent).trim();
  const repoDir = agent.cwd ? basename(agent.cwd).trim() : "";
  const seenLower = new Set<string>();
  const out: string[] = [];

  const titleLower = title.toLowerCase();
  const spaceLower = spaceName?.toLowerCase() ?? "";

  const pushUnique = (raw: string | null | undefined, skipIfSameAsTitle = false, skipIfSameAsSpace = false) => {
    const clean = raw?.trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (skipIfSameAsTitle && lower === titleLower) return;
    if (skipIfSameAsSpace && spaceLower && lower === spaceLower) return;
    if (seenLower.has(lower)) return;
    seenLower.add(lower);
    out.push(clean);
  };

  if (options.includeSpace) {
    pushUnique(spaceName, false, false);
  }
  pushUnique(tabName, true, true);
  pushUnique(repoDir, true, true);
  pushUnique(options.deviceName, false, false);
  pushUnique(options.preview, false, false);
  return out;
}

/**
 * Pure fold-toggle state transition covering explicit folds and auto-folded status/space groups.
 * Tapping any currently folded group (explicit or auto-folded) immediately expands it; tapping
 * an expanded group collapses it.
 */
export function computeNextAgentFoldState(input: {
  key: string;
  currentlyFolded: boolean;
  explicitlyFoldedGroups: readonly string[];
  manuallyExpandedGroups: ReadonlySet<string>;
}): { foldedGroups: string[]; manuallyExpandedGroups: Set<string> } {
  const { key, currentlyFolded, explicitlyFoldedGroups } = input;
  const nextExpanded = new Set(input.manuallyExpandedGroups);
  if (currentlyFolded) {
    nextExpanded.add(key);
    return {
      foldedGroups: explicitlyFoldedGroups.filter((k) => k !== key),
      manuallyExpandedGroups: nextExpanded,
    };
  }
  nextExpanded.delete(key);
  return {
    foldedGroups: explicitlyFoldedGroups.includes(key)
      ? [...explicitlyFoldedGroups]
      : [...explicitlyFoldedGroups, key],
    manuallyExpandedGroups: nextExpanded,
  };
}

export type ClassicStatusGroupKey = "blocked" | "working" | "done" | "idle" | "offline";

export interface ClassicStatusSection {
  key: ClassicStatusGroupKey;
  title: string;
  count: number;
  folded: boolean;
  data: Agent[];
}

export interface ClassicSpaceGroup {
  fold: string;
  host: string;
  space: string | null;
  counts: Record<AgentStatus, number>;
  offline: boolean;
  folded: boolean;
  data: Agent[];
  total: number;
}

export interface ClassicHostSpaceGroups {
  host: Device;
  fold: string;
  folded: boolean;
  groups: ClassicSpaceGroup[];
  count: number;
  counts: Record<AgentStatus, number>;
}

const CLASSIC_STATUS_GROUPS: readonly { key: ClassicStatusGroupKey; title: string }[] = [
  { key: "blocked", title: "需要你" },
  { key: "working", title: "进行中" },
  { key: "done", title: "已完成" },
  { key: "idle", title: "空闲" },
  { key: "offline", title: "离线" },
];
const SPACE_ITEM_RANK: Record<AgentStatus, number> = { blocked: 0, working: 1, done: 2, idle: 3, unknown: 3 };
const UNSPACED_SENTINEL = "__none__";

/** Builds a deterministic online-first, name-sorted host list covering devices & orphan agent host IDs. */
export function buildOrderedHostList(
  devices: Readonly<Record<string, Device>>,
  agentsByHost: Readonly<Record<string, readonly Agent[]>>,
): Device[] {
  const list = Object.values(devices).filter((d) => d.kind === "host");
  for (const id of Object.keys(agentsByHost)) {
    if (!devices[id]) {
      list.push({ id, name: id, kind: "host", online: false, createdAt: 0, lastSeenAt: 0 });
    }
  }
  return list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

/** Groups agents by `(deviceId, spaceName)` for V3 space-grouped rest section, newest activity first. */
export function groupAgentsByHostSpace(
  agents: readonly Agent[],
  getSpaceName: (a: Agent) => string | null = agentSpace,
): Array<{ foldKey: string; hostId: string; spaceName: string | null; items: Agent[] }> {
  const map = new Map<string, { foldKey: string; hostId: string; spaceName: string | null; items: Agent[] }>();
  for (const a of agents) {
    const sp = getSpaceName(a) ?? UNSPACED_SENTINEL;
    const key = `space:${a.deviceId}:${sp}`;
    const existing = map.get(key);
    if (existing) existing.items.push(a);
    else map.set(key, { foldKey: key, hostId: a.deviceId, spaceName: sp === UNSPACED_SENTINEL ? null : sp, items: [a] });
  }
  return [...map.values()].sort(
    (x, y) => Number(x.spaceName === null) - Number(y.spaceName === null) || recentTs(y.items[0]!) - recentTs(x.items[0]!),
  );
}

/** Builds status-grouped Classic Agents sections (completed includes unread `done` + `lastTurnDone`). */
export function buildClassicAgentStatusSections(input: {
  agents: readonly Agent[];
  totalInScope: number;
  activeCount: number;
  canFold: boolean;
  isOnline: (a: Agent) => boolean;
  isFolded: (groupKey: ClassicStatusGroupKey) => boolean;
}): ClassicStatusSection[] {
  const by: Record<ClassicStatusGroupKey, Agent[]> = { blocked: [], working: [], done: [], idle: [], offline: [] };
  for (const agent of input.agents) {
    const online = input.isOnline(agent);
    const st = resolveStatus(agent);
    const g: ClassicStatusGroupKey = !online
      ? "offline"
      : st === "blocked" || st === "working"
        ? st
        : isAgentCompleted(agent, true)
          ? "done"
          : "idle";
    by[g].push(agent);
  }
  return CLASSIC_STATUS_GROUPS.filter((g) => by[g.key].length > 0).map((g) => {
    const folded = input.isFolded(g.key);
    const sorted = g.key === "done" ? by[g.key].sort(compareCompletedAgents) : by[g.key].sort(byRecentDesc);
    return { key: g.key, title: g.title, count: by[g.key].length, folded, data: folded ? [] : sorted };
  });
}

/**
 * Builds host -> space grouped Classic Agents sections with smart auto-folding for
 * large multi-project workspaces (>= 6 spaces & >= 15 sessions) while keeping small
 * lists 100% expanded.
 */
export function buildClassicAgentSpaceGroups(input: {
  agents: readonly Agent[];
  hosts: readonly Device[];
  canFold: boolean;
  explicitlyFoldedGroups: readonly string[];
  manuallyExpandedSpaceFolds: ReadonlySet<string>;
  getSpaceName?: (a: Agent) => string | null;
}): ClassicHostSpaceGroups[] {
  const getSpaceName = input.getSpaceName ?? agentSpace;
  const byHost = new Map<string, Map<string, Agent[]>>();
  let totalSpaces = 0;
  let totalShown = 0;
  for (const a of input.agents) {
    totalShown += 1;
    const sp = getSpaceName(a) ?? UNSPACED_SENTINEL;
    const m = byHost.get(a.deviceId) ?? new Map<string, Agent[]>();
    if (!m.has(sp)) totalSpaces += 1;
    byHost.set(a.deviceId, m);
    m.set(sp, [...(m.get(sp) ?? []), a]);
  }
  const out: ClassicHostSpaceGroups[] = [];
  for (const h of input.hosts) {
    const m = byHost.get(h.id);
    if (!m) continue;
    const groups: (ClassicSpaceGroup & { unreadDone: number })[] = [];
    let count = 0;
    const hostStatusCounts: Record<AgentStatus, number> = { blocked: 0, working: 0, done: 0, idle: 0, unknown: 0 };
    for (const [sp, list] of m) {
      const c: Record<AgentStatus, number> = { blocked: 0, working: 0, done: 0, idle: 0, unknown: 0 };
      let unreadDone = 0;
      for (const a of list) {
        if (h.online) {
          const st = resolveStatus(a);
          if (st === "blocked" || st === "working") {
            c[st] += 1;
            hostStatusCounts[st] += 1;
          } else if (isAgentCompleted(a, true)) {
            c.done += 1;
            hostStatusCounts.done += 1;
            if (isAgentUnreadDone(a, true)) unreadDone += 1;
          } else {
            c[st] += 1;
            hostStatusCounts[st] += 1;
          }
        }
      }
      list.sort((x, y) => {
        if (!h.online) return byRecentDesc(x, y);
        const rx = isAgentCompleted(x, true) ? SPACE_ITEM_RANK.done : SPACE_ITEM_RANK[resolveStatus(x)];
        const ry = isAgentCompleted(y, true) ? SPACE_ITEM_RANK.done : SPACE_ITEM_RANK[resolveStatus(y)];
        if (rx !== ry) return rx - ry;
        return rx === SPACE_ITEM_RANK.done ? compareCompletedAgents(x, y) : byRecentDesc(x, y);
      });
      const fold = `space:${h.id}:${sp}`;
      const folded = shouldAutoFoldQuietSpaceGroup({
        foldKey: fold,
        canFold: input.canFold,
        spaceCount: totalSpaces,
        totalAgents: totalShown,
        blocked: c.blocked,
        working: c.working,
        unreadDone,
        explicitlyFoldedGroups: input.explicitlyFoldedGroups,
        manuallyExpandedSpaceFolds: input.manuallyExpandedSpaceFolds,
      });
      count += list.length;
      groups.push({
        fold,
        host: h.id,
        space: sp === UNSPACED_SENTINEL ? null : sp,
        counts: c,
        unreadDone,
        offline: !h.online,
        folded,
        data: folded ? [] : list,
        total: list.length,
      });
    }
    groups.sort((x, y) => {
      if ((x.space === null) !== (y.space === null)) return x.space === null ? 1 : -1;
      const r = (g: ClassicSpaceGroup & { unreadDone: number }) =>
        g.counts.blocked ? 0 : g.counts.working ? 1 : g.unreadDone ? 2 : g.counts.done ? 3 : 4;
      const latest = (g: ClassicSpaceGroup) =>
        Math.max(0, ...(m.get(g.space ?? UNSPACED_SENTINEL) ?? []).map(recentTs));
      return r(x) - r(y) || latest(y) - latest(x);
    });
    const hostFold = `host:${h.id}`;
    out.push({
      host: h,
      fold: hostFold,
      folded: input.canFold && input.explicitlyFoldedGroups.includes(hostFold),
      groups,
      count,
      counts: hostStatusCounts,
    });
  }
  return out;
}


