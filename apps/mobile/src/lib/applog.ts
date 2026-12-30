/**
 * The phone's own log: a small ring of lines about the link to the relay,
 * calls and streams that failed, JavaScript errors, voice calls, updates and
 * pairing. It is uploaded to the relay (POST /v1/logs) every minute and when
 * the app goes to the background, so whoever runs the relay can see what went
 * wrong on the phone. Never tokens; message text is clipped to 200 characters.
 */
import { AppState } from "react-native";
import { clipCodePoints as clip, type ClientLogEntry, type LogLevel } from "@herdr-pocket/protocol";
import { useSettings } from "./store";
import { loadToken } from "./auth";
import { isMockServer } from "./mock";
import { resolveMobileRuntimeMetadata } from "./mobileTelemetryMeta";

const MAX = 1000;
const BATCH = 200;
const EVERY_MS = 15_000;
const URGENT_DEBOUNCE_MS = 250;
/** Default defer window for post-freeze telemetry so unfreezing never triggers a second upload burst. */
export const DEFERRED_LOG_UPLOAD_MS = 1_500;
const IMMEDIATE_UPLOAD_KINDS = new Set([
  "files.preview.error",
  "files.preview.stall",
  "files.upload.error",
  "files.upload.stall",
]);

const ring: ClientLogEntry[] = [];
let started = false;
let uploading = false;
let drainAgain = false;
let urgentTimer: ReturnType<typeof setTimeout> | null = null;
let deferredTimer: ReturnType<typeof setTimeout> | null = null;
/** An older relay without /v1/logs: stop trying until the app restarts. */
let unsupported = false;

function scheduleUrgentUpload(): void {
  if (unsupported) return;
  if (uploading) {
    drainAgain = true;
    return;
  }
  if (urgentTimer !== null) return;
  urgentTimer = setTimeout(() => {
    urgentTimer = null;
    void uploadAppLog();
  }, URGENT_DEBOUNCE_MS);
  if (typeof urgentTimer === "object" && urgentTimer !== null && "unref" in urgentTimer) {
    (urgentTimer as { unref: () => void }).unref();
  }
}

function scheduleDeferredUpload(delayMs: number = DEFERRED_LOG_UPLOAD_MS): void {
  if (unsupported) return;
  if (uploading) {
    drainAgain = true;
    return;
  }
  if (urgentTimer !== null || deferredTimer !== null) return;
  deferredTimer = setTimeout(() => {
    deferredTimer = null;
    void uploadAppLog();
  }, Math.max(50, delayMs));
  if (typeof deferredTimer === "object" && deferredTimer !== null && "unref" in deferredTimer) {
    (deferredTimer as { unref: () => void }).unref();
  }
}


function redact(s: string): string {
  return s
    .replace(/\/Users\/[^/\s"'`]+/g, "~")
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~")
    .replace(/%2FUsers%2F[^%\s"'`&/]+/gi, "~")
    .replace(/%2Fhome%2F[^%\s"'`&/]+/gi, "~")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/\bhp_[A-Za-z0-9_-]{8,}/g, "hp_***")
    .replace(/\bhst_[A-Za-z0-9_-]{8,}/g, "hst_***")
    .replace(/\bherdr-(?:auth|ticket)\.[A-Za-z0-9._~+/=-]{4,}/gi, "herdr-***")
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, "AIza***")
    .replace(/\b(?:ghp|gho|github_pat|xox[baprs])_[0-9A-Za-z_-]{8,}/g, "***")
    .replace(/([?&](?:token|ticket|key|api_key|apikey|secret|password|auth)=)[^&\s"']+/gi, "$1***");
}

/** One line for the relay's log. `kind`: link, rpc, stream, js, voice, update, pair, assistant… */
export function applog(
  level: LogLevel,
  kind: string,
  msg: string,
  data?: Record<string, unknown>,
  opts?: { deferUploadMs?: number },
): void {
  let packed: Record<string, unknown> | undefined;
  if (data) {
    packed = {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      packed[k] = typeof v === "string" ? clip(redact(v), 500) : v;
    }
  }
  ring.push({ ts: Date.now(), level, kind, msg: clip(redact(msg.replace(/\s+/g, " ").trim()), 500), data: packed });
  if (ring.length > MAX) ring.splice(0, ring.length - MAX);
  if (typeof opts?.deferUploadMs === "number" && opts.deferUploadMs > 0) {
    scheduleDeferredUpload(opts.deferUploadMs);
    return;
  }
  if (IMMEDIATE_UPLOAD_KINDS.has(kind) || level === "warn" || level === "error") {
    if (level === "error" || IMMEDIATE_UPLOAD_KINDS.has(kind)) void uploadAppLog();
    else scheduleUrgentUpload();
  }
}

export function resetAppLogForTest(): void {
  ring.length = 0;
  if (urgentTimer !== null) {
    clearTimeout(urgentTimer);
    urgentTimer = null;
  }
  if (deferredTimer !== null) {
    clearTimeout(deferredTimer);
    deferredTimer = null;
  }
  uploading = false;
  drainAgain = false;
  unsupported = false;
}

export function getAppLogRingForTest(): readonly ClientLogEntry[] {
  return ring;
}

/** Sends what the ring holds now; lines that could not go out wait for the next try. */
export async function uploadAppLog(): Promise<void> {
  if (urgentTimer !== null) {
    clearTimeout(urgentTimer);
    urgentTimer = null;
  }
  if (deferredTimer !== null) {
    clearTimeout(deferredTimer);
    deferredTimer = null;
  }
  if (unsupported || !ring.length) return;
  if (uploading) {
    drainAgain = true;
    return;
  }
  const server = useSettings.getState().server;
  if (!server || isMockServer(server)) {
    // The demo has no relay to keep it: the newest lines are enough.
    if (ring.length > MAX / 2) ring.splice(0, ring.length - MAX / 2);
    return;
  }
  uploading = true;
  drainAgain = false;
  let sent = false;
  const batch = ring.splice(0, BATCH);
  try {
    const token = await loadToken();
    if (!token) {
      ring.unshift(...batch);
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 15_000);
    try {
      const res = await fetch(`${server}/v1/logs`, {
        method: "POST",
        signal: abort.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ entries: batch }),
      });
      if (res.status === 404) unsupported = true;
      // 5xx and network trouble: try again later. 4xx: the relay will not take these lines.
      else if (res.status >= 500) ring.unshift(...batch);
      else if (res.ok) sent = true;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    ring.unshift(...batch);
    if (ring.length > MAX) ring.splice(MAX);
  } finally {
    uploading = false;
    if (sent && !unsupported && (drainAgain || ring.length > 0)) {
      drainAgain = false;
      void uploadAppLog();
    }
  }
}

/** Starts the minute timer, the upload on leaving the app, and the JS error hook. Safe to call twice. */
export function startAppLog(): void {
  if (started) return;
  started = true;
  setInterval(() => void uploadAppLog(), EVERY_MS);
  AppState.addEventListener("change", (s) => {
    applog("info", "app", `app ${s}`);
    if (s === "background") void uploadAppLog();
  });
  const g = globalThis as unknown as {
    ErrorUtils?: { getGlobalHandler(): (e: unknown, fatal?: boolean) => void; setGlobalHandler(h: (e: unknown, fatal?: boolean) => void): void };
  };
  const previous = g.ErrorUtils?.getGlobalHandler();
  g.ErrorUtils?.setGlobalHandler((e, fatal) => {
    const err = e as { message?: string; stack?: string } | undefined;
    const meta = resolveMobileRuntimeMetadata();
    applog(fatal ? "error" : "warn", "js", `${fatal ? "fatal: " : ""}${err?.message ?? String(e)}`, {
      stack: err?.stack ? clip(err.stack, 600) : undefined,
      platform: meta.platform,
      appVersion: meta.appVersion,
      fatal: Boolean(fatal),
    });
    void uploadAppLog();
    previous?.(e, fatal);
  });
  const bootMeta = resolveMobileRuntimeMetadata();
  applog("info", "app", "app started", { platform: bootMeta.platform, appVersion: bootMeta.appVersion });
}
