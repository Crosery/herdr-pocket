/**
 * SQLite WAL-backed store for T-072 Feishu Multi-Assistant Bindings, Room Policies,
 * Rate Events, Kill Switches, and Owner Approval Tickets (composing `FeishuHandoffLedger`).
 */
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  FEISHU_DEFAULT_ROOM_COOLDOWN_MS,
  FEISHU_DEFAULT_ROOM_HOURLY_MAX,
  FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
  clampFeishuBotChainDepth,
  isFeishuScenarioMode,
  type FeishuArbiterDecision,
  type FeishuBindingStatus,
  type FeishuBotHandoffRecord,
  type FeishuChannelRegion,
  type FeishuGroupCapability,
  type FeishuRoomPolicyView,
  type FeishuScenarioMode,
  type FeishuSenderKind,
  type FeishuTargetKind,
  type RpcErrorCode,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import {
  FEISHU_HANDOFF_LEDGER_DDL,
  FeishuHandoffLedger,
  digestTextContent,
  type FeishuArbitrationClaimRecord,
  type FeishuCausalChainRecord,
  type FeishuPublishSlotRecord,
} from "./feishuHandoffLedger.ts";

export {
  digestTextContent,
  type FeishuArbitrationClaimRecord,
  type FeishuCausalChainRecord,
  type FeishuPublishSlotRecord,
};

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_BUSY_MAX_RETRIES = 16;
const SQLITE_BUSY_BASE_DELAY_MS = 4;
const SQLITE_BUSY_MAX_DELAY_MS = 60;
const RETRY_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export class FeishuBindingStoreError extends Error {
  readonly status: number;
  readonly code: RpcErrorCode;
  constructor(status: number, code: RpcErrorCode, message: string) {
    super(message);
    this.name = "FeishuBindingStoreError";
    this.status = status;
    this.code = code;
  }
}

export interface FeishuBindingRecord {
  bindingId: string;
  authDomain: string;
  tenantKey: string;
  targetKind: FeishuTargetKind;
  botId?: string;
  botGeneration: number;
  botGenerationUid: string;
  connectorId: string;
  region: FeishuChannelRegion;
  appId: string;
  botOpenId?: string;
  feishuName?: string;
  feishuAvatarUrl?: string;
  feishuAvatarFingerprint?: string;
  baselineAssistantAvatarId?: string;
  baselineFeishuAvatarFingerprint?: string;
  groupMsgCapability: FeishuGroupCapability;
  requestedScopes: string[];
  verifiedScopes: string[];
  defaultScenario: FeishuScenarioMode;
  allowPeerDm: boolean;
  pureLlmReplyEnabled: boolean;
  botToBotThreadEnabled: boolean;
  maxBotChainDepth: number;
  bindingVersion: number;
  status: FeishuBindingStatus;
  lastProbedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface FeishuRoomPolicyRecord extends FeishuRoomPolicyView {
  timeZone?: string;
  muted: boolean;
}

export interface FeishuPendingApprovalRecord {
  approvalId: string;
  bindingId: string;
  roomId: string;
  targetMessageId: string;
  actionKind: string;
  contentDigest: string;
  draftText: string;
  reason: string;
  progressCardMessageId?: string;
  expiresAt: number;
  consumed: boolean;
  createdAt: number;
}

function isSqliteBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(msg);
}

function isSqliteUniqueError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_PRIMARYKEY|SQLITE_CONSTRAINT_UNIQUE/i.test(msg);
}

function resolveDatabase(source: DatabaseSync | Store | string): { db: DatabaseSync; owned: boolean } {
  if (typeof source === "string") return { db: new DatabaseSync(source), owned: true };
  if (typeof (source as DatabaseSync).prepare === "function" && typeof (source as DatabaseSync).exec === "function") {
    return { db: source as DatabaseSync, owned: false };
  }
  const inner = (source as unknown as { db?: DatabaseSync }).db;
  if (inner && typeof inner.prepare === "function" && typeof inner.exec === "function") {
    return { db: inner, owned: false };
  }
  throw new Error("FeishuBindingStore requires a SQLite path, DatabaseSync, or Relay Store");
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export function buildFeishuAuthDomain(region: FeishuChannelRegion, tenantKey?: string, ownerScope = "local"): string {
  return `${ownerScope.trim() || "local"}:${region}:${(tenantKey ?? "").trim() || "default"}`;
}

export class FeishuBindingStore {
  readonly ledger: FeishuHandoffLedger;
  private readonly db: DatabaseSync;
  private readonly owned: boolean;
  private readonly now: () => number;
  private txDepth = 0;

  constructor(source: DatabaseSync | Store | string, opts: { now?: () => number } = {}) {
    const resolved = resolveDatabase(source);
    this.db = resolved.db;
    this.owned = resolved.owned;
    this.now = opts.now ?? Date.now;
    this.initSchema();
    this.ledger = new FeishuHandoffLedger({
      db: this.db,
      atomic: (fn) => this.atomic(fn),
      withRetry: (fn) => this.withBusyRetry(fn),
      now: this.now,
    });
  }

  private withBusyRetry<T>(fn: () => T): T {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= SQLITE_BUSY_MAX_RETRIES; attempt += 1) {
      try { return fn(); } catch (err) {
        if (!isSqliteBusyError(err) || attempt === SQLITE_BUSY_MAX_RETRIES) throw err;
        lastErr = err;
        Atomics.wait(RETRY_WAIT_ARRAY, 0, 0, Math.min(SQLITE_BUSY_MAX_DELAY_MS, SQLITE_BUSY_BASE_DELAY_MS * (attempt + 1)));
      }
    }
    throw lastErr;
  }

  atomic<T>(fn: () => T): T {
    return this.withBusyRetry(() => {
      const top = this.txDepth === 0;
      const sp = top ? null : `sp_fb_${this.txDepth}`;
      this.db.exec(top ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
      this.txDepth += 1;
      try {
        const res = fn();
        this.txDepth -= 1;
        this.db.exec(top ? "COMMIT" : `RELEASE SAVEPOINT ${sp}`);
        return res;
      } catch (err) {
        this.txDepth = Math.max(0, this.txDepth - 1);
        try { this.db.exec(top ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`); } catch {}
        throw err;
      }
    });
  }

  close(): void { if (this.owned) this.db.close(); }

  private initSchema(): void {
    this.withBusyRetry(() => {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};
        CREATE TABLE IF NOT EXISTS feishu_bot_bindings (
          binding_id TEXT PRIMARY KEY,
          auth_domain TEXT NOT NULL,
          tenant_key TEXT NOT NULL DEFAULT '',
          target_kind TEXT NOT NULL,
          bot_id TEXT NOT NULL DEFAULT '',
          bot_generation INTEGER NOT NULL DEFAULT 1,
          bot_generation_uid TEXT NOT NULL DEFAULT '',
          connector_id TEXT NOT NULL,
          region TEXT NOT NULL,
          app_id TEXT NOT NULL,
          bot_open_id TEXT,
          feishu_name TEXT,
          feishu_avatar_url TEXT,
          feishu_avatar_fingerprint TEXT,
          group_msg_capability TEXT NOT NULL DEFAULT 'unknown',
          requested_scopes_json TEXT NOT NULL DEFAULT '[]',
          verified_scopes_json TEXT NOT NULL DEFAULT '[]',
          default_scenario TEXT NOT NULL DEFAULT 'owner_dm',
          pure_llm_reply_enabled INTEGER NOT NULL DEFAULT 0,
          bot_to_bot_thread_enabled INTEGER NOT NULL DEFAULT 0,
          max_bot_chain_depth INTEGER NOT NULL DEFAULT ${FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH},
          binding_version INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'pending',
          last_probed_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS uq_feishu_binding_region_app
          ON feishu_bot_bindings (region, app_id) WHERE status IN ('pending', 'active');
        CREATE UNIQUE INDEX IF NOT EXISTS uq_feishu_binding_target_gen
          ON feishu_bot_bindings (auth_domain, target_kind, bot_id, bot_generation) WHERE status IN ('pending', 'active');
        CREATE INDEX IF NOT EXISTS idx_feishu_binding_connector ON feishu_bot_bindings (connector_id, status);

        CREATE TABLE IF NOT EXISTS feishu_room_policies (
          binding_id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          room_name TEXT,
          scenario TEXT NOT NULL DEFAULT 'work_group_oncall',
          pure_llm_enabled INTEGER NOT NULL DEFAULT 0,
          allow_bot_to_bot_in_thread INTEGER NOT NULL DEFAULT 0,
          allow_internal_consult INTEGER NOT NULL DEFAULT 1,
          max_bot_chain_depth INTEGER NOT NULL DEFAULT ${FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH},
          cooldown_ms INTEGER NOT NULL DEFAULT ${FEISHU_DEFAULT_ROOM_COOLDOWN_MS},
          hourly_max INTEGER NOT NULL DEFAULT ${FEISHU_DEFAULT_ROOM_HOURLY_MAX},
          quiet_start_hour INTEGER,
          quiet_end_hour INTEGER,
          time_zone TEXT,
          muted INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (binding_id, room_id)
        );
        CREATE INDEX IF NOT EXISTS idx_feishu_room_policy_room ON feishu_room_policies (room_id, enabled);

        CREATE TABLE IF NOT EXISTS feishu_rate_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, binding_id TEXT NOT NULL, room_id TEXT NOT NULL, kind TEXT NOT NULL, ts INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_feishu_rate_binding_ts ON feishu_rate_events (binding_id, room_id, ts);
        CREATE INDEX IF NOT EXISTS idx_feishu_rate_room_ts ON feishu_rate_events (room_id, ts);

        CREATE TABLE IF NOT EXISTS feishu_kill_switch (
          scope TEXT PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 1, reason TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS feishu_pending_approvals (
          approval_id TEXT PRIMARY KEY, binding_id TEXT NOT NULL, room_id TEXT NOT NULL, target_message_id TEXT NOT NULL,
          action_kind TEXT NOT NULL, content_digest TEXT NOT NULL, draft_text TEXT NOT NULL, reason TEXT NOT NULL,
          progress_card_message_id TEXT, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS feishu_revoked_connectors (
          connector_id TEXT PRIMARY KEY,
          region TEXT NOT NULL DEFAULT 'feishu',
          app_id TEXT NOT NULL DEFAULT '',
          revoked_at INTEGER NOT NULL
        );
        ${FEISHU_HANDOFF_LEDGER_DDL}
      `);
      const bindingCols = new Set(
        (this.db.prepare("PRAGMA table_info(feishu_bot_bindings)").all() as Array<{ name?: string }>).map((c) => String(c.name ?? "")),
      );
      if (!bindingCols.has("baseline_assistant_avatar_id")) {
        this.db.exec("ALTER TABLE feishu_bot_bindings ADD COLUMN baseline_assistant_avatar_id TEXT");
      }
      if (!bindingCols.has("baseline_feishu_avatar_fingerprint")) {
        this.db.exec("ALTER TABLE feishu_bot_bindings ADD COLUMN baseline_feishu_avatar_fingerprint TEXT");
      }
      if (!bindingCols.has("allow_peer_dm")) {
        this.db.exec("ALTER TABLE feishu_bot_bindings ADD COLUMN allow_peer_dm INTEGER NOT NULL DEFAULT 0");
      }
      const approvalCols = new Set(
        (this.db.prepare("PRAGMA table_info(feishu_pending_approvals)").all() as Array<{ name?: string }>).map((c) => String(c.name ?? "")),
      );
      if (!approvalCols.has("progress_card_message_id")) {
        this.db.exec("ALTER TABLE feishu_pending_approvals ADD COLUMN progress_card_message_id TEXT");
      }
    });
  }

  allocateNextBotGeneration(authDomain: string, targetKind: FeishuTargetKind, botId = ""): number {
    const row = this.db
      .prepare("SELECT MAX(bot_generation) AS max_gen FROM feishu_bot_bindings WHERE auth_domain = ? AND target_kind = ? AND bot_id = ?")
      .get(authDomain, targetKind, botId) as { max_gen: number | null } | undefined;
    return Number(row?.max_gen ?? 0) + 1;
  }

  createBinding(input: {
    bindingId?: string;
    authDomain: string;
    tenantKey?: string;
    targetKind: FeishuTargetKind;
    botId?: string;
    botGeneration?: number;
    botGenerationUid?: string;
    connectorId: string;
    region: FeishuChannelRegion;
    appId: string;
    botOpenId?: string;
    feishuName?: string;
    feishuAvatarUrl?: string;
    feishuAvatarFingerprint?: string;
    baselineAssistantAvatarId?: string;
    baselineFeishuAvatarFingerprint?: string;
    groupMsgCapability?: FeishuGroupCapability;
    requestedScopes?: string[];
    verifiedScopes?: string[];
    defaultScenario?: FeishuScenarioMode;
    allowPeerDm?: boolean;
    pureLlmReplyEnabled?: boolean;
    botToBotThreadEnabled?: boolean;
    maxBotChainDepth?: number;
    status?: FeishuBindingStatus;
    lastProbedAt?: number;
  }): FeishuBindingRecord {
    const targetBotId = input.targetKind === "project" ? (input.botId ?? "").trim() : "";
    if (targetBotId.toLowerCase() === "main") throw new FeishuBindingStoreError(400, "bad_request", "主助理名称不能用作项目助理标识");
    if (input.targetKind === "project" && !targetBotId) throw new FeishuBindingStoreError(400, "bad_request", "项目助理绑定必须指定 botId");
    const appId = input.appId.trim();
    if (!appId) throw new FeishuBindingStoreError(400, "bad_request", "飞书应用 App ID 不能为空");
    const scenario: FeishuScenarioMode = isFeishuScenarioMode(input.defaultScenario) ? input.defaultScenario : "owner_dm";
    const status: FeishuBindingStatus = input.status ?? "active";
    const now = this.now();
    const bindingId = input.bindingId?.trim() || `fb_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const maxDepth = clampFeishuBotChainDepth(input.maxBotChainDepth, FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH);

    return this.atomic(() => {
      const appOwner = this.getActiveBindingByApp(input.region, appId);
      if (appOwner) {
        const sameTarget = appOwner.authDomain === input.authDomain && appOwner.targetKind === input.targetKind && (appOwner.botId ?? "") === targetBotId;
        throw new FeishuBindingStoreError(409, "conflict", sameTarget ? `该飞书应用（${appId}）已存在有效绑定（${appOwner.bindingId}）。` : `该飞书应用（${appId}）已绑定到其他助理，禁止抢绑；请先解绑原助理再迁移。`);
      }
      const botGeneration = typeof input.botGeneration === "number" && Number.isInteger(input.botGeneration) && input.botGeneration > 0
        ? input.botGeneration : this.allocateNextBotGeneration(input.authDomain, input.targetKind, targetBotId);
      const targetOwner = this.db
        .prepare("SELECT binding_id FROM feishu_bot_bindings WHERE auth_domain = ? AND target_kind = ? AND bot_id = ? AND bot_generation = ? AND status IN ('pending', 'active')")
        .get(input.authDomain, input.targetKind, targetBotId, botGeneration) as { binding_id: string } | undefined;
      if (targetOwner) {
        throw new FeishuBindingStoreError(409, "conflict", `该助理当前代次已存在活跃飞书绑定（${targetOwner.binding_id}），请先解除旧绑定再重绑。`);
      }
      try {
        this.db.prepare(
          `INSERT INTO feishu_bot_bindings (
            binding_id, auth_domain, tenant_key, target_kind, bot_id, bot_generation, bot_generation_uid,
            connector_id, region, app_id, bot_open_id, feishu_name, feishu_avatar_url, feishu_avatar_fingerprint,
            baseline_assistant_avatar_id, baseline_feishu_avatar_fingerprint,
            group_msg_capability, requested_scopes_json, verified_scopes_json, default_scenario, allow_peer_dm,
            pure_llm_reply_enabled, bot_to_bot_thread_enabled, max_bot_chain_depth, binding_version,
            status, last_probed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        ).run(
          bindingId, input.authDomain, input.tenantKey ?? "", input.targetKind, targetBotId, botGeneration, input.botGenerationUid ?? "",
          input.connectorId, input.region, appId, input.botOpenId ?? null, input.feishuName ?? null, input.feishuAvatarUrl ?? null,
          input.feishuAvatarFingerprint ?? null, input.baselineAssistantAvatarId ?? null, input.baselineFeishuAvatarFingerprint ?? null,
          input.groupMsgCapability ?? "unknown", JSON.stringify(input.requestedScopes ?? []),
          JSON.stringify(input.verifiedScopes ?? []), scenario, input.allowPeerDm ? 1 : 0, input.pureLlmReplyEnabled ? 1 : 0, input.botToBotThreadEnabled ? 1 : 0,
          maxDepth, status, input.lastProbedAt ?? null, now, now,
        );
        this.db.prepare("DELETE FROM feishu_revoked_connectors WHERE connector_id = ?").run(input.connectorId);
      } catch (err) {
        if (isSqliteUniqueError(err)) throw new FeishuBindingStoreError(409, "conflict", "飞书应用或助理绑定冲突，请先解除冲突绑定后重试。");
        throw err;
      }
      return this.getBinding(bindingId)!;
    });
  }

  activateBinding(bindingId: string, expectedVersion: number, expectedGenUid?: string): FeishuBindingRecord {
    return this.atomic(() => {
      const cur = this.getBinding(bindingId);
      if (!cur) throw new FeishuBindingStoreError(404, "not_found", "飞书绑定记录不存在");
      if (cur.bindingVersion !== expectedVersion) throw new FeishuBindingStoreError(409, "conflict", "绑定版本已变化，拒绝写入过期激活结果");
      if (expectedGenUid !== undefined && cur.botGenerationUid && cur.botGenerationUid !== expectedGenUid) {
        throw new FeishuBindingStoreError(409, "conflict", "目标助理代次已失效，拒绝激活过期绑定");
      }
      this.db.prepare("UPDATE feishu_bot_bindings SET status = 'active', binding_version = binding_version + 1, updated_at = ? WHERE binding_id = ? AND binding_version = ?").run(this.now(), bindingId, expectedVersion);
      return this.getBinding(bindingId)!;
    });
  }

  getBinding(bindingId: string): FeishuBindingRecord | null {
    const row = this.db.prepare("SELECT * FROM feishu_bot_bindings WHERE binding_id = ?").get(bindingId) as Record<string, unknown> | undefined;
    return row ? this.toBinding(row) : null;
  }

  getBindingByConnector(connectorId: string, includeRevoked = false): FeishuBindingRecord | null {
    const sql = includeRevoked
      ? "SELECT * FROM feishu_bot_bindings WHERE connector_id = ? ORDER BY updated_at DESC LIMIT 1"
      : "SELECT * FROM feishu_bot_bindings WHERE connector_id = ? AND status IN ('active', 'pending') ORDER BY updated_at DESC LIMIT 1";
    const row = this.db.prepare(sql).get(connectorId) as Record<string, unknown> | undefined;
    return row ? this.toBinding(row) : null;
  }

  /** Returns true if `connectorId` already has any binding history (active/pending/revoked) or an explicit revocation tombstone. */
  hasConnectorHistoryOrRevocation(connectorId: string): boolean {
    if (this.getBindingByConnector(connectorId, true)) return true;
    const tombstone = this.db
      .prepare("SELECT 1 FROM feishu_revoked_connectors WHERE connector_id = ? LIMIT 1")
      .get(connectorId);
    return Boolean(tombstone);
  }

  getActiveBindingByApp(region: FeishuChannelRegion, appId: string): FeishuBindingRecord | null {
    const row = this.db.prepare("SELECT * FROM feishu_bot_bindings WHERE region = ? AND app_id = ? AND status IN ('pending', 'active') LIMIT 1").get(region, appId) as Record<string, unknown> | undefined;
    return row ? this.toBinding(row) : null;
  }

  listBindings(opts: { includeRevoked?: boolean; authDomain?: string } = {}): FeishuBindingRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (!opts.includeRevoked) clauses.push("status != 'revoked'");
    if (opts.authDomain) { clauses.push("auth_domain = ?"); params.push(opts.authDomain); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM feishu_bot_bindings ${where} ORDER BY created_at ASC, binding_id ASC`).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.toBinding(r));
  }

  updateBinding(bindingId: string, patch: {
    botOpenId?: string; feishuName?: string; feishuAvatarUrl?: string; feishuAvatarFingerprint?: string;
    baselineAssistantAvatarId?: string; baselineFeishuAvatarFingerprint?: string;
    groupMsgCapability?: FeishuGroupCapability; verifiedScopes?: string[]; defaultScenario?: FeishuScenarioMode;
    allowPeerDm?: boolean; pureLlmReplyEnabled?: boolean; botToBotThreadEnabled?: boolean; maxBotChainDepth?: number;
    status?: FeishuBindingStatus; lastProbedAt?: number; bumpVersion?: boolean;
  }): FeishuBindingRecord {
    return this.atomic(() => {
      const cur = this.getBinding(bindingId);
      if (!cur) throw new FeishuBindingStoreError(404, "not_found", `飞书绑定「${bindingId}」不存在`);
      if (patch.defaultScenario !== undefined && !isFeishuScenarioMode(patch.defaultScenario)) {
        throw new FeishuBindingStoreError(400, "bad_request", "无效的场景模式");
      }
      const nextScenario = patch.defaultScenario ?? cur.defaultScenario;
      const nextDepth = patch.maxBotChainDepth !== undefined ? clampFeishuBotChainDepth(patch.maxBotChainDepth, cur.maxBotChainDepth) : cur.maxBotChainDepth;
      const nextVersion = patch.bumpVersion === false ? cur.bindingVersion : cur.bindingVersion + 1;
      this.db.prepare(
        `UPDATE feishu_bot_bindings SET
          bot_open_id = ?, feishu_name = ?, feishu_avatar_url = ?, feishu_avatar_fingerprint = ?,
          baseline_assistant_avatar_id = ?, baseline_feishu_avatar_fingerprint = ?,
          group_msg_capability = ?, verified_scopes_json = ?, default_scenario = ?, allow_peer_dm = ?,
          pure_llm_reply_enabled = ?, bot_to_bot_thread_enabled = ?, max_bot_chain_depth = ?,
          binding_version = ?, status = ?, last_probed_at = ?, updated_at = ? WHERE binding_id = ?`,
      ).run(
        patch.botOpenId !== undefined ? patch.botOpenId || null : cur.botOpenId ?? null,
        patch.feishuName !== undefined ? patch.feishuName || null : cur.feishuName ?? null,
        patch.feishuAvatarUrl !== undefined ? patch.feishuAvatarUrl || null : cur.feishuAvatarUrl ?? null,
        patch.feishuAvatarFingerprint !== undefined ? patch.feishuAvatarFingerprint || null : cur.feishuAvatarFingerprint ?? null,
        patch.baselineAssistantAvatarId !== undefined ? patch.baselineAssistantAvatarId || null : cur.baselineAssistantAvatarId ?? null,
        patch.baselineFeishuAvatarFingerprint !== undefined ? patch.baselineFeishuAvatarFingerprint || null : cur.baselineFeishuAvatarFingerprint ?? null,
        patch.groupMsgCapability ?? cur.groupMsgCapability, JSON.stringify(patch.verifiedScopes ?? cur.verifiedScopes),
        nextScenario, (patch.allowPeerDm ?? cur.allowPeerDm) ? 1 : 0, (patch.pureLlmReplyEnabled ?? cur.pureLlmReplyEnabled) ? 1 : 0,
        (patch.botToBotThreadEnabled ?? cur.botToBotThreadEnabled) ? 1 : 0, nextDepth,
        nextVersion, patch.status ?? cur.status, patch.lastProbedAt ?? cur.lastProbedAt ?? null, this.now(), bindingId,
      );
      return this.getBinding(bindingId)!;
    });
  }

  revokeBinding(bindingId: string): FeishuBindingRecord | null {
    return this.atomic(() => {
      const cur = this.getBinding(bindingId);
      if (!cur) return null;
      const now = this.now();
      this.db.prepare("UPDATE feishu_bot_bindings SET status = 'revoked', binding_version = binding_version + 1, updated_at = ? WHERE binding_id = ?").run(now, bindingId);
      this.db.prepare(
        `INSERT INTO feishu_revoked_connectors (connector_id, region, app_id, revoked_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(connector_id) DO UPDATE SET region = excluded.region, app_id = excluded.app_id, revoked_at = excluded.revoked_at`,
      ).run(cur.connectorId, cur.region, cur.appId, now);
      return this.getBinding(bindingId);
    });
  }

  revokeBindingsForTarget(targetKind: FeishuTargetKind, botId = ""): FeishuBindingRecord[] {
    return this.atomic(() => {
      const rows = this.db.prepare("SELECT binding_id FROM feishu_bot_bindings WHERE target_kind = ? AND bot_id = ? AND status IN ('pending', 'active')").all(targetKind, botId) as Array<{ binding_id: string }>;
      return rows.map((r) => this.revokeBinding(r.binding_id)).filter((x): x is FeishuBindingRecord => Boolean(x));
    });
  }

  upsertRoomPolicy(input: {
    bindingId: string; roomId: string; roomName?: string; scenario: FeishuScenarioMode;
    pureLlmEnabled: boolean; allowBotToBotInThread: boolean; allowInternalConsult?: boolean;
    maxBotChainDepth?: number; cooldownMs?: number; hourlyMax?: number;
    quietStartHour?: number; quietEndHour?: number; timeZone?: string; muted?: boolean; enabled?: boolean;
  }): FeishuRoomPolicyRecord {
    const roomId = input.roomId.trim();
    if (!roomId) throw new FeishuBindingStoreError(400, "bad_request", "群聊标识 roomId 不能为空");
    if (!isFeishuScenarioMode(input.scenario)) throw new FeishuBindingStoreError(400, "bad_request", `无效的群聊场景模式：${String(input.scenario)}`);
    const binding = this.getBinding(input.bindingId);
    if (!binding || binding.status === "revoked") throw new FeishuBindingStoreError(404, "not_found", `飞书绑定「${input.bindingId}」不存在或已撤销`);
    const prev = this.getRoomPolicy(input.bindingId, roomId);
    const maxDepth = clampFeishuBotChainDepth(input.maxBotChainDepth ?? prev?.maxBotChainDepth, FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH);
    const cooldownMs = Math.max(0, Math.trunc(input.cooldownMs ?? prev?.cooldownMs ?? FEISHU_DEFAULT_ROOM_COOLDOWN_MS));
    const hourlyMax = Math.max(1, Math.trunc(input.hourlyMax ?? prev?.hourlyMax ?? FEISHU_DEFAULT_ROOM_HOURLY_MAX));
    const quietStart = input.quietStartHour !== undefined ? Math.max(0, Math.min(23, Math.trunc(input.quietStartHour))) : prev?.quietStartHour;
    const quietEnd = input.quietEndHour !== undefined ? Math.max(0, Math.min(23, Math.trunc(input.quietEndHour))) : prev?.quietEndHour;
    // Saving an `owner_dm` room policy must NEVER silently enable group-peer replies in that room.
    const isPrivateOnlyRoom = input.scenario === "owner_dm";
    const effectiveEnabled = isPrivateOnlyRoom ? false : (input.enabled ?? prev?.enabled ?? true);
    const effectivePureLlm = isPrivateOnlyRoom ? false : input.pureLlmEnabled;
    const effectiveBotToBot = isPrivateOnlyRoom ? false : input.allowBotToBotInThread;
    return this.atomic(() => {
      this.db.prepare(
        `INSERT INTO feishu_room_policies (
          binding_id, room_id, room_name, scenario, pure_llm_enabled, allow_bot_to_bot_in_thread,
          allow_internal_consult, max_bot_chain_depth, cooldown_ms, hourly_max,
          quiet_start_hour, quiet_end_hour, time_zone, muted, enabled, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(binding_id, room_id) DO UPDATE SET
          room_name = excluded.room_name, scenario = excluded.scenario, pure_llm_enabled = excluded.pure_llm_enabled,
          allow_bot_to_bot_in_thread = excluded.allow_bot_to_bot_in_thread, allow_internal_consult = excluded.allow_internal_consult,
          max_bot_chain_depth = excluded.max_bot_chain_depth, cooldown_ms = excluded.cooldown_ms, hourly_max = excluded.hourly_max,
          quiet_start_hour = excluded.quiet_start_hour, quiet_end_hour = excluded.quiet_end_hour, time_zone = excluded.time_zone,
          muted = excluded.muted, enabled = excluded.enabled, updated_at = excluded.updated_at`,
      ).run(
        input.bindingId, roomId, input.roomName?.trim() || prev?.roomName || null, input.scenario,
        effectivePureLlm ? 1 : 0, effectiveBotToBot ? 1 : 0, (input.allowInternalConsult ?? prev?.allowInternalConsult ?? true) ? 1 : 0,
        maxDepth, cooldownMs, hourlyMax, quietStart ?? null, quietEnd ?? null, input.timeZone ?? prev?.timeZone ?? null,
        (input.muted ?? prev?.muted ?? false) ? 1 : 0, effectiveEnabled ? 1 : 0, this.now(),
      );
      return this.getRoomPolicy(input.bindingId, roomId)!;
    });
  }

  deleteRoomPolicy(bindingId: string, roomId: string): boolean {
    const cleanRoomId = roomId.trim();
    if (!bindingId.trim() || !cleanRoomId) return false;
    return this.withBusyRetry(() => {
      const res = this.db.prepare("DELETE FROM feishu_room_policies WHERE binding_id = ? AND room_id = ?").run(bindingId.trim(), cleanRoomId);
      return Number(res.changes ?? 0) > 0;
    });
  }

  getRoomPolicy(bindingId: string, roomId: string): FeishuRoomPolicyRecord | null {
    const row = this.db.prepare("SELECT * FROM feishu_room_policies WHERE binding_id = ? AND room_id = ?").get(bindingId, roomId) as Record<string, unknown> | undefined;
    return row ? this.toRoomPolicy(row) : null;
  }

  listRoomPolicies(bindingId?: string): FeishuRoomPolicyRecord[] {
    const rows = bindingId
      ? (this.db.prepare("SELECT * FROM feishu_room_policies WHERE binding_id = ? ORDER BY updated_at DESC").all(bindingId) as Array<Record<string, unknown>>)
      : (this.db.prepare("SELECT * FROM feishu_room_policies ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.toRoomPolicy(r));
  }

  listActiveRoomBindings(authDomain: string, roomId: string): Array<{ binding: FeishuBindingRecord; policy: FeishuRoomPolicyRecord }> {
    const rows = this.db.prepare(
      `SELECT b.binding_id FROM feishu_bot_bindings b JOIN feishu_room_policies p ON p.binding_id = b.binding_id
       WHERE b.auth_domain = ? AND b.status = 'active' AND p.room_id = ? AND p.enabled = 1 AND p.muted = 0
       ORDER BY b.created_at ASC, b.binding_id ASC`,
    ).all(authDomain, roomId) as Array<{ binding_id: string }>;
    const out: Array<{ binding: FeishuBindingRecord; policy: FeishuRoomPolicyRecord }> = [];
    for (const r of rows) {
      const binding = this.getBinding(r.binding_id);
      const policy = this.getRoomPolicy(r.binding_id, roomId);
      if (binding && policy) out.push({ binding, policy });
    }
    return out;
  }

  // Delegated 3-layer idempotency & causal handoff helpers
  recordInboxReceipt(input: Parameters<FeishuHandoffLedger["recordInboxReceipt"]>[0]) { return this.ledger.recordInboxReceipt(input); }
  markInboxReceiptProcessed(receiptKey: string) { return this.ledger.markInboxReceiptProcessed(receiptKey); }
  updateInboxReceiptMentioned(receiptKey: string, mentionedBot: boolean) { return this.ledger.updateInboxReceiptMentioned(receiptKey, mentionedBot); }
  releaseInboxReceiptInFlight(receiptKey: string) { return this.ledger.releaseInboxReceiptInFlight(receiptKey); }
  markInboxReceiptNoBlindReplay(receiptKey: string, reason: string) { return this.ledger.markInboxReceiptNoBlindReplay(receiptKey, reason); }
  findInboxReplayBarrier(input: Parameters<FeishuHandoffLedger["findInboxReplayBarrier"]>[0]) { return this.ledger.findInboxReplayBarrier(input); }
  listPendingInboxReceipts(limit?: number, opts?: Parameters<FeishuHandoffLedger["listPendingInboxReceipts"]>[1]) { return this.ledger.listPendingInboxReceipts(limit, opts); }
  isInboxReceiptInFlight(receiptKey: string) { return this.ledger.isInboxReceiptInFlight(receiptKey); }
  claimPendingInboxReceipt(receiptKey: string) { return this.ledger.claimPendingInboxReceipt(receiptKey); }
  tryClaimArbitration(input: Parameters<FeishuHandoffLedger["tryClaimArbitration"]>[0]) { return this.ledger.tryClaimArbitration(input); }
  commitArbitrationDecision(arbKey: string, leaseToken: string, decision: FeishuArbiterDecision, status: "decided" | "completed" | "unknown" | "failed" = "decided") { return this.ledger.commitArbitrationDecision(arbKey, leaseToken, decision, status); }
  completeArbitrationClaim(arbKey: string) { return this.ledger.completeArbitrationClaim(arbKey); }
  releasePendingArbitrationClaim(arbKey: string, leaseToken: string) { return this.ledger.releasePendingArbitrationClaim(arbKey, leaseToken); }
  releaseArbitrationClaimInFlight(arbKey: string) { return this.ledger.releaseArbitrationClaimInFlight(arbKey); }
  getArbitrationClaim(arbKey: string) { return this.ledger.getArbitrationClaim(arbKey); }
  reservePublishSlot(input: Parameters<FeishuHandoffLedger["reservePublishSlot"]>[0]) { return this.ledger.reservePublishSlot(input); }
  finalizePublishSlot(slotKey: string, status: "sent" | "failed" | "unknown", platformMessageId?: string, platformThreadId?: string) { return this.ledger.finalizePublishSlot(slotKey, status, platformMessageId, platformThreadId); }
  finalizeDanglingReservedSlots(bindingId: string, roomId: string, targetMessageId: string) { return this.ledger.finalizeDanglingReservedSlots(bindingId, roomId, targetMessageId); }
  listDanglingReservedSlots(limit?: number) { return this.ledger.listDanglingReservedSlots(limit); }
  getPublishSlot(slotKey: string) { return this.ledger.getPublishSlot(slotKey); }
  ensureCausalChain(input: Parameters<FeishuHandoffLedger["ensureCausalChain"]>[0]) { return this.ledger.ensureCausalChain(input); }
  getCausalChain(chainId: string) { return this.ledger.getCausalChain(chainId); }
  getCausalChainByRoot(authDomain: string, roomId: string, rootMessageId: string) { return this.ledger.getCausalChainByRoot(authDomain, roomId, rootMessageId); }
  getCausalChainByThread(authDomain: string, roomId: string, threadId: string) { return this.ledger.getCausalChainByThread(authDomain, roomId, threadId); }
  registerHandoff(input: Parameters<FeishuHandoffLedger["registerHandoff"]>[0]): FeishuBotHandoffRecord { return this.ledger.registerHandoff(input); }
  linkHandoffPlatformMessage(handoffId: string, platformMessageId: string, threadId?: string) { return this.ledger.linkHandoffPlatformMessage(handoffId, platformMessageId, threadId); }
  getHandoff(handoffId: string, recipientBindingId: string, step: number, inputVersion: number) { return this.ledger.getHandoff(handoffId, recipientBindingId, step, inputVersion); }
  findHandoffByPlatformMessage(roomId: string, platformMessageId: string, recipientBindingId?: string) { return this.ledger.findHandoffByPlatformMessage(roomId, platformMessageId, recipientBindingId); }
  findPendingHandoffForThread(roomId: string, threadId: string, fromBindingId: string, recipientBindingId: string) { return this.ledger.findPendingHandoffForThread(roomId, threadId, fromBindingId, recipientBindingId); }
  claimHandoffAtomic(input: Parameters<FeishuHandoffLedger["claimHandoffAtomic"]>[0]) { return this.ledger.claimHandoffAtomic(input); }
  completeHandoff(handoffId: string, recipientBindingId: string, step: number, inputVersion: number, status: "completed" | "blocked" | "expired") { return this.ledger.completeHandoff(handoffId, recipientBindingId, step, inputVersion, status); }

  recordRateEvent(bindingId: string, roomId: string, kind: "reply" | "handoff" | "react", ts = this.now()): void {
    this.withBusyRetry(() => { this.db.prepare("INSERT INTO feishu_rate_events (binding_id, room_id, kind, ts) VALUES (?, ?, ?, ?)").run(bindingId, roomId, kind, ts); });
  }

  lastRateEventAt(bindingId: string, roomId: string): number {
    const row = this.db.prepare("SELECT MAX(ts) AS last_ts FROM feishu_rate_events WHERE binding_id = ? AND room_id = ?").get(bindingId, roomId) as { last_ts: number | null } | undefined;
    return Number(row?.last_ts ?? 0);
  }

  countRoomRateEventsSince(roomId: string, sinceTs: number): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM feishu_rate_events WHERE room_id = ? AND ts >= ?").get(roomId, sinceTs) as { n: number }).n ?? 0);
  }

  countBindingRateEventsSince(bindingId: string, sinceTs: number): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM feishu_rate_events WHERE binding_id = ? AND ts >= ?").get(bindingId, sinceTs) as { n: number }).n ?? 0);
  }

  /**
   * Returns true when the human owner has already manually replied (`owner_takeover` with
   * `sent` or `unverified` receipt) to this exact `(bindingId, roomId, messageId)` anchor,
   * or inside the same Feishu topic (`external_thread_id = threadId`) strictly after this
   * inbound external message was recorded — never blocking new questions after hand-back.
   */
  hasOwnerHandledTarget(input: { bindingId: string; roomId: string; messageId?: string; threadId?: string }): boolean {
    const { bindingId, roomId, messageId, threadId } = input;
    if (!messageId && !threadId) return false;
    const hasMsgs = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'social_phone_messages'").get());
    if (!hasMsgs) return false;
    if (messageId) {
      const exact = this.db.prepare(
        `SELECT 1 FROM social_phone_messages
         WHERE channel = 'feishu' AND binding_id = ? AND room_id = ? AND reply_to_message_id = ?
           AND sender_kind = 'owner_takeover' AND COALESCE(delivery_state, 'sent') IN ('sent', 'unverified')
         LIMIT 1`,
      ).get(bindingId, roomId, messageId);
      if (exact) return true;
    }
    if (threadId && messageId) {
      const hasThreads = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'social_phone_threads'").get());
      if (hasThreads) {
        const afterInTopic = this.db.prepare(
          `SELECT 1 FROM social_phone_messages m
           JOIN social_phone_threads t ON t.thread_id = m.thread_id
           JOIN social_phone_messages ext ON ext.thread_id = m.thread_id
             AND ext.sender_kind = 'external' AND ext.external_message_id = ?
           WHERE m.channel = 'feishu' AND m.binding_id = ? AND m.room_id = ?
             AND t.external_thread_id = ? AND m.sender_kind = 'owner_takeover'
             AND COALESCE(m.delivery_state, 'sent') IN ('sent', 'unverified')
             AND m.rowid > ext.rowid
           LIMIT 1`,
        ).get(messageId, bindingId, roomId, threadId);
        if (afterInTopic) return true;
      }
    }
    return false;
  }

  setKillSwitch(scope: string, disabled: boolean, reason = ""): void {
    this.withBusyRetry(() => {
      this.db.prepare("INSERT INTO feishu_kill_switch (scope, disabled, reason, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope) DO UPDATE SET disabled = excluded.disabled, reason = excluded.reason, updated_at = excluded.updated_at").run(scope, disabled ? 1 : 0, reason, this.now());
    });
  }

  isKillSwitched(bindingId?: string, roomId?: string): { disabled: boolean; reason?: string } {
    const scopes = ["global", ...(bindingId ? [`binding:${bindingId}`] : []), ...(roomId ? [`room:${roomId}`] : [])];
    const row = this.db.prepare(`SELECT scope, reason FROM feishu_kill_switch WHERE disabled = 1 AND scope IN (${scopes.map(() => "?").join(",")}) LIMIT 1`).get(...scopes) as { scope: string; reason: string } | undefined;
    return row ? { disabled: true, reason: row.reason || `kill_switch:${row.scope}` } : { disabled: false };
  }

  createPendingApproval(input: {
    bindingId: string; roomId: string; targetMessageId: string; actionKind: string; draftText: string; reason: string;
    progressCardMessageId?: string; ttlMs?: number;
  }): FeishuPendingApprovalRecord {
    const now = this.now();
    const approvalId = `fapr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const contentDigest = digestTextContent(input.draftText);
    const expiresAt = now + (input.ttlMs ?? 30 * 60_000);
    const cardId = input.progressCardMessageId?.trim() || undefined;
    this.withBusyRetry(() => {
      this.db.prepare(
        "INSERT INTO feishu_pending_approvals (approval_id, binding_id, room_id, target_message_id, action_kind, content_digest, draft_text, reason, progress_card_message_id, expires_at, consumed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
      ).run(approvalId, input.bindingId, input.roomId, input.targetMessageId, input.actionKind, contentDigest, input.draftText, input.reason, cardId ?? null, expiresAt, now);
    });
    return {
      approvalId, bindingId: input.bindingId, roomId: input.roomId, targetMessageId: input.targetMessageId,
      actionKind: input.actionKind, contentDigest, draftText: input.draftText, reason: input.reason,
      ...(cardId ? { progressCardMessageId: cardId } : {}), expiresAt, consumed: false, createdAt: now,
    };
  }

  getPendingApproval(approvalId: string): FeishuPendingApprovalRecord | null {
    const r = this.db.prepare("SELECT * FROM feishu_pending_approvals WHERE approval_id = ?").get(approvalId) as Record<string, unknown> | undefined;
    return r ? this.toPendingApproval(r) : null;
  }

  listPendingApprovals(bindingId?: string): FeishuPendingApprovalRecord[] {
    const rows = bindingId
      ? (this.db.prepare("SELECT * FROM feishu_pending_approvals WHERE binding_id = ? ORDER BY created_at DESC").all(bindingId) as Array<Record<string, unknown>>)
      : (this.db.prepare("SELECT * FROM feishu_pending_approvals ORDER BY created_at DESC").all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.toPendingApproval(r));
  }

  private toPendingApproval(r: Record<string, unknown>): FeishuPendingApprovalRecord {
    const cardId = typeof r.progress_card_message_id === "string" && r.progress_card_message_id.trim() ? r.progress_card_message_id.trim() : undefined;
    return {
      approvalId: String(r.approval_id), bindingId: String(r.binding_id), roomId: String(r.room_id),
      targetMessageId: String(r.target_message_id), actionKind: String(r.action_kind), contentDigest: String(r.content_digest),
      draftText: String(r.draft_text), reason: String(r.reason), ...(cardId ? { progressCardMessageId: cardId } : {}),
      expiresAt: Number(r.expires_at), consumed: Number(r.consumed) !== 0, createdAt: Number(r.created_at),
    };
  }

  private toBinding(r: Record<string, unknown>): FeishuBindingRecord {
    const botId = typeof r.bot_id === "string" && r.bot_id ? r.bot_id : undefined;
    return {
      bindingId: String(r.binding_id), authDomain: String(r.auth_domain), tenantKey: String(r.tenant_key ?? ""),
      targetKind: r.target_kind === "project" ? "project" : "main", ...(botId ? { botId } : {}),
      botGeneration: Number(r.bot_generation ?? 1), botGenerationUid: String(r.bot_generation_uid ?? ""),
      connectorId: String(r.connector_id), region: r.region === "lark" ? "lark" : "feishu", appId: String(r.app_id),
      ...(typeof r.bot_open_id === "string" && r.bot_open_id ? { botOpenId: r.bot_open_id } : {}),
      ...(typeof r.feishu_name === "string" && r.feishu_name ? { feishuName: r.feishu_name } : {}),
      ...(typeof r.feishu_avatar_url === "string" && r.feishu_avatar_url ? { feishuAvatarUrl: r.feishu_avatar_url } : {}),
      ...(typeof r.feishu_avatar_fingerprint === "string" && r.feishu_avatar_fingerprint ? { feishuAvatarFingerprint: r.feishu_avatar_fingerprint } : {}),
      ...(typeof r.baseline_assistant_avatar_id === "string" && r.baseline_assistant_avatar_id ? { baselineAssistantAvatarId: r.baseline_assistant_avatar_id } : {}),
      ...(typeof r.baseline_feishu_avatar_fingerprint === "string" && r.baseline_feishu_avatar_fingerprint ? { baselineFeishuAvatarFingerprint: r.baseline_feishu_avatar_fingerprint } : {}),
      groupMsgCapability: (r.group_msg_capability as FeishuGroupCapability) || "unknown",
      requestedScopes: parseJsonSafe<string[]>(r.requested_scopes_json, []),
      verifiedScopes: parseJsonSafe<string[]>(r.verified_scopes_json, []),
      defaultScenario: isFeishuScenarioMode(r.default_scenario) ? r.default_scenario : "owner_dm",
      allowPeerDm: Number(r.allow_peer_dm) !== 0,
      pureLlmReplyEnabled: Number(r.pure_llm_reply_enabled) !== 0,
      botToBotThreadEnabled: Number(r.bot_to_bot_thread_enabled) !== 0,
      maxBotChainDepth: clampFeishuBotChainDepth(Number(r.max_bot_chain_depth)),
      bindingVersion: Number(r.binding_version ?? 1),
      status: (r.status as FeishuBindingStatus) || "pending",
      ...(typeof r.last_probed_at === "number" ? { lastProbedAt: r.last_probed_at } : {}),
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }

  private toRoomPolicy(r: Record<string, unknown>): FeishuRoomPolicyRecord {
    return {
      bindingId: String(r.binding_id), roomId: String(r.room_id),
      ...(typeof r.room_name === "string" && r.room_name ? { roomName: r.room_name } : {}),
      scenario: isFeishuScenarioMode(r.scenario) ? r.scenario : "work_group_oncall",
      pureLlmEnabled: Number(r.pure_llm_enabled) !== 0, allowBotToBotInThread: Number(r.allow_bot_to_bot_in_thread) !== 0,
      allowInternalConsult: Number(r.allow_internal_consult) !== 0,
      maxBotChainDepth: clampFeishuBotChainDepth(Number(r.max_bot_chain_depth)),
      cooldownMs: Number(r.cooldown_ms ?? FEISHU_DEFAULT_ROOM_COOLDOWN_MS),
      hourlyMax: Number(r.hourly_max ?? FEISHU_DEFAULT_ROOM_HOURLY_MAX),
      ...(typeof r.quiet_start_hour === "number" ? { quietStartHour: r.quiet_start_hour } : {}),
      ...(typeof r.quiet_end_hour === "number" ? { quietEndHour: r.quiet_end_hour } : {}),
      ...(typeof r.time_zone === "string" && r.time_zone ? { timeZone: r.time_zone } : {}),
      muted: Number(r.muted) !== 0, enabled: Number(r.enabled) !== 0, updatedAt: Number(r.updated_at),
    };
  }
}
