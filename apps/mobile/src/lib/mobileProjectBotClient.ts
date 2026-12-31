/**
 * Mobile REST client & Zustand store for Project Manager Attributed Proxy Cards,
 * lossless handover, on-demand `pbproxy:` hydration, and read-only Advisor comparisons.
 * Defensively normalizes malformed payloads (`null`/`{}`/missing arrays) with zero crashes.
 */
import { create } from "zustand";
import {
  ADVISOR_READ_ONLY_BADGE_LABEL,
  ADVISOR_TABLE_COLUMNS,
  BOT_SPECIALTY_MAX_CHARS,
  PROJECT_BOT_API_PREFIX,
  PROJECT_BOT_DEFAULT_COLORS,
  PROJECT_BOT_LIMITS,
  PROJECT_BOT_OVERVIEW_PATH,
  PROJECT_ID_RE,
  UNBOUND_BOT_REPO,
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
  type ProjectItemRecord,
  type ProjectItemReply,
  type ProjectItemStatus,
} from "@herdr-pocket/protocol";
import { loadToken } from "./auth";
import {
  captureMobileProjectIdentity,
  isMobileProjectBotDeleted,
  markMobileProjectBotDeleted,
  recordMobileProjectOverviewSnapshot,
  resetMobileProjectBotIdentityState,
} from "./mobileDeletionTombstones";
import { createCoalescedAsyncGate, MOBILE_FOCUS_RELOAD_COALESCE_TTL_MS } from "./mobileTapPerf";
import { isMockServer } from "./mock";
import { useSettings } from "./store";

const MOBILE_PROJECT_BOT_TIMEOUT_MS = 12_000;
const inFlightMobileItemHydrations = new Map<string, Promise<ProjectItemRecord | null>>();
const overviewLoadGate = createCoalescedAsyncGate<ProjectBotOverviewSnapshot | null>(MOBILE_FOCUS_RELOAD_COALESCE_TTL_MS);
let overviewReadSeq = 0;

export { parseProjectProxyMarker };

export interface MobileProjectBotClientOptions {
  server?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  force?: boolean;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function normalizeMobileAdvisorTable(raw: unknown): AdvisorRecommendationTable | null {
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

export function normalizeMobileBotRecord(raw: unknown): ProjectBotRecord | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.projectId !== "string" || !rec.projectId.trim()) return null;
  return {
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
    ...(typeof rec.specialty === "string" && rec.specialty.trim() ? { specialty: rec.specialty.trim() } : {}),
    ...(Array.isArray(rec.skills) ? { skills: rec.skills.filter((x): x is string => typeof x === "string") } : {}),
    ...(typeof rec.avatarId === "string" && rec.avatarId.trim() ? { avatarId: rec.avatarId.trim() } : {}),
    ...(rec.roleKind === "project" || rec.roleKind === "specialist" || rec.roleKind === "reviewer" || rec.roleKind === "ops"
      ? { roleKind: rec.roleKind } : {}),
  };
}

export function normalizeMobileItemRecord(raw: unknown): ProjectItemRecord | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.itemId !== "string" || !rec.itemId.trim() || typeof rec.projectId !== "string" || !rec.projectId.trim()) {
    return null;
  }
  const alignmentRaw = asRecord(rec.alignment) ?? {};
  const alignment: Partial<ProjectAlignmentSpec> = {};
  for (const k of ["goal", "users", "happyPath", "constraints", "acceptance", "outOfScope"] as const) {
    if (typeof alignmentRaw[k] === "string") alignment[k] = alignmentRaw[k] as string;
  }
  const advisorTable = normalizeMobileAdvisorTable(rec.advisorTable);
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

export function normalizeMobileOverviewSnapshot(raw: unknown): ProjectBotOverviewSnapshot | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const projectsRaw = Array.isArray(rec.projects) ? rec.projects : [];
  const projects: ProjectBotOverviewEntry[] = [];
  const computedTotals = createEmptyProjectStatusCounts();
  for (const p of projectsRaw) {
    const entry = asRecord(p);
    const bot = normalizeMobileBotRecord(entry?.bot);
    if (!entry || !bot) continue;
    const rawCounts = asRecord(entry.counts) ?? {};
    const counts = createEmptyProjectStatusCounts();
    for (const k of Object.keys(counts) as ProjectItemStatus[]) {
      const n = typeof rawCounts[k] === "number" && Number.isFinite(rawCounts[k]) ? Math.max(0, Math.trunc(rawCounts[k])) : 0;
      counts[k] = n;
      computedTotals[k] += n;
    }
    const latestNeedsYouItem = normalizeMobileItemRecord(entry.latestNeedsYouItem) ?? undefined;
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

interface MobileProjectBotStoreState {
  overview: ProjectBotOverviewSnapshot | null;
  itemsByProject: Record<string, ProjectItemRecord[]>;
  loading: boolean;
  error: string | null;
  setOverview: (overview: ProjectBotOverviewSnapshot | null) => void;
  upsertItem: (item: ProjectItemRecord | null) => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
}

export const useMobileProjectBots = create<MobileProjectBotStoreState>()((set) => ({
  overview: null,
  itemsByProject: {},
  loading: false,
  error: null,
  setOverview: (raw) =>
    set((prev) => {
      const normalized = normalizeMobileOverviewSnapshot(raw);
      const filteredProjects = normalized
        ? normalized.projects.filter((entry) => !isMobileProjectBotDeleted(entry.bot.projectId))
        : [];
      const overview: ProjectBotOverviewSnapshot | null = normalized
        ? {
            ...normalized,
            projects: filteredProjects,
            totalProjects: filteredProjects.length,
            activeProjectId:
              normalized.activeProjectId && !isMobileProjectBotDeleted(normalized.activeProjectId)
                ? normalized.activeProjectId
                : null,
          }
        : null;
      const removedIds = recordMobileProjectOverviewSnapshot(
        prev.overview ? prev.overview.projects.map((p) => p.bot) : null,
        overview ? overview.projects.map((p) => p.bot) : null,
      );
      const nextMap = { ...prev.itemsByProject };
      for (const removedId of removedIds) delete nextMap[removedId];
      for (const entry of overview?.projects ?? []) {
        if (entry.latestNeedsYouItem) {
          const cur = Array.isArray(nextMap[entry.bot.projectId]) ? nextMap[entry.bot.projectId]! : [];
          nextMap[entry.bot.projectId] = [
            entry.latestNeedsYouItem,
            ...cur.filter((x) => x.itemId !== entry.latestNeedsYouItem!.itemId),
          ];
        }
      }
      return { overview, itemsByProject: nextMap };
    }),
  upsertItem: (item) =>
    set((prev) => {
      const safe = normalizeMobileItemRecord(item);
      if (!safe) return prev;
      const cur = Array.isArray(prev.itemsByProject[safe.projectId]) ? prev.itemsByProject[safe.projectId]! : [];
      return {
        itemsByProject: {
          ...prev.itemsByProject,
          [safe.projectId]: [safe, ...cur.filter((x) => x.itemId !== safe.itemId)],
        },
      };
    }),
  setLoading: (loading) => set({ loading }),
  setError: (error) => set({ error }),
}));

async function mobileProjectBotRequest<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
  opts?: MobileProjectBotClientOptions,
): Promise<T> {
  const server = (opts?.server ?? useSettings.getState().server ?? "").replace(/\/+$/, "");
  if (!server) throw new Error("尚未连接中继服务");
  const token = opts?.token ?? (await loadToken());
  const fetchFn = opts?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MOBILE_PROJECT_BOT_TIMEOUT_MS);
  try {
    const res = await fetchFn(`${server}${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    const parsed = (await res.json().catch(() => null)) as ({ error?: { message?: string; code?: string } } & T) | null;
    if (!res.ok) {
      throw Object.assign(new Error(parsed?.error?.message || `请求失败 (${res.status})`), {
        httpStatus: res.status,
        code: parsed?.error?.code,
      });
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

export function resetMobileProjectBotSession(): void {
  overviewReadSeq += 1;
  inFlightMobileItemHydrations.clear();
  overviewLoadGate.invalidate();
  resetMobileProjectBotIdentityState();
  useMobileProjectBots.setState({ overview: null, itemsByProject: {}, loading: false, error: null });
}

export async function loadMobileProjectBotOverview(
  opts?: MobileProjectBotClientOptions,
): Promise<ProjectBotOverviewSnapshot | null> {
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) return useMobileProjectBots.getState().overview;
  return overviewLoadGate.run(
    server,
    async () => {
      const readSeq = ++overviewReadSeq;
      useMobileProjectBots.getState().setLoading(true);
      try {
        const raw = await mobileProjectBotRequest<unknown>(PROJECT_BOT_OVERVIEW_PATH, { method: "GET" }, opts);
        if (readSeq !== overviewReadSeq) return useMobileProjectBots.getState().overview;
        const snapshot = normalizeMobileOverviewSnapshot(raw);
        useMobileProjectBots.getState().setOverview(snapshot);
        useMobileProjectBots.getState().setError(null);
        return useMobileProjectBots.getState().overview;
      } catch (err) {
        if (readSeq === overviewReadSeq) {
          useMobileProjectBots.getState().setError((err as Error).message || "加载项目总览失败");
        }
        return null;
      } finally {
        if (readSeq === overviewReadSeq) useMobileProjectBots.getState().setLoading(false);
      }
    },
    () => useMobileProjectBots.getState().overview,
    { force: opts?.force, bypass: Boolean(opts?.fetchImpl) },
  );
}

/** Explicit main-phone confirmation only. A stable client id lets an uncertain
 * receipt be reconciled instead of creating a second permanent assistant. */
export async function createMobilePhoneSpecialist(
  input: {
    name: string;
    specialty: string;
    projectId: string;
    confirmed: boolean;
    assistantId: string;
    linkedSpaces?: readonly CollabBotLinkedSpace[];
  },
  opts: MobileProjectBotClientOptions & { current: () => boolean },
): Promise<ProjectBotRecord> {
  const { projectId } = input;
  const name = input.name.trim(), specialty = input.specialty.trim();
  if (!input.confirmed || input.assistantId !== "main" || !opts.current()) throw new Error("请由主助理手机确认新建");
  if (!name || name.length > PROJECT_BOT_LIMITS.maxNameChars || !specialty || specialty.length > BOT_SPECIALTY_MAX_CHARS ||
      !PROJECT_ID_RE.test(projectId) || projectId === "main") throw new Error("请检查助理名称和职责");
  const server = opts.server ?? useSettings.getState().server;
  if (!server || isMockServer(server) || !/^https?:\/\//i.test(server)) throw new Error("请先连接中继");
  const token = opts.token ?? await loadToken();
  if (!token || !opts.current()) throw new Error("设备授权已变更");
  const options = { ...opts, server, token };
  const cleanLinked = input.linkedSpaces?.length ? normalizeCollabBotLinkedSpaces(input.linkedSpaces) : [];
  const body = {
    projectId,
    name,
    specialty,
    roleKind: "specialist" as const,
    repoPath: UNBOUND_BOT_REPO,
    ...(cleanLinked.length ? { linkedSpaces: cleanLinked } : {}),
  };
  const response = await mobileProjectBotRequest<{ bot?: unknown }>(PROJECT_BOT_API_PREFIX, {
    method: "POST", body,
  }, options);
  const bot = normalizeMobileBotRecord(response?.bot);
  const actual = asRecord(response?.bot);
  if (!opts.current() || !bot || bot.projectId !== projectId || bot.name !== name || bot.repoPath !== UNBOUND_BOT_REPO ||
      actual?.roleKind !== "specialist" || actual.deviceId) throw new Error("创建回执待核对，请重新同步");
  await loadMobileProjectBotOverview({ ...options, force: true });
  return bot;
}

export async function updateMobileProjectBot(
  projectId: string,
  patch: {
    name?: string;
    specialty?: string;
    soulSummary?: string;
    linkedSpaces?: readonly CollabBotLinkedSpace[];
  },
  opts?: MobileProjectBotClientOptions,
): Promise<ProjectBotRecord> {
  const cleanId = projectId.trim();
  if (!cleanId) throw new Error("协作助理标识无效");
  const body: Record<string, unknown> = {
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.specialty !== undefined ? { specialty: patch.specialty.trim() } : {}),
    ...(patch.soulSummary !== undefined ? { soulSummary: patch.soulSummary.trim() } : {}),
    ...(patch.linkedSpaces !== undefined ? { linkedSpaces: normalizeCollabBotLinkedSpaces(patch.linkedSpaces) } : {}),
  };
  const res = await mobileProjectBotRequest<{ bot?: unknown }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(cleanId)}`,
    { method: "PATCH", body },
    opts,
  );
  const bot = normalizeMobileBotRecord(res?.bot);
  if (!bot) throw new Error("更新协作助理返回数据异常");
  overviewLoadGate.invalidate();
  void loadMobileProjectBotOverview({ ...opts, force: true });
  return bot;
}

export async function deleteMobileProjectBot(
  projectId: string,
  opts?: MobileProjectBotClientOptions,
): Promise<void> {
  const cleanId = projectId.trim();
  if (!cleanId) return;
  const sameIdentity = captureMobileProjectIdentity(cleanId);
  const server = opts?.server ?? useSettings.getState().server;
  if (server && !isMockServer(server)) {
    try {
      await mobileProjectBotRequest<{ ok?: boolean }>(
        `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(cleanId)}`,
        { method: "DELETE" },
        opts,
      );
    } catch (err) {
      if (!sameIdentity()) return;
      const rec = err as { httpStatus?: number; status?: number; code?: string } | null;
      const notFound = rec?.httpStatus === 404 || rec?.status === 404 || rec?.code === "not_found";
      if (!notFound) throw err;
    }
  }
  if (!sameIdentity()) return;
  overviewReadSeq += 1;
  markMobileProjectBotDeleted(cleanId);
  overviewLoadGate.invalidate();
  useMobileProjectBots.setState((prev) => {
    const nextItems = { ...prev.itemsByProject };
    delete nextItems[cleanId];
    const nextProjects = prev.overview ? prev.overview.projects.filter((p) => p.bot.projectId !== cleanId) : [];
    const nextOverview = prev.overview
      ? {
          ...prev.overview,
          activeProjectId: prev.overview.activeProjectId === cleanId ? null : prev.overview.activeProjectId,
          projects: nextProjects,
          totalProjects: nextProjects.length,
        }
      : prev.overview;
    return { overview: nextOverview, itemsByProject: nextItems, loading: false };
  });
  if (server && !isMockServer(server)) {
    await loadMobileProjectBotOverview({ ...opts, force: true });
  }
}

/** On-demand single-flight hydration for `pbproxy:<projectId>:<itemId>` mobile bubbles. */
export async function fetchMobileProjectItem(
  projectId: string,
  itemId: string,
  opts?: MobileProjectBotClientOptions,
): Promise<ProjectItemRecord | null> {
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) return null;
  const cacheKey = `${projectId}:${itemId}`;
  const pending = inFlightMobileItemHydrations.get(cacheKey);
  if (pending) return pending;
  const task = (async () => {
    try {
      const raw = await mobileProjectBotRequest<{ item?: unknown }>(
        `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}`,
        { method: "GET" },
        opts,
      );
      const item = normalizeMobileItemRecord(raw?.item);
      if (item) useMobileProjectBots.getState().upsertItem(item);
      return item;
    } catch {
      return null;
    } finally {
      inFlightMobileItemHydrations.delete(cacheKey);
    }
  })();
  inFlightMobileItemHydrations.set(cacheKey, task);
  return task;
}

export async function replyMobileProjectItem(
  projectId: string,
  itemId: string,
  input: { mode: ProjectItemReply["mode"]; text?: string; alignment?: Partial<ProjectAlignmentSpec>; nextStatus?: ProjectItemStatus },
  opts?: MobileProjectBotClientOptions,
): Promise<{ item: ProjectItemRecord; validation?: ProjectAlignmentValidationResult; peerBotsWoken: 0 }> {
  const out = await mobileProjectBotRequest<{ item?: unknown; validation?: ProjectAlignmentValidationResult; peerBotsWoken?: 0 }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}/reply`,
    { method: "POST", body: input },
    opts,
  );
  const item = normalizeMobileItemRecord(out?.item);
  if (!item) throw new Error("提交项目拍板返回数据异常");
  useMobileProjectBots.getState().upsertItem(item);
  overviewLoadGate.invalidate();
  void loadMobileProjectBotOverview({ ...opts, force: true });
  return { item, ...(out?.validation ? { validation: out.validation } : {}), peerBotsWoken: 0 };
}

export async function handSessionToMobileProjectBot(
  projectId: string,
  input: { title?: string; summary?: string; sourceSessionKey: string; sourceAgentKey?: string; messages: ProjectHandoverMessage[]; alignment?: Partial<ProjectAlignmentSpec> },
  opts?: MobileProjectBotClientOptions,
): Promise<{ item: ProjectItemRecord; preservedMessageCount: number; deduplicated?: boolean }> {
  const out = await mobileProjectBotRequest<{ item?: unknown; preservedMessageCount?: number; deduplicated?: boolean }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/hand-to-bot`,
    { method: "POST", body: input },
    opts,
  );
  const item = normalizeMobileItemRecord(out?.item);
  if (!item) throw new Error("移交项目经理返回数据异常");
  useMobileProjectBots.getState().upsertItem(item);
  overviewLoadGate.invalidate();
  void loadMobileProjectBotOverview({ ...opts, force: true });
  return {
    item,
    preservedMessageCount: typeof out?.preservedMessageCount === "number" ? out.preservedMessageCount : item.handoverMessages?.length ?? 0,
    ...(typeof out?.deduplicated === "boolean" ? { deduplicated: out.deduplicated } : {}),
  };
}

export async function consultMobileProjectAdvisor(
  projectId: string,
  input: { itemId?: string; trigger?: AdvisorTriggerKind; riskTier?: AdvisorRiskTier; explicitUserAsk?: boolean; question: string; options?: string[]; contextSummary?: string },
  opts?: MobileProjectBotClientOptions,
): Promise<{ table: AdvisorRecommendationTable; isolated: true; readOnly: true; item?: ProjectItemRecord }> {
  const out = await mobileProjectBotRequest<{ table?: unknown; item?: unknown }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/advisor/consult`,
    { method: "POST", body: input },
    opts,
  );
  const table = normalizeMobileAdvisorTable(out?.table);
  if (!table) throw new Error("顾问返回结果格式异常");
  const item = normalizeMobileItemRecord(out?.item) ?? undefined;
  if (item) useMobileProjectBots.getState().upsertItem(item);
  return { table, isolated: true, readOnly: true, ...(item ? { item } : {}) };
}
