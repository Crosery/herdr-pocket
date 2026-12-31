/**
 * Single-assistant multi-session store with deterministic hot/cold ranking.
 *
 * - Keeps legacy default conversation seamlessly mapped to `MAIN_ASSISTANT_THREAD_ID` (`thr_main`).
 * - Allows creating, switching, pinning, renaming, archiving, and searching multiple threads
 *   for the current assistant without touching forbidden relay transport routes.
 * - Sanitizes all thread previews via `deriveAssistantThreadPreview` so raw tool JSON never leaks.
 */
import {
  MAIN_ASSISTANT_THREAD_ID,
  deriveAssistantThreadPreview,
  deriveAssistantThreadTitle,
  rankAssistantThreads,
  type AssistantItem,
  type AssistantThreadRecord,
  type AssistantThreadStatus,
  type RankedAssistantThreads,
} from "@herdr-pocket/protocol";
import { assistantStore } from "./assistant";
import { createStore, settingsStore } from "./store";

const THREAD_STORAGE_PREFIX = "atmamis-assistant-threads-v2:";
const MAX_PERSISTED_THREADS_PER_ASSISTANT = 60;
const MAX_PERSISTED_ITEMS_PER_THREAD = 80;

export interface AssistantThreadStoreState {
  scopeKey: string;
  activeThreadIdByAssistant: Record<string, string>;
  threadsByAssistant: Record<string, AssistantThreadRecord[]>;
  itemsByThreadId: Record<string, AssistantItem[]>;
}

interface PersistedThreadsPayload {
  activeThreadIdByAssistant: Record<string, string>;
  threadsByAssistant: Record<string, AssistantThreadRecord[]>;
  itemsByThreadId: Record<string, AssistantItem[]>;
}

function resolveScopeKey(): string {
  const s = settingsStore.get();
  return `${s.server ?? "local"}|${s.deviceId ?? "viewer"}`;
}

function defaultMainThread(assistantId: string, now = Date.now()): AssistantThreadRecord {
  return {
    id: MAIN_ASSISTANT_THREAD_ID,
    assistantId,
    title: "默认主对话",
    preview: "直接交代任务或提问，随时新建话题并行推进",
    pinned: false,
    status: "idle",
    unreadCount: 0,
    messageCount: 0,
    recentTurns7d: 0,
    lastActiveAt: now,
    createdAt: now,
  };
}

function readPersisted(scopeKey: string): PersistedThreadsPayload | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(THREAD_STORAGE_PREFIX + scopeKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedThreadsPayload>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      activeThreadIdByAssistant:
        parsed.activeThreadIdByAssistant && typeof parsed.activeThreadIdByAssistant === "object"
          ? parsed.activeThreadIdByAssistant
          : {},
      threadsByAssistant:
        parsed.threadsByAssistant && typeof parsed.threadsByAssistant === "object"
          ? parsed.threadsByAssistant
          : {},
      itemsByThreadId:
        parsed.itemsByThreadId && typeof parsed.itemsByThreadId === "object"
          ? parsed.itemsByThreadId
          : {},
    };
  } catch {
    return null;
  }
}

function writePersisted(state: AssistantThreadStoreState): void {
  if (typeof localStorage === "undefined") return;
  try {
    const compactItems: Record<string, AssistantItem[]> = {};
    for (const [tid, list] of Object.entries(state.itemsByThreadId)) {
      if (Array.isArray(list) && list.length > 0) {
        compactItems[tid] = list.slice(-MAX_PERSISTED_ITEMS_PER_THREAD);
      }
    }
    const payload: PersistedThreadsPayload = {
      activeThreadIdByAssistant: state.activeThreadIdByAssistant,
      threadsByAssistant: state.threadsByAssistant,
      itemsByThreadId: compactItems,
    };
    localStorage.setItem(THREAD_STORAGE_PREFIX + state.scopeKey, JSON.stringify(payload));
  } catch {
    // Ignore storage quota issues cleanly.
  }
}

function buildInitialState(scopeKey: string): AssistantThreadStoreState {
  const persisted = readPersisted(scopeKey);
  if (persisted) {
    const mainList = persisted.threadsByAssistant.main;
    const hasMain = Array.isArray(mainList) && mainList.length > 0;
    return {
      scopeKey,
      activeThreadIdByAssistant: {
        main: persisted.activeThreadIdByAssistant.main || MAIN_ASSISTANT_THREAD_ID,
        ...persisted.activeThreadIdByAssistant,
      },
      threadsByAssistant: {
        ...persisted.threadsByAssistant,
        main: hasMain ? mainList : [defaultMainThread("main")],
      },
      itemsByThreadId: persisted.itemsByThreadId,
    };
  }
  return {
    scopeKey,
    activeThreadIdByAssistant: { main: MAIN_ASSISTANT_THREAD_ID },
    threadsByAssistant: { main: [defaultMainThread("main")] },
    itemsByThreadId: {},
  };
}

export const assistantThreadStore = createStore<AssistantThreadStoreState>(
  buildInitialState(resolveScopeKey()),
);

function ensureScope(): AssistantThreadStoreState {
  const nextScope = resolveScopeKey();
  const cur = assistantThreadStore.get();
  if (cur.scopeKey === nextScope) return cur;
  const fresh = buildInitialState(nextScope);
  assistantThreadStore.set(fresh);
  return fresh;
}

function ensureAssistantThreads(
  state: AssistantThreadStoreState,
  assistantId: string,
): AssistantThreadRecord[] {
  const existing = state.threadsByAssistant[assistantId];
  if (Array.isArray(existing) && existing.length > 0) return existing;
  return [defaultMainThread(assistantId)];
}

/** Extracts title/preview/activity metadata from a live `AssistantItem[]` timeline. */
function summarizeItemsForThread(
  items: readonly AssistantItem[],
  prev: AssistantThreadRecord,
  busy: boolean,
): AssistantThreadRecord {
  const chatItems = items.filter((it) => it.role === "user" || it.role === "assistant");
  const firstUser = chatItems.find((it) => it.role === "user" && it.text.trim());
  const latest = chatItems.at(-1);
  const lastNoticeNeedsYou = items.some(
    (it) => it.notice && !it.acknowledged && (it.notice.verdict === "decide" || it.notice.kind === "blocked"),
  );
  const nextStatus: AssistantThreadStatus =
    prev.status === "archived"
      ? "archived"
      : busy
        ? "running"
        : lastNoticeNeedsYou
          ? "needs_you"
          : "idle";
  const shouldAutoTitle =
    Boolean(firstUser) && (prev.title === "新对话" || prev.title === "默认主对话");
  const nextTitle = shouldAutoTitle ? deriveAssistantThreadTitle(firstUser!.text) : prev.title;
  const nextPreview = latest?.text
    ? deriveAssistantThreadPreview(latest.text)
    : prev.preview;
  const latestTs = latest?.ts && Number.isFinite(latest.ts) ? latest.ts : prev.lastActiveAt;
  const messageCount = Math.max(chatItems.length, prev.messageCount);
  const now = Date.now();
  const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
  const recentTurns7d = chatItems.filter((it) => it.ts >= sevenDaysAgo).length;

  return {
    ...prev,
    title: nextTitle,
    preview: nextPreview,
    status: nextStatus,
    messageCount,
    recentTurns7d: Math.max(recentTurns7d, prev.recentTurns7d ?? 0),
    lastActiveAt: Math.max(prev.lastActiveAt, latestTs),
  };
}

/** Keeps the currently active thread record in sync with `assistantStore` messages and busy state. */
export function syncLiveAssistantThread(assistantId = "main"): void {
  const st = ensureScope();
  const live = assistantStore.get();
  const list = ensureAssistantThreads(st, assistantId);
  const activeId = st.activeThreadIdByAssistant[assistantId] || list[0]!.id;
  const idx = list.findIndex((t) => t.id === activeId);
  if (idx < 0) return;

  const current = list[idx]!;
  const updated = summarizeItemsForThread(live.items, current, live.busy);
  const prevItems = st.itemsByThreadId[activeId];
  const unchangedMeta =
    updated.title === current.title &&
    updated.preview === current.preview &&
    updated.status === current.status &&
    updated.messageCount === current.messageCount &&
    updated.lastActiveAt === current.lastActiveAt;
  if (unchangedMeta && prevItems === live.items) return;

  const nextList = [...list];
  nextList[idx] = updated;
  const nextState: AssistantThreadStoreState = {
    ...st,
    threadsByAssistant: { ...st.threadsByAssistant, [assistantId]: nextList },
    itemsByThreadId: { ...st.itemsByThreadId, [activeId]: live.items },
  };
  assistantThreadStore.set(nextState);
  writePersisted(nextState);
}

/** Switches the active conversation thread for `assistantId`, restoring its message snapshot cleanly. */
export function selectAssistantThread(threadId: string, assistantId = "main"): void {
  const st = ensureScope();
  const list = ensureAssistantThreads(st, assistantId);
  const target = list.find((t) => t.id === threadId);
  if (!target) return;

  const prevActiveId = st.activeThreadIdByAssistant[assistantId] || MAIN_ASSISTANT_THREAD_ID;
  const liveItems = assistantStore.get().items;

  // Snapshot outgoing thread before swapping visible timeline
  const nextItemsByThread: Record<string, AssistantItem[]> = {
    ...st.itemsByThreadId,
    ...(prevActiveId ? { [prevActiveId]: liveItems } : {}),
  };

  const nextList = list.map((t) =>
    t.id === threadId
      ? {
          ...t,
          unreadCount: 0,
          status: t.status === "archived" ? "idle" : t.status,
        }
      : t,
  );

  const nextState: AssistantThreadStoreState = {
    ...st,
    activeThreadIdByAssistant: { ...st.activeThreadIdByAssistant, [assistantId]: threadId },
    threadsByAssistant: { ...st.threadsByAssistant, [assistantId]: nextList },
    itemsByThreadId: nextItemsByThread,
  };
  assistantThreadStore.set(nextState);
  writePersisted(nextState);

  if (assistantId === "main" && prevActiveId !== threadId) {
    const restoredItems = nextItemsByThread[threadId] ?? [];
    assistantStore.set((prev) => ({
      ...prev,
      items: restoredItems,
      resetSeq: prev.resetSeq + 1,
    }));
  }
}

/** Creates a brand-new conversation thread for `assistantId` and switches directly to it. */
export function createAssistantThread(opts?: {
  assistantId?: string;
  title?: string;
  now?: number;
}): AssistantThreadRecord {
  const assistantId = opts?.assistantId ?? "main";
  const now = opts?.now ?? Date.now();
  const st = ensureScope();
  const list = ensureAssistantThreads(st, assistantId);
  const prevActiveId = st.activeThreadIdByAssistant[assistantId] || MAIN_ASSISTANT_THREAD_ID;
  const liveItems = assistantStore.get().items;

  const id = `thr_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const record: AssistantThreadRecord = {
    id,
    assistantId,
    title: opts?.title?.trim() ? deriveAssistantThreadTitle(opts.title) : "新对话",
    preview: "空白新话题，发第一条消息即可自动命名",
    pinned: false,
    status: "idle",
    unreadCount: 0,
    messageCount: 0,
    recentTurns7d: 0,
    lastActiveAt: now,
    createdAt: now,
  };

  const nextList = [record, ...list].slice(0, MAX_PERSISTED_THREADS_PER_ASSISTANT);
  const nextItemsByThread: Record<string, AssistantItem[]> = {
    ...st.itemsByThreadId,
    ...(prevActiveId ? { [prevActiveId]: liveItems } : {}),
    [id]: [],
  };

  const nextState: AssistantThreadStoreState = {
    ...st,
    activeThreadIdByAssistant: { ...st.activeThreadIdByAssistant, [assistantId]: id },
    threadsByAssistant: { ...st.threadsByAssistant, [assistantId]: nextList },
    itemsByThreadId: nextItemsByThread,
  };
  assistantThreadStore.set(nextState);
  writePersisted(nextState);

  if (assistantId === "main") {
    assistantStore.set((prev) => ({
      ...prev,
      items: [],
      resetSeq: prev.resetSeq + 1,
    }));
  }
  return record;
}

export function togglePinAssistantThread(threadId: string, assistantId = "main"): void {
  const st = ensureScope();
  const list = ensureAssistantThreads(st, assistantId);
  const nextList = list.map((t) =>
    t.id === threadId
      ? {
          ...t,
          pinned: !t.pinned,
          status: !t.pinned && t.status === "archived" ? "idle" : t.status,
        }
      : t,
  );
  const nextState = {
    ...st,
    threadsByAssistant: { ...st.threadsByAssistant, [assistantId]: nextList },
  };
  assistantThreadStore.set(nextState);
  writePersisted(nextState);
}

export function renameAssistantThread(threadId: string, nextTitle: string, assistantId = "main"): void {
  const clean = deriveAssistantThreadTitle(nextTitle);
  const st = ensureScope();
  const list = ensureAssistantThreads(st, assistantId);
  const nextList = list.map((t) => (t.id === threadId ? { ...t, title: clean } : t));
  const nextState = {
    ...st,
    threadsByAssistant: { ...st.threadsByAssistant, [assistantId]: nextList },
  };
  assistantThreadStore.set(nextState);
  writePersisted(nextState);
}

export function archiveAssistantThread(
  threadId: string,
  archived = true,
  assistantId = "main",
): void {
  const st = ensureScope();
  const list = ensureAssistantThreads(st, assistantId);
  const prevActiveId = st.activeThreadIdByAssistant[assistantId] || MAIN_ASSISTANT_THREAD_ID;
  const liveItems = assistantId === "main" ? assistantStore.get().items : undefined;

  let nextList = list.map((t) =>
    t.id === threadId
      ? {
          ...t,
          pinned: archived ? false : t.pinned,
          status: archived ? ("archived" as const) : ("idle" as const),
        }
      : t,
  );
  const nextItemsByThread: Record<string, AssistantItem[]> = {
    ...st.itemsByThreadId,
    ...(liveItems !== undefined && prevActiveId ? { [prevActiveId]: liveItems } : {}),
  };

  let nextActive = prevActiveId;
  if (archived && nextActive === threadId) {
    const fallback = nextList.find((t) => t.status !== "archived");
    if (fallback) {
      nextActive = fallback.id;
    } else {
      const now = Date.now();
      const freshId = `thr_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const freshRecord: AssistantThreadRecord = {
        id: freshId,
        assistantId,
        title: "新对话",
        preview: "空白新话题，发第一条消息即可自动命名",
        pinned: false,
        status: "idle",
        unreadCount: 0,
        messageCount: 0,
        recentTurns7d: 0,
        lastActiveAt: now,
        createdAt: now,
      };
      nextList = [freshRecord, ...nextList].slice(0, MAX_PERSISTED_THREADS_PER_ASSISTANT);
      nextItemsByThread[freshId] = [];
      nextActive = freshId;
    }
  }

  const nextState: AssistantThreadStoreState = {
    ...st,
    activeThreadIdByAssistant: { ...st.activeThreadIdByAssistant, [assistantId]: nextActive },
    threadsByAssistant: { ...st.threadsByAssistant, [assistantId]: nextList },
    itemsByThreadId: nextItemsByThread,
  };
  assistantThreadStore.set(nextState);
  writePersisted(nextState);

  if (assistantId === "main" && prevActiveId !== nextActive) {
    const restoredItems = nextItemsByThread[nextActive] ?? [];
    assistantStore.set((prev) => ({
      ...prev,
      items: restoredItems,
      resetSeq: prev.resetSeq + 1,
    }));
  }
}

/** Deterministic ranked view for the UI popover. */
export function getRankedAssistantThreads(
  state: AssistantThreadStoreState,
  assistantId = "main",
  now = Date.now(),
): RankedAssistantThreads {
  const list = ensureAssistantThreads(state, assistantId);
  return rankAssistantThreads(list, now);
}

/** Opt-in test/preview seeder for deterministic Headless Chromium verification. */
export function seedAssistantThreadsForPreview(
  records: readonly AssistantThreadRecord[],
  opts?: { assistantId?: string; activeThreadId?: string; itemsByThreadId?: Record<string, AssistantItem[]> },
): void {
  const assistantId = opts?.assistantId ?? "main";
  const st = ensureScope();
  const list = records.length ? [...records] : [defaultMainThread(assistantId)];
  const activeId = opts?.activeThreadId ?? list[0]!.id;
  const nextState: AssistantThreadStoreState = {
    ...st,
    activeThreadIdByAssistant: { ...st.activeThreadIdByAssistant, [assistantId]: activeId },
    threadsByAssistant: { ...st.threadsByAssistant, [assistantId]: list },
    itemsByThreadId: { ...st.itemsByThreadId, ...(opts?.itemsByThreadId ?? {}) },
  };
  assistantThreadStore.set(nextState);
}

// Keep scope synchronized whenever viewer/server changes.
settingsStore.subscribe(() => {
  ensureScope();
});
