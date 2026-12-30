import { useSyncExternalStore } from "react";
import { native } from "./native";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  id: number;
  ts: number;
  level: LogLevel;
  /** Where it came from: "relay", "pair", "update", "ui", "chat", "term", "files"… */
  scope: string;
  msg: string;
  data?: Record<string, unknown>;
}

export interface LogStoreState {
  entries: LogEntry[];
}

export const MAX_LOG_ENTRIES = 2_000;
export const MAX_PENDING_LOG_ENTRIES = 2_000;
const WEB_RELAY_MAX = 2_000;
const WEB_RELAY_BATCH_SIZE = 200;
const WEB_UPLOAD_INTERVAL_MS = 5_000;
const LOG_FLUSH_INTERVAL_MS = 400;
const MAX_LOG_MSG_CHARS = 2_000;
const MAX_WEB_RELAY_SCOPE_CHARS = 40;
const MAX_WEB_RELAY_MSG_CHARS = 500;

let seq = 0;

// Fixed-size O(1) circular buffer backing logStore — avoids O(MAX) array copy on every logAction() call.
const ring: Array<LogEntry | undefined> = new Array(MAX_LOG_ENTRIES);
let ringHead = 0;
let ringSize = 0;
let ringSnapshot: LogStoreState | null = { entries: [] };
let uiSnapshot: LogStoreState = { entries: [] };
let uiDirty = false;
let lastUiNotifyAt = 0;
let uiNotifyTimer: ReturnType<typeof setTimeout> | null = null;
const directListeners = new Set<() => void>();
const uiListeners = new Set<() => void>();

// Bounded O(1) ring buffer for pending native log flushes.
const pendingRing: Array<LogEntry | undefined> = new Array(MAX_PENDING_LOG_ENTRIES);
let pendingHead = 0;
let pendingSize = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let microtaskFlushQueued = false;

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref?: () => void }).unref === "function"
  ) {
    (timer as { unref: () => void }).unref();
  }
}

function pushRingEntry(entry: LogEntry): void {
  if (ringSize < MAX_LOG_ENTRIES) {
    ring[(ringHead + ringSize) % MAX_LOG_ENTRIES] = entry;
    ringSize += 1;
  } else {
    ring[ringHead] = entry;
    ringHead = (ringHead + 1) % MAX_LOG_ENTRIES;
  }
  ringSnapshot = null;
  uiDirty = true;
}

function materializeRingSnapshot(): LogStoreState {
  if (ringSnapshot !== null) return ringSnapshot;
  const entries = new Array<LogEntry>(ringSize);
  for (let i = 0; i < ringSize; i += 1) {
    entries[i] = ring[(ringHead + i) % MAX_LOG_ENTRIES]!;
  }
  ringSnapshot = { entries };
  return ringSnapshot;
}

function publishUiSnapshot(immediate = false): void {
  if (!uiDirty || uiListeners.size === 0) return;
  const now = Date.now();
  if (!immediate && lastUiNotifyAt > 0 && now - lastUiNotifyAt < LOG_FLUSH_INTERVAL_MS) {
    if (uiNotifyTimer === null) {
      const remaining = Math.max(1, LOG_FLUSH_INTERVAL_MS - (now - lastUiNotifyAt));
      uiNotifyTimer = setTimeout(() => {
        uiNotifyTimer = null;
        publishUiSnapshot(true);
      }, remaining);
      unrefTimer(uiNotifyTimer);
    }
    return;
  }
  if (uiNotifyTimer !== null) {
    clearTimeout(uiNotifyTimer);
    uiNotifyTimer = null;
  }
  uiSnapshot = materializeRingSnapshot();
  uiDirty = false;
  lastUiNotifyAt = now;
  for (const l of uiListeners) l();
}

function enqueuePending(entry: LogEntry): void {
  if (pendingSize < MAX_PENDING_LOG_ENTRIES) {
    pendingRing[(pendingHead + pendingSize) % MAX_PENDING_LOG_ENTRIES] = entry;
    pendingSize += 1;
  } else {
    pendingRing[pendingHead] = entry;
    pendingHead = (pendingHead + 1) % MAX_PENDING_LOG_ENTRIES;
  }
}

function drainPending(): LogEntry[] {
  if (pendingSize === 0) return [];
  const batch = new Array<LogEntry>(pendingSize);
  for (let i = 0; i < pendingSize; i += 1) {
    const idx = (pendingHead + i) % MAX_PENDING_LOG_ENTRIES;
    batch[i] = pendingRing[idx]!;
    pendingRing[idx] = undefined;
  }
  pendingHead = 0;
  pendingSize = 0;
  return batch;
}

export interface WebRelayLogEntry {
  ts: number;
  level: LogLevel;
  kind: string;
  msg: string;
  data?: Record<string, unknown>;
}

function isWebRelayWorthy(_level: LogLevel, _scope: string): boolean {
  return true;
}

let webRelayQueue: WebRelayLogEntry[] = [];
let webRelayHead = 0;
let webUploader: ((batch: WebRelayLogEntry[]) => Promise<boolean>) | null = null;
let webUploadTimer: ReturnType<typeof setInterval> | null = null;
let webUploading = false;

function webRelayLength(): number {
  return webRelayQueue.length - webRelayHead;
}

function compactWebRelayQueueIfNeeded(): void {
  if (webRelayHead === 0) return;
  if (webRelayHead >= webRelayQueue.length) {
    webRelayQueue = [];
    webRelayHead = 0;
  } else if (webRelayHead >= WEB_RELAY_MAX) {
    webRelayQueue = webRelayQueue.slice(webRelayHead);
    webRelayHead = 0;
  }
}

function enqueueWebRelay(entry: WebRelayLogEntry): void {
  webRelayQueue.push(entry);
  if (webRelayLength() > WEB_RELAY_MAX) {
    webRelayHead = webRelayQueue.length - WEB_RELAY_MAX;
    compactWebRelayQueueIfNeeded();
  }
}

export async function flushWebRelayLogs(): Promise<void> {
  if (webUploading || !webUploader || webRelayLength() === 0) return;
  webUploading = true;
  try {
    while (webRelayLength() > 0 && webUploader) {
      const end = Math.min(webRelayQueue.length, webRelayHead + WEB_RELAY_BATCH_SIZE);
      const batch = webRelayQueue.slice(webRelayHead, end);
      webRelayHead = end;
      compactWebRelayQueueIfNeeded();
      const ok = await webUploader(batch).catch(() => false);
      if (!ok) {
        const remaining = webRelayQueue.slice(webRelayHead);
        const combined = [...batch, ...remaining];
        webRelayQueue = combined.length > WEB_RELAY_MAX ? combined.slice(-WEB_RELAY_MAX) : combined;
        webRelayHead = 0;
        break;
      }
    }
  } finally {
    webUploading = false;
  }
}

export function registerWebLogUploader(fn: ((batch: WebRelayLogEntry[]) => Promise<boolean>) | null): void {
  webUploader = fn;
  if (!fn && webUploadTimer) {
    clearInterval(webUploadTimer);
    webUploadTimer = null;
  }
  if (fn && !webUploadTimer && typeof window !== "undefined") {
    webUploadTimer = setInterval(() => {
      void flushWebRelayLogs();
    }, WEB_UPLOAD_INTERVAL_MS);
    unrefTimer(webUploadTimer);
  }
  if (fn && webRelayLength() > 0) {
    void flushWebRelayLogs();
  }
}

export const logStore = {
  get: (): LogStoreState => materializeRingSnapshot(),
  set: (patch: Partial<LogStoreState> | ((prev: LogStoreState) => LogStoreState)): void => {
    const prev = materializeRingSnapshot();
    let next: LogStoreState;
    if (typeof patch === "function") {
      next = patch(prev);
      if (Object.is(next, prev)) return;
    } else if (patch.entries !== undefined) {
      if (Object.is(patch.entries, prev.entries)) return;
      next = { entries: patch.entries };
    } else {
      return;
    }
    const bounded =
      next.entries.length > MAX_LOG_ENTRIES ? next.entries.slice(-MAX_LOG_ENTRIES) : next.entries.slice();
    ring.fill(undefined);
    for (let i = 0; i < bounded.length; i += 1) {
      ring[i] = bounded[i];
    }
    ringHead = 0;
    ringSize = bounded.length;
    const snap: LogStoreState = { entries: bounded };
    ringSnapshot = snap;
    uiSnapshot = snap;
    uiDirty = false;
    if (uiNotifyTimer !== null) {
      clearTimeout(uiNotifyTimer);
      uiNotifyTimer = null;
    }
    lastUiNotifyAt = Date.now();
    for (const l of directListeners) l();
    for (const l of uiListeners) l();
  },
  subscribe: (fn: () => void): (() => void) => {
    directListeners.add(fn);
    return () => {
      directListeners.delete(fn);
    };
  },
  use: <U,>(selector: (s: LogStoreState) => U): U =>
    useSyncExternalStore(
      (onStoreChange) => {
        const wasEmpty = uiListeners.size === 0;
        uiListeners.add(onStoreChange);
        if (wasEmpty && uiDirty) {
          uiSnapshot = materializeRingSnapshot();
          uiDirty = false;
          lastUiNotifyAt = Date.now();
        }
        return () => {
          uiListeners.delete(onStoreChange);
        };
      },
      () => selector(uiSnapshot),
      () => selector(uiSnapshot),
    ),
};

/**
 * The same rules, in the same order, as the native redactor (src-tauri/src/redact.rs `rules()`),
 * so the in-app log view, "copy" and the web/HarmonyOS builds hide what the log files hide.
 * Auth schemes run first: otherwise "Authorization: Bearer <t>" would mask only the word "Bearer".
 */
const REDACTIONS: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***"],
  [/\bhp_[A-Za-z0-9_-]{8,}/g, "hp_***"],
  [/\bhst_[A-Za-z0-9_-]{8,}/g, "hst_***"],
  [/\b(herdr-(?:auth|ticket)\.)[A-Za-z0-9._~+/=-]+/g, "$1***"],
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "sk-ant-***"],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***"],
  [/\bAIza[0-9A-Za-z_-]{16,}/g, "AIza***"],
  [/\b(?:ghp|gho|github_pat|xox[baprs])_[0-9A-Za-z_-]{8,}/g, "***"],
  // Cookie headers keep only their name, to the end of the line.
  [/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gim, "$1***"],
  [/([?&#](?:token|ticket|key|api_key|apikey|secret|password|code|sig|signature|auth)=)[^&\s"']+/gi, "$1***"],
  [
    /("?\b(?:token|ticket|deviceToken|accessToken|refreshToken|apiKey|api_key|secret|password|passwd|authorization|adminToken|cookie|cookies|pairCode|encrypted_value)"?\s*[:=]\s*"?)[^"\s,}&]{4,}/gi,
    "$1***",
  ],
  // Invite and join links carry the one-time secret in the path.
  [/(\/[pj]\/)[A-Za-z0-9_-]{4,}/g, "$1***"],
  // Pair codes such as MEOW-4821.
  [/\b[A-Z]{4}-\d{4}\b/g, "****-****"],
];

const SECRET_KEY_RE = /^(?:.*(?:token|ticket|secret|password|passwd|cookie|authorization|apikey|api_key|paircode|auth|pin).*|code)$/i;

/** Strips anything that looks like a credential or home username before a line is kept, shown, copied or written. */
export function redact(text: string): string {
  let out = text
    .replace(/(?:%252f|%2f)(?:users|home)(?:%252f|%2f)[^%/?&#\s"'`]+/gi, "~")
    .replace(/[A-Za-z]%3a(?:%255c|%5c)users(?:%255c|%5c)[^%/?&#\s"'`]+/gi, "~")
    .replace(/\/Users\/[^/\s"'`]+/g, "~")
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~");
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

/** Sanitizes structured log telemetry so secrets, paths, and raw stacks stay bounded and safe. */
export function sanitizeLogData(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!data) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, raw] of Object.entries(data)) {
    if (count >= 24) break;
    if (raw === undefined) continue;
    count += 1;
    if (SECRET_KEY_RE.test(k)) {
      out[k] = "***";
      continue;
    }
    if (typeof raw === "string") {
      out[k] = redact(raw).slice(0, 360);
    } else if (typeof raw === "number" || typeof raw === "boolean" || raw === null) {
      out[k] = raw;
    } else {
      try {
        out[k] = redact(JSON.stringify(raw)).slice(0, 360);
      } catch {
        out[k] = redact(String(raw)).slice(0, 160);
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

// The desktop app's native side owns the log files and the upload to the relay
// (src-tauri/src/logging.rs, relaylog.rs): lines are handed over in small batches.
function flush(forceUi = false): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  microtaskFlushQueued = false;
  const batch = drainPending();
  if (batch.length) {
    for (const e of batch) {
      void native.writeLog(e.level, e.scope, e.msg, e.data);
    }
  }
  publishUiSnapshot(forceUi);
  if (!native.available()) {
    void flushWebRelayLogs();
  }
}

/** Flushes buffered native logs and batched UI log snapshots immediately. */
export function flushLogsNow(): void {
  flush(true);
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", () => flush(true));
  window.addEventListener("beforeunload", () => flush(true));
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush(true);
  });
}

export function log(level: LogLevel, scope: string, msg: string, data?: Record<string, unknown>): void {
  const cleanData = sanitizeLogData(data);
  const entry: LogEntry = {
    id: ++seq,
    ts: Date.now(),
    level,
    scope,
    msg: redact(msg).slice(0, MAX_LOG_MSG_CHARS),
    ...(cleanData ? { data: cleanData } : {}),
  };
  pushRingEntry(entry);
  if (directListeners.size > 0) {
    for (const l of directListeners) l();
  }
  enqueuePending(entry);
  if (!native.available() && isWebRelayWorthy(level, scope)) {
    enqueueWebRelay({
      ts: entry.ts,
      level,
      kind: scope.slice(0, MAX_WEB_RELAY_SCOPE_CHARS) || "web",
      msg: entry.msg.slice(0, MAX_WEB_RELAY_MSG_CHARS),
      ...(cleanData ? { data: cleanData } : {}),
    });
  }
  if (level === "warn" || level === "error") {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!microtaskFlushQueued) {
      microtaskFlushQueued = true;
      queueMicrotask(() => flush(false));
    }
  } else if (!flushTimer && !microtaskFlushQueued) {
    flushTimer = setTimeout(() => flush(true), LOG_FLUSH_INTERVAL_MS);
    unrefTimer(flushTimer);
  }
  if (level === "error") console.error(`[${scope}] ${entry.msg}`);
}

export const logger = {
  debug: (scope: string, msg: string, data?: Record<string, unknown>) => log("debug", scope, msg, data),
  info: (scope: string, msg: string, data?: Record<string, unknown>) => log("info", scope, msg, data),
  warn: (scope: string, msg: string, data?: Record<string, unknown>) => log("warn", scope, msg, data),
  error: (scope: string, msg: string, data?: Record<string, unknown>) => log("error", scope, msg, data),
};

export function logAction(scope: string, action: string, data?: Record<string, unknown>): void {
  log("info", scope, action, data);
}

export function formatLogLine(e: LogEntry): string {
  const d = new Date(e.ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const t = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  const extra = e.data
    ? " · " + Object.entries(e.data).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ")
    : "";
  return `${t} ${e.level.toUpperCase().padEnd(5)} [${e.scope}] ${e.msg}${extra}`;
}
