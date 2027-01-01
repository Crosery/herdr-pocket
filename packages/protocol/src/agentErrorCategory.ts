const QUOTA_OR_RATE_LIMIT_NOTE_RE =
  /\b(?:quota(?:\s+limit|\s+exceeded|\s+exhausted)?|usage\s+limit|hit\s+your\s+(?:[\w-]+\s+)?limit|out\s+of\s+extra\s+usage|weekly\s+limit\s+reached|5-?hour\s+limit|rate[\s_-]?limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|insufficient[\s_-]?(?:quota|credits?|balance)|add\s+ai\s+credits|credit\s+balance\s+is\s+too\s+low|resource_exhausted|exhausted\s+your\s+capacity|429)\b|额度已?(?:耗尽|用尽|上限|超限|受限)|配额已?(?:耗尽|用尽|超限)|积分不足|余额不足|触发限流|请求频率(?:过高|超限)/i;

const RATE_LIMIT_SPECIFIC_NOTE_RE =
  /\b(?:rate[\s_-]?limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|429)\b|触发限流|请求频率(?:过高|超限)/i;

/**
 * Classifies an agent error note/message into `"quota"`, `"rate_limit"`, or generic `"error"`.
 * Shared across hostd, relay assistant, desktop, and mobile so quota/rate-limit recovery cards
 * and immediate notifications agree deterministically.
 */
export function classifyAgentErrorCategory(note?: string): "quota" | "rate_limit" | "error" {
  if (typeof note !== "string" || !note.trim()) return "error";
  if (RATE_LIMIT_SPECIFIC_NOTE_RE.test(note) && !/quota|credits?|额度|配额|余额|积分|usage\s+limit|hit\s+your\s+(?:[\w-]+\s+)?limit/i.test(note)) {
    return "rate_limit";
  }
  if (QUOTA_OR_RATE_LIMIT_NOTE_RE.test(note)) return "quota";
  return "error";
}

/** True when an agent's error note indicates quota exhaustion, credits exhaustion, or rate limiting. */
export function isQuotaOrRateLimitErrorText(note?: string): boolean {
  return classifyAgentErrorCategory(note) !== "error";
}
