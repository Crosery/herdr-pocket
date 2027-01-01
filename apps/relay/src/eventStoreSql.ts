import type { DatabaseSync } from "node:sqlite";
import type { EventRow } from "./eventTypes.ts";

/**
 * Durable SQLite schema & atomic transactional write helpers for the relay event log.
 * Guarantees two invariants across process restarts and disk-full failures:
 * 1. Idempotent `(_run, _seq)` deduplication persists in `event_dedup` across restarts.
 * 2. `event_dedup` and `events` commit in the same `BEGIN IMMEDIATE` transaction so a failed
 *    write rolls back cleanly and never poisons retries with a phantom dedup key.
 */
export function ensureEventDedupTableSql(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_dedup (
      device TEXT NOT NULL,
      dedup_key TEXT NOT NULL,
      ts INTEGER NOT NULL,
      PRIMARY KEY (device, dedup_key)
    );
    CREATE INDEX IF NOT EXISTS event_dedup_ts ON event_dedup (ts);
  `);
}

export function extractRowDedupKey(row: EventRow): string {
  if (typeof row.dedupKey === "string" && row.dedupKey.length > 0 && row.dedupKey.length <= 80) {
    return row.dedupKey;
  }
  if (!row.data) return "";
  try {
    const parsed = JSON.parse(row.data) as { _run?: unknown; _seq?: unknown } | null;
    if (!parsed || typeof parsed !== "object") return "";
    const run = typeof parsed._run === "string" && parsed._run.length > 0 && parsed._run.length <= 48 ? parsed._run : "";
    const seq = typeof parsed._seq === "number" && Number.isSafeInteger(parsed._seq) && parsed._seq > 0 ? parsed._seq : 0;
    return run && seq > 0 ? `${run}:${seq}` : "";
  } catch {
    return "";
  }
}

export function hasEventDedupSql(db: DatabaseSync, device: string, dedupKey: string): boolean {
  if (!device || !dedupKey) return false;
  const row = db
    .prepare("SELECT 1 AS hit FROM event_dedup WHERE device = ? AND dedup_key = ?")
    .get(device, dedupKey) as { hit: number } | undefined;
  return Boolean(row);
}

export function putEventsAtomicSql(db: DatabaseSync, rows: EventRow[]): void {
  if (rows.length === 0) return;
  const insertDedup = db.prepare(
    "INSERT OR IGNORE INTO event_dedup (device, dedup_key, ts) VALUES (?, ?, ?)",
  );
  const insertEvent = db.prepare(
    "INSERT INTO events (ts, source, device, kind, level, msg, data, platform, app_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const r of rows) {
      const dedupKey = r.device ? extractRowDedupKey(r) : "";
      if (r.device && dedupKey) {
        const res = insertDedup.run(r.device, dedupKey, r.ts) as { changes?: number | bigint };
        if (Number(res.changes ?? 0) === 0) continue;
      }
      insertEvent.run(r.ts, r.source, r.device ?? null, r.kind, r.level, r.msg, r.data ?? null, r.platform ?? null, r.appVersion ?? null);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

export function pruneEventDedupSql(db: DatabaseSync, before: number): void {
  db.prepare("DELETE FROM event_dedup WHERE ts < ?").run(before);
}
