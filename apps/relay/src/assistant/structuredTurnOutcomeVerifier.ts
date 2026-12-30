/**
 * Structured Turn Outcome & Commitment Verifier (Shift-Left Unified Gate).
 *
 * Verifies assistant replies (both foreground chat and scheduled calendar tasks) against
 * ACTUAL tool execution receipts and LIVE persisted store state (`workspace` + `reminders`),
 * rather than trusting model prose:
 *   1. Multi-domain read-claim verification (every claimed domain requires a matching `ok` read receipt;
 *      index-only calls like `list_agents` never satisfy reading a session, and `list_reminders` never
 *      satisfies reading calendar schedules).
 *   2. Write / cancel / stop-follow claim verification against real persisted mutations & live store state.
 *   3. Follow-up executability verification (live task/reminder still exists, `status !== "done"`,
 *      `executor === "assistant"`, `triggerAssistant === true`, concrete `dueAt`, and clock-time alignment).
 *   4. Idempotent reminder deduplication and wrong-target cancellation protection.
 *   5. Streaming holdback so unverified claim text never leaks to viewers or survives stop/steer.
 */
import {
  resolveTaskExecutor,
  type Reminder,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";
import { classifyCalendarTurnPolicy } from "./calendarClausePlanner.ts";
import {
  parseExplicitClockTime,
  verifyCalendarReadReplyAgainstWindow,
  verifyCreatedTaskReplyAgainstStore,
} from "./calendarQueryMatcher.ts";
import {
  detectFutureFollowUpPromise,
  NON_FULFILLMENT_TOOLS,
  type PersistedCommitmentRef,
  type ToolExecutionReceipt,
} from "./proactivePromiseLedger.ts";
import { resolveScheduledTaskDueAt } from "./quietRuns.ts";
import { zonedParts } from "./timezone.ts";
import {
  classifyUserTurnIntent,
  formatAlreadyFiredReminderCopy,
  formatMissingDomainsReadCopy,
  formatUnbackedCommitmentCopy,
  formatUnverifiedReminderCancelCopy,
  formatUnverifiedReminderWriteCopy,
  formatUnverifiedStopFollowCopy,
  formatUnverifiedTaskWriteCopy,
  splitReplyClauses,
  type CommitmentFailureDiagnosis,
} from "./outcomeCopyAndBackfill.ts";
import type { WorkspaceStore } from "./workspace.ts";

export interface RecordedToolOutcome {
  readonly toolName: string;
  readonly ok: boolean;
  readonly input: Record<string, unknown>;
  readonly output: string;
}

export interface PersistedTurnEntity {
  readonly kind: "task" | "reminder" | "watch";
  readonly id: string;
  readonly toolName: string;
  readonly action: "created" | "updated" | "deleted" | "cancelled";
  readonly titleOrText?: string;
  readonly dueAt?: number;
}

export type VerifiedOutcomeDomain =
  | "calendar"
  | "reminders"
  | "logs"
  | "channel_messages"
  | "agent_session"
  | "workspace_files"
  | "web_browser"
  | "outbound_delivery";

const DOMAIN_READ_REQUIREMENTS: ReadonlyArray<{
  domain: VerifiedOutcomeDomain;
  pattern: RegExp;
  readTools: ReadonlySet<string>;
}> = [
  {
    domain: "calendar",
    pattern: /(?:日历|日程|安排|排期|日历任务)/i,
    readTools: new Set(["list_calendar_tasks", "get_calendar_task", "list_tasks"]),
  },
  {
    domain: "reminders",
    pattern: /(?:提醒列表|所有提醒|未触发提醒)/i,
    readTools: new Set(["list_reminders"]),
  },
  {
    domain: "logs",
    pattern: /(?:部署日志|报错日志|错误日志|运行日志|系统日志|日志|堆栈)/i,
    readTools: new Set(["read_logs", "read_agent", "read_session", "read_file", "inspect_workspace"]),
  },
  {
    domain: "channel_messages",
    pattern: /(?:群消息|群聊|私聊|聊天记录|飞书消息|微信消息|QQ消息|消息上下文)/i,
    readTools: new Set(["read_channel_messages", "read_thread_history", "check_owner_disposition"]),
  },
  {
    domain: "agent_session",
    pattern: /(?:终端|会话|智能体|\bagent\b)/i,
    // Index-only `list_agents` never reads session contents; require actual session/agent content read.
    readTools: new Set(["read_agent", "read_session"]),
  },
  {
    domain: "workspace_files",
    pattern: /(?:项目说明|说明里|说明文档|代码|源码|项目文件|封面文件|文件|目录|仓库|配置文件)/i,
    readTools: new Set(["read_file", "list_files", "inspect_workspace", "read_agent"]),
  },
  {
    domain: "web_browser",
    pattern: /(?:网页|网站|页面|浏览器|联网查询)/i,
    readTools: new Set(["browser_act", "browser_run", "browser_net", "fetch_webpage", "web_search"]),
  },
  {
    domain: "outbound_delivery",
    pattern: /(?:(?:已经|已|刚才|刚刚)(?:帮你|替你|给你)?(?:发到|发送到|发出|转达|回复).{0,12}(?:微信|QQ|飞书|钉钉|企业微信))|(?:(?:微信|QQ|飞书|钉钉|企业微信).{0,8}(?:已经|已)(?:发送|发出|回复|通知))/i,
    readTools: new Set(["reply_wechat", "reply_qq", "reply_feishu_dm", "reply_feishu_group", "reply_wecom", "reply_dingtalk", "notify_owner"]),
  },
];

const HONEST_DISCLAIMER_RE =
  /(?:还没(?:来得及)?(?:查|看|读|核实|核对|设|创建|取消|删除|处理|完成|搞定)|尚未(?:查|看|读|核实|核对|设|创建|取消|删除|处理|完成|搞定)|未能(?:核实|查到|查看|完成|取消|设置)|暂时(?:无法|没法|还没|不能)(?:核实|查证|查看|确认|处理|取消)|没有(?:查到|看到|拿到|落盘|找到))/;

const READ_CLAIM_RE =
  /(?:(?:我)?(?:已经|已|刚才|刚刚)(?:帮你|替你|给你)?(?:查看|查过|查完|看过|看完|读过|读完|核实|核对|排查|检查|确认)(?:了|过|完|好)?)|(?:已(?:查看|看完|查完|读完|已?读|核实|核对|检查|排查|确认))|(?:(?:群消息|消息|文件|日志|日历|日程|会话)已读)/;

const REMINDER_WRITE_CLAIM_RE =
  /(?:(?:已|已经|帮你|替你|给你)?(?:设好|设置好|定好|建好|创建好|排好|加上|添加好)了?(?:定时)?提醒)|(?:提醒(?:已|已经)(?:设好|设置|定好|创建|建好|添加))|(?:已(?:设置|设定|创建|添加)(?:定时)?提醒)/;

const TASK_WRITE_CLAIM_RE =
  /(?:(?:两|二|三|四|五|\d+)(?:项|条|个)都(?:已|已经)(?:添加|建好|创建|排好|安排)|全部(?:都)?(?:已|已经)(?:添加|建好|创建|排好|安排)|(?:已|已经|帮你|替你|给你)?(?:创建好|建好|新建好|安排好|排好|添加好)了?(?:日历|日程)?任务)|(?:(?:已|已经)(?:帮你|替你|给你)?(?:创建|新建|添加|安排)了?(?:今天|明天|明早|后天|下周|\d{1,2}月|\d{4}-|(?:上午|下午|晚上|凌晨)?[零〇一二两三四五六七八九十\d]{1,2}点)[^。！？!?\n]{0,30})|(?:(?:已|已经|帮你|替你|给你)?(?:建好|创建好|新建好|排好|添加好)了?(?:今天|明天|明早|后天|下周|\d{1,2}月|\d{4}-|(?:上午|下午|晚上|凌晨)?[零〇一二两三四五六七八九十\d]{1,2}点)[^。！？!?\n]{0,30})|(?:(?:任务|日程)(?:已|已经)(?:创建|建好|安排|排好|添加))|(?:^|[，,。！!\s])(?:创建好了|建好了|添加好了|今天已安排|已安排好了?)[。！!]?$/;

const CANCEL_REMINDER_CLAIM_RE =
  /(?:(?:已|已经|帮你|替你|给你)?(?:取消|删除|删掉|关闭|移除)(?:了|掉)?(?:这条|该|这个|你的)?提醒)|(?:提醒(?:已|已经)(?:取消|删除|关闭))/;

const STOP_FOLLOW_CLAIM_RE =
  /(?:(?:不会|不再|不用)(?:再)?(?:继续)?(?:跟进|提醒|盯|追踪))|(?:(?:已|已经)(?:停止|取消|关闭|结束)(?:后续)?(?:跟进|追踪|任务|提醒))/;

const EXPLICIT_READ_ONLY_QUERY_RE =
  /(?:(?:^|[\s，,])(?:只|仅)(?:列出|查看|查一下|查一查|查查|看|读|查询|检索))|(?:(?:不要|别|勿|禁止|切勿)(?:创建|新建|添加|修改|更新|删除|删掉|改动|写入|编辑))/;

const EXPLICIT_FUTURE_TIME_CUE_RE =
  /(?:明天|后天|今晚|下午|稍后|晚点|待会|等会|回头|一会儿?|过会|下周|到时候|有结果|完成后|查完|跑完)/;

const PAST_COMPLETED_DELIVERY_RE =
  /(?:^|[，,。！!\s])(?:我)?(?:已经|已|刚才|刚刚)(?:帮你|替你|给你)?(?:画|做|弄|生成|写|整理|发|送|完成)/;

/** Parses an explicit local clock time (`09:00`, `上午九点`, `下午3点半`, `18点`) into `{ hour, minute }`. */
export function extractExplicitClockTime(text: string): { hour: number; minute: number } | null {
  return parseExplicitClockTime(text);
}

/** Extracts local hour/minute in the relay's active user time zone from epoch ms. */
function localHourMinute(epochMs: number): { hour: number; minute: number } {
  const { hour, minute } = zonedParts(epochMs);
  return { hour, minute };
}

/** Returns true when the user explicitly restricts the turn to read-only inspection (forbids mutations). */
export function isExplicitReadOnlyUserQuery(query: string): boolean {
  const clean = query.trim();
  if (!clean) return false;
  if (classifyCalendarTurnPolicy(clean).directive === "no_write_clarification") return true;
  if (/(?:不要|不用|别)执行/.test(clean.split(/\n{2,}/)[0] ?? clean)) return true;
  return EXPLICIT_READ_ONLY_QUERY_RE.test(clean);
}

/** Extracts all verification domains referenced in `text` (never stops after the first match). */
export function extractClaimedDomains(text: string): VerifiedOutcomeDomain[] {
  const domains: VerifiedOutcomeDomain[] = [];
  for (const rule of DOMAIN_READ_REQUIREMENTS) {
    if (rule.pattern.test(text)) domains.push(rule.domain);
  }
  return domains;
}

/** Finds an identical active reminder to keep `set_reminder` idempotent across timeout retries. */
export function findDuplicateActiveReminder(
  existing: readonly Reminder[],
  candidate: { text: string; dueAt?: number; agent?: string; until?: "blocked" | "finished" },
): Reminder | undefined {
  const normText = candidate.text.trim().toLowerCase();
  if (!normText) return undefined;
  return existing.find((r) => {
    if (r.text.trim().toLowerCase() !== normText) return false;
    if ((r.agent ?? "") !== (candidate.agent ?? "")) return false;
    if ((r.until ?? "") !== (candidate.until ?? "")) return false;
    if (candidate.dueAt !== undefined && r.dueAt !== undefined) {
      return Math.abs(r.dueAt - candidate.dueAt) <= 60_000;
    }
    return candidate.dueAt === r.dueAt;
  });
}

/**
 * Prevents `cancel_reminder` from deleting the wrong reminder when the user explicitly named
 * one active reminder (`合成蓝色清单`) and the model passed the ID of a different reminder (`合成橙色清单`).
 */
export function findConflictingReminderTarget(
  existing: readonly Reminder[],
  targetId: string,
  userQuery: string,
): { conflict: boolean; reason?: string } {
  const rawQuery = userQuery.trim();
  if (!rawQuery || existing.length < 2) return { conflict: false };
  // Use the latest paragraph so merged prior user turns never mask the current cancellation target.
  const query = rawQuery.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean).at(-1) ?? rawQuery;
  const target = existing.find((r) => r.id === targetId);
  if (!target) return { conflict: false };
  const matchesQuery = (rem: Reminder): boolean => {
    const label = rem.text.trim();
    if (label.length >= 2 && query.includes(label)) return true;
    const chunks = label.split(/[\s，,。！？、:：()（）]+/).filter((s) => s.length >= 3);
    return chunks.some((c) => query.includes(c));
  };
  if (matchesQuery(target)) return { conflict: false };
  const better = existing.find((r) => r.id !== targetId && matchesQuery(r));
  if (better) {
    return {
      conflict: true,
      reason: `目标提醒（${target.text}）与用户指明的事项（${better.text}）不匹配，已拦截误删`,
    };
  }
  return { conflict: false };
}

/** Checks whether a reply contains a future-follow-up / completion / write / cancel claim needing verification. */
export function textRequiresOutcomeVerification(text: string): boolean {
  const clean = text.trim();
  if (!clean || HONEST_DISCLAIMER_RE.test(clean)) return false;
  return (
    READ_CLAIM_RE.test(clean) ||
    REMINDER_WRITE_CLAIM_RE.test(clean) ||
    TASK_WRITE_CLAIM_RE.test(clean) ||
    CANCEL_REMINDER_CLAIM_RE.test(clean) ||
    STOP_FOLLOW_CLAIM_RE.test(clean) ||
    Boolean(detectFutureFollowUpPromise(clean))
  );
}

/** Checks whether an active reminder or scheduled task still matches the user's named subject. */
function findActiveSubjectMatch(
  userQuery: string,
  reminders: readonly Reminder[],
  tasks: readonly WorkspaceTask[],
): boolean {
  const q = userQuery.trim();
  if (!q) return reminders.length > 0 || tasks.some((t) => t.status !== "done" && Boolean(t.triggerAssistant));
  const hitRem = reminders.some((r) => {
    const t = r.text.trim();
    return t.length >= 2 && q.includes(t);
  });
  if (hitRem) return true;
  return tasks.some((t) => {
    if (t.status === "done" || !t.triggerAssistant) return false;
    const title = t.title.trim();
    return title.length >= 2 && q.includes(title);
  });
}

export interface TurnVerificationResult {
  readonly allowed: boolean;
  readonly isTextTransform?: boolean;
  readonly reason?: string;
  readonly safeFallbackText?: string;
  readonly checkedDomains?: readonly VerifiedOutcomeDomain[];
  readonly missingDomains?: readonly VerifiedOutcomeDomain[];
  readonly verifiedCommitment?: PersistedCommitmentRef;
  readonly deadlineMs?: number;
  readonly expectedToolsForPromise?: readonly string[];
}

/** Per-turn structured tracker combining real tool outcomes with live store checks. */
export class StructuredTurnOutcomeVerifier {
  private readonly now: () => number;
  private readonly workspace?: WorkspaceStore;
  private readonly listReminders: () => readonly Reminder[];
  readonly toolOutcomes: RecordedToolOutcome[] = [];
  readonly entities: PersistedTurnEntity[] = [];
  private alreadyFiredRetry?: { text: string; firedAt: number };
  private streamHeldText = "";
  private streamCommitted = false;

  constructor(deps: {
    now: () => number;
    workspace?: WorkspaceStore;
    listReminders: () => readonly Reminder[];
  }) {
    this.now = deps.now;
    this.workspace = deps.workspace;
    this.listReminders = deps.listReminders;
  }

  resetRoundStream(): void {
    this.streamHeldText = "";
    this.streamCommitted = false;
  }

  /**
   * Decides whether incremental streaming delta `chunk` is safe to push to live viewers now,
   * or must be held until turn-end verification so unverified claims never flash or persist on abort.
   */
  filterStreamingChunk(chunk: string, opts: { occasion: string; hasTools: boolean }): string {
    if (opts.occasion !== "text" || !opts.hasTools) return chunk;
    if (this.streamCommitted) return chunk;
    this.streamHeldText += chunk;
    // Hold any text that makes or starts an unverified read/write/cancel/follow-up claim until verified at finish().
    const hasOkTools = this.toolOutcomes.some((t) => t.ok && !NON_FULFILLMENT_TOOLS.has(t.toolName));
    if (!hasOkTools) {
      if (textRequiresOutcomeVerification(this.streamHeldText)) return "";
      if (this.streamHeldText.length < 28 && /^(?:已|已经|刚才|刚刚|明天|后天|今晚|稍后|晚点|待会|回头|好的|我(?:先|这就|马上|去|会|已经|已)|帮|替|群消息|日历|日程|提醒|任务|创建|取消|不会|不再)/.test(this.streamHeldText.trim())) {
        return "";
      }
    } else if (textRequiresOutcomeVerification(this.streamHeldText)) {
      const check = this.verifyReply(this.streamHeldText, "", { occasion: "text" });
      if (!check.allowed) return "";
    }
    this.streamCommitted = true;
    const toEmit = this.streamHeldText;
    this.streamHeldText = "";
    return toEmit;
  }

  recordToolResult(toolName: string, ok: boolean, input: Record<string, unknown>, output: string): void {
    this.toolOutcomes.push({ toolName, ok, input, output });
  }

  recordEntity(entity: PersistedTurnEntity): void {
    this.entities.push(entity);
  }

  recordAlreadyFiredReminderRetry(text: string, firedAt: number): void {
    this.alreadyFiredRetry = { text, firedAt };
  }

  /** Returns reminder IDs newly persisted during this turn (for fault-journal tagging on turn error). */
  createdReminderIds(): string[] {
    return this.entities.filter((e) => (e.kind === "reminder" || e.kind === "watch") && e.action === "created").map((e) => e.id);
  }

  /** Returns the latest real persisted commitment ref recorded in this turn (for `ProactiveAssistantSeam`). */
  latestPersistedCommitmentForTool(toolName: string): PersistedCommitmentRef | undefined {
    for (let i = this.entities.length - 1; i >= 0; i -= 1) {
      const e = this.entities[i]!;
      if (e.toolName !== toolName || e.action !== "created") continue;
      return {
        kind: e.kind === "watch" ? "delegation" : e.kind,
        id: e.id,
        toolName,
      };
    }
    return undefined;
  }

  /**
   * Verifies `replyText` against actual turn tool outcomes and live store state.
   * Shared between foreground `text` turns and background `scheduled_task` turns.
   */
  verifyReply(
    replyText: string,
    userQuery: string,
    opts: { occasion: "text" | "scheduled_task"; task?: Pick<WorkspaceTask, "title" | "goal">; hasWriteRejection?: boolean },
  ): TurnVerificationResult {
    const clean = replyText.trim();
    if (!clean) return { allowed: true };

    const intent = opts.occasion === "text" ? classifyUserTurnIntent(userQuery) : { kind: "operational" as const, writeIntent: null, requestedReadDomains: [] as VerifiedOutcomeDomain[] };
    const attemptedWriteTool = this.toolOutcomes.some((t) =>
      t.toolName === "create_calendar_task" ||
      t.toolName === "batch_create_calendar_tasks" ||
      t.toolName === "update_calendar_task" ||
      t.toolName === "set_reminder",
    );
    if (intent.kind === "text_transform") {
      if (!opts.hasWriteRejection && !attemptedWriteTool) {
        return { allowed: true, isTextTransform: true };
      }
      // When a write tool was blocked during a prose/translate request, ONLY intercept false write-success claims;
      // never overwrite genuine polished prose (e.g. "改成：明天上午九点，请提醒我做咖啡店复盘。")!
      if (TASK_WRITE_CLAIM_RE.test(clean)) {
        return { allowed: false, reason: "unverified_task_write", safeFallbackText: formatUnverifiedTaskWriteCopy() };
      }
      if (REMINDER_WRITE_CLAIM_RE.test(clean)) {
        return { allowed: false, reason: "unverified_reminder_write", safeFallbackText: formatUnverifiedReminderWriteCopy(false) };
      }
      return { allowed: true, isTextTransform: true };
    }

    const { assertiveClauses, disclaimerClauses } = splitReplyClauses(clean);
    if (assertiveClauses.length === 0) return { allowed: true };
    const assertiveText = assertiveClauses.join("。");
    const disclaimerText = disclaimerClauses.join("。");

    const okReceipts: ToolExecutionReceipt[] = this.toolOutcomes
      .filter((t) => t.ok && !NON_FULFILLMENT_TOOLS.has(t.toolName))
      .map((t, idx) => ({
        receiptId: `stv_${idx}`,
        toolName: t.toolName,
        kind: "read",
        ok: true,
        summaryHash: "",
        executedAt: this.now(),
      }));
    const okToolSet = new Set(okReceipts.map((r) => r.toolName));

    // 0. If `set_reminder` detected an already-fired retried reminder, surface that real fact honestly.
    if (this.alreadyFiredRetry && (REMINDER_WRITE_CLAIM_RE.test(assertiveText) || intent.writeIntent === "set_reminder")) {
      return {
        allowed: false,
        reason: "retried_reminder_already_fired",
        safeFallbackText: formatAlreadyFiredReminderCopy(this.alreadyFiredRetry.text, this.alreadyFiredRetry.firedAt, this.now()),
      };
    }

    // 0b. Surface explicit pre-write reminder validation errors cleanly in natural human language.
    const validationErr = [...this.toolOutcomes]
      .reverse()
      .find((t) => t.toolName === "set_reminder" && !t.ok && t.output.includes("REMINDER_VALIDATION:"));
    if (validationErr) {
      const m = /REMINDER_VALIDATION:[^:]+:([^\n]+)/.exec(validationErr.output);
      const reasonCopy = m?.[1]?.trim().replace(/[。！!]?$/, "。") || formatUnverifiedReminderWriteCopy(true);
      return {
        allowed: false,
        reason: "reminder_validation_rejected",
        safeFallbackText: reasonCopy,
      };
    }

    // 1. Reminder creation claim OR explicit user set-reminder intent requires a verified `set_reminder` + live reminder.
    if (REMINDER_WRITE_CLAIM_RE.test(assertiveText) || intent.writeIntent === "set_reminder") {
      const liveReminders = this.listReminders();
      const created = this.entities.filter(
        (e) => (e.kind === "reminder" || e.kind === "watch") && e.action === "created" && liveReminders.some((r) => r.id === e.id),
      );
      if (!okToolSet.has("set_reminder") || created.length === 0) {
        const hadError = this.toolOutcomes.some((t) => t.toolName === "set_reminder" && !t.ok);
        return {
          allowed: false,
          reason: "unverified_reminder_write",
          safeFallbackText: formatUnverifiedReminderWriteCopy(hadError),
        };
      }
      // Verify claimed clock time in reply matches the actual persisted reminder dueAt!
      const replyClock = extractExplicitClockTime(assertiveText);
      const latestCreated = created[created.length - 1]!;
      const liveMatch = liveReminders.find((r) => r.id === latestCreated.id);
      if (replyClock && liveMatch?.dueAt !== undefined) {
        const actual = localHourMinute(liveMatch.dueAt);
        const diffMin = Math.abs(actual.hour * 60 + actual.minute - (replyClock.hour * 60 + replyClock.minute));
        if (diffMin > 15) {
          return {
            allowed: false,
            reason: "reminder_reply_time_mismatch",
            safeFallbackText: formatUnbackedCommitmentCopy({
              diagnosis: { kind: "wrong_time", title: liveMatch.text, actualDueAt: liveMatch.dueAt, requestedClock: replyClock },
              userQuery,
              replyText: assertiveText,
              nowMs: this.now(),
            }),
          };
        }
      }
    }

    // 2. Task creation claim requires a verified task write + live task in store.
    if (TASK_WRITE_CLAIM_RE.test(assertiveText)) {
      const created = this.entities.filter(
        (e) => e.kind === "task" && e.action === "created" && Boolean(this.workspace?.getTask(e.id)),
      );
      if (created.length === 0) {
        return {
          allowed: false,
          reason: "unverified_task_write",
          safeFallbackText: formatUnverifiedTaskWriteCopy(),
        };
      }
    }

    // 3. Cancel-reminder / stop-follow claim requires verified deletion/cancellation/completion.
    if (CANCEL_REMINDER_CLAIM_RE.test(assertiveText)) {
      const cancelled = this.entities.filter((e) => e.kind === "reminder" && e.action === "cancelled");
      if (!okToolSet.has("cancel_reminder") || cancelled.length === 0) {
        const cancelErr = [...this.toolOutcomes].reverse().find((t) => t.toolName === "cancel_reminder" && !t.ok);
        const notFoundError = Boolean(cancelErr && /没有[这该]?[条个]提醒|未找到|not found/i.test(cancelErr.output));
        const conflictError = Boolean(cancelErr && /不匹配|误删/.test(cancelErr.output));
        return {
          allowed: false,
          reason: "unverified_reminder_cancel",
          safeFallbackText: formatUnverifiedReminderCancelCopy({
            userQuery,
            reminders: this.listReminders(),
            nowMs: this.now(),
            notFoundError,
            conflictError,
          }),
        };
      }
    }
    if (STOP_FOLLOW_CLAIM_RE.test(assertiveText)) {
      const stoppedAny = this.entities.some(
        (e) => e.action === "deleted" || e.action === "cancelled" || (e.kind === "task" && e.action === "updated"),
      );
      const liveTasks = this.workspace?.listTasks().map((r) => r.task) ?? [];
      const liveReminders = this.listReminders();
      const stillActive = findActiveSubjectMatch(userQuery, liveReminders, liveTasks);
      if (!stoppedAny && stillActive) {
        return {
          allowed: false,
          reason: "unverified_stop_followup",
          safeFallbackText: formatUnverifiedStopFollowCopy({
            userQuery,
            tasks: liveTasks,
            reminders: liveReminders,
            nowMs: this.now(),
          }),
        };
      }
    }

    // 4. Multi-domain read / inspection verification: check both explicit read claims AND user read-intent domains!
    const disclaimedDomains = new Set<VerifiedOutcomeDomain>(extractClaimedDomains(disclaimerText));
    const assertiveClaimedDomains = READ_CLAIM_RE.test(assertiveText) ? extractClaimedDomains(assertiveText) : [];
    const intentDomainsToVerify = intent.requestedReadDomains.filter((d) => !disclaimedDomains.has(d));
    const targetDomains = [...new Set<VerifiedOutcomeDomain>([...assertiveClaimedDomains, ...intentDomainsToVerify])];

    if (targetDomains.length > 0) {
      const checked: VerifiedOutcomeDomain[] = [];
      const missing: VerifiedOutcomeDomain[] = [];
      for (const domain of targetDomains) {
        const rule = DOMAIN_READ_REQUIREMENTS.find((r) => r.domain === domain);
        if (!rule) continue;
        const satisfied = [...okToolSet].some((tool) => rule.readTools.has(tool));
        if (satisfied) checked.push(domain);
        else missing.push(domain);
      }
      // Also preserve already-checked domains from earlier tools in this turn (e.g. `read.mixed` read calendar, missed logs)
      for (const rule of DOMAIN_READ_REQUIREMENTS) {
        if (!checked.includes(rule.domain) && !missing.includes(rule.domain) && [...okToolSet].some((tool) => rule.readTools.has(tool))) {
          if (intent.requestedReadDomains.includes(rule.domain)) checked.push(rule.domain);
        }
      }
      if (missing.length > 0) {
        return {
          allowed: false,
          reason: `missing_domain_read_receipt:${missing.join(",")}`,
          checkedDomains: checked,
          missingDomains: missing,
          safeFallbackText: formatMissingDomainsReadCopy({
            checkedDomains: checked,
            missingDomains: missing,
            userQuery,
            replyText: assertiveText,
          }),
        };
      }
      // 4b. Scoped calendar store consistency check: compare reply against real tasks in the queried date/period window!
      if (checked.includes("calendar") && this.workspace) {
        const activeTasks = this.workspace.listTasks().map((r) => r.task).filter((t) => t.status !== "done");
        const readCheck = verifyCalendarReadReplyAgainstWindow({
          userQuery,
          assertiveText,
          activeTasks,
          nowMs: this.now(),
        });
        if (!readCheck.ok) {
          return {
            allowed: false,
            reason: readCheck.reason,
            safeFallbackText: readCheck.safeFallbackText,
          };
        }
      }
    } else if (READ_CLAIM_RE.test(assertiveText) && opts.occasion === "text" && okReceipts.length === 0 && !/^(?:你好|嗨|hi|hello|在吗)/i.test(userQuery.trim())) {
      if (/(?:查|看|核|读|日历|日程|日志|文件|代码|任务|提醒|群消息|会话|处理|状态|进度)/.test(userQuery)) {
        const queryDomains = extractClaimedDomains(userQuery);
        return {
          allowed: false,
          reason: "unverified_generic_read_claim",
          checkedDomains: [],
          missingDomains: queryDomains,
          safeFallbackText: formatMissingDomainsReadCopy({
            checkedDomains: [],
            missingDomains: queryDomains,
            userQuery,
            replyText: assertiveText,
          }),
        };
      }
    }

    // 5. Future follow-up / reminder / watch commitment MUST map to a live, executable, time-aligned record!
    const futurePhrase = detectFutureFollowUpPromise(assertiveText);
    if (futurePhrase) {
      if (
        opts.occasion === "text" &&
        okReceipts.length > 0 &&
        PAST_COMPLETED_DELIVERY_RE.test(assertiveText) &&
        !EXPLICIT_FUTURE_TIME_CUE_RE.test(assertiveText)
      ) {
        return { allowed: true };
      }
      const verified = this.resolveExecutableCommitment(userQuery, assertiveText);
      if (!verified) {
        const diagnosis = this.diagnoseCommitmentFailure(userQuery, assertiveText);
        return {
          allowed: false,
          reason: "unbacked_or_non_executable_commitment",
          safeFallbackText: formatUnbackedCommitmentCopy({
            diagnosis,
            userQuery,
            replyText: assertiveText,
            nowMs: this.now(),
          }),
        };
      }
      const createdLiveTasks = this.entities
        .filter((e) => e.kind === "task" && e.action === "created")
        .map((e) => this.workspace?.getTask(e.id)?.task)
        .filter((t): t is WorkspaceTask => Boolean(t));
      if (createdLiveTasks.length > 0) {
        const createdCheck = verifyCreatedTaskReplyAgainstStore({
          assertiveText,
          createdTasks: createdLiveTasks,
          nowMs: this.now(),
        });
        if (!createdCheck.ok) {
          return {
            allowed: false,
            reason: createdCheck.reason,
            safeFallbackText: createdCheck.safeFallbackText,
          };
        }
      }
      return {
        allowed: true,
        verifiedCommitment: verified.ref,
        deadlineMs: verified.deadlineMs,
        expectedToolsForPromise: verified.expectedTools,
      };
    }

    // 6. If a calendar task was created in this turn without a follow-up promise, verify reply date/time agrees with stored task!
    const createdLiveTasks = this.entities
      .filter((e) => e.kind === "task" && e.action === "created")
      .map((e) => this.workspace?.getTask(e.id)?.task)
      .filter((t): t is WorkspaceTask => Boolean(t));
    if (createdLiveTasks.length > 0) {
      const createdCheck = verifyCreatedTaskReplyAgainstStore({
        assertiveText,
        createdTasks: createdLiveTasks,
        nowMs: this.now(),
      });
      if (!createdCheck.ok) {
        return {
          allowed: false,
          reason: createdCheck.reason,
          safeFallbackText: createdCheck.safeFallbackText,
        };
      }
    }

    return { allowed: true };
  }

  /** Explains concretely why a follow-up commitment is not executable using real live store state. */
  private diagnoseCommitmentFailure(userQuery: string, replyText: string): CommitmentFailureDiagnosis {
    const requestedClock = extractExplicitClockTime(replyText) ?? extractExplicitClockTime(userQuery);
    for (let i = this.entities.length - 1; i >= 0; i -= 1) {
      const ent = this.entities[i]!;
      if (ent.action !== "created" || ent.kind !== "task") continue;
      const live = this.workspace?.getTask(ent.id)?.task;
      if (!live) return { kind: "deleted", title: ent.titleOrText };
      if (live.status === "done") return { kind: "already_done", title: live.title };
      if (resolveTaskExecutor(live) !== "assistant" || live.triggerAssistant !== true) {
        return { kind: "human_or_manual", title: live.title };
      }
      const dueAt = resolveScheduledTaskDueAt(live);
      if (dueAt === null) return { kind: "missing_time", title: live.title };
      if (requestedClock) {
        const actual = localHourMinute(dueAt);
        const diffMin = Math.abs(actual.hour * 60 + actual.minute - (requestedClock.hour * 60 + requestedClock.minute));
        if (diffMin > 15) {
          return { kind: "wrong_time", title: live.title, actualDueAt: dueAt, requestedClock };
        }
      }
    }
    return { kind: "none_created", requestedClock };
  }

  /** Verifies that at least one created entity in this turn is live, executable, and time-aligned. */
  private resolveExecutableCommitment(
    userQuery: string,
    replyText: string,
  ): { ref: PersistedCommitmentRef; deadlineMs?: number; expectedTools: string[] } | null {
    const requestedTime = extractExplicitClockTime(replyText) ?? extractExplicitClockTime(userQuery);
    const nowMs = this.now();
    const liveReminders = this.listReminders();

    for (let i = this.entities.length - 1; i >= 0; i -= 1) {
      const ent = this.entities[i]!;
      if (ent.action !== "created") continue;
      if (ent.kind === "task") {
        const live = this.workspace?.getTask(ent.id)?.task;
        if (!live) continue;
        if (live.status === "done") continue;
        if (resolveTaskExecutor(live) !== "assistant" || live.triggerAssistant !== true) continue;
        const dueAt = resolveScheduledTaskDueAt(live);
        if (dueAt === null) continue;
        if (requestedTime) {
          const actual = localHourMinute(dueAt);
          const diffMin = Math.abs(actual.hour * 60 + actual.minute - (requestedTime.hour * 60 + requestedTime.minute));
          if (diffMin > 15) continue;
        }
        const deadlineMs = Math.max(60_000, dueAt - nowMs);
        return {
          ref: { kind: "task", id: live.id, toolName: ent.toolName },
          deadlineMs,
          expectedTools: this.inferExpectedToolsForTask(live),
        };
      }
      if (ent.kind === "reminder" || ent.kind === "watch") {
        const live = liveReminders.find((r) => r.id === ent.id);
        if (!live) continue;
        if (live.dueAt !== undefined && requestedTime) {
          const actual = localHourMinute(live.dueAt);
          const diffMin = Math.abs(actual.hour * 60 + actual.minute - (requestedTime.hour * 60 + requestedTime.minute));
          if (diffMin > 15) continue;
        }
        const deadlineMs = live.dueAt !== undefined ? Math.max(60_000, live.dueAt - nowMs) : undefined;
        return {
          ref: { kind: ent.kind === "watch" ? "delegation" : "reminder", id: live.id, toolName: ent.toolName },
          deadlineMs,
          expectedTools: ent.kind === "watch" ? ["read_agent", "cancel_reminder"] : ["cancel_reminder"],
        };
      }
    }
    return null;
  }

  private inferExpectedToolsForTask(task: WorkspaceTask): string[] {
    const combined = `${task.title} ${task.goal ?? ""}`;
    const tools = new Set<string>(["update_calendar_task", "delete_calendar_task"]);
    for (const rule of DOMAIN_READ_REQUIREMENTS) {
      if (rule.pattern.test(combined)) {
        for (const t of rule.readTools) tools.add(t);
      }
    }
    return [...tools];
  }
}
