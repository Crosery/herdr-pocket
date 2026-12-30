/**
 * Outbound Decision & Copy Hygiene Gate for external IM reachouts.
 *
 * Enforces deterministic code-level guards on every external IM message:
 *   1. Removes robotic "[紧急]" prefixes and nagging stop-reminder tails
 *      ("在任意端回复或确认后，后续提醒会自动停止。") so users are never forced to
 *      reply just to silence notifications.
 *   2. Blocks contradictory "already settled / decided / staggered, yet waiting for
 *      your approval" pushes when no real unresolved owner decision exists.
 *   3. Blocks routine/scheduled task timeouts and raw technical error tokens
 *      (`timeout`, `HTTP 404`, stack traces) from blasting external IM channels.
 *   4. Blocks raw English session handles (`foo-bar · 等你`) paired with truncated
 *      half-sentences (trailing `;`/`；`/`,`/`，`) or decisionless statements, and
 *      re-validates the final post-sanitized output text before adapter dispatch.
 */
import {
  channelDisplayLabel,
  formatExternalImSummary,
  type AssistantInlineAnchor,
  type AssistantOrigin,
  type AssistantTriageTier,
  type Notice,
} from "@herdr-pocket/protocol";
import { evaluateOrthogonalTriageAxes } from "./triagePolicy.ts";

/** Forbidden nagging tail that must NEVER appear in outbound external IM copy. */
export const FORBIDDEN_AUTO_STOP_TAIL_RE =
  /在任意端回复或确认后[，,]?\s*后续提醒会自动停止[。.]?/g;

/** Forbidden robotic urgency bracket prefix. */
const ROBOTIC_URGENT_PREFIX_RE = /^\s*(?:\[紧急\]|【紧急】)\s*/;

/** Raw runtime/stack/404/check-timeout errors that must never leak verbatim into external IM alerts. */
const RAW_TECHNICAL_ERROR_RE =
  /(?:\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|AbortError|TypeError|ReferenceError|SyntaxError|RangeError|rpc_error)\b|\bHTTP\s*404\b|\bat\s+[A-Za-z0-9_$.]+\s*\([^)]+:\d+:\d+\)|(?:检查|执行|投递|请求)时出错[：:]\s*(?:request\s+)?(?:timeout|timed?\s*out))/i;

/** Standalone bare timeout strings without a verified live business/venue/payment incident. */
const BARE_TIMEOUT_TOKEN_RE = /\b(?:timeout|timed?\s*out)\b/i;

/** Routine scheduled / calendar briefing failure headings that must never escalate externally. */
const ROUTINE_TASK_FAILURE_RE =
  /^(?:日历任务出错|日历任务未得出结果|定时投递失败|例行简报|每日简报|定时巡检|周期巡检)/;

/** Raw English session/worker handle paired with "· 等你" / "· 停了" / "· 出错了". */
const RAW_ENGLISH_HANDLE_TITLE_RE =
  /^[A-Za-z][A-Za-z0-9._:/-]{2,}(?:\s+[A-Za-z0-9._:/-]{1,})*\s*[·•]\s*(?:等你|停了|出错了|已暂停|待确认)$/;

/** Phrases asserting the matter was already decided, staggered, or settled internally. */
const ALREADY_SETTLED_FACT_RE =
  /(?:已(?:经)?(?:裁定|决定|拍板|错峰|自动错峰|自动处理|处理完|处理好|处理完毕|自行处理|自行收口|解决|完成|搞定|敲定|通过|恢复正常)|内部已(?:裁定|决定|错峰|处理|定下)|无需(?:人工|主人)?(?:介入|干预|拍板|处理)|不用(?:你|您|本人)?(?:拍板|介入|处理))/;

/** Phrases calling on the owner to make a decision / approve / unblock. */
const WAITING_FOR_OWNER_CALLOUT_RE =
  /(?:等你(?:拍板|决定|确认|回复|处理)?|待(?:你|您|主人)(?:拍板|决定|确认|审批)|请(?:你|您)?(?:拍板|决定|确认|审批|放行)|需要(?:你|您|主人)(?:拍板|决定|确认|审批|放行)|[·•]\s*等你\b)/;

/** Concrete unresolved decision / actionable ask cues that justify asking the owner. */
const CONCRETE_UNRESOLVED_DECISION_RE =
  /(?:[?？]|是否(?:同意|批准|放行|切主|切换|回滚|重启|删除|删掉|下线|打款|付款|安排|参加|接手)|要不要|能不能|选哪(?:个|种|套)|(?:批准|审批|放行|签字|授权|打款|付款|转账|回滚|切主|切备|远程开锁|开门|验证码|2FA|MFA)|(?:需|需要|请)(?:你|您|本人)?(?:尽快|先|立即|马上)?(?:确认|决定|拍板|审批|批准|放行|签字|授权|处理|回复|给答复)(?:是否|一下|要不要|哪|怎么|下一步|方案|选项|回滚|切主|切备|打款|重启|开锁|门禁|故障|异常|处理)?|急需处理|请尽快处理|必须给答复)/i;

/** Severe verified live business/safety incident cues (outage/hardware/payment alarm). */
const LIVE_INCIDENT_CUE_RE =
  /(?:断电|停电|断网|掉线|离线|宕机|崩溃|瘫痪|打不出酒|无法出酒|无法支付|无法收款|收银失败|重复扣款|卡单|丢单|高温|过热|冒烟|着火|漏水|门禁|被困|客诉|主库|主从断开|OOM|502|503|爆盘|写满|核心(?:故障|中断|数据库)|门店(?:紧急|故障|断电|断网)|冷库|温度(?:上升|升高|异常|报警|告警)|告警|报警)/i;

/** Incomplete trailing punctuation indicating a cut-off clause. */
const DANGLING_TRUNCATION_TAIL_RE = /[;；,，、:：—\-]\s*$/;

/** Phrases asserting an alert/outage/task is already completed, cleared, or requires no human action. */
const RESOLVED_OR_CLEARED_STATUS_RE =
  /(?:任务已(?:经)?完成|已(?:经)?恢复正常|(?:告警|报警|故障|异常|问题)(?:已经|已|现已)?(?:解除|排除|恢复|解决|修复)|现已解除|故障已排除|报警解除|告警解除)/;

const NO_HUMAN_ACTION_REQUIRED_RE =
  /(?:无需(?:人工|主人|你|您|本人)?(?:处理|介入|干预|拍板|操作|关注)|不(?:用|需要)(?:人工|主人|你|您|本人)?(?:处理|介入|干预|拍板|管了|管)|不用管了)/;

/** Active unresolved override so a mixed message ("昨晚已恢复，但目前仍中断需要回滚") is never suppressed. */
const ACTIVE_UNRESOLVED_OVERRIDE_RE =
  /(?:但仍(?:中断|失败|异常|报错|告警|未恢复)|目前仍(?:中断|失败|异常|未恢复)|现在仍(?:需要|待)(?:你|您|人工|确认|回滚|审批)|请(?:立刻|立即|尽快)(?:确认|批准|回滚|处理))/i;

/** Returns true when copy asserts completion, cleared/recovered alarm, or no human action needed. */
export function isResolvedOrNoHumanActionCopy(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (ACTIVE_UNRESOLVED_OVERRIDE_RE.test(clean)) return false;
  return RESOLVED_OR_CLEARED_STATUS_RE.test(clean) || NO_HUMAN_ACTION_REQUIRED_RE.test(clean);
}

/** Sentence-ending punctuation for safe clean boundary trimming. */
const COMPLETE_SENTENCE_END_RE = /[。！？!?]/g;

export type OutboundCopyGateReason =
  | "contradictory_settled_decision"
  | "resolved_or_no_action_needed"
  | "raw_technical_error_or_routine_timeout"
  | "truncated_half_sentence"
  | "ungrounded_waiting_callout"
  | "empty_or_no_actionable_content";

export interface OutboundCopyGateInput {
  title: string;
  body: string;
  actionHint?: string;
  urgency: "normal" | "urgent";
  anchors?: readonly AssistantInlineAnchor[];
  origin?: AssistantOrigin;
  systemVerifiedEmergency?: boolean;
}

export interface OutboundCopyGateResult {
  readonly allowed: boolean;
  readonly reason?: OutboundCopyGateReason;
  readonly detail?: string;
  readonly formattedText: string;
}

function normalizeForDupCheck(text: string): string {
  return text
    .normalize("NFKC")
    .replace(ROBOTIC_URGENT_PREFIX_RE, "")
    .replace(/[\s，,。！!？?；;：:·•「」『』""''()（）【】\[\]]+/g, "")
    .toLowerCase();
}

/**
 * Strips forbidden machine tails/prefixes and heals dangling mid-sentence truncations
 * back to the last complete sentence boundary without inventing content.
 */
export function sanitizeExternalSentenceText(raw: string): string {
  let text = raw
    .replace(/\r\n?/g, "\n")
    .replace(FORBIDDEN_AUTO_STOP_TAIL_RE, "")
    .replace(ROBOTIC_URGENT_PREFIX_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text) return "";

  // If truncated mid-sentence with a dangling semicolon/comma/colon, trim back to last complete sentence if one exists.
  if (DANGLING_TRUNCATION_TAIL_RE.test(text)) {
    let lastEnd = -1;
    for (const match of text.matchAll(COMPLETE_SENTENCE_END_RE)) {
      if (match.index !== undefined) lastEnd = match.index + match[0].length;
    }
    if (lastEnd > 0) {
      text = text.slice(0, lastEnd).trim();
    }
  }
  return text;
}

function titleAlreadyInBody(title: string, body: string): boolean {
  const normTitle = normalizeForDupCheck(title);
  const normBody = normalizeForDupCheck(body);
  if (!normTitle || !normBody) return false;
  return normBody.includes(normTitle);
}

/**
 * Formats natural, concise external IM outreach text:
 * - Zero "[紧急]" robotic prefix
 * - Zero "在任意端回复或确认后，后续提醒会自动停止。" nagging tail
 * - Zero title/body repetition
 * - Zero raw English session-handle "· 等你" headers
 * - Clean sentence boundaries (never ending in dangling `;`/`；`)
 */
export function formatCleanExternalOutreachText(opts: {
  title: string;
  body: string;
  actionHint?: string;
  anchors?: readonly AssistantInlineAnchor[];
  origin?: AssistantOrigin;
}): string {
  const cleanTitle = sanitizeExternalSentenceText(opts.title);
  const degradedBody = formatExternalImSummary(opts.body, opts.anchors);
  const cleanBody = sanitizeExternalSentenceText(degradedBody);
  const cleanHint = opts.actionHint ? sanitizeExternalSentenceText(opts.actionHint) : "";

  const srcLabel =
    opts.origin?.channel && opts.origin.channel !== "system" && opts.origin.channel !== "app"
      ? channelDisplayLabel(opts.origin.channel)
      : "";
  const senderPart = opts.origin?.sender ? ` · ${opts.origin.sender}` : "";
  const originLead = srcLabel ? `来源：${srcLabel}${senderPart}` : "";

  const lines: string[] = [];
  const skipRawHandleTitle = RAW_ENGLISH_HANDLE_TITLE_RE.test(cleanTitle);
  const includeTitle = Boolean(cleanTitle && !skipRawHandleTitle && !titleAlreadyInBody(cleanTitle, cleanBody));

  if (includeTitle) {
    lines.push(originLead ? `${originLead}｜${cleanTitle}` : cleanTitle);
  } else if (originLead && !cleanBody.includes(srcLabel)) {
    lines.push(originLead);
  }

  if (cleanBody) {
    lines.push(cleanBody);
  } else if (cleanTitle && !skipRawHandleTitle && !includeTitle) {
    lines.push(cleanTitle);
  }

  if (cleanHint && !titleAlreadyInBody(cleanHint, cleanBody)) {
    lines.push(cleanHint);
  }

  return lines
    .join("\n")
    .replace(FORBIDDEN_AUTO_STOP_TAIL_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Post-sanitization audit on the final external IM string right before adapter dispatch.
 */
export function auditFinalExternalText(text: string): { ok: boolean; reason?: OutboundCopyGateReason; detail?: string } {
  const clean = text.trim();
  if (!clean) {
    return { ok: false, reason: "empty_or_no_actionable_content", detail: "精简后外发正文为空" };
  }
  if (FORBIDDEN_AUTO_STOP_TAIL_RE.test(clean)) {
    return { ok: false, reason: "ungrounded_waiting_callout", detail: "包含禁止的停催机器尾巴" };
  }
  if (DANGLING_TRUNCATION_TAIL_RE.test(clean)) {
    return { ok: false, reason: "truncated_half_sentence", detail: "外发文本在句中分号或逗号处截断，未成完整句" };
  }
  if (RAW_TECHNICAL_ERROR_RE.test(clean)) {
    return { ok: false, reason: "raw_technical_error_or_routine_timeout", detail: "外发文本包含裸露原始技术报错串" };
  }
  if (RAW_ENGLISH_HANDLE_TITLE_RE.test(clean.split("\n")[0]?.trim() ?? "")) {
    return { ok: false, reason: "ungrounded_waiting_callout", detail: "标题暴露原始英文会话标识与空洞等你提示" };
  }
  return { ok: true };
}

/**
 * Two-stage Decision & Copy Hygiene Gate executed before any external IM dispatch:
 *   Stage A: Inspect raw title/body for contradictory settled-decision nudges,
 *            routine task timeout / raw technical errors, raw session-handle waiting
 *            callouts without a concrete ask, and truncated half-sentences.
 *   Stage B: Build the clean external text and re-validate the post-sanitized output
 *            so trimming/formatting can NEVER leave behind an empty or decisionless stub.
 */
export function evaluateOutboundDecisionAndCopyGate(input: OutboundCopyGateInput): OutboundCopyGateResult {
  const rawTitle = input.title.trim();
  const rawBody = input.body.trim();
  const rawHint = (input.actionHint ?? "").trim();
  const combined = [rawTitle, rawBody, rawHint].filter(Boolean).join("\n");

  // 1. Block routine scheduled/briefing failures or raw technical transport errors (timeout / HTTP 404 / stack traces).
  if (!input.systemVerifiedEmergency) {
    if (ROUTINE_TASK_FAILURE_RE.test(rawTitle) || ROUTINE_TASK_FAILURE_RE.test(rawBody)) {
      const isDeliveryFailureWithoutRawTech =
        /^定时投递失败/.test(rawTitle) && !RAW_TECHNICAL_ERROR_RE.test(combined) && !BARE_TIMEOUT_TOKEN_RE.test(combined) && !/超时/.test(combined);
      if (!isDeliveryFailureWithoutRawTech && (RAW_TECHNICAL_ERROR_RE.test(combined) || /出错|失败|未得出结果|超时/.test(combined))) {
        return {
          allowed: false,
          reason: "raw_technical_error_or_routine_timeout",
          detail: "例行/定时任务超时或技术错误禁止外推到外部社交渠道",
          formattedText: "",
        };
      }
    }
    if (RAW_TECHNICAL_ERROR_RE.test(combined)) {
      return {
        allowed: false,
        reason: "raw_technical_error_or_routine_timeout",
        detail: "检测到裸露原始技术异常字符串（如 timeout/HTTP 404/堆栈），拦截外部推送",
        formattedText: "",
      };
    }
    if (BARE_TIMEOUT_TOKEN_RE.test(combined)) {
      const hasBusinessUrgency =
        LIVE_INCIDENT_CUE_RE.test(combined) ||
        evaluateOrthogonalTriageAxes(combined).matchedSignals.length > 0;
      if (!hasBusinessUrgency) {
        return {
          allowed: false,
          reason: "raw_technical_error_or_routine_timeout",
          detail: "检测到无真实业务故障依据的裸露 timeout 错误，拦截外部推送",
          formattedText: "",
        };
      }
    }
  }

  // 2. Block contradictory "already settled/decided/staggered" items that still nudge "等你拍板/等你确认".
  const hasSettledFact = ALREADY_SETTLED_FACT_RE.test(combined);
  const hasWaitingCallout = WAITING_FOR_OWNER_CALLOUT_RE.test(combined);
  const hasLiveIncident = LIVE_INCIDENT_CUE_RE.test(combined);
  const hasExplicitAlternativeConflict = /(?:但仍需|但还需|不过需要|仍待你|尚未决定|未决|二选一|是否回滚|是否切主|是否放行)/.test(combined);
  if (!input.systemVerifiedEmergency && hasSettledFact && hasWaitingCallout && !hasExplicitAlternativeConflict && !hasLiveIncident) {
    return {
      allowed: false,
      reason: "contradictory_settled_decision",
      detail: "内容已表明内部裁定/错峰/处理完毕，无真实待决事项却催促拍板，硬拦截外发",
      formattedText: "",
    };
  }

  // 2b. Block completed / recovered / cleared-outage / no-human-action notices from escalating externally or staying urgent.
  if (!input.systemVerifiedEmergency && isResolvedOrNoHumanActionCopy(combined)) {
    return {
      allowed: false,
      reason: "resolved_or_no_action_needed",
      detail: "事项已完成、告警已解除或明确无需人工介入，禁止作为紧急提醒外推",
      formattedText: "",
    };
  }

  // 3. Block truncated half-sentence with dangling semicolon/comma when no complete sentence remains.
  const bodyWithoutTail = rawBody.replace(FORBIDDEN_AUTO_STOP_TAIL_RE, "").trim();
  const bodyWasDangling = DANGLING_TRUNCATION_TAIL_RE.test(bodyWithoutTail);
  const formattedText = formatCleanExternalOutreachText({
    title: rawTitle,
    body: rawBody,
    actionHint: rawHint || undefined,
    anchors: input.anchors,
    origin: input.origin,
  });

  const postAudit = auditFinalExternalText(formattedText);
  if (!postAudit.ok) {
    return {
      allowed: false,
      reason: postAudit.reason,
      detail: postAudit.detail,
      formattedText: "",
    };
  }

  // 4. Re-validate after sanitization: if title/body claimed "等你/拍板" (especially raw English session handle
  //    or after stripping a dangling truncated clause), verify a concrete unresolved decision or live incident survives!
  const isRawHandleWait = RAW_ENGLISH_HANDLE_TITLE_RE.test(rawTitle);
  const hasConcreteAsk = CONCRETE_UNRESOLVED_DECISION_RE.test(formattedText);
  const hasSurvivingLiveIncident = LIVE_INCIDENT_CUE_RE.test(formattedText);

  if (
    !input.systemVerifiedEmergency &&
    (isRawHandleWait || (bodyWasDangling && hasWaitingCallout)) &&
    !hasConcreteAsk &&
    !hasSurvivingLiveIncident
  ) {
    return {
      allowed: false,
      reason: bodyWasDangling ? "truncated_half_sentence" : "ungrounded_waiting_callout",
      detail: "外发内容未包含具体待主人拍板事项或截断后仅剩陈述半句，硬拦截外发",
      formattedText: "",
    };
  }

  // 5. Generic waiting/decision callout without concrete ask OR live incident when non-emergency.
  if (
    !input.systemVerifiedEmergency &&
    hasWaitingCallout &&
    !hasConcreteAsk &&
    !hasSurvivingLiveIncident &&
    input.urgency === "urgent"
  ) {
    return {
      allowed: false,
      reason: "ungrounded_waiting_callout",
      detail: "紧急呼唤主人拍板但正文缺少具体待决诉求与真实故障依据，硬拦截外发",
      formattedText: "",
    };
  }

  return {
    allowed: true,
    formattedText,
  };
}

const CONTRADICTORY_WAITING_CLAUSE_RE =
  /[，,；;。]?\s*(?:等你拍板|请你拍板|待你拍板|等你决定|等你确认|请你确认|等你处理|在等你)[。！!]?/g;

const RAW_TECH_COLON_ERR_RE =
  /([：:])\s*(?:request\s+)?(?:timeout|timed?\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|AbortError|rpc_error)\b/gi;

const RAW_TECH_BARE_ERR_RE =
  /\b(?:timeout|timed?\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|AbortError|rpc_error)\b/gi;

/**
 * Applies the same de-noising, de-escalation, and copy hygiene rules to the local
 * `onNotice` sink when `evaluateOutboundDecisionAndCopyGate` rejects a proactive notice:
 * - Never leaves `urgent: true` or `triageTier: 2` on a rejected notice.
 * - Suppresses empty/ungrounded raw-handle stubs (`Sync Mail · 等你 / Sync Mail 在等你。`) locally too.
 * - Cleans contradictory `等你拍板`, raw `timeout` tokens, dangling `；`, and raw English `· 等你` handles.
 */
export function sanitizeLocalNoticeForCopyGate(
  notice: Notice,
  copyGate: OutboundCopyGateResult,
): { suppressLocal: boolean; notice: Notice } {
  if (copyGate.allowed) return { suppressLocal: false, notice };
  const { urgent: _droppedUrgent, ...rest } = notice;
  const downgradedTier = Math.min(notice.triageTier ?? 1, 1) as AssistantTriageTier;
  const rawTitle = notice.title.trim();
  const rawBody = notice.body.trim();

  if (
    copyGate.reason === "ungrounded_waiting_callout" ||
    copyGate.reason === "empty_or_no_actionable_content"
  ) {
    const strippedBody = rawBody
      .replace(CONTRADICTORY_WAITING_CLAUSE_RE, "")
      .replace(/^[A-Za-z][A-Za-z0-9._:/ -]{1,40}/, "")
      .replace(/[\s。！!，,；;·•]+/g, "");
    if (strippedBody.length < 4) {
      return {
        suppressLocal: true,
        notice: { ...rest, triageTier: downgradedTier },
      };
    }
  }

  let cleanTitle = rawTitle
    .replace(ROBOTIC_URGENT_PREFIX_RE, "")
    .replace(RAW_TECH_COLON_ERR_RE, "$1检查超时")
    .replace(RAW_TECH_BARE_ERR_RE, "超时")
    .replace(/\bHTTP\s*404\b/gi, "页面暂不可访问")
    .trim();
  if (RAW_ENGLISH_HANDLE_TITLE_RE.test(cleanTitle)) {
    cleanTitle = "待查看更新";
  } else {
    cleanTitle = cleanTitle.replace(/\s*[·•]\s*等你\s*$/, "").replace(CONTRADICTORY_WAITING_CLAUSE_RE, "").trim();
  }

  let cleanBody = rawBody
    .replace(FORBIDDEN_AUTO_STOP_TAIL_RE, "")
    .replace(ROBOTIC_URGENT_PREFIX_RE, "")
    .trim();

  if (
    copyGate.reason === "contradictory_settled_decision" ||
    copyGate.reason === "resolved_or_no_action_needed"
  ) {
    cleanBody = cleanBody.replace(CONTRADICTORY_WAITING_CLAUSE_RE, "").trim();
  }
  if (copyGate.reason === "raw_technical_error_or_routine_timeout") {
    cleanBody = cleanBody
      .replace(RAW_TECH_COLON_ERR_RE, "$1自动检查超时，稍后将自动重试")
      .replace(RAW_TECH_BARE_ERR_RE, "超时")
      .replace(/\bHTTP\s*404\b/gi, "目标地址暂不可访问")
      .replace(/\s+at\s+[A-Za-z0-9_$.]+\s*\([^)]+:\d+:\d+\)/g, "")
      .trim();
  }
  if (DANGLING_TRUNCATION_TAIL_RE.test(cleanBody)) {
    cleanBody = cleanBody.replace(DANGLING_TRUNCATION_TAIL_RE, "。").trim();
  } else if (
    cleanBody &&
    (copyGate.reason === "contradictory_settled_decision" || copyGate.reason === "resolved_or_no_action_needed") &&
    !/[。！？!?]$/.test(cleanBody)
  ) {
    cleanBody = `${cleanBody}。`;
  }

  if (!cleanBody) {
    return {
      suppressLocal: true,
      notice: { ...rest, title: cleanTitle || "状态更新", body: "", triageTier: downgradedTier },
    };
  }

  return {
    suppressLocal: false,
    notice: {
      ...rest,
      title: cleanTitle || "状态更新",
      body: cleanBody,
      triageTier: downgradedTier,
    },
  };
}
