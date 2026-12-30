/**
 * Natural human-voiced outcome copy & bounded 1-shot authorized read-only backfill helpers.
 *
 * Ensures user-visible replies stay grounded in real store records (actual reminder/task
 * titles and scheduled times) and never leak internal engineering or self-training jargon
 * (such as tool names, receipt/persistence terminology, or policy slogans).
 */
import type { Reminder, WorkspaceTask } from "@herdr-pocket/protocol";
import { classifyCalendarTurnPolicy } from "./calendarClausePlanner.ts";
import {
  filterTasksForCalendarWindow,
  formatScopedCalendarCopy,
  parseCalendarTimeWindow,
} from "./calendarQueryMatcher.ts";
import { resolveScheduledTaskDueAt } from "./quietRuns.ts";
import { clip, oneLine } from "./speech.ts";
import { zonedDateKey, zonedParts } from "./timezone.ts";

export type OutcomeDomainKey =
  | "calendar"
  | "reminders"
  | "logs"
  | "channel_messages"
  | "agent_session"
  | "workspace_files"
  | "web_browser"
  | "outbound_delivery";

export type CommitmentFailureDiagnosis =
  | { kind: "none_created"; requestedClock?: { hour: number; minute: number } | null }
  | { kind: "human_or_manual"; title: string }
  | { kind: "missing_time"; title: string }
  | { kind: "wrong_time"; title: string; actualDueAt: number; requestedClock: { hour: number; minute: number } }
  | { kind: "deleted"; title?: string }
  | { kind: "already_done"; title: string };

export interface ReadOnlyBackfillPlanItem {
  readonly domain: OutcomeDomainKey;
  readonly toolName: "list_calendar_tasks" | "list_reminders" | "read_logs";
  readonly input: Record<string, unknown>;
}

export interface ReadOnlyBackfillOutcome {
  readonly domain: OutcomeDomainKey;
  readonly toolName: string;
  readonly ok: boolean;
  readonly out: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function addDaysToDateKey(dateKey: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function localTimeParts(epochMs: number): { hour: number; minute: number } {
  const { hour, minute } = zonedParts(epochMs);
  return { hour, minute };
}

/** Formats an epoch timestamp in natural Chinese relative to `nowMs` (e.g. `明早 9 点`, `今天 18:30`). */
export function formatHumanWhen(epochMs: number, nowMs: number): string {
  const today = zonedDateKey(nowMs);
  const tomorrow = addDaysToDateKey(today, 1);
  const target = zonedDateKey(epochMs);
  const { hour, minute } = localTimeParts(epochMs);
  const hhmm = `${pad2(hour)}:${pad2(minute)}`;
  if (target === tomorrow) {
    if (hour >= 5 && hour < 12 && minute === 0) return `明早 ${hour} 点`;
    return `明天 ${hhmm}`;
  }
  if (target === today) {
    if (minute === 0 && hour >= 1 && hour <= 23) return `今天 ${hour} 点`;
    return `今天 ${hhmm}`;
  }
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(target);
  if (m) return `${Number(m[1])}月${Number(m[2])}日 ${hhmm}`;
  return hhmm;
}

function formatRequestedClockLabel(
  text: string,
  clock: { hour: number; minute: number },
): string {
  const hasTomorrow = /(?:明天|明早|明日)/.test(text);
  const hasToday = /(?:今天|今早|今晚)/.test(text);
  const hhmm = `${pad2(clock.hour)}:${pad2(clock.minute)}`;
  if (hasTomorrow) {
    if (clock.hour >= 5 && clock.hour < 12 && clock.minute === 0) return `明早 ${clock.hour} 点`;
    return `明天 ${hhmm}`;
  }
  if (hasToday) {
    if (clock.minute === 0) return `今天 ${clock.hour} 点`;
    return `今天 ${hhmm}`;
  }
  return clock.minute === 0 ? `${clock.hour} 点` : hhmm;
}

function domainDisplayName(domain: OutcomeDomainKey, contextText: string): string {
  switch (domain) {
    case "calendar":
      return "日历";
    case "reminders":
      return "提醒";
    case "logs":
      return /部署日志/.test(contextText) ? "部署日志" : "日志";
    case "channel_messages":
      return /群里|群消息|群聊/.test(contextText) ? "群消息" : "聊天记录";
    case "agent_session":
      return "会话内容";
    case "workspace_files":
      return /项目说明|说明/.test(contextText) ? "项目说明" : "文件内容";
    case "web_browser":
      return "网页内容";
    case "outbound_delivery":
      return "外部消息发送结果";
  }
}

/** Finds the active reminder or scheduled task that best matches the current user request. */
export function findBestActiveSubject(
  userQuery: string,
  reminders: readonly Reminder[],
  tasks: readonly WorkspaceTask[],
): { kind: "reminder"; reminder: Reminder } | { kind: "task"; task: WorkspaceTask; dueAt: number | null } | null {
  const raw = userQuery.trim();
  const focus = raw.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean).at(-1) ?? raw;
  const matches = (label: string): boolean => {
    const clean = label.trim();
    if (!clean) return false;
    if (clean.length >= 2 && focus.includes(clean)) return true;
    return clean.split(/[\s，,。！？、:：()（）]+/).filter((c) => c.length >= 3).some((c) => focus.includes(c));
  };
  for (const r of reminders) {
    if (matches(r.text)) return { kind: "reminder", reminder: r };
  }
  for (const t of tasks) {
    if (t.status === "done") continue;
    if (matches(t.title)) return { kind: "task", task: t, dueAt: resolveScheduledTaskDueAt(t) };
  }
  return null;
}

export function formatUnverifiedReminderWriteCopy(hadError: boolean): string {
  return hadError ? "提醒还没设上，刚刚没有保存成功。" : "提醒还没设上，目前没有新增提醒。";
}

export function formatUnverifiedTaskWriteCopy(): string {
  return "这项日程还没建好，日历里目前没有新增安排。";
}

export function formatUnverifiedReminderCancelCopy(input: {
  userQuery: string;
  reminders: readonly Reminder[];
  nowMs: number;
  notFoundError: boolean;
  conflictError: boolean;
}): string {
  const { userQuery, reminders, nowMs, notFoundError, conflictError } = input;
  const matched = findBestActiveSubject(userQuery, reminders, []);
  const targetRem =
    matched?.kind === "reminder"
      ? matched.reminder
      : reminders.length === 1
        ? reminders[0]
        : undefined;
  const prefix = conflictError
    ? "刚才对错了提醒，原提醒没有改动，"
    : notFoundError
      ? "没找到对应的提醒，"
      : "";
  if (targetRem) {
    const title = clip(oneLine(targetRem.text), 24);
    const whenPart = targetRem.dueAt !== undefined ? `${formatHumanWhen(targetRem.dueAt, nowMs)}还会响` : "目前还在生效";
    const subject = matched?.kind === "reminder" ? `「${title}」这条提醒` : "这条提醒";
    return `${prefix}${subject}还没取消，${whenPart}。`;
  }
  return notFoundError ? "没找到对应的提醒，原来的提醒没有变动。" : "提醒还没取消，原来的提醒没有变动。";
}

export function formatUnverifiedStopFollowCopy(input: {
  userQuery: string;
  tasks: readonly WorkspaceTask[];
  reminders: readonly Reminder[];
  nowMs: number;
}): string {
  const { userQuery, tasks, reminders, nowMs } = input;
  const matched = findBestActiveSubject(userQuery, reminders, tasks);
  if (matched?.kind === "task") {
    const title = clip(oneLine(matched.task.title), 24);
    const when = matched.dueAt !== null ? `${formatHumanWhen(matched.dueAt, nowMs)}还会触发，` : "";
    return `「${title}」这项跟进还在队列里，${when}需要我帮你取消吗？`;
  }
  if (matched?.kind === "reminder") {
    const title = clip(oneLine(matched.reminder.text), 24);
    const when = matched.reminder.dueAt !== undefined ? `${formatHumanWhen(matched.reminder.dueAt, nowMs)}还会响，` : "";
    return `「${title}」这条提醒还在生效，${when}需要我帮你取消吗？`;
  }
  return "这项跟进还在队列里，目前没有取消，需要我帮你停掉吗？";
}

export function formatMissingDomainsReadCopy(input: {
  checkedDomains: readonly OutcomeDomainKey[];
  missingDomains: readonly OutcomeDomainKey[];
  userQuery: string;
  replyText: string;
}): string {
  const { checkedDomains, missingDomains, userQuery, replyText } = input;
  const ctx = `${userQuery} ${replyText}`;
  const missingLabels = missingDomains.map((d) => domainDisplayName(d, ctx));
  const checkedLabels = checkedDomains.map((d) => domainDisplayName(d, ctx));
  if (checkedLabels.length > 0 && missingLabels.length > 0) {
    return `只核对了${checkedLabels.join("和")}，${missingLabels.join("和")}还没读到，暂时确认不了这部分状态。`;
  }
  if (missingDomains.length === 1) {
    switch (missingDomains[0]) {
      case "calendar":
        return "没读到日历，安排还没核实。";
      case "logs":
        return `${missingLabels[0]}还没读到，暂时确认不了有没有报错。`;
      case "channel_messages":
        return /待办/.test(ctx)
          ? `${missingLabels[0]}还没读到，暂时确认不了里面有没有待办。`
          : `${missingLabels[0]}还没读到，暂时确认不了里面的内容。`;
      case "agent_session":
        return "对应的会话内容还没读到，暂时确认不了进展。";
      case "workspace_files":
        return `${missingLabels[0]}还没读到，暂时确认不了里面的内容。`;
      case "reminders":
        return "没读到提醒列表，暂时确认不了现有提醒。";
      default:
        return `没读到${missingLabels[0]}，暂时还确认不了情况。`;
    }
  }
  if (missingLabels.length > 1) {
    return `没读到${missingLabels.join("和")}，暂时还确认不了情况。`;
  }
  return "这边还没核对到具体情况，暂时确认不了结果。";
}

export function formatUnbackedCommitmentCopy(input: {
  diagnosis: CommitmentFailureDiagnosis;
  userQuery: string;
  replyText: string;
  nowMs: number;
}): string {
  const { diagnosis, userQuery, replyText, nowMs } = input;
  const ctx = `${userQuery} ${replyText}`;
  switch (diagnosis.kind) {
    case "human_or_manual":
      return `「${clip(oneLine(diagnosis.title), 24)}」建成了手动待办，到点不会自动触发提醒。`;
    case "missing_time":
      return `「${clip(oneLine(diagnosis.title), 24)}」还没设具体触发时间，目前不会到点自动跟进。`;
    case "wrong_time": {
      const actual = formatHumanWhen(diagnosis.actualDueAt, nowMs);
      const wanted = formatRequestedClockLabel(ctx, diagnosis.requestedClock);
      return `「${clip(oneLine(diagnosis.title), 24)}」设成了${actual}，和你说的${wanted}对不上，还没按你要求的时间排好。`;
    }
    case "deleted":
      return "对应的跟进任务已经被删掉了，目前不会到点自动提醒。";
    case "already_done":
      return `「${clip(oneLine(diagnosis.title), 24)}」已经标成完成了，到点不会再自动跟进。`;
    case "none_created": {
      const wanted = diagnosis.requestedClock ? formatRequestedClockLabel(ctx, diagnosis.requestedClock) : "";
      return wanted
        ? `还没建好${wanted}自动跟进的任务，目前不会到点自动提醒。`
        : "还没建好后续自动跟进的任务，目前不会到点自动提醒。";
    }
  }
}

/**
 * Plans at-most-1 bounded, zero-side-effect, zero-required-arg authorized read-only backfill
 * for domains the model forgot to read. NEVER plans any write, delete, cancel, or send tool.
 */
export function planAuthorizedReadOnlyBackfill(input: {
  missingDomains: readonly OutcomeDomainKey[];
  offeredTools: ReadonlySet<string> | null;
  allowTools?: ReadonlySet<string>;
  alreadyUsedTools: ReadonlySet<string>;
}): ReadOnlyBackfillPlanItem[] {
  const { missingDomains, offeredTools, allowTools, alreadyUsedTools } = input;
  const plan: ReadOnlyBackfillPlanItem[] = [];
  const seenTools = new Set<string>();
  const canRun = (toolName: string): boolean => {
    if (seenTools.has(toolName) || alreadyUsedTools.has(toolName)) return false;
    if (offeredTools && !offeredTools.has(toolName)) return false;
    if (allowTools && !allowTools.has(toolName)) return false;
    return true;
  };
  for (const domain of missingDomains) {
    let toolName: ReadOnlyBackfillPlanItem["toolName"] | null = null;
    if (domain === "calendar") toolName = "list_calendar_tasks";
    else if (domain === "reminders") toolName = "list_reminders";
    else if (domain === "logs") toolName = "read_logs";
    if (toolName && canRun(toolName)) {
      seenTools.add(toolName);
      plan.push({ domain, toolName, input: {} });
    }
  }
  return plan;
}

/** Summarizes the real results of an authorized 1-shot read-only backfill in natural Chinese. */
export function formatReadOnlyBackfillSummary(input: {
  outcomes: readonly ReadOnlyBackfillOutcome[];
  alreadyCheckedDomains: readonly OutcomeDomainKey[];
  remainingMissingDomains: readonly OutcomeDomainKey[];
  userQuery: string;
  replyText: string;
  tasks: readonly WorkspaceTask[];
  reminders: readonly Reminder[];
  nowMs: number;
}): string {
  const { outcomes, alreadyCheckedDomains, remainingMissingDomains, userQuery, replyText, tasks, reminders, nowMs } = input;
  const ctx = `${userQuery} ${replyText}`;
  const parts: string[] = [];

  if (alreadyCheckedDomains.length > 0 && outcomes.some((o) => o.ok)) {
    const alreadyLabels = alreadyCheckedDomains.map((d) => domainDisplayName(d, ctx));
    parts.push(`${alreadyLabels.join("和")}刚才已经看过`);
  }

  for (const o of outcomes) {
    if (!o.ok) continue;
    if (o.domain === "calendar") {
      const window = parseCalendarTimeWindow(userQuery, nowMs);
      const scoped = filterTasksForCalendarWindow(tasks, window);
      parts.push(formatScopedCalendarCopy({ tasks: scoped, window, nowMs, verb: "backfill" }));
    } else if (o.domain === "reminders") {
      if (reminders.length === 0) {
        parts.push("刚帮你看了下提醒，目前没有待触发的提醒");
      } else {
        const preview = reminders.slice(0, 3).map((r) => {
          const when = r.dueAt !== undefined ? `${formatHumanWhen(r.dueAt, nowMs)} ` : "";
          return `${when}「${clip(oneLine(r.text), 20)}」`;
        }).join("、");
        parts.push(`刚帮你看了下提醒，目前有 ${preview}`);
      }
    } else if (o.domain === "logs") {
      const cleanOut = o.out.trim();
      if (!cleanOut || /没有符合条件的日志/.test(cleanOut)) {
        parts.push("刚帮你翻了下最近 1 小时的日志，暂时没看到新记录");
      } else {
        const lines = cleanOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const sample = lines.slice(0, 2).map((l) => clip(l, 70)).join("；");
        parts.push(`刚帮你翻了下最近 1 小时的日志，查到 ${lines.length} 条记录（${sample}）`);
      }
    }
  }

  const failedDomains = outcomes.filter((o) => !o.ok).map((o) => o.domain);
  const unresolved = [...new Set<OutcomeDomainKey>([...failedDomains, ...remainingMissingDomains])];

  if (parts.length === 0) {
    return formatMissingDomainsReadCopy({
      checkedDomains: alreadyCheckedDomains,
      missingDomains: unresolved,
      userQuery,
      replyText,
    });
  }

  if (unresolved.length > 0) {
    const unresolvedLabels = unresolved.map((d) => domainDisplayName(d, ctx));
    parts.push(`${unresolvedLabels.join("和")}还没读到，暂时确认不了这部分状态`);
  }

  return `${parts.join("；")}。`;
}

/**
 * Executes at most 1 bounded authorized read-only backfill pass and formats the factual result.
 * Returns `null` if no authorized zero-side-effect read-only tool is available for `missingDomains`.
 */
export async function runBoundedReadOnlyBackfill(input: {
  missingDomains: readonly OutcomeDomainKey[];
  checkedDomains: readonly OutcomeDomainKey[];
  offeredTools: ReadonlySet<string> | null;
  allowTools?: ReadonlySet<string>;
  alreadyUsedTools: ReadonlySet<string>;
  userQuery: string;
  replyText: string;
  nowMs: number;
  getTasks: () => readonly WorkspaceTask[];
  getReminders: () => readonly Reminder[];
  execReadOnlyTool: (toolName: "list_calendar_tasks" | "list_reminders" | "read_logs", args: Record<string, unknown>) => Promise<{ ok: boolean; out: string }>;
}): Promise<string | null> {
  const plan = planAuthorizedReadOnlyBackfill({
    missingDomains: input.missingDomains,
    offeredTools: input.offeredTools,
    allowTools: input.allowTools,
    alreadyUsedTools: input.alreadyUsedTools,
  });
  if (plan.length === 0) return null;
  const plannedDomains = new Set<OutcomeDomainKey>(plan.map((p) => p.domain));
  const outcomes: ReadOnlyBackfillOutcome[] = [];
  for (const item of plan) {
    const res = await input.execReadOnlyTool(item.toolName, item.input);
    outcomes.push({ domain: item.domain, toolName: item.toolName, ok: res.ok, out: res.out });
  }
  const remainingMissingDomains = input.missingDomains.filter((d) => !plannedDomains.has(d));
  return formatReadOnlyBackfillSummary({
    outcomes,
    alreadyCheckedDomains: input.checkedDomains,
    remainingMissingDomains,
    userQuery: input.userQuery,
    replyText: input.replyText,
    tasks: input.getTasks(),
    reminders: input.getReminders(),
    nowMs: input.nowMs,
  });
}

export interface UserTurnIntent {
  readonly kind: "text_transform" | "operational";
  readonly writeIntent: "set_reminder" | "create_task" | "cancel_reminder" | null;
  readonly requestedReadDomains: readonly OutcomeDomainKey[];
}

const TEXT_TRANSFORM_REQUEST_RE =
  /(?:^(?:请|麻烦|帮我)?(?:润色|改写|翻译|优化|校对)(?:一下)?(?:这句|这段|下面这句|下面这段|以下)(?:话|文字|文案)?\s*[：:]|原样放进|放进(?:一行)?代码块|翻成英文|翻译成|译成英文|改成第一人称|改成第三人称|仅作(?:文案|示例)|帮我润色|帮我改写|复述这句)/;

const NO_WRITE_PROHIBITION_RE =
  /(?:不要|不用|别|勿|禁止|切勿)(?:真的)?(?:添加|创建|新建|设置|设|建|写|改动|修改)(?:任何)?(?:日历)?(?:任务|日程|提醒)/;

const READ_INTENT_ACTION_RE =
  /(?:帮我看|帮我查|帮我核|看下|看一下|查下|查一下|查看|列出|核对|检查|读一下|几点|有没有安排|有什么安排|有哪些|路径在|去看下|去看看)/;

const CLAUSE_DISCLAIMER_RE =
  /(?:还没(?:来得及)?(?:查|看|读|核实|核对|设|创建|取消|删除|处理|完成|搞定)|没(?:能)?(?:读到|查到|看到|找到|核实|核对|设上|保存)|尚未(?:查|看|读|核实|核对|设|创建|取消|删除|处理|完成)|未能(?:核实|查到|查看|完成|取消|设置)|暂时(?:无法|没法|还没|不能|确认不了)|还不确定|无法确认|不确定|没连上)/;

const EMPTY_CALENDAR_RE =
  /(?:没有安排|没安排|没排(?:什么)?(?:事|事情|日程|任务)?|是空的|空的|无安排|无任务|没有日程|没有任务|没有排好)/;

const ASSERTIVE_CALENDAR_EVENT_RE =
  /(?:有个|安排了|排了|有[一二两三\d]+[个项场]|(?:今天|明天|明早|上午|下午|晚上)[零〇一二两三四五六七八九十\d]{1,2}点半?.{0,10}(?:有|开|会|评审|讨论|面试|日程|任务))/;

/** Classifies whether the latest user turn asks for pure text transformation vs real read/write operations. */
export function classifyUserTurnIntent(userQuery: string): UserTurnIntent {
  const trimmed = userQuery.trim();
  if (!trimmed) return { kind: "operational", writeIntent: null, requestedReadDomains: [] };
  const policy = classifyCalendarTurnPolicy(trimmed);
  if (policy.directive === "prose_only") {
    return { kind: "text_transform", writeIntent: null, requestedReadDomains: [] };
  }
  const latest = policy.activeText || trimmed;
  if (TEXT_TRANSFORM_REQUEST_RE.test(latest)) {
    return { kind: "text_transform", writeIntent: null, requestedReadDomains: [] };
  }

  let writeIntent: UserTurnIntent["writeIntent"] = null;
  if (policy.directive === "allow" && !NO_WRITE_PROHIBITION_RE.test(latest)) {
    if (/(?:取消(?:这条|那个|一下)?提醒|不用再提醒|别再提醒|删掉?提醒)/.test(latest)) {
      writeIntent = "cancel_reminder";
    } else if (/(?:提醒我|设(?:置|一个|好)?提醒|定个提醒|到点叫我)/.test(latest)) {
      writeIntent = "set_reminder";
    } else if (/(?:(?:建|创建|新增|排)(?:一个|好|个)?(?:日历|定时)?(?:任务|日程))/.test(latest)) {
      writeIntent = "create_task";
    }
  }

  const requestedReadDomains: OutcomeDomainKey[] = [];
  if (READ_INTENT_ACTION_RE.test(latest)) {
    if (/(?:日历|日程|排期|明天(?:上午|下午|晚上)?有没有安排|今天(?:上午|下午|晚上)?有没有安排|日历任务)/.test(latest)) {
      requestedReadDomains.push("calendar");
    }
    if (/(?:部署日志|报错日志|错误日志|运行日志|系统日志|(?:查|看|读|核对|排查|检查)(?:一下|下)?(?:的)?日志)/.test(latest)) {
      requestedReadDomains.push("logs");
    }
    if (/(?:群里|群消息|群聊|聊天记录|飞书消息|微信消息|QQ消息)/.test(latest)) {
      requestedReadDomains.push("channel_messages");
    }
    if (/(?:项目说明|说明文档|路径在|代码|源码|配置文件|文件)/.test(latest)) {
      requestedReadDomains.push("workspace_files");
    }
    if (/(?:会话|终端)/.test(latest)) {
      requestedReadDomains.push("agent_session");
    }
    if (/(?:提醒列表|有哪些提醒|所有提醒)/.test(latest)) {
      requestedReadDomains.push("reminders");
    }
  }

  return { kind: "operational", writeIntent, requestedReadDomains };
}

/**
 * Splits a reply into clauses and separates honest disclaimers from assertive claims so a
 * partial disclaimer ("我还没看日历") never exempts an unverified assertion ("但已经核对部署日志").
 */
export function splitReplyClauses(text: string): {
  assertiveClauses: string[];
  disclaimerClauses: string[];
} {
  const rawParts = text
    .split(/[。！？!?；;\n]+/)
    .flatMap((seg) => seg.split(/(?:^|[，,])\s*(?=但是?|不过|可是|然而)/))
    .flatMap((seg) => {
      const subs = seg.split(/[，,]+/).map((s) => s.trim()).filter(Boolean);
      if (subs.length >= 2 && subs.some((s) => CLAUSE_DISCLAIMER_RE.test(s)) && subs.some((s) => !CLAUSE_DISCLAIMER_RE.test(s))) {
        return subs;
      }
      return seg.trim() ? [seg.trim()] : [];
    })
    .map((s) => s.trim())
    .filter(Boolean);

  const assertiveClauses: string[] = [];
  const disclaimerClauses: string[] = [];
  for (const part of rawParts) {
    if (CLAUSE_DISCLAIMER_RE.test(part) || /[?？]$/.test(part)) {
      disclaimerClauses.push(part);
    } else {
      assertiveClauses.push(part);
    }
  }
  return { assertiveClauses, disclaimerClauses };
}

/** True when the reply asserts a scheduled meeting/event despite the live calendar being empty. */
export function assertiveCalendarPresenceContradictsEmptyStore(assertiveText: string): boolean {
  if (!assertiveText.trim()) return false;
  if (EMPTY_CALENDAR_RE.test(assertiveText)) return false;
  return ASSERTIVE_CALENDAR_EVENT_RE.test(assertiveText);
}

/** Formats honest natural copy when a retried relative reminder had already fired earlier. */
export function formatAlreadyFiredReminderCopy(text: string, firedAt: number, nowMs: number): string {
  return `刚才那条「${clip(oneLine(text), 24)}」已经在${formatHumanWhen(firedAt, nowMs)}提醒过了，没有重复再设。`;
}
