/**
 * Granular platform/appVersion normalization and SQLite persistence for PrivacyTelemetryCollector (M-04).
 *
 * Guarantees:
 * - Persists allowlisted, content-free telemetry records to SQLite (`privacy_telemetry_events`)
 *   with bounded row count & 14-day retention so `/v1/telemetry/stats` survives Relay restarts.
 * - Normalizes platform tags to granular targets (`ios`/`android`/`harmony`/`macos`/`windows`/`linux`/`web`)
 *   without ever downgrading an already-granular platform back to generic `"mobile"`.
 * - Bridges verified Relay / client lifecycle events into the allowlisted privacy collector
 *   through `validateTelemetryEvent` so zero PII/paths/tokens can ever enter.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  TELEMETRY_ALLOWED_PLATFORMS,
  validateTelemetryEvent,
  type SanitizedTelemetryEvent,
  type PrivacyTelemetryHydrationSnapshot,
  type TelemetryPersistence,
  type TelemetryEventName,
  type TelemetryPlatform,
} from "./privacyTelemetry.ts";

export const PRIVACY_TELEMETRY_MAX_ROWS = 50_000;
export const PRIVACY_TELEMETRY_RETENTION_MS = 14 * 86_400_000;
const PRIVACY_TELEMETRY_PRUNE_EVERY = 200;

const GRANULAR_PLATFORMS = new Set<string>(TELEMETRY_ALLOWED_PLATFORMS);
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$/;

function mapRawPlatformToken(raw: string | undefined | null): TelemetryPlatform | undefined {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return undefined;
  if (GRANULAR_PLATFORMS.has(s)) return s as TelemetryPlatform;
  if (s === "darwin" || s === "mac" || s === "osx" || s === "macbook" || s.startsWith("macos")) return "macos";
  if (s === "win32" || s === "win64" || s === "win" || s.startsWith("windows")) return "windows";
  if (s.startsWith("linux") || s === "ubuntu" || s === "debian" || s === "fedora" || s === "arch") return "linux";
  if (s === "iphone" || s === "ipad" || s === "ipados" || s.startsWith("ios")) return "ios";
  if (s.startsWith("android")) return "android";
  if (s === "harmonyos" || s === "ohos" || s === "openharmony" || s.startsWith("harmony")) return "harmony";
  if (s === "browser" || s === "h5" || s === "pwa" || s === "web") return "web";
  return undefined;
}

function inferPlatformFromFreeText(text: string | undefined | null): TelemetryPlatform | undefined {
  const s = (text ?? "").trim().toLowerCase();
  if (!s) return undefined;
  if (/\b(?:harmonyos|openharmony|ohos|arkui)\b/.test(s)) return "harmony";
  if (/\b(?:iphone|ipad|ipod|cfnetwork|ios)\b/.test(s)) return "ios";
  if (/\bandroid\b/.test(s)) return "android";
  if (/\b(?:macintosh|mac os x|macos|darwin|macbook)\b/.test(s)) return "macos";
  if (/\b(?:windows nt|win32|win64|windows)\b/.test(s)) return "windows";
  if (/\blinux\b/.test(s)) return "linux";
  return undefined;
}

export interface PlatformNormalizationHints {
  existingPlatform?: string | null;
  deviceName?: string | null;
  userAgent?: string | null;
  data?: Record<string, unknown>;
}

/**
 * Resolves the most granular platform tag (`ios`/`android`/`harmony`/`macos`/`windows`/`linux`/`web`).
 * Preserves an already-granular `existingPlatform` if the incoming value is only generic `"mobile"`/`"desktop"`.
 */
export function normalizeTelemetryPlatform(
  rawPlatform?: string | null,
  hints?: PlatformNormalizationHints,
): TelemetryPlatform | undefined {
  const direct = mapRawPlatformToken(rawPlatform);
  if (direct) return direct;

  const data = hints?.data;
  if (data) {
    const fromData =
      mapRawPlatformToken(typeof data.platform === "string" ? data.platform : undefined) ??
      mapRawPlatformToken(typeof data.os === "string" ? data.os : undefined) ??
      mapRawPlatformToken(typeof data.viewerPlatform === "string" ? data.viewerPlatform : undefined);
    if (fromData) return fromData;
  }

  const existing = mapRawPlatformToken(hints?.existingPlatform);
  if (existing) return existing;

  const fromUa = inferPlatformFromFreeText(hints?.userAgent);
  if (fromUa) return fromUa;

  const fromName = inferPlatformFromFreeText(hints?.deviceName);
  if (fromName) return fromName;

  return undefined;
}

/** Picks a non-generic platform string to persist on `devices`, falling back to trimmed raw value. */
export function resolvePersistedDevicePlatform(
  incoming?: string | null,
  hints?: PlatformNormalizationHints,
): string | undefined {
  const granular = normalizeTelemetryPlatform(incoming, hints);
  if (granular) return granular;
  const fallback = (incoming ?? hints?.existingPlatform ?? "").trim().toLowerCase().slice(0, 32);
  return fallback || undefined;
}

/** Extracts a sanitized semver `appVersion` string (without leading `v`) from entry/device/header hints. */
export function normalizeAppVersion(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().replace(/^v/i, "");
  return SEMVER_RE.test(clean) ? clean : undefined;
}

export function extractAppVersionHint(opts: {
  entry?: Record<string, unknown>;
  deviceVersion?: string | null;
  headerVersion?: string | null;
}): string | undefined {
  const data =
    opts.entry?.data && typeof opts.entry.data === "object" && !Array.isArray(opts.entry.data)
      ? (opts.entry.data as Record<string, unknown>)
      : undefined;
  return (
    normalizeAppVersion(opts.entry?.appVersion) ??
    normalizeAppVersion(data?.appVersion) ??
    normalizeAppVersion(data?.version) ??
    normalizeAppVersion(opts.headerVersion) ??
    normalizeAppVersion(opts.deviceVersion)
  );
}

export type { PrivacyTelemetryHydrationSnapshot };

export class PrivacyTelemetryStore implements TelemetryPersistence {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly maxRows: number;
  private readonly retentionMs: number;
  private readonly insertStmt: ReturnType<DatabaseSync["prepare"]>;
  private sincePrune = 0;

  constructor(
    db: DatabaseSync,
    opts?: { now?: () => number; maxRows?: number; retentionMs?: number },
  ) {
    this.db = db;
    this.now = opts?.now ?? (() => Date.now());
    this.maxRows = Math.max(100, Math.floor(opts?.maxRows ?? PRIVACY_TELEMETRY_MAX_ROWS));
    this.retentionMs = Math.max(60_000, Math.floor(opts?.retentionMs ?? PRIVACY_TELEMETRY_RETENTION_MS));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS privacy_telemetry_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        event TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        error_code TEXT,
        platform TEXT NOT NULL,
        app_version TEXT NOT NULL,
        status_code INTEGER,
        bytes_bucket TEXT,
        cache_hit INTEGER
      );
      CREATE INDEX IF NOT EXISTS privacy_telemetry_ts ON privacy_telemetry_events (ts);
      CREATE INDEX IF NOT EXISTS privacy_telemetry_event ON privacy_telemetry_events (event);
    `);
    this.insertStmt = this.db.prepare(
      `INSERT INTO privacy_telemetry_events
       (ts, event, duration_ms, error_code, platform, app_version, status_code, bytes_bucket, cache_hit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.prune();
  }

  insertBatch(events: readonly SanitizedTelemetryEvent[]): void {
    if (events.length === 0) return;
    if (events.length === 1) {
      const ev = events[0]!;
      this.insertStmt.run(
        ev.ts,
        ev.event,
        ev.durationMs,
        ev.errorCode ?? null,
        ev.platform,
        ev.appVersion,
        ev.statusCode ?? null,
        ev.bytesBucket ?? null,
        ev.cacheHit === undefined ? null : ev.cacheHit ? 1 : 0,
      );
    } else {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const ev of events) {
          this.insertStmt.run(
            ev.ts,
            ev.event,
            ev.durationMs,
            ev.errorCode ?? null,
            ev.platform,
            ev.appVersion,
            ev.statusCode ?? null,
            ev.bytesBucket ?? null,
            ev.cacheHit === undefined ? null : ev.cacheHit ? 1 : 0,
          );
        }
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // ignore rollback errors
        }
        throw err;
      }
    }
    this.sincePrune += events.length;
    if (this.sincePrune >= PRIVACY_TELEMETRY_PRUNE_EVERY) this.prune();
  }

  loadHydrationSnapshot(ringCapacity = 500): PrivacyTelemetryHydrationSnapshot {
    const aggRows = this.db
      .prepare(
        `SELECT event, COUNT(*) AS cnt, SUM(duration_ms) AS dur_sum,
                SUM(CASE WHEN error_code IS NOT NULL THEN 1 ELSE 0 END) AS err_cnt
         FROM privacy_telemetry_events GROUP BY event`,
      )
      .all() as Array<{ event: string; cnt: number; dur_sum: number | null; err_cnt: number | null }>;

    let acceptedTotal = 0;
    const byEvent = new Map<string, { count: number; durationSum: number; errorCount: number }>();
    for (const r of aggRows) {
      const count = Number(r.cnt) || 0;
      acceptedTotal += count;
      byEvent.set(r.event, {
        count,
        durationSum: Number(r.dur_sum) || 0,
        errorCount: Number(r.err_cnt) || 0,
      });
    }

    const byPlatform = new Map<string, number>();
    for (const r of this.db
      .prepare("SELECT platform, COUNT(*) AS cnt FROM privacy_telemetry_events GROUP BY platform")
      .all() as Array<{ platform: string; cnt: number }>) {
      byPlatform.set(r.platform, Number(r.cnt) || 0);
    }

    const byVersion = new Map<string, number>();
    for (const r of this.db
      .prepare("SELECT app_version, COUNT(*) AS cnt FROM privacy_telemetry_events GROUP BY app_version")
      .all() as Array<{ app_version: string; cnt: number }>) {
      byVersion.set(r.app_version, Number(r.cnt) || 0);
    }

    const recentRows = this.db
      .prepare(
        `SELECT ts, event, duration_ms, error_code, platform, app_version, status_code, bytes_bucket, cache_hit
         FROM privacy_telemetry_events ORDER BY id DESC LIMIT ?`,
      )
      .all(Math.max(1, ringCapacity)) as Array<{
      ts: number;
      event: string;
      duration_ms: number;
      error_code: string | null;
      platform: string;
      app_version: string;
      status_code: number | null;
      bytes_bucket: string | null;
      cache_hit: number | null;
    }>;

    const recent: SanitizedTelemetryEvent[] = recentRows.reverse().map((r) => ({
      event: r.event as TelemetryEventName,
      durationMs: Number(r.duration_ms) || 0,
      ...(r.error_code ? { errorCode: r.error_code } : {}),
      platform: r.platform as TelemetryPlatform,
      appVersion: r.app_version,
      ...(r.status_code !== null ? { statusCode: Number(r.status_code) } : {}),
      ...(r.bytes_bucket ? { bytesBucket: r.bytes_bucket as SanitizedTelemetryEvent["bytesBucket"] } : {}),
      ...(r.cache_hit !== null ? { cacheHit: r.cache_hit === 1 } : {}),
      ts: Number(r.ts) || 0,
    }));

    return { acceptedTotal, byEvent, byPlatform, byVersion, recent };
  }

  prune(): void {
    this.sincePrune = 0;
    try {
      this.db.prepare("DELETE FROM privacy_telemetry_events WHERE ts < ?").run(this.now() - this.retentionMs);
      const pivot = this.db
        .prepare("SELECT id FROM privacy_telemetry_events ORDER BY id DESC LIMIT 1 OFFSET ?")
        .get(this.maxRows) as { id: number } | undefined;
      if (pivot) {
        this.db.prepare("DELETE FROM privacy_telemetry_events WHERE id <= ?").run(pivot.id);
      }
    } catch {
      // closing
    }
  }
}

const SAFE_ERROR_CODE_RE = /^[a-z][a-z0-9_.-]{0,47}$/;

function sanitizeMetricErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "_").replace(/^[^a-z]+/, "").slice(0, 48);
  return SAFE_ERROR_CODE_RE.test(clean) ? clean : undefined;
}

/** Maps allowlisted uploaded client/host log entries into content-free privacy telemetry events. */
export function mapClientLogToPrivacyTelemetry(
  entry: { kind: string; level: string; ts: number; data?: Record<string, unknown> },
  ctx: { platform?: TelemetryPlatform; appVersion?: string; nowMs: number },
): SanitizedTelemetryEvent | null {
  if (!ctx.platform || !ctx.appVersion) return null;
  let event: TelemetryEventName | null = null;
  if (entry.kind === "sys.boot" || entry.kind === "sys.mobile_boot") event = "app.boot";
  else if (entry.kind === "app.error") event = "app.error";
  else if (entry.kind === "app.boundary") event = "app.boundary";
  else if (entry.kind === "perf.rpc") event = "rpc.latency";
  else if (entry.kind === "perf.fps") event = "perf.fps";
  else if (entry.kind === "perf.freeze") event = "perf.freeze";
  else if (entry.kind === "perf.click") event = "perf.click";
  else if (entry.kind === "perf.tap") event = "perf.tap";
  else if (entry.kind === "perf.host_lag") event = "perf.host_lag";
  else if (entry.kind === "chat" || entry.kind === "chat.deliver") event = "chat.deliver";
  else if (entry.kind === "files.read") event = "file.read";
  else if (entry.kind === "files.list") event = "file.list";
  else if (entry.kind === "files.preview.ready" || entry.kind === "files.preview.error") event = "file.stream";
  else if (entry.kind === "link.reconnect") event = "ws.reconnect";
  if (!event) return null;

  const data = entry.data ?? {};
  const durationKeys = [
    "ms",
    "durationMs",
    "totalMs",
    "blockMs",
    "latencyMs",
    "bootDurationMs",
    "frameMaxMs",
    "frameP95Ms",
    "rpcP95Ms",
    "rpcAvgMs",
    "maxMs",
    "p99Ms",
  ] as const;
  let rawDuration = 0;
  for (const key of durationKeys) {
    const val = data[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      rawDuration = val;
      break;
    }
  }
  const durationMs = Math.min(3_600_000, Math.round(rawDuration));
  const errorCode =
    sanitizeMetricErrorCode(
      data.errorCode ??
        data.code ??
        (event === "app.boundary" ? "app_boundary_error" : entry.level === "error" || event === "app.error" ? "client_error" : undefined),
    );
  const check = validateTelemetryEvent(
    {
      event,
      durationMs,
      platform: ctx.platform,
      appVersion: ctx.appVersion,
      ...(errorCode ? { errorCode } : {}),
      ts: entry.ts,
    },
    ctx.nowMs,
  );
  return check.ok ? check.event : null;
}

/** Maps Relay-originated assistant/capability/plugin lifecycle events into content-free privacy telemetry. */
export function mapRelayEventToPrivacyTelemetry(
  entry: { kind: string; level: string; ts: number; data?: Record<string, unknown> },
  ctx: { platform?: TelemetryPlatform; appVersion?: string; nowMs: number },
): SanitizedTelemetryEvent | null {
  if (!ctx.appVersion) return null;
  const platform: TelemetryPlatform = ctx.platform ?? normalizeTelemetryPlatform(process.platform) ?? "linux";
  let event: TelemetryEventName | null = null;
  if (entry.kind === "assistant.tool" && (entry.level === "warn" || entry.level === "error")) {
    event = "assistant.tool";
  } else if (entry.kind === "assistant.capability" && (entry.level === "warn" || entry.level === "error")) {
    event = "assistant.capability";
  } else if (entry.kind === "assistant.turn") {
    event = "assistant.turn";
  } else if (entry.kind === "wake" || entry.kind === "assistant.wake") {
    event = "assistant.wake";
  } else if (entry.kind === "social.turn") {
    event = "social.turn";
  } else if (entry.kind === "social.delivery") {
    event = "social.delivery";
  } else if (entry.kind === "chat" || entry.kind === "chat.deliver") {
    event = "chat.deliver";
  } else if (entry.kind === "app.boundary") {
    event = "app.boundary";
  } else if (entry.kind === "perf.relay_lag") {
    event = "perf.relay_lag";
  } else if (entry.kind === "perf.sqlite") {
    event = "perf.sqlite";
  } else if (entry.kind === "perf.ws_snapshot") {
    event = "perf.ws_snapshot";
  } else if (entry.kind === "perf.host_lag") {
    event = "perf.host_lag";
  } else if (entry.kind === "plugin.setup" && (entry.level === "warn" || entry.level === "error")) {
    event = "plugin.setup";
  }
  if (!event) return null;

  const data = entry.data ?? {};
  const rawDuration =
    typeof data.ms === "number"
      ? data.ms
      : typeof data.durationMs === "number"
        ? data.durationMs
        : typeof data.totalMs === "number"
          ? data.totalMs
          : typeof data.maxMs === "number"
            ? data.maxMs
            : 0;
  const durationMs = Number.isFinite(rawDuration) && rawDuration >= 0 ? Math.min(3_600_000, Math.round(rawDuration)) : 0;
  const rawStatus = typeof data.status === "number" ? data.status : typeof data.statusCode === "number" ? data.statusCode : undefined;
  const statusCode =
    typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
      ? rawStatus
      : undefined;
  const bytesBucket = typeof data.bytesBucket === "string" ? data.bytesBucket : undefined;
  const isFailure = entry.level === "warn" || entry.level === "error" || data.outcome === "failed_step";
  const errorCode = isFailure
    ? sanitizeMetricErrorCode(
        data.errorCode ?? data.decisionCode ?? data.code ?? (typeof data.outcome === "string" ? data.outcome : undefined) ?? `${event.replace(".", "_")}_failed`,
      )
    : undefined;
  const check = validateTelemetryEvent(
    {
      event,
      durationMs,
      platform,
      appVersion: ctx.appVersion,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(bytesBucket ? { bytesBucket } : {}),
      ...(errorCode ? { errorCode } : {}),
      ts: entry.ts,
    },
    ctx.nowMs,
  );
  return check.ok ? check.event : null;
}
