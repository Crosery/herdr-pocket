/**
 * Pure domain & view-model helpers for the compact monochrome
 * Mobile UI (`Agents` hairline list + space pills, `Xiaoyang` `对话 | 今日 | 例行`).
 *
 * Kept strictly free of React Native runtime imports so every helper is directly
 * unit-testable in Node with deterministic timestamps and property-based tests.
 */
import type { Agent, AssistantItem, Device, Reminder } from "@herdr-pocket/protocol";
import { agentSpace } from "./format";
import { effectiveAgentStatus } from "../theme/tokens";

export type AssistantSegment = "chat" | "today" | "calendar" | "routines" | "teahouse";

export interface AssistantSegmentDescriptor {
  key: "chat" | "today" | "calendar" | "teahouse";
  label: string;
  a11y: string;
}

export const ASSISTANT_SEGMENTS: readonly { key: "chat" | "today" | "calendar"; label: string; a11y: string }[] = [
  { key: "chat", label: "对话", a11y: "和助理对话" },
  { key: "today", label: "今日", a11y: "今日 Agent 与动态总览" },
  { key: "calendar", label: "日历", a11y: "任务日历与定时日程" },
];

export const TEA_HOUSE_SEGMENT: AssistantSegmentDescriptor = {
  key: "teahouse",
  label: "茶会",
  a11y: "端到端加密茶会",
};

/** Returns the default 3 segments when OFF (Zero Footprint), or appends `茶会` as the 4th segment when ON. */
export function getVisibleAssistantSegments(teaHouseEnabled: boolean): readonly AssistantSegmentDescriptor[] {
  return teaHouseEnabled ? [...ASSISTANT_SEGMENTS, TEA_HOUSE_SEGMENT] : ASSISTANT_SEGMENTS;
}

/** Falls back to `"chat"` immediately if Tea House is turned OFF while viewing `"teahouse"`. */
export function resolveActiveAssistantSegment(
  segment: AssistantSegment,
  teaHouseEnabled: boolean,
): AssistantSegment {
  if (segment === "teahouse" && !teaHouseEnabled) return "chat";
  return segment;
}

export type AlmaSpaceDotTone = "blocked" | "working" | "done" | "neutral";

export interface AlmaSpacePill {
  name: string;
  count: number;
  blocked: number;
  working: number;
  done: number;
  tone: AlmaSpaceDotTone;
  deviceId: string;
}

export interface AlmaTodayCounts {
  needsYou: number;
  blockedAgents: number;
  pendingActions: number;
  working: number;
  done: number;
  quiet: number;
  notices: number;
  routines: number;
}

export interface AlmaTodayDigest {
  blockedAgents: Agent[];
  pendingActions: AssistantItem[];
  workingAgents: Agent[];
  doneAgents: Agent[];
  quietAgents: Agent[];
  notices: AssistantItem[];
  counts: AlmaTodayCounts;
  summaryLine: string;
}

export interface RoutineQuickPrompt {
  id: string;
  title: string;
  subtitle: string;
  prompt: string;
  icon: "clock-outline" | "bell-ring-outline" | "eye-outline" | "calendar-check-outline";
}

export const ROUTINE_QUICK_PROMPTS: readonly RoutineQuickPrompt[] = [
  {
    id: "morning-brief",
    title: "每日进展速览",
    subtitle: "每天早上 9 点汇总所有电脑上的 Agent 状态",
    prompt: "每天早上 9 点提醒并汇总一下所有电脑上 Agent 的进展",
    icon: "calendar-check-outline",
  },
  {
    id: "check-in-10m",
    title: "10 分钟后复查进度",
    subtitle: "到点自动检查当前运行中任务并汇报结果",
    prompt: "10 分钟后提醒我看一下当前运行中 Agent 的进度",
    icon: "clock-outline",
  },
  {
    id: "watch-blocked",
    title: "阻塞审批即时提醒",
    subtitle: "一旦有任务卡住需要确认，第一时间通知我",
    prompt: "帮我盯着所有正在跑的 Agent，谁卡住需要我审批就立刻叫我",
    icon: "bell-ring-outline",
  },
  {
    id: "watch-finish",
    title: "完成自动汇报",
    subtitle: "当前忙碌的任务跑完后，自动把结果发给我",
    prompt: "当前正在工作的 Agent 跑完以后告诉我结果",
    icon: "eye-outline",
  },
];

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const NOON_HOUR = 12;
const EVENING_HOUR = 18;
const MS_PER_DAY = 86_400_000;

function recentTs(a: Agent): number {
  return a.statusSince ?? a.updatedAt;
}

function byRecentDesc(x: Agent, y: Agent): number {
  return recentTs(y) - recentTs(x);
}

function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Formats a Chinese calendar headline such as `周一, 12月14日`.
 * Pure & deterministic for any finite timestamp.
 */
export function formatAlmaTodayDate(now = Date.now()): {
  dateLabel: string;
  weekday: string;
  monthDay: string;
} {
  const safeTs = Number.isFinite(now) ? now : Date.now();
  const d = new Date(safeTs);
  const weekday = WEEKDAYS_ZH[d.getDay()] ?? "周一";
  const monthDay = `${d.getMonth() + 1}月${d.getDate()}日`;
  return {
    dateLabel: `${weekday}, ${monthDay}`,
    weekday,
    monthDay,
  };
}

/**
 * Classifies a notice timestamp into a readable period label (`上午` / `下午` / `晚间` / `昨天` / `更早`).
 */
export function formatAlmaTimePeriod(ts: number, now = Date.now()): string {
  const dayDiff = Math.round((startOfLocalDay(now) - startOfLocalDay(ts)) / MS_PER_DAY);
  if (dayDiff === 0) {
    const h = new Date(ts).getHours();
    if (h < NOON_HOUR) return "上午";
    if (h < EVENING_HOUR) return "下午";
    return "晚间";
  }
  if (dayDiff === 1) return "昨天";
  return "更早";
}

/**
 * Builds the horizontal space filter pills for the agent list (`全部` is rendered first by caller).
 * Sorts spaces with blocked agents first, then active working, then total count, then name.
 */
export function buildAlmaSpacePills(
  agents: readonly Agent[],
  isOnline: (a: Agent) => boolean,
): AlmaSpacePill[] {
  const bySpace = new Map<
    string,
    { count: number; blocked: number; working: number; done: number; deviceId: string }
  >();

  for (const a of agents) {
    const sp = agentSpace(a);
    if (!sp) continue;
    const cur = bySpace.get(sp) ?? {
      count: 0,
      blocked: 0,
      working: 0,
      done: 0,
      deviceId: a.deviceId,
    };
    cur.count += 1;
    if (isOnline(a)) {
      const st = effectiveAgentStatus(a);
      if (st === "blocked") cur.blocked += 1;
      else if (st === "working") cur.working += 1;
      else if (st === "done") cur.done += 1;
    }
    bySpace.set(sp, cur);
  }

  return [...bySpace.entries()]
    .map(([name, info]): AlmaSpacePill => ({
      name,
      count: info.count,
      blocked: info.blocked,
      working: info.working,
      done: info.done,
      deviceId: info.deviceId,
      tone:
        info.blocked > 0
          ? "blocked"
          : info.working > 0
            ? "working"
            : info.done > 0
              ? "done"
              : "neutral",
    }))
    .sort(
      (a, b) =>
        b.blocked - a.blocked ||
        b.working - a.working ||
        b.done - a.done ||
        b.count - a.count ||
        a.name.localeCompare(b.name),
    );
}

/**
 * Builds the `今日` (Today) digest summarizing blocked agents, pending assistant actions,
 * working agents, settled/done agents, recent notices, and quiet (idle/offline) agents.
 */
export function summarizeTodayDigest({
  agents,
  devices,
  items,
  reminders,
}: {
  agents: readonly Agent[];
  devices: Record<string, Device>;
  items: readonly AssistantItem[];
  reminders: readonly Reminder[];
}): AlmaTodayDigest {
  const blockedAgents: Agent[] = [];
  const workingAgents: Agent[] = [];
  const doneAgents: Agent[] = [];
  const quietAgents: Agent[] = [];

  for (const a of agents) {
    if (a.isShell) continue;
    const online = Boolean(devices[a.deviceId]?.online);
    if (!online) {
      quietAgents.push(a);
      continue;
    }
    const st = effectiveAgentStatus(a);
    if (st === "blocked") blockedAgents.push(a);
    else if (st === "working") workingAgents.push(a);
    else if (st === "done") doneAgents.push(a);
    else quietAgents.push(a);
  }

  blockedAgents.sort(byRecentDesc);
  workingAgents.sort(byRecentDesc);
  doneAgents.sort(byRecentDesc);
  quietAgents.sort(byRecentDesc);

  const pendingActions = items
    .filter((it) => it.action?.state === "pending")
    .slice()
    .sort((a, b) => b.ts - a.ts);

  const notices = items
    .filter((it) => it.role === "notice" && Boolean(it.notice))
    .slice()
    .sort((a, b) => b.ts - a.ts);

  const needsYou = blockedAgents.length + pendingActions.length;
  const counts: AlmaTodayCounts = {
    needsYou,
    blockedAgents: blockedAgents.length,
    pendingActions: pendingActions.length,
    working: workingAgents.length,
    done: doneAgents.length,
    quiet: quietAgents.length,
    notices: notices.length,
    routines: reminders.length,
  };

  const parts: string[] = [];
  if (needsYou > 0) parts.push(`${needsYou} 待处理`);
  if (doneAgents.length > 0) parts.push(`${doneAgents.length} 已完成`);
  if (workingAgents.length > 0) parts.push(`${workingAgents.length} 进行中`);

  const summaryLine =
    parts.length > 0
      ? parts.join(" · ")
      : quietAgents.length > 0
        ? `${quietAgents.length} 个 Agent 待命中`
        : "暂无待处理任务 · 一切平稳";

  return {
    blockedAgents,
    pendingActions,
    workingAgents,
    doneAgents,
    quietAgents,
    notices,
    counts,
    summaryLine,
  };
}

/** Sorts routines/reminders with earliest due timestamp first, then watcher-only reminders. */
export function sortAlmaRoutines(reminders: readonly Reminder[]): Reminder[] {
  return [...reminders].sort((a, b) => {
    const da = a.dueAt ?? Number.POSITIVE_INFINITY;
    const db = b.dueAt ?? Number.POSITIVE_INFINITY;
    if (da !== db) return da - db;
    return a.id.localeCompare(b.id);
  });
}

export interface AssistantDraftState<S extends AssistantSegment = AssistantSegment> {
  segment: S;
  draft: string;
}

export type AssistantDraftAction<S extends AssistantSegment = AssistantSegment> =
  | { type: "change"; text: string }
  | { type: "switch_segment"; segment: S }
  | { type: "send_result"; sentText: string; sent: boolean }
  | { type: "new_chat" };

/**
 * Pure draft updater after a composer send resolves.
 * Clears the draft on a confirmed send unless the user has already started typing a newer draft.
 */
export function nextAssistantDraftAfterSend(currentDraft: string, sentText: string, sent: boolean): string {
  if (!sent) return currentDraft;
  return currentDraft === sentText ? "" : currentDraft;
}

/**
 * Deterministic reducer for AssistantScreen's lifted composer draft across segment switches.
 * Switching between `chat`, `today`, and `calendar` (or legacy `routines`) MUST preserve any unsent draft;
 * confirmed sends and explicit new-chat clears reset the draft cleanly.
 */
export function reduceAssistantDraftState<S extends AssistantSegment = AssistantSegment>(
  state: AssistantDraftState<S>,
  action: AssistantDraftAction<S>,
): AssistantDraftState<S> {
  switch (action.type) {
    case "change":
      return { ...state, draft: action.text };
    case "switch_segment":
      return { ...state, segment: action.segment };
    case "send_result":
      return { ...state, draft: nextAssistantDraftAfterSend(state.draft, action.sentText, action.sent) };
    case "new_chat":
      return { ...state, draft: "" };
  }
}

export interface AlmaWelcomeLayout {
  compact: boolean;
  avatarSize: number;
  titleSize: number;
  gap: number;
  paddingTop: number;
  paddingBottom: number;
  justify: "flex-start" | "center";
}

/**
 * Responsive metrics for the Assistant empty-state Welcome view so small/narrow phones
 * (e.g. 320x569dp Android) stay bounded inside a scrollable container without overlapping
 * the segment switcher above or hiding quick prompts behind the composer below.
 */
export function computeAlmaWelcomeLayout(viewportWidth: number, viewportHeight: number): AlmaWelcomeLayout {
  const w = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 390;
  const h = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 844;
  const compact = w < 360 || h < 660;
  return compact
    ? {
        compact: true,
        avatarSize: 64,
        titleSize: 18,
        gap: 10,
        paddingTop: 12,
        paddingBottom: 20,
        justify: "flex-start",
      }
    : {
        compact: false,
        avatarSize: 84,
        titleSize: 20,
        gap: 12,
        paddingTop: 24,
        paddingBottom: 28,
        justify: "center",
      };
}
