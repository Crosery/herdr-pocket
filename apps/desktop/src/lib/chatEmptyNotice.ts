/**
 * Pure classification and user-facing failure formatting for conversation empty/error states.
 *
 * Ensures transient `session.events` timeouts, RPC/network failures, and `uniflo events cooldown`
 * responses with 0 rendered rows never misreport `"暂无消息"`, while preserving rendered messages
 * whenever history is already on screen.
 */
import {
  classifyChatEmptyNotice,
  isLiveBusyAgent,
  type ChatEmptyNoticeInput,
  type ChatEmptyNoticeKind,
} from "./sessionEventsCache.ts";

export const MAX_EVENTS_ERROR_SUMMARY_CHARS = 96;

export type SessionEventsFailureKind = "uniflo_cooldown" | "timeout" | "rpc_error";

export interface SessionEventsFailureInfo {
  kind: SessionEventsFailureKind;
  isCooldown: boolean;
  summary: string;
  rawMessage: string;
  failureCount?: number;
}

export type ExtendedChatEmptyNoticeKind =
  | ChatEmptyNoticeKind
  | "events_error"
  | "uniflo_cooldown";

export interface ChatEmptyNoticeDescriptor {
  kind: ExtendedChatEmptyNoticeKind;
  title: string;
  detail?: string;
  retryLabel?: string;
  showTerminalAction: boolean;
  failure?: SessionEventsFailureInfo;
}

export interface ChatEmptyNoticeResolveInput extends ChatEmptyNoticeInput {
  eventsError?: SessionEventsFailureInfo | unknown | null;
  eventsCooldown?: boolean;
}

export interface SessionEventsRetryToken {
  seq: number;
  agentKey: string;
  subKey: string | undefined;
}

export interface SessionEventsRetryGuard {
  begin: (agentKey: string, subKey: string | undefined) => SessionEventsRetryToken;
  invalidate: () => number;
  isCurrent: (token: SessionEventsRetryToken, currentAgentKey: string, currentSubKey: string | undefined) => boolean;
  isCurrentSeq: (seq: number) => boolean;
}

/** Monotonic sequence + scope ownership guard preventing cross-session/subagent retry races. */
export function createSessionEventsRetryGuard(): SessionEventsRetryGuard {
  let seq = 0;
  return {
    begin: (agentKey, subKey) => ({ seq: ++seq, agentKey, subKey }),
    invalidate: () => ++seq,
    isCurrent: (token, currentAgentKey, currentSubKey) =>
      token.seq === seq && token.agentKey === currentAgentKey && token.subKey === currentSubKey,
    isCurrentSeq: (candidateSeq) => candidateSeq === seq,
  };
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

function clipSummary(text: string, max = MAX_EVENTS_ERROR_SUMMARY_CHARS): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function sanitizeDiagnosticSnippet(raw: string): string {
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

function isParsedFailure(value: unknown): value is SessionEventsFailureInfo {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<SessionEventsFailureInfo>;
  return (
    (v.kind === "uniflo_cooldown" || v.kind === "timeout" || v.kind === "rpc_error") &&
    typeof v.isCooldown === "boolean" &&
    typeof v.summary === "string" &&
    typeof v.rawMessage === "string"
  );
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
    obj.cooldown === true ||
    code === "uniflo_cooldown" ||
    code === "cooldown" ||
    status === "cooldown" ||
    kind === "uniflo_cooldown";
  return { message, code, cooldownFlag };
}

/** True when an error or payload denotes `uniflo events cooldown`. */
export function isUnifloEventsCooldownError(err: unknown): boolean {
  if (isParsedFailure(err)) return err.isCooldown;
  const meta = extractErrorMeta(err);
  return meta.cooldownFlag || COOLDOWN_MESSAGE_RE.test(meta.message);
}

/** Extracts a cooldown failure when a `session.events` response carries an explicit server cooldown flag with 0 events. */
export function extractResponseCooldownFailure(res: unknown): SessionEventsFailureInfo | null {
  if (!res || typeof res !== "object") return null;
  const obj = res as { events?: unknown; cooldown?: unknown; status?: unknown; code?: unknown; error?: unknown };
  if (Array.isArray(obj.events) && obj.events.length > 0) return null;
  const isCd =
    obj.cooldown === true ||
    obj.status === "cooldown" ||
    obj.code === "uniflo_cooldown" ||
    obj.code === "cooldown" ||
    (typeof obj.error === "string" && COOLDOWN_MESSAGE_RE.test(obj.error));
  return isCd ? parseSessionEventsError(obj, true) : null;
}

/** Normalizes any `session.events` error or cooldown signal into structured UI copy. */
export function parseSessionEventsError(err: unknown, forceCooldown = false): SessionEventsFailureInfo | null {
  if (isParsedFailure(err)) {
    return forceCooldown && !err.isCooldown ? { ...err, kind: "uniflo_cooldown", isCooldown: true } : err;
  }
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
    const causeHttp = extractHttpStatus(causeRaw);
    const causeNote = TIMEOUT_RE.test(causeRaw)
      ? "（之前请求超时）"
      : causeHttp
        ? `（服务返回 HTTP ${causeHttp}）`
        : OFFLINE_RE.test(causeRaw)
          ? "（本地服务连接中断）"
          : causeRaw && sanitizeDiagnosticSnippet(causeRaw)
            ? `（${sanitizeDiagnosticSnippet(causeRaw)}）`
            : "";
    const countPart = failureCount ? `连续 ${failureCount} 次失败后已进入短暂冷却` : "对话同步正处于短暂冷却";
    return {
      kind: "uniflo_cooldown",
      isCooldown: true,
      summary: `${countPart}${causeNote}，正在自动恢复，也可点击立即重试`,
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
  const snippet = sanitizeDiagnosticSnippet(rawMessage);
  return {
    kind: "rpc_error",
    isCooldown: false,
    summary: snippet ? `加载对话记录失败：${snippet}` : "加载对话记录失败，请点击重试加载",
    rawMessage,
  };
}

/** Classifies the empty-state descriptor for Desktop conversation timelines. */
export function resolveChatEmptyNoticeState(input: ChatEmptyNoticeResolveInput): ChatEmptyNoticeDescriptor {
  if (input.hasAnyRenderedRows) return { kind: "none", title: "", showTerminalAction: false };
  const isShell = input.isShell ?? input.isPlainShellChat;
  const liveBusy = isLiveBusyAgent({ exitedToShell: input.exitedToShell, isShell, agentStatus: input.agentStatus });
  if (!input.activeSub && ((input.sessionEnded && !liveBusy) || (input.exitedToShell && !input.sessionKey))) {
    return { kind: "session_ended", title: "终端会话已退出", showTerminalAction: true };
  }

  const failure = parseSessionEventsError(input.eventsError, Boolean(input.eventsCooldown));
  if (failure) {
    if (input.isInitialLoading) return { kind: "loading_history", title: "同步对话…", showTerminalAction: false };
    const unbound = !input.activeSub && !input.isPlainShellChat && !isShell && !input.sessionKey;
    if (unbound && input.hostSources?.length && !input.hostSources.includes("uniflo")) {
      return { kind: "uniflo_offline", title: "Uniflo 离线", showTerminalAction: true };
    }
    return failure.isCooldown
      ? { kind: "uniflo_cooldown", title: "对话同步短暂冷却中", detail: failure.summary, retryLabel: "立即重试", showTerminalAction: true, failure }
      : { kind: "events_error", title: "加载对话失败", detail: failure.summary, retryLabel: "重试加载", showTerminalAction: true, failure };
  }

  const baseKind = classifyChatEmptyNotice(input);
  switch (baseKind) {
    case "none": return { kind: "none", title: "", showTerminalAction: false };
    case "binding_session":
    case "loading_history": return { kind: baseKind, title: "同步对话…", showTerminalAction: false };
    case "empty": return { kind: "empty", title: "暂无消息", showTerminalAction: false };
    case "uniflo_offline": return { kind: "uniflo_offline", title: "Uniflo 离线", showTerminalAction: true };
    case "session_ended": return { kind: "session_ended", title: "终端会话已退出", showTerminalAction: true };
    case "session_unbound": return { kind: "session_unbound", title: "对话未同步", retryLabel: "重试关联", showTerminalAction: true };
  }
}
