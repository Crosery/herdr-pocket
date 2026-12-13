import { useSyncExternalStore } from "react";
import type { Agent } from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { rpcCall } from "./relay";
import { settingsStore } from "./store";

export type TaskStatus = "todo" | "doing" | "review" | "done";
export type TaskPriority = "p0" | "p1" | "p2";
export type TaskSource = "manual" | "assistant" | "hrp" | "upstream";
export type UpstreamFeedKind = "github-issues" | "github-releases" | "rss";

export interface TaskSessionSnapshot {
  agentKey: string;
  title: string;
  harness?: string;
  deviceId?: string;
  deviceName?: string;
  spaceName?: string;
  capturedAt: number;
}

export interface TaskTraceMessage {
  id: string;
  role: "user" | "assistant" | "hrp" | "result";
  text: string;
  ts: number;
}

export interface TaskExecutionTrace {
  sessionSnapshot?: TaskSessionSnapshot;
  messages: TaskTraceMessage[];
  executionResult?: string;
  cloudSyncedAt?: number;
}

export interface TaskCard {
  id: string;
  title: string;
  /** Clear completion goal / acceptance criteria displayed inside the centered detail modal. */
  goal?: string;
  notes?: string;
  /** `YYYY-MM-DD` calendar day key or `"backlog"` for unscheduled tasks. */
  dateKey: string;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeAgentKey?: string;
  assigneeLabel?: string;
  spaceKey?: string;
  source: TaskSource;
  sourceRef?: string;
  sourceUrl?: string;
  dispatchedAt?: number;
  /** Cloud-synced execution trace (messages, AI output, session snapshot preserved even after session exits). */
  trace?: TaskExecutionTrace;
  createdAt: number;
  updatedAt: number;
}

export interface UpstreamFeedItem {
  id: string;
  feedId: string;
  title: string;
  summary?: string;
  url?: string;
  publishedAt?: number;
  importedTaskId?: string;
}

export interface UpstreamFeed {
  id: string;
  name: string;
  kind: UpstreamFeedKind;
  /** Repo slug (`owner/repo`) for GitHub or full HTTP(S) RSS/Atom URL. */
  target: string;
  enabled: boolean;
  lastSyncedAt?: number;
  lastError?: string;
  items: UpstreamFeedItem[];
}

export interface TaskBoardState {
  tasks: TaskCard[];
  feeds: UpstreamFeed[];
}

const STORAGE_KEY = "herdr-pocket-task-board-v1";
const HRP_DISPATCH_TIMEOUT_MS = 12_000;

/** Formats a Date or epoch ms into local `YYYY-MM-DD`. */
export function formatDateKey(date: Date | number = new Date()): string {
  const d = typeof date === "number" ? new Date(date) : date;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Returns `n` days offset from a base date as `YYYY-MM-DD`. */
export function addDaysToDateKey(baseKey: string, deltaDays: number): string {
  const [y, m, d] = baseKey.split("-").map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, (d || 1) + deltaDays);
  return formatDateKey(dt);
}

/** Returns 7 consecutive calendar day keys starting from `weekOffset * 7` days relative to today (Monday-aligned or today-anchored). */
export function buildCalendarDayKeys(weekOffset = 0, anchorDate: Date = new Date()): string[] {
  const todayKey = formatDateKey(anchorDate);
  const startKey = addDaysToDateKey(todayKey, weekOffset * 7);
  const out: string[] = [];
  for (let i = 0; i < 7; i += 1) {
    out.push(addDaysToDateKey(startKey, i));
  }
  return out;
}

export interface MonthGridCell {
  dateKey: string;
  day: number;
  inMonth: boolean;
  isToday: boolean;
}

/**
 * Builds a Monday-first monthly calendar grid (5 or 6 full rows = 35 or 42 cells)
 * for `(year, month0)` where `month0` is 0-indexed (0 = Jan .. 11 = Dec).
 */
export function buildMonthGridDays(
  year: number,
  month0: number,
  todayKey: string = formatDateKey(),
): MonthGridCell[] {
  const firstOfMonth = new Date(year, month0, 1);
  // Convert JS Sun=0..Sat=6 into Mon=0..Sun=6
  const startOffset = (firstOfMonth.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month0 + 1, 0).getDate();
  const totalCells = startOffset + daysInMonth > 35 ? 42 : 35;
  const cells: MonthGridCell[] = [];
  for (let i = 0; i < totalCells; i += 1) {
    const dt = new Date(year, month0, 1 - startOffset + i);
    const dateKey = formatDateKey(dt);
    cells.push({
      dateKey,
      day: dt.getDate(),
      inMonth: dt.getFullYear() === year && dt.getMonth() === month0,
      isToday: dateKey === todayKey,
    });
  }
  return cells;
}

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export function formatDayColumnLabel(
  dateKey: string,
  todayKey: string = formatDateKey(),
): { primary: string; secondary: string; isToday: boolean } {
  if (dateKey === "backlog") {
    return { primary: "待排期", secondary: "Backlog", isToday: false };
  }
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
  const isToday = dateKey === todayKey;
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  const wd = WEEKDAY_ZH[dt.getDay()] ?? "";
  const md = `${m}/${d}`;
  if (isToday) return { primary: "今天", secondary: `${wd} ${md}`, isToday: true };
  if (dateKey === tomorrowKey) return { primary: "明天", secondary: `${wd} ${md}`, isToday: false };
  return { primary: wd, secondary: md, isToday: false };
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function buildDemoSeed(): TaskBoardState {
  const today = formatDateKey();
  const tomorrow = addDaysToDateKey(today, 1);
  const day2 = addDaysToDateKey(today, 2);
  const now = Date.now();
  return {
    tasks: [
      {
        id: "demo-task-1",
        title: "核对多端额度窗口与 API 花费隔离",
        goal: "OAuth 订阅与 API Key 费用严格分离，同账号瞬态波动不丢失额度窗口",
        notes: "通过 HRP 通知后端与桌面端验证 OAuth 与 API Key 双视图",
        dateKey: today,
        status: "doing",
        priority: "p0",
        assigneeAgentKey: "dev-mac/hc:t6",
        assigneeLabel: "动态思考等级与模型变体",
        source: "hrp",
        dispatchedAt: now - 15 * 60_000,
        trace: {
          sessionSnapshot: {
            agentKey: "dev-mac/hc:t6",
            title: "动态思考等级与模型变体",
            harness: "codex",
            deviceId: "dev-mac",
            deviceName: "MacBook",
            capturedAt: now - 15 * 60_000,
          },
          messages: [
            { id: "tm-1", role: "hrp", text: "已通过 HRP 派发并启动同账号额度保持与切号 0-stale 回归验证。", ts: now - 15 * 60_000 },
          ],
          executionResult: "已完成 21/21 切号实测，正在补充同账号瞬态保护回归用例。",
          cloudSyncedAt: now - 5 * 60_000,
        },
        createdAt: now - 45 * 60_000,
        updatedAt: now - 15 * 60_000,
      },
      {
        id: "demo-task-2",
        title: "整理右上角工具栏收纳动画与日历看板验收",
        notes: "小羊助理自动从今日对话提取并排入今日日程",
        dateKey: today,
        status: "todo",
        priority: "p1",
        source: "assistant",
        createdAt: now - 20 * 60_000,
        updatedAt: now - 20 * 60_000,
      },
      {
        id: "demo-task-3",
        title: "上游 Issue #47 回归跟进与用户反馈回复",
        notes: "订阅自 GitHub Issues 上游源",
        dateKey: tomorrow,
        status: "review",
        priority: "p1",
        source: "upstream",
        sourceRef: "GitHub #47",
        createdAt: now - 60 * 60_000,
        updatedAt: now - 10 * 60_000,
      },
      {
        id: "demo-task-4",
        title: "补齐 HarmonyOS 与移动端主题一致性巡检",
        dateKey: day2,
        status: "todo",
        priority: "p2",
        source: "manual",
        createdAt: now - 90 * 60_000,
        updatedAt: now - 90 * 60_000,
      },
      {
        id: "demo-task-5",
        title: "评估新增 Claude / Codex 插件扩展能力",
        dateKey: "backlog",
        status: "todo",
        priority: "p2",
        source: "assistant",
        createdAt: now - 120 * 60_000,
        updatedAt: now - 120 * 60_000,
      },
    ],
    feeds: [
      {
        id: "feed-demo-issues",
        name: "Herdr Pocket Issues",
        kind: "github-issues",
        target: "Crosery/herdr-pocket",
        enabled: true,
        lastSyncedAt: now - 8 * 60_000,
        items: [
          {
            id: "gh-issue-47",
            feedId: "feed-demo-issues",
            title: "#47 非 OAuth 模式下额度过期提示与 API 花费展示",
            summary: "建议区分 OAuth 订阅窗口与 API Key 花费统计",
            url: "https://github.com/Crosery/herdr-pocket/issues/47",
            publishedAt: now - 3600_000,
            importedTaskId: "demo-task-3",
          },
          {
            id: "gh-issue-51",
            feedId: "feed-demo-issues",
            title: "#51 支持日历维度任务看板与上游 RSS 订阅导入",
            summary: "希望能拖拽调整日期并用 HRP 直接派发给运行中 Agent",
            url: "https://github.com/Crosery/herdr-pocket/issues/51",
            publishedAt: now - 1800_000,
          },
        ],
      },
    ],
  };
}

function loadInitialState(): TaskBoardState {
  if (typeof localStorage === "undefined") {
    return isMockServer(settingsStore.get().server) ? buildDemoSeed() : { tasks: [], feeds: [] };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<TaskBoardState>;
      if (Array.isArray(parsed.tasks) && Array.isArray(parsed.feeds)) {
        if (parsed.tasks.length > 0 || parsed.feeds.length > 0 || !isMockServer(settingsStore.get().server)) {
          return { tasks: parsed.tasks, feeds: parsed.feeds };
        }
      }
    }
  } catch {
    // ignore corrupt storage
  }
  return isMockServer(settingsStore.get().server) ? buildDemoSeed() : { tasks: [], feeds: [] };
}

let state: TaskBoardState = loadInitialState();
const listeners = new Set<() => void>();

function persistAndEmit(next: TaskBoardState): void {
  state = next;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota errors
    }
  }
  for (const fn of [...listeners]) fn();
}

export const taskBoardStore = {
  get: (): TaskBoardState => state,
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  use<U>(selector: (s: TaskBoardState) => U): U {
    return useSyncExternalStore(
      taskBoardStore.subscribe,
      () => selector(state),
      () => selector(state),
    );
  },
  resetForTest(initial: TaskBoardState = { tasks: [], feeds: [] }): void {
    persistAndEmit(initial);
  },
};

/** Ensures mock demo mode hydrates demo tasks cleanly if switched into demo after initial boot. */
export function ensureDemoTaskSeedIfEmpty(): void {
  if (!isMockServer(settingsStore.get().server)) return;
  if (state.tasks.length > 0 || state.feeds.length > 0) return;
  persistAndEmit(buildDemoSeed());
}

export function createTaskCard(input: {
  title: string;
  goal?: string;
  notes?: string;
  dateKey?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  assigneeAgentKey?: string;
  assigneeLabel?: string;
  spaceKey?: string;
  source?: TaskSource;
  sourceRef?: string;
  sourceUrl?: string;
  trace?: TaskExecutionTrace;
}): TaskCard {
  const now = Date.now();
  const card: TaskCard = {
    id: makeId("task"),
    title: input.title.trim(),
    ...(input.goal?.trim() ? { goal: input.goal.trim() } : {}),
    ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
    dateKey: input.dateKey || formatDateKey(now),
    status: input.status ?? "todo",
    priority: input.priority ?? "p1",
    ...(input.assigneeAgentKey ? { assigneeAgentKey: input.assigneeAgentKey } : {}),
    ...(input.assigneeLabel ? { assigneeLabel: input.assigneeLabel } : {}),
    ...(input.spaceKey ? { spaceKey: input.spaceKey } : {}),
    source: input.source ?? "manual",
    ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    ...(input.trace ? { trace: input.trace } : {}),
    createdAt: now,
    updatedAt: now,
  };
  persistAndEmit({ ...state, tasks: [card, ...state.tasks] });
  return card;
}

export function updateTaskCard(id: string, patch: Partial<Omit<TaskCard, "id" | "createdAt">>): TaskCard | null {
  let updated: TaskCard | null = null;
  const tasks = state.tasks.map((t) => {
    if (t.id !== id) return t;
    updated = { ...t, ...patch, updatedAt: Date.now() };
    return updated;
  });
  if (!updated) return null;
  persistAndEmit({ ...state, tasks });
  return updated;
}

export function moveTaskCard(id: string, target: { dateKey?: string; status?: TaskStatus }): TaskCard | null {
  return updateTaskCard(id, {
    ...(target.dateKey !== undefined ? { dateKey: target.dateKey } : {}),
    ...(target.status !== undefined ? { status: target.status } : {}),
  });
}

export function deleteTaskCard(id: string): void {
  const nextTasks = state.tasks.filter((t) => t.id !== id);
  if (nextTasks.length === state.tasks.length) return;
  persistAndEmit({ ...state, tasks: nextTasks });
}

/**
 * Formats a clean HRP task dispatch envelope sent to an assigned Agent via `agent.operatorMessage`.
 */
export function buildTaskHrpDispatchMessage(task: TaskCard): string {
  const lines = [
    `[日历看板任务派发 · ${task.dateKey === "backlog" ? "待排期" : task.dateKey} · ${task.priority.toUpperCase()}]`,
    `任务：${task.title}`,
  ];
  if (task.notes) lines.push(`说明：${task.notes}`);
  if (task.sourceRef) lines.push(`来源：${task.sourceRef}${task.sourceUrl ? ` (${task.sourceUrl})` : ""}`);
  lines.push("请接收并推进该任务，关键进展直接通过 HRP 同步回看板。");
  return lines.join("\n");
}

/** Assigns a task card to an Agent and dispatches it immediately over HRP (`agent.operatorMessage`). */
export async function assignAndDispatchTaskViaHrp(
  taskId: string,
  agent: Pick<Agent, "key" | "deviceId" | "title" | "localId" | "sessionKey" | "programPid" | "sessionClearedAt"> & { harness?: string; where?: string },
): Promise<{ ok: boolean; error?: string }> {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, error: "任务不存在" };
  const label = agent.title?.trim() || agent.localId || agent.key;
  const payload = buildTaskHrpDispatchMessage(task);
  const now = Date.now();

  if (!isMockServer(settingsStore.get().server)) {
    try {
      await rpcCall(
        agent.deviceId,
        "agent.operatorMessage",
        {
          target: {
            agent: agent.key,
            ...(agent.sessionKey ? { sessionKey: agent.sessionKey } : {}),
            ...(agent.programPid ? { programPid: agent.programPid } : {}),
            ...(agent.sessionClearedAt ? { sessionClearedAt: agent.sessionClearedAt } : {}),
          },
          text: payload,
        },
        HRP_DISPATCH_TIMEOUT_MS,
      );
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || "HRP 派发失败" };
    }
  }

  const prevTrace = task.trace;
  const nextTrace: TaskExecutionTrace = {
    sessionSnapshot: {
      agentKey: agent.key,
      title: label,
      ...(agent.harness ? { harness: agent.harness } : {}),
      deviceId: agent.deviceId,
      ...(agent.where ? { spaceName: agent.where } : {}),
      capturedAt: now,
    },
    messages: [
      ...(prevTrace?.messages ?? []),
      { id: makeId("tm"), role: "hrp" as const, text: payload, ts: now },
    ].slice(-20),
    ...(prevTrace?.executionResult ? { executionResult: prevTrace.executionResult } : {}),
    cloudSyncedAt: now,
  };

  updateTaskCard(taskId, {
    assigneeAgentKey: agent.key,
    assigneeLabel: label,
    status: task.status === "todo" ? "doing" : task.status,
    source: task.source === "manual" ? "hrp" : task.source,
    dispatchedAt: now,
    trace: nextTrace,
  });
  return { ok: true };
}

/** Appends a traceable message or AI execution result onto a task card so history survives session exit. */
export function recordTaskExecutionResult(
  taskId: string,
  resultText: string,
  opts?: { role?: TaskTraceMessage["role"]; messageText?: string },
): TaskCard | null {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return null;
  const now = Date.now();
  const prev = task.trace;
  const messages = [...(prev?.messages ?? [])];
  if (opts?.messageText?.trim()) {
    messages.push({ id: makeId("tm"), role: opts.role ?? "result", text: opts.messageText.trim(), ts: now });
  }
  return updateTaskCard(taskId, {
    trace: {
      ...(prev?.sessionSnapshot ? { sessionSnapshot: prev.sessionSnapshot } : {}),
      messages: messages.slice(-20),
      executionResult: resultText.trim() || prev?.executionResult,
      cloudSyncedAt: now,
    },
  });
}

/** Quick helper used by Xiaoyang Assistant (or `/task` commands) to add a task directly to the Calendar Board. */
export function createTaskFromAssistant(
  title: string,
  opts?: { notes?: string; dateKey?: string; priority?: TaskPriority; assigneeAgentKey?: string; assigneeLabel?: string },
): TaskCard {
  return createTaskCard({
    title,
    notes: opts?.notes,
    dateKey: opts?.dateKey || formatDateKey(),
    priority: opts?.priority ?? "p1",
    assigneeAgentKey: opts?.assigneeAgentKey,
    assigneeLabel: opts?.assigneeLabel,
    source: "assistant",
    sourceRef: "小羊助理",
  });
}

/** Parses natural `/task` or Chinese task-capture commands issued inside Xiaoyang chat. */
export function parseAssistantQuickTaskCommand(input: string): { title: string; dateKey: string; priority: TaskPriority } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let rest = "";
  const slashMatch = /^\/(?:task|todo)\s+(.+)$/i.exec(trimmed);
  if (slashMatch) {
    rest = slashMatch[1]!.trim();
  } else {
    const zhMatch = /^(?:(?:帮我)?(?:加|记|建|放)(?:一个|一条|进)?(?:今日|今天|明天)?(?:任务|待办)[：:\s]+)(.+)$/.exec(trimmed);
    if (zhMatch) {
      rest = zhMatch[1]!.trim();
    }
  }
  if (!rest) return null;
  const today = formatDateKey();
  const isTomorrow = /明天/.test(trimmed);
  const priority: TaskPriority = /\bP0\b|紧急|立刻/i.test(rest) ? "p0" : /\bP2\b|低优/i.test(rest) ? "p2" : "p1";
  return {
    title: rest.replace(/\s*\bP[012]\b\s*/gi, " ").trim(),
    dateKey: isTomorrow ? addDaysToDateKey(today, 1) : today,
    priority,
  };
}

export function addUpstreamFeed(input: { name: string; kind: UpstreamFeedKind; target: string }): UpstreamFeed {
  const feed: UpstreamFeed = {
    id: makeId("feed"),
    name: input.name.trim() || input.target.trim(),
    kind: input.kind,
    target: input.target.trim(),
    enabled: true,
    items: [],
  };
  persistAndEmit({ ...state, feeds: [feed, ...state.feeds] });
  return feed;
}

export function removeUpstreamFeed(feedId: string): void {
  persistAndEmit({ ...state, feeds: state.feeds.filter((f) => f.id !== feedId) });
}

export function parseRssOrAtomXml(xml: string, feedId: string): UpstreamFeedItem[] {
  const items: UpstreamFeedItem[] = [];
  const blockRe = /<(?:entry|item)\b[^>]*>([\s\S]*?)<\/(?:entry|item)>/gi;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = blockRe.exec(xml)) !== null && items.length < 15) {
    const body = m[1] ?? "";
    const tagText = (tag: string): string => {
      const hit = new RegExp(`<${tag}\\b[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, "i").exec(body);
      return (hit?.[1] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    };
    const linkHref = /<link\b[^>]*href=["']([^"']+)["']/i.exec(body)?.[1] ?? tagText("link");
    const title = tagText("title");
    if (!title) continue;
    const summary = tagText("summary") || tagText("description");
    const idRaw = tagText("id") || tagText("guid") || linkHref || `${feedId}-${idx}`;
    const pubRaw = tagText("updated") || tagText("published") || tagText("pubDate");
    const publishedAt = pubRaw ? Date.parse(pubRaw) : undefined;
    items.push({
      id: idRaw.slice(0, 120),
      feedId,
      title: title.slice(0, 140),
      ...(summary ? { summary: summary.slice(0, 180) } : {}),
      ...(linkHref ? { url: linkHref } : {}),
      ...(typeof publishedAt === "number" && Number.isFinite(publishedAt) ? { publishedAt } : {}),
    });
    idx += 1;
  }
  return items;
}

/** Syncs an upstream GitHub Issues / Releases / RSS feed into the Task Board inbox. */
export async function syncUpstreamFeed(feedId: string): Promise<{ ok: boolean; count: number; error?: string }> {
  const feed = state.feeds.find((f) => f.id === feedId);
  if (!feed) return { ok: false, count: 0, error: "订阅源不存在" };

  if (isMockServer(settingsStore.get().server)) {
    const now = Date.now();
    const demoItem: UpstreamFeedItem = {
      id: `${feed.id}-sync-${Math.floor(now / 60_000)}`,
      feedId: feed.id,
      title: `[${feed.name}] 新同步上游事项`,
      summary: `来自 ${feed.target} 的最新动态`,
      publishedAt: now,
    };
    const merged = feed.items.some((i) => i.id === demoItem.id) ? feed.items : [demoItem, ...feed.items].slice(0, 20);
    persistAndEmit({
      ...state,
      feeds: state.feeds.map((f) =>
        f.id === feedId ? { ...f, lastSyncedAt: now, lastError: undefined, items: merged } : f,
      ),
    });
    return { ok: true, count: merged.length };
  }

  try {
    let fetchedItems: UpstreamFeedItem[] = [];
    if (feed.kind === "github-issues" || feed.kind === "github-releases") {
      const repoSlug = feed.target.replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, "");
      const endpoint =
        feed.kind === "github-issues"
          ? `https://api.github.com/repos/${repoSlug}/issues?state=open&per_page=12`
          : `https://api.github.com/repos/${repoSlug}/releases?per_page=8`;
      const resp = await fetch(endpoint, { headers: { Accept: "application/vnd.github+json" } });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as Array<Record<string, unknown>>;
      fetchedItems = json
        .filter((row) => !row.pull_request)
        .map((row) => ({
          id: String(row.id ?? row.number ?? row.tag_name ?? makeId("up")),
          feedId: feed.id,
          title:
            feed.kind === "github-issues"
              ? `#${row.number} ${String(row.title ?? "")}`
              : `${String(row.tag_name ?? "")} ${String(row.name ?? "")}`.trim(),
          summary: typeof row.body === "string" ? row.body.replace(/\s+/g, " ").trim().slice(0, 160) : undefined,
          url: typeof row.html_url === "string" ? row.html_url : undefined,
          publishedAt: typeof row.updated_at === "string" ? Date.parse(row.updated_at) : Date.now(),
        }));
    } else {
      const resp = await fetch(feed.target);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const xml = await resp.text();
      fetchedItems = parseRssOrAtomXml(xml, feed.id);
    }

    const prevImportMap = new Map(feed.items.map((it) => [it.id, it.importedTaskId]));
    const nextItems = fetchedItems.map((it) => ({
      ...it,
      ...(prevImportMap.get(it.id) ? { importedTaskId: prevImportMap.get(it.id) } : {}),
    }));
    persistAndEmit({
      ...state,
      feeds: state.feeds.map((f) =>
        f.id === feedId ? { ...f, lastSyncedAt: Date.now(), lastError: undefined, items: nextItems } : f,
      ),
    });
    return { ok: true, count: nextItems.length };
  } catch (err) {
    const msg = (err as Error)?.message || "拉取失败";
    persistAndEmit({
      ...state,
      feeds: state.feeds.map((f) => (f.id === feedId ? { ...f, lastError: msg } : f)),
    });
    return { ok: false, count: 0, error: msg };
  }
}

export function importUpstreamItemToBoard(feedId: string, itemId: string, dateKey: string = formatDateKey()): TaskCard | null {
  const feed = state.feeds.find((f) => f.id === feedId);
  const item = feed?.items.find((i) => i.id === itemId);
  if (!feed || !item) return null;
  const created = createTaskCard({
    title: item.title,
    notes: item.summary,
    dateKey,
    priority: "p1",
    source: "upstream",
    sourceRef: feed.name,
    sourceUrl: item.url,
  });
  persistAndEmit({
    ...state,
    feeds: state.feeds.map((f) =>
      f.id === feedId
        ? {
            ...f,
            items: f.items.map((i) => (i.id === itemId ? { ...i, importedTaskId: created.id } : i)),
          }
        : f,
    ),
  });
  return created;
}
