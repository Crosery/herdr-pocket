/**
 * Mobile REST client & Zustand store for Project Manager Attributed Proxy Cards
 * and isolated read-only Advisor comparisons (30-second in-place decision flow).
 */
import { create } from "zustand";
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
  type ProjectItemRecord,
  type ProjectItemReply,
  type ProjectItemStatus,
} from "@herdr-pocket/protocol";
import { loadToken } from "./auth";
import { isMockServer } from "./mock";
import { useSettings } from "./store";

const MOBILE_PROJECT_BOT_TIMEOUT_MS = 12_000;

export { parseProjectProxyMarker };

export interface MobileProjectBotClientOptions {
  server?: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

interface MobileProjectBotStoreState {
  overview: ProjectBotOverviewSnapshot | null;
  itemsByProject: Record<string, ProjectItemRecord[]>;
  loading: boolean;
  error: string | null;
  setOverview: (overview: ProjectBotOverviewSnapshot | null) => void;
  upsertItem: (item: ProjectItemRecord) => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
}

export const useMobileProjectBots = create<MobileProjectBotStoreState>()((set) => ({
  overview: null,
  itemsByProject: {},
  loading: false,
  error: null,
  setOverview: (overview) =>
    set((prev) => {
      const nextMap = { ...prev.itemsByProject };
      for (const entry of overview?.projects ?? []) {
        if (entry.latestNeedsYouItem) {
          const cur = nextMap[entry.bot.projectId] ?? [];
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
      const cur = prev.itemsByProject[item.projectId] ?? [];
      return {
        itemsByProject: {
          ...prev.itemsByProject,
          [item.projectId]: [item, ...cur.filter((x) => x.itemId !== item.itemId)],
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
    const parsed = (await res.json().catch(() => null)) as ({ error?: { message?: string } } & T) | null;
    if (!res.ok) {
      throw new Error(parsed?.error?.message || `请求失败 (${res.status})`);
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function loadMobileProjectBotOverview(
  opts?: MobileProjectBotClientOptions,
): Promise<ProjectBotOverviewSnapshot | null> {
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) return useMobileProjectBots.getState().overview;
  useMobileProjectBots.getState().setLoading(true);
  try {
    const snapshot = await mobileProjectBotRequest<ProjectBotOverviewSnapshot>(
      PROJECT_BOT_OVERVIEW_PATH,
      { method: "GET" },
      opts,
    );
    useMobileProjectBots.getState().setOverview(snapshot);
    useMobileProjectBots.getState().setError(null);
    return snapshot;
  } catch (err) {
    useMobileProjectBots.getState().setError((err as Error).message || "加载项目总览失败");
    return null;
  } finally {
    useMobileProjectBots.getState().setLoading(false);
  }
}

export async function replyMobileProjectItem(
  projectId: string,
  itemId: string,
  input: {
    mode: ProjectItemReply["mode"];
    text?: string;
    alignment?: Partial<ProjectAlignmentSpec>;
    nextStatus?: ProjectItemStatus;
  },
  opts?: MobileProjectBotClientOptions,
): Promise<{ item: ProjectItemRecord; validation?: ProjectAlignmentValidationResult; peerBotsWoken: 0 }> {
  const out = await mobileProjectBotRequest<{
    item: ProjectItemRecord;
    validation?: ProjectAlignmentValidationResult;
    peerBotsWoken: 0;
  }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}/reply`,
    { method: "POST", body: input },
    opts,
  );
  useMobileProjectBots.getState().upsertItem(out.item);
  void loadMobileProjectBotOverview(opts);
  return out;
}

export async function consultMobileProjectAdvisor(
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
  opts?: MobileProjectBotClientOptions,
): Promise<{ table: AdvisorRecommendationTable; isolated: true; readOnly: true; item?: ProjectItemRecord }> {
  const out = await mobileProjectBotRequest<{
    table: AdvisorRecommendationTable;
    isolated: true;
    readOnly: true;
    item?: ProjectItemRecord;
  }>(
    `${PROJECT_BOT_API_PREFIX}/${encodeURIComponent(projectId)}/advisor/consult`,
    { method: "POST", body: input },
    opts,
  );
  if (out.item) useMobileProjectBots.getState().upsertItem(out.item);
  return out;
}
