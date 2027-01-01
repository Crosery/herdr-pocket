/**
 * The relay's event log: one SQLite row per event (relay's own, plus what
 * phones and computers upload), and one readable journal line for each event
 * the relay itself records. Rows are redacted and clipped before they are
 * stored; tokens and keys never reach the table or the journal.
 */
import { clipCodePoints as clipText, type Device, type LogEntry, type LogLevel } from "@herdr-pocket/protocol";
import type { Store } from "./store.ts";
import type { EventInput, EventQuery, EventRow } from "./eventTypes.ts";
export type { EventInput };
import {
  DEFAULT_EVENT_MAX_ROWS,
  DEFAULT_EVENT_RETENTION_MS,
  NOISY_INFO_RETENTION_MS,
  redactSensitiveText,
  sanitizeEventDataValue,
} from "./eventRetention.ts";
import {
  extractAppVersionHint,
  mapClientLogToPrivacyTelemetry,
  mapRelayEventToPrivacyTelemetry,
  normalizeAppVersion,
  normalizeTelemetryPlatform,
  resolvePersistedDevicePlatform,
} from "./telemetryPersistence.ts";
import type { SanitizedTelemetryEvent } from "./privacyTelemetry.ts";

export interface RelayLogEntry extends LogEntry {
  platform?: string;
  appVersion?: string;
}

export interface EventIngestMeta {
  userAgent?: string;
  appVersionHeader?: string;
}

export interface EventLogOptions {
  /** One readable line per relay event (systemd journal). */
  journal?: (line: string) => void;
  deviceName?: (id: string) => string | undefined;
  retentionMs?: number;
  noisyInfoRetentionMs?: number;
  maxRows?: number;
  noisyInfoMaxRows?: number;
  relayVersion?: string;
  onTelemetryEvent?: (ev: SanitizedTelemetryEvent) => void;
  now?: () => number;
}

export const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];
const RETENTION_MS = DEFAULT_EVENT_RETENTION_MS;
const MAX_ROWS = DEFAULT_EVENT_MAX_ROWS;
const MSG_MAX = 500;
const DATA_MAX = 4000;
const VALUE_MAX = 500;
const BATCH_MAX = 500;
/** Lines one device may upload per window; the rest of a flood is dropped with one note. */
const CLIENT_BUDGET = 50_000;
const CLIENT_WINDOW_MS = 10 * 60_000;
const PRUNE_EVERY = 500;
const MAX_DEDUP_KEYS_PER_DEVICE = 10_000;

/** Removes anything shaped like a credential, stream ticket, or personal home-directory path. */
export function redact(s: string): string {
  return redactSensitiveText(s);
}

export { clipText };

/** Strings redacted & clipped recursively, nesting flattened to JSON, the whole capped; undefined when empty. */
function packData(data: Record<string, unknown> | undefined): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const sanitized = sanitizeEventDataValue(data, VALUE_MAX) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sanitized)) {
    if (v === undefined) continue;
    if (typeof v === "string") out[k] = clipText(v, VALUE_MAX);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else out[k] = clipText(redact(JSON.stringify(v) ?? ""), VALUE_MAX);
  }
  if (!Object.keys(out).length) return undefined;
  let json = redact(JSON.stringify(out));
  if (json.length > DATA_MAX) json = JSON.stringify({ clipped: json.slice(0, DATA_MAX) });
  return json;
}

/** `30s`, `15m`, `1h`, `2d`, or epoch ms. */
export function parseSince(v: string | null | undefined, now: number): number | undefined {
  if (!v) return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i.exec(v.trim());
  if (m) return now - Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]!.toLowerCase() as "s"]!;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
}

/** Levels at or above `min`. */
export function levelsFrom(min: string | null | undefined): LogLevel[] | undefined {
  const i = LEVELS.indexOf((min ?? "") as LogLevel);
  return i > 0 ? LEVELS.slice(i) : undefined;
}

export class EventLog {
  private store: Store;
  private opts: EventLogOptions;
  private sincePrune = 0;
  private budgets = new Map<string, { n: number; since: number; noted: boolean }>();
  private seenClientSeqs = new Map<string, Set<string>>();

  constructor(store: Store, opts: EventLogOptions = {}) {
    this.store = store;
    this.opts = opts;
    this.prune();
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** A relay event: stored and written to the journal. */
  record(ev: EventInput): void {
    const level = LEVELS.includes(ev.level as LogLevel) ? ev.level! : "info";
    const msg = clipText(redact(ev.msg.replace(/\s+/g, " ").trim()), MSG_MAX);
    const data = packData(ev.data);
    const platform = resolvePersistedDevicePlatform(ev.platform, { data: ev.data });
    const appVersion =
      normalizeAppVersion(ev.appVersion) ??
      normalizeAppVersion(ev.data?.appVersion) ??
      normalizeAppVersion(this.opts.relayVersion);
    const nowTs = this.now();
    this.opts.journal?.(this.line({ kind: ev.kind, level, msg, data, device: ev.device }));
    this.write([
      {
        ts: nowTs,
        source: "relay",
        device: ev.device,
        kind: clipKind(ev.kind),
        level,
        msg,
        data,
        platform,
        appVersion,
      },
    ]);
    if (this.opts.onTelemetryEvent) {
      const mapped = mapRelayEventToPrivacyTelemetry(
        { kind: ev.kind, level, ts: nowTs, data: ev.data },
        { platform: normalizeTelemetryPlatform(ev.platform, { data: ev.data }), appVersion, nowMs: nowTs },
      );
      if (mapped) {
        try { this.opts.onTelemetryEvent(mapped); } catch { /* telemetry bridge never disrupts event log recording */ }
      }
    }
  }

  /** Lines a phone or computer uploaded; returns how many were durably stored or already deduplicated. */
  ingest(device: Device, entries: unknown, meta?: EventIngestMeta): number {
    if (!Array.isArray(entries)) return 0;
    const t = this.now();
    let b = this.budgets.get(device.id);
    if (!b || t - b.since > CLIENT_WINDOW_MS) {
      b = { n: 0, since: t, noted: false };
      this.budgets.set(device.id, b);
    }
    const rows: EventRow[] = [];
    const newDedupKeys: string[] = [];
    const journalLines: string[] = [];
    const telemetryEvents: Array<ReturnType<typeof mapClientLogToPrivacyTelemetry>> = [];
    const batchSeen = new Set<string>();
    let duplicateCount = 0;
    let projectedBudget = b.n;
    let budgetExceededNow = false;
    let bestPlatform: string | undefined;
    let bestVersion: string | undefined;
    let seen = this.seenClientSeqs.get(device.id);
    if (!seen) {
      seen = new Set<string>();
      this.seenClientSeqs.set(device.id, seen);
    }
    const hasPersistentDedup =
      typeof (this.store as { hasEventDedup?: (d: string, k: string) => boolean }).hasEventDedup === "function"
        ? (k: string) => (this.store as { hasEventDedup: (d: string, k: string) => boolean }).hasEventDedup(device.id, k)
        : null;
    for (const raw of entries.slice(0, BATCH_MAX)) {
      if (!raw || typeof raw !== "object") continue;
      const e = raw as Record<string, unknown>;
      if (typeof e.msg !== "string" || !e.msg.trim()) continue;
      const rawData = e.data && typeof e.data === "object" && !Array.isArray(e.data) ? (e.data as Record<string, unknown>) : undefined;
      const runTag = typeof rawData?._run === "string" && rawData._run.length <= 48 ? rawData._run : "";
      const seqNum = typeof rawData?._seq === "number" && Number.isSafeInteger(rawData._seq) && rawData._seq > 0 ? rawData._seq : 0;
      const dedupKey = runTag && seqNum > 0 ? `${runTag}:${seqNum}` : "";
      if (dedupKey && (seen.has(dedupKey) || batchSeen.has(dedupKey) || hasPersistentDedup?.(dedupKey))) {
        // Idempotent retry after lost ACK (in-process or across restarts): acknowledge without duplicating.
        duplicateCount += 1;
        continue;
      }
      if (projectedBudget >= CLIENT_BUDGET) {
        budgetExceededNow = true;
        break;
      }
      projectedBudget += 1;
      if (dedupKey) {
        batchSeen.add(dedupKey);
        newDedupKeys.push(dedupKey);
      }
      const ts = typeof e.ts === "number" && Math.abs(e.ts - t) < 7 * 86_400_000 ? e.ts : t;
      const level = LEVELS.includes(e.level as LogLevel) ? (e.level as LogLevel) : "info";
      const kind = typeof e.kind === "string" && e.kind.trim() ? clipKind(e.kind) : "client";
      const msg = clipText(redact(e.msg.replace(/\s+/g, " ").trim()), MSG_MAX);
      const data = rawData ? packData(rawData) : undefined;
      const granularPlatform = normalizeTelemetryPlatform(typeof e.platform === "string" ? e.platform : undefined, {
        existingPlatform: device.platform,
        deviceName: device.name,
        userAgent: meta?.userAgent,
        data: rawData,
      });
      const platform = granularPlatform ?? resolvePersistedDevicePlatform(device.platform, { deviceName: device.name, userAgent: meta?.userAgent });
      const appVersion = extractAppVersionHint({
        entry: e,
        deviceVersion: device.version,
        headerVersion: meta?.appVersionHeader,
      });
      if (granularPlatform) bestPlatform = granularPlatform;
      if (appVersion) bestVersion = appVersion;
      rows.push({ ts, source: device.kind, device: device.id, kind, level, msg, data, platform, appVersion, ...(dedupKey ? { dedupKey } : {}) });
      if (this.opts.onTelemetryEvent) {
        const mapped = mapClientLogToPrivacyTelemetry(
          { kind, level, ts, data: rawData },
          { platform: granularPlatform, appVersion, nowMs: t },
        );
        if (mapped) telemetryEvents.push(mapped);
      }
      if (level === "warn" || level === "error") {
        journalLines.push(this.line({ kind: `${device.kind}.${kind}`, level, msg, data, device: device.id }));
      }
    }
    // Commit rows to SQLite BEFORE updating dedup/budget state; propagate write errors honestly.
    if (rows.length > 0) {
      this.store.putEvents(rows);
      this.sincePrune += rows.length;
      if (this.sincePrune >= PRUNE_EVERY) this.prune();
    }
    b.n = projectedBudget;
    for (const dedupKey of newDedupKeys) {
      seen.add(dedupKey);
      if (seen.size > MAX_DEDUP_KEYS_PER_DEVICE) {
        const first = seen.values().next().value;
        if (first !== undefined) seen.delete(first);
      }
    }
    if (this.opts.onTelemetryEvent) {
      for (const mapped of telemetryEvents) {
        if (!mapped) continue;
        try { this.opts.onTelemetryEvent(mapped); } catch { /* telemetry bridge never disrupts event log ingest */ }
      }
    }
    for (const line of journalLines) this.opts.journal?.(line);
    if (bestPlatform || bestVersion) {
      try {
        this.store.touch(device.id, bestPlatform, bestVersion);
      } catch {
        // closing
      }
    }
    if (budgetExceededNow && !b.noted) {
      b.noted = true;
      this.record({ kind: "log", level: "warn", msg: `${device.name} uploaded more than ${CLIENT_BUDGET} lines in 10 minutes; dropping the rest for now`, device: device.id });
    }
    return rows.length + duplicateCount;
  }

  query(q: EventQuery): RelayLogEntry[] {
    return this.store.queryEvents(q).map((r) => {
      let data: Record<string, unknown> | undefined;
      try {
        data = r.data ? (JSON.parse(r.data) as Record<string, unknown>) : undefined;
      } catch {
        data = undefined;
      }
      return {
        id: r.id,
        ts: r.ts,
        source: r.source as LogEntry["source"],
        device: r.device,
        deviceName: r.device ? this.opts.deviceName?.(r.device) : undefined,
        kind: r.kind,
        level: r.level as LogLevel,
        msg: r.msg,
        data,
        ...(r.platform ? { platform: r.platform } : {}),
        ...(r.appVersion ? { appVersion: r.appVersion } : {}),
      };
    });
  }

  private write(rows: EventRow[]): void {
    if (!rows.length) return;
    try {
      this.store.putEvents(rows);
    } catch {
      return; // the store is closing; the journal line already went out
    }
    this.sincePrune += rows.length;
    if (this.sincePrune >= PRUNE_EVERY) this.prune();
  }

  private prune(): void {
    this.sincePrune = 0;
    try {
      this.store.pruneEventsTiered({
        nowMs: this.now(),
        retentionMs: this.opts.retentionMs ?? RETENTION_MS,
        noisyInfoRetentionMs: this.opts.noisyInfoRetentionMs ?? NOISY_INFO_RETENTION_MS,
        maxRows: this.opts.maxRows ?? MAX_ROWS,
        noisyInfoMaxRows: this.opts.noisyInfoMaxRows,
      });
    } catch {
      /* closing */
    }
  }

  private line(e: { kind: string; level: string; msg: string; data?: string; device?: string }): string {
    let extra = "";
    if (e.data) {
      try {
        extra = Object.entries(JSON.parse(e.data) as Record<string, unknown>)
          .map(([k, v]) => `${k}=${clipText(typeof v === "string" ? v.replace(/\s+/g, " ") : JSON.stringify(v), 80)}`)
          .join(" ");
      } catch {
        extra = "";
      }
    }
    const who = e.device ? (this.opts.deviceName?.(e.device) ?? e.device) : "";
    return `${e.kind}${e.level === "info" ? "" : ` ${e.level.toUpperCase()}`}${who ? ` [${who}]` : ""} ${e.msg}${extra ? ` | ${extra}` : ""}`;
  }
}

function clipKind(k: string): string {
  return k.toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40) || "event";
}

/** Parses `/v1/logs` query parameters into a bounded `EventQuery`. */
export function buildEventLogQuery(
  q: URLSearchParams,
  store: Pick<Store, "getDevice" | "listDevices">,
  now = Date.now(),
): EventQuery {
  let device = q.get("device")?.trim() || undefined;
  if (device && !store.getDevice(device)) {
    const all = store.listDevices();
    const want = device.toLowerCase();
    device = (all.find((d) => d.name.toLowerCase() === want) ?? all.find((d) => d.name.toLowerCase().includes(want)))?.id ?? device;
  }
  const after = Number(q.get("after"));
  return {
    since: parseSince(q.get("since"), now) ?? (Number.isFinite(after) && after > 0 ? undefined : now - 3_600_000),
    until: parseSince(q.get("until"), now),
    after: Number.isFinite(after) && after > 0 ? after : undefined,
    device,
    source: ["relay", "host", "viewer"].includes(q.get("source") ?? "") ? q.get("source")! : undefined,
    kind: q.get("kind")?.trim().slice(0, 40) || undefined,
    platform: q.get("platform")?.trim().slice(0, 32) || undefined,
    appVersion: q.get("appVersion")?.trim().slice(0, 32) || undefined,
    levels: levelsFrom(q.get("level") as LogLevel | null),
    text: q.get("text")?.trim().slice(0, 80) || undefined,
    limit: Math.min(Math.max(Number(q.get("limit")) || 200, 1), 2000),
  };
}
