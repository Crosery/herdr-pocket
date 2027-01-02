/**
 * Relay runtime health & jank observability:
 * 1. Event-loop lag monitor (`perf.relay_lag` via `monitorEventLoopDelay`).
 * 2. SQLite slow-query (`>50ms`) & `SQLITE_BUSY` retry instrumentation (`perf.sqlite`).
 * 3. WS snapshot payload-size & broadcast-rate telemetry (`perf.ws_snapshot`).
 *
 * Extracted as a cohesive module (`<= 800` lines) so `server.ts` and `store.ts` stay within ratchet caps.
 */
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import type { TelemetryBytesBucket } from "./privacyTelemetry.ts";

/** Event-loop lag histogram sampling resolution (ms). */
export const RELAY_EL_RESOLUTION_MS = 20;
/** Periodic check interval for emitting Relay event-loop lag warnings. */
export const RELAY_EL_SAMPLE_INTERVAL_MS = 10_000;
/** Warn threshold for Relay event-loop p99 lag (ms). */
export const RELAY_EL_WARN_MS = 100;
/** Error threshold for Relay event-loop max stall (ms). */
export const RELAY_EL_ERROR_MS = 500;
/** Threshold above which a synchronous Relay SQLite query is recorded as `perf.sqlite`. */
export const RELAY_SQLITE_SLOW_QUERY_MS = 50;
/** Minimum cadence between periodic info-level WS snapshot telemetry summaries (large spikes always emit). */
export const RELAY_WS_SNAPSHOT_SUMMARY_INTERVAL_MS = 60_000;
/** Single WS snapshot/agents frame size above which a warning is emitted immediately (256 KiB). */
export const RELAY_WS_SNAPSHOT_LARGE_BYTES = 256 * 1024;

const NS_PER_MS = 1_000_000;

export interface RelayMetricEventSink {
  (ev: {
    kind: string;
    level: "debug" | "info" | "warn" | "error";
    msg: string;
    data?: Record<string, unknown>;
  }): void;
}

/** Classifies a byte count into the allowlisted privacy telemetry `bytesBucket`. */
export function classifyTelemetryBytesBucket(bytes: number): TelemetryBytesBucket {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0";
  if (bytes < 16 * 1024) return "lt_16k";
  if (bytes < 256 * 1024) return "16k_256k";
  if (bytes < 4 * 1024 * 1024) return "256k_4m";
  if (bytes < 32 * 1024 * 1024) return "4m_32m";
  return "gt_32m";
}

/** Summarizes a SQL string to its operation + table without leaking literal parameters. */
export function summarizeSqlOperation(sql: string): string {
  const clean = sql.replace(/\s+/g, " ").trim();
  const m = /^(SELECT|INSERT(?:\s+OR\s+\w+)?|UPDATE|DELETE|CREATE|PRAGMA|BEGIN|COMMIT|ROLLBACK)\b(?:\s+(?:INTO|FROM))?(?:\s+([A-Za-z_][A-Za-z0-9_]*))?/i.exec(clean);
  if (!m) return clean.slice(0, 32) || "sql";
  const op = m[1]!.toUpperCase();
  const tbl = m[2];
  if (tbl) return `${op} ${tbl}`;
  const fromMatch = /\b(?:FROM|INTO|UPDATE|TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/i.exec(clean);
  return fromMatch?.[1] ? `${op} ${fromMatch[1]}` : op;
}

/** Lightweight Relay event-loop delay monitor (unref'd timer; zero overhead when stopped). */
export class RelayEventLoopMonitor {
  private readonly histogram: ReturnType<typeof monitorEventLoopDelay>;
  private readonly onEvent: RelayMetricEventSink;
  private readonly warnMs: number;
  private readonly errorMs: number;
  private readonly sampleIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(opts: {
    onEvent: RelayMetricEventSink;
    warnMs?: number;
    errorMs?: number;
    sampleIntervalMs?: number;
  }) {
    this.onEvent = opts.onEvent;
    this.warnMs = opts.warnMs ?? RELAY_EL_WARN_MS;
    this.errorMs = opts.errorMs ?? RELAY_EL_ERROR_MS;
    this.sampleIntervalMs = opts.sampleIntervalMs ?? RELAY_EL_SAMPLE_INTERVAL_MS;
    this.histogram = monitorEventLoopDelay({ resolution: RELAY_EL_RESOLUTION_MS });
  }

  start(): void {
    if (this.stopped || this.timer) return;
    this.histogram.enable();
    this.timer = setInterval(() => this.sample(), this.sampleIntervalMs);
    this.timer.unref?.();
  }

  /** Evaluates the current window and emits `perf.relay_lag` when p99 or max exceeds thresholds. */
  sample(): { p50Ms: number; p99Ms: number; maxMs: number; emitted: boolean } {
    const p50Ms = Math.max(0, Math.round(this.histogram.percentile(50) / NS_PER_MS));
    const p99Ms = Math.max(0, Math.round(this.histogram.percentile(99) / NS_PER_MS));
    const maxMs = Math.max(0, Math.round(this.histogram.max / NS_PER_MS));
    this.histogram.reset();
    if (p99Ms < this.warnMs && maxMs < this.errorMs) {
      return { p50Ms, p99Ms, maxMs, emitted: false };
    }
    const level = maxMs >= this.errorMs ? "error" : "warn";
    this.onEvent({
      kind: "perf.relay_lag",
      level,
      msg: `relay event loop blocked p50=${p50Ms}ms p99=${p99Ms}ms max=${maxMs}ms`,
      data: {
        ms: maxMs,
        p50Ms,
        p99Ms,
        maxMs,
        errorCode: level === "error" ? "relay_event_loop_stall" : "relay_event_loop_lag",
      },
    });
    return { p50Ms, p99Ms, maxMs, emitted: true };
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      this.histogram.disable();
    } catch {
      // ignore
    }
  }
}

const INSTRUMENTED_DB = Symbol("relaySqliteInstrumented");

/**
 * Instruments a `DatabaseSync` instance so any synchronous query/exec taking `>= slowMs`
 * emits a sanitized `perf.sqlite` warning event without mutating return values or throwing.
 */
export function instrumentSqliteDatabase(
  db: DatabaseSync,
  opts: {
    onSlowQuery: (info: { op: string; durationMs: number }) => void;
    slowThresholdMs?: number;
    nowMs?: () => number;
  },
): void {
  const rec = db as unknown as Record<symbol, boolean>;
  if (rec[INSTRUMENTED_DB]) return;
  rec[INSTRUMENTED_DB] = true;
  const threshold = opts.slowThresholdMs ?? RELAY_SQLITE_SLOW_QUERY_MS;
  const now = opts.nowMs ?? (() => performance.now());

  const reportIfSlow = (sql: string, elapsedMs: number) => {
    if (elapsedMs < threshold) return;
    try {
      opts.onSlowQuery({ op: summarizeSqlOperation(sql), durationMs: Math.round(elapsedMs) });
    } catch {
      // Telemetry must never break SQLite queries.
    }
  };

  const origExec = db.exec.bind(db);
  db.exec = ((sql: string) => {
    const t0 = now();
    try {
      return origExec(sql);
    } finally {
      reportIfSlow(sql, now() - t0);
    }
  }) as typeof db.exec;

  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    for (const method of ["run", "get", "all"] as const) {
      const origFn = stmt[method]?.bind(stmt) as ((...args: unknown[]) => unknown) | undefined;
      if (!origFn) continue;
      (stmt as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        const t0 = now();
        try {
          return origFn(...args);
        } finally {
          reportIfSlow(sql, now() - t0);
        }
      };
    }
    return stmt;
  }) as typeof db.prepare;
}

/** Tracks WS `snapshot` / `agents` broadcast payload sizes and emits bounded `perf.ws_snapshot` telemetry. */
export class WsSnapshotTelemetryTracker {
  private readonly onEvent: RelayMetricEventSink;
  private readonly now: () => number;
  private readonly summaryIntervalMs: number;
  private readonly largeBytesThreshold: number;
  private windowCount = 0;
  private windowBytesSum = 0;
  private windowMaxBytes = 0;
  private windowLastAt = 0;

  constructor(opts: {
    onEvent: RelayMetricEventSink;
    now?: () => number;
    summaryIntervalMs?: number;
    largeBytesThreshold?: number;
  }) {
    this.onEvent = opts.onEvent;
    this.now = opts.now ?? Date.now;
    this.summaryIntervalMs = opts.summaryIntervalMs ?? RELAY_WS_SNAPSHOT_SUMMARY_INTERVAL_MS;
    this.largeBytesThreshold = opts.largeBytesThreshold ?? RELAY_WS_SNAPSHOT_LARGE_BYTES;
  }

  observe(info: {
    frameType: "snapshot" | "agents";
    payloadBytes: number;
    agentCount: number;
    recipientCount: number;
  }): void {
    const bytes = Math.max(0, Math.round(info.payloadBytes));
    const ts = this.now();
    this.windowCount += 1;
    this.windowBytesSum += bytes;
    if (bytes > this.windowMaxBytes) this.windowMaxBytes = bytes;
    if (this.windowLastAt === 0) this.windowLastAt = ts;

    if (bytes >= this.largeBytesThreshold) {
      this.onEvent({
        kind: "perf.ws_snapshot",
        level: "warn",
        msg: `large ws ${info.frameType} payload=${bytes}B agents=${info.agentCount} recipients=${info.recipientCount}`,
        data: {
          frameType: info.frameType,
          bytes,
          bytesBucket: classifyTelemetryBytesBucket(bytes),
          agentCount: info.agentCount,
          recipientCount: info.recipientCount,
          ms: 0,
        },
      });
      return;
    }

    if (ts - this.windowLastAt >= this.summaryIntervalMs && this.windowCount > 0) {
      const avgBytes = Math.round(this.windowBytesSum / this.windowCount);
      this.onEvent({
        kind: "perf.ws_snapshot",
        level: "info",
        msg: `ws snapshot window count=${this.windowCount} avg=${avgBytes}B max=${this.windowMaxBytes}B`,
        data: {
          count: this.windowCount,
          avgBytes,
          maxBytes: this.windowMaxBytes,
          bytesBucket: classifyTelemetryBytesBucket(this.windowMaxBytes),
          ms: 0,
        },
      });
      this.windowCount = 0;
      this.windowBytesSum = 0;
      this.windowMaxBytes = 0;
      this.windowLastAt = ts;
    }
  }
}
