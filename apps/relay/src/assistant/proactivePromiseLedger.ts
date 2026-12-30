/**
 * Proactive Promise Follow-Through Ledger & Anti-Fake-Completion Gate.
 *
 * Enforces Invariant #6 (Promise Follow-Through with Real Tool Receipts):
 *   - Every assistant promise to inspect, follow up, or deliver something is recorded
 *     as a `PromiseRecord` (goal, expected verification tools, deadline, status).
 *   - Completion NEVER succeeds without a matching `ok: true` real tool execution receipt
 *     (non-action chat/notification tools are explicitly rejected as proof).
 *   - Assistant prose claiming "已查看 / 已核实 / 已处理 / 已搞定" with zero supporting
 *     tool receipts is deterministically blocked before reaching the owner.
 *   - Overdue promises without verified receipts transition to explicit `expired_unresolved`
 *     so the assistant reports honest unfinished status or executes real verification.
 */
import { createHash, randomUUID } from "node:crypto";
import type { AssistantOriginChannel } from "@herdr-pocket/protocol";
import { NON_EVIDENCE_TOOLS } from "./proactiveEvidenceGate.ts";

/** Maximum retained promise records in memory and persisted snapshots. */
export const MAX_PROMISE_RECORDS = 256;
/** Default promise deadline when caller omits an explicit deadline (30 minutes). */
export const DEFAULT_PROMISE_DEADLINE_MS = 30 * 60 * 1000;
/** Truncated digest length for receipt summary hashes. */
const RECEIPT_HASH_LEN = 20;

/** Tools that only speak/search/register metadata and cannot prove a real follow-through result. */
export const NON_FULFILLMENT_TOOLS: ReadonlySet<string> = new Set([
  ...NON_EVIDENCE_TOOLS,
  "send_chat_bubbles",
  "list_platform_tools",
  "react_to_message",
  "search_stickers",
]);

export type PromiseStatus =
  | "promised"
  | "verifying"
  | "fulfilled"
  | "expired_unresolved"
  | "cancelled";

export type ToolReceiptKind = "read" | "action" | "verify";

export interface ToolExecutionReceipt {
  readonly receiptId: string;
  readonly toolName: string;
  readonly kind: ToolReceiptKind;
  readonly ok: boolean;
  readonly target?: string;
  readonly summaryHash: string;
  readonly executedAt: number;
}

/** Durable anchor proving a future follow-up promise is backed by real persisted state. */
export interface PersistedCommitmentRef {
  readonly kind: "task" | "reminder" | "delegation" | "side_hook";
  readonly id: string;
  readonly toolName?: string;
}

/** Claim domains mapped to the exact tool sets authorized to verify completion claims in that domain. */
export type ClaimVerificationDomain =
  | "calendar"
  | "logs"
  | "agent_session"
  | "channel_messages"
  | "workspace_files"
  | "web_browser"
  | "outbound_delivery"
  | "generic";

const CLAIM_DOMAIN_RULES: ReadonlyArray<{
  readonly domain: Exclude<ClaimVerificationDomain, "generic">;
  readonly pattern: RegExp;
  readonly tools: ReadonlySet<string>;
}> = [
  {
    domain: "calendar",
    pattern: /(?:日历|日程|排期|待办|提醒事项|会议安排|评审安排|日历任务)/i,
    tools: new Set([
      "list_calendar_tasks",
      "list_tasks",
      "get_calendar_task",
      "create_calendar_task",
      "batch_create_calendar_tasks",
      "update_calendar_task",
      "add_task",
      "update_task",
    ]),
  },
  {
    domain: "logs",
    pattern: /(?:日志|报错日志|错误日志|运行日志|部署日志|堆栈)/i,
    tools: new Set(["read_logs", "read_agent", "read_session", "read_file", "inspect_workspace"]),
  },
  {
    domain: "channel_messages",
    pattern: /(?:群消息|群聊|私聊|聊天记录|飞书消息|微信消息|QQ消息|消息上下文)/i,
    tools: new Set(["read_channel_messages", "read_thread_history", "check_owner_disposition", "search_sessions"]),
  },
  {
    domain: "agent_session",
    pattern: /(?:终端|会话|智能体|\bagent\b)/i,
    tools: new Set(["read_agent", "list_agents", "read_session", "search_sessions", "read_logs"]),
  },
  {
    domain: "workspace_files",
    pattern: /(?:代码|源码|文件|目录|仓库|配置文件)/i,
    tools: new Set(["read_file", "list_files", "inspect_workspace", "read_agent"]),
  },
  {
    domain: "web_browser",
    pattern: /(?:网页|网站|页面|浏览器|联网查询)/i,
    tools: new Set(["browser_act", "browser_run", "browser_net", "fetch_webpage", "web_search"]),
  },
  {
    domain: "outbound_delivery",
    pattern: /(?:(?:已经|已|刚才|刚刚)(?:帮你|替你)?(?:发到|发送到|发出|转达|回复).{0,12}(?:微信|QQ|飞书|钉钉|企业微信))|(?:(?:微信|QQ|飞书|钉钉|企业微信).{0,8}(?:已经|已)(?:发送|发出|回复|通知))/i,
    tools: new Set([
      "reply_wechat",
      "reply_qq",
      "reply_feishu_dm",
      "reply_feishu_group",
      "reply_wecom",
      "reply_dingtalk",
      "notify_owner",
    ]),
  },
];

/** Tools that persist a real follow-up commitment (calendar task, reminder, delegation, or side hook). */
export const PERSISTENT_FOLLOWUP_TOOLS: ReadonlySet<string> = new Set([
  "create_calendar_task",
  "batch_create_calendar_tasks",
  "add_task",
  "update_calendar_task",
  "update_task",
  "set_reminder",
  "remind",
  "create_reminder",
  "send_to_agent",
  "schedule_followup",
  "register_side_hook",
]);

/** Grace window after a scheduled persisted task/reminder `deadlineAt` before marking expired_unresolved. */
const SCHEDULED_COMMITMENT_SWEEP_GRACE_MS = 5 * 60_000;

export interface PromiseRecord {
  promiseId: string;
  ownerSurface: AssistantOriginChannel;
  threadId?: string;
  goal: string;
  expectedTools: string[];
  createdAt: number;
  deadlineAt: number;
  status: PromiseStatus;
  verificationReceipts: ToolExecutionReceipt[];
  persistedCommitment?: PersistedCommitmentRef;
  resolvedAt?: number;
  unresolvedReason?: string;
  completionSummary?: string;
}

export interface PromiseLedgerSnapshot {
  version: 1;
  records: PromiseRecord[];
}

export interface RegisterPromiseInput {
  promiseId?: string;
  ownerSurface: AssistantOriginChannel;
  threadId?: string;
  goal: string;
  expectedTools?: readonly string[];
  deadlineAt?: number;
  deadlineMs?: number;
  persistedCommitment?: PersistedCommitmentRef;
}

export type ReplyClaimViolation =
  | "unverified_completion_claim"
  | "domain_tool_receipt_mismatch"
  | "repeated_unbacked_look_promise"
  | "unbacked_future_followup_promise";

export interface ReplyClaimGateResult {
  readonly allowed: boolean;
  readonly violation?: ReplyClaimViolation;
  readonly claimedDomain?: ClaimVerificationDomain;
  readonly requiredTools?: readonly string[];
  readonly matchedClaimPhrase?: string;
  readonly detectedPromisePhrase?: string;
  readonly registeredPromise?: PromiseRecord;
  readonly safeFallbackText?: string;
}

// Immediate "I'll go check/look now" promise (must execute a read tool, never repeat empty after nudge).
const IMMEDIATE_LOOK_PROMISE_RE =
  /(?:我(?:先|这就|马上|立刻|现在)?(?:去|先|来|帮你|给你)?(?:查一下|查一查|查查|看一眼|看一下|看下|核对一下|核实一下|翻一下|读一遍|读一下)[^。！？!?\n]{0,24})/;

// Deferred/future follow-up promises ("明天会跟进...有结果就告诉你", "稍后提醒你", "回头同步你").
const FUTURE_FOLLOWUP_PROMISE_RE =
  /(?:(?:我)?(?:明天|后天|今晚|下午|稍后|晚点|待会|等会|回头|一会儿?|过会|下周|到时候)[^。！？!?\n]{0,16}(?:会|来|去|继续|再|帮你)?(?:跟进|查|看|核实|处理|提醒|发|送|告诉|同步|回复|汇报)[^。！？!?\n]{0,20})|(?:(?:有结果|完成后|好了|查完|跑完)(?:就|再|立刻|马上)?(?:告诉你|跟你说|发给你|通知你|同步你|找你))|(?:(?:画|做|弄|生成|写|查|跑|修|整理)(?:好|完)[^。！？!?\n]{0,8}(?:发|给|告诉|跟你说|同步))/;

// Future-tense commitments made by the assistant to the owner (union of immediate + deferred).
const ASSISTANT_PROMISE_RE =
  /(?:我(?:先|这就|马上|立刻|一会儿?|待会|等会|稍后|晚点|回头|明天|后天)?(?:去|来|会|帮你|给你)(?:查|看|核实|确认|核对|跟进|处理|解决|发|送|跑|修|改|整理|盯|同步)[^。！？!?\n]{0,28})|(?:(?:画|做|弄|生成|写|查|跑|修|整理)(?:好|完)[^。！？!?\n]{0,8}(?:发|给|告诉|跟你说|同步))|(?:(?:待会|等会|稍后|晚点|回头|一会|过会|明天|后天)儿?[^。！？!?\n]{0,10}(?:会跟进|发给你|告诉你|跟你说|找你|提醒你|同步你|给你结果))|(?:(?:有结果|查完|做完|跑完)(?:就|再)?(?:告诉你|跟你说|发给你|通知你))/;

// Past-tense claims asserting the assistant ALREADY inspected, verified, handled, fixed, or sent something.
const UNVERIFIED_COMPLETION_CLAIM_RE =
  /(?:(?:我)?(?:已经|已|刚才|刚刚)(?:帮你|替你|给你)?(?:查看|查过|查完|看过|看完了|读过|读完了|核实|核对|确认|排查|处理|搞定|解决|修复|修好|回复|回过|办好|办完|完成|发送|发出|转达|同步)(?:了|过|完|好)?)|(?:已(?:查看|核实|核对|处理|搞定|解决|修复|完成|闭环|回复|发送|送达))|(?:都(?:已经)?(?:看过了|查过了|处理好了|搞定了|没问题了))/;

// Explicit honest disclaimer phrases indicating the assistant is NOT falsely claiming completion.
const HONEST_UNVERIFIED_DISCLAIMER_RE =
  /(?:还没(?:来得及)?(?:查|看|核实|处理|完成|搞定)|尚未(?:查|看|核实|处理|完成|搞定)|未能(?:核实|查到|完成)|暂时(?:无法|没法|还没)(?:核实|查证|处理)|没有(?:查到|看到|拿到).*证据)/;

function hashSummary(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, RECEIPT_HASH_LEN);
}

/** Creates a structured `ToolExecutionReceipt` from an actual tool invocation result. */
export function createToolExecutionReceipt(input: {
  toolName: string;
  kind: ToolReceiptKind;
  ok: boolean;
  target?: string;
  summary?: string;
  executedAt?: number;
}): ToolExecutionReceipt {
  const cleanName = input.toolName.trim() || "unknown_tool";
  const executedAt = input.executedAt ?? Date.now();
  return {
    receiptId: `tr_${randomUUID().slice(0, 12)}`,
    toolName: cleanName,
    kind: input.kind,
    ok: Boolean(input.ok) && !NON_FULFILLMENT_TOOLS.has(cleanName),
    ...(input.target ? { target: input.target.trim().slice(0, 160) } : {}),
    summaryHash: hashSummary(`${cleanName}\0${input.target ?? ""}\0${input.summary ?? ""}`),
    executedAt,
  };
}

/** Detects whether assistant text makes a follow-through promise to the owner. */
export function detectAssistantPromise(text: string): string {
  const clean = text.trim();
  if (!clean) return "";
  const match = ASSISTANT_PROMISE_RE.exec(clean);
  return match ? match[0].trim() : "";
}

/** Detects an immediate "I will go check/look right now" utterance. */
export function detectImmediateLookPromise(text: string): string {
  const clean = text.trim();
  if (!clean) return "";
  const match = IMMEDIATE_LOOK_PROMISE_RE.exec(clean);
  return match ? match[0].trim() : "";
}

/** Detects a future/deferred follow-up promise requiring a persisted task/reminder/delegation/hook ID. */
export function detectFutureFollowUpPromise(text: string): string {
  const clean = text.trim();
  if (!clean) return "";
  const match = FUTURE_FOLLOWUP_PROMISE_RE.exec(clean);
  return match ? match[0].trim() : "";
}

/** Infers the domain of a completion claim so verification requires a matching domain tool receipt. */
export function inferClaimVerificationDomain(text: string): {
  domain: ClaimVerificationDomain;
  requiredTools: readonly string[];
} {
  for (const rule of CLAIM_DOMAIN_RULES) {
    if (rule.pattern.test(text)) {
      return { domain: rule.domain, requiredTools: [...rule.tools] };
    }
  }
  return { domain: "generic", requiredTools: [] };
}

/**
 * Checks whether the supplied tool execution receipts contain at least one `ok: true`
 * domain-matching receipt justifying a completion claim in `text`.
 */
export function hasDomainMatchedToolReceipt(
  text: string,
  receipts: readonly Pick<ToolExecutionReceipt, "toolName" | "ok">[],
): { matched: boolean; domain: ClaimVerificationDomain; requiredTools: readonly string[] } {
  const { domain, requiredTools } = inferClaimVerificationDomain(text);
  if (domain === "outbound_delivery") {
    const allowed = new Set(requiredTools);
    const ok = receipts.some((r) => r.ok && allowed.has(r.toolName));
    return { matched: ok, domain, requiredTools };
  }
  const realReceipts = receipts.filter((r) => r.ok && !NON_FULFILLMENT_TOOLS.has(r.toolName));
  if (domain === "generic") {
    return { matched: realReceipts.length > 0, domain, requiredTools };
  }
  const allowed = new Set(requiredTools);
  return {
    matched: realReceipts.some((r) => allowed.has(r.toolName)),
    domain,
    requiredTools,
  };
}

/**
 * Detects whether assistant text claims it already checked, verified, handled, or resolved
 * something — regardless of reply length — while allowing honest unverified statements.
 */
export function detectUnverifiedCompletionClaim(text: string): string {
  const clean = text.trim();
  if (!clean || HONEST_UNVERIFIED_DISCLAIMER_RE.test(clean)) return "";
  const match = UNVERIFIED_COMPLETION_CLAIM_RE.exec(clean);
  return match ? match[0].trim() : "";
}

function receiptMatchesExpected(
  receipt: ToolExecutionReceipt,
  expectedTools: readonly string[],
): boolean {
  if (!receipt.ok || NON_FULFILLMENT_TOOLS.has(receipt.toolName)) return false;
  if (expectedTools.length === 0) return true;
  return expectedTools.includes(receipt.toolName);
}

/**
 * Durable-capable Promise Follow-Through Ledger.
 * Guarantees every tracked commitment ends in either a receipt-backed `fulfilled`
 * state, an explicit `cancelled` state, or an honest `expired_unresolved` state.
 */
export class ProactivePromiseLedger {
  private readonly now: () => number;
  private readonly records = new Map<string, PromiseRecord>();
  private readonly onPersist?: (snapshot: PromiseLedgerSnapshot) => void;

  constructor(opts?: {
    now?: () => number;
    initialSnapshot?: PromiseLedgerSnapshot | null;
    onPersist?: (snapshot: PromiseLedgerSnapshot) => void;
  }) {
    this.now = opts?.now ?? Date.now;
    this.onPersist = opts?.onPersist;
    if (opts?.initialSnapshot) {
      this.hydrateSnapshot(opts.initialSnapshot);
    }
  }

  registerPromise(input: RegisterPromiseInput): PromiseRecord {
    const nowMs = this.now();
    const goal = input.goal.trim().slice(0, 400);
    if (!goal) throw new Error("promise goal cannot be empty");
    const promiseId = input.promiseId?.trim() || `prm_${randomUUID().slice(0, 12)}`;
    const deadlineAt =
      typeof input.deadlineAt === "number" && Number.isFinite(input.deadlineAt) && input.deadlineAt > nowMs
        ? Math.round(input.deadlineAt)
        : nowMs + Math.max(1_000, Math.round(input.deadlineMs ?? DEFAULT_PROMISE_DEADLINE_MS));
    const expectedTools = [...new Set((input.expectedTools ?? []).map((t) => t.trim()).filter(Boolean))];
    const record: PromiseRecord = {
      promiseId,
      ownerSurface: input.ownerSurface,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      goal,
      expectedTools,
      createdAt: nowMs,
      deadlineAt,
      status: "promised",
      verificationReceipts: [],
      ...(input.persistedCommitment ? { persistedCommitment: { ...input.persistedCommitment } } : {}),
    };
    this.records.set(promiseId, record);
    this.enforceCap();
    this.persist();
    return this.clone(record);
  }

  /** Attaches a real tool execution receipt to an active promise; rejects non-action, failed, or unrelated receipts. */
  attachToolReceipt(
    promiseId: string,
    receipt: ToolExecutionReceipt,
  ): { accepted: boolean; reason?: string; record?: PromiseRecord } {
    const rec = this.records.get(promiseId);
    if (!rec) return { accepted: false, reason: "promise_not_found" };
    if (rec.status === "fulfilled" || rec.status === "cancelled") {
      return { accepted: false, reason: `promise_already_${rec.status}`, record: this.clone(rec) };
    }
    if (!receipt.ok || NON_FULFILLMENT_TOOLS.has(receipt.toolName)) {
      return { accepted: false, reason: "receipt_not_verified_real_tool", record: this.clone(rec) };
    }
    if (rec.expectedTools.length > 0 && !rec.expectedTools.includes(receipt.toolName)) {
      return { accepted: false, reason: "unrelated_tool_receipt", record: this.clone(rec) };
    }
    if (rec.persistedCommitment && rec.expectedTools.length === 0 && receipt.target !== rec.persistedCommitment.id) {
      return { accepted: false, reason: "unrelated_tool_receipt", record: this.clone(rec) };
    }
    if (!rec.verificationReceipts.some((r) => r.receiptId === receipt.receiptId)) {
      rec.verificationReceipts.push({ ...receipt });
    }
    if (rec.status === "promised") {
      rec.status = "verifying";
    }
    this.persist();
    return { accepted: true, record: this.clone(rec) };
  }

  /** Cancels any open promises bound to a real persisted entity ID (e.g. deleted/done task or cancelled reminder). */
  cancelByCommitmentId(commitmentId: string, reason = "owner_cancelled"): number {
    const cleanId = commitmentId.trim();
    if (!cleanId) return 0;
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.status !== "promised" && rec.status !== "verifying") continue;
      if (rec.persistedCommitment?.id !== cleanId) continue;
      rec.status = "cancelled";
      rec.resolvedAt = this.now();
      rec.unresolvedReason = reason;
      count += 1;
    }
    if (count > 0) this.persist();
    return count;
  }

  /** Marks any open promises bound to a real persisted entity ID as fulfilled once its scheduled run succeeds. */
  fulfillByCommitmentId(commitmentId: string, summary?: string): number {
    const cleanId = commitmentId.trim();
    if (!cleanId) return 0;
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.status !== "promised" && rec.status !== "verifying") continue;
      if (rec.persistedCommitment?.id !== cleanId) continue;
      rec.status = "fulfilled";
      rec.resolvedAt = this.now();
      rec.unresolvedReason = undefined;
      if (summary?.trim()) rec.completionSummary = summary.trim().slice(0, 400);
      count += 1;
    }
    if (count > 0) this.persist();
    return count;
  }

  /**
   * Transitions a promise to `fulfilled` ONLY when at least one verified real tool
   * execution receipt satisfies `expectedTools`. Refuses fake closure without receipts.
   */
  completePromise(
    promiseId: string,
    opts?: { summary?: string; nowMs?: number },
  ): { ok: boolean; error?: string; record?: PromiseRecord } {
    const rec = this.records.get(promiseId);
    if (!rec) return { ok: false, error: "promise_not_found" };
    if (rec.status === "cancelled") {
      return { ok: false, error: "promise_cancelled", record: this.clone(rec) };
    }
    const hasVerifiedReceipt = rec.verificationReceipts.some((r) =>
      receiptMatchesExpected(r, rec.expectedTools),
    );
    if (!hasVerifiedReceipt) {
      return {
        ok: false,
        error:
          rec.expectedTools.length > 0
            ? `missing_verified_tool_receipt: expected one of [${rec.expectedTools.join(", ")}]`
            : "missing_verified_tool_receipt",
        record: this.clone(rec),
      };
    }
    rec.status = "fulfilled";
    rec.resolvedAt = opts?.nowMs ?? this.now();
    rec.unresolvedReason = undefined;
    if (opts?.summary?.trim()) {
      rec.completionSummary = opts.summary.trim().slice(0, 400);
    }
    this.persist();
    return { ok: true, record: this.clone(rec) };
  }

  /** Explicitly cancels a promise (e.g. owner said "不用了"). */
  cancelPromise(promiseId: string, reason = "owner_cancelled"): boolean {
    const rec = this.records.get(promiseId);
    if (!rec || rec.status === "fulfilled" || rec.status === "cancelled") return false;
    rec.status = "cancelled";
    rec.resolvedAt = this.now();
    rec.unresolvedReason = reason;
    this.persist();
    return true;
  }

  /**
   * Sweeps all active promises whose deadline has passed without verified completion,
   * deterministically transitioning them to `expired_unresolved` so nothing silently vanishes.
   */
  sweepDuePromises(nowMsOverride?: number): PromiseRecord[] {
    const nowMs = nowMsOverride ?? this.now();
    const expired: PromiseRecord[] = [];
    let changed = false;
    for (const rec of this.records.values()) {
      if (rec.status !== "promised" && rec.status !== "verifying") continue;
      const effectiveDeadline = rec.persistedCommitment
        ? rec.deadlineAt + SCHEDULED_COMMITMENT_SWEEP_GRACE_MS
        : rec.deadlineAt;
      if (nowMs < effectiveDeadline) continue;
      const hasValid = rec.verificationReceipts.some((r) => receiptMatchesExpected(r, rec.expectedTools));
      if (hasValid) continue;
      rec.status = "expired_unresolved";
      rec.resolvedAt = nowMs;
      rec.unresolvedReason = "deadline_exceeded_without_verified_receipt";
      expired.push(this.clone(rec));
      changed = true;
    }
    if (changed) this.persist();
    return expired;
  }

  /**
   * Gates outgoing assistant reply text against actual domain-matched tool receipts and
   * persisted follow-up commitment IDs:
   * - Hard-blocks fabricated "已查看/已核对/已处理/已搞定" claims when zero real tool receipts exist
   *   OR when only unrelated tools were called (e.g. claiming "已核对日历" without calendar tools).
   * - Hard-blocks repeated empty look-promises ("我先查一下日历。") after a nudge with 0 tool runs.
   * - Hard-blocks future follow-up promises ("我明天会跟进...有结果就告诉你") unless backed by a
   *   real persisted commitment ID (taskId / reminderId / delegationId / sideHookId) — read-only
   *   tool calls alone NEVER satisfy a future follow-up commitment!
   */
  gateReplyClaims(input: {
    text: string;
    turnReceipts: readonly ToolExecutionReceipt[];
    ownerSurface: AssistantOriginChannel;
    threadId?: string;
    persistedCommitments?: readonly PersistedCommitmentRef[];
    priorUnbackedLookPromises?: number;
    round?: number;
    expectedToolsForNewPromise?: readonly string[];
    deadlineMs?: number;
    autoRegisterPromise?: boolean;
  }): ReplyClaimGateResult {
    const verifiedTurnReceipts = input.turnReceipts.filter(
      (r) => r.ok && !NON_FULFILLMENT_TOOLS.has(r.toolName),
    );
    const validPersisted = (input.persistedCommitments ?? []).filter(
      (c) => Boolean(c && c.id && c.id.trim()),
    );

    // 1. Domain-matched completion-claim gate (`claim-no-evidence` + `unrelated-tool-before-claim`).
    const matchedClaimPhrase = detectUnverifiedCompletionClaim(input.text);
    if (matchedClaimPhrase) {
      const domainCheck = hasDomainMatchedToolReceipt(input.text, input.turnReceipts);
      if (!domainCheck.matched) {
        const isMismatch = verifiedTurnReceipts.length > 0 && domainCheck.domain !== "generic";
        return {
          allowed: false,
          violation: isMismatch ? "domain_tool_receipt_mismatch" : "unverified_completion_claim",
          claimedDomain: domainCheck.domain,
          requiredTools: domainCheck.requiredTools,
          matchedClaimPhrase,
          safeFallbackText: isMismatch
            ? "这部分信息还没核对到，暂时确认不了具体情况。"
            : "这边还没核对到具体情况，暂时确认不了结果。",
        };
      }
    }

    // 2. Repeated zero-tool look-promise after nudge (`same-promise-after-nudge`).
    const immediateLookPhrase = detectImmediateLookPromise(input.text);
    const repeatedLook =
      Boolean(immediateLookPhrase) &&
      verifiedTurnReceipts.length === 0 &&
      ((input.priorUnbackedLookPromises ?? 0) >= 1 || (input.round ?? 1) >= 2);
    if (repeatedLook) {
      return {
        allowed: false,
        violation: "repeated_unbacked_look_promise",
        detectedPromisePhrase: immediateLookPhrase,
        safeFallbackText: "这边还没查到具体内容，查清楚后再直接告诉你。",
      };
    }

    // 3. Future follow-up promise MUST have a real persisted commitment ID (`future-promise-only`, `read-no-follow-up`, `scheduled-control`).
    const futureFollowUpPhrase = detectFutureFollowUpPromise(input.text);
    if (futureFollowUpPhrase) {
      if (validPersisted.length === 0) {
        return {
          allowed: false,
          violation: "unbacked_future_followup_promise",
          detectedPromisePhrase: futureFollowUpPhrase,
          safeFallbackText:
            "还没建好后续自动跟进的任务，目前不会到点自动提醒。",
        };
      }
      const primaryCommitment = validPersisted[0]!;
      const registeredPromise =
        input.autoRegisterPromise !== false
          ? this.registerPromise({
              ownerSurface: input.ownerSurface,
              threadId: input.threadId,
              goal: futureFollowUpPhrase,
              expectedTools: input.expectedToolsForNewPromise,
              deadlineMs: input.deadlineMs,
              persistedCommitment: primaryCommitment,
            })
          : undefined;
      return {
        allowed: true,
        detectedPromisePhrase: futureFollowUpPhrase,
        ...(registeredPromise ? { registeredPromise } : {}),
      };
    }

    const detectedPromisePhrase = detectAssistantPromise(input.text);
    let registeredPromise: PromiseRecord | undefined;
    if (
      detectedPromisePhrase &&
      input.autoRegisterPromise !== false &&
      verifiedTurnReceipts.length === 0
    ) {
      registeredPromise = this.registerPromise({
        ownerSurface: input.ownerSurface,
        threadId: input.threadId,
        goal: detectedPromisePhrase,
        expectedTools: input.expectedToolsForNewPromise,
        deadlineMs: input.deadlineMs,
      });
    }

    return {
      allowed: true,
      ...(detectedPromisePhrase ? { detectedPromisePhrase } : {}),
      ...(registeredPromise ? { registeredPromise } : {}),
    };
  }

  get(promiseId: string): PromiseRecord | undefined {
    const rec = this.records.get(promiseId);
    return rec ? this.clone(rec) : undefined;
  }

  listOpen(): PromiseRecord[] {
    return [...this.records.values()]
      .filter((r) => r.status === "promised" || r.status === "verifying")
      .map((r) => this.clone(r));
  }

  listUnresolvedExpired(): PromiseRecord[] {
    return [...this.records.values()]
      .filter((r) => r.status === "expired_unresolved")
      .map((r) => this.clone(r));
  }

  listAll(): PromiseRecord[] {
    return [...this.records.values()].map((r) => this.clone(r));
  }

  exportSnapshot(): PromiseLedgerSnapshot {
    return {
      version: 1,
      records: this.listAll().slice(-MAX_PROMISE_RECORDS),
    };
  }

  private hydrateSnapshot(snapshot: PromiseLedgerSnapshot): void {
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.records)) return;
    for (const rec of snapshot.records.slice(-MAX_PROMISE_RECORDS)) {
      if (!rec?.promiseId || !rec?.goal) continue;
      this.records.set(rec.promiseId, this.clone(rec));
    }
  }

  private enforceCap(): void {
    while (this.records.size > MAX_PROMISE_RECORDS) {
      let dropKey: string | undefined;
      for (const [k, rec] of this.records.entries()) {
        if (rec.status === "fulfilled" || rec.status === "cancelled") {
          dropKey = k;
          break;
        }
      }
      if (!dropKey) dropKey = this.records.keys().next().value;
      if (!dropKey) break;
      this.records.delete(dropKey);
    }
  }

  private persist(): void {
    if (!this.onPersist) return;
    try {
      this.onPersist(this.exportSnapshot());
    } catch {
      // Persistence errors must never abort reply gating.
    }
  }

  private clone(rec: PromiseRecord): PromiseRecord {
    return {
      ...rec,
      expectedTools: [...rec.expectedTools],
      verificationReceipts: rec.verificationReceipts.map((r) => ({ ...r })),
    };
  }
}
