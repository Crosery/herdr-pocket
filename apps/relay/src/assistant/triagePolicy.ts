/**
 * Autonomous-First 3-Tier Triage & Urgency Classification Policy.
 *
 * Classifies inbound channel messages, proactive agent wakes, and system alerts into:
 * - Tier 0 (Autonomous closed-loop): routine dev progress, recoverable retries, log lookups,
 *   unchanged poll repeats, casual/unrelated group chatter -> AI handles or logs quietly, 0 urgent push.
 * - Tier 1 (Routine progress): mild inline natural-prose timeline update -> no multi-channel blast.
 * - Tier 2 (Urgent human-needed): venue/store on-site fault, customer/colleague urgent ping looking
 *   for owner, production outage/500 crash, payment/2FA/security/owner-decision gate
 *   -> autonomous pre-investigation + immediate `notify_owner(urgent)` multi-channel reachout + Ack-Stop.
 */
import {
  channelDisplayLabel,
  formatOriginContextLine,
  type AssistantAnchorStatus,
  type AssistantOrigin,
  type AssistantOriginChannel,
  type AssistantReachoutChannel,
  type AssistantTriageTier,
  type NoticeVerdict,
} from "@herdr-pocket/protocol";

export interface TriageInput {
  text: string;
  origin?: AssistantOrigin;
  verdict?: NoticeVerdict;
  isMentioned?: boolean;
  isUnchangedPoll?: boolean;
  isRecoverableRetry?: boolean;
  requiresHumanApproval?: boolean;
  explicitUrgent?: boolean;
  boundChannels?: readonly AssistantReachoutChannel[];
}

export interface TriageAssessment {
  tier: AssistantTriageTier;
  reason: string;
  urgencySignals: string[];
  anchorStatus: AssistantAnchorStatus;
  shouldInterruptOwner: boolean;
  shouldPreInvestigate: boolean;
  suppressQuietly: boolean;
  recommendedChannels: AssistantReachoutChannel[];
}

const NON_URGENT_OVERRIDE_RE =
  /(?:不用通知|别通知|无需提醒|不用打扰|别打扰|非紧急|不急(?:着|的)?|明天再看|明天处理|演练(?:告警|测试)?|模拟(?:500|故障|崩溃|告警|演练)|压测演练|测试环境(?:模拟|演练|测试)|dry[- ]?run|chaos[- ]?test)/i;

const RECOVERABLE_OR_ROUTINE_RE =
  /(?:已自动重试(?:成功|通过)|自动恢复|偶发抖动已恢复|限流已退避|额度(?:耗尽|冷却)|等恢复|轮询无变化|状态未变|例行巡检(?:正常|无异常)|心跳正常|heartbeat[_ ]?ok|单测自动重跑通过|重试第\s*\d+\s*次成功|自动重启恢复|暂歇等待重置)/i;

const CASUAL_CHATTER_RE =
  /^(?:中午吃啥|晚上吃什么|哈哈哈+|收到[了啦]?|好的[呀啊]?|谢谢|辛苦了?|早安|晚安|点赞|打卡|摸鱼|在吗\??|ok(?:ay)?|hi|hello|\+1|666|牛|太强了|发个红包|团建|聚餐|天气不错|周末愉快)[\s!！。.,，?？~]*$/i;

const VENUE_DOMAIN_RE =
  /(?:酒馆|门店|吧台|现场|店长|酒柜|出酒机|打酒机|打酒|核销|收银|POS|卡单|门禁|冷库|客诉|顾客|营业中|前台)/i;
const VENUE_FAULT_RE =
  /(?:故障|断电|断网|离线|挂了|坏了|打不出|出不了酒|无法出酒|扫码失败|核销失败|收银失败|卡单|投诉|客诉|退单纠纷|停摆|报错|连不上|没反应|急|求助|报警|失灵|停电|跳闸|漏水|漏压)/i;

const OWNER_URGENT_PING_RE =
  /(?:急找|十万火急|紧急(?:联系|求助|找你|处理|确认|拍板)|加急|马上回|立刻回|赶紧(?:回|联系|看)|联系不上(?:老板|本人|你)|老板在吗|找老板|客户(?:在等|等着|催|发火)|现场等着|急需拍板|等你拍板|快看手机|救火|救急|速回|紧急情况|\bURGENT\b)|(?:(?:[\u4e00-\u9fa5]{1,2}(?:总|老板|董|经理|总监|主任)|客户|合作方|甲方|供应商|店长).{0,22}(?:打来电话|来电|电话催|急催|催(?:着|要|单|货|回|办|发货|付款)|必须.{0,8}(?:给答复|回复|确认|处理)))|(?:(?:半小时内|一小时内|(?:\d+|几|十|十五|二十分|三十)\s*(?:分钟|小时)内).{0,14}(?:必须|务必|急需|一定要).{0,10}(?:答复|回复|确认|处理|放行|签字))/i;

const PROD_OUTAGE_RE =
  /(?:(?:线上|生产|主站|主服务|网关|核心|业务|支付|下单|登录|数据库|接口|服务|集群|系统|网站|App|小程序|prod(?:uction)?).{0,22}(?:500|502|503|504|崩溃|宕机|挂了|不可用|全挂|OOM|死锁|超时风暴|连接池(?:满|耗尽)|报错飙升|白屏|失败率飙升|数据丢失|主从断开|大面积(?:异常|故障|报错|超时|失败)|全面(?:异常|不可用|中断)|disk\s*full))|(?:(?:500|502|503|504).{0,12}(?:线上|生产|崩溃|飙升|大面积|全站))|(?:(?:用户|客人|前端|页面).{0,12}(?:完全|全部|全都|一直)?(?:进不去|打不开|登不上|无法访问|无法下单|用不了|白屏))|(?:\b(?:P0|SEV0|SEV1)\b)|(?:线上服务崩|生产数据库挂|全站瘫痪|支付回调大面积失败)/i;

const HUMAN_GATE_URGENT_RE =
  /(?:2FA|双因素|二次验证|短信验证码|登录验证码|图形验证码|人脸验证|扫码(?:登录|授权|确认)|付款确认|支付密码|打款审批|转账确认|删库|DROP\s+TABLE|rm\s+-rf\s+\/|force\s+push\s+main|生产发版审批|必须本人|需本人(?:确认|操作|拍板|签字|验证))|(?:(?:银行|对公|财务|资金|账户|款项)?.{0,12}(?:转账|汇款|打款|放行|付款|提现|退款|扣款).{0,26}(?:点一下同意|手机.{0,8}(?:同意|确认|验证|授权|点一下)|确认才能|审批|放行|签字|授权))/i;

const ROUTINE_PROGRESS_RE =
  /(?:跑完了|完成了|已合并|已提交|写好了|测试全过|构建成功|巡检汇总|进度同步|日报|周报|整理好了)/i;

/** Extracts structured urgency signals from text and origin metadata. */
export function extractUrgencySignals(text: string, origin?: AssistantOrigin): string[] {
  const signals = new Set<string>(origin?.urgencySignals ?? []);
  const clean = text.trim();
  if (!clean) return [...signals];
  if (NON_URGENT_OVERRIDE_RE.test(clean)) return [];

  if (VENUE_DOMAIN_RE.test(clean) && VENUE_FAULT_RE.test(clean)) {
    signals.add("门店/酒馆现场故障");
  }
  if (OWNER_URGENT_PING_RE.test(clean)) {
    signals.add("紧急找主人");
  }
  if (PROD_OUTAGE_RE.test(clean)) {
    signals.add("线上严重故障/崩溃");
  }
  if (HUMAN_GATE_URGENT_RE.test(clean)) {
    signals.add("2FA/支付/必须本人拍板");
  }
  return [...signals];
}

/**
 * Selects reachout channels for a Tier 2 urgent incident:
 * Always includes `phone_push` + `desktop_notify`, plus bound backup social channels
 * (e.g., if the urgent ping arrived on WeChat and owner is unresponsive there, immediately
 * also reaches out via bound Feishu/QQ backup channels).
 */
export function selectUrgentReachoutChannels(opts: {
  sourceChannel?: AssistantOriginChannel;
  boundChannels?: readonly AssistantReachoutChannel[];
  explicitChannels?: readonly AssistantReachoutChannel[];
  escalateBackup?: boolean;
}): AssistantReachoutChannel[] {
  const chosen = new Set<AssistantReachoutChannel>(["phone_push", "desktop_notify"]);
  if (opts.explicitChannels?.length) {
    for (const ch of opts.explicitChannels) chosen.add(ch);
  }
  const escalateBackup = opts.escalateBackup !== false;
  const bound = opts.boundChannels ?? [];
  if (escalateBackup) {
    const socialBackups = bound.filter(
      (ch) =>
        ch !== "phone_push" &&
        ch !== "desktop_notify" &&
        ch !== "agents" &&
        ch !== opts.sourceChannel,
    );
    for (const backup of socialBackups) chosen.add(backup);
    // If the ONLY bound social channel happens to be the source channel (e.g., only Feishu is bound
    // and the alert came from an agent/terminal or system), include it as well.
    if (socialBackups.length === 0) {
      for (const ch of bound) {
        if (ch !== "phone_push" && ch !== "desktop_notify" && ch !== "agents") {
          chosen.add(ch);
        }
      }
    }
  }
  return [...chosen];
}

/** Deterministic autonomous-first 3-tier classification. */
export function classifyTriageEvent(input: TriageInput): TriageAssessment {
  const clean = input.text.trim();
  const origin = input.origin;
  const isNonUrgentOverride = NON_URGENT_OVERRIDE_RE.test(clean);

  // Explicit drill / non-urgent override or unchanged poll always stays quiet (Tier 0) -> 0% false alarms.
  if (input.isUnchangedPoll) {
    return {
      tier: 0,
      reason: "unchanged_poll",
      urgencySignals: [],
      anchorStatus: "info",
      shouldInterruptOwner: false,
      shouldPreInvestigate: false,
      suppressQuietly: true,
      recommendedChannels: [],
    };
  }

  if (isNonUrgentOverride && !input.explicitUrgent) {
    return {
      tier: 0,
      reason: "explicit_non_urgent_or_drill",
      urgencySignals: [],
      anchorStatus: "done",
      shouldInterruptOwner: false,
      shouldPreInvestigate: false,
      suppressQuietly: true,
      recommendedChannels: [],
    };
  }

  if (input.isRecoverableRetry || (RECOVERABLE_OR_ROUTINE_RE.test(clean) && !input.explicitUrgent && !input.requiresHumanApproval)) {
    return {
      tier: 0,
      reason: "recoverable_or_quota_wait",
      urgencySignals: [],
      anchorStatus: input.verdict === "paused" ? "info" : "done",
      shouldInterruptOwner: false,
      shouldPreInvestigate: false,
      suppressQuietly: true,
      recommendedChannels: [],
    };
  }

  const signals = extractUrgencySignals(clean, origin);
  const isUrgent =
    Boolean(input.explicitUrgent) ||
    Boolean(input.requiresHumanApproval && (signals.length > 0 || input.verdict === "failed" || input.verdict === "decide")) ||
    signals.length > 0 ||
    (input.verdict === "failed" && !isNonUrgentOverride);

  if (isUrgent) {
    if (signals.length === 0 && input.verdict === "failed") {
      signals.push("任务异常失败");
    } else if (signals.length === 0 && input.explicitUrgent) {
      signals.push("明确紧急事项");
    }
    const recommendedChannels = selectUrgentReachoutChannels({
      sourceChannel: origin?.channel,
      boundChannels: input.boundChannels,
      escalateBackup: true,
    });
    return {
      tier: 2,
      reason: signals[0] || "urgent_human_needed",
      urgencySignals: signals,
      anchorStatus: "urgent",
      shouldInterruptOwner: true,
      shouldPreInvestigate: true,
      suppressQuietly: false,
      recommendedChannels,
    };
  }

  // Unmentioned or casual group chatter stays silent (Tier 0).
  if (origin?.chatType === "group" && !input.isMentioned) {
    return {
      tier: 0,
      reason: "unmentioned_group_chatter",
      urgencySignals: [],
      anchorStatus: "info",
      shouldInterruptOwner: false,
      shouldPreInvestigate: false,
      suppressQuietly: true,
      recommendedChannels: [],
    };
  }

  if (CASUAL_CHATTER_RE.test(clean) || input.verdict === "paused" || input.verdict === "running") {
    return {
      tier: 0,
      reason: "casual_or_background_autonomous",
      urgencySignals: [],
      anchorStatus: input.verdict === "running" ? "running" : "done",
      shouldInterruptOwner: false,
      shouldPreInvestigate: false,
      suppressQuietly: true,
      recommendedChannels: [],
    };
  }

  if (input.verdict === "decide") {
    return {
      tier: 1,
      reason: "normal_decision_waiting",
      urgencySignals: [],
      anchorStatus: "waiting",
      shouldInterruptOwner: false,
      shouldPreInvestigate: false,
      suppressQuietly: false,
      recommendedChannels: ["desktop_notify"],
    };
  }

  if (input.verdict === "ok" || input.verdict === "progress" || ROUTINE_PROGRESS_RE.test(clean)) {
    return {
      tier: 1,
      reason: "routine_progress_sync",
      urgencySignals: [],
      anchorStatus: "done",
      shouldInterruptOwner: false,
      shouldPreInvestigate: false,
      suppressQuietly: false,
      recommendedChannels: [],
    };
  }

  // Default for routine owner DMs or regular tasks: Tier 1 normal inline sync (never urgent blast).
  return {
    tier: origin?.channel && origin.channel !== "app" ? 1 : 0,
    reason: "standard_autonomous_turn",
    urgencySignals: [],
    anchorStatus: "done",
    shouldInterruptOwner: false,
    shouldPreInvestigate: false,
    suppressQuietly: false,
    recommendedChannels: [],
  };
}

/**
 * Builds the dynamic prompt directive injected into Assistant turns with origin metadata
 * and autonomous-first 3-tier triage rules (natural human-assistant prose, zero robotic cards).
 */
export function buildTriagePromptDirective(opts: {
  origin?: AssistantOrigin;
  assessment?: TriageAssessment;
  boundSocialChannels?: readonly AssistantReachoutChannel[];
}): string {
  const lines: string[] = [];
  if (opts.origin) {
    const ctx = formatOriginContextLine(opts.origin);
    if (ctx) lines.push(ctx);
  }
  lines.push(
    "## 自主优先三级分流与真人助理沟通规范",
    "- **Tier 0（自主闭环，默认 80%+ 事务）**：常规研发推进、可自动重试的偶发抖动、查日志、状态无变化的轮询、无关闲聊群消息，你自己处理或静默记录，绝不调用 `notify_owner(urgency=\"urgent\")` 打扰我。",
    "- **Tier 1（常规进展）**：用自然温和的一两句中文同步结果，不轰炸多渠道。",
    "- **Tier 2（紧急需人工）**：遇到门店/酒馆现场设备或核销故障、微信/飞书客户或同事急找我、线上 500 崩溃或服务宕机、支付/2FA/必须本人拍板的事，先调用查状态/查日志等只读工具把能核实的背景查清或草拟好方案，然后**立刻调用 `notify_owner(urgency=\"urgent\", ...)`**，写清「谁在哪个渠道找我、出了什么急事、你先帮我查了什么、现在只需我拍板哪一步」。",
    "- **自然人话表达**：像坐在身边的真人私人助理直接交代重点，绝不要堆砌「尊敬的」「综上所述」「告警通知如下」等模板腔或机械卡片清单。",
  );
  if (opts.boundSocialChannels && opts.boundSocialChannels.length > 0) {
    const labels = opts.boundSocialChannels.map((c) => `${channelDisplayLabel(c)}(${c})`).join("、");
    lines.push(`- 当前已绑定可用于紧急跨端触达的渠道：${labels}。`);
  }
  if (opts.assessment?.tier === 2) {
    lines.push(
      `- **本轮已检测到 Tier 2 紧急信号（${opts.assessment.urgencySignals.join("、")}）**：请先核实能查的上下文，并立刻调用 \`notify_owner\`（\`urgency="urgent"\`）触达主人手机推送及备用社交渠道。`,
    );
  }
  return `\n\n${lines.join("\n")}`;
}
