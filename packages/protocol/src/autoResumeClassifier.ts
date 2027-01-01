import type { AgentErrorKind } from "./agentErrorKind.ts";
import type { ConvEvent } from "./eventOrder.ts";

/** Base backoff delay (ms) before automatically sending a continuation turn after a transient error. */
export const AUTO_RESUME_BASE_DELAY_MS = 4_000;
/** Upper bound (ms) for exponential auto-resume backoff. */
export const AUTO_RESUME_MAX_DELAY_MS = 30_000;
/** Maximum consecutive auto-resume attempts per unbroken error streak before yielding to the user. */
export const AUTO_RESUME_MAX_RETRIES = 3;
/** Default continuation prompt injected when auto-resume triggers. */
export const AUTO_RESUME_PROMPT = "刚才遇到了临时错误中断，请接着之前的进度继续执行。";

/** Non-error system event subtypes that represent normal lifecycle/collaboration notifications. */
const NON_ERROR_SYSTEM_SUBTYPES = new Set([
  "peer",
  "compact",
  "model_switch",
  "command_output",
  "swarm",
  "board",
]);

/** Normal swarm/board wake and wait notices that must never be mistaken for transient failures. */
const NON_ERROR_SYSTEM_CONTENT_RE =
  /\[swarm\]|\[board\]|Waiting for any message posted after #|Waiting for a message that calls on you/i;

/** Tool result prose emitted by intentional `swarm_wait` parking even when tool name is omitted. */
const SWARM_WAIT_OUTPUT_RE =
  /Waiting for any message posted after #|Waiting for a message that calls on you/i;

/** Permanent auth/billing/quota/user-cancel errors that MUST NEVER trigger automatic retry. */
const PERMANENT_ERROR_RE =
  /(?:(?:http(?:\/\d(?:\.\d)?)?|status(?:[_\s-]?code)?|error(?:\s+code)?|err|code)["']?\s*[:=\/\s-(]\s*(?:401|403)\b|\b(?:401|403)\s*[:：-]?\s*(?:unauthorized|forbidden|auth|denied)\b|\b(?:unauthorized|forbidden|invalid[_\s-]?api[_\s-]?key|invalid[_\s-]?key|authentication[_\s-]?failed|auth[_\s-]?failed|insufficient[_\s-]?(?:quota|credits?|balance)|quota[_\s-]?(?:exhausted|exceeded|limit)|resource[_\s-]?exhausted|out[_\s-]?of[_\s-]?(?:quota|credits|extra\s+usage)|usage[_\s-]?limit|billing(?:[_\s-]?hard[_\s-]?limit(?:[_\s-]?reached)?)?|payment[_\s-]?required|permission[_\s-]?denied|access[_\s-]?denied|invalid[_\s-]?model|model[_\s-]?not[_\s-]?found|context[_\s-]?length[_\s-]?exceeded|cancelled by user|canceled by user|aborted by user)\b)|无效的?\s*(?:api\s*)?key|无效密钥|密钥无效|认证失败|鉴权失败|余额不足|积分不足|额度(?:已)?(?:耗尽|用尽|用完|不足|超限|达到上限)|配额(?:已)?(?:耗尽|用尽|超限)|权限不足|用户(?:已)?取消/i;

/**
 * Contextual transient HTTP status code matchers (429 / 500 / 502 / 503 / 504 / 529).
 * Bare numbers such as `#500`, `#504`, `500ms`, or `504 tokens` are strictly excluded.
 */
const TRANSIENT_HTTP_STATUS_PREFIX_RE =
  /(?:(?:http(?:\/\d(?:\.\d)?)?|status(?:[_\s-]?code)?|response(?:\s+status)?|error(?:\s+code)?|err(?:or)?|code|upstream|gateway|server|api|provider)["']?\s*[:=\/\s-(]\s*|failed\s+with\s+(?:status\s+|code\s+)?|returned\s+(?:status\s+|code\s+)?)(?:429|500|502|503|504|529)\b(?!\s*(?:ms|s|sec|secs|seconds?|min|mins|kb|mb|gb|bytes?|tokens?|lines?|chars?|items?|files?|steps?|px|em|rem|%)\b)/i;

const TRANSIENT_HTTP_STATUS_REASON_RE =
  /(?<!#)\b(?:429\s*[:：-]?\s*(?:too\s+many\s+requests|rate[\s_-]?limit(?:ed|s|_exceeded)?)|500\s*[:：-]?\s*(?:internal\s+server\s+error|server\s+error|internal\s+error)|502\s*[:：-]?\s*(?:bad\s+gateway|gateway\s+error)|503\s*[:：-]?\s*(?:service\s+unavailable|temporarily\s+unavailable|overloaded|unavailable)|504\s*[:：-]?\s*(?:gateway\s+time-?out|timeout)|529\s*[:：-]?\s*(?:overloaded|site\s+overloaded|too\s+many\s+requests|service\s+overloaded))\b/i;

/** Recoverable transient network / rate-limit / upstream-overload phrases eligible for auto-resume. */
const TRANSIENT_ERROR_PHRASE_RE =
  /\b(?:rate[_\s-]?limit(?:ed|_error|_exceeded)?|too many requests|overloaded(?:_error)?|service unavailable|temporarily unavailable|bad gateway|gateway time-?out|internal server error|econnreset|econnrefused|etimedout|epipe|enotfound|ehostunreach|eai_again|socket hang up|stream (?:disconnected|closed|ended unexpectedly|interrupted|aborted|error)|network (?:error|issue)|fetch failed|connection (?:reset|closed|lost|timed?\s*out|terminated|refused)|request timed?\s*out|upstream error|tls handshake timeout)\b|临时错误|网络(?:错误|波动|中断|异常|超时)|连接(?:中断|超时|重置|断开|失败)|请求超时|服务(?:繁忙|不可用|过载|异常)|限流|流中断/i;

/** Agent error kinds that represent non-recoverable auth/billing/quota exhaustion states. */
const PERMANENT_AGENT_ERROR_KINDS = new Set<AgentErrorKind>(["auth", "credits", "quota"]);

/** Returns true when an `AgentErrorKind` must never be retried by transient auto-resume. */
export function isPermanentAgentErrorKind(kind?: AgentErrorKind): boolean {
  return Boolean(kind && PERMANENT_AGENT_ERROR_KINDS.has(kind));
}

/** Returns true when text matches a permanent auth/billing/quota/user-cancel failure. */
export function isPermanentErrorText(text: string): boolean {
  const clean = text.trim();
  return Boolean(clean && PERMANENT_ERROR_RE.test(clean));
}

/**
 * Classifies whether an error message represents a recoverable transient failure.
 * Permanent auth/billing/quota/cancel patterns always win and return `false`.
 * Bare status numbers (`#500`, `#504`, `500ms`, `504 tokens`) never match.
 */
export function isRecoverableTransientErrorText(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (PERMANENT_ERROR_RE.test(clean)) return false;
  return (
    TRANSIENT_HTTP_STATUS_PREFIX_RE.test(clean) ||
    TRANSIENT_HTTP_STATUS_REASON_RE.test(clean) ||
    TRANSIENT_ERROR_PHRASE_RE.test(clean)
  );
}

/** Returns true when a tool name corresponds to intentional `swarm_wait` parking. */
export function isSwarmWaitToolName(name?: string): boolean {
  if (!name) return false;
  const tail = name.trim().split(/[:/.]|__/).pop() ?? "";
  return /^swarm[_-]?wait$/i.test(tail);
}

/** Returns true when a tool result output text represents normal `swarm_wait` parking. */
export function isSwarmWaitOutputText(output?: string): boolean {
  return Boolean(output && SWARM_WAIT_OUTPUT_RE.test(output));
}

/** Returns true when a `system` conversation event is a non-error lifecycle/board notification. */
export function isNonErrorSystemEvent(ev: ConvEvent): boolean {
  if (ev.kind !== "system") return false;
  const subtype = typeof ev.subtype === "string" ? ev.subtype.trim().toLowerCase() : "";
  if (subtype && NON_ERROR_SYSTEM_SUBTYPES.has(subtype)) return true;
  const txt = `${ev.summary ?? ""} ${ev.text ?? ""}`.trim();
  return Boolean(txt && NON_ERROR_SYSTEM_CONTENT_RE.test(txt));
}

/** Deterministic exponential backoff delay (`4s -> 8s -> 16s`, capped at `30s`). */
export function computeAutoResumeDelayMs(attemptIndex: number): number {
  const safe = Math.max(0, Math.floor(attemptIndex));
  return Math.min(AUTO_RESUME_MAX_DELAY_MS, AUTO_RESUME_BASE_DELAY_MS * 2 ** safe);
}

export interface AutoResumeCandidate {
  /** Stable deterministic event ID of the transient error (structural watermark; zero magic time windows). */
  errorId: string;
  /** Short 1-line summary shown in UI banners and daemon logs. */
  summary: string;
}

function summarizeError(raw: string): string {
  return (raw || "临时错误").replace(/\s+/g, " ").trim().slice(0, 48);
}

function collectTurnToolCallNames(events: readonly ConvEvent[]): Map<string, string> {
  const names = new Map<string, string>();
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind === "user_message" && !ev.synthetic) break;
    if (ev.kind === "tool_call" && ev.call_id && ev.name) {
      names.set(ev.call_id, ev.name);
    }
  }
  return names;
}

/**
 * Inspects the tail of the latest turn (strictly after the last human `user_message`) to determine
 * whether the turn ended in an intentional `swarm_wait` park.
 */
export function isTurnParkedInSwarmWait(events: readonly ConvEvent[]): boolean {
  if (!events.length) return false;
  const callNames = collectTurnToolCallNames(events);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind === "user_message" && !ev.synthetic) return false;
    if (ev.kind === "turn_end" || ev.kind === "usage" || ev.kind === "reasoning") continue;
    if (ev.kind === "system" && isNonErrorSystemEvent(ev)) continue;
    if (ev.kind === "tool_call") return isSwarmWaitToolName(ev.name);
    if (ev.kind === "tool_result") {
      if (ev.is_error) return false;
      const resolvedName = ev.name ?? (ev.call_id ? callNames.get(ev.call_id) : undefined);
      return isSwarmWaitToolName(resolvedName) || isSwarmWaitOutputText(ev.output);
    }
    return false;
  }
  return false;
}

/**
 * Inspects the tail of the latest turn to determine whether it ended in a permanent
 * auth/billing/quota/user-cancel failure (used to veto screen-level transient fallbacks).
 */
export function isTurnEndedInPermanentError(events: readonly ConvEvent[]): boolean {
  if (!events.length) return false;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind === "user_message" && !ev.synthetic) return false;
    if (ev.kind === "turn_end" || ev.kind === "usage" || ev.kind === "reasoning") continue;
    if (ev.kind === "system") {
      if (isNonErrorSystemEvent(ev)) continue;
      return isPermanentErrorText(`${ev.summary ?? ""} ${ev.text ?? ""}`);
    }
    if (ev.kind === "tool_result") {
      return Boolean(ev.is_error && typeof ev.output === "string" && isPermanentErrorText(ev.output));
    }
    if (ev.kind === "assistant_message" && ev.text.trim()) {
      const trimmed = ev.text.trim();
      return trimmed.length <= 320 && isPermanentErrorText(trimmed);
    }
    return false;
  }
  return false;
}

/**
 * Inspects the tail of the latest turn (strictly after the last human `user_message`) to determine
 * whether the turn ended in a recoverable transient error that has not yet been resumed.
 */
export function detectAutoResumeCandidate(
  events: readonly ConvEvent[],
  lastResumedErrorId: string | null,
): AutoResumeCandidate | null {
  if (!events.length) return null;

  const callNames = collectTurnToolCallNames(events);
  let seenSubstantiveReply = false;

  // Walk backward strictly inside the most recent human turn.
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind === "user_message" && !ev.synthetic) {
      break;
    }
    if (ev.kind === "tool_call") {
      if (isSwarmWaitToolName(ev.name)) return null;
      continue;
    }
    if (ev.kind === "tool_result") {
      const resolvedName = ev.name ?? (ev.call_id ? callNames.get(ev.call_id) : undefined);
      if (!ev.is_error) {
        if (isSwarmWaitToolName(resolvedName) || isSwarmWaitOutputText(ev.output)) {
          return null;
        }
        continue;
      }
      if (!seenSubstantiveReply && typeof ev.output === "string") {
        if (isPermanentErrorText(ev.output)) return null;
        if (isRecoverableTransientErrorText(ev.output)) {
          if (ev.id === lastResumedErrorId) return null;
          return { errorId: ev.id, summary: summarizeError(ev.output) };
        }
      }
      continue;
    }
    if (ev.kind === "system") {
      if (isNonErrorSystemEvent(ev)) continue;
      const txt = `${ev.summary ?? ""} ${ev.text ?? ""}`.trim();
      if (!seenSubstantiveReply) {
        if (isPermanentErrorText(txt)) return null;
        if (isRecoverableTransientErrorText(txt)) {
          if (ev.id === lastResumedErrorId) return null;
          return { errorId: ev.id, summary: summarizeError(ev.summary || ev.text || "临时错误") };
        }
      }
      continue;
    }
    if (ev.kind === "assistant_message" && ev.text.trim()) {
      const trimmed = ev.text.trim();
      if (!seenSubstantiveReply && trimmed.length <= 320) {
        if (isPermanentErrorText(trimmed)) return null;
        if (isRecoverableTransientErrorText(trimmed)) {
          if (ev.id === lastResumedErrorId) return null;
          return { errorId: ev.id, summary: summarizeError(trimmed) };
        }
      }
      seenSubstantiveReply = true;
    }
  }
  return null;
}
