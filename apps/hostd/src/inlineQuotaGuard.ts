/**
 * Inline quota-error prose exclusions, deduplication, and `hc.false_working` hysteresis (`B-11`).
 *
 * Prevents:
 * 1. Chinese requirements/code-review/spec/conditional prose (e.g. `若额度耗尽则切换…`,
 *    `新增：…`, `quotaExceeded?: boolean`) from falsely triggering `hc.inline_quota_error`
 *    and clearing a healthy agent's `foregroundTurnActiveByAgent`.
 * 2. Volatile `rawSig` changes from re-logging the same `hc.inline_quota_error`.
 * 3. Single-frame terminal repaint flickers (`isFalseWork=false`) from resetting
 *    `falseWorkingNotedByAgent` and spamming 25k+ duplicate `hc.false_working` events.
 */
import type { ScreenInlineQuotaError } from "./hc.ts";

/**
 * Consecutive non-false-working screen scans required before clearing the `hc.false_working`
 * noted-suppression latch. Eliminates single-frame terminal repaint flicker without wall-clock guessing.
 */
export const FALSE_WORKING_CLEAR_CONFIRM_FRAMES = 3;

/**
 * Prose / documentation / conditional / code-review patterns that disqualify a line from being
 * treated as a real CLI quota/rate-limit error when no explicit leading CLI error marker is present.
 */
export const INLINE_QUOTA_DISCUSSION_PROSE_RE =
  /(?:检测|修复|测试|回归|单测|用例|断言|示例|文档|排查|根因|拦截|误判|误杀|误清|复现|时服务端|时服务器|时接口|时客户端|会返回\s*429|返回\s*429|状态码\s*429|表示|意味着|意思是|指的是|通常|一般会|建议(?:增加|使用|加入|加上|采用|实现|做)|指数退避|退避重试|限流策略|重试策略|降级策略|兜底策略|如何处理|怎么处理|避免触发|防止触发|例如|比如|举例|说明|字段定义|代码评审|需求文档|设计文档|触发条件|判定条件|去重|脱敏|上报|告警|(?:当|如果|若|假如|一旦|如遇|遇到|出现).{0,12}(?:超限|耗尽|用尽|限流|频繁|余额不足|积分不足|点数不足)|\b(?:detect|detector|test|assert|fixture|mock|regex|regexp|repro|regression|handling|guard|parse|means|indicates|represents|signifies|refers\s+to|occurs\s+when|happens\s+when|is\s+used\s+(?:for|to)|is\s+returned\s+(?:when|if|by)|is\s+a\s+standard|responses?\s+(?:should|can|will|may|must)|errors?\s+(?:should|can|will|may|must)|should\s+(?:trigger|retry|handle|use|return|implement|backoff|fall\s*back)|recommend(?:ed|s)?|exponential\s+backoff|backoff\s+retry|retry\s+strategy|how\s+to\s+handle|for\s+example|e\.g\.|such\s+as|when\s+(?:a|the)\s+(?:client|server|user|api)|client\s+sent\s+too\s+many|(?:server|api)\s+returns?|status\s+code\s+429|in\s+general|typically|usually|best\s+practice|for\s+rate\s+limiting)\b)/i;

/** Leading spec, changelog, review, or log-summary headings that describe behavior rather than live errors. */
const INLINE_QUOTA_SPEC_HEADING_RE =
  /^(?:(?:新增|修复|优化|调整|修改|改动|需求|评审|设计|方案|日志|备注|注意|提示|背景|原因|结论|待办|规则|策略|逻辑|场景|边界|说明|案例|总结|TODO|FIXME|NOTE|PRD|Spec|Review|Changelog)\s*[:：]|>\s+)/i;

/** TypeScript / JSON schema / interface field definitions (e.g. `quotaExceeded?: boolean`, `rateLimit?: number`). */
const INLINE_QUOTA_FIELD_DEF_RE =
  /(?:^|[\s{,(])(?:readonly\s+)?[A-Za-z_$][\w$]*\?\s*:\s*[A-Za-z_[\]{}|"'`<]/;

/** Extra Unicode/CJK quote pairs (on top of ASCII quotes/backticks) that indicate cited/quoted text. */
const EXTRA_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["“", "”"],
  ["‘", "’"],
  ["【", "】"],
  ["《", "》"],
];

export function isMatchEnclosedInExtendedQuotes(line: string, matchStart: number, matchLen: number): boolean {
  const before = line.slice(0, matchStart);
  const after = line.slice(matchStart + matchLen);
  for (const [open, close] of EXTRA_QUOTE_PAIRS) {
    const lastOpen = before.lastIndexOf(open);
    const lastClose = before.lastIndexOf(close);
    if (lastOpen > lastClose && after.includes(close)) return true;
  }
  return false;
}

/**
 * Returns `true` when `line` is discussion/spec/review/schema prose rather than an active CLI quota error.
 * Explicit CLI error markers (`▲`, `Error:`, structured API JSON) remain exempt unless the match itself
 * is enclosed inside quotes/backticks.
 */
export function isInlineQuotaDiscussionOrSpecLine(
  line: string,
  matchStart: number,
  matchLen: number,
  hasExplicitErrorMarker: boolean,
): boolean {
  if (isMatchEnclosedInExtendedQuotes(line, matchStart, matchLen)) return true;
  if (hasExplicitErrorMarker) return false;
  if (INLINE_QUOTA_SPEC_HEADING_RE.test(line)) return true;
  if (INLINE_QUOTA_FIELD_DEF_RE.test(line)) return true;
  if (INLINE_QUOTA_DISCUSSION_PROSE_RE.test(line)) return true;
  return false;
}

/**
 * Deduplicates `hc.inline_quota_error` notifications strictly by semantic `(kind, statusNote)`
 * rather than volatile `rawSig` so spinner/clock/status_ms changes never re-emit duplicate warnings.
 */
export function isSameInlineQuotaError(
  prev: ScreenInlineQuotaError | undefined,
  next: ScreenInlineQuotaError,
): boolean {
  return Boolean(prev && prev.kind === next.kind && prev.statusNote === next.statusNote);
}

interface FalseWorkingEntry {
  notedTarget: string;
  consecutiveClearFrames: number;
}

/**
 * Deterministic frame-count hysteresis for `hc.false_working` logging.
 * Once a false-working demotion has been noted for `(agentKey, demotedTarget)`, it stays suppressed
 * across transient single-frame flickers until `confirmClearFrames` consecutive scans confirm
 * real working state (or an immediate state transition such as foreground turn start / status change).
 */
export class FalseWorkingHysteresis {
  private readonly state = new Map<string, FalseWorkingEntry>();
  private readonly confirmClearFrames: number;

  constructor(confirmClearFrames = FALSE_WORKING_CLEAR_CONFIRM_FRAMES) {
    this.confirmClearFrames = Math.max(1, Math.floor(confirmClearFrames));
  }

  /** Records a confirmed `isFalseWork=true` frame; returns `true` only when a fresh note should be emitted. */
  recordFalseWorking(agentKey: string, demotedTarget: string): boolean {
    const prev = this.state.get(agentKey);
    if (prev && prev.notedTarget === demotedTarget) {
      prev.consecutiveClearFrames = 0;
      return false;
    }
    this.state.set(agentKey, { notedTarget: demotedTarget, consecutiveClearFrames: 0 });
    return true;
  }

  /** Records an `isFalseWork=false` scan frame; clears noted state only after `confirmClearFrames` consecutive frames. */
  recordNotFalseWorking(agentKey: string): boolean {
    const prev = this.state.get(agentKey);
    if (!prev) return false;
    prev.consecutiveClearFrames += 1;
    if (prev.consecutiveClearFrames >= this.confirmClearFrames) {
      this.state.delete(agentKey);
      return true;
    }
    return false;
  }

  /** Immediately clears suppression on deterministic transitions (foreground turn start, status exit, inline quota error, agent exit). */
  clear(agentKey: string): void {
    this.state.delete(agentKey);
  }

  prune(liveKeys: ReadonlySet<string>): void {
    for (const key of this.state.keys()) {
      if (!liveKeys.has(key)) this.state.delete(key);
    }
  }

  has(agentKey: string): boolean {
    return this.state.has(agentKey);
  }
}
