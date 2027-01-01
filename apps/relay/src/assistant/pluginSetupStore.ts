import type { DatabaseSync } from "node:sqlite";
import { ALL_ASSISTANT_PLUGIN_IDS, PLUGIN_MODEL_CATALOG_STALE_MS, type PluginSetupApplyResult, type PluginSetupPlan } from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";

/** A pending grant dies with the relay; a committed, non-secret receipt survives a restart. */
export interface PreparedSetup {
  scope: string;
  binding: string;
  plan: PluginSetupPlan;
}

export interface SetupOperation {
  planId: string;
  /** Domain-separated MACs, not raw request IDs, session credentials or user input. */
  key: string;
  signature: string;
}

interface Flight {
  signature: string;
  task: Promise<PluginSetupApplyResult>;
}

export const stalePluginPlan = () =>
  new ConfigError(409, "conflict", "配置、设备、权限或确认步骤已变化，请重新检查插件");

// Room to review the entire built-in assistant catalog without retaining abandoned grants forever.
const MAX_OPEN_PLANS_PER_SESSION = ALL_ASSISTANT_PLUGIN_IDS.length;
// A disconnected client can recover the original outcome throughout the following day.
const RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;

export class PluginSetupStore {
  private readonly db: DatabaseSync;
  private readonly evidence = new Map<string, number>();
  private readonly plans = new Map<string, PreparedSetup>();
  private readonly byRequest = new Map<string, Flight>();
  private readonly byPlan = new Map<string, Flight>();

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_setup_revision (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), rev INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO plugin_setup_revision VALUES (1, 1);
      CREATE TABLE IF NOT EXISTS plugin_setup_receipts (
        request_key TEXT PRIMARY KEY, plan_id TEXT NOT NULL UNIQUE,
        signature TEXT NOT NULL, finished_at INTEGER NOT NULL, result TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS plugin_setup_expiry ON plugin_setup_receipts(finished_at);
    `);
    // Cover legacy settings writers, reset, and same-millisecond change-then-undo. Store.putSetting
    // uses INSERT OR REPLACE. An SQL revision is monotonic even when the JSON returns to its old value.
    for (const verb of ["INSERT", "UPDATE", "DELETE"]) {
      const row = verb === "DELETE" ? "OLD" : "NEW";
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS plugin_setup_on_${verb} AFTER ${verb} ON settings
        WHEN ${row}.key IN ('assistant.config', 'assistant.plugins', 'assistant.pluginConfigs',
          'assistant.action_chain_backend', 'assistant.action_chain_enabled', 'assistant.action_chain_api_key_sealed')
        BEGIN UPDATE plugin_setup_revision SET rev = rev + 1; END;
      `);
    }
  }

  revision(): number {
    return (this.db.prepare("SELECT rev FROM plugin_setup_revision").get() as { rev: number }).rev;
  }

  /** A transient proof, not an extrapolation from background sync or a previously saved model list. */
  verifiedAt(binding: string): number | undefined {
    const checkedAt = this.evidence.get(binding);
    if (checkedAt === undefined) return;
    const age = Date.now() - checkedAt;
    if (age >= 0 && age < PLUGIN_MODEL_CATALOG_STALE_MS) return checkedAt;
    this.evidence.delete(binding);
  }

  recordProbe(binding: string, checkedAt?: number): void {
    for (const key of this.evidence.keys()) this.verifiedAt(key);
    if (checkedAt === undefined) this.evidence.delete(binding);
    else this.evidence.set(binding, checkedAt);
  }

  remember(entry: PreparedSetup): void {
    const now = Date.now();
    const own: string[] = [];
    for (const [id, current] of this.plans) {
      if (current.plan.expiresAt <= now) this.plans.delete(id);
      else if (current.scope === entry.scope) own.push(id);
    }
    if (own.length >= MAX_OPEN_PLANS_PER_SESSION) this.plans.delete(own[0]!);
    this.plans.set(entry.plan.planId, entry);
  }

  get(planId: string): PreparedSetup {
    const entry = this.plans.get(planId);
    if (!entry || entry.plan.expiresAt <= Date.now()) throw stalePluginPlan();
    return entry;
  }

  private receipt(op: SetupOperation): PluginSetupApplyResult | undefined {
    const saved = this.db.prepare(
      "SELECT signature, result FROM plugin_setup_receipts WHERE request_key = ? OR plan_id = ?",
    ).get(op.key, op.planId) as { signature: string; result: string } | undefined;
    if (!saved) return;
    if (saved.signature !== op.signature) throw stalePluginPlan();
    return JSON.parse(saved.result) as PluginSetupApplyResult;
  }

  /** Dedupe *before* a probe, not just before saving its result. Different payloads never join. */
  async once(op: SetupOperation, run: () => Promise<PluginSetupApplyResult>): Promise<PluginSetupApplyResult> {
    const replay = this.receipt(op);
    if (replay) return replay;
    const current = this.byRequest.get(op.key) ?? this.byPlan.get(op.planId);
    if (current) {
      if (current.signature !== op.signature) throw stalePluginPlan();
      return current.task;
    }
    const task = Promise.resolve().then(run);
    const flight = { signature: op.signature, task };
    this.byRequest.set(op.key, flight);
    this.byPlan.set(op.planId, flight);
    try {
      return await task;
    } finally {
      this.byRequest.delete(op.key);
      this.byPlan.delete(op.planId);
    }
  }

  /** No awaits or host calls under the write lock. Only committed changes may notify viewers. */
  commit(
    op: SetupOperation,
    change: (afterCommit: (notify: () => void) => void) => PluginSetupApplyResult,
  ): PluginSetupApplyResult {
    const notifications: Array<() => void> = [];
    this.db.exec("BEGIN IMMEDIATE");
    let result: PluginSetupApplyResult;
    try {
      result = change(notify => notifications.push(notify));
      this.db.prepare("DELETE FROM plugin_setup_receipts WHERE finished_at < ?").run(Date.now() - RECEIPT_RETENTION_MS);
      this.db.prepare(`
        INSERT INTO plugin_setup_receipts(request_key, plan_id, signature, finished_at, result) VALUES (?, ?, ?, ?, ?)
      `).run(op.key, op.planId, op.signature, Date.now(), JSON.stringify(result));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.plans.delete(op.planId);
    for (const notify of notifications) {
      try { notify(); } catch { /* A disconnected viewer can read back the persisted setting and receipt. */ }
    }
    return result;
  }
}
