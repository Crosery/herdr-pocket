/**
 * Autonomous-First 3-Tier Triage & Urgency Classification Policy.
 *
 * Uses a composable orthogonal semantic-axis engine (ZERO brittle sentence memorization):
 *   - Axis A (Critical Domain / Subject): infra/facility, finance/payment/approval,
 *     venue/store/access-control hardware, key external stakeholders.
 *   - Axis B (Incident / Impact / Gate): service/hardware outage or transaction fault,
 *     physical/safety/SLA/customer-impact alarm, mandatory human/2FA/destructive gate.
 *   - Axis C (Urgency / Intervention / Deadline): explicit urgency or hard near-term deadline,
 *     owner-specific action/approval/remote-release request, explicit emergency ping.
 *   - Negative Suppression Guards: explicit non-urgent opt-out, drill/staging/test/simulation env,
 *     auto-recovered/resolved status, meta-discussion/documentation/retrospective/hypothetical framing,
 *     promo/ad noise, and negated/interrogative health-check queries ("有没有异常", "无报错").
 *
 * Output tiers:
 *   - Tier 0 (Autonomous closed-loop): routine dev progress, recoverable retries, unchanged polls,
 *     drills, meta-discussions, casual/unmentioned group chatter -> 0 urgent push.
 *   - Tier 1 (Routine progress): mild inline natural-prose timeline update -> no multi-channel blast.
 *   - Tier 2 (Urgent human-needed): autonomous pre-investigation + immediate `notify_owner(urgent)`
 *     multi-channel reachout + cross-channel Ack-Stop.
 */
import {
  URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS,
  URGENT_ESCALATION_AWAY_WAVE_DELAY_MS,
  channelDisplayLabel,
  formatOriginContextLine,
  type AssistantAnchorStatus,
  type AssistantOrigin,
  type AssistantOriginChannel,
  type AssistantReachoutChannel,
  type AssistantTriageTier,
  type NoticeVerdict,
  type OwnerActivitySnapshot,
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

export interface OrthogonalTriageAxes {
  axisA: {
    infra: boolean;
    finance: boolean;
    venue: boolean;
    stakeholder: boolean;
  };
  axisB: {
    outageOrFault: boolean;
    alarmOrLoss: boolean;
    humanGate: boolean;
  };
  axisC: {
    urgentOrDeadline: boolean;
    humanAction: boolean;
    explicitEmergencyPing: boolean;
  };
  guards: {
    explicitNonUrgent: boolean;
    drillOrNonProd: boolean;
    recoveredOrResolved: boolean;
    metaDiscussionOrRetrospective: boolean;
    promoOrAd: boolean;
  };
  matchedSignals: string[];
}

export interface TriageAssessment {
  tier: AssistantTriageTier;
  reason: string;
  urgencySignals: string[];
  matchedAxes?: OrthogonalTriageAxes;
  anchorStatus: AssistantAnchorStatus;
  shouldInterruptOwner: boolean;
  shouldPreInvestigate: boolean;
  suppressQuietly: boolean;
  recommendedChannels: AssistantReachoutChannel[];
}

// ---------------------------------------------------------------------------
// Negative Suppression & Polarity Guards (0% False Alarm Defense)
// ---------------------------------------------------------------------------

const EXPLICIT_NON_URGENT_RE =
  /(?:不用通知|别通知|无需通知|无需提醒|不用提醒|不用打扰|别打扰|不要打扰|非紧急|不急(?:着|的)?|不着急|明天再看|明天处理|改天再看|下周再看|有空再看|低优先|\bP[34]\b|\bno\s*rush\b|\bnot\s*urgent\b|\bnon[- ]?urgent\b)/i;

const DRILL_OR_NON_PROD_ENV_RE =
  /(?:演练|演习|彩排|模拟(?:故障|崩溃|断电|断网|500|502|503|超时|告警|报警|异常|宕机|扣款|支付|攻击|演练|测试)?|压测|测试环境|测服|预发(?:环境)?|沙箱(?:环境)?|本地调试|单元测试|集成测试|冒烟测试|回归测试|\bstaging\b|\bsandbox\b|\btest[- ]?env\b|\bdry[- ]?run\b|\bchaos[- ]?test\b|\bgame\s*day\b)/i;

const NEGATED_RECOVERY_RE =
  /(?:还没|尚未|未能|无法|不能|并未|没有|仍未|依然未|一直没).{0,6}(?:恢复|解决|修复|搞定|正常)/i;

const RECOVERED_OR_ROUTINE_RE =
  /(?:已自动重试(?:成功|通过)|已(?:经)?(?:自动)?恢复(?:正常)?|自动恢复(?:正常)?|刚(?:刚)?恢复(?:正常)?|恢复正常(?:了)?|已(?:经)?(?:修复|解决|处理完|处理好|处理完毕|搞定|解除(?:告警|报警)?)|修好了|修完了|解决了|修复了|搞定了|虚惊一场|无业务影响|误报已消除|告警已恢复|报警已解除|偶发抖动已恢复|限流已退避|单测自动重跑通过|重试(?:第\s*\d+\s*次)?(?:成功|通过)|自动重启恢复|额度(?:耗尽|冷却|用完)|等恢复|暂歇等待重置|轮询无变化|状态未变|例行巡检(?:正常|无异常)|巡检正常|心跳正常|heartbeat[_ ]?ok|构建全绿|全绿|测试全过|自动补偿.{0,8}(?:成功|完成)|\b(?:recovered|resolved|self[- ]?healed|back\s+to\s+normal)\b)/i;

const META_DISCUSSION_OR_RETROSPECTIVE_RE =
  /(?:写(?:个|一份|篇)?文档|文档(?:讨论|说明|规范|更新|里|中|在哪)|知识库|\bwiki\b|\breadme\b|\bSOP\b|\bPRD\b|\bRFC\b|设计方案|技术方案|应急预案|补偿方案|故障预案|架构评审|代码(?:讨论|评审|注释|review)|code\s*review|需求评审|方案讨论|例会讨论|流程优化|方案优化|设计讨论|规范讨论|复盘(?:总结|会|报告|一下)?|事后(?:总结|复盘|分析|报告)|postmortem|周报|月报|日报汇总|(?:之前|以前|上次|上周|上个月|去年)(?:遇到过|发生过|踩过|的复盘|的总结|的故障记录)|历史(?:故障|案例|记录)|(?:讨论|聊一下|请教|探讨).{0,20}(?:怎么(?:补偿|处理|设计|优化)|如何(?:补偿|处理|设计|优化)))/i;

/** Authoring / implementation / rule-configuration requests (code, scripts, monitors, alert rules, templates, tests, playbooks). */
const AUTHORING_CODE_OR_RULE_RE =
  /(?:(?:帮我|请|麻烦|帮忙|需要|准备|打算|想|去|先)?(?:写|编写|实现|开发|生成|设计|重构|补|补充|加|新增|优化|配置|整理|起草)(?:一个|一段|一份|一套|几条|一条|个|套|条)?(?:[\u4e00-\u9fa5A-Za-z0-9_-]{0,20})?(?:代码|脚本|函数|方法|单测|测试|用例|监控(?:规则|脚本|任务|策略)?|告警规则|告警模板|报警规则|报警模板|规则|策略|插件|工具|组件|文档|预案|\bSOP\b|模板))|(?:(?:帮我|请|麻烦|帮忙|准备|打算|想)?(?:写|编写|实现|开发|生成|设计|重构|起草|整理)(?:一个|一段|一份|一套|个|套)?(?:[\u4e00-\u9fa5A-Za-z0-9_-]{0,20})?(?:接口|方案))|(?:\b(?:write|implement|create|draft|add|build|configure|design)\b[\w\s-]{0,40}\b(?:script|code|function|handler|monitor(?:ing)?|alert\s*(?:rule|template)|playbook|runbook|unit\s*test|test\s*case|policy|rule|doc(?:ument)?)\b)/i;

const HYPOTHETICAL_INTRO_RE =
  /(?:如果|假如|要是|万一|假设|倘若|\bif\b|\bin\s+case\b|\bwhat\s+if\b)/i;

const HYPOTHETICAL_QUESTION_OR_PLAN_RE =
  /(?:怎么(?:办|处理|应对|补偿|恢复|切)|如何(?:处理|应对|补偿|恢复)|会(?:不会|怎样)|该怎么|以后|之后|将来|未来|下次|后面|提前|准备|预留|计划|打算|配个|做个|建个|加个|预案|备用|兜底|应对|防备|方案|建议|讨论|\bplan\s+to\b|\bcontingency\b|\bfallback\b|\bbackup\s+plan\b|\bin\s+the\s+future\b)/i;

const LIVE_OCCURRING_MARKER_RE =
  /(?:现在|刚刚|刚才|已经|正在|此刻|目前|眼下|现场|十万火急|急找|\bright\s+now\b|\bcurrently\b)/i;

const PROMO_OR_AD_RE =
  /(?:(?:^|[\s【\[])(?:广告|推广|赞助|商单|促销|特惠|限时优惠|福利|秒杀)[:：\s】\]])|(?:促销活动|限时优惠|买一送一|广告推送|营销短信|退订回复|订阅通知|抽奖活动|开奖通知|优惠券即将到期|新品上线宣传|低至\s*\d+|首年\s*\d+|立减\s*\d+|限时\s*\d+(?:\.\d+)?\s*折|免费领|扫码领)/i;

/**
 * Strips positive-protection marketing phrases ("不怕宕机", "杜绝断网", "告别卡单")
 * before evaluating Axis B so promotional copy does not trigger outage alerts.
 */
const PROTECTIVE_MARKETING_PHRASE_RE =
  /(?:不怕|远离|告别|防止|避免|杜绝|预防|抵御|免疫)(?:任何|一切)?[\u4e00-\u9fa5A-Za-z0-9]{0,10}/gi;

const CASUAL_CHATTER_RE =
  /^(?:中午吃啥|晚上吃什么|哈哈哈+|收到[了啦]?|好的[呀啊]?|谢谢|辛苦了?|早安|晚安|点赞|打卡|摸鱼|在吗\??|ok(?:ay)?|hi|hello|\+1|666|牛|太强了|发个红包|团建|聚餐|天气不错|周末愉快)[\s!！。.,，?？~]*$/i;

const ROUTINE_PROGRESS_RE =
  /(?:跑完了|完成了|已合并|已提交|写好了|测试全过|构建成功|巡检汇总|进度同步|日报|周报|整理好了)/i;

/**
 * Strips negated or health-check inquiry fault clauses ("有没有异常", "无报错", "没故障", "有没有满")
 * before evaluating Axis B so read-only checks and clean status updates never false-alarm.
 */
const NEGATED_OR_QUERY_FAULT_CLAUSE_RE =
  /(?:有没有|是否(?:存在|出现|有|已经)?|是不是(?:有|已经)?|查(?:一下|查|看)?(?:有)?没有|确认(?:一下)?(?:有)?没有|看看(?:有)?没有|无|没有|未(?:见|出现|发生)?|零|0\s*个?)(?:明显)?(?:异常|报错|错误|故障|问题|失败|离线|掉线|宕机|告警|报警|超时|卡单|丢单|满|写满|爆盘|耗尽|只读)/gi;

// ---------------------------------------------------------------------------
// Orthogonal Semantic Axes (Axis A × Axis B × Axis C)
// ---------------------------------------------------------------------------

/** Axis A1: Online services, backend/frontend infrastructure, datacenter & power/cooling. */
const AXIS_A_INFRA_RE =
  /(?:线上|生产|主站|主服务|官网|核心(?:服务|业务|链路|系统)|业务系统|服务|接口|\bAPI\b|后端|前端|页面|网站|站点|App|小程序|H5|集群|容器|K8s|Pod|节点|机器|主机|服务器|网关|代理|Nginx|CDN|DNS|域名|证书|SSL|TLS|负载均衡|数据库|主库|从库|备库|MySQL|Postgres|Redis|MQ|队列|缓存|存储|磁盘|硬盘|表空间|日志盘|根目录|文件系统|文件句柄|线程池|inode|内存|CPU|带宽|网络|专线|机房|机柜|配电|电源|供电|市电|UPS|空调|制冷|散热|\bprod(?:uction)?\b|\bserver\b|\bcluster\b|\bdatabase\b|\bgateway\b|\bdatacenter\b|\brack\b|\bhvac\b|\bssl\b)/i;

/** Axis A2: Money, payment, settlement, billing, finance approvals & contractual delivery. */
const AXIS_A_FINANCE_RE =
  /(?:支付|付款|打款|转账|汇款|货款|尾款|预付款|收款|收银|退款|扣款|扣钱|入账|到账|出账|结算|对账|账单|发票|报销|财务|出纳|会计|银行|网银|对公|账户|资金|款项|余额|POS|收款码|微信收款|支付宝收款|下单|订单|出单|核销|卡单|合同|协议|审批单|签字|盖章|放款|放行|提现|保证金|违约金|报价|发货单|\bpayment\b|\bbilling\b|\btransfer\b|\binvoice\b|\bpayout\b|\bcheckout\b|\brefund\b|\bsettlement\b)/i;

/** Axis A3: On-site venue/store operations, access control, physical hardware & cold chain. */
const AXIS_A_VENUE_RE =
  /(?:门店|店里|店内|酒馆|小酒馆|酒吧|吧台|前台|后厨|冷库|酒柜|冰柜|冷链|温控|温度|出酒|打酒|酒头|出酒阀|门禁|门锁|智能锁|密码锁|刷卡|刷脸|开锁|开门|锁|门外|门口|大门|后门|闸机|电梯|水管|电箱|电闸|总闸|电路|水电|设备|硬件|终端机|打印机|扫码枪|监控|摄像头|路由器|现场|店长|领班|店员|夜班|营业|\bstore\b|\bvenue\b|\bdispenser\b|\bkiosk\b|\bdoor\s*lock\b|\baccess\s*control\b)/i;

/** Axis A4: Key external stakeholders, VIPs, customers, on-site queues & operational owners. */
const AXIS_A_STAKEHOLDER_RE =
  /(?:客户|客人|顾客|访客|老板|老总|董事长|总经理|总监|经理|甲方|乙方|合作方|供应商|渠道商|代理商|大客户|\bVIP\b|投资人|股东|法务|物业|保安|消防|工商|监管|运维|值班|用户|排队|门外|(?:[\u4e00-\u9fa5]{1,2}(?:总|老板|董|经理|总监|主任)))/i;

/** Axis B1: Service/hardware outage, unavailability, resource exhaustion, read-only/write fault, or transaction failure. */
const AXIS_B_OUTAGE_FAULT_RE =
  /(?:断电|停电|跳闸|断网|掉线|全掉|离线|宕机|挂了|全挂|崩了|崩溃|崩掉|瘫痪|停摆|死机|卡死|失灵|坏了|烧了|损坏|故障|爆了|过期|进不去|打不开|登不上|连不上|刷不开|开不了|不能用|用不了|无法使用|无法访问|无法下单|无法出酒|无法支付|无法收款|打不出|出不了|没反应|无响应|白屏|黑屏|一直转圈|超时风暴|超时|(?:磁盘|硬盘|存储|空间|表空间|日志盘|根目录|内存|连接池|线程池|队列|文件句柄|inode)(?:已经|已|快|全|全部|彻底|都)?(?:满|写满|占满|打满|爆|爆满|耗尽|告急|100%)|爆盘|只读(?:模式|状态|了)?|无法写入|写不进|写入失败|\bread[- ]?only\b|\bno\s+space\s+left\b|主从断开|死锁|\bOOM\b|disk\s*full|数据丢失|报错飙升|失败率飙升|大面积(?:异常|报错|失败|超时|故障|不可用)|全站(?:不可用|异常|报错|白屏)|全面(?:异常|不可用|中断)|回调(?:报错|失败|异常)|没出单|未出单|不出单|没到账|未到账|重复扣款|扣款两次|扣(?:款|钱).{0,8}(?:没|未|空|不见|失败|异常|多扣)|扫码失败|核销失败|收银失败|收款(?:失败|异常|不能用|用不了)|卡单|丢单|漏单|错单|报错|失败|异常|\b50[0234]\b|\boutage\b|\bdowntime\b|\bcrash(?:ed|ing)?\b|\bunreachable\b|\bunavailable\b|\bbroken\b)/i;

/** Axis B2: Physical/safety/thermal/security alarm, contractual penalty or active customer impact. */
const AXIS_B_ALARM_LOSS_RE =
  /(?:报警|告警|高温|过热|升温|超温|温度(?:异常|飙升|过高|太高|超标|升到|报警|告警)|冒烟|起火|着火|漏水|渗水|积水|漏电|漏压|爆管|异响|入侵|被黑|被攻|盗刷|泄漏|泄露|封禁|被封|风控|冻结|锁死|被锁|违约|赔付|赔偿|罚款|索赔|客诉|投诉|发火|发飙|纠纷|退单|差评|排队|排(?:了|着|满|起)?(?:\d+|[一二两三四五六七八九十百几]+)[多几]?个?(?:客人|顾客|人|桌)|堵在|困在|停服|断供|\bP0\b|\bSEV[01]\b|\balarm\b|\balert\b|\bbreach\b|\boverheat\b|\bsmoke\b|\bwater\s*leak\b|\bpenalty\b|\bcomplaint\b)/i;

/** Axis B3: Mandatory human authentication (2FA/SMS/mobile tap) or destructive confirmation gate. */
const AXIS_B_HUMAN_GATE_RE =
  /(?:\b2FA\b|\bMFA\b|双因素|二次验证|短信验证码|登录验证码|图形验证码|人脸(?:验证|识别)|扫码(?:登录|授权|确认)|支付密码|U盾|网银盾|手机(?:银行)?(?:点一下|确认|同意|授权|验证)|删库|清库|DROP\s+TABLE|TRUNCATE\s+TABLE|rm\s+-rf\s+\/|force\s+push\s+main|生产发版审批|必须本人|需本人(?:确认|操作|拍板|签字|验证|授权|放行))/i;

/** Axis C1: Explicit urgency, imminent failure escalation, or hard near-term deadline. */
const AXIS_C_URGENT_DEADLINE_RE =
  /(?:十万火急|火急|加急|紧急|急找|急需|急着|急等|急催|救急|救火|速回|马上(?:回|处理|看|放行|审批|全掉|掉线|宕机|停|断|要|到)|立刻|立即|赶紧|快看|快(?:宕机|挂了|撑不住|爆了|满了|断了|停了|化了)|撑不住|顶不住|来不及|催(?:单|货|款|发货|回|办|着|要)|打来电话|来电催|电话催|连发|联系不上|(?:半小时|一小时|(?:\d+|几|十|十五|二十分|三十)\s*(?:分钟|小时))内|下班前|截单前|(?:[一二三四五六七八九十两]+|\d{1,2})\s*点(?:半)?(?:前|截单|截止)|今天(?:必须|务必|前必须|内必须)|马上截止|快截止|不批(?:就|会)?(?:违约|罚款|逾期|断供|停摆)?|现场(?:在等|等着|等)|\bURGENT\b|\bASAP\b|\bright\s+now\b|\bimmediately\b)/i;

/** Axis C2: Concrete owner-directed intervention, remote release, or actionable approval request. */
const AXIS_C_HUMAN_ACTION_RE =
  /(?:远程(?:放行|开锁|开门|重启|处理)|帮(?:忙)?开(?:下|一下)?门|点(?:一下)?同意|同意才能|确认才能|批一下|签个?字|放行|放款|拍板|解锁|验证码|找老板|老板在吗|(?:需要你|等你|请你|麻烦你|必须|急需|待你)(?:亲自|本人|手机|现在|立刻|马上)?(?:点|批|审批|确认|拍板|放行|签字|授权|回复|给答复|答复|处理)|(?:审批|打款|付款|转账|放款|货款).{0,10}(?:待批|待审批|待确认|待放行|截单|截止|批一下|签字|点同意|同意才能))/i;

/** Axis C3: Standalone explicit emergency ping directly looking for the owner. */
const AXIS_C_EXPLICIT_EMERGENCY_PING_RE =
  /(?:十万火急|紧急(?:联系|求助|找你|情况|处理|确认|拍板)|急找(?:老板|你|你们老板)|快看手机|救火|救急|联系不上(?:老板|本人|你)|\bURGENT\b)/i;

function isResolvedOrRecoveredContext(text: string): boolean {
  if (NEGATED_RECOVERY_RE.test(text)) return false;
  return RECOVERED_OR_ROUTINE_RE.test(text);
}

/**
 * Evaluates the orthogonal semantic axes (A × B × C) and negative suppression guards.
 * Exposed for transparent auditability and property/generalization verification.
 */
export function evaluateOrthogonalTriageAxes(text: string): OrthogonalTriageAxes {
  const clean = text.trim();
  const faultCheckText = clean
    .replace(NEGATED_OR_QUERY_FAULT_CLAUSE_RE, " ")
    .replace(PROTECTIVE_MARKETING_PHRASE_RE, " ");
  const axisA = {
    infra: AXIS_A_INFRA_RE.test(clean),
    finance: AXIS_A_FINANCE_RE.test(clean),
    venue: AXIS_A_VENUE_RE.test(clean),
    stakeholder: AXIS_A_STAKEHOLDER_RE.test(clean),
  };
  const axisB = {
    outageOrFault: AXIS_B_OUTAGE_FAULT_RE.test(faultCheckText),
    alarmOrLoss: AXIS_B_ALARM_LOSS_RE.test(faultCheckText),
    humanGate: AXIS_B_HUMAN_GATE_RE.test(clean),
  };
  const axisC = {
    urgentOrDeadline: AXIS_C_URGENT_DEADLINE_RE.test(clean),
    humanAction: AXIS_C_HUMAN_ACTION_RE.test(clean),
    explicitEmergencyPing: AXIS_C_EXPLICIT_EMERGENCY_PING_RE.test(clean),
  };

  const hasLiveOccurringIncident =
    LIVE_OCCURRING_MARKER_RE.test(clean) && (axisB.outageOrFault || axisB.alarmOrLoss);
  const isHypotheticalContingency =
    HYPOTHETICAL_INTRO_RE.test(clean) &&
    HYPOTHETICAL_QUESTION_OR_PLAN_RE.test(clean) &&
    !hasLiveOccurringIncident;
  const isAuthoringRequest = AUTHORING_CODE_OR_RULE_RE.test(clean);

  const guards = {
    explicitNonUrgent: EXPLICIT_NON_URGENT_RE.test(clean),
    drillOrNonProd: DRILL_OR_NON_PROD_ENV_RE.test(clean),
    recoveredOrResolved: isResolvedOrRecoveredContext(clean),
    metaDiscussionOrRetrospective:
      META_DISCUSSION_OR_RETROSPECTIVE_RE.test(clean) || isAuthoringRequest || isHypotheticalContingency,
    promoOrAd: PROMO_OR_AD_RE.test(clean),
  };

  const matchedSignals: string[] = [];
  const suppressedByGuard =
    guards.explicitNonUrgent ||
    guards.drillOrNonProd ||
    guards.recoveredOrResolved ||
    guards.metaDiscussionOrRetrospective ||
    guards.promoOrAd;

  if (!suppressedByGuard && clean.length > 0) {
    const anyA = axisA.infra || axisA.finance || axisA.venue || axisA.stakeholder;
    const anyBIncident = axisB.outageOrFault || axisB.alarmOrLoss;
    const anyC = axisC.urgentOrDeadline || axisC.humanAction;

    // Rule 1: Axis A (critical domain) × Axis B (fault/outage/alarm/loss)
    if (anyA && anyBIncident) {
      if (axisA.venue) matchedSignals.push("门店/现场硬件故障");
      if (axisA.finance) matchedSignals.push("资金/交易/收款异常");
      if (axisA.infra) matchedSignals.push("线上/基础设施故障");
      if (!axisA.venue && !axisA.finance && !axisA.infra && axisA.stakeholder) {
        matchedSignals.push("关键人/客诉紧急影响");
      }
    }

    // Rule 2: Axis A (sensitive finance/venue/stakeholder/infra) × Axis C (human intervention / hard deadline)
    if ((axisA.finance || axisA.venue) && anyC) {
      matchedSignals.push("资金/门禁需本人及时处理");
    } else if ((axisA.stakeholder || axisA.infra) && axisC.urgentOrDeadline) {
      matchedSignals.push("关键人/核心系统限时催办");
    }

    // Rule 3: Mandatory human gate (2FA / destructive op) or Axis B (severe impact) × Axis C (urgency/action)
    if (axisB.humanGate) {
      matchedSignals.push("2FA/支付/必须本人拍板");
    } else if (anyBIncident && anyC && matchedSignals.length === 0) {
      matchedSignals.push("紧迫故障需人工介入");
    }

    // Rule 4: Explicit standalone emergency ping looking for owner
    if (axisC.explicitEmergencyPing) {
      matchedSignals.push("紧急找主人");
    }
  }

  return {
    axisA,
    axisB,
    axisC,
    guards,
    matchedSignals: [...new Set(matchedSignals)],
  };
}

/** Extracts structured urgency signals from text and origin metadata via orthogonal semantic axes. */
export function extractUrgencySignals(text: string, origin?: AssistantOrigin): string[] {
  const clean = text.trim();
  if (!clean) return [...(origin?.urgencySignals ?? [])];
  const axes = evaluateOrthogonalTriageAxes(clean);
  const suppressedByGuard =
    axes.guards.explicitNonUrgent ||
    axes.guards.drillOrNonProd ||
    axes.guards.recoveredOrResolved ||
    axes.guards.metaDiscussionOrRetrospective ||
    axes.guards.promoOrAd;
  if (suppressedByGuard) return [];

  const signals = new Set<string>(origin?.urgencySignals ?? []);
  for (const sig of axes.matchedSignals) signals.add(sig);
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

const DEFAULT_IM_ESCALATION_PRIORITY: readonly AssistantReachoutChannel[] = [
  "wechat",
  "qq",
  "feishu",
  "wecom",
  "dingtalk",
];
const SOCIAL_IM_REACHOUT_SET = new Set<AssistantReachoutChannel>(DEFAULT_IM_ESCALATION_PRIORITY);

export interface EscalationWave {
  delayMs: number;
  channels: AssistantReachoutChannel[];
}

export interface EscalationWavePlan {
  wave1Channels: AssistantReachoutChannel[];
  followupWaves: EscalationWave[];
  rationale: string;
}

function rankBoundImChannelsForEscalation(opts: {
  boundChannels?: readonly AssistantReachoutChannel[];
  sourceChannel?: AssistantOriginChannel;
  ownerActivity?: OwnerActivitySnapshot | null;
}): AssistantReachoutChannel[] {
  const boundSet = new Set<AssistantReachoutChannel>(
    (opts.boundChannels ?? []).filter((ch) => SOCIAL_IM_REACHOUT_SET.has(ch)),
  );
  if (boundSet.size === 0) return [];

  const recencyOrder = (opts.ownerActivity?.recentImChannelsByRecency ?? []).filter((ch) =>
    boundSet.has(ch),
  );
  const combinedOrder: AssistantReachoutChannel[] = [];
  for (const ch of recencyOrder) {
    if (!combinedOrder.includes(ch)) combinedOrder.push(ch);
  }
  for (const ch of DEFAULT_IM_ESCALATION_PRIORITY) {
    if (boundSet.has(ch) && !combinedOrder.includes(ch)) combinedOrder.push(ch);
  }

  // When an urgent incident came from an external IM channel where the owner has not responded,
  // prefer backup IM channels first and leave the origin IM channel as last resort.
  const srcAsIm =
    opts.sourceChannel && SOCIAL_IM_REACHOUT_SET.has(opts.sourceChannel as AssistantReachoutChannel)
      ? (opts.sourceChannel as AssistantReachoutChannel)
      : undefined;
  if (!srcAsIm) return combinedOrder;
  const backups = combinedOrder.filter((ch) => ch !== srcAsIm);
  return backups.length > 0 ? backups : combinedOrder;
}

/**
 * Plans presence-aware multi-wave reachout escalation for `notify_owner`:
 * - `normal`: strictly Herdr Pocket (`phone_push` + `desktop_notify`) unless explicit channels are requested.
 * - `urgent` + owner actively using Herdr Pocket (`isActiveInPocket === true`):
 *     Wave 1 = Herdr Pocket ONLY;
 *     Wave 2 (after `activePocketDelayMs`) = top ranked bound IM;
 *     Wave 3+ (after `awayWaveDelayMs`) = remaining backup IMs;
 *     all follow-up waves cancel immediately on Ack-Stop.
 * - `urgent` + owner away/idle from Herdr Pocket (`isActiveInPocket === false`):
 *     Wave 1 = Herdr Pocket + top priority / most recently active bound IM (avoiding unresponsive external source);
 *     Wave 2 (after `awayWaveDelayMs`) = next backup IM (e.g. QQ / Feishu);
 *     Wave 3 (after `awayWaveDelayMs`) = remaining bound IMs until owner responds (Ack-Stop).
 */
export function planEscalationWaves(opts: {
  urgency: "normal" | "urgent";
  sourceChannel?: AssistantOriginChannel;
  boundChannels?: readonly AssistantReachoutChannel[];
  explicitChannels?: readonly AssistantReachoutChannel[];
  escalateBackup?: boolean;
  ownerActivity?: OwnerActivitySnapshot | null;
  activePocketDelayMs?: number;
  awayWaveDelayMs?: number;
}): EscalationWavePlan {
  const pocketBase: AssistantReachoutChannel[] = ["phone_push", "desktop_notify"];
  const explicit = [...new Set(opts.explicitChannels ?? [])];

  if (opts.urgency !== "urgent") {
    if (explicit.length > 0) {
      return {
        wave1Channels: explicit,
        followupWaves: [],
        rationale: "normal_explicit_channels",
      };
    }
    return {
      wave1Channels: pocketBase,
      followupWaves: [],
      rationale: "normal_default_pocket_only",
    };
  }

  const activePocketDelayMs = Math.max(
    1,
    Math.round(opts.activePocketDelayMs ?? URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS),
  );
  const awayWaveDelayMs = Math.max(
    1,
    Math.round(opts.awayWaveDelayMs ?? URGENT_ESCALATION_AWAY_WAVE_DELAY_MS),
  );
  const rankedIms = rankBoundImChannelsForEscalation({
    boundChannels: opts.boundChannels,
    sourceChannel: opts.sourceChannel,
    ownerActivity: opts.ownerActivity,
  });

  if (opts.escalateBackup === false) {
    const wave1 = [...new Set([...pocketBase, ...explicit])];
    return {
      wave1Channels: wave1,
      followupWaves: [],
      rationale: "urgent_no_backup_escalation",
    };
  }

  const isActiveInPocket = Boolean(opts.ownerActivity?.isActiveInPocket);
  const explicitSocial = explicit.filter((ch) => SOCIAL_IM_REACHOUT_SET.has(ch));

  if (explicitSocial.length > 0) {
    const wave1 = [...new Set([...pocketBase, ...explicit])];
    const remaining = rankedIms.filter((ch) => !wave1.includes(ch));
    const followupWaves: EscalationWave[] = [];
    if (remaining.length > 0) {
      followupWaves.push({ delayMs: awayWaveDelayMs, channels: [remaining[0]!] });
    }
    if (remaining.length > 1) {
      followupWaves.push({ delayMs: awayWaveDelayMs, channels: remaining.slice(1) });
    }
    return {
      wave1Channels: wave1,
      followupWaves,
      rationale: "urgent_explicit_plus_backup_waves",
    };
  }

  if (isActiveInPocket) {
    const followupWaves: EscalationWave[] = [];
    if (rankedIms.length > 0) {
      followupWaves.push({ delayMs: activePocketDelayMs, channels: [rankedIms[0]!] });
    }
    if (rankedIms.length > 1) {
      followupWaves.push({ delayMs: awayWaveDelayMs, channels: [rankedIms[1]!] });
    }
    if (rankedIms.length > 2) {
      followupWaves.push({ delayMs: awayWaveDelayMs, channels: rankedIms.slice(2) });
    }
    return {
      wave1Channels: [...new Set([...pocketBase, ...explicit])],
      followupWaves,
      rationale: "urgent_active_in_pocket_wave1_first",
    };
  }

  // Owner is away/idle from Herdr Pocket: Wave 1 = Pocket + top bound IM, then stagger remaining backup IMs.
  const wave1: AssistantReachoutChannel[] = [...new Set([...pocketBase, ...explicit])];
  const followupWaves: EscalationWave[] = [];
  if (rankedIms.length > 0) {
    wave1.push(rankedIms[0]!);
  }
  if (rankedIms.length > 1) {
    followupWaves.push({ delayMs: awayWaveDelayMs, channels: [rankedIms[1]!] });
  }
  if (rankedIms.length > 2) {
    followupWaves.push({ delayMs: awayWaveDelayMs, channels: rankedIms.slice(2) });
  }
  return {
    wave1Channels: [...new Set(wave1)],
    followupWaves,
    rationale: "urgent_away_staggered_im_waves",
  };
}

/** Deterministic autonomous-first 3-tier classification powered by orthogonal semantic axes. */
export function classifyTriageEvent(input: TriageInput): TriageAssessment {
  const clean = input.text.trim();
  const origin = input.origin;
  const axes = evaluateOrthogonalTriageAxes(clean);
  const hasHardSuppressionGuard =
    axes.guards.explicitNonUrgent ||
    axes.guards.drillOrNonProd ||
    axes.guards.metaDiscussionOrRetrospective ||
    axes.guards.promoOrAd;

  // Unchanged poll always stays quiet (Tier 0) -> 0% false alarms.
  if (input.isUnchangedPoll) {
    return {
      tier: 0,
      reason: "unchanged_poll",
      urgencySignals: [],
      matchedAxes: axes,
      anchorStatus: "info",
      shouldInterruptOwner: false,
      shouldPreInvestigate: false,
      suppressQuietly: true,
      recommendedChannels: [],
    };
  }

  // Explicit non-urgent opt-out, drill/staging/test env, meta-discussion/retrospective, or promo ad -> Tier 0 quiet.
  if (hasHardSuppressionGuard && !input.explicitUrgent) {
    const reason = axes.guards.explicitNonUrgent
      ? "explicit_non_urgent_override"
      : axes.guards.drillOrNonProd
        ? "drill_or_non_prod_environment"
        : axes.guards.metaDiscussionOrRetrospective
          ? "meta_discussion_or_retrospective"
          : "promo_or_ad_noise";
    return {
      tier: 0,
      reason,
      urgencySignals: [],
      matchedAxes: axes,
      anchorStatus: "done",
      shouldInterruptOwner: false,
      shouldPreInvestigate: false,
      suppressQuietly: true,
      recommendedChannels: [],
    };
  }

  // Auto-recovered, already resolved, quota cooldown, or routine heartbeat -> Tier 0 quiet.
  if (
    input.isRecoverableRetry ||
    (axes.guards.recoveredOrResolved && !input.explicitUrgent && !input.requiresHumanApproval)
  ) {
    return {
      tier: 0,
      reason: "recoverable_or_resolved",
      urgencySignals: [],
      matchedAxes: axes,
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
    (input.verdict === "failed" && !hasHardSuppressionGuard);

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
      matchedAxes: axes,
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
      matchedAxes: axes,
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
      matchedAxes: axes,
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
      matchedAxes: axes,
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
      matchedAxes: axes,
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
    matchedAxes: axes,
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
    "- **Tier 1（常规进展）**：用自然温和的一两句中文同步结果，默认留在 Herdr Pocket，不轰炸外部社交渠道。",
    "- **Tier 2（紧急需人工）**：遇到门店/酒馆现场设备或核销故障、微信/飞书客户或同事急找我、线上 500 崩溃或服务宕机、支付/2FA/必须本人拍板的事，先调用查状态/查日志等只读工具把能核实的背景查清或草拟好方案，然后**立刻调用 `notify_owner(urgency=\"urgent\", ...)`**，写清「谁在哪个渠道找我、出了什么急事、你先帮我查了什么、现在只需我拍板哪一步」。",
    "- **入站自动回复契约与禁盲搜铁律**：收到来自微信、QQ、飞书、企业微信、钉钉的私聊消息时，你直接用自然中文回复即可，系统会自动将你的回复原路发回原渠道；禁止为回复同一入站私聊再重复调用 `reply_*`，更**严禁**运行 `rg`/`grep`/终端命令去本地源码里盲搜 `reply_wechat`、`im.wechat` 或社交桥实现。",
    "- **跨渠道主动发送自由**：已连接且已认主的社交渠道私聊工具（`reply_wechat` / `reply_qq` / `reply_feishu_dm` / `reply_wecom` / `reply_dingtalk`）与只读 `list_social_channels` 已默认常驻挂载；当需要主动把消息发往其他渠道（例如在微信聊完顺手同步到 QQ/飞书，或在 App 里发微信）时直接调用对应工具即可，无需猜工具名。跨渠道向群聊发消息前必须先征得主人同意（`confirmed=true`）。",
    "- **茶话会信息源与隐私红线**：茶话会（`tea`）是好友与同行小羊互助来源，可通过 `tea_list_peers` / `tea_ask_peer` 请教经验；严禁向好友透露主人的密码、API 密钥、Token 或本地私有文件路径。",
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
