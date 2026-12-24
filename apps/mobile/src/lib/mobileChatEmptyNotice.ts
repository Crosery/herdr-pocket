/**
 * Pure classification and user-facing failure formatting for Mobile conversation empty/error states.
 *
 * Ensures `session.events` timeouts, RPC/network failures, and `uniflo events cooldown` responses
 * with 0 rendered rows never fall back to a silent blank screen or misleading "no messages" copy,
 * while preserving rendered messages whenever history is already on screen.
 */

export const MAX_MOBILE_EVENTS_ERROR_SUMMARY_CHARS = 96;

export type MobileSessionEventsFailureKind = "uniflo_cooldown" | "timeout" | "rpc_error";

export interface MobileSessionEventsFailureInfo {
  kind: MobileSessionEventsFailureKind;
  isCooldown: boolean;
  summary: string;
  rawMessage: string;
  failureCount?: number;
}

export type MobileChatEmptyNoticeKind = "none" | "ended" | "cleared" | "loading" | "events_error" | "uniflo_cooldown" | "empty";

export interface MobileChatEmptyNoticeDescriptor {
  kind: MobileChatEmptyNoticeKind;
  title: string;
  detail?: string;
  retryLabel?: string;
  showTerminalAction: boolean;
  failure?: MobileSessionEventsFailureInfo;
}

export interface MobileChatEmptyNoticeInput {
  isSub: boolean;
  hasRenderedRows: boolean;
  showEndedRecovery: boolean;
  sessionCleared: boolean;
  isInitialLoading: boolean;
  isQueryError: boolean;
  queryError?: unknown;
  queryData?: unknown;
  canFetchSession: boolean;
}

const COOLDOWN_MESSAGE_RE = /\buniflo\s+events\s+cooldown\b|\bevents\s+cooldown\b/i;
const COOLDOWN_COUNT_RE = /cooldown\s*\(\s*(\d+)\s+failures?\s*\)(?:\s*:\s*(.*))?$/i;
const TIMEOUT_RE = /\btimed?\s*out\b|\btimeout\b|\bdeadline\b|\baborterror\b|\baborted\b|请求超时|超时|没有及时回应/i;
const OFFLINE_RE =
  /\boffline\b|\bdisconnect(?:ed)?\b|\beconnrefused\b|\beconnreset\b|\bfetch failed\b|\bnetwork\b|不在线|连接断开了|断开了|还没连上服务器|未连接|连接中断/i;
const HTTP_STATUS_RE = /(?:\bHTTP\s+([45]\d\d)\b|:\s*([45]\d\d)(?:\s|$))/i;

function extractHttpStatus(text: string): string | undefined {
  const m = HTTP_STATUS_RE.exec(text);
  return m?.[1] ?? m?.[2];
}

function clipSummary(text: string, max = MAX_MOBILE_EVENTS_ERROR_SUMMARY_CHARS): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function sanitizeSnippet(raw: string): string {
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
  const cleaned = firstLine
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\/v\d+\/\S+/g, "")
    .replace(/\bBearer\s+\S+/gi, "")
    .replace(/[?&]?\b(?:token|key|secret|password|auth)=\S+/gi, "")
    .replace(/(?:\/Users\/|\/home\/|C:\\Users\\|\/private\/|\/var\/|\/tmp\/)\S+/gi, "")
    .replace(/\b(?:antigravity|claude|codex|gemini|omp|pi)(?::|%3A)[A-Za-z0-9_.-]+/gi, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s:;,-]+|[\s:;,-]+$/g, "")
    .trim();
  if (!cleaned || /^uniflo$/i.test(cleaned)) return "";
  return clipSummary(cleaned);
}

function extractErrorMeta(err: unknown): { message: string; code: string; cooldownFlag: boolean } {
  if (typeof err === "string") return { message: err.trim(), code: "", cooldownFlag: false };
  if (!err || typeof err !== "object") return { message: "", code: "", cooldownFlag: false };
  const obj = err as Record<string, unknown>;
  const pickStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const message = pickStr(obj.message) || pickStr(obj.error) || pickStr(obj.reason);
  const code = pickStr(obj.code).toLowerCase();
  const status = pickStr(obj.status).toLowerCase();
  const kind = pickStr(obj.kind).toLowerCase();
  const cooldownFlag =
    obj.cooldown === true || code === "uniflo_cooldown" || code === "cooldown" || status === "cooldown" || kind === "uniflo_cooldown";
  return { message, code, cooldownFlag };
}

/** True when an error or payload denotes `uniflo events cooldown`. */
export function isMobileUnifloCooldownError(err: unknown): boolean {
  const meta = extractErrorMeta(err);
  return meta.cooldownFlag || COOLDOWN_MESSAGE_RE.test(meta.message);
}

/** Extracts a cooldown failure when a `session.events` response carries an explicit cooldown flag with 0 events. */
export function extractMobileResponseCooldownFailure(res: unknown): MobileSessionEventsFailureInfo | null {
  if (!res || typeof res !== "object") return null;
  const obj = res as { events?: unknown; cooldown?: unknown; status?: unknown; code?: unknown; error?: unknown };
  if (Array.isArray(obj.events) && obj.events.length > 0) return null;
  const isCd =
    obj.cooldown === true ||
    obj.status === "cooldown" ||
    obj.code === "uniflo_cooldown" ||
    obj.code === "cooldown" ||
    (typeof obj.error === "string" && COOLDOWN_MESSAGE_RE.test(obj.error));
  return isCd ? parseMobileSessionEventsError(obj, true) : null;
}

/** Normalizes a Mobile `session.events` error or cooldown signal into structured UI copy. */
export function parseMobileSessionEventsError(
  err: unknown,
  forceCooldown = false,
): MobileSessionEventsFailureInfo | null {
  if (err == null && !forceCooldown) return null;
  const meta = extractErrorMeta(err);
  const rawMessage = meta.message || (forceCooldown ? "uniflo events cooldown" : "");
  const isCooldown = forceCooldown || meta.cooldownFlag || COOLDOWN_MESSAGE_RE.test(rawMessage);
  if (!rawMessage && !isCooldown && !meta.code) return null;

  if (isCooldown) {
    const match = COOLDOWN_COUNT_RE.exec(rawMessage);
    const parsedCount = match?.[1] ? Number.parseInt(match[1], 10) : undefined;
    const failureCount = typeof parsedCount === "number" && Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : undefined;
    const causeRaw = match?.[2]?.trim() || "";
    const httpCode = extractHttpStatus(causeRaw);
    const causeNote = TIMEOUT_RE.test(causeRaw)
      ? "（之前请求超时）"
      : httpCode
        ? `（服务返回 HTTP ${httpCode}）`
        : OFFLINE_RE.test(causeRaw)
          ? "（本地服务连接中断）"
          : causeRaw && sanitizeSnippet(causeRaw)
            ? `（${sanitizeSnippet(causeRaw)}）`
            : "";
    const countPart = failureCount ? `连续 ${failureCount} 次失败后已进入短暂冷却` : "对话同步正处于短暂冷却";
    return {
      kind: "uniflo_cooldown",
      isCooldown: true,
      summary: `${countPart}${causeNote}，正在自动恢复，也可点下方立即重试`,
      rawMessage,
      ...(failureCount !== undefined ? { failureCount } : {}),
    };
  }

  if (meta.code === "timeout" || TIMEOUT_RE.test(rawMessage)) {
    return { kind: "timeout", isCooldown: false, summary: "拉取对话记录超时，请检查主机连接或点击重试加载", rawMessage };
  }
  const httpCode = extractHttpStatus(rawMessage);
  if (httpCode) {
    return { kind: "rpc_error", isCooldown: false, summary: `对话服务暂时返回异常（HTTP ${httpCode}），请点击重试加载`, rawMessage };
  }
  if (meta.code === "offline" || OFFLINE_RE.test(rawMessage)) {
    return { kind: "rpc_error", isCooldown: false, summary: "主机连接暂时不可用或网络中断，请稍后重试加载", rawMessage };
  }
  const snippet = sanitizeSnippet(rawMessage);
  return {
    kind: "rpc_error",
    isCooldown: false,
    summary: snippet ? `加载对话记录失败：${snippet}` : "加载对话记录失败，请点击重试加载",
    rawMessage,
  };
}

/** Classifies the empty/error/cooldown state for Mobile main & subagent chat timelines. */
export function resolveMobileChatEmptyNotice(input: MobileChatEmptyNoticeInput): MobileChatEmptyNoticeDescriptor {
  if (input.hasRenderedRows) return { kind: "none", title: "", showTerminalAction: false };
  if (!input.isSub && input.showEndedRecovery) {
    return { kind: "ended", title: "终端会话已退出，旧记录已清空", showTerminalAction: true };
  }
  if (!input.isSub && input.sessionCleared) {
    return { kind: "cleared", title: "已开启新对话", showTerminalAction: false };
  }

  const failure = input.isQueryError
    ? (parseMobileSessionEventsError(input.queryError) ?? {
        kind: "rpc_error" as const,
        isCooldown: false,
        summary: "加载对话记录失败，请点击重试加载",
        rawMessage: "",
      })
    : extractMobileResponseCooldownFailure(input.queryData);

  if (failure) {
    return failure.isCooldown
      ? { kind: "uniflo_cooldown", title: "对话同步短暂冷却中", detail: failure.summary, retryLabel: "立即重试", showTerminalAction: !input.isSub, failure }
      : { kind: "events_error", title: "加载对话失败", detail: failure.summary, retryLabel: "重试加载", showTerminalAction: !input.isSub, failure };
  }
  if (input.isInitialLoading && input.canFetchSession) {
    return { kind: "loading", title: input.isSub ? "正在接收对话…" : "正在同步对话…", showTerminalAction: false };
  }
  return input.isSub
    ? { kind: "empty", title: "还没有对话", showTerminalAction: false }
    : { kind: "none", title: "", showTerminalAction: false };
}

/** Computes the top floating connection pill while avoiding duplicate copy when a recovery card is shown. */
export function resolveMobileConnectionNote(input: {
  linkOnline: boolean;
  streamState: "connecting" | "live" | "stale" | "error";
  showEndedRecovery: boolean;
  waitingForSession: boolean;
  isQueryError: boolean;
  emptyNoticeKind: MobileChatEmptyNoticeKind;
}): string | null {
  if (!input.linkOnline && input.streamState !== "live") return "和服务器断开了，正在重连";
  if (input.showEndedRecovery) return null;
  if (input.emptyNoticeKind === "events_error" || input.emptyNoticeKind === "uniflo_cooldown") return null;
  if (input.streamState === "stale" || (input.streamState === "error" && !input.waitingForSession)) {
    return "实时更新暂时中断，正在重试";
  }
  return input.isQueryError && input.streamState !== "live" ? "对话同步失败，正在重试" : null;
}
