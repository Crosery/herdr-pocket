import type { ConvEvent } from "@herdr-pocket/protocol";
import { createStore } from "./store.ts";

/** Base backoff delay (ms) before automatically sending a continuation turn after a transient error. */
export const AUTO_RESUME_BASE_DELAY_MS = 4_000;
/** Upper bound (ms) for exponential auto-resume backoff. */
export const AUTO_RESUME_MAX_DELAY_MS = 30_000;
/** Maximum consecutive auto-resume attempts per unbroken error streak before yielding to the user. */
export const AUTO_RESUME_MAX_RETRIES = 3;
/** Default continuation prompt injected when auto-resume triggers. */
export const AUTO_RESUME_PROMPT = "刚才遇到了临时错误中断，请接着之前的进度继续执行。";

const STORAGE_KEY = "herdr-pocket-auto-resume-v1";
const DEFAULT_ENABLED_STORAGE_KEY = "herdr-pocket-auto-resume-default-v1";
const WAKE_SLEEPING_STORAGE_KEY = "herdr-pocket-auto-wake-sleeping-v1";
const WORKFLOW_PLUGINS_STORAGE_KEY = "herdr-pocket-workflow-plugins-v1";

/** Permanent auth/billing/user-cancel errors that MUST NEVER trigger automatic retry. */
const PERMANENT_ERROR_RE =
  /\b(?:401|403|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication[_\s-]?failed|insufficient[_\s-]?quota|billing|payment[_\s-]?required|permission[_\s-]?denied|access[_\s-]?denied|invalid[_\s-]?model|context[_\s-]?length[_\s-]?exceeded|cancelled by user|aborted by user)\b|无效的?\s*api\s*key|认证失败|余额不足|权限不足|用户已取消/i;

/** Recoverable transient network / rate-limit / upstream-overload errors eligible for auto-resume. */
const TRANSIENT_ERROR_RE =
  /\b(?:429|500|502|503|504|529|rate[_\s-]?limit(?:ed)?|too many requests|overloaded|service unavailable|temporarily unavailable|bad gateway|gateway timeout|internal server error|econnreset|econnrefused|etimedout|epipe|enotfound|socket hang up|stream (?:disconnected|closed|ended unexpectedly|error)|network error|fetch failed|connection (?:reset|closed|lost|timed out)|request timed out|upstream error)\b|临时错误|网络(?:错误|波动|中断)|连接(?:中断|超时|重置)|请求超时|服务(?:繁忙|不可用|过载)|限流|流中断/i;

/**
 * Classifies whether an error message represents a recoverable transient failure.
 * Permanent auth/billing/cancel patterns always win and return `false`.
 */
export function isRecoverableTransientErrorText(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (PERMANENT_ERROR_RE.test(clean)) return false;
  return TRANSIENT_ERROR_RE.test(clean);
}

/** Deterministic exponential backoff delay (`4s -> 8s -> 16s`, capped at `30s`). */
export function computeAutoResumeDelayMs(attemptIndex: number): number {
  const safe = Math.max(0, Math.floor(attemptIndex));
  return Math.min(AUTO_RESUME_MAX_DELAY_MS, AUTO_RESUME_BASE_DELAY_MS * 2 ** safe);
}

export interface AutoResumeCandidate {
  /** Stable deterministic event ID of the transient error (structural watermark; zero magic time windows). */
  errorId: string;
  /** Short 1-line summary shown in the composer countdown pill. */
  summary: string;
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

  // Walk backward only inside the most recent turn.
  let seenSubstantiveReply = false;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind === "user_message" && !ev.synthetic) {
      break;
    }
    if (ev.kind === "system" && ev.subtype !== "peer") {
      const txt = `${ev.summary ?? ""} ${ev.text ?? ""}`.trim();
      if (!seenSubstantiveReply && isRecoverableTransientErrorText(txt)) {
        if (ev.id === lastResumedErrorId) return null;
        return {
          errorId: ev.id,
          summary: (ev.summary || ev.text || "临时错误").replace(/\s+/g, " ").trim().slice(0, 48),
        };
      }
    }
    if (ev.kind === "tool_result" && ev.is_error && typeof ev.output === "string") {
      if (!seenSubstantiveReply && isRecoverableTransientErrorText(ev.output)) {
        if (ev.id === lastResumedErrorId) return null;
        return {
          errorId: ev.id,
          summary: ev.output.replace(/\s+/g, " ").trim().slice(0, 48),
        };
      }
    }
    if (ev.kind === "assistant_message" && ev.text.trim()) {
      if (!seenSubstantiveReply && isRecoverableTransientErrorText(ev.text) && ev.text.trim().length <= 320) {
        if (ev.id === lastResumedErrorId) return null;
        return {
          errorId: ev.id,
          summary: ev.text.replace(/\s+/g, " ").trim().slice(0, 48),
        };
      }
      seenSubstantiveReply = true;
    }
  }
  return null;
}

interface AutoResumePrefsState {
  /** Global default for temporary-error auto-resume across all agents (defaults to true). */
  defaultEnabled: boolean;
  /** Orca-style click-to-resume: automatically wake sleeping/historical sessions when opened (defaults to true). */
  autoWakeSleepingOnOpen: boolean;
  /** Explicit per-agent overrides (`true` or `false`). */
  byAgent: Record<string, boolean>;
}

function loadInitialBoolean(key: string, fallback: boolean): boolean {
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (key === DEFAULT_ENABLED_STORAGE_KEY) {
      const wf = localStorage.getItem(WORKFLOW_PLUGINS_STORAGE_KEY);
      if (wf) {
        const parsed = JSON.parse(wf) as Record<string, unknown>;
        if (typeof parsed["auto-resume-guard"] === "boolean") {
          return parsed["auto-resume-guard"] as boolean;
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function loadInitialPrefs(): Record<string, boolean> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export const autoResumeStore = createStore<AutoResumePrefsState>({
  defaultEnabled: loadInitialBoolean(DEFAULT_ENABLED_STORAGE_KEY, true),
  autoWakeSleepingOnOpen: loadInitialBoolean(WAKE_SLEEPING_STORAGE_KEY, true),
  byAgent: loadInitialPrefs(),
});

export function isAgentAutoResumeEnabled(agentKey: string): boolean {
  const s = autoResumeStore.get();
  return s.byAgent[agentKey] !== undefined ? s.byAgent[agentKey]! : s.defaultEnabled;
}

export function setDefaultAutoResumeEnabled(enabled: boolean): void {
  autoResumeStore.set({ defaultEnabled: enabled });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(DEFAULT_ENABLED_STORAGE_KEY, enabled ? "true" : "false");
    } catch {
      // ignore storage quota errors
    }
  }
}

export function setAutoWakeSleepingOnOpen(enabled: boolean): void {
  autoResumeStore.set({ autoWakeSleepingOnOpen: enabled });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(WAKE_SLEEPING_STORAGE_KEY, enabled ? "true" : "false");
    } catch {
      // ignore storage quota errors
    }
  }
}

export function setAgentAutoResumeEnabled(agentKey: string, enabled: boolean): void {
  const s = autoResumeStore.get();
  const next = { ...s.byAgent };
  if (enabled === s.defaultEnabled) delete next[agentKey];
  else next[agentKey] = enabled;
  autoResumeStore.set({ byAgent: next });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage quota errors
    }
  }
}

