import {
  hasLegacyRecurringSideSchedule,
  type Agent,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";

/** Maximum retained historical space names per stable `(deviceId, spaceId)` or `agentKey`. */
const MAX_RETAINED_SPACE_ALIASES = 12;

export type CalendarScopeLiveAgent = Pick<
  Agent,
  "key" | "deviceId" | "where" | "spaceId" | "tabId" | "sessionKey" | "isShell" | "exitedToShell" | "updatedAt"
>;

export interface CalendarScopeAgentInput {
  agentKey: string;
  deviceId?: string;
  where?: string;
  spaceName?: string;
  spaceId?: string;
  tabId?: string;
  sessionKey?: string;
  agentCwd?: string;
  isShell?: boolean;
  exitedToShell?: boolean;
  spaceAliases?: readonly string[];
}

export interface SpaceRenameEntry {
  deviceId: string;
  spaceId: string;
  currentName?: string;
  previousNames: string[];
  updatedAt: number;
}

export interface AgentSpaceEntry {
  deviceId: string;
  spaceId?: string;
  currentSpaceName?: string;
  sessionKey?: string;
  tabId?: string;
  previousSpaceNames: string[];
  updatedAt: number;
}

export interface SpaceRenameIndex {
  unavailable?: boolean;
  spacesByStableKey: Map<string, SpaceRenameEntry>;
  agentsByKey: Map<string, AgentSpaceEntry>;
  taskBindings: Map<string, CalendarTaskBinding>;
}

/** A task's original assigned turn is private Relay evidence, not a user-editable hint. */
export interface CalendarTaskBinding {
  taskId: string;
  assignment: string;
  agentKey: string;
  deviceId?: string;
  spaceId?: string;
  tabId?: string;
  sessionKey?: string;
  captured: boolean;
}

export interface TaskSpaceIdentityHint {
  deviceId?: string;
  spaceId?: string;
}

export type CalendarScopeReason =
  | "assigned_agent_match"
  | "stable_space_id_match"
  | "device_space_match"
  | "device_renamed_alias_match"
  | "unique_space_name_match"
  | "renamed_space_alias_match"
  | "unscoped_global_task"
  | "not_open"
  | "identity_unavailable"
  | "recurring"
  | "agent_is_shell"
  | "assigned_to_other_agent"
  | "session_mismatch"
  | "other_device"
  | "other_space_id"
  | "missing_agent_space_id"
  | "other_space_name"
  | "ambiguous_cross_device_space"
  | "ambiguous_same_device_space"
  | "other_tab"
  | "unscoped_disallowed";

export interface ScopedCalendarTaskDecision {
  task: WorkspaceTask;
  eligible: boolean;
  reason: CalendarScopeReason;
  /** Eligibility only gates identity scope; completion MUST still be proven by turn evidence. */
  requiresCompletionEvidence: true;
}

export interface CalendarCandidateScopeResult {
  eligibleTasks: WorkspaceTask[];
  eligibleTaskIds: Set<string>;
  decisions: ScopedCalendarTaskDecision[];
}

export interface CalendarCandidateScopeOptions {
  liveAgents?: readonly CalendarScopeLiveAgent[];
  identityIndex?: SpaceRenameIndex;
  taskIdentityHints?: ReadonlyMap<string, TaskSpaceIdentityHint>;
  allowUnscopedTasks?: boolean;
}

function cleanText(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normName(raw?: string | null): string {
  return (raw ?? "").normalize("NFKC").trim().toLowerCase();
}

export function stableSpaceKey(deviceId: string, spaceId: string): string {
  return JSON.stringify([deviceId, spaceId]);
}

function isRecurringTask(task: WorkspaceTask): boolean {
  return Boolean(task.recurrence) || Boolean(task.sourceRef?.startsWith("preset:")) || hasLegacyRecurringSideSchedule(task);
}

/** Extracts the display space prefix from `Agent.where` (`"space / tab"` -> `"space"`). Never fabricates IDs. */
export function parseWhereSpaceName(where?: string): string | undefined {
  const clean = cleanText(where);
  if (!clean) return undefined;
  const sep = clean.indexOf(" / ");
  return sep < 0 ? clean : cleanText(clean.slice(0, sep));
}

/** Extracts `<deviceId>` from `<deviceId>/<source>:<localId>`, or `undefined` when malformed. */
export function extractDeviceIdFromAgentKey(agentKey?: string): string | undefined {
  const clean = cleanText(agentKey);
  if (!clean) return undefined;
  const slash = clean.indexOf("/");
  return slash > 0 ? cleanText(clean.slice(0, slash)) : undefined;
}

export function createSpaceRenameIndex(): SpaceRenameIndex {
  return { spacesByStableKey: new Map(), agentsByKey: new Map(), taskBindings: new Map() };
}

function appendAlias(previous: string[], oldName: string | undefined, nextName: string | undefined): string[] {
  const nextNorm = normName(nextName);
  const kept = previous.filter((n) => {
    const k = normName(n);
    return k.length > 0 && k !== nextNorm;
  });
  const oldClean = cleanText(oldName);
  const oldNorm = normName(oldClean);
  if (oldClean && oldNorm && oldNorm !== nextNorm) {
    const deduped = kept.filter((n) => normName(n) !== oldNorm);
    deduped.push(oldClean);
    return deduped.slice(-MAX_RETAINED_SPACE_ALIASES);
  }
  return kept.slice(-MAX_RETAINED_SPACE_ALIASES);
}

/**
 * Records live agent space names keyed by authoritative `(deviceId, spaceId)` and `agent.key`
 * so space renames remain traceable without fabricating IDs for older hosts that omit `spaceId`.
 */
export function recordSpaceIdentitySnapshot(
  index: SpaceRenameIndex,
  agents: readonly CalendarScopeLiveAgent[],
  nowMs: number = Date.now(),
  onSpaceChanged?: (entry: SpaceRenameEntry) => void,
): void {
  for (const agent of agents) {
    const spaceName = parseWhereSpaceName(agent.where);
    const spaceId = cleanText(agent.spaceId);
    const ts = typeof agent.updatedAt === "number" && Number.isFinite(agent.updatedAt) ? agent.updatedAt : nowMs;

    if (spaceId && cleanText(agent.deviceId)) {
      const key = stableSpaceKey(agent.deviceId, spaceId);
      const prev = index.spacesByStableKey.get(key);
      const currentName = spaceName ?? prev?.currentName;
      const recorded: SpaceRenameEntry = {
        deviceId: agent.deviceId,
        spaceId,
        ...(currentName ? { currentName } : {}),
        previousNames: appendAlias(prev?.previousNames ?? [], prev?.currentName, currentName),
        updatedAt: Math.max(prev?.updatedAt ?? 0, ts),
      };
      if (currentName && currentName !== prev?.currentName) onSpaceChanged?.(recorded);
      index.spacesByStableKey.set(key, recorded);
    }

    const prevAgent = index.agentsByKey.get(agent.key);
    const sameSpace = prevAgent?.deviceId === agent.deviceId && prevAgent.spaceId === spaceId &&
      (spaceId || (prevAgent.sessionKey === agent.sessionKey && prevAgent.tabId === agent.tabId));
    const nextSpaceName = spaceName ?? (sameSpace ? prevAgent?.currentSpaceName : undefined);
    index.agentsByKey.set(agent.key, {
      deviceId: agent.deviceId, sessionKey:agent.sessionKey, tabId:agent.tabId,
      ...(spaceId ? { spaceId } : {}),
      ...(nextSpaceName ? { currentSpaceName: nextSpaceName } : {}),
      previousSpaceNames: sameSpace
        ? appendAlias(prevAgent?.previousSpaceNames ?? [], prevAgent?.currentSpaceName, nextSpaceName)
        : [],
      updatedAt: Math.max(prevAgent?.updatedAt ?? 0, ts),
    });
  }
}

/**
 * Resolves all known space display names (current + historical rename aliases) for an agent
 * anchored to its `(deviceId, spaceId)` or `agent.key`.
 */
export function resolveSpaceAliasNames(
  agent: Pick<CalendarScopeAgentInput, "deviceId" | "where" | "spaceName" | "spaceId" | "spaceAliases"> & {
    key?: string;
    agentKey?: string;
  },
  index?: SpaceRenameIndex,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw?: string | null) => {
    const clean = cleanText(raw);
    const key = normName(clean);
    if (!clean || !key || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };

  push(agent.spaceName);
  push(parseWhereSpaceName(agent.where));
  for (const extra of agent.spaceAliases ?? []) push(extra);

  if (index) {
    const agentKey = cleanText(agent.agentKey ?? agent.key);
    const deviceId = cleanText(agent.deviceId) ?? extractDeviceIdFromAgentKey(agentKey);
    const spaceId = cleanText(agent.spaceId);
    if (deviceId && spaceId) {
      const sp = index.spacesByStableKey.get(stableSpaceKey(deviceId, spaceId));
      if (sp) {
        push(sp.currentName);
        for (const old of sp.previousNames) push(old);
      }
    }
    if (agentKey) {
      const ag = index.agentsByKey.get(agentKey);
      if (ag && ag.deviceId === deviceId && ag.spaceId === spaceId) {
        push(ag.currentSpaceName);
        for (const old of ag.previousSpaceNames) push(old);
      }
    }
  }
  return out;
}

/** A name is not an identity. Tabs of one stable space count once; unrelated
 * spaces on the same device must not be collapsed into a single candidate. */
function ambiguousSpace(
  target: string, current: CalendarScopeAgentInput,
  options: CalendarCandidateScopeOptions, deviceFilter?: string,
): "ambiguous_cross_device_space" | "ambiguous_same_device_space" | undefined {
  const devices = new Set<string>();
  const identities = new Set<string>();
  const add = (device: string | undefined, space: string | undefined, agentKey: string) => {
    if (!device || (deviceFilter && device !== deviceFilter)) return;
    devices.add(device);
    identities.add(space ? stableSpaceKey(device, space) : JSON.stringify([device, null, agentKey]));
  };
  add(current.deviceId ?? extractDeviceIdFromAgentKey(current.agentKey),current.spaceId,current.agentKey);
  for (const a of options.liveAgents ?? []) {
    if (a.isShell || a.exitedToShell || a.key === current.agentKey) continue;
    if (resolveSpaceAliasNames(a, options.identityIndex).some(n => normName(n) === target)) {
      add(a.deviceId, a.spaceId, a.key);
    }
  }
  // A disconnected machine can still own the task. A different machine coming
  // online first after a Relay restart does not inherit its outstanding work.
  for (const sp of options.identityIndex?.spacesByStableKey.values() ?? []) {
    if (normName(sp.currentName) === target || sp.previousNames.some(n => normName(n) === target)) {
      add(sp.deviceId, sp.spaceId, "");
    }
  }
  if (devices.size > 1) return "ambiguous_cross_device_space";
  if (identities.size > 1) return "ambiguous_same_device_space";
  return undefined;
}

/** Exact persisted session evidence can link a renamed task even if Relay never
 * received an old-name heartbeat. It is not an alias for unrelated tasks. */
export function confirmedSnapshotSpace(
  task: WorkspaceTask, agent: {agentKey?: string; sessionKey?: string; deviceId?: string},
): string | undefined {
  const snap = task.trace?.sessionSnapshot;
  if (!snap?.agentKey || snap.agentKey !== agent.agentKey || !snap.sessionKey || snap.sessionKey !== agent.sessionKey) return;
  if (snap.deviceId && snap.deviceId !== (agent.deviceId ?? extractDeviceIdFromAgentKey(agent.agentKey))) return;
  return parseWhereSpaceName(snap.spaceName);
}

/**
 * Pure identity-scoping gate for calendar task auto-completion and wake candidate selection.
 *
 * Guarantees:
 * 1. Tasks explicitly assigned to another `assigneeAgentKey` or pinned to another `deviceId`/`spaceId`
 *    never enter scope (closing Tier-1, Tier-3, Tier-4, and Layer-2 cross-device wrong auto-strikes).
 * 2. Renamed spaces keep continuity via `(deviceId, spaceId)` / recorded aliases without matching sibling spaces.
 * 3. Unowned legacy `spaceKey`-only tasks stay conservative whenever >1 device owns that display name.
 * 4. Entering scope NEVER implies completion — downstream completion evidence verification remains mandatory.
 */
export function scopeOpenCalendarTasksForAgent(
  tasks: readonly WorkspaceTask[],
  agent: CalendarScopeAgentInput,
  options: CalendarCandidateScopeOptions = {},
): CalendarCandidateScopeResult {
  const allowUnscoped = options.allowUnscopedTasks !== false;
  const agentDeviceId = cleanText(agent.deviceId) ?? extractDeviceIdFromAgentKey(agent.agentKey);
  const agentSpaceId = cleanText(agent.spaceId);
  const agentSpaceName = cleanText(agent.spaceName) ?? parseWhereSpaceName(agent.where);
  const agentSessionKey = cleanText(agent.sessionKey);
  const agentAliases = resolveSpaceAliasNames(agent, options.identityIndex);
  const agentAliasNorms = new Set(agentAliases.map(normName));
  const agentSpaceNorm = normName(agentSpaceName);

  const decisions: ScopedCalendarTaskDecision[] = [];
  const eligibleTasks: WorkspaceTask[] = [];
  const eligibleTaskIds = new Set<string>();

  const decide = (task: WorkspaceTask, eligible: boolean, reason: CalendarScopeReason) => {
    decisions.push({ task, eligible, reason, requiresCompletionEvidence: true });
    if (eligible) {
      eligibleTasks.push(task);
      eligibleTaskIds.add(task.id);
    }
  };

  for (const task of tasks) {
    if (task.status === "done") { decide(task, false, "not_open"); continue; }
    if (options.identityIndex?.unavailable) { decide(task, false, "identity_unavailable"); continue; }
    if (isRecurringTask(task)) { decide(task, false, "recurring"); continue; }
    if (agent.isShell || agent.exitedToShell) { decide(task, false, "agent_is_shell"); continue; }

    const assignee = cleanText(task.assigneeAgentKey);
    const snap = task.trace?.sessionSnapshot;
    const hint = options.taskIdentityHints?.get(task.id);
    const pin = options.identityIndex?.taskBindings.get(task.id);
    const snapshotAgent = cleanText(snap?.agentKey);
    const owner = assignee ?? snapshotAgent ?? pin?.agentKey;
    const taskDeviceId = cleanText(hint?.deviceId) ?? cleanText(snap?.deviceId)
      ?? cleanText(pin?.deviceId) ?? extractDeviceIdFromAgentKey(owner);
    const taskSpaceId = cleanText(hint?.spaceId) ?? cleanText(pin?.spaceId);

    if (owner) {
      if ([owner, snapshotAgent, pin?.agentKey].some(k => k && k !== agent.agentKey)) {
        decide(task, false, "assigned_to_other_agent"); continue;
      }
      if ((pin?.captured && cleanText(pin.sessionKey) !== agentSessionKey)
        || (cleanText(snap?.sessionKey) && cleanText(snap?.sessionKey) !== agentSessionKey)) {
        decide(task, false, "session_mismatch"); continue;
      }
      if ([taskDeviceId, snap?.deviceId, pin?.deviceId, extractDeviceIdFromAgentKey(owner)].some(id => id && id !== agentDeviceId)) {
        decide(task, false, "other_device"); continue;
      }
      if (pin?.tabId && pin.tabId !== agent.tabId) { decide(task, false, "other_tab"); continue; }
      if ([taskSpaceId, pin?.spaceId].some(id => id && id !== agentSpaceId)) {
        decide(task, false, agentSpaceId ? "other_space_id" : "missing_agent_space_id"); continue;
      }
      decide(task, true, "assigned_agent_match"); continue;
    }

    const taskSpaceKey = cleanText(task.spaceKey) ?? cleanText(snap?.spaceName);

    if (taskDeviceId && taskDeviceId !== agentDeviceId) {
      decide(task, false, "other_device");
      continue;
    }

    if (taskDeviceId && taskSpaceId) {
      if (!agentSpaceId) { decide(task, false, "missing_agent_space_id"); continue; }
      decide(task, agentSpaceId === taskSpaceId, agentSpaceId === taskSpaceId ? "stable_space_id_match" : "other_space_id");
      continue;
    }

    if (taskDeviceId) {
      if (!taskSpaceKey) { decide(task, true, "device_space_match"); continue; }
      const target = normName(taskSpaceKey);
      const ambiguous = ambiguousSpace(target, agent, options, taskDeviceId);
      if (ambiguous) { decide(task, false, ambiguous); continue; }
      if (agentSpaceNorm === target) { decide(task, true, "device_space_match"); continue; }
      if (agentAliasNorms.has(target)) { decide(task, true, "device_renamed_alias_match"); continue; }
      decide(task, false, "other_space_name");
      continue;
    }

    if (taskSpaceKey) {
      const target = normName(taskSpaceKey);
      const isDirect = agentSpaceNorm === target;
      const isAlias = !isDirect && agentAliasNorms.has(target);
      if (!isDirect && !isAlias) {
        decide(task, false, "other_space_name");
        continue;
      }
      const ambiguous = ambiguousSpace(target, agent, options);
      if (ambiguous) { decide(task, false, ambiguous); continue; }
      decide(task, true, isAlias ? "renamed_space_alias_match" : "unique_space_name_match");
      continue;
    }

    decide(task, allowUnscoped, allowUnscoped ? "unscoped_global_task" : "unscoped_disallowed");
  }

  return { eligibleTasks, eligibleTaskIds, decisions };
}
