/**
 * SQLite atomic action claim, startup crash recovery, and draft retraction helpers.
 * Extracted from `apps/relay/src/store.ts` to keep the core store module strictly <= 800 lines.
 */
import type { DatabaseSync } from "node:sqlite";

export interface StoredActionItemShape {
  id: string;
  ts: number;
  action?: {
    id: string;
    state: string;
    createdAt: number;
    expiresAt?: number;
    payloadHash?: string;
    result?: string;
  };
}

export interface ClaimAssistantActionOpts {
  nowMs: number;
  ttlMs: number;
  expectedPayloadHash?: string;
  targetState: "running" | "cancelled";
  cancelResult?: string;
  expiredResult?: string;
}

export interface ClaimAssistantActionResult<TItem> {
  status: "claimed" | "already_decided" | "conflict" | "expired" | "not_found";
  item?: TItem;
}

/**
 * Atomically claims or cancels a pending assistant action inside a `BEGIN IMMEDIATE`
 * write transaction so concurrent confirm/cancel clicks execute strictly once.
 */
export function claimAssistantActionSql<TItem extends StoredActionItemShape>(
  db: DatabaseSync,
  itemId: string,
  actionId: string,
  opts: ClaimAssistantActionOpts,
): ClaimAssistantActionResult<TItem> {
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT ts, json FROM assistant_items WHERE id = ?").get(itemId) as
      | { ts: number; json: string }
      | undefined;
    if (!row) {
      db.exec("ROLLBACK");
      return { status: "not_found" };
    }
    const parsed = JSON.parse(row.json) as TItem;
    const act = parsed.action;
    if (!act || act.id !== actionId) {
      db.exec("ROLLBACK");
      return { status: "not_found" };
    }
    if (
      opts.expectedPayloadHash !== undefined &&
      act.payloadHash !== undefined &&
      opts.expectedPayloadHash !== act.payloadHash
    ) {
      db.exec("ROLLBACK");
      return { status: "conflict", item: parsed };
    }
    if (act.state !== "pending") {
      db.exec("ROLLBACK");
      return { status: "already_decided", item: parsed };
    }
    const deadline =
      typeof act.expiresAt === "number" && Number.isFinite(act.expiresAt)
        ? act.expiresAt
        : act.createdAt + opts.ttlMs;
    if (opts.nowMs > deadline) {
      const expiredItem: TItem = {
        ...parsed,
        action: {
          ...act,
          state: "expired",
          result: opts.expiredResult ?? "等了 10 分钟没确认，作废了。",
        },
      };
      db.prepare("INSERT OR REPLACE INTO assistant_items (id, ts, json) VALUES (?, ?, ?)").run(
        itemId,
        row.ts,
        JSON.stringify(expiredItem),
      );
      db.exec("COMMIT");
      return { status: "expired", item: expiredItem };
    }
    const claimedItem: TItem = {
      ...parsed,
      action: {
        ...act,
        state: opts.targetState,
        ...(opts.targetState === "cancelled" ? { result: opts.cancelResult ?? "不做了" } : {}),
      },
    };
    db.prepare("INSERT OR REPLACE INTO assistant_items (id, ts, json) VALUES (?, ?, ?)").run(
      itemId,
      row.ts,
      JSON.stringify(claimedItem),
    );
    db.exec("COMMIT");
    return { status: "claimed", item: claimedItem };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

/**
 * Startup crash recovery inside `BEGIN IMMEDIATE`:
 * - Any action left in `running` transitions to `outcome_unknown` (never auto-retried).
 * - Any action left in `pending` transitions to `expired`.
 */
export function recoverInterruptedAssistantActionsSql<
  TItem extends {
    id: string;
    ts: number;
    action?: { id: string; state: string; result?: string };
  },
>(
  db: DatabaseSync,
  opts?: { runningResult?: string; pendingResult?: string },
): { recoveredRunning: number; expiredPending: number; updatedItems: TItem[] } {
  const runningResult =
    opts?.runningResult ?? "服务重启时该操作已在执行中，结果未知；请核实目标状态后再决定是否重做，系统不会自动重试。";
  const pendingResult = opts?.pendingResult ?? "服务重启过，这个没执行。";
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare("SELECT id, ts, json FROM assistant_items").all() as Array<{
      id: string;
      ts: number;
      json: string;
    }>;
    let recoveredRunning = 0;
    let expiredPending = 0;
    const updatedItems: TItem[] = [];
    const upsert = db.prepare("INSERT OR REPLACE INTO assistant_items (id, ts, json) VALUES (?, ?, ?)");
    for (const row of rows) {
      let parsed: TItem;
      try {
        parsed = JSON.parse(row.json) as TItem;
      } catch {
        continue;
      }
      if (!parsed.action) continue;
      if (parsed.action.state === "running") {
        const next: TItem = {
          ...parsed,
          action: { ...parsed.action, state: "outcome_unknown", result: runningResult },
        };
        upsert.run(row.id, row.ts, JSON.stringify(next));
        updatedItems.push(next);
        recoveredRunning += 1;
      } else if (parsed.action.state === "pending") {
        const next: TItem = {
          ...parsed,
          action: { ...parsed.action, state: "expired", result: pendingResult },
        };
        upsert.run(row.id, row.ts, JSON.stringify(next));
        updatedItems.push(next);
        expiredPending += 1;
      }
    }
    db.exec("COMMIT");
    return { recoveredRunning, expiredPending, updatedItems };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

/** Deletes a single persisted assistant item (e.g. retracting an empty draft on quiet turn exit). */
export function deleteAssistantItemSql(db: DatabaseSync, id: string): boolean {
  const res = db.prepare("DELETE FROM assistant_items WHERE id = ?").run(id);
  return Number(res.changes ?? 0) > 0;
}
