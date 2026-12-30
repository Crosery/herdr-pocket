/**
 * Code-level Inbound-Turn Outreach Hard Gate (`inboundTurnOutreachGuard.ts`).
 *
 * Enforces deterministic cross-channel outreach boundaries for ALL interactive
 * inbound turns (not only background `woken` turns), so a misjudging model calling
 * `notify_owner` on an inbound WeChat/QQ/Feishu/App turn can NEVER blast QQ or
 * emit a bogus urgent local notice when:
 *   1. The owner issued a silence or conditional do-not-disturb directive
 *      ("先别给我发消息，除非明天确认变了。").
 *   2. The inbound text or drafted copy asserts the matter is already handled,
 *      recovered, cleared, or needs no human action.
 *   3. The owner is speaking directly in a replyable channel without an
 *      unconditional explicit cross-channel directive naming the target channel.
 *   4. An external speaker sent routine/non-urgent chatter or a query resolvable
 *      in the originating channel (even if the model falsely bumps `urgency: "urgent"`).
 *
 * Preserves 100% of genuine external emergencies (e.g. live checkout/payment outage
 * needing rollback approval) and unconditional owner cross-channel directives
 * (e.g. "请用QQ把原话告诉我：今天下午三点开会。").
 */
import type {
  AssistantOrigin,
  AssistantOriginChannel,
  AssistantReachoutChannel,
} from "@herdr-pocket/protocol";
import {
  detectExplicitOwnerCrossChannelChannels,
  isBoilerplate,
  isSocialChannel,
} from "./smartOutreachPolicy.ts";
import { isResolvedOrNoHumanActionCopy } from "./proactiveOutboundCopyGuard.ts";
import { classifyTriageEvent, evaluateOrthogonalTriageAxes } from "./triagePolicy.ts";

export interface InboundTurnOutreachContext {
  /** Verbatim inbound user/contact text of the current turn (not model-rewritten copy). */
  inboundText: string;
  /** Originating channel & thread metadata for the current turn. */
  origin?: AssistantOrigin;
  /** Role of the inbound speaker. */
  senderRole?: "owner" | "external" | "system";
  /** Turn occasion (e.g. `"text"`, `"woken"`, `"voice"`). */
  occasion?: string;
  /** Whether the originating channel can receive a direct reply from this turn. */
  originCanDirectReply?: boolean;
}

export type InboundOutreachGuardReason =
  | "owner_conditional_or_dnd_silence"
  | "owner_no_action_needed"
  | "resolved_or_no_action_needed"
  | "owner_origin_reply_only"
  | "external_origin_or_non_urgent";

export interface InboundTurnOutreachGuardResult {
  readonly allowed: boolean;
  readonly reason?: InboundOutreachGuardReason;
  readonly detail?: string;
  readonly explicitOwnerCrossChannelAuthorized?: boolean;
  readonly authorizedChannels?: readonly AssistantReachoutChannel[];
}

const DIRECT_ORIGIN_REPLYABLE_CHANNELS: ReadonlySet<AssistantOriginChannel> = new Set([
  "app",
  "wechat",
  "qq",
  "feishu",
  "wecom",
  "dingtalk",
  "tea",
]);

const CASUAL_NOISE_RE =
  /^(?:中午吃啥|晚上吃什么|哈哈哈+|收到[了啦]?|好的[呀啊呢]?|谢谢|辛苦了?|早安|晚安|点赞|打卡|摸鱼|在吗\??|ok(?:ay)?|hi|hello|\+1|666|嗯+|哦+|行|可以|明白[了啦]?|知道了|heartbeat(?:_ok)?)[\s!！。.,，?？~]*$/i;

const OWNER_SILENCE_OR_CONDITIONAL_DND_RE =
  /(?:(?:先|暂时?|暂)?(?:别|不要|不用|不必|别再|不要再)(?:给我|向我|再)?(?:发消息|发通知|发提醒|通知我|提醒我|联系我|打扰我|推送|发(?:到)?(?:QQ|微信|飞书|钉钉|企业微信|企微))|除非.{1,36}(?:才|再|就)?(?:发|通知|提醒|联系|告诉我|变)|没(?:有)?(?:变化|确认变了|异常)就(?:别|不要|不用)(?:发|通知|提醒))/i;

const INBOUND_NO_ACTION_RE =
  /(?:不用管了|别管了|不用你管|不用处理了|不用再管|不用跟进了|我自己处理好了|我这边处理好了|我已(?:经)?(?:处理好|整理好|搞定|解决|回复了)|(?:已经|已)把.{0,16}(?:整理好|处理好|搞定|发好了).{0,8}(?:不用|无需|别))/;

const HIGH_STAKES_EXTERNAL_APPROVAL_RE =
  /(?:批准|审批|签字|盖章|放行|放款|打款|转账|回滚|切主|切备|删库|下线|生产变更|远程开锁|开门|2FA|MFA|验证码|U盾|联系负责人|找负责人|必须本人|需本人(?:确认|签字|审批|放行|授权|操作))/i;

function normalizeInboundText(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/^\[(?:来自|通道上下文)[^\]]*\]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Evaluates whether a `notify_owner` call during an interactive inbound turn is
 * legitimately authorized or must be hard-blocked at the code boundary.
 */
export function evaluateInboundTurnOutreachGuard(input: {
  inboundTurn: InboundTurnOutreachContext;
  requestedUrgency: "normal" | "urgent";
  requestedChannels?: readonly AssistantReachoutChannel[];
  title: string;
  summary: string;
  actionHint?: string;
  systemVerifiedEmergency?: boolean;
}): InboundTurnOutreachGuardResult {
  if (input.systemVerifiedEmergency) return { allowed: true };

  const inboundText = normalizeInboundText(input.inboundTurn.inboundText ?? "");
  const copyCombined = normalizeInboundText([input.title, input.summary, input.actionHint].filter(Boolean).join("\n"));
  const origin = input.inboundTurn.origin;
  const originChannel = origin?.channel;
  const occasion = input.inboundTurn.occasion ?? "text";
  const senderRole = input.inboundTurn.senderRole ?? (originChannel === "app" ? "owner" : "external");
  const canReplyInOrigin =
    input.inboundTurn.originCanDirectReply ??
    (Boolean(originChannel) && DIRECT_ORIGIN_REPLYABLE_CHANNELS.has(originChannel!));
  const requestedSocial = (input.requestedChannels ?? []).filter(isSocialChannel);

  if (inboundText && OWNER_SILENCE_OR_CONDITIONAL_DND_RE.test(inboundText)) {
    return {
      allowed: false,
      reason: "owner_conditional_or_dnd_silence",
      detail: "主人已下达静默或条件免打扰指令，硬阻断跨端通知与本地急报",
    };
  }

  if (inboundText && (INBOUND_NO_ACTION_RE.test(inboundText) || isResolvedOrNoHumanActionCopy(inboundText))) {
    return {
      allowed: false,
      reason: "owner_no_action_needed",
      detail: "入站消息明确表明已处理完毕或无需人工介入，硬阻断跨端通知",
    };
  }

  const isCalmLocalAppSummary =
    senderRole === "owner" &&
    originChannel === "app" &&
    input.requestedUrgency === "normal" &&
    requestedSocial.length === 0;
  if (!isCalmLocalAppSummary && copyCombined && isResolvedOrNoHumanActionCopy(copyCombined)) {
    return {
      allowed: false,
      reason: "resolved_or_no_action_needed",
      detail: "通知正文表明故障已排除、已恢复正常或无需人工介入，硬阻断跨端通知",
    };
  }

  if (senderRole === "owner") {
    const explicitChannels = inboundText ? detectExplicitOwnerCrossChannelChannels(inboundText) : [];
    if (
      explicitChannels.length > 0 &&
      (requestedSocial.length === 0 || requestedSocial.every((ch) => explicitChannels.includes(ch)))
    ) {
      return {
        allowed: true,
        explicitOwnerCrossChannelAuthorized: true,
        authorizedChannels: explicitChannels,
      };
    }
    if (originChannel === "app" && input.requestedUrgency === "normal" && requestedSocial.length === 0) {
      return { allowed: true };
    }
    if (canReplyInOrigin && occasion !== "woken") {
      return {
        allowed: false,
        reason: "owner_origin_reply_only",
        detail: "主人当前在可直接回复的来源渠道对话且未下达无条件跨端发送指令，仅在原渠道回复",
      };
    }
    return { allowed: true };
  }

  if (senderRole === "external" && canReplyInOrigin && occasion !== "woken") {
    if (!inboundText || isBoilerplate(inboundText) || CASUAL_NOISE_RE.test(inboundText)) {
      return {
        allowed: false,
        reason: "external_origin_or_non_urgent",
        detail: "外部消息为普通寒暄或空内容，禁止跨端通知主人",
      };
    }
    const inboundAxes = evaluateOrthogonalTriageAxes(inboundText);
    const inboundTriage = classifyTriageEvent({ text: inboundText, origin });
    const genuineExternalEscalation =
      inboundTriage.tier === 2 ||
      inboundAxes.matchedSignals.length > 0 ||
      inboundAxes.axisB.humanGate ||
      HIGH_STAKES_EXTERNAL_APPROVAL_RE.test(inboundText);
    if (!genuineExternalEscalation) {
      return {
        allowed: false,
        reason: "external_origin_or_non_urgent",
        detail: "外部来信无真实故障、停摆或高危人工审批诉求，仅在原来源渠道处理，禁止跨端提醒主人",
      };
    }
  }

  return { allowed: true };
}

/** Maps an inbound outreach block reason to the canonical `SingleOutboundGateway` suppression status. */
export function mapInboundGuardBlockStatus(
  reason: InboundOutreachGuardReason | undefined,
): "suppressed_copy_gate" | "suppressed_acked" | "suppressed_origin_first" {
  if (reason === "resolved_or_no_action_needed") return "suppressed_copy_gate";
  if (reason === "owner_no_action_needed" || reason === "owner_conditional_or_dnd_silence") {
    return "suppressed_acked";
  }
  return "suppressed_origin_first";
}
