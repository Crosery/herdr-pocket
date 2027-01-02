/**
 * Content-Free Allowlisted Structured Privacy Telemetry Pipeline.
 *
 * Security invariants:
 * - Strictly allowlists event names (`TELEMETRY_ALLOWED_EVENTS`) and exact top-level fields.
 * - Explicitly REJECTS any unknown field, nested object, email address, credential/JWT token,
 *   local file system path, or source-code snippet anywhere in the submitted payload.
 * - Never persists raw user text, IP addresses, paths, or account identifiers.
 */

export const TELEMETRY_ALLOWED_EVENTS = [
  "app.boot",
  "app.error",
  "app.boundary",
  "ws.connect",
  "ws.reconnect",
  "rpc.latency",
  "file.list",
  "file.read",
  "file.stream",
  "oss.upload",
  "oss.download",
  "oauth.login",
  "e2ee.sync",
  "assistant.turn",
  "assistant.tool",
  "assistant.capability",
  "assistant.wake",
  "plugin.setup",
  "social.turn",
  "social.delivery",
  "chat.deliver",
  "perf.fps",
  "perf.freeze",
  "perf.click",
  "perf.tap",
  "perf.host_lag",
  "perf.relay_lag",
  "perf.sqlite",
  "perf.ws_snapshot",
] as const;

export type TelemetryEventName = (typeof TELEMETRY_ALLOWED_EVENTS)[number];

export const TELEMETRY_ALLOWED_PLATFORMS = [
  "macos",
  "windows",
  "linux",
  "ios",
  "android",
  "harmony",
  "web",
] as const;

export type TelemetryPlatform = (typeof TELEMETRY_ALLOWED_PLATFORMS)[number];

export const TELEMETRY_BYTES_BUCKETS = [
  "0",
  "lt_16k",
  "16k_256k",
  "256k_4m",
  "4m_32m",
  "gt_32m",
] as const;

export type TelemetryBytesBucket = (typeof TELEMETRY_BYTES_BUCKETS)[number];

export interface SanitizedTelemetryEvent {
  readonly event: TelemetryEventName;
  readonly durationMs: number;
  readonly errorCode?: string;
  readonly platform: TelemetryPlatform;
  readonly appVersion: string;
  readonly statusCode?: number;
  readonly bytesBucket?: TelemetryBytesBucket;
  readonly cacheHit?: boolean;
  readonly ts: number;
}

export type TelemetryValidationResult =
  | { readonly ok: true; readonly event: SanitizedTelemetryEvent }
  | { readonly ok: false; readonly code: string; readonly message: string };

export const TELEMETRY_MAX_BATCH_SIZE = 50;
const TELEMETRY_RING_CAPACITY = 500;
const MAX_DURATION_MS = 3_600_000;

const ALLOWED_EVENTS_SET = new Set<string>(TELEMETRY_ALLOWED_EVENTS);
const ALLOWED_PLATFORMS_SET = new Set<string>(TELEMETRY_ALLOWED_PLATFORMS);
const ALLOWED_BUCKETS_SET = new Set<string>(TELEMETRY_BYTES_BUCKETS);
const ALLOWED_KEYS_SET = new Set<string>([
  "event",
  "durationMs",
  "errorCode",
  "platform",
  "appVersion",
  "statusCode",
  "bytesBucket",
  "cacheHit",
  "ts",
]);

const ERROR_CODE_RE = /^[a-z][a-z0-9_.-]{0,47}$/;
const APP_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$/;

const SENSITIVE_PATTERNS: readonly { readonly id: string; readonly re: RegExp }[] = [
  { id: "email", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { id: "jwt_or_bearer", re: /\b(?:Bearer\s+\S+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/i },
  { id: "api_key_or_token", re: /\b(?:sk-[A-Za-z0-9]{12,}|gh[pou]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|ya29\.[A-Za-z0-9_-]{12,})\b/ },
  { id: "filesystem_path", re: /(?:^|[\s"'=])(?:\/(?:Users|home|etc|var|opt|tmp|root)\/|[A-Za-z]:\\|\.\.[\\/])/i },
  { id: "code_snippet", re: /\b(?:SELECT\s+.+\s+FROM|function\s+\w+\s*\(|const\s+\w+\s*=|import\s+.+\s+from)\b/i },
];

/** Recursively scans any untrusted value for leaked emails, tokens, file paths, or code snippets. */
export function detectSensitiveTelemetryLeak(raw: unknown, depth = 0): string | null {
  if (depth > 6 || raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    for (const pat of SENSITIVE_PATTERNS) {
      if (pat.re.test(raw)) return pat.id;
    }
    return null;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const hit = detectSensitiveTelemetryLeak(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const keyHit = detectSensitiveTelemetryLeak(k, depth + 1);
      if (keyHit) return keyHit;
      const valHit = detectSensitiveTelemetryLeak(v, depth + 1);
      if (valHit) return valHit;
    }
  }
  return null;
}

/** Validates a single telemetry event against the strict content-free allowlist schema. */
export function validateTelemetryEvent(raw: unknown, nowMs = Date.now()): TelemetryValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "invalid_payload", message: "telemetry event must be a JSON object" };
  }

  const leak = detectSensitiveTelemetryLeak(raw);
  if (leak) {
    return { ok: false, code: "sensitive_data_rejected", message: `rejected sensitive payload (${leak})` };
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS_SET.has(key)) {
      return { ok: false, code: "unknown_field", message: `unknown telemetry field "${key}" is not allowed` };
    }
  }

  if (typeof obj.event !== "string" || !ALLOWED_EVENTS_SET.has(obj.event)) {
    return { ok: false, code: "invalid_event", message: "event name is not in the allowlist" };
  }
  if (typeof obj.durationMs !== "number" || !Number.isFinite(obj.durationMs) || obj.durationMs < 0 || obj.durationMs > MAX_DURATION_MS) {
    return { ok: false, code: "invalid_duration", message: `durationMs must be between 0 and ${MAX_DURATION_MS}` };
  }
  if (typeof obj.platform !== "string" || !ALLOWED_PLATFORMS_SET.has(obj.platform)) {
    return { ok: false, code: "invalid_platform", message: "platform is not in the allowlist" };
  }
  if (typeof obj.appVersion !== "string" || !APP_VERSION_RE.test(obj.appVersion)) {
    return { ok: false, code: "invalid_app_version", message: "appVersion must be a valid semver string" };
  }

  let errorCode: string | undefined;
  if (obj.errorCode !== undefined) {
    if (typeof obj.errorCode !== "string" || !ERROR_CODE_RE.test(obj.errorCode)) {
      return { ok: false, code: "invalid_error_code", message: "errorCode must match ^[a-z][a-z0-9_.-]{0,47}$" };
    }
    errorCode = obj.errorCode;
  }

  let statusCode: number | undefined;
  if (obj.statusCode !== undefined) {
    if (typeof obj.statusCode !== "number" || !Number.isInteger(obj.statusCode) || obj.statusCode < 100 || obj.statusCode > 599) {
      return { ok: false, code: "invalid_status_code", message: "statusCode must be an integer HTTP status in 100..599" };
    }
    statusCode = obj.statusCode;
  }

  let bytesBucket: TelemetryBytesBucket | undefined;
  if (obj.bytesBucket !== undefined) {
    if (typeof obj.bytesBucket !== "string" || !ALLOWED_BUCKETS_SET.has(obj.bytesBucket)) {
      return { ok: false, code: "invalid_bytes_bucket", message: "bytesBucket is not in the allowlist" };
    }
    bytesBucket = obj.bytesBucket as TelemetryBytesBucket;
  }

  let cacheHit: boolean | undefined;
  if (obj.cacheHit !== undefined) {
    if (typeof obj.cacheHit !== "boolean") {
      return { ok: false, code: "invalid_cache_hit", message: "cacheHit must be a boolean" };
    }
    cacheHit = obj.cacheHit;
  }

  const ts =
    typeof obj.ts === "number" && Number.isSafeInteger(obj.ts) && obj.ts > 0
      ? Math.min(obj.ts, nowMs + 60_000)
      : nowMs;

  return {
    ok: true,
    event: {
      event: obj.event as TelemetryEventName,
      durationMs: Math.round(obj.durationMs),
      ...(errorCode ? { errorCode } : {}),
      platform: obj.platform as TelemetryPlatform,
      appVersion: obj.appVersion,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(bytesBucket ? { bytesBucket } : {}),
      ...(cacheHit !== undefined ? { cacheHit } : {}),
      ts,
    },
  };
}

export interface PrivacyTelemetryHydrationSnapshot {
  acceptedTotal: number;
  byEvent: Map<string, { count: number; durationSum: number; errorCount: number }>;
  byPlatform: Map<string, number>;
  byVersion: Map<string, number>;
  recent: SanitizedTelemetryEvent[];
}

export interface TelemetryPersistence {
  loadHydrationSnapshot(ringCapacity: number): PrivacyTelemetryHydrationSnapshot;
  insertBatch(events: readonly SanitizedTelemetryEvent[]): void;
}

export interface TelemetryAggregateStats {
  readonly acceptedTotal: number;
  readonly rejectedTotal: number;
  readonly byEvent: Record<string, { readonly count: number; readonly avgDurationMs: number; readonly errorCount: number }>;
  readonly byPlatform: Record<string, number>;
  readonly byVersion: Record<string, number>;
}

export interface PrivacyTelemetryCollectorOptions {
  readonly store?: TelemetryPersistence;
}

/** Bounded collector (with optional SQLite persistence) accepting only schema-verified content-free telemetry batches. */
export class PrivacyTelemetryCollector {
  private readonly store?: TelemetryPersistence;
  private readonly ring: SanitizedTelemetryEvent[] = [];
  private acceptedTotal = 0;
  private rejectedTotal = 0;
  private readonly sums = new Map<string, { count: number; durationSum: number; errorCount: number }>();
  private readonly platformCounts = new Map<string, number>();
  private readonly versionCounts = new Map<string, number>();

  constructor(opts?: PrivacyTelemetryCollectorOptions) {
    this.store = opts?.store;
    if (this.store) {
      const snap = this.store.loadHydrationSnapshot(TELEMETRY_RING_CAPACITY);
      this.acceptedTotal = snap.acceptedTotal;
      for (const [k, v] of snap.byEvent.entries()) this.sums.set(k, { ...v });
      for (const [k, v] of snap.byPlatform.entries()) this.platformCounts.set(k, v);
      for (const [k, v] of snap.byVersion.entries()) this.versionCounts.set(k, v);
      for (const ev of snap.recent) this.ring.push(ev);
    }
  }

  private recordValidated(validated: readonly SanitizedTelemetryEvent[]): void {
    if (validated.length === 0) return;
    for (const ev of validated) {
      this.acceptedTotal += 1;
      this.ring.push(ev);
      if (this.ring.length > TELEMETRY_RING_CAPACITY) this.ring.shift();
      const cur = this.sums.get(ev.event) ?? { count: 0, durationSum: 0, errorCount: 0 };
      cur.count += 1;
      cur.durationSum += ev.durationMs;
      if (ev.errorCode) cur.errorCount += 1;
      this.sums.set(ev.event, cur);
      this.platformCounts.set(ev.platform, (this.platformCounts.get(ev.platform) ?? 0) + 1);
      this.versionCounts.set(ev.appVersion, (this.versionCounts.get(ev.appVersion) ?? 0) + 1);
    }
    try {
      this.store?.insertBatch(validated);
    } catch {
      // Closing DB never breaks telemetry ingestion.
    }
  }

  /** Accepts a single pre-validated or allowlist-checked internal Relay telemetry event without inflating `rejectedTotal`. */
  recordInternal(rawEvent: unknown, nowMs = Date.now()): boolean {
    const check = validateTelemetryEvent(rawEvent, nowMs);
    if (!check.ok) return false;
    this.recordValidated([check.event]);
    return true;
  }

  ingestBatch(
    rawEvents: unknown,
    nowMs = Date.now(),
  ): { readonly ok: true; readonly accepted: number } | { readonly ok: false; readonly code: string; readonly message: string; readonly index?: number } {
    if (!Array.isArray(rawEvents) || rawEvents.length === 0) {
      this.rejectedTotal += 1;
      return { ok: false, code: "invalid_batch", message: "events must be a non-empty array" };
    }
    if (rawEvents.length > TELEMETRY_MAX_BATCH_SIZE) {
      this.rejectedTotal += 1;
      return { ok: false, code: "batch_too_large", message: `batch exceeds max size of ${TELEMETRY_MAX_BATCH_SIZE}` };
    }
    const validated: SanitizedTelemetryEvent[] = [];
    for (let i = 0; i < rawEvents.length; i += 1) {
      const check = validateTelemetryEvent(rawEvents[i], nowMs);
      if (!check.ok) {
        this.rejectedTotal += 1;
        return { ok: false, code: check.code, message: check.message, index: i };
      }
      validated.push(check.event);
    }

    this.recordValidated(validated);
    return { ok: true, accepted: validated.length };
  }

  recentEvents(limit = 50): SanitizedTelemetryEvent[] {
    const cap = Math.max(1, Math.min(TELEMETRY_RING_CAPACITY, Math.floor(limit)));
    return this.ring.slice(-cap);
  }

  stats(): TelemetryAggregateStats {
    const byEvent: Record<string, { count: number; avgDurationMs: number; errorCount: number }> = {};
    for (const [k, v] of this.sums.entries()) {
      byEvent[k] = {
        count: v.count,
        avgDurationMs: v.count > 0 ? Math.round(v.durationSum / v.count) : 0,
        errorCount: v.errorCount,
      };
    }
    const byPlatform: Record<string, number> = {};
    for (const [k, v] of this.platformCounts.entries()) byPlatform[k] = v;
    const byVersion: Record<string, number> = {};
    for (const [k, v] of this.versionCounts.entries()) byVersion[k] = v;
    return { acceptedTotal: this.acceptedTotal, rejectedTotal: this.rejectedTotal, byEvent, byPlatform, byVersion };
  }
}
