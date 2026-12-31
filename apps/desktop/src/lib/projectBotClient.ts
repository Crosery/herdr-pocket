/**
 * Desktop REST client & reactive store for Project Managers, Attributed Proxy Cards,
 * lossless Hand-to-Bot session handover, on-demand `pbproxy:` hydration, and read-only Advisor consultations.
 */
import {
  ADVISOR_READ_ONLY_BADGE_LABEL,
  ADVISOR_TABLE_COLUMNS,
  BOT_ALLOWED_TOOLS, BOT_EXECUTION_KEYS, botModelToChat, type BotExecutionFields,
  PROJECT_BOT_API_PREFIX,
  PROJECT_BOT_DEFAULT_COLORS,
  PROJECT_BOT_OVERVIEW_PATH,
  createEmptyProjectStatusCounts,
  isValidProjectItemCardKind,
  isValidProjectItemStatus,
  normalizeCollabBotLinkedSpaces,
  parseProjectProxyMarker,
  type AdvisorOptionRow,
  type AdvisorRecommendationTable,
  type AdvisorRiskTier,
  type AdvisorTriggerKind,
  type CollabBotLinkedSpace,
  type ProjectAlignmentSpec,
  type ProjectAlignmentValidationResult,
  type ProjectBotOverviewEntry,
  type ProjectBotOverviewSnapshot,
  type ProjectBotRecord,
  type ProjectHandoverMessage,
  type ProjectItemCardKind,
  type ProjectItemRecord,
  type ProjectItemReply,
  type ProjectItemStatus,
} from "@herdr-pocket/protocol";
import { isOfficialBotAvatarId, normalizeBotAvatarId } from "./botAvatars";
import { isConfirmedHttpNotFound } from "./botRoomGuards";
import {
  clearAllProjectBotTombstones,
  clearProjectBotDeleted,
  isProjectBotDeleted,
  markProjectBotDeleted,
} from "./deletionTombstones";
import { isMockServer } from "./mock";
import { getActiveToken, restRequest } from "./relay";
import { createStore, settingsStore } from "./store";

const PROJECT_BOT_API_TIMEOUT_MS = 12_000;
export const PROJECT_BOT_ENTER_EVENT = "pocket:enter-project-bot";
export const COLLAB_BOT_ENTER_SPACE_EVENT = "pocket:enter-linked-space";

export interface EnterLinkedSpaceDetail {
  space: CollabBotLinkedSpace;
  botName?: string;
}

export interface ProjectBotExtendedFields extends BotExecutionFields {
  deviceId?: string;
  spaceId?: string;
  spaceName?: string;
  linkedSpaces?: CollabBotLinkedSpace[];
  roleKind?: ProjectBotRecord["roleKind"];
  specialty?: string;
  skills?: string[];
  handoffGrants?: string[];
  boundAgentKey?: string;
  templateId?: ProjectBotRecord["templateId"];
  avatarId?: string;
}

const VALID_BOT_ROLE_KINDS = new Set<NonNullable<ProjectBotRecord["roleKind"]>>([
  "project",
  "specialist",
  "reviewer",
  "ops",
]);

const VALID_BOT_TEMPLATE_IDS = new Set<NonNullable<ProjectBotRecord["templateId"]>>([
  "project_pm",
  "code_reviewer",
  "deep_researcher",
  "ops_watcher",
]);

export function normalizeBotRoleKind(raw: unknown): ProjectBotRecord["roleKind"] | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "pm") return "project";
  return VALID_BOT_ROLE_KINDS.has(trimmed as NonNullable<ProjectBotRecord["roleKind"]>)
    ? (trimmed as NonNullable<ProjectBotRecord["roleKind"]>)
    : undefined;
}

export function normalizeBotTemplateId(raw: unknown): ProjectBotRecord["templateId"] | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return VALID_BOT_TEMPLATE_IDS.has(trimmed as NonNullable<ProjectBotRecord["templateId"]>)
    ? (trimmed as NonNullable<ProjectBotRecord["templateId"]>)
    : undefined;
}

export type ExtendedProjectBotRecord = ProjectBotRecord & ProjectBotExtendedFields;

export interface ProjectBotClientState {
  overview: ProjectBotOverviewSnapshot | null;
  itemsByProject: Record<string, ProjectItemRecord[]>;
  loading: boolean;
  drawerOpen: boolean;
  drawerProjectId: string | null;
  error: string | null;
}

export const projectBotStore = createStore<ProjectBotClientState>({
  overview: null,
  itemsByProject: {},
  loading: false,
  drawerOpen: false,
  drawerProjectId: null,
  error: null,
});

const inFlightItemHydrations = new Map<string, Promise<ProjectItemRecord | null>>();
let overviewRead = 0;
let projectSession = 0;
const projectRevisions = new Map<string, number>();
const projectScope = (id: string) => projectSession + ":" + (projectRevisions.get(id) ?? 0);

/** Pin the current identity, not just its reusable project id, across asynchronous reads. */
export function captureProjectIdentity(id: string) {
  const scope = projectScope(id);
  return () => scope === projectScope(id);
}

function retiredProjectIds(before: ProjectBotOverviewSnapshot | null, after: ProjectBotOverviewSnapshot | null) {
  if (!before || !after) return [];
  const current = new Map(after.projects.map(({ bot }) => [bot.projectId, bot.createdAt]));
  return before.projects.filter(({ bot }) => current.get(bot.projectId) !== bot.createdAt).map(({ bot }) => bot.projectId);
}

/** Retire cached work across every entry point, including changes reported by a different viewer. */
export function observeRemovedBots(retire: (id: string) => void) {
  let previous = projectBotStore.get().overview;
  return projectBotStore.subscribe(() => {
    const current = projectBotStore.get().overview;
    if (previous === current) return;
    const old = previous;
    previous = current;
    for (const id of retiredProjectIds(old, current)) retire(id);
  });
}

export { parseProjectProxyMarker };

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function normalizeAdvisorTable(raw: unknown): AdvisorRecommendationTable | null {
  const rec = asRecord(raw);
  if (!rec || !Array.isArray(rec.rows)) return null;
  const rows: AdvisorOptionRow[] = [];
  for (const r of rec.rows) {
    const obj = asRecord(r);
    if (!obj) continue;
    rows.push({
      option: typeof obj.option === "string" ? obj.option : "",
      pros: typeof obj.pros === "string" ? obj.pros : "",
      cons: typeof obj.cons === "string" ? obj.cons : "",
      blastRadiusAndComplexity: typeof obj.blastRadiusAndComplexity === "string" ? obj.blastRadiusAndComplexity : "",
      conditionalRecommendation: typeof obj.conditionalRecommendation === "string" ? obj.conditionalRecommendation : "",
    });
  }
  return {
    columns: ADVISOR_TABLE_COLUMNS,
    rows,
    preferredOption: typeof rec.preferredOption === "string" ? rec.preferredOption : rows[0]?.option ?? "",
    plainLanguageSummary: typeof rec.plainLanguageSummary === "string" ? rec.plainLanguageSummary : "",
    trigger: typeof rec.trigger === "string" ? (rec.trigger as AdvisorTriggerKind) : "pm_tradeoff",
    readOnly: true,
    badgeLabel: typeof rec.badgeLabel === "string" && rec.badgeLabel.trim() ? rec.badgeLabel : ADVISOR_READ_ONLY_BADGE_LABEL,
    tokenEstimate: typeof rec.tokenEstimate === "number" && Number.isFinite(rec.tokenEstimate) ? rec.tokenEstimate : 0,
    ...(typeof rec.premiseAttackCount === "number" ? { premiseAttackCount: rec.premiseAttackCount } : {}),
  };
}

function executionFields(raw: BotExecutionFields): BotExecutionFields {
  if (!BOT_EXECUTION_KEYS.some(key => raw[key] !== undefined)) return {};
  const { dailyTurnLimit, allowedTools } = raw;
  let model;
  try { model = botModelToChat(raw); }
  catch { return { enabled: false }; }
  return {
    ...model, ...(typeof dailyTurnLimit === "number" && Number.isSafeInteger(dailyTurnLimit) && dailyTurnLimit >= 0 && { dailyTurnLimit }),
    ...(Array.isArray(allowedTools) && { allowedTools: allowedTools.filter(t => BOT_ALLOWED_TOOLS.includes(t)) }),
  };
}

export function normalizeProjectBotRecord(raw: unknown): ExtendedProjectBotRecord | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.projectId !== "string" || !rec.projectId.trim()) return null;
  return {
    ...executionFields(rec),
    projectId: rec.projectId.trim(),
    name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : rec.projectId.trim(),
    repoPath: typeof rec.repoPath === "string" ? rec.repoPath : "",
    color: typeof rec.color === "string" && rec.color.trim() ? rec.color : PROJECT_BOT_DEFAULT_COLORS[0],
    soulSummary: typeof rec.soulSummary === "string" ? rec.soulSummary : "",
    memorySummary: typeof rec.memorySummary === "string" ? rec.memorySummary : "",
    secretGrants: Array.isArray(rec.secretGrants) ? rec.secretGrants.filter((x): x is string => typeof x === "string") : [],
    advisorEnabled: rec.advisorEnabled !== false,
    createdAt: typeof rec.createdAt === "number" ? rec.createdAt : 0,
    updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : 0,
    ...(typeof rec.deviceId === "string" && rec.deviceId.trim() ? { deviceId: rec.deviceId.trim() } : {}),
    ...(typeof rec.spaceId === "string" && rec.spaceId.trim() ? { spaceId: rec.spaceId.trim() } : {}),
    ...(typeof rec.spaceName === "string" && rec.spaceName.trim() ? { spaceName: rec.spaceName.trim() } : {}),
    ...(Array.isArray(rec.linkedSpaces) ? { linkedSpaces: normalizeCollabBotLinkedSpaces(rec.linkedSpaces) } : {}),
    ...(normalizeBotRoleKind(rec.roleKind) ? { roleKind: normalizeBotRoleKind(rec.roleKind) } : {}),
    ...(typeof rec.specialty === "string" && rec.specialty.trim() ? { specialty: rec.specialty.trim() } : {}),
    ...(Array.isArray(rec.skills) ? { skills: rec.skills.filter((x): x is string => typeof x === "string") } : {}),
    ...(Array.isArray(rec.handoffGrants) ? { handoffGrants: rec.handoffGrants.filter((x): x is string => typeof x === "string") } : {}),
    ...(typeof rec.boundAgentKey === "string" && rec.boundAgentKey.trim() ? { boundAgentKey: rec.boundAgentKey.trim() } : {}),
    ...(normalizeBotTemplateId(rec.templateId) ? { templateId: normalizeBotTemplateId(rec.templateId) } : {}),
    ...(isOfficialBotAvatarId(rec.avatarId) ? { avatarId: rec.avatarId.trim() } : {}),
  };
}

export function normalizeProjectItemRecord(raw: unknown): ProjectItemRecord | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.itemId !== "string" || !rec.itemId.trim() || typeof rec.projectId !== "string" || !rec.projectId.trim()) {
    return null;
  }
  const alignmentRaw = asRecord(rec.alignment) ?? {};
  const alignment: Partial<ProjectAlignmentSpec> = {};
  for (const k of ["goal", "users", "happyPath", "constraints", "acceptance", "outOfScope"] as const) {
    if (typeof alignmentRaw[k] === "string") alignment[k] = alignmentRaw[k] as string;
  }
  const advisorTable = normalizeAdvisorTable(rec.advisorTable);
  return {
    itemId: rec.itemId.trim(),
    projectId: rec.projectId.trim(),
    title: typeof rec.title === "string" ? rec.title : "",
    summary: typeof rec.summary === "string" ? rec.summary : "",
    status: isValidProjectItemStatus(rec.status) ? rec.status : "needs_you",
    cardKind: isValidProjectItemCardKind(rec.cardKind) ? rec.cardKind : "pm_alignment",
    alignment,
    ...(advisorTable ? { advisorTable } : {}),
    ...(typeof rec.sourceSessionKey === "string" ? { sourceSessionKey: rec.sourceSessionKey } : {}),
    ...(typeof rec.sourceAgentKey === "string" ? { sourceAgentKey: rec.sourceAgentKey } : {}),
    ...(Array.isArray(rec.handoverMessages) ? { handoverMessages: rec.handoverMessages as ProjectHandoverMessage[] } : {}),
    replies: Array.isArray(rec.replies) ? (rec.replies as ProjectItemReply[]) : [],
    premiseAttackCount: typeof rec.premiseAttackCount === "number" ? rec.premiseAttackCount : 0,
    sameErrorFailureCount: typeof rec.sameErrorFailureCount === "number" ? rec.sameErrorFailureCount : 0,
    reviewRounds: typeof rec.reviewRounds === "number" ? rec.reviewRounds : 0,
    createdAt: typeof rec.createdAt === "number" ? rec.createdAt : 0,
    updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : 0,
  };
}

export function normalizeOverviewSnapshot(raw: unknown): ProjectBotOverviewSnapshot | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const projectsRaw = Array.isArray(rec.projects) ? rec.projects : [];
  const projects: ProjectBotOverviewEntry[] = [];
  const computedTotals = createEmptyProjectStatusCounts();
  for (const p of projectsRaw) {
    const entry = asRecord(p);
    const bot = normalizeProjectBotRecord(entry?.bot);
    if (!entry || !bot) continue;
    const rawCounts = asRecord(entry.counts) ?? {};
    const counts = createEmptyProjectStatusCounts();
    for (const k of Object.keys(counts) as ProjectItemStatus[]) {
      const n = typeof rawCounts[k] === "number" && Number.isFinite(rawCounts[k]) ? Math.max(0, Math.trunc(rawCounts[k])) : 0;
      counts[k] = n;
      computedTotals[k] += n;
    }
    const latestNeedsYouItem = normalizeProjectItemRecord(entry.latestNeedsYouItem) ?? undefined;
    projects.push({
      bot,
      counts,
      totalItems: typeof entry.totalItems === "number" && Number.isFinite(entry.totalItems) ? entry.totalItems : 0,
      ...(latestNeedsYouItem ? { latestNeedsYouItem } : {}),
      latestUpdatedAt: typeof entry.latestUpdatedAt === "number" ? entry.latestUpdatedAt : bot.updatedAt,
    });
  }
  const rawTotals = asRecord(rec.totals);
  const totals = createEmptyProjectStatusCounts();
  for (const k of Object.keys(totals) as ProjectItemStatus[]) {
    totals[k] = rawTotals && typeof rawTotals[k] === "number" && Number.isFinite(rawTotals[k]) ? Math.max(0, Math.trunc(rawTotals[k])) : computedTotals[k];
  }
  return {
    generatedAt: typeof rec.generatedAt === "number" ? rec.generatedAt : Date.now(),
    llmCalls: 0,
    activeProjectId: typeof rec.activeProjectId === "string" && rec.activeProjectId.trim() ? rec.activeProjectId : null,
    totalProjects: typeof rec.totalProjects === "number" && Number.isFinite(rec.totalProjects) ? rec.totalProjects : projects.length,
    totals,
    projects,
  };
}

async function projectBotApi<T>(
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("尚未连接中继服务");
  const token = getActiveToken() ?? undefined;
  return restRequest<T>(server, path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    token,
    timeoutMs: init.timeoutMs ?? PROJECT_BOT_API_TIMEOUT_MS,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

function upsertItemInState(item: ProjectItemRecord | null): void {
  if (!item) return;
  projectBotStore.set((prev) => {
    const list = Array.isArray(prev.itemsByProject[item.projectId]) ? prev.itemsByProject[item.projectId]! : [];
    const nextList = [item, ...list.filter((x) => x.itemId !== item.itemId)];
    return { ...prev, itemsByProject: { ...prev.itemsByProject, [item.projectId]: nextList } };
  });
}

export function openProjectBotDrawer(projectId?: string | null): void {
  projectBotStore.set((prev) => ({
    ...prev,
    drawerOpen: true,
    drawerProjectId: projectId !== undefined ? projectId : prev.drawerProjectId ?? prev.overview?.activeProjectId ?? null,
  }));
}

export function closeProjectBotDrawer(): void {
  projectBotStore.set((prev) => ({ ...prev, drawerOpen: false }));
}

export function resetProjectBotSession(): void {
  ++overviewRead;
  ++projectSession;
  projectRevisions.clear();
  inFlightItemHydrations.clear();
  clearAllProjectBotTombstones();
  projectBotStore.set({
    overview: null,
    itemsByProject: {},
    loading: false,
    drawerOpen: false,
    drawerProjectId: null,
    error: null,
  });
}

export function requestEnterProjectWorkspace(bot: ProjectBotRecord): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<ProjectBotRecord>(PROJECT_BOT_ENTER_EVENT, { detail: bot }));
  }
}

export function requestEnterLinkedSpace(space: CollabBotLinkedSpace, botName?: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<EnterLinkedSpaceDetail>(COLLAB_BOT_ENTER_SPACE_EVENT, { detail: { space, botName } }));
  }
}

export async function loadProjectBotOverview(): Promise<ProjectBotOverviewSnapshot | null> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return projectBotStore.get().overview;
  const read = ++overviewRead;
  const current = () => read === overviewRead && server === settingsStore.get().server;
  projectBotStore.set((prev) => ({ ...prev, loading: true, error: null }));
  try {
    const raw = await projectBotApi<unknown>(PROJECT_BOT_OVERVIEW_PATH, { method: "GET" });
    if (!current()) return null;
    const rawOverview = normalizeOverviewSnapshot(raw);
    const filteredProjects = rawOverview ? rawOverview.projects.filter((entry) => !isProjectBotDeleted(entry.bot.projectId)) : [];
    const overview: ProjectBotOverviewSnapshot | null = rawOverview
      ? {
          ...rawOverview,
          projects: filteredProjects,
          totalProjects: filteredProjects.length,
          activeProjectId:
            rawOverview.activeProjectId && !isProjectBotDeleted(rawOverview.activeProjectId)
              ? rawOverview.activeProjectId
              : null,
        }
      : null;
    const removed = retiredProjectIds(projectBotStore.get().overview, overview);
    for (const id of removed) projectRevisions.set(id, (projectRevisions.get(id) ?? 0) + 1);
    projectBotStore.set((prev) => {
      const nextItemsByProject = { ...prev.itemsByProject };
      for (const id of removed) delete nextItemsByProject[id];
      for (const entry of overview?.projects ?? []) {
        if (entry.latestNeedsYouItem) {
          const cur = Array.isArray(nextItemsByProject[entry.bot.projectId]) ? nextItemsByProject[entry.bot.projectId]! : [];
          nextItemsByProject[entry.bot.projectId] = [
            entry.latestNeedsYouItem,
            ...cur.filter((x) => x.itemId !== entry.latestNeedsYouItem!.itemId),
          ];
        }
      }
      return { ...prev, overview, itemsByProject: nextItemsByProject, loading: false, error: null };
    });
    return overview;
  } catch (err) {
    if (current()) projectBotStore.set((prev) => ({ ...prev, loading: false, error: (err as Error).message || "加载项目总览失败" }));
    return null;
  }
}

/** On-demand single-flight hydration for `pbproxy:<projectId>:<itemId>` inline bubbles (incl. historical working/done items). */
export async function fetchProjectItem(projectId: string, itemId: string): Promise<ProjectItemRecord | null> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return null;
  const scope = projectScope(projectId);
  const cacheKey = `${scope}:${projectId}:${itemId}`;
  const pending = inFlightItemHydrations.get(cacheKey);
  if (pending) return pending;
  const task = (async () => {
    try {
      const raw = await projectBotApi<{ item?: unknown }>(
        `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}`,
        { method: "GET" },
      );
      if (scope !== projectScope(projectId)) return null;
      const item = normalizeProjectItemRecord(raw?.item);
      upsertItemInState(item);
      return item;
    } catch {
      return null;
    } finally {
      inFlightItemHydrations.delete(cacheKey);
    }
  })();
  inFlightItemHydrations.set(cacheKey, task);
  return task;
}

export async function createProjectBot(input: {
  projectId?: string;
  name: string;
  repoPath: string;
  color?: string;
  soulSummary?: string;
  advisorEnabled?: boolean;
} & ProjectBotExtendedFields): Promise<ExtendedProjectBotRecord> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const now = Date.now();
    const existing = projectBotStore.get().overview?.projects ?? [];
    const rawSlug = (input.projectId?.trim() || input.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || `bot-${now}`);
    const projectId = existing.some((p) => p.bot.projectId === rawSlug) ? `${rawSlug}-${now.toString(36).slice(-4)}` : rawSlug;
    const bot: ExtendedProjectBotRecord = {
      ...executionFields(input),
      projectId,
      name: input.name.trim() || projectId,
      repoPath: input.repoPath.trim(),
      color: input.color?.trim() || PROJECT_BOT_DEFAULT_COLORS[existing.length % PROJECT_BOT_DEFAULT_COLORS.length] || PROJECT_BOT_DEFAULT_COLORS[0],
      soulSummary: input.soulSummary?.trim() || "",
      memorySummary: "",
      secretGrants: [],
      advisorEnabled: input.advisorEnabled !== false,
      createdAt: now,
      updatedAt: now,
      ...(input.deviceId?.trim() ? { deviceId: input.deviceId.trim() } : {}),
      ...(input.spaceId?.trim() ? { spaceId: input.spaceId.trim() } : {}),
      ...(input.spaceName?.trim() ? { spaceName: input.spaceName.trim() } : {}),
      ...(Array.isArray(input.linkedSpaces) ? { linkedSpaces: normalizeCollabBotLinkedSpaces(input.linkedSpaces) } : {}),
      ...(normalizeBotRoleKind(input.roleKind) ? { roleKind: normalizeBotRoleKind(input.roleKind) } : {}),
      ...(input.specialty?.trim() ? { specialty: input.specialty.trim() } : {}),
      ...(Array.isArray(input.skills) ? { skills: input.skills.filter((x): x is string => typeof x === "string") } : {}),
      ...(Array.isArray(input.handoffGrants) ? { handoffGrants: input.handoffGrants.filter((x): x is string => typeof x === "string") } : {}),
      ...(input.boundAgentKey?.trim() ? { boundAgentKey: input.boundAgentKey.trim() } : {}),
      ...(normalizeBotTemplateId(input.templateId) ? { templateId: normalizeBotTemplateId(input.templateId) } : {}),
      ...(isOfficialBotAvatarId(input.avatarId) ? { avatarId: input.avatarId.trim() } : {}),
    };
    clearProjectBotDeleted(bot.projectId);
    projectBotStore.set((prev) => {
      const prevProjects = prev.overview?.projects ?? [];
      const nextEntry: ProjectBotOverviewEntry = {
        bot,
        counts: createEmptyProjectStatusCounts(),
        totalItems: 0,
        latestUpdatedAt: now,
      };
      const nextProjects = [nextEntry, ...prevProjects.filter((p) => p.bot.projectId !== bot.projectId)];
      return {
        ...prev,
        overview: {
          generatedAt: now,
          llmCalls: 0,
          activeProjectId: prev.overview?.activeProjectId ?? bot.projectId,
          totalProjects: nextProjects.length,
          totals: prev.overview?.totals ?? createEmptyProjectStatusCounts(),
          projects: nextProjects,
        },
        drawerProjectId: bot.projectId,
        error: null,
      };
    });
    return bot;
  }
  const safeAvatarId = normalizeBotAvatarId(input.avatarId);
  const { avatarId: _ignoredAvatarId, ...restInput } = input;
  const payload = safeAvatarId ? { ...restInput, avatarId: safeAvatarId } : restInput;
  const res = await projectBotApi<{ bot?: unknown }>(PROJECT_BOT_API_PREFIX, { method: "POST", body: payload });
  const bot = normalizeProjectBotRecord(res?.bot);
  if (!bot) throw new Error("创建协作助理返回数据异常");
  clearProjectBotDeleted(bot.projectId);
  await loadProjectBotOverview();
  return bot;
}

export async function updateProjectBot(
  projectId: string,
  patch: Partial<Pick<ProjectBotRecord, "name" | "repoPath" | "color" | "soulSummary" | "memorySummary" | "advisorEnabled"> & ProjectBotExtendedFields> & { setActive?: boolean },
): Promise<{ bot: ExtendedProjectBotRecord; activeProjectId: string | null }> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const existingEntry = projectBotStore.get().overview?.projects.find((p) => p.bot.projectId === projectId);
    if (!existingEntry) throw new Error("未找到对应协作助理");
    const now = Date.now();
    const nextBot: ExtendedProjectBotRecord = {
      ...existingEntry.bot,
      ...(patch.name !== undefined ? { name: patch.name.trim() || existingEntry.bot.name } : {}),
      ...(patch.repoPath !== undefined ? { repoPath: patch.repoPath.trim() } : {}),
      ...(patch.color !== undefined ? { color: patch.color.trim() || existingEntry.bot.color } : {}),
      ...(patch.soulSummary !== undefined ? { soulSummary: patch.soulSummary } : {}),
      ...(patch.memorySummary !== undefined ? { memorySummary: patch.memorySummary } : {}),
      ...(patch.advisorEnabled !== undefined ? { advisorEnabled: patch.advisorEnabled } : {}),
      ...(patch.deviceId !== undefined ? { deviceId: patch.deviceId.trim() || undefined } : {}),
      ...(patch.spaceId !== undefined ? { spaceId: patch.spaceId.trim() || undefined } : {}),
      ...(patch.spaceName !== undefined ? { spaceName: patch.spaceName.trim() || undefined } : {}),
      ...(patch.linkedSpaces !== undefined ? { linkedSpaces: normalizeCollabBotLinkedSpaces(patch.linkedSpaces) } : {}),
      ...(patch.roleKind !== undefined ? { roleKind: normalizeBotRoleKind(patch.roleKind) } : {}),
      ...(patch.specialty !== undefined ? { specialty: patch.specialty.trim() || undefined } : {}),
      ...(patch.skills !== undefined ? { skills: [...patch.skills] } : {}),
      ...(patch.boundAgentKey !== undefined ? { boundAgentKey: patch.boundAgentKey.trim() || undefined } : {}),
      ...(patch.avatarId !== undefined && isOfficialBotAvatarId(patch.avatarId) ? { avatarId: patch.avatarId.trim() } : {}),
      updatedAt: now,
    };
    if (BOT_EXECUTION_KEYS.some(key => patch[key] !== undefined)) {
      for (const key of BOT_EXECUTION_KEYS) delete nextBot[key];
      Object.assign(nextBot, executionFields({ ...existingEntry.bot, ...patch }));
    }
    const nextActiveId = patch.setActive ? projectId : projectBotStore.get().overview?.activeProjectId ?? null;
    projectBotStore.set((prev) => {
      if (!prev.overview) return prev;
      return {
        ...prev,
        overview: {
          ...prev.overview,
          activeProjectId: nextActiveId,
          projects: prev.overview.projects.map((p) => (p.bot.projectId === projectId ? { ...p, bot: nextBot, latestUpdatedAt: now } : p)),
        },
      };
    });
    return { bot: nextBot, activeProjectId: nextActiveId };
  }
  const safePatchAvatar = patch.avatarId !== undefined ? normalizeBotAvatarId(patch.avatarId) : undefined;
  const { avatarId: _ignoredPatchAvatar, ...restPatch } = patch;
  const sanitizedPatch = safePatchAvatar ? { ...restPatch, avatarId: safePatchAvatar } : restPatch;
  const res = await projectBotApi<{ bot?: unknown; activeProjectId?: string | null }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}`,
    { method: "PATCH", body: sanitizedPatch },
  );
  const bot = normalizeProjectBotRecord(res?.bot);
  if (!bot) throw new Error("更新协作助理返回数据异常");
  await loadProjectBotOverview();
  return { bot, activeProjectId: typeof res?.activeProjectId === "string" ? res.activeProjectId : null };
}

export async function deleteProjectBot(projectId: string): Promise<void> {
  const scope = projectScope(projectId);
  const server = settingsStore.get().server;
  if (!server || !isMockServer(server)) {
    try {
      await projectBotApi<{ ok: boolean }>(`${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}`, { method: "DELETE" });
    } catch (err) {
      if (scope !== projectScope(projectId) || server !== settingsStore.get().server) return;
      if (!isConfirmedHttpNotFound(err)) throw err;
    }
  }
  if (scope !== projectScope(projectId) || server !== settingsStore.get().server) return;
  markProjectBotDeleted(projectId);
  detachProjectBot(projectId);
  await loadProjectBotOverview();
}

export function detachProjectBot(projectId: string) {
  ++overviewRead;
  projectRevisions.set(projectId, (projectRevisions.get(projectId) ?? 0) + 1);
  projectBotStore.set((prev) => {
    const nextMap = { ...prev.itemsByProject };
    delete nextMap[projectId];
    const nextProjects = prev.overview ? prev.overview.projects.filter((p) => p.bot.projectId !== projectId) : [];
    const nextOverview = prev.overview
      ? {
          ...prev.overview,
          activeProjectId: prev.overview.activeProjectId === projectId ? null : prev.overview.activeProjectId,
          projects: nextProjects,
          totalProjects: nextProjects.length,
        }
      : prev.overview;
    return {
      ...prev,
      overview: nextOverview, loading: false,
      itemsByProject: nextMap,
      drawerProjectId: prev.drawerProjectId === projectId ? null : prev.drawerProjectId,
    };
  });
}

export async function listProjectItems(projectId: string, status?: ProjectItemStatus): Promise<ProjectItemRecord[]> {
  const scope = projectScope(projectId);
  const qs = status ? `?status=${encodeURIComponent(status)}` : "";
  const res = await projectBotApi<{ projectId?: string; items?: unknown[] }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items${qs}`,
    { method: "GET" },
  );
  if (scope !== projectScope(projectId)) return [];
  const items = Array.isArray(res?.items) ? res.items.map(normalizeProjectItemRecord).filter((x): x is ProjectItemRecord => x !== null) : [];
  projectBotStore.set((prev) => ({ ...prev, itemsByProject: { ...prev.itemsByProject, [projectId]: items } }));
  return items;
}

export async function createProjectItem(
  projectId: string,
  input: { title: string; summary?: string; status?: ProjectItemStatus; cardKind?: ProjectItemCardKind; alignment?: Partial<ProjectAlignmentSpec> },
): Promise<ProjectItemRecord> {
  const res = await projectBotApi<{ item?: unknown }>(`${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items`, { method: "POST", body: input });
  const item = normalizeProjectItemRecord(res?.item);
  if (!item) throw new Error("创建项目事项返回数据异常");
  upsertItemInState(item);
  await loadProjectBotOverview();
  return item;
}

export async function replyProjectItem(
  projectId: string,
  itemId: string,
  input: { mode: ProjectItemReply["mode"]; text?: string; alignment?: Partial<ProjectAlignmentSpec>; nextStatus?: ProjectItemStatus },
): Promise<{ item: ProjectItemRecord; validation?: ProjectAlignmentValidationResult; peerBotsWoken: 0 }> {
  const res = await projectBotApi<{ item?: unknown; validation?: ProjectAlignmentValidationResult; peerBotsWoken?: 0 }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}/reply`,
    { method: "POST", body: input },
  );
  const item = normalizeProjectItemRecord(res?.item);
  if (!item) throw new Error("提交项目拍板返回数据异常");
  upsertItemInState(item);
  await loadProjectBotOverview();
  return { item, ...(res?.validation ? { validation: res.validation } : {}), peerBotsWoken: 0 };
}

export async function handSessionToProjectBot(
  projectId: string,
  input: { title?: string; summary?: string; sourceSessionKey: string; sourceAgentKey?: string; messages: ProjectHandoverMessage[]; alignment?: Partial<ProjectAlignmentSpec> },
): Promise<{ item: ProjectItemRecord; preservedMessageCount: number; deduplicated?: boolean }> {
  const res = await projectBotApi<{ item?: unknown; preservedMessageCount?: number; deduplicated?: boolean }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/hand-to-bot`,
    { method: "POST", body: input },
  );
  const item = normalizeProjectItemRecord(res?.item);
  if (!item) throw new Error("移交协作助理返回数据异常");
  upsertItemInState(item);
  await loadProjectBotOverview();
  return {
    item,
    preservedMessageCount: typeof res?.preservedMessageCount === "number" ? res.preservedMessageCount : item.handoverMessages?.length ?? 0,
    ...(typeof res?.deduplicated === "boolean" ? { deduplicated: res.deduplicated } : {}),
  };
}

export async function consultProjectAdvisor(
  projectId: string,
  input: { itemId?: string; trigger?: AdvisorTriggerKind; riskTier?: AdvisorRiskTier; explicitUserAsk?: boolean; question: string; options?: string[]; contextSummary?: string },
): Promise<{ table: AdvisorRecommendationTable; isolated: true; readOnly: true; item?: ProjectItemRecord }> {
  const res = await projectBotApi<{ table?: unknown; item?: unknown }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/advisor/consult`,
    { method: "POST", body: input },
  );
  const table = normalizeAdvisorTable(res?.table);
  if (!table) throw new Error("顾问返回结果格式异常");
  const item = normalizeProjectItemRecord(res?.item) ?? undefined;
  if (item) upsertItemInState(item);
  return { table, isolated: true, readOnly: true, ...(item ? { item } : {}) };
}
