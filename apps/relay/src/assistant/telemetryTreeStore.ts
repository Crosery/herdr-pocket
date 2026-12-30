/**
 * Bounded SQLite persistence for `AssistantTelemetryTree` completed trace summaries (M-04).
 *
 * Ensures assistant execution traces survive Relay restarts without unbounded DB growth,
 * applying privacy/path redaction before serialization.
 */
import type { DatabaseSync } from "node:sqlite";
import type { AssistantTraceSummary } from "./telemetryTree.ts";
import { redactSensitiveText } from "../eventRetention.ts";

export const ASSISTANT_TELEMETRY_TRACE_MAX_ROWS = 500;
export const ASSISTANT_TELEMETRY_TRACE_RETENTION_MS = 14 * 86_400_000;
const TRACE_PRUNE_EVERY = 25;

export class AssistantTelemetryTreeStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly maxRows: number;
  private readonly retentionMs: number;
  private readonly upsertStmt: ReturnType<DatabaseSync["prepare"]>;
  private sincePrune = 0;

  constructor(
    db: DatabaseSync,
    opts?: { now?: () => number; maxRows?: number; retentionMs?: number },
  ) {
    this.db = db;
    this.now = opts?.now ?? (() => Date.now());
    this.maxRows = Math.max(10, Math.floor(opts?.maxRows ?? ASSISTANT_TELEMETRY_TRACE_MAX_ROWS));
    this.retentionMs = Math.max(60_000, Math.floor(opts?.retentionMs ?? ASSISTANT_TELEMETRY_TRACE_RETENTION_MS));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_telemetry_traces (
        trace_id TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        duration_ms INTEGER,
        module TEXT NOT NULL,
        op TEXT NOT NULL,
        status TEXT NOT NULL,
        span_count INTEGER NOT NULL,
        dropped_spans INTEGER NOT NULL,
        error_count INTEGER NOT NULL,
        summary_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assistant_telemetry_traces_started
        ON assistant_telemetry_traces (started_at DESC);
    `);
    this.upsertStmt = this.db.prepare(
      `INSERT OR REPLACE INTO assistant_telemetry_traces
       (trace_id, started_at, ended_at, duration_ms, module, op, status, span_count, dropped_spans, error_count, summary_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.prune();
  }

  save(summary: AssistantTraceSummary): void {
    try {
      const sanitizedJson = redactSensitiveText(JSON.stringify(summary));
      this.upsertStmt.run(
        summary.traceId,
        summary.startedAt,
        summary.endedAt ?? null,
        summary.durationMs ?? null,
        summary.module,
        summary.op,
        summary.status,
        summary.spanCount,
        summary.droppedSpans,
        summary.errorCount,
        sanitizedJson,
      );
      this.sincePrune += 1;
      if (this.sincePrune >= TRACE_PRUNE_EVERY) this.prune();
    } catch {
      // Store closing; telemetry persistence never blocks assistant execution.
    }
  }

  get(traceId: string): AssistantTraceSummary | null {
    try {
      const row = this.db
        .prepare("SELECT summary_json FROM assistant_telemetry_traces WHERE trace_id = ?")
        .get(traceId) as { summary_json: string } | undefined;
      return row ? (JSON.parse(row.summary_json) as AssistantTraceSummary) : null;
    } catch {
      return null;
    }
  }

  /** Returns newest traces ordered newest-first. */
  listRecent(limit = 30): AssistantTraceSummary[] {
    const cap = Math.max(1, Math.min(this.maxRows, Math.floor(limit)));
    try {
      const rows = this.db
        .prepare("SELECT summary_json FROM assistant_telemetry_traces ORDER BY started_at DESC LIMIT ?")
        .all(cap) as Array<{ summary_json: string }>;
      const out: AssistantTraceSummary[] = [];
      for (const r of rows) {
        try {
          out.push(JSON.parse(r.summary_json) as AssistantTraceSummary);
        } catch {
          // Skip malformed rows gracefully.
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  count(): number {
    try {
      const row = this.db.prepare("SELECT COUNT(*) AS n FROM assistant_telemetry_traces").get() as { n: number };
      return Number(row.n) || 0;
    } catch {
      return 0;
    }
  }

  prune(): void {
    this.sincePrune = 0;
    try {
      this.db
        .prepare("DELETE FROM assistant_telemetry_traces WHERE started_at < ?")
        .run(this.now() - this.retentionMs);
      const pivot = this.db
        .prepare("SELECT started_at FROM assistant_telemetry_traces ORDER BY started_at DESC LIMIT 1 OFFSET ?")
        .get(this.maxRows) as { started_at: number } | undefined;
      if (pivot) {
        this.db
          .prepare("DELETE FROM assistant_telemetry_traces WHERE started_at < ?")
          .run(pivot.started_at);
      }
    } catch {
      // closing
    }
  }
}
