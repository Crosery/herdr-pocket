/**
 * Fine-grained agent error classification shared across hostd, relay, desktop, and mobile.
 *
 * Extends legacy `classifyAgentErrorCategory` (`"quota" | "rate_limit" | "error"`) with
 * `"credits"`, `"network"`, `"auth"`, and `"provider"` while keeping the legacy helper's
 * return values 100% backwards-compatible.
 */

export type AgentErrorKind =
  | "quota"
  | "rate_limit"
  | "credits"
  | "network"
  | "auth"
  | "provider"
  | "error";

const VALID_ERROR_KINDS = new Set<AgentErrorKind>([
  "quota",
  "rate_limit",
  "credits",
  "network",
  "auth",
  "provider",
  "error",
]);

const CREDITS_RE =
  /\b(?:insufficient[\s_-]?(?:credits?|balance)|credit\s+balance\s+is\s+too\s+low|out\s+of\s+(?:ai\s+)?credits|ai\s+credits\s+exhausted|add\s+ai\s+credits)\b|余额不足|积分不足|点数不足/i;

const RATE_LIMIT_RE =
  /\b(?:rate[\s_-]?limit(?:ed|_error|_exceeded|\s+exceeded|\s+reached)?|too\s+many\s+requests|429)\b|触发限流|请求频率(?:过高|超限)|请求过于频繁/i;

const QUOTA_RE =
  /\b(?:quota(?:\s+limit|\s+exceeded|\s+exhausted)?|usage\s+limit|hit\s+your\s+(?:[\w-]+\s+)?limit|out\s+of\s+extra\s+usage|weekly\s+limit\s+reached|5-?hour\s+limit|insufficient[\s_-]?quota|resource_exhausted|exhausted\s+your\s+capacity|billing_hard_limit_reached)\b|额度已?(?:耗尽|用尽|达到?上限|超限|受限)|配额已?(?:耗尽|用尽|超限)/i;

const AUTH_RE =
  /\b(?:(?:(?:api|http|rpc|provider|model)\s+error|error|status|http)\s*[:：]?\s*(?:401|403)\b|401\s+unauthorized|403\s+forbidden|unauthorized|forbidden|auth(?:entication|orization)?\s+(?:failed|error|expired|required)|(?:invalid|expired|revoked)\s+(?:api[\s_-]?key|access[\s_-]?token|auth(?:entication)?\s+token|credentials?)|(?:session|login|oauth\s+token)\s+(?:has\s+)?expired|please\s+(?:sign\s+in|log\s+in|re-?authenticate)\s+again)\b|鉴权失败|认证失败|登录(?:\/鉴权)?(?:已?过期|失效)|请重新登录|密钥已?(?:失效|过期)/i;

const NETWORK_RE =
  /\b(?:network\s+(?:issue|error)|tls\s+handshake\s+timeout|econnreset|econnrefused|etimedout|enotfound|ehostunreach|epipe|socket\s+hang\s+up|fetch\s+failed|connection\s+(?:reset|refused|closed|lost|failed|timed?\s*out|terminated)|dns\s+(?:lookup\s+)?failed|(?:unable|failed)\s+to\s+connect|stream\s+(?:disconnected|interrupted|aborted)|error\s+id\s*:)\b|网络连接(?:失败|异常|中断|超时)|网络异常|连接服务器失败/i;

const PROVIDER_RE =
  /\b(?:(?:(?:api|http|rpc|server|provider|model|upstream|gateway)\s+error|error|status|http)\s*[:：]?\s*(?:500|502|503|504|529)\b|(?:500|502|503|504|529)\s+(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|overloaded)|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|overloaded(?:_error)?|model\s+(?:is\s+)?(?:currently\s+)?(?:unavailable|not\s+available|overloaded)|currently\s+unavailable|an\s+internal\s+error\s+(?:occurred|has\s+occurred))\b|模型(?:服务)?(?:暂)?不可用|模型服务异常|服务(?:暂)?不可用|服务过载|上游服务异常/i;

/**
 * Classifies an agent error message/note into a fine-grained `AgentErrorKind`.
 * An explicit non-generic `explicitKind` takes precedence; otherwise inspects `text`.
 */
export function classifyAgentErrorKind(
  text?: string,
  explicitKind?: AgentErrorKind,
): AgentErrorKind {
  if (explicitKind && VALID_ERROR_KINDS.has(explicitKind) && explicitKind !== "error") {
    return explicitKind;
  }
  const s = typeof text === "string" ? text.trim() : "";
  if (!s) return explicitKind && VALID_ERROR_KINDS.has(explicitKind) ? explicitKind : "error";

  if (CREDITS_RE.test(s) && !QUOTA_RE.test(s)) return "credits";
  if (RATE_LIMIT_RE.test(s) && !/quota|credits?|额度|配额|余额|积分|usage\s+limit|hit\s+your\s+(?:[\w-]+\s+)?limit/i.test(s)) {
    return "rate_limit";
  }
  if (QUOTA_RE.test(s)) return "quota";
  if (CREDITS_RE.test(s)) return "credits";
  if (AUTH_RE.test(s)) return "auth";
  if (NETWORK_RE.test(s)) return "network";
  if (PROVIDER_RE.test(s)) return "provider";
  return "error";
}
