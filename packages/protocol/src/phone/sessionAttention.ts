/**
 * The session inbox is a projection, not the assistant's global count. This module is
 * also used by the small-screen web shell; keep it free of client/runtime dependencies.
 */
import type { Agent } from "../agentIdentity.ts";
import type { AssistantItem } from "../assistantMessages.ts";
import type { NeedsYouItem } from "../botCollaboration.ts";

export interface SessionPreviewOptions {
  readonly errored?: boolean;
  readonly completed?: boolean;
}

const RAW_JSON_START_RE = /^\s*(?:\{\s*(?:\\?["']|$)|\[\s*(?:\{|"))/;
const ERROR_PREFIX_JSON_RE =
  /^\s*(?:失败|错误|报错|异常|请求失败|调用失败|error|failed|exception|http\s*[45]\d\d)\s*[:：\-—]?\s*(?:\{\s*(?:\\?["']|$)|\[\s*\{)/i;
const JSON_ERROR_FIELD_RE = /\\?"(?:error|err|fault|exception|status_?code)\\?"\s*:/i;
const JSON_ERROR_TYPE_RE = /\\?"type\\?"\s*:\s*\\?"[^"\\]*error[^"\\]*\\?"/i;
const JSON_ERROR_STATUS_RE = /\\?"(?:status|code)\\?"\s*:\s*(?:4\d\d|5\d\d)\b/i;

function extractReadableJsonSummary(parsed: unknown): string {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
  const rec = parsed as Record<string, unknown>;
  for (const key of ["summary", "title", "text", "reply", "answer", "message", "content"]) {
    const val = rec[key];
    if (typeof val === "string") {
      const clean = val.trim();
      if (clean && !RAW_JSON_START_RE.test(clean)) return clean;
    }
  }
  return "";
}

function classifyTransportErrorJson(text: string): string | null {
  if (/rate[_ -]?limit|too many requests|\b429\b/i.test(text)) return "请求过于频繁，请稍后再试";
  if (/quota|insufficient[_ -]?(?:balance|credits)|额度不足/i.test(text)) return "可用额度不足，请检查账户";
  if (/unauthori[sz]ed|authentication|invalid[_ -]?(?:api[_ -]?)?key|\b401\b/i.test(text)) return "登录已失效，请重新连接";
  if (/forbidden|permission[_ -]?denied|\b403\b/i.test(text)) return "没有操作权限，请检查授权";
  if (/timed?[_ -]?out|network|ECONN|连接失败|超时/i.test(text)) return "连接失败，请检查网络后重试";
  if (/unavailable|overloaded|\b50[0234]\b/i.test(text)) return "服务暂时不可用，请稍后重试";
  return null;
}

export function sessionPreview(raw?: string | null, opts?: SessionPreviewOptions): string {
  const text = raw?.trim() ?? "";
  if (!text) return "";
  // Preview buffers can end in the middle of a key, or contain a prefixed/nested error.
  // Never rewrite normal prose mentioning JSON/code snippets into a fake error alarm.
  const isRawJsonDump = RAW_JSON_START_RE.test(text);
  const isPrefixedErrorJson = !isRawJsonDump && ERROR_PREFIX_JSON_RE.test(text);
  if (!isRawJsonDump && !isPrefixedErrorJson) return text;

  const isHealthyCompleted = Boolean(opts?.completed && !opts?.errored);
  if (isRawJsonDump) {
    try {
      const parsed: unknown = JSON.parse(text);
      const hasErrorShape =
        JSON_ERROR_FIELD_RE.test(text) ||
        JSON_ERROR_TYPE_RE.test(text) ||
        JSON_ERROR_STATUS_RE.test(text);
      if (!hasErrorShape && !opts?.errored) {
        const classified = !isHealthyCompleted ? classifyTransportErrorJson(text) : null;
        if (classified) return classified;
        return extractReadableJsonSummary(parsed);
      }
    } catch {
      // Truncated or escaped JSON fragment — fall through to classification below.
    }
  }

  // Healthy completed sessions must never surface fabricated transport-error fallback copy.
  if (isHealthyCompleted) return "";

  return classifyTransportErrorJson(text) ?? "会话遇到问题，请打开查看详情";
}

export function matchingNotice(items: readonly AssistantItem[], row: NeedsYouItem) {
  return row.source === "schedule" && row.itemId
    ? items.find(item => item.id === row.itemId && item.notice?.kind === "reminder")
    : undefined;
}

export function incidentForReview(items: readonly AssistantItem[], row: NeedsYouItem): string | undefined {
  const item = matchingNotice(items, row);
  return item?.notice?.incidentKey || item?.incidentKey || item?.notice?.dedupKey || item?.notice?.id;
}

/** A broadcast can supersede a slow overview response, even before the next HTTP refresh. */
export function pendingSchedule(row: NeedsYouItem, timeline: readonly AssistantItem[]): boolean {
  if (row.source !== "schedule") return false;
  for (let i = timeline.length - 1; i >= 0; i--) {
    const item = timeline[i]!;
    const notice = item.notice;
    if (notice?.kind !== "reminder") continue;
    if (item.id !== row.itemId && (!notice.taskId || `schedule:${notice.taskId}` !== row.id)) continue;
    if (item.id !== row.itemId) return false;
    const tier = item.triageTier ?? notice.triageTier;
    const verdict = notice.verdict;
    if (item.acknowledged || notice.acknowledged || tier === 0) return false;
    if (verdict === "ok" || verdict === "running" || verdict === "progress") return false;
    return !!(verdict || notice.urgent || tier === 2 || notice.actions?.length || item.actions?.length);
  }
  return true;
}

export function sessionExtras<T extends NeedsYouItem>(
  candidates: readonly T[],
  agents: readonly Agent[],
  blocked: readonly Agent[],
  timeline: readonly AssistantItem[],
  hostFilter?: string | null,
): T[] {
  if (!candidates.length) return [];
  const byKey = new Map(agents.map(a => [a.key, a]));
  const blockedKeys = new Set(blocked.map(a => a.key));
  const seen = new Map<string, T>();
  for (const row of candidates) {
    const agent = row.agentKey ? byKey.get(row.agentKey) : undefined;
    const bound = agent && !agent.isShell && !agent.dormant && !agent.exitedToShell &&
      (!row.deviceId || row.deviceId === agent.deviceId);
    if (hostFilter && (row.deviceId ?? agent?.deviceId) !== hostFilter) continue;
    if (row.source === "schedule") {
      if (!bound || !pendingSchedule(row, timeline)) continue;
    } else if (row.source === "agent_blocked") {
      if (!bound || blockedKeys.has(agent.key)) continue;
      if (agent.status !== "blocked" && !agent.interaction && !agent.statusKind && !agent.errored) continue;
    } else if (row.source === "approval") {
      // Creation / resume requests can concern a computer without having an agent key yet.
      const item = timeline.find(it => it.id === row.itemId);
      if (item?.action && item.action.state !== "pending") continue;
      if (!bound && !row.deviceId && (!item?.action || item.action.kind === "safety_boundary")) continue;
    } else if (row.source === "bot_decision" || row.source === "handoff") {
      if (!bound && !row.deviceId) continue;
    }
    seen.set(row.id, row);
  }
  return [...seen.values()].sort((a, b) =>
    Number(a.urgency !== "now") - Number(b.urgency !== "now") || b.createdAt - a.createdAt);
}
