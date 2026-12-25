/**
 * Desktop REST client & reactive store for Project Managers, Attributed Proxy Cards,
 * lossless Hand-to-Bot session handover, and isolated read-only Advisor consultations.
 */
import {
  PROJECT_BOT_API_PREFIX,
  PROJECT_BOT_OVERVIEW_PATH,
  parseProjectProxyMarker,
  type AdvisorRecommendationTable,
  type AdvisorRiskTier,
  type AdvisorTriggerKind,
  type ProjectAlignmentSpec,
  type ProjectAlignmentValidationResult,
  type ProjectBotOverviewSnapshot,
  type ProjectBotRecord,
  type ProjectHandoverMessage,
  type ProjectItemCardKind,
  type ProjectItemRecord,
  type ProjectItemReply,
  type ProjectItemStatus,
} from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { getActiveToken, restRequest } from "./relay";
import { createStore, settingsStore } from "./store";

const PROJECT_BOT_API_TIMEOUT_MS = 12_000;
export const PROJECT_BOT_ENTER_EVENT = "pocket:enter-project-bot";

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

export { parseProjectProxyMarker };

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

function upsertItemInState(item: ProjectItemRecord): void {
  projectBotStore.set((prev) => {
    const list = prev.itemsByProject[item.projectId] ?? [];
    const nextList = [item, ...list.filter((x) => x.itemId !== item.itemId)];
    return {
      ...prev,
      itemsByProject: { ...prev.itemsByProject, [item.projectId]: nextList },
    };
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

/** Dispatches a reversible navigation intent for DesktopShell to enter the selected project workspace. */
export function requestEnterProjectWorkspace(bot: ProjectBotRecord): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<ProjectBotRecord>(PROJECT_BOT_ENTER_EVENT, { detail: bot }));
  }
}

export async function loadProjectBotOverview(): Promise<ProjectBotOverviewSnapshot | null> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return projectBotStore.get().overview;
  projectBotStore.set((prev) => ({ ...prev, loading: true, error: null }));
  try {
    const overview = await projectBotApi<ProjectBotOverviewSnapshot>(PROJECT_BOT_OVERVIEW_PATH, { method: "GET" });
    projectBotStore.set((prev) => {
      const nextItemsByProject = { ...prev.itemsByProject };
      for (const entry of overview.projects) {
        if (entry.latestNeedsYouItem) {
          const cur = nextItemsByProject[entry.bot.projectId] ?? [];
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
    projectBotStore.set((prev) => ({ ...prev, loading: false, error: (err as Error).message || "加载项目总览失败" }));
    return null;
  }
}

export async function createProjectBot(input: {
  projectId?: string;
  name: string;
  repoPath: string;
  color?: string;
  soulSummary?: string;
  advisorEnabled?: boolean;
}): Promise<ProjectBotRecord> {
  const res = await projectBotApi<{ bot: ProjectBotRecord }>(PROJECT_BOT_API_PREFIX, { method: "POST", body: input });
  await loadProjectBotOverview();
  return res.bot;
}

export async function updateProjectBot(
  projectId: string,
  patch: Partial<Pick<ProjectBotRecord, "name" | "repoPath" | "color" | "soulSummary" | "memorySummary" | "advisorEnabled">> & {
    setActive?: boolean;
  },
): Promise<{ bot: ProjectBotRecord; activeProjectId: string | null }> {
  const res = await projectBotApi<{ bot: ProjectBotRecord; activeProjectId: string | null }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}`,
    { method: "PATCH", body: patch },
  );
  await loadProjectBotOverview();
  return res;
}

export async function deleteProjectBot(projectId: string): Promise<void> {
  await projectBotApi<{ ok: boolean }>(`${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}`, { method: "DELETE" });
  projectBotStore.set((prev) => {
    const nextMap = { ...prev.itemsByProject };
    delete nextMap[projectId];
    return { ...prev, itemsByProject: nextMap };
  });
  await loadProjectBotOverview();
}

export async function listProjectItems(projectId: string, status?: ProjectItemStatus): Promise<ProjectItemRecord[]> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : "";
  const res = await projectBotApi<{ projectId: string; items: ProjectItemRecord[] }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items${qs}`,
    { method: "GET" },
  );
  projectBotStore.set((prev) => ({ ...prev, itemsByProject: { ...prev.itemsByProject, [projectId]: res.items } }));
  return res.items;
}

export async function createProjectItem(
  projectId: string,
  input: {
    title: string;
    summary?: string;
    status?: ProjectItemStatus;
    cardKind?: ProjectItemCardKind;
    alignment?: Partial<ProjectAlignmentSpec>;
  },
): Promise<ProjectItemRecord> {
  const res = await projectBotApi<{ item: ProjectItemRecord }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items`,
    { method: "POST", body: input },
  );
  upsertItemInState(res.item);
  await loadProjectBotOverview();
  return res.item;
}

export async function replyProjectItem(
  projectId: string,
  itemId: string,
  input: {
    mode: ProjectItemReply["mode"];
    text?: string;
    alignment?: Partial<ProjectAlignmentSpec>;
    nextStatus?: ProjectItemStatus;
  },
): Promise<{ item: ProjectItemRecord; validation?: ProjectAlignmentValidationResult; peerBotsWoken: 0 }> {
  const res = await projectBotApi<{ item: ProjectItemRecord; validation?: ProjectAlignmentValidationResult; peerBotsWoken: 0 }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}/reply`,
    { method: "POST", body: input },
  );
  upsertItemInState(res.item);
  await loadProjectBotOverview();
  return res;
}

export async function handSessionToProjectBot(
  projectId: string,
  input: {
    title?: string;
    summary?: string;
    sourceSessionKey: string;
    sourceAgentKey?: string;
    messages: ProjectHandoverMessage[];
    alignment?: Partial<ProjectAlignmentSpec>;
  },
): Promise<{ item: ProjectItemRecord; preservedMessageCount: number }> {
  const res = await projectBotApi<{ item: ProjectItemRecord; preservedMessageCount: number }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/hand-to-bot`,
    { method: "POST", body: input },
  );
  upsertItemInState(res.item);
  await loadProjectBotOverview();
  return res;
}

export async function consultProjectAdvisor(
  projectId: string,
  input: {
    itemId?: string;
    trigger?: AdvisorTriggerKind;
    riskTier?: AdvisorRiskTier;
    explicitUserAsk?: boolean;
    question: string;
    options?: string[];
    contextSummary?: string;
  },
): Promise<{ table: AdvisorRecommendationTable; isolated: true; readOnly: true; item?: ProjectItemRecord }> {
  const res = await projectBotApi<{ table: AdvisorRecommendationTable; isolated: true; readOnly: true; item?: ProjectItemRecord }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/advisor/consult`,
    { method: "POST", body: input },
  );
  if (res.item) upsertItemInState(res.item);
  return res;
}
