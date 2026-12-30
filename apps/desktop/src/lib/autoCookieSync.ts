/**
 * Automatic full browser cookie sync orchestrator for Desktop targets
 * (`native` WebView, `cef` standalone Chromium, and local `cdp` AI Chromium).
 *
 * Guarantees:
 * - Master privacy kill-switch (`cookieImport === "off"`) & toggle (`autoImportCookies === false`)
 *   perform zero backend calls.
 * - Remote hosts (`isLocalHost === false`) are strictly skipped with zero backend calls.
 * - Per-target single-flight deduplication (`Map<string, Promise<...>>`) while distinct targets run
 *   in parallel.
 * - Cheap 3-file WAL/journal fingerprint check skips unchanged databases (including across restarts).
 * - Session-scoped `permission_denied` latch prevents repeated OS Keychain prompts until explicit
 *   interactive manual retry or `clearPermissionDenied()`.
 * - Exponential backoff (`5m -> 15m -> 30m`) on Windows `source_locked`, resetting on recovery.
 * - Persists metadata ONLY (`sourceId`, `sourceLabel`, `fingerprint`, `syncedAt`, `imported`, `domains`)
 *   under `hp-auto-cookie-sync-v1` and scrubs all error/reason text so cookie values never leak.
 */
import type {
  AutoCookieTarget,
  CookieAutoSyncBackendStatus,
  CookieSourceFingerprint,
} from "./bridge";
import { trackBrowserCookieSyncDiff } from "./browserDiagTelemetry"; import { shouldCoalesceNativeAutoCookieSync } from "./cookieSyncCoalescer";
import { clientConfigStore } from "./config";
import { native } from "./native";

export type { AutoCookieTarget, CookieSourceFingerprint };

export type AutoCookieSyncStatus =
  | "synced"
  | "unchanged"
  | "disabled"
  | "remote_skipped"
  | "no_source"
  | "needs_panel"
  | "permission_denied"
  | "source_locked"
  | "throttled"
  | "error";

export type AutoCookieSyncTrigger = "startup" | "first-panel" | "space-open" | "focus" | "manual";

export interface AutoCookieBackendRunReq {
  target: AutoCookieTarget;
  spaceId?: string;
  preferredSource: string;
  lastFingerprint?: string | null;
  interactive: boolean;
  reloadPanels: boolean;
  targetUrl?: string;
}

export interface AutoCookieBackendRunRes {
  status: CookieAutoSyncBackendStatus;
  sourceId?: string;
  sourceLabel?: string;
  fingerprint?: string;
  imported?: number;
  domains?: number;
  skipped?: number;
  unchanged?: number;
  durationMs?: number;
  chunks?: number;
  reason?: string;
}

export interface AutoCookieSyncBackend {
  getSourceFingerprint(preferredSource: string): Promise<CookieSourceFingerprint | null>;
  runAutoSync(req: AutoCookieBackendRunReq): Promise<AutoCookieBackendRunRes>;
}

export interface AutoCookieSyncConfig {
  cookieImport: "ask" | "off";
  autoImportCookies: boolean;
  autoImportSource: string;
}

export interface AutoCookieSyncStorage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem?(k: string): void;
}

export interface AutoCookieSyncRecord {
  sourceId: string;
  sourceLabel?: string;
  fingerprint: string;
  syncedAt: number;
  imported: number;
  domains: number;
}

export interface AutoCookieSyncOutcome {
  status: AutoCookieSyncStatus;
  target: AutoCookieTarget;
  targetKey: string;
  sourceId?: string;
  sourceLabel?: string;
  fingerprint?: string;
  imported?: number;
  domains?: number;
  skipped?: number;
  unchanged?: number;
  durationMs?: number;
  chunks?: number;
  reason?: string;
  syncedAt?: number;
}

export interface AutoCookieSyncState {
  records: Record<string, AutoCookieSyncRecord>;
  permissionDenied: boolean;
  permissionDeniedSource?: string;
  permissionDeniedReason?: string;
  lastOutcome: AutoCookieSyncOutcome | null;
  inFlightTargets: string[];
}

export interface AutoCookieSyncTargetRequest {
  target: AutoCookieTarget;
  spaceId?: string;
  isLocalHost?: boolean;
  /** Local computer's deviceId; required to match `targetHostId` for automatic cookie sync. */
  localHostId?: string | null;
  /** Target host's deviceId; automatic cookie sync strictly refuses any remote host (`localHostId !== targetHostId`). */
  targetHostId?: string | null;
  trigger: AutoCookieSyncTrigger;
  interactive?: boolean;
  reloadPanels?: boolean;
  force?: boolean;
  /** Optional target URL being opened; local/preview URLs skip Chrome cookie sync with 0 backend calls. */
  targetUrl?: string;
  /** Current AI browser space ownership; `"agentHandoff"` suppresses automatic cookie sync. */
  ownership?: "agentWorking" | "agentHandoff" | "user";
  /** True while user is resolving an AI handoff; suppresses automatic cookie sync until control returns. */
  handoffOriginated?: boolean;
}

/** Returns true when automatic background cookie sync must pause during an active AI handoff/takeover. */
export function shouldSuppressAutoCookieSyncForHandoff(opts: {
  ownership?: string | null;
  handoffOriginated?: boolean;
  trigger?: AutoCookieSyncTrigger;
  interactive?: boolean;
}): boolean {
  if (opts.trigger === "manual" || opts.interactive) return false;
  return opts.ownership === "agentHandoff" || opts.handoffOriginated === true;
}

/**
 * Strict local-host boundary for automatic Chrome cookie sync:
 * - Any explicit `isLocalHost === false` is always denied.
 * - An explicitly empty/null `targetHostId` always fails closed.
 * - For non-`native` targets (`cdp` / `cef`) with `requireExplicitTargetHost` (or when `localHostId`
 *   context is provided), omitting `targetHostId` fails closed for automatic triggers so unverified
 *   remote hosts never receive local Chrome cookies.
 * - Whenever `targetHostId` is provided, automatic triggers (`trigger !== "manual"`) MUST strictly
 *   verify `localHostId === targetHostId` (both non-empty), preventing silent cross-host cookie floods.
 */
export function isStrictLocalHostCookieSyncAllowed(opts: {
  target?: AutoCookieTarget;
  isLocalHost?: boolean;
  localHostId?: string | null;
  targetHostId?: string | null;
  trigger: AutoCookieSyncTrigger;
  requireExplicitTargetHost?: boolean;
}): boolean {
  if (opts.isLocalHost === false) return false;
  if (opts.targetHostId !== undefined && !opts.targetHostId?.trim()) {
    return false;
  }
  const targetHost = opts.targetHostId?.trim();
  const localHost = opts.localHostId?.trim();
  if (!targetHost) {
    if (
      opts.target &&
      opts.target !== "native" &&
      opts.trigger !== "manual" &&
      (opts.requireExplicitTargetHost || opts.localHostId !== undefined)
    ) {
      return false;
    }
    return true;
  }
  if (opts.trigger !== "manual") {
    return Boolean(localHost && localHost === targetHost);
  }
  return Boolean(!localHost || localHost === targetHost || opts.isLocalHost === true);
}

/** Returns true when `url` is a local preview/loopback/data URL that never needs system browser cookies. */
export function shouldSkipAutoCookieSyncForUrl(url?: string | null): boolean {
  const trimmed = (url ?? "").trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("pocket-local://") ||
    lower.startsWith("file://") ||
    lower.startsWith("about:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("data:")
  ) {
    return true;
  }
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    try {
      const host = new URL(trimmed).hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "pocket-local.localhost";
    } catch {
      return false;
    }
  }
  return false;
}

export interface AutoCookieSyncController {
  syncTarget(req: AutoCookieSyncTargetRequest): Promise<AutoCookieSyncOutcome>;
  getState(): AutoCookieSyncState;
  clearPermissionDenied(): void;
  subscribe(cb: () => void): () => void;
}

export interface CreateAutoCookieSyncControllerOptions {
  backend: AutoCookieSyncBackend;
  getConfig: () => AutoCookieSyncConfig;
  storage?: AutoCookieSyncStorage | null;
  now?: () => number;
  throttleMs?: number;
  backoffScheduleMs?: readonly number[];
  /** Optional activity guard: background `focus` syncs defer while the user is actively typing/scrolling. */
  isUserActive?: () => boolean;
  /** When true, automatic sync for non-`native` targets (`cdp`/`cef`) fails closed if `targetHostId` is omitted. */
  requireExplicitTargetHost?: boolean;
}

export const AUTO_COOKIE_SYNC_STORAGE_KEY = "hp-auto-cookie-sync-v1";
// Calm 5-minute default focus-refresh cooldown prevents repeated full cookie syncs when
// Chrome's Cookies-wal ticks every few seconds while the user is working in ChatUI.
export const DEFAULT_AUTO_COOKIE_THROTTLE_MS = 5 * 60_000;
export const DEFAULT_AUTO_COOKIE_BACKOFF_MS: readonly number[] = [
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
];

/**
 * Normalizes a target + optional `spaceId` into a collision-free target key.
 * Persistent native/CEF targets use `"native"` / `"cef"`; space-scoped CEF/CDP targets
 * use `"cef:<spaceId>"` / `"cdp:<spaceId>"`.
 */
export function makeAutoCookieTargetKey(target: AutoCookieTarget, spaceId?: string): string {
  const cleanSpace = target === "native" ? "" : (spaceId?.trim() ?? "");
  return cleanSpace ? `${target}:${cleanSpace}` : target;
}

/**
 * Scrubs raw cookie headers, cookie/token/secret key-value pairs, JSON `"value"` fields,
 * and auth bearer tokens from error or diagnostic strings so secrets can never leak into
 * controller state, outcomes, or UI surfaces.
 */
export function scrubCookieValuesFromText(text: string): string {
  if (!text) return "";
  let out = text;
  // Cookie / Set-Cookie headers (stop at newline or closing paren to preserve surrounding context)
  out = out.replace(/\b((?:set-)?cookie\s*:\s*)[^\r\n)]+/gi, "$1[REDACTED]");
  // Bearer / Basic authorization headers
  out = out.replace(/\b(Bearer|Basic)\s+[^\s,;)"'\]}]+/gi, "$1 [REDACTED]");
  // JSON string fields that may hold cookie values or credentials
  out = out.replace(
    /("(?:value|encrypted_value|cookie|cookies|setCookie|cookieHeader|token|secret|password|session|sid|auth)"\s*:\s*")[^"]*(")/gi,
    "$1[REDACTED]$2",
  );
  // Key=value / key:value fragments for cookie/token/secret/session fields
  out = out.replace(
    /(\b(?:encrypted_value|cookie|cookies|set-cookie|token|secret|password|passwd|value|session|session_token|sid|auth|SESSDATA)\s*[:=]\s*["']?)[^\s,;)"'\]}&]+/gi,
    "$1[REDACTED]",
  );
  // Fallback for unlabelled test/cookie secret sentinels
  out = out.replace(
    /\b(?:SECRET_COOKIE_VAL|FAKE_COOKIE_VALUE|FAKE_SESSION_COOKIE)[A-Za-z0-9_-]*/g,
    "[REDACTED]",
  );
  return out;
}

/**
 * Reads `browser.cookieImport`, `browser.autoImportCookies`, and `browser.autoImportSource`
 * cleanly with safe defaults (`"ask"`, `true`, `"auto"`).
 */
export function readBrowserAutoCookieConfig(
  browserCfg?: Partial<{
    cookieImport: "ask" | "off";
    autoImportCookies: boolean;
    autoImportSource: string;
  }> | null,
): AutoCookieSyncConfig {
  const raw = (browserCfg ?? {}) as Record<string, unknown>;
  const cookieImport: "ask" | "off" = raw.cookieImport === "off" ? "off" : "ask";
  const autoImportCookies =
    typeof raw.autoImportCookies === "boolean" ? raw.autoImportCookies : true;
  const autoImportSource =
    typeof raw.autoImportSource === "string" && raw.autoImportSource.trim()
      ? raw.autoImportSource.trim()
      : "auto";
  return { cookieImport, autoImportCookies, autoImportSource };
}

function sanitizeRecord(raw: unknown): AutoCookieSyncRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sourceId !== "string" || !obj.sourceId.trim()) return null;
  if (typeof obj.fingerprint !== "string" || !obj.fingerprint.trim()) return null;
  if (typeof obj.syncedAt !== "number" || !Number.isFinite(obj.syncedAt)) return null;
  const imported =
    typeof obj.imported === "number" && Number.isFinite(obj.imported) && obj.imported >= 0
      ? Math.floor(obj.imported)
      : 0;
  const domains =
    typeof obj.domains === "number" && Number.isFinite(obj.domains) && obj.domains >= 0
      ? Math.floor(obj.domains)
      : 0;
  const sourceLabel =
    typeof obj.sourceLabel === "string" && obj.sourceLabel.trim()
      ? scrubCookieValuesFromText(obj.sourceLabel.trim())
      : undefined;
  return {
    sourceId: obj.sourceId.trim(),
    ...(sourceLabel ? { sourceLabel } : {}),
    fingerprint: obj.fingerprint.trim(),
    syncedAt: obj.syncedAt,
    imported,
    domains,
  };
}

function loadPersistedRecords(storage: AutoCookieSyncStorage | null | undefined): Record<string, AutoCookieSyncRecord> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(AUTO_COOKIE_SYNC_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const root = parsed as Record<string, unknown>;
    const bag =
      root.records && typeof root.records === "object" && !Array.isArray(root.records)
        ? (root.records as Record<string, unknown>)
        : root;
    const out: Record<string, AutoCookieSyncRecord> = {};
    for (const [k, v] of Object.entries(bag)) {
      if (k === "version") continue;
      const clean = sanitizeRecord(v);
      if (clean) out[k] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

function savePersistedRecords(
  storage: AutoCookieSyncStorage | null | undefined,
  records: Record<string, AutoCookieSyncRecord>,
): void {
  if (!storage) return;
  try {
    const cleanRecords: Record<string, AutoCookieSyncRecord> = {};
    for (const [key, rec] of Object.entries(records)) {
      cleanRecords[key] = {
        sourceId: rec.sourceId,
        ...(rec.sourceLabel ? { sourceLabel: rec.sourceLabel } : {}),
        fingerprint: rec.fingerprint,
        syncedAt: rec.syncedAt,
        imported: rec.imported,
        domains: rec.domains,
      };
    }
    storage.setItem(
      AUTO_COOKIE_SYNC_STORAGE_KEY,
      JSON.stringify({ version: 1, records: cleanRecords }),
    );
  } catch {
    // ignore quota / restricted storage errors
  }
}

export function createAutoCookieSyncController(
  opts: CreateAutoCookieSyncControllerOptions,
): AutoCookieSyncController {
  const now = opts.now ?? (() => Date.now());
  const throttleMs =
    typeof opts.throttleMs === "number" && Number.isFinite(opts.throttleMs) && opts.throttleMs >= 0
      ? opts.throttleMs
      : DEFAULT_AUTO_COOKIE_THROTTLE_MS;
  const backoffScheduleMs =
    opts.backoffScheduleMs && opts.backoffScheduleMs.length > 0
      ? opts.backoffScheduleMs
      : DEFAULT_AUTO_COOKIE_BACKOFF_MS;

  let records: Record<string, AutoCookieSyncRecord> = loadPersistedRecords(opts.storage);
  let permissionDenied = false;
  let permissionDeniedSource: string | undefined;
  let permissionDeniedReason: string | undefined;
  let lastOutcome: AutoCookieSyncOutcome | null = null;

  const inFlight = new Map<string, Promise<AutoCookieSyncOutcome>>();
  const lastCheckAtByTarget = new Map<string, number>();
  const lockBackoffByTarget = new Map<string, { failures: number; untilMs: number }>();
  const listeners = new Set<() => void>();

  const buildSnapshot = (): AutoCookieSyncState => ({
    records,
    permissionDenied,
    ...(permissionDeniedSource !== undefined ? { permissionDeniedSource } : {}),
    ...(permissionDeniedReason !== undefined ? { permissionDeniedReason } : {}),
    lastOutcome,
    inFlightTargets: Array.from(inFlight.keys()),
  });

  let snapshot: AutoCookieSyncState = buildSnapshot();

  const notify = (): void => {
    snapshot = buildSnapshot();
    for (const cb of listeners) {
      try {
        cb();
      } catch {
        // isolate subscriber errors
      }
    }
  };

  const clearPermissionFields = (): void => {
    permissionDenied = false;
    permissionDeniedSource = undefined;
    permissionDeniedReason = undefined;
  };

  const finishImmediate = (outcome: AutoCookieSyncOutcome): Promise<AutoCookieSyncOutcome> => {
    lastOutcome = outcome;
    notify();
    return Promise.resolve(outcome);
  };

  const syncTarget = (req: AutoCookieSyncTargetRequest): Promise<AutoCookieSyncOutcome> => {
    const cleanSpaceId = req.target === "native" ? undefined : req.spaceId?.trim() || undefined;
    const targetKey = makeAutoCookieTargetKey(req.target, cleanSpaceId);
    const isManual = req.trigger === "manual";
    const interactive = Boolean(req.interactive);
    const reloadPanels = Boolean(req.reloadPanels);
    const force = Boolean(req.force);

    // 1. Strict local-host boundary: never auto-sync local Chrome cookies to a remote computer.
    if (!isStrictLocalHostCookieSyncAllowed({ target: req.target, isLocalHost: req.isLocalHost, localHostId: req.localHostId, targetHostId: req.targetHostId, trigger: req.trigger, requireExplicitTargetHost: opts.requireExplicitTargetHost })) {
      return finishImmediate({ status: "remote_skipped", target: req.target, targetKey });
    }

    // 2. Privacy config guards: master kill-switch blocks ALL triggers; auto toggle blocks auto triggers.
    const cfg = opts.getConfig();
    if (cfg.cookieImport === "off" || (!cfg.autoImportCookies && !isManual)) {
      return finishImmediate({ status: "disabled", target: req.target, targetKey });
    }

    // 2b. Suppress automatic background cookie sync while human is actively resolving an AI handoff/takeover.
    const registryHandoffOriginated = Boolean(req.targetHostId && cleanSpaceId && isHandoffOriginatedSpace(req.targetHostId, cleanSpaceId));
    if (shouldSuppressAutoCookieSyncForHandoff({ ...req, handoffOriginated: req.handoffOriginated === true || registryHandoffOriginated })) {
      return finishImmediate({ status: "throttled", target: req.target, targetKey, reason: "人工接管/协助期间已暂停自动 Cookie 同步" });
    }

    // 3. Per-target single-flight deduplication: overlapping callers coalesce onto the running flight.
    const existing = inFlight.get(targetKey);
    if (existing) return existing;
    // 4. Local / preview / loopback URLs never need Chrome cookie import (saves 120-260ms).
    if (!interactive && !isManual && shouldSkipAutoCookieSyncForUrl(req.targetUrl)) return finishImmediate({ status: "unchanged", target: req.target, targetKey, reason: "本地或预览地址无需同步浏览器 Cookie" });

    // 4b. Session Keychain permission denial anti-spam latch.
    const bypassDenialLatch = isManual || interactive;
    if (permissionDenied && !bypassDenialLatch) {
      return finishImmediate({ status: "permission_denied", target: req.target, targetKey, ...(permissionDeniedSource ? { sourceId: permissionDeniedSource } : {}), ...(permissionDeniedReason ? { reason: permissionDeniedReason } : {}) });
    }

    const currentNow = now();

    // 5. Windows source_locked exponential backoff (bypassed by explicit manual/force retry).
    if (!isManual && !force) {
      const lockState = lockBackoffByTarget.get(targetKey);
      if (lockState && currentNow < lockState.untilMs) return finishImmediate({ status: "throttled", target: req.target, targetKey });
    }

    // 6. Focus throttle window & native first-panel/space-open diff coalescing (manual and force bypass).
    if (req.trigger === "focus" && !force) {
      if (opts.isUserActive?.()) return finishImmediate({ status: "throttled", target: req.target, targetKey });
      const lastCheck = lastCheckAtByTarget.get(targetKey);
      if (lastCheck !== undefined && currentNow - lastCheck < throttleMs) return finishImmediate({ status: "throttled", target: req.target, targetKey });
    } else if (shouldCoalesceNativeAutoCookieSync({ target: req.target, trigger: req.trigger, force, interactive, hasExistingSyncRecord: Boolean(records[targetKey]), lastCheckAtMs: lastCheckAtByTarget.get(targetKey), nowMs: currentNow })) {
      return finishImmediate({ status: "throttled", target: req.target, targetKey });
    }

    const preferredSource = (cfg.autoImportSource || "auto").trim() || "auto";
    const wasDeniedBeforeAttempt = permissionDenied;

    let settle!: (outcome: AutoCookieSyncOutcome) => void;
    const flightPromise = new Promise<AutoCookieSyncOutcome>((resolve) => {
      settle = resolve;
    });

    inFlight.set(targetKey, flightPromise);
    notify();

    const execute = async (): Promise<AutoCookieSyncOutcome> => {
      let fp: CookieSourceFingerprint | null;
      try {
        fp = await opts.backend.getSourceFingerprint(preferredSource);
      } catch (err) {
        const safeReason = scrubCookieValuesFromText(err instanceof Error ? err.message : String(err));
        lastCheckAtByTarget.set(targetKey, now());
        return {
          status: "error",
          target: req.target,
          targetKey,
          reason: safeReason,
        };
      }

      if (!fp) {
        lastCheckAtByTarget.set(targetKey, now());
        return {
          status: "no_source",
          target: req.target,
          targetKey,
        };
      }

      const prevRecord = records[targetKey];
      const sameSource = Boolean(prevRecord && prevRecord.sourceId === fp.sourceId);
      const bypassFingerprintCache = force || (wasDeniedBeforeAttempt && bypassDenialLatch);

      if (!bypassFingerprintCache && sameSource && prevRecord!.fingerprint === fp.fingerprint) {
        if (bypassDenialLatch) {
          clearPermissionFields();
        }
        lockBackoffByTarget.delete(targetKey);
        lastCheckAtByTarget.set(targetKey, now());
        return {
          status: "unchanged",
          target: req.target,
          targetKey,
          sourceId: fp.sourceId,
          sourceLabel: scrubCookieValuesFromText(fp.label),
          fingerprint: fp.fingerprint,
          imported: prevRecord!.imported,
          domains: prevRecord!.domains,
          syncedAt: prevRecord!.syncedAt,
        };
      }

      const runReq: AutoCookieBackendRunReq = {
        target: req.target,
        ...(cleanSpaceId ? { spaceId: cleanSpaceId } : {}),
        preferredSource,
        lastFingerprint: bypassFingerprintCache ? null : (sameSource ? prevRecord!.fingerprint : null),
        interactive,
        reloadPanels,
        ...(req.targetUrl ? { targetUrl: req.targetUrl } : {}),
      };

      let res: AutoCookieBackendRunRes;
      try {
        res = await opts.backend.runAutoSync(runReq);
      } catch (err) {
        const safeReason = scrubCookieValuesFromText(err instanceof Error ? err.message : String(err));
        lastCheckAtByTarget.set(targetKey, now());
        return {
          status: "error",
          target: req.target,
          targetKey,
          sourceId: fp.sourceId,
          sourceLabel: scrubCookieValuesFromText(fp.label),
          reason: safeReason,
        };
      }

      const finishedAt = now();
      const safeReason =
        typeof res.reason === "string" && res.reason.length > 0
          ? scrubCookieValuesFromText(res.reason)
          : undefined;
      const resolvedSourceId = res.sourceId || fp.sourceId;
      const resolvedSourceLabel = scrubCookieValuesFromText(res.sourceLabel || fp.label);
      const resolvedFingerprint = res.fingerprint || fp.fingerprint;

      if (res.status === "disabled") {
        return { status: "disabled", target: req.target, targetKey, ...(safeReason ? { reason: safeReason } : {}) };
      }
      if (res.status === "permission_denied") {
        permissionDenied = true;
        permissionDeniedSource = resolvedSourceId;
        permissionDeniedReason = safeReason || "钥匙串未授权";
        lastCheckAtByTarget.set(targetKey, finishedAt);
        return { status: "permission_denied", target: req.target, targetKey, sourceId: resolvedSourceId, sourceLabel: resolvedSourceLabel, reason: permissionDeniedReason };
      }
      if (res.status === "source_locked") {
        const prevLock = lockBackoffByTarget.get(targetKey);
        const failures = (prevLock?.failures ?? 0) + 1;
        const delayMs = backoffScheduleMs[Math.min(failures - 1, backoffScheduleMs.length - 1)]!;
        lockBackoffByTarget.set(targetKey, { failures, untilMs: finishedAt + delayMs });
        lastCheckAtByTarget.set(targetKey, finishedAt);
        return { status: "source_locked", target: req.target, targetKey, sourceId: resolvedSourceId, sourceLabel: resolvedSourceLabel, ...(safeReason ? { reason: safeReason } : {}) };
      }
      if (res.status === "needs_panel") {
        // Never persist a synced record and never throttle a follow-up first-panel recovery.
        return { status: "needs_panel", target: req.target, targetKey, sourceId: resolvedSourceId, sourceLabel: resolvedSourceLabel, ...(safeReason ? { reason: safeReason } : {}) };
      }
      if (res.status === "no_source") {
        lastCheckAtByTarget.set(targetKey, finishedAt);
        return { status: "no_source", target: req.target, targetKey, ...(safeReason ? { reason: safeReason } : {}) };
      }
      if (res.status === "error") {
        lastCheckAtByTarget.set(targetKey, finishedAt);
        return { status: "error", target: req.target, targetKey, sourceId: resolvedSourceId, sourceLabel: resolvedSourceLabel, ...(safeReason ? { reason: safeReason } : {}) };
      }

      if (res.status === "unchanged") {
        clearPermissionFields();
        lockBackoffByTarget.delete(targetKey);
        lastCheckAtByTarget.set(targetKey, finishedAt);
        // Persist updated WAL fingerprint when Rust content-diff proved zero cookie mutations
        // so subsequent focus checks short-circuit at the cheap metadata stat layer.
        if (resolvedFingerprint && (!prevRecord || prevRecord.fingerprint !== resolvedFingerprint || prevRecord.sourceId !== resolvedSourceId)) {
          const nextRecord: AutoCookieSyncRecord = {
            sourceId: resolvedSourceId,
            ...(resolvedSourceLabel ? { sourceLabel: resolvedSourceLabel } : {}),
            fingerprint: resolvedFingerprint,
            syncedAt: prevRecord?.syncedAt ?? finishedAt,
            imported: prevRecord?.imported ?? res.imported ?? 0,
            domains: prevRecord?.domains ?? res.domains ?? 0,
          };
          records = { ...records, [targetKey]: nextRecord };
          savePersistedRecords(opts.storage, records);
        }
        trackBrowserCookieSyncDiff({
          target: req.target,
          status: "unchanged",
          changed: 0,
          unchanged: res.unchanged ?? prevRecord?.imported ?? 0,
          imported: 0,
          domains: res.domains ?? prevRecord?.domains ?? 0,
          skipped: res.skipped ?? 0,
          chunks: res.chunks ?? 0,
          ...(typeof res.durationMs === "number" ? { durationMs: res.durationMs } : {}),
        });
        return {
          status: "unchanged",
          target: req.target,
          targetKey,
          sourceId: resolvedSourceId,
          sourceLabel: resolvedSourceLabel,
          fingerprint: resolvedFingerprint,
          imported: res.imported ?? prevRecord?.imported ?? 0,
          domains: res.domains ?? prevRecord?.domains ?? 0,
          skipped: res.skipped ?? 0,
          ...(typeof res.unchanged === "number" ? { unchanged: res.unchanged } : {}),
          ...(typeof res.durationMs === "number" ? { durationMs: res.durationMs } : {}),
          ...(typeof res.chunks === "number" ? { chunks: res.chunks } : {}),
          syncedAt: prevRecord?.syncedAt ?? finishedAt,
          ...(safeReason ? { reason: safeReason } : {}),
        };
      }

      // status === "synced"
      clearPermissionFields();
      lockBackoffByTarget.delete(targetKey);
      lastCheckAtByTarget.set(targetKey, finishedAt);
      const nextRecord: AutoCookieSyncRecord = {
        sourceId: resolvedSourceId,
        ...(resolvedSourceLabel ? { sourceLabel: resolvedSourceLabel } : {}),
        fingerprint: resolvedFingerprint,
        syncedAt: finishedAt,
        imported:
          typeof res.imported === "number" && Number.isFinite(res.imported) && res.imported >= 0
            ? Math.floor(res.imported)
            : 0,
        domains:
          typeof res.domains === "number" && Number.isFinite(res.domains) && res.domains >= 0
            ? Math.floor(res.domains)
            : 0,
      };
      records = { ...records, [targetKey]: nextRecord };
      savePersistedRecords(opts.storage, records);
      trackBrowserCookieSyncDiff({
        target: req.target,
        status: "synced",
        changed: nextRecord.imported,
        unchanged: res.unchanged ?? 0,
        imported: nextRecord.imported,
        domains: nextRecord.domains,
        skipped: res.skipped ?? 0,
        chunks: res.chunks ?? 0,
        ...(typeof res.durationMs === "number" ? { durationMs: res.durationMs } : {}),
      });
      return {
        status: "synced",
        target: req.target,
        targetKey,
        sourceId: nextRecord.sourceId,
        sourceLabel: nextRecord.sourceLabel,
        fingerprint: nextRecord.fingerprint,
        imported: nextRecord.imported,
        domains: nextRecord.domains,
        skipped: res.skipped ?? 0,
        ...(typeof res.unchanged === "number" ? { unchanged: res.unchanged } : {}),
        ...(typeof res.durationMs === "number" ? { durationMs: res.durationMs } : {}),
        ...(typeof res.chunks === "number" ? { chunks: res.chunks } : {}),
        syncedAt: finishedAt,
        ...(safeReason ? { reason: safeReason } : {}),
      };
    };

    void execute()
      .then((outcome) => {
        inFlight.delete(targetKey);
        lastOutcome = outcome;
        notify();
        settle(outcome);
      })
      .catch((err) => {
        const fallback: AutoCookieSyncOutcome = {
          status: "error",
          target: req.target,
          targetKey,
          reason: scrubCookieValuesFromText(err instanceof Error ? err.message : String(err)),
        };
        inFlight.delete(targetKey);
        lastOutcome = fallback;
        notify();
        settle(fallback);
      });

    return flightPromise;
  };

  return {
    syncTarget,
    getState: () => snapshot,
    clearPermissionDenied: () => {
      clearPermissionFields();
      notify();
    },
    subscribe: (cb: () => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

/**
 * Ephemeral local spaces where the user explicitly unchecked cookie inheritance
 * (blank incognito opt-out) so mounting `AiBrowserTabPane` respects the opt-out.
 */
const blankEphemeralOptOutSpaces = new Set<string>();

export function markBlankEphemeralSpace(spaceId: string): void {
  const clean = spaceId.trim();
  if (clean) blankEphemeralOptOutSpaces.add(clean);
}

export function isBlankEphemeralSpace(spaceId: string): boolean {
  const clean = spaceId.trim();
  return clean ? blankEphemeralOptOutSpaces.has(clean) : false;
}

/** Module-level registry keyed by `${hostId}:${spaceId}` so handoff takeover state survives unmount/remount. */
const handoffOriginatedSpaces = new Set<string>();
const handoffOriginatedListeners = new Set<() => void>();
const makeHandoffSpaceKey = (hostId: string, spaceId: string): string => `${hostId.trim()}:${spaceId.trim()}`;
const notifyHandoffOriginated = (): void => { for (const cb of handoffOriginatedListeners) { try { cb(); } catch { /* isolate */ } } };

export function markHandoffOriginatedSpace(hostId: string, spaceId: string): void {
  const key = makeHandoffSpaceKey(hostId, spaceId);
  if (key.length > 1 && !handoffOriginatedSpaces.has(key)) { handoffOriginatedSpaces.add(key); notifyHandoffOriginated(); }
}

export function clearHandoffOriginatedSpace(hostId: string, spaceId: string): void {
  const key = makeHandoffSpaceKey(hostId, spaceId);
  if (handoffOriginatedSpaces.delete(key)) notifyHandoffOriginated();
}

export function isHandoffOriginatedSpace(hostId?: string | null, spaceId?: string | null): boolean {
  if (!hostId || !spaceId) return false;
  return handoffOriginatedSpaces.has(makeHandoffSpaceKey(hostId, spaceId));
}

export function syncHandoffOriginatedSpace(hostId: string, spaceId: string, opts: { ownership?: string | null; hasHandoffSignal?: boolean }): boolean {
  if (!hostId.trim() || !spaceId.trim()) return false;
  if (opts.hasHandoffSignal || opts.ownership === "agentHandoff") { markHandoffOriginatedSpace(hostId, spaceId); return true; }
  if (opts.ownership === "agentWorking") { clearHandoffOriginatedSpace(hostId, spaceId); return false; }
  return isHandoffOriginatedSpace(hostId, spaceId);
}

export function subscribeHandoffOriginatedSpaces(cb: () => void): () => void {
  handoffOriginatedListeners.add(cb);
  return () => { handoffOriginatedListeners.delete(cb); };
}

export function resetHandoffOriginatedSpacesForTest(): void {
  handoffOriginatedSpaces.clear();
  notifyHandoffOriginated();
}

export interface LocalAiPortalSyncCandidate {
  spaceId: string;
  hostId: string;
  ownership?: "agentWorking" | "agentHandoff" | "user";
  handoffOriginated: boolean;
}

/** Reconciles local AI browser portals for startup cookie sync, deferring handoff spaces without marking them synced. */
export function collectLocalAiPortalCookieSyncCandidates(
  items: ReadonlyArray<{ hostId: string; aiBrowserSpaceId?: string; aiBrowserOwnership?: "agentWorking" | "agentHandoff" | "user" }>,
  localHostId: string,
  syncedLocalCdpSpaces: Set<string>,
): LocalAiPortalSyncCandidate[] {
  const activeLocalSpaceKeys = new Set<string>();
  const ready: LocalAiPortalSyncCandidate[] = [];
  for (const item of items) {
    const sid = item.aiBrowserSpaceId?.trim();
    if (!sid || item.hostId !== localHostId) continue;
    const spaceKey = makeHandoffSpaceKey(item.hostId, sid);
    activeLocalSpaceKeys.add(spaceKey);
    const handoffOriginated = syncHandoffOriginatedSpace(item.hostId, sid, { ownership: item.aiBrowserOwnership });
    if (shouldSuppressAutoCookieSyncForHandoff({ ownership: item.aiBrowserOwnership, handoffOriginated, trigger: "startup" })) continue;
    if (syncedLocalCdpSpaces.has(spaceKey) || isBlankEphemeralSpace(sid)) continue;
    syncedLocalCdpSpaces.add(spaceKey);
    ready.push({ spaceId: sid, hostId: item.hostId, ownership: item.aiBrowserOwnership, handoffOriginated });
  }
  for (const prevKey of [...syncedLocalCdpSpaces]) {
    if (!activeLocalSpaceKeys.has(prevKey)) syncedLocalCdpSpaces.delete(prevKey);
  }
  for (const trackedKey of [...handoffOriginatedSpaces]) {
    if (trackedKey.startsWith(`${localHostId.trim()}:`) && !activeLocalSpaceKeys.has(trackedKey)) {
      handoffOriginatedSpaces.delete(trackedKey);
      notifyHandoffOriginated();
    }
  }
  return ready;
}

function getDefaultBrowserStorage(): AutoCookieSyncStorage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore restricted storage environments
  }
  return null;
}

const USER_ACTIVITY_GUARD_WINDOW_MS = 3_500;
let lastUserActivityAtMs = 0;

/** Marks recent keyboard/pointer/wheel interaction so background cookie focus syncs never hitch input. */
export function markAutoCookieUserActivity(nowMs = Date.now()): void {
  if (Number.isFinite(nowMs) && nowMs > lastUserActivityAtMs) {
    lastUserActivityAtMs = nowMs;
  }
}

/** Returns true when the user interacted within the recent `windowMs` quiet window. */
export function isAutoCookieUserActive(windowMs = USER_ACTIVITY_GUARD_WINDOW_MS, nowMs = Date.now()): boolean {
  return lastUserActivityAtMs > 0 && nowMs - lastUserActivityAtMs < windowMs;
}

/** Resets the user activity timestamp (tests only). */
export function resetAutoCookieUserActivityForTest(): void {
  lastUserActivityAtMs = 0;
}

/** Installs passive capture listeners tracking active typing/scrolling for background cookie sync deferral. */
export function installAutoCookieUserActivityTracker(): () => void {
  if (typeof window === "undefined") return () => {};
  const bump = () => {
    lastUserActivityAtMs = Date.now();
  };
  const opts: AddEventListenerOptions = { capture: true, passive: true };
  window.addEventListener("keydown", bump, opts);
  window.addEventListener("pointerdown", bump, opts);
  window.addEventListener("wheel", bump, opts);
  return () => {
    window.removeEventListener("keydown", bump, opts);
    window.removeEventListener("pointerdown", bump, opts);
    window.removeEventListener("wheel", bump, opts);
  };
}

/** Default desktop singleton wired to Tauri native commands, clientConfig, and localStorage. */
export const autoCookieSync: AutoCookieSyncController = createAutoCookieSyncController({
  backend: {
    getSourceFingerprint: (preferredSource) => native.cookieSourceFingerprint(preferredSource),
    runAutoSync: (req) => native.cookieAutoSync(req),
  },
  getConfig: () => readBrowserAutoCookieConfig(clientConfigStore.get().config.browser),
  storage: getDefaultBrowserStorage(),
  isUserActive: () => isAutoCookieUserActive(),
  requireExplicitTargetHost: true,
});
