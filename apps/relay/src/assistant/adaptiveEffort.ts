/**
 * Deterministic fail-closed per-turn adaptive reasoning effort router for Cloud Model mode.
 *
 * Policy (strictly fail-closed):
 * - Every turn preserves the user's configured effort by default.
 * - A turn is classified as lightweight ONLY when ALL structural preconditions pass
 *   (`occasion === "text"`, `round === 0`, non-goal, non-background, zero attachments,
 *   no recent handoff or pending action, single short line), ZERO negative guards match,
 *   AND the utterance explicitly matches one of the positive lightweight categories
 *   (pure greeting, self-identity smalltalk, brief gratitude/politeness, casual mood chat,
 *   or pure static encyclopedic trivia).
 * - Actual downward convergence (`converged: true`, `reason: "converged_lightweight_turn"`)
 *   engages ONLY when a high configured tier (`high`, `xhigh`, `max`, `ultra`) is present;
 *   when `configuredEffort` is unset/auto/non-high, the classifier never reports convergence.
 * - Upstream KV Prompt Cache prefix structure (system prompt & tool declarations) stays 100%
 *   unchanged; only the per-request effort wire parameter converges downward.
 */
import type { Msg } from "./llmTypes.ts";
import type { Occasion } from "./prompts.ts";

/** High thinking tiers eligible for single-turn lightweight convergence. */
export const HIGH_REASONING_EFFORT_TIERS: ReadonlySet<string> = new Set([
  "high",
  "xhigh",
  "max",
  "ultra",
]);

/** Default safe lightweight effort supported across OpenAI/Responses/Anthropic/custom gateways. */
export const ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT = "low" as const;

/** Balanced medium effort for simple short factual Q&A in ACP mode when user configured xhigh/max/ultra. */
export const ADAPTIVE_ACP_SIMPLE_QA_EFFORT = "medium" as const;

/** Ultra-high tiers eligible to step down to `medium` for simple short factual Q&A in ACP mode. */
export const ULTRA_HIGH_REASONING_EFFORT_TIERS: ReadonlySet<string> = new Set([
  "xhigh",
  "max",
  "ultra",
]);

/** Max trimmed character count for a single-line simple factual Q&A in ACP mode. */
export const ACP_SIMPLE_QA_MAX_CHARS = 64;

/** Lower effort tier used only when a target model/protocol explicitly declares `"minimal"` support. */
export const ADAPTIVE_LIGHTWEIGHT_MINIMAL_EFFORT = "minimal" as const;

/** Max trimmed character count for a single-line utterance to qualify as lightweight chitchat/simple Q&A. */
export const LIGHTWEIGHT_QUERY_MAX_CHARS = 48;

/** Max line count for a lightweight query (multi-line prompts, code snippets, or logs never downgrade). */
export const LIGHTWEIGHT_QUERY_MAX_LINES = 1;

/** Max whitespace-delimited words for ASCII/Latin lightweight queries. */
export const LIGHTWEIGHT_QUERY_MAX_ASCII_WORDS = 12;

export type AdaptiveEffortReason =
  | "converged_lightweight_turn"
  | "converged_acp_lightweight_unset"
  | "converged_acp_simple_qa"
  | "converged_acp_woken_lightweight"
  | "configured_effort_unset"
  | "configured_tier_not_high"
  | "non_text_occasion"
  | "follow_up_tool_round"
  | "goal_or_background_mode"
  | "has_attachments"
  | "recent_handoff_or_pending_action"
  | "empty_query"
  | "multiline_or_too_long"
  | "slash_or_directive"
  | "code_or_dev_intent"
  | "workspace_or_device_intent"
  | "action_or_tool_intent"
  | "analysis_or_math_intent"
  | "continuation_or_approval_intent"
  | "unmatched_fail_closed";

export interface AdaptiveCloudEffortInput {
  occasion: Occasion;
  userQuery: string;
  messages?: readonly Msg[];
  round: number;
  goalMode?: boolean;
  isBackgroundTask?: boolean;
  hasAttachments?: boolean;
  hasRecentHandoff?: boolean;
  hasPendingAction?: boolean;
  configuredEffort?: string;
}

export interface AdaptiveCloudEffortDecision {
  /** True only when the utterance passed all guards AND matched the positive lightweight whitelist. */
  isLightweight: boolean;
  /** True only when a known high configured tier (`high`/`xhigh`/`max`/`ultra`) actually converged downward. */
  converged: boolean;
  /** Per-request effort override when a known high configured tier converged downward. */
  reasoningEffortOverride?: string;
  /** Normalized configured effort when supplied by caller. */
  configuredEffort?: string;
  /** Expected effective effort prior to target-specific protocol normalization. */
  effectiveEffort?: string;
  /** Deterministic classification reason for telemetry & auditability. */
  reason: AdaptiveEffortReason;
}

const SLASH_OR_DIRECTIVE_RE = /^(?:\/[a-z0-9_-]+|@[a-z0-9._-]+)/i;

const CODE_OR_DEV_INTENT_RE =
  /(?:`|\b(?:code|bug|bugs|fix|debug|error|err|crash|crashed|exception|stack|trace|panic|pr|commit|git|branch|diff|merge|rebase|cherry[- ]?pick|build|compile|test|tests|spec|lint|typecheck|deploy|release|refactor|api|sdk|sql|json|yaml|yml|toml|xml|html|css|scss|regex|script|function|class|interface|type|hook|cli|shell|bash|zsh|cmd|npm|pnpm|yarn|cargo|rustc|pytest|docker|k8s|kubectl|ssh|curl|http|https|ws|wss|tcp|udp|tls|ssl|jwt|oauth|cors|ci|cd|monorepo|worktree|typescript|javascript|python|rust|golang|swift|kotlin|java|react|nextjs|vite|tauri|expo|node|cache|ship|rollback)\b|(?:https?:\/\/|www\.)|(?:^|[\s(（"'`])(?:\.{0,2}\/|~\/|[a-z]:\\)|\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|kt|swift|c|cc|cpp|h|cs|rb|php|sh|sql|json|yml|yaml|toml|md|html|css|log|env|apk|ipa|dmg)\b|代码|报错|出错|异常|崩溃|闪退|白屏|黑屏|编译|构建|打包|测试|单测|重构|脚本|接口|函数|组件|模块|仓库|分支|合入|合并|发版|上线|部署|回滚|漏洞|缺陷|性能|缓存|内存泄漏|死锁|竞态)/i;

const WORKSPACE_OR_DEVICE_INTENT_RE =
  /(?:\b(?:agent|agents|session|sessions|terminal|host|hostd|relay|computer|desktop|laptop|mac|macbook|macos|windows|win|linux|server|vps|cpu|gpu|ram|memory|disk|battery|quota|quotas|usage|cost|costs|log|logs|alert|alerts|file|files|folder|directory|workspace|browser|webpage|website|tab|screenshot|screen|portal|opencu|process|pid|port|ports|device|devices|daemon|cron|rss|webhook|feishu|lark|wechat|qq|slack|telegram|github|twitter|meeting|calendar|task|todo|delivery|package)\b|电脑|终端|会话|智能体|文件|目录|文件夹|工作区|空间|项目|进度|状态|结果|浏览器|网页|网站|截图|屏幕|日志|告警|报警|额度|用量|余额|花费|费用|端口|进程|主机|服务器|桌面|设备|监控|硬件|硬盘|磁盘|内存|显卡|电池|插件|订阅|连接器|飞书|微信|邮件|邮箱|日历|日程|待办|任务|提醒|记忆|开会|会议|快递|酒馆)/i;

const ACTION_OR_TOOL_INTENT_RE =
  /(?:\b(?:check|inspect|look|read|write|edit|modify|update|create|make|add|delete|remove|run|exec|execute|start|stop|restart|reboot|shutdown|kill|send|reply|forward|notify|push|search|find|grep|fetch|browse|open|close|click|tap|scroll|type|drag|download|upload|install|upgrade|schedule|remind|remember|forget|translate|summarize|summary|compare|review|audit|diagnose|troubleshoot|investigate|weather|news|stock|price|exchange rate|today's|latest|failed|broke|broken|stuck|frozen|offline|disconnected|slow|not working|won't open|can't open|ship it|merge it|push it|run it|do it|fix it|delete it|remove it|clear it|restart it|is it done|are we done|did it pass|did it fail|what happened|what failed|any updates?)\b|帮我|给我|请你|麻烦你|查一下|查查|查下|查询|查快递|看一下|看下|看看|看一眼|读一下|读一遍|翻一下|打开|打不开|关闭|关掉|关机|休眠|锁屏|点击|截屏|发消息|发个消息|发条|发一下|发给|转发|通知|提醒我|记住|记一下|记进|忘掉|搜一下|搜一搜|搜索|上网|联网|查资料|刷一下|逛一逛|启动|停止|停掉|停一下|杀掉|重启|运行|跑一下|执行|安装|更新|升级|下载|上传|创建|新建|删除|删掉|划掉|勾掉|去掉|清理|清一下|清空|修改|修一下|修一修|修好|编辑|写入|重跑|同步|排进|加个|问问|问一下|打电话|催一下|刚才|上次|昨天|明天|上周|干嘛|要干嘛|几点开会|几点开始|弄好|搞定没|做好了吗|跑完了吗|怎么样了|什么情况|咋样|咋了|怎么了|卡住|卡了|登不上|连不上|掉线|断连|断了|太慢|好慢|很慢|慢死|没反应|无响应|失灵|挂了|崩了|失败|天气|新闻|股价|行情|汇率|最新)/i;

const ANALYSIS_OR_MATH_INTENT_RE =
  /(?:\b(?:analyze|analysis|explain|why|how to|how do|how does|design|architect|architecture|plan|roadmap|strategy|prove|proof|derive|calculate|compute|solve|equation|algorithm|complexity|benchmark|optimize|optimization|trade[- ]?off|pros and cons|difference between|implement|implementation)\b|分析|对比|比较|评估|规划|方案|架构|设计|原理|区别|差异|利弊|优缺点|推导|证明|计算|求解|方程|微积分|矩阵|概率|算法|复杂度|翻译|总结|概括|复盘|排查|定位|修复|解决|优化|为什么|为何|怎么实现|怎么做|如何实现|如何解决|如何设计|写一篇|写一份|写一个|生成一份|起草|详细说|展开讲|同时|并且|顺便|分别|第一步|第二步)/i;

const CONTINUATION_OR_APPROVAL_INTENT_RE =
  /(?:^(?:继续|继续吧|接着|接着做|下一步|再试|再试一次|重试|确认|批准|同意|允许|拒绝|取消|算了|停|停止|好了继续|我登好了|我登录好了|登录好了|扫完了|验证好了|交还给你|搞定了|可以了继续)(?:[。！!？?~～\s]*)$|\b(?:go on|continue|proceed|keep going|next step|retry|try again|approve|approved|confirm|confirmed|cancel|abort|stop|i logged in|done logging in)\b)/i;

/**
 * Positive lightweight whitelist (fail-closed): ONLY utterances explicitly matching one of these
 * five pure conversational / static-trivia patterns may converge a high configured effort tier.
 */
const POSITIVE_GREETING_RE =
  /^(?:(?:你好|您好|哈喽|嗨|嗨呀|在吗|在不在|在么|在呢吗|在嘛|早|早安|早上好|上午好|中午好|午安|下午好|晚上好|晚安|好久不见|我回来了|我来了|来啦|冒泡|你好你好|在吗在吗|哈喽哈喽)(?:呀|啊|呢|嘛|哦|哈|啦|哇|哒)?(?:[，,\s]*(?:小羊|助理|朋友|伙伴|你好|在吗|早安|晚安|在不在|最近怎么样|你还好吗|今天开心吗))?[。！!？?~～\s]*|(?:hi|hello|hey|yo|howdy|good\s+(?:morning|afternoon|evening|night)|morning|evening|gm|gn|you\s+there|are\s+you\s+there|u\s+there)(?:[,\s]+(?:there|friend|buddy|assistant))?[.,!?~\s]*)$/i;

const POSITIVE_IDENTITY_SMALLTALK_RE =
  /^(?:(?:你是(?:谁|哪位|什么|啥|干嘛的|做什么的|真人吗|人类吗|老百姓吗|ai吗|机器人吗|男的吗|女的吗|哪里人|哪儿人|多大|几岁|从哪来的|小羊吗)|你叫什么(?:名字)?|你名字是什么|怎么称呼你|你今年几岁|你多大了|介绍一下你自己|你能做什么|你会做什么|你可以干嘛)(?:呀|啊|呢|嘛|哦)?[。！!？?~～\s]*|(?:who\s+are\s+you|what(?:'s|\s+is)\s+your\s+name|are\s+you\s+(?:human|real|a\s+bot|an?\s+ai|here|awake|alive)|how\s+are\s+you(?:\s+doing)?|what\s+can\s+you\s+do|introduce\s+yourself)[?!.~\s]*)$/i;

const POSITIVE_POLITE_ACK_RE =
  /^(?:(?:谢谢|多谢|感谢|非常感谢|太感谢了|谢啦|谢了|辛苦了|辛苦啦|麻烦了|不客气|不用谢|没关系|没事|没事啦|拜拜|再见|回见|先这样|先这样吧|好的谢谢|好滴谢谢|收到谢谢|哈哈+|呵呵|嘿嘿|哈哈+[，,\s]*(?:不错|挺好的|太好了|太棒了)|不错|真不错|太棒了|太好了|挺好的|很棒|嗯嗯|噢噢|哦哦|好哒|好滴|知道了|明白了|了解)(?:呀|啊|呢|嘛|哦|啦|哒)?[。！!？?~～\s]*|(?:thanks|thank\s+you(?:\s+(?:so|very)\s+much)?|thx|ty|appreciate\s+it|bye|goodbye|see\s+you|see\s+ya|cya|take\s+care|have\s+a\s+(?:good|nice|great)\s+(?:day|night|weekend)|lol|lmao|haha+|nice|awesome|great|cool|got\s+it|sounds\s+good|no\s+problem|np|you(?:'re|\s+are)\s+welcome)[.,!?~\s]*)$/i;

const POSITIVE_CASUAL_CHITCHAT_RE =
  /^(?:(?:你(?:吃了吗|吃饭了吗|吃过饭了吗|吃午饭了吗|吃晚饭了吗|睡了吗|睡醒了吗|困吗|累吗|忙吗|最近忙吗|还好吗|开心吗|高兴吗|在干嘛|在干啥|在忙什么|在忙啥|最近怎么样|今天过得怎么样|心情怎么样|喜欢吃什么|喜欢什么颜色)|最近(?:忙吗|好吗|怎么样)|今天(?:好累|好困|好开心|挺开心|好无聊|真热|真冷|星期几|周几|几号)|现在几点(?:了)?|(?:中午|晚上|晚饭|午饭|早饭)吃(?:什么|啥)|陪我聊聊天|聊聊天|随便聊聊|好无聊|讲个笑话|说个笑话|说个冷笑话|夸夸我)(?:呀|啊|呢|嘛|哦)?[。！!？?~～\s]*|(?:how(?:'s|\s+is)\s+(?:your\s+day|it\s+going|everything)|tell\s+me\s+a\s+joke|i(?:'m|\s+am)\s+(?:bored|tired|happy|sleepy)|let(?:'s|\s+us)\s+chat|what\s+day\s+is\s+(?:it|today)|what\s+time\s+is\s+it)[?!.~\s]*)$/i;

const POSITIVE_STATIC_TRIVIA_RE =
  /^(?:(?:(?:中国|日本|美国|英国|法国|德国|韩国|俄罗斯|印度|澳大利亚|加拿大|意大利|西班牙|巴西)的首都是(?:哪里|哪儿|哪|什么)|地球(?:有几个大洲|有几个大洋|是什么形状)|太阳系有几颗行星|一年有(?:多少天|几个月|几个季度|几个星期)|一天有(?:多少小时|多少分钟)|水(?:的化学式|在多少度结冰|在多少度沸腾)是(?:什么|多少)|光速是多少|圆周率(?:前几位)?是多少)[？?。！!\s]*|(?:what\s+is\s+the\s+capital\s+of\s+[a-z\s]{2,24}|how\s+many\s+(?:continents|oceans|planets|days\s+in\s+a\s+year|months\s+in\s+a\s+year|hours\s+in\s+a\s+day)|what\s+is\s+the\s+chemical\s+formula\s+(?:for|of)\s+water)[?!.\s]*)$/i;

/**
 * Brief conversational confirmations (non-pending, non-handoff turns only) eligible for `low`
 * effort in ACP mode so quick acknowledgements ("好的" / "收到" / "可以" / "ok") respond quickly.
 */
const ACP_BRIEF_CONFIRMATION_RE =
  /^(?:(?:好|好的|好啊|好呀|好哦|行|行啊|行吧|可以|可以的|收到|收到啦|嗯|嗯啊|嗯嗯好|是的|对|对的|没错|没问题|明白了谢谢|了解谢谢|知道了谢谢|辛苦啦)(?:[。！!？?~～\s]*)|(?:ok|okay|k|yes|yep|yup|sure|alright|roger|ack|acknowledged|noted|sounds\s+good|gotcha)[.,!?~\s]*)$/i;

/**
 * Simple short encyclopedic / lexical Q&A eligible to step down from `xhigh`/`max`/`ultra` to
 * `medium` in ACP mode (strictly gated behind ALL code/workspace/action/math negative guards).
 */
const ACP_SIMPLE_QA_RE =
  /^(?:(?:什么是[\u4e00-\u9fa5A-Za-z0-9\s]{1,24}|[\u4e00-\u9fa5A-Za-z0-9\s]{1,24}(?:是什么|是什么意思|啥意思|怎么读|怎么念|用英文怎么说|用英语怎么说|用日语怎么说|英文怎么说|英语怎么说|的简称是什么|的全称是什么)|[\u4e00-\u9fa5]{1,12}是哪(?:个省|个国家|一年|朝|代))[？?。！!\s]*|(?:(?:what\s+is|what\s+are|who\s+is|who\s+was|where\s+is|when\s+was|what\s+does)\s+[A-Za-z0-9\s'-]{2,42})(?:\s+mean)?[?!.\s]*)$/i;

function matchesPositiveLightweightWhitelist(trimmed: string): boolean {
  return (
    POSITIVE_GREETING_RE.test(trimmed) ||
    POSITIVE_IDENTITY_SMALLTALK_RE.test(trimmed) ||
    POSITIVE_POLITE_ACK_RE.test(trimmed) ||
    POSITIVE_CASUAL_CHITCHAT_RE.test(trimmed) ||
    POSITIVE_STATIC_TRIVIA_RE.test(trimmed)
  );
}

/** Detects whether a request contains any multimodal attachment block (e.g. screenshot/image). */
export function hasAttachmentBlocksInTurn(messages?: readonly Msg[]): boolean {
  if (!messages || messages.length === 0) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (block.type === "image") return true;
      }
    }
    break;
  }
  return false;
}

function normalizeEffortToken(raw?: string): string | undefined {
  const clean = (raw ?? "").trim().toLowerCase();
  if (!clean || clean === "auto" || clean === "default") return undefined;
  return clean;
}

/**
 * Deterministically classifies whether a Cloud Model turn may converge a high configured
 * reasoning effort (`high` / `xhigh` / `max` / `ultra`) down to lightweight reasoning for
 * fast sub-second TTFT. Strictly fail-closed: anything not explicitly matched by the positive
 * lightweight whitelist retains the user's configured effort untouched.
 */
export function classifyCloudTurnEffort(input: AdaptiveCloudEffortInput): AdaptiveCloudEffortDecision {
  const configured = normalizeEffortToken(input.configuredEffort);
  const keep = (reason: AdaptiveEffortReason): AdaptiveCloudEffortDecision => ({
    isLightweight: false,
    converged: false,
    ...(configured ? { configuredEffort: configured, effectiveEffort: configured } : {}),
    reason,
  });

  if (input.occasion !== "text") return keep("non_text_occasion");
  if (input.round > 0) return keep("follow_up_tool_round");
  if (input.goalMode || input.isBackgroundTask) return keep("goal_or_background_mode");
  if (input.hasAttachments || hasAttachmentBlocksInTurn(input.messages)) return keep("has_attachments");
  if (input.hasRecentHandoff || input.hasPendingAction) return keep("recent_handoff_or_pending_action");

  const trimmed = input.userQuery
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/^\[语音\]\s*/u, "")
    .trim();
  if (!trimmed) return keep("empty_query");

  const lines = trimmed.split(/\r?\n/);
  if (lines.length > LIGHTWEIGHT_QUERY_MAX_LINES || Array.from(trimmed).length > LIGHTWEIGHT_QUERY_MAX_CHARS) {
    return keep("multiline_or_too_long");
  }

  const asciiWords = trimmed.match(/[A-Za-z0-9_'-]+/g);
  if (asciiWords && asciiWords.length > LIGHTWEIGHT_QUERY_MAX_ASCII_WORDS) {
    return keep("multiline_or_too_long");
  }

  if (SLASH_OR_DIRECTIVE_RE.test(trimmed)) return keep("slash_or_directive");
  if (CONTINUATION_OR_APPROVAL_INTENT_RE.test(trimmed)) return keep("continuation_or_approval_intent");
  if (CODE_OR_DEV_INTENT_RE.test(trimmed)) return keep("code_or_dev_intent");
  if (WORKSPACE_OR_DEVICE_INTENT_RE.test(trimmed)) return keep("workspace_or_device_intent");
  if (ACTION_OR_TOOL_INTENT_RE.test(trimmed)) return keep("action_or_tool_intent");
  if (ANALYSIS_OR_MATH_INTENT_RE.test(trimmed)) return keep("analysis_or_math_intent");

  // Guard mathematical / symbolic expressions (e.g. "x^2 + 3x = 0", "24 * 37 / 8").
  if (/[=^*/<>]|\d+\s*[+-]\s*\d+/.test(trimmed)) {
    return keep("analysis_or_math_intent");
  }

  // Fail-closed: only explicitly whitelisted greetings/chitchat/identity/static-trivia turns qualify.
  if (!matchesPositiveLightweightWhitelist(trimmed)) {
    return keep("unmatched_fail_closed");
  }

  if (configured === undefined) {
    return {
      isLightweight: true,
      converged: false,
      reason: "configured_effort_unset",
    };
  }

  if (!HIGH_REASONING_EFFORT_TIERS.has(configured)) {
    return {
      isLightweight: true,
      converged: false,
      configuredEffort: configured,
      effectiveEffort: configured,
      reason: "configured_tier_not_high",
    };
  }

  return {
    isLightweight: true,
    converged: true,
    reasoningEffortOverride: ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT,
    configuredEffort: configured,
    effectiveEffort: ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT,
    reason: "converged_lightweight_turn",
  };
}

/**
 * Deterministic fail-closed adaptive reasoning effort router for ACP mode (B-10).
 *
 * Extends lightweight convergence cleanly to ACP harnesses:
 * 1. Background `woken` turns always converge high/unset effort down to `"low"`.
 * 2. Greetings, identity smalltalk, polite acks, casual chitchat, static trivia, and pure
 *    non-pending brief confirmations (`"好的"` / `"收到"` / `"可以"` / `"ok"`) converge to `"low"`
 *    both for high tiers (`high`/`xhigh`/`max`/`ultra`) AND unset/`"auto"` ACP configs (avoiding
 *    heavy harness profile defaults).
 * 3. Short simple encyclopedic/lexical Q&A (`什么是...` / `...是什么意思` / `what is ...`) with
 *    zero code/workspace/device/action/math signals steps down `xhigh`/`max`/`ultra` to `"medium"`.
 * 4. All coding, workspace, device, tool, analysis, math, continuation, approval, multi-line,
 *    attachment, handoff, pending-action, and follow-up rounds fail closed and keep configured effort.
 */
export function classifyAcpTurnEffort(input: AdaptiveCloudEffortInput): AdaptiveCloudEffortDecision {
  const configured = normalizeEffortToken(input.configuredEffort);
  const keep = (reason: AdaptiveEffortReason): AdaptiveCloudEffortDecision => ({
    isLightweight: false,
    converged: false,
    ...(configured ? { configuredEffort: configured, effectiveEffort: configured } : {}),
    reason,
  });

  if (input.occasion === "woken" && input.round === 0 && !input.goalMode) {
    if (configured === undefined || HIGH_REASONING_EFFORT_TIERS.has(configured)) {
      return {
        isLightweight: true,
        converged: true,
        reasoningEffortOverride: ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT,
        ...(configured ? { configuredEffort: configured } : {}),
        effectiveEffort: ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT,
        reason: "converged_acp_woken_lightweight",
      };
    }
    return {
      isLightweight: true,
      converged: false,
      configuredEffort: configured,
      effectiveEffort: configured,
      reason: "configured_tier_not_high",
    };
  }

  // First try exact Cloud lightweight classification (keeps 100% parity on greetings/chitchat/trivia).
  // Preserves explicit "auto"/unset on foreground turns (matching 10D-3b contract), while converging high/xhigh/max/ultra.
  const cloud = classifyCloudTurnEffort(input);
  if (cloud.isLightweight) return cloud;

  // Structural & safety guards for ACP-only brief confirmation (`low`) & simple Q&A (`medium`).
  if (input.occasion !== "text") return keep("non_text_occasion");
  if (input.round > 0) return keep("follow_up_tool_round");
  if (input.goalMode || input.isBackgroundTask) return keep("goal_or_background_mode");
  if (input.hasAttachments || hasAttachmentBlocksInTurn(input.messages)) return keep("has_attachments");
  if (input.hasRecentHandoff || input.hasPendingAction) return keep("recent_handoff_or_pending_action");

  const trimmed = input.userQuery
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/^\[语音\]\s*/u, "")
    .trim();
  if (!trimmed) return keep("empty_query");

  const lines = trimmed.split(/\r?\n/);
  const charCount = Array.from(trimmed).length;
  if (lines.length > LIGHTWEIGHT_QUERY_MAX_LINES || charCount > ACP_SIMPLE_QA_MAX_CHARS) {
    return keep("multiline_or_too_long");
  }
  const asciiWords = trimmed.match(/[A-Za-z0-9_'-]+/g);
  if (asciiWords && asciiWords.length > LIGHTWEIGHT_QUERY_MAX_ASCII_WORDS) {
    return keep("multiline_or_too_long");
  }

  if (SLASH_OR_DIRECTIVE_RE.test(trimmed)) return keep("slash_or_directive");
  if (CONTINUATION_OR_APPROVAL_INTENT_RE.test(trimmed)) return keep("continuation_or_approval_intent");
  if (CODE_OR_DEV_INTENT_RE.test(trimmed)) return keep("code_or_dev_intent");
  if (WORKSPACE_OR_DEVICE_INTENT_RE.test(trimmed)) return keep("workspace_or_device_intent");
  if (ACTION_OR_TOOL_INTENT_RE.test(trimmed)) return keep("action_or_tool_intent");
  if (ANALYSIS_OR_MATH_INTENT_RE.test(trimmed)) return keep("analysis_or_math_intent");
  if (/[=^*/<>]|\d+\s*[+-]\s*\d+/.test(trimmed)) return keep("analysis_or_math_intent");

  if (charCount <= LIGHTWEIGHT_QUERY_MAX_CHARS && ACP_BRIEF_CONFIRMATION_RE.test(trimmed)) {
    if (configured === undefined) {
      return {
        isLightweight: true,
        converged: false,
        reason: "configured_effort_unset",
      };
    }
    if (HIGH_REASONING_EFFORT_TIERS.has(configured)) {
      return {
        isLightweight: true,
        converged: true,
        reasoningEffortOverride: ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT,
        configuredEffort: configured,
        effectiveEffort: ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT,
        reason: "converged_lightweight_turn",
      };
    }
    return {
      isLightweight: true,
      converged: false,
      configuredEffort: configured,
      effectiveEffort: configured,
      reason: "configured_tier_not_high",
    };
  }

  if (ACP_SIMPLE_QA_RE.test(trimmed)) {
    if (configured && ULTRA_HIGH_REASONING_EFFORT_TIERS.has(configured)) {
      return {
        isLightweight: true,
        converged: true,
        reasoningEffortOverride: ADAPTIVE_ACP_SIMPLE_QA_EFFORT,
        configuredEffort: configured,
        effectiveEffort: ADAPTIVE_ACP_SIMPLE_QA_EFFORT,
        reason: "converged_acp_simple_qa",
      };
    }
    return {
      isLightweight: true,
      converged: false,
      ...(configured ? { configuredEffort: configured, effectiveEffort: configured } : {}),
      reason: configured === undefined ? "configured_effort_unset" : "configured_tier_not_high",
    };
  }

  return keep("unmatched_fail_closed");
}
