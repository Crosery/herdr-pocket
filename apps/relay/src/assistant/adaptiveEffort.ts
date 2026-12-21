/**
 * Deterministic per-turn adaptive reasoning effort router for Cloud Model mode.
 *
 * When a user's cloud HTTP model is configured at a high thinking tier (`high`, `xhigh`,
 * `max`, `ultra`), simple single-line greetings, casual chitchat, and trivial direct Q&A
 * that need zero tools converge to a lightweight reasoning tier (`minimal`, or protocol-
 * supported `low`) for sub-second TTFT while preserving 100% of upstream KV Prompt Cache
 * prefix structure (system prompt and tool declarations stay untouched).
 *
 * Any substantive, technical, tool-requiring, multi-line, attachment-bearing, multi-round,
 * continuation/handoff, or persistent-goal turn strictly preserves the user's configured
 * thinking effort without downgrade.
 */
import type { Msg } from "./llm.ts";
import type { Occasion } from "./prompts.ts";

/** High thinking tiers eligible for single-turn lightweight convergence. */
export const HIGH_REASONING_EFFORT_TIERS: ReadonlySet<string> = new Set([
  "high",
  "xhigh",
  "max",
  "ultra",
]);

/** Canonical target effort requested on lightweight turns before per-protocol capability mapping. */
export const ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT = "minimal" as const;

/** Fallback lightweight effort when a wire protocol or model family does not accept `"minimal"`. */
export const ADAPTIVE_LIGHTWEIGHT_FALLBACK_EFFORT = "low" as const;

/** Max trimmed character count for a single-line utterance to qualify as lightweight chitchat/simple Q&A. */
export const LIGHTWEIGHT_QUERY_MAX_CHARS = 48;

/** Max line count for a lightweight query (multi-line prompts, code snippets, or logs never downgrade). */
export const LIGHTWEIGHT_QUERY_MAX_LINES = 1;

/** Max whitespace-delimited words for ASCII/Latin lightweight queries. */
export const LIGHTWEIGHT_QUERY_MAX_ASCII_WORDS = 12;

export type AdaptiveEffortReason =
  | "converged_lightweight_turn"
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
  | "configured_tier_not_high";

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
  /** True when the turn qualifies for single-turn lightweight convergence. */
  isLightweight: boolean;
  /** True when a known high configured tier was actually downgraded for this turn. */
  converged: boolean;
  /** Per-request override passed into `LlmRequest.reasoningEffortOverride` when lightweight. */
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
  /(?:`|\b(?:code|bug|bugs|fix|debug|error|err|crash|exception|stack|trace|panic|pr|commit|git|branch|diff|merge|rebase|cherry[- ]?pick|build|compile|test|tests|spec|lint|typecheck|deploy|release|refactor|api|sdk|sql|json|yaml|yml|toml|xml|html|css|scss|regex|script|function|class|interface|type|hook|cli|shell|bash|zsh|cmd|npm|pnpm|yarn|cargo|rustc|pytest|docker|k8s|kubectl|ssh|curl|http|https|ws|wss|tcp|udp|tls|ssl|jwt|oauth|cors|ci|cd|monorepo|worktree|typescript|javascript|python|rust|golang|swift|kotlin|java|react|nextjs|vite|tauri|expo|node)\b|(?:https?:\/\/|www\.)|(?:^|[\s(（"'`])(?:\.{0,2}\/|~\/|[a-z]:\\)|\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|kt|swift|c|cc|cpp|h|cs|rb|php|sh|sql|json|yml|yaml|toml|md|html|css|log|env|apk|ipa|dmg)\b|代码|报错|异常|崩溃|编译|构建|打包|测试|单测|重构|脚本|接口|函数|组件|模块|仓库|分支|合入|发版|上线|部署|漏洞|缺陷|性能|内存泄漏|死锁|竞态)/i;

const WORKSPACE_OR_DEVICE_INTENT_RE =
  /(?:\b(?:agent|agents|session|sessions|terminal|host|hostd|relay|computer|desktop|laptop|mac|macbook|macos|windows|win|linux|server|vps|cpu|gpu|ram|memory|disk|battery|quota|quotas|usage|cost|costs|log|logs|alert|alerts|file|files|folder|directory|workspace|browser|webpage|website|tab|screenshot|screen|portal|opencu|process|pid|port|ports|device|devices|daemon|cron|rss|webhook|feishu|lark|wechat|qq|slack|telegram|github|twitter)\b|电脑|终端|会话|智能体|文件|目录|文件夹|工作区|空间|项目|进度|状态|结果|浏览器|网页|网站|截图|屏幕|日志|告警|报警|额度|用量|余额|花费|费用|端口|进程|主机|服务器|桌面|设备|监控|硬件|硬盘|磁盘|内存|显卡|电池|插件|订阅|连接器|飞书|微信|邮件|邮箱|日历|日程|待办|任务|提醒|记忆)/i;

const ACTION_OR_TOOL_INTENT_RE =
  /(?:\b(?:check|inspect|look|read|write|edit|modify|update|create|make|add|delete|remove|run|exec|execute|start|stop|restart|kill|send|reply|forward|notify|push|search|find|grep|fetch|browse|open|close|click|tap|scroll|type|drag|download|upload|install|upgrade|schedule|remind|remember|forget|translate|summarize|summary|compare|review|audit|diagnose|troubleshoot|investigate|weather|news|stock|price|exchange rate|today's|latest)\b|帮我|给我|请你|麻烦你|查一下|查查|查下|查询|看一下|看下|看看|看一眼|读一下|读一遍|翻一下|打开|关闭|关掉|点击|截屏|发消息|发个消息|发一下|发给|转发|通知|提醒我|记住|记一下|记进|忘掉|搜一下|搜一搜|搜索|上网|联网|查资料|刷一下|逛一逛|启动|停止|停掉|停一下|杀掉|重启|运行|跑一下|执行|安装|更新|升级|下载|上传|创建|新建|删除|修改|编辑|写入|重跑|同步|排进|加个|刚才|上次|昨天|上周|怎么样了|天气|新闻|股价|行情|汇率|最新)/i;

const ANALYSIS_OR_MATH_INTENT_RE =
  /(?:\b(?:analyze|analysis|explain|why|how to|how do|how does|design|architect|architecture|plan|roadmap|strategy|prove|proof|derive|calculate|compute|solve|equation|algorithm|complexity|benchmark|optimize|optimization|trade[- ]?off|pros and cons|difference between|implement|implementation)\b|分析|对比|比较|评估|规划|方案|架构|设计|原理|区别|差异|利弊|优缺点|推导|证明|计算|求解|方程|微积分|矩阵|概率|算法|复杂度|翻译|总结|概括|复盘|排查|定位|修复|解决|优化|为什么|为何|怎么实现|怎么做|如何实现|如何解决|如何设计|写一篇|写一份|写一个|生成一份|起草|详细说|展开讲|同时|并且|顺便|分别|第一步|第二步)/i;

const CONTINUATION_OR_APPROVAL_INTENT_RE =
  /(?:^(?:继续|继续吧|接着|接着做|下一步|再试|再试一次|重试|确认|批准|同意|允许|拒绝|取消|算了|停|停止|好了继续|我登好了|我登录好了|登录好了|扫完了|验证好了|交还给你|搞定了|可以了继续)(?:[。！!？?~～\s]*)$|\b(?:go on|continue|proceed|keep going|next step|retry|try again|approve|approved|confirm|confirmed|cancel|abort|stop|i logged in|done logging in)\b)/i;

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
 * fast sub-second TTFT without risking under-thinking on real tasks.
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

  const trimmed = input.userQuery.trim();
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

  if (configured !== undefined && !HIGH_REASONING_EFFORT_TIERS.has(configured)) {
    return {
      isLightweight: true,
      converged: false,
      configuredEffort: configured,
      effectiveEffort: configured,
      reason: "configured_tier_not_high",
    };
  }

  const converged = configured !== undefined && HIGH_REASONING_EFFORT_TIERS.has(configured);
  return {
    isLightweight: true,
    converged,
    reasoningEffortOverride: ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT,
    ...(configured ? { configuredEffort: configured } : {}),
    ...(converged ? { effectiveEffort: ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT } : {}),
    reason: "converged_lightweight_turn",
  };
}
