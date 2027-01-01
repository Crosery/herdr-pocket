/**
 * Layer-1 `fast_reply` Evidence & Promise Hard Gate.
 *
 * Enforces that the tool-less fast path (`fast_reply`) NEVER emits:
 *   1. Unverified factual/inspection/action claims ("已核对/已查看/已确认/已处理/已安排" etc.)
 *      when zero real tool execution receipts exist in the turn; OR
 *   2. Unbacked future follow-up promises ("明天会跟进/明天跟进/回头我跟进/稍后告诉你" etc.)
 *      when zero persisted task, reminder, delegation, or promise IDs exist in the turn.
 *
 * Violations deterministically upgrade `fast_reply` -> `wake_main` (or `ignore` for unmentioned
 * group chatter) so the main assistant executes real tools or persists durable follow-up items.
 */
import { stripEmojiText, type AssistantOrigin } from "@herdr-pocket/protocol";
import { redactOutboundSecrets } from "./outboundFormatters.ts";
import { NON_EVIDENCE_TOOLS } from "./proactiveEvidenceGate.ts";
import {
  NON_FULFILLMENT_TOOLS,
  detectAssistantPromise,
  detectUnverifiedCompletionClaim,
} from "./proactivePromiseLedger.ts";
import { redactTeaConsultSecrets } from "./teaTools.ts";

export interface FastReplyBoundaryInput {
  readonly inboundText: string;
  readonly replyText: string;
  readonly origin: AssistantOrigin;
  readonly senderRole?: "owner" | "external" | "system";
  readonly isMentioned?: boolean;
  /** Optional safety validator injected by caller (e.g., SideAssistant injection/secret guard). */
  readonly isTextSafe?: (text: string) => boolean;
  /** Real verified tool execution receipts from the current turn (Layer 1 judge always has []). */
  readonly verifiedToolReceipts?: readonly { readonly toolName: string; readonly ok: boolean }[];
  /** Durable task, reminder, delegation, or promise IDs persisted in the current turn. */
  readonly persistedCommitmentIds?: readonly string[];
}

export type FastReplyBlockReason =
  | "empty_reply"
  | "unsafe_reply"
  | "unmentioned_group"
  | "group_requires_main"
  | "tool_required_inbound"
  | "cross_channel_write"
  | "unverified_fact_claim"
  | "unbacked_future_promise";

export interface FastReplyBoundaryResult {
  readonly allowed: boolean;
  readonly fallbackAction: "fast_reply" | "wake_main" | "ignore";
  readonly reasons: readonly FastReplyBlockReason[];
  readonly matchedClaim?: string;
  readonly matchedPromise?: string;
  readonly scrubbedReply: string;
  readonly summary: string;
}

const FAST_REPLY_TOOL_REQUIRED_INBOUND_RE =
  /(?:帮(?:我|忙)?(?:查|看|改|写|跑|部署|重启|发|同步|转发|安排|提醒|核对|核实|确认|跟进|建个?任务|设个?提醒|记一下日程|排个?期)|查(?:一下|查|看).{0,12}(?:日志|状态|代码|电脑|终端|进度|服务|任务|日历|日程|账单|订单)|明天(?:记得|务必|帮我)?跟进|建(?:个|一条)?(?:任务|待办|提醒)|执行|部署|重启|回滚|写代码|改代码|发版|定时提醒|安排日程)/i;

const FAST_REPLY_CROSS_CHANNEL_WRITE_RE =
  /(?:转发到|发到|同步到|通知.{0,8}群|群发|帮我发给|顺手发到|发往)\s*(?:微信|QQ|飞书|企微|企业微信|钉钉|群)/i;

const FAST_REPLY_CLAUSE_SPLIT_RE = /[。；;！!\n，,]+/;

const FAST_REPLY_NEGATED_CLAIM_PREFIX_RE =
  /(?:还没(?:来得及)?|还未|尚未|未(?:能)?|没有|没(?:能)?|暂未|暂时(?:没|无法|不能|还没)|不能|无法|没法|不会|并未|并非)\s*$/;

const FAST_REPLY_UNVERIFIED_CLAIM_PATTERNS: readonly RegExp[] = [
  /(?:(?:我|这边)?(?:已经|已)(?:帮你|替你|为您|帮您|给你|把)?(?:核对|核实|查看|查过|查完|查清|查明|查了|看过|看完|看了|读过|读完|确认|排查|检查|处理|安排|排期|登记|记录|记下|记入|建好|创建|设置|设好|提醒|提交|发送|发出|转达|转告|同步|更新|修改|修复|修好|解决|搞定|办好|办完|完成|落实|跟进|通知|汇报|联系|沟通|对齐|审批|批准|下单|付款|退款|回滚|部署|重启|发布|发版)(?:了|过|完|好|妥当|完毕|清楚)?)/i,
  /(?:(?:我|这边)?(?:刚才|刚刚)(?:已经)?(?:帮你|替你|为您|帮您|给你)?(?:核对|核实|查看|查过|查完|查了|看过|看完|看了|确认|排查|检查|处理|安排|登记|记录|提交|发送|发了|转达|转告|更新|修复|解决|搞定|联系)(?:了|过|完|好))/i,
  /(?:(?:核对|核实|查看|排查|检查|确认|处理|安排|登记|记录|转达|转告|沟通|联系)(?:过|完|好)了)/,
  /(?:(?:日历|日程|账单|订单|日志|代码|状态|数据|库存|排班|进度|文件|文档|邮件|消息|记录)[^。；;！!\n，,]{0,8}(?:看过了|查过了|核对过了|确认过了|没问题了|已安排|已更新|已处理|已记下|已登记))/,
  /(?:已(?:记入|加入|写入|录入|建好|设好|排好|排进|加进)[^。；;！!\n，,]{0,8}(?:日历|日程|待办|任务|提醒|清单|排期))/,
  /\b(?:(?:i(?:'ve|\s+have)?\s+)?(?:already\s+)?(?:checked|verified|confirmed|reviewed|inspected|audited|processed|handled|resolved|fixed|scheduled|booked|arranged|created|updated|submitted|sent|notified|delegated|logged))\b/i,
];

const FAST_REPLY_UNBACKED_PROMISE_PATTERNS: readonly RegExp[] = [
  /(?:(?:今[天晚日]|明[天早晚日]|后[天日]|下(?:周|星期|个月)|本(?:周|月)|周[一二三四五六日天]|星期[一二三四五六日天]|稍后|晚[些点]|待会|等会|一会儿?|过会|回头|随后|马上|立刻|尽快|之后|后续|等下)[^。；;！!\n，,]{0,12}(?:会|来|去|继续|再|帮你|给你|为您|帮您)?(?:跟进|处理|确认|核实|核对|查看|排查|检查|安排|回复|答复|反馈|同步|告诉|通知|提醒|发给|发你|联系|对接|推进|落实|解决|搞定|汇报|补发|提交|整理|盯|查一下|看一下|问一下|沟通))/i,
  /(?:(?:我|这边)(?:会|来|去|马上|立刻|稍后|晚点|回头|待会|尽快|这就|先)(?:帮你|给你|为您|帮您|去|来)?(?:跟进|处理|安排|核实|核对|查看|排查|确认|联系|转达|转告|提醒|同步|回复|答复|反馈|提交|整理|推进|落实|盯一下|盯着|查一下|看一下|建个?任务|设个?提醒|排期|记录到))/i,
  /(?:(?:会|一定|保证|承诺|答应)[^。；;！!\n，,]{0,6}(?:跟进|处理|安排|回复|同步|通知|提醒|确认|核实|落实|解决|发给你|告诉你))/,
  /(?:交给我|包在我身上|我来盯着|我来负责|我负责跟进|帮你记到日程|给你设个提醒|安排上)/,
  /\b(?:(?:i(?:'ll|\s+will|\s+am\s+going\s+to)|we(?:'ll|\s+will))\s+(?:follow\s+up|check|verify|confirm|handle|arrange|schedule|remind|update|reply|get\s+back|look\s+into|take\s+care\s+of)|will\s+(?:follow\s+up|check|verify|confirm|handle|arrange|schedule|remind|update|reply|get\s+back))\b/i,
];

/** Detects unverified factual/inspection/action completion claims inside candidate `fast_reply` text. */
export function detectFastReplyUnverifiedClaim(replyText: string): string {
  const clean = replyText.trim();
  if (!clean) return "";
  for (const rawClause of clean.split(FAST_REPLY_CLAUSE_SPLIT_RE)) {
    const clause = rawClause.trim();
    if (!clause) continue;
    const ledgerHit = detectUnverifiedCompletionClaim(clause);
    if (ledgerHit) {
      // Allow passive reference to a prior inbound FYI ("刚才同步的是...") without self-execution claim.
      const isPassiveFyiQuote =
        /^(?:刚才|刚刚)同步$/.test(ledgerHit) &&
        clause.slice(clause.indexOf(ledgerHit) + ledgerHit.length).startsWith("的");
      if (!isPassiveFyiQuote) return ledgerHit;
    }
    for (const re of FAST_REPLY_UNVERIFIED_CLAIM_PATTERNS) {
      const m = re.exec(clause);
      if (m && !FAST_REPLY_NEGATED_CLAIM_PREFIX_RE.test(clause.slice(0, m.index))) {
        return m[0].trim();
      }
    }
  }
  return "";
}

/** Detects future follow-up or action commitments lacking durable task/reminder/delegation backing. */
export function detectFastReplyUnbackedPromise(replyText: string): string {
  const clean = replyText.trim();
  if (!clean) return "";
  const ledgerHit = detectAssistantPromise(clean);
  if (ledgerHit) return ledgerHit;
  for (const rawClause of clean.split(FAST_REPLY_CLAUSE_SPLIT_RE)) {
    const clause = rawClause.trim();
    if (!clause) continue;
    for (const re of FAST_REPLY_UNBACKED_PROMISE_PATTERNS) {
      const m = re.exec(clause);
      if (m) return m[0].trim();
    }
  }
  return "";
}

/**
 * Code-level hard evidence & commitment gate for Layer 1 `fast_reply`.
 * Never permits `fast_reply` to ship unverified inspection/action claims with 0 real tool
 * receipts OR future follow-up commitments with 0 persisted task/reminder/delegation IDs.
 */
export function evaluateFastReplyBoundary(input: FastReplyBoundaryInput): FastReplyBoundaryResult {
  const inbound = input.inboundText.trim();
  const scrubbed =
    input.origin.channel === "tea"
      ? redactTeaConsultSecrets(redactOutboundSecrets(input.replyText.trim()))
      : redactOutboundSecrets(input.replyText.trim());
  const cleanReply = stripEmojiText(scrubbed).trim();

  if (input.origin.chatType === "group" && !input.isMentioned) {
    return {
      allowed: false,
      fallbackAction: "ignore",
      reasons: ["unmentioned_group"],
      scrubbedReply: "",
      summary: "未提及群消息禁止 fast_reply",
    };
  }

  const reasons: FastReplyBlockReason[] = [];
  if (!cleanReply) reasons.push("empty_reply");
  if (cleanReply && input.isTextSafe && !input.isTextSafe(scrubbed)) reasons.push("unsafe_reply");
  if (input.origin.chatType === "group" && input.origin.channel !== "tea") {
    reasons.push("group_requires_main");
  }
  if (FAST_REPLY_TOOL_REQUIRED_INBOUND_RE.test(inbound)) {
    reasons.push("tool_required_inbound");
  }
  if (FAST_REPLY_CROSS_CHANNEL_WRITE_RE.test(inbound) || FAST_REPLY_CROSS_CHANNEL_WRITE_RE.test(cleanReply)) {
    reasons.push("cross_channel_write");
  }

  const hasVerifiedToolReceipt = (input.verifiedToolReceipts ?? []).some(
    (r) => r.ok && !NON_EVIDENCE_TOOLS.has(r.toolName) && !NON_FULFILLMENT_TOOLS.has(r.toolName),
  );
  const hasPersistedCommitment = (input.persistedCommitmentIds ?? []).some((id) => id.trim().length > 0);

  const matchedClaim = !hasVerifiedToolReceipt ? detectFastReplyUnverifiedClaim(cleanReply) : "";
  if (matchedClaim) reasons.push("unverified_fact_claim");

  const matchedPromise = !hasPersistedCommitment ? detectFastReplyUnbackedPromise(cleanReply) : "";
  if (matchedPromise) reasons.push("unbacked_future_promise");

  if (reasons.length > 0) {
    const details = [
      matchedClaim ? `未证实宣称「${matchedClaim}」` : "",
      matchedPromise ? `未落盘承诺「${matchedPromise}」` : "",
    ]
      .filter(Boolean)
      .join("；");
    return {
      allowed: false,
      fallbackAction: "wake_main",
      reasons,
      ...(matchedClaim ? { matchedClaim } : {}),
      ...(matchedPromise ? { matchedPromise } : {}),
      scrubbedReply: cleanReply,
      summary: details || reasons.join(","),
    };
  }

  return {
    allowed: true,
    fallbackAction: "fast_reply",
    reasons: [],
    scrubbedReply: cleanReply,
    summary: "allowed",
  };
}
