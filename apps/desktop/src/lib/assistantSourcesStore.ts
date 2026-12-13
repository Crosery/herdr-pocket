import { createStore } from "./store";
import { taskBoardStore, addUpstreamFeed, removeUpstreamFeed, syncUpstreamFeed } from "./taskBoardStore";

export type AssistantSourceKind = "pocket" | "qq" | "webhook" | "custom" | "github" | "rss";

export interface AssistantSourceItem {
  id: string;
  kind: AssistantSourceKind;
  name: string;
  target: string;
  enabled: boolean;
  /** Optional linked upstream feed ID in taskBoardStore (for github / rss feeds). */
  linkedFeedId?: string;
  description?: string;
  lastSyncedAt?: number;
  lastError?: string;
  createdAt: number;
}

export interface AssistantSourcesState {
  pocketInternalEnabled: boolean;
  sources: AssistantSourceItem[];
}

const STORAGE_KEY = "herdr-pocket-assistant-sources-v1";

function safeReadLocal(): AssistantSourcesState {
  try {
    if (typeof localStorage === "undefined") {
      return { pocketInternalEnabled: true, sources: [] };
    }
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { pocketInternalEnabled: true, sources: [] };
    const parsed = JSON.parse(raw) as Partial<AssistantSourcesState>;
    return {
      pocketInternalEnabled: parsed.pocketInternalEnabled !== false,
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
    };
  } catch {
    return { pocketInternalEnabled: true, sources: [] };
  }
}

function safeWriteLocal(state: AssistantSourcesState): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore quota / private-mode storage errors
  }
}

export const assistantSourcesStore = createStore<AssistantSourcesState>(safeReadLocal());

function commitSources(updater: (prev: AssistantSourcesState) => AssistantSourcesState): AssistantSourcesState {
  const next = updater(assistantSourcesStore.get());
  assistantSourcesStore.set(next);
  safeWriteLocal(next);
  return next;
}

export function setPocketInternalSourceEnabled(enabled: boolean): void {
  commitSources((s) => ({ ...s, pocketInternalEnabled: enabled }));
}

export const ASSISTANT_SOURCE_META: Readonly<
  Record<
    AssistantSourceKind,
    { label: string; shortLabel: string; placeholder: string; hint: string; badgeTone: "pink" | "sky" | "mint" | "lav" | "warn" | "neutral" }
  >
> = {
  pocket: {
    label: "Herdr Pocket 内部消息",
    shortLabel: "Pocket",
    placeholder: "内置实时流",
    hint: "全机 Agent 汇报、等你确认、HRP 跨会话消息",
    badgeTone: "pink",
  },
  qq: {
    label: "QQ 机器人 / 群消息",
    shortLabel: "QQ",
    placeholder: "如 OneBot / NapCat HTTP 或 WebSocket 地址",
    hint: "接收指定 QQ 群或私聊事件，由小羊自动汇总或转任务",
    badgeTone: "sky",
  },
  webhook: {
    label: "Webhook 入站",
    shortLabel: "Webhook",
    placeholder: "如 https://hooks.example.com/assistant/inbox",
    hint: "接入飞书 / 钉钉 / 企业微信 / 监控告警等外部推送",
    badgeTone: "lav",
  },
  custom: {
    label: "自定义接入",
    shortLabel: "自定义",
    placeholder: "如 https://api.example.com/events 或自定义源标识",
    hint: "接入内部系统、邮件转发或自建事件桥",
    badgeTone: "neutral",
  },
  github: {
    label: "GitHub Issues / Releases",
    shortLabel: "GitHub",
    placeholder: "如 owner/repo（或完整仓库 URL）",
    hint: "自动拉取仓库最新 Issue、PR 或 Release 动态",
    badgeTone: "mint",
  },
  rss: {
    label: "RSS / Atom 订阅",
    shortLabel: "RSS",
    placeholder: "如 https://example.com/feed.xml",
    hint: "订阅博客、状态页、上游变更日志等 Atom/RSS 源",
    badgeTone: "warn",
  },
};

export function addAssistantSource(input: {
  kind: Exclude<AssistantSourceKind, "pocket">;
  name: string;
  target: string;
  description?: string;
}): AssistantSourceItem {
  const cleanTarget = input.target.trim();
  const cleanName = input.name.trim() || cleanTarget || ASSISTANT_SOURCE_META[input.kind].label;
  let linkedFeedId: string | undefined;

  if (input.kind === "github" || input.kind === "rss") {
    const feed = addUpstreamFeed({
      name: cleanName,
      kind: input.kind === "github" ? "github-issues" : "rss",
      target: cleanTarget,
    });
    linkedFeedId = feed.id;
  }

  const item: AssistantSourceItem = {
    id: `src-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    kind: input.kind,
    name: cleanName,
    target: cleanTarget,
    enabled: true,
    ...(linkedFeedId ? { linkedFeedId } : {}),
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    createdAt: Date.now(),
  };

  commitSources((s) => ({
    ...s,
    sources: [item, ...s.sources],
  }));
  return item;
}

export function toggleAssistantSource(id: string, enabled: boolean): void {
  commitSources((s) => ({
    ...s,
    sources: s.sources.map((src) => (src.id === id ? { ...src, enabled } : src)),
  }));
}

export function removeAssistantSource(id: string): void {
  const existing = assistantSourcesStore.get().sources.find((x) => x.id === id);
  if (existing?.linkedFeedId) {
    removeUpstreamFeed(existing.linkedFeedId);
  }
  commitSources((s) => ({
    ...s,
    sources: s.sources.filter((src) => src.id !== id),
  }));
}

/**
 * Syncs existing upstream feeds from `taskBoardStore` into Assistant Sources so
 * feeds migrated out of Tasks are immediately visible under Assistant "来源".
 */
export function syncLegacyUpstreamFeedsToAssistantSources(): void {
  const feeds = taskBoardStore.get().feeds;
  if (!feeds.length) return;
  const current = assistantSourcesStore.get().sources;
  const linked = new Set(current.map((s) => s.linkedFeedId).filter(Boolean));
  const missing: AssistantSourceItem[] = [];
  for (const f of feeds) {
    if (linked.has(f.id)) continue;
    missing.push({
      id: `src-feed-${f.id}`,
      kind: f.kind === "rss" ? "rss" : "github",
      name: f.name,
      target: f.target,
      enabled: true,
      linkedFeedId: f.id,
      ...(f.lastSyncedAt ? { lastSyncedAt: f.lastSyncedAt } : {}),
      ...(f.lastError ? { lastError: f.lastError } : {}),
      createdAt: Date.now(),
    });
  }
  if (!missing.length) return;
  commitSources((s) => ({
    ...s,
    sources: [...s.sources, ...missing],
  }));
}

export async function refreshAssistantSource(id: string): Promise<number> {
  const src = assistantSourcesStore.get().sources.find((x) => x.id === id);
  if (!src) return 0;
  if (src.linkedFeedId) {
    const res = await syncUpstreamFeed(src.linkedFeedId);
    const updatedFeed = taskBoardStore.get().feeds.find((f) => f.id === src.linkedFeedId);
    commitSources((s) => ({
      ...s,
      sources: s.sources.map((x) =>
        x.id === id
          ? {
              ...x,
              lastSyncedAt: updatedFeed?.lastSyncedAt ?? Date.now(),
              lastError: updatedFeed?.lastError ?? (res.ok ? undefined : res.error),
            }
          : x,
      ),
    }));
    return res.count;
  }
  commitSources((s) => ({
    ...s,
    sources: s.sources.map((x) => (x.id === id ? { ...x, lastSyncedAt: Date.now(), lastError: undefined } : x)),
  }));
  return 0;
}
