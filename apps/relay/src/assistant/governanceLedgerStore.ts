/**
 * Relay Single-Authority Tamper-Evident Governance Ledger Store.
 * SQLite WAL persistence with append-only triggers (`item_evidence_ledger`,
 * `item_verdicts`, `item_review_rounds`), immutable-role & irreversible `ever_coder`
 * session registry, persistent item-level circuit-breaker lock, and 4-gate merge lock.
 */
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  GOVERNANCE_LIMITS, classifyGovernanceVerificationCommand, isDualFingerprintFresh,
  isGovernanceRole, isValidGovernanceIdentifier, isVerdictStatus, verdictCountsAsPass,
  type GovernanceAuditReport, type GovernanceAuditViolation, type GovernanceCircuitBreakReason,
  type GovernanceDualFingerprint, type GovernanceItemSummary, type GovernanceMergeGateResult,
  type GovernanceReviewRoundState, type GovernanceRole, type GovernanceRoleVerdictView,
  type GovernanceSessionBinding, type GovernanceVerdictRecord, type GovernanceVerdictRole,
  type LedgerEvidenceEntry, type LedgerEvidenceKind, type VerdictStatus,
} from "@herdr-pocket/protocol";

const MAX_FORK_LINEAGE_HOPS = 16;
const BUSY_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(GOVERNANCE_LIMITS.BUSY_WAIT_SLOT_BYTES));
const ID_HEX_LEN = GOVERNANCE_LIMITS.RECORD_ID_HEX_CHARS;
const ZERO_COUNT = 0;

export class GovernanceLedgerError extends Error {
  readonly status: number;
  readonly code: "bad_request" | "forbidden" | "not_found" | "conflict";
  constructor(status: number, code: "bad_request" | "forbidden" | "not_found" | "conflict", message: string) {
    super(message); this.status = status; this.code = code;
  }
}

export interface RegisterSessionInput { sessionId: string; role: GovernanceRole; itemId?: string; parentSessionId?: string; rootSessionId?: string }
export interface AppendEvidenceInput {
  itemId: string; sessionId: string; kind: LedgerEvidenceKind; command?: string; exitCode?: number | null;
  policyBlocked?: boolean; touchedPaths?: readonly string[]; summary?: string;
  fingerprint?: GovernanceDualFingerprint; violations?: readonly GovernanceAuditViolation[]; createdAt?: number;
}
export interface IssueVerdictInput {
  itemId: string; issuerSessionId: string; status: VerdictStatus; evidenceRef: string; summary?: string;
  baseRef: string; headSha: string; committedPatchId: string; dirtyTreeHash: string; claimedRole?: unknown;
}
export interface RecordReviewRoundInput { itemId: string; findingFingerprint: string; resolvedCount: number; remainingCount: number }
export interface GovernanceLedgerStoreOptions { now?: () => number }

function runWithBusyRetry<T>(fn: () => T): T {
  for (let attempt = 0; ; attempt += 1) {
    try { return fn(); } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/SQLITE_BUSY|database is locked|database table is locked/i.test(msg) || attempt >= GOVERNANCE_LIMITS.SQLITE_BUSY_MAX_RETRIES) throw err;
      Atomics.wait(BUSY_WAIT_BUFFER, 0, 0, GOVERNANCE_LIMITS.SQLITE_BUSY_BASE_BACKOFF_MS * (attempt + 1));
    }
  }
}

function requireId(val: unknown, max: number, label: string): string {
  if (!isValidGovernanceIdentifier(val, max)) throw new GovernanceLedgerError(400, "bad_request", `invalid ${label}`);
  return val;
}

export class GovernanceLedgerStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private closed = false;

  constructor(dbOrPath: DatabaseSync | string, opts?: GovernanceLedgerStoreOptions) {
    this.now = opts?.now ?? Date.now;
    this.db = typeof dbOrPath === "string" ? new DatabaseSync(dbOrPath) : dbOrPath;
    this.ownsDb = typeof dbOrPath === "string";
    runWithBusyRetry(() => this.initSchema());
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = ${GOVERNANCE_LIMITS.SQLITE_BUSY_TIMEOUT_MS};
      CREATE TABLE IF NOT EXISTS item_governance_sessions (
        session_id TEXT PRIMARY KEY, item_id TEXT, role TEXT NOT NULL, ever_coder INTEGER NOT NULL DEFAULT 0,
        parent_session_id TEXT, root_session_id TEXT, registered_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gov_sessions_item ON item_governance_sessions(item_id, role);
      CREATE TABLE IF NOT EXISTS item_evidence_ledger (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT,
        kind TEXT NOT NULL, command TEXT, exit_code INTEGER, real_verification INTEGER NOT NULL DEFAULT 0, policy_blocked INTEGER NOT NULL DEFAULT 0,
        suppressed_fake_reason TEXT, touched_paths_json TEXT, summary TEXT, base_ref TEXT, head_sha TEXT,
        committed_patch_id TEXT, dirty_tree_hash TEXT, violations_json TEXT, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gov_evidence_item ON item_evidence_ledger(item_id, seq);
      CREATE TRIGGER IF NOT EXISTS trg_gov_evidence_no_update BEFORE UPDATE ON item_evidence_ledger BEGIN SELECT RAISE(ABORT, 'item_evidence_ledger is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_gov_evidence_no_delete BEFORE DELETE ON item_evidence_ledger BEGIN SELECT RAISE(ABORT, 'item_evidence_ledger is append-only'); END;
      CREATE TABLE IF NOT EXISTS item_verdicts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL, role TEXT NOT NULL,
        issuer_session_id TEXT NOT NULL, status TEXT NOT NULL, evidence_ref TEXT NOT NULL, summary TEXT,
        base_ref TEXT NOT NULL, head_sha TEXT NOT NULL, committed_patch_id TEXT NOT NULL, dirty_tree_hash TEXT NOT NULL, issued_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gov_verdicts_item_role ON item_verdicts(item_id, role, seq);
      CREATE TRIGGER IF NOT EXISTS trg_gov_verdicts_no_update BEFORE UPDATE ON item_verdicts BEGIN SELECT RAISE(ABORT, 'item_verdicts is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_gov_verdicts_no_delete BEFORE DELETE ON item_verdicts BEGIN SELECT RAISE(ABORT, 'item_verdicts is append-only'); END;
      CREATE TABLE IF NOT EXISTS item_review_rounds (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL, finding_fingerprint TEXT NOT NULL,
        round_number INTEGER NOT NULL, resolved_count INTEGER NOT NULL, remaining_count INTEGER NOT NULL,
        consecutive_same_fp INTEGER NOT NULL, consecutive_zero_landing INTEGER NOT NULL, trigger_premise_attack INTEGER NOT NULL,
        circuit_broken INTEGER NOT NULL, circuit_break_reason TEXT, recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gov_rounds_item ON item_review_rounds(item_id, seq);
      CREATE INDEX IF NOT EXISTS idx_gov_rounds_item_fp ON item_review_rounds(item_id, finding_fingerprint, seq);
      CREATE TRIGGER IF NOT EXISTS trg_gov_rounds_no_update BEFORE UPDATE ON item_review_rounds BEGIN SELECT RAISE(ABORT, 'item_review_rounds is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_gov_rounds_no_delete BEFORE DELETE ON item_review_rounds BEGIN SELECT RAISE(ABORT, 'item_review_rounds is append-only'); END;
      CREATE TABLE IF NOT EXISTS item_circuit_resets (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL,
        reset_after_round_seq INTEGER NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL, reset_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gov_resets_item ON item_circuit_resets(item_id, seq);
    `);
    const cols = new Set((this.db.prepare("PRAGMA table_info(item_governance_sessions)").all() as Array<{ name: string }>).map((c) => c.name));
    if (!cols.has("ever_coder")) this.db.exec("ALTER TABLE item_governance_sessions ADD COLUMN ever_coder INTEGER NOT NULL DEFAULT 0");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) { try { this.db.close(); } catch { /* ignore */ } }
  }

  /** Registers an immutable session role & lineage; rejects role/lineage changes (403) and sets irreversible `ever_coder=1`. */
  registerSession(input: RegisterSessionInput): GovernanceSessionBinding {
    const sid = requireId(input.sessionId, GOVERNANCE_LIMITS.MAX_SESSION_ID_CHARS, "sessionId");
    if (!isGovernanceRole(input.role)) throw new GovernanceLedgerError(400, "bad_request", "invalid governance role");
    if (input.itemId !== undefined) requireId(input.itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS, "itemId");
    const ts = this.now();
    const parentId = input.parentSessionId?.trim() || null;
    const explicitRoot = input.rootSessionId?.trim() || null;

    return runWithBusyRetry(() => {
      const parentRow = parentId ? this.getSessionBinding(parentId) : null;
      const resolvedRoot = explicitRoot ?? (parentId ? parentRow?.rootSessionId ?? parentId : sid);
      const existing = this.getSessionBinding(sid);
      if (existing) {
        if (existing.role !== input.role) throw new GovernanceLedgerError(403, "forbidden", `会话 ${sid} 已绑定角色 ${existing.role}，禁止变更为 ${input.role}`);
        if (parentId && existing.parentSessionId !== parentId) throw new GovernanceLedgerError(403, "forbidden", `会话 ${sid} 禁止篡改父会话谱系`);
        if (explicitRoot && existing.rootSessionId !== explicitRoot) throw new GovernanceLedgerError(403, "forbidden", `会话 ${sid} 禁止篡改根会话谱系`);
        if (input.itemId && !existing.itemId) this.db.prepare("UPDATE item_governance_sessions SET item_id = ?, updated_at = ? WHERE session_id = ?").run(input.itemId, ts, sid);
        return this.getSessionBinding(sid)!;
      }
      const everCoder = input.role === "coder" || (parentId ? this.hasCoderInLineage(parentId) : false) ? 1 : 0;
      this.db.prepare(
        "INSERT INTO item_governance_sessions (session_id, item_id, role, ever_coder, parent_session_id, root_session_id, registered_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(sid, input.itemId ?? null, input.role, everCoder, parentId, resolvedRoot, ts, ts);
      return this.getSessionBinding(sid)!;
    });
  }

  getSessionBinding(sessionId: string): GovernanceSessionBinding | null {
    const r = this.db.prepare("SELECT * FROM item_governance_sessions WHERE session_id = ?").get(sessionId) as Record<string, unknown> | undefined;
    if (!r || !isGovernanceRole(r.role)) return null;
    return {
      sessionId: String(r.session_id), ...(typeof r.item_id === "string" ? { itemId: r.item_id } : {}),
      role: r.role, everCoder: Number(r.ever_coder) === 1 || r.role === "coder",
      ...(typeof r.parent_session_id === "string" ? { parentSessionId: r.parent_session_id } : {}),
      ...(typeof r.root_session_id === "string" ? { rootSessionId: r.root_session_id } : {}),
      registeredAt: Number(r.registered_at), updatedAt: Number(r.updated_at),
    };
  }

  private collectLineageIds(sessionId: string): Set<string> {
    const ids = new Set<string>([sessionId]);
    let cur: string | undefined = sessionId;
    for (let hop = 0; hop < MAX_FORK_LINEAGE_HOPS && cur; hop += 1) {
      const b = this.getSessionBinding(cur);
      if (!b) break;
      if (b.rootSessionId) ids.add(b.rootSessionId);
      if (b.parentSessionId && !ids.has(b.parentSessionId)) { ids.add(b.parentSessionId); cur = b.parentSessionId; }
      else break;
    }
    return ids;
  }

  private hasCoderInLineage(sessionId: string): boolean {
    for (const id of this.collectLineageIds(sessionId)) {
      const b = this.getSessionBinding(id);
      if (b && (b.role === "coder" || b.everCoder)) return true;
    }
    return false;
  }

  private sharesSessionLineage(aId: string, bId: string): boolean {
    if (aId === bId) return true;
    const a = this.collectLineageIds(aId);
    for (const id of this.collectLineageIds(bId)) if (a.has(id)) return true;
    return false;
  }

  private getCoderSessionIdsForItem(itemId: string): string[] {
    const ids = new Set<string>();
    for (const r of this.db.prepare("SELECT session_id FROM item_governance_sessions WHERE item_id = ? AND (role = 'coder' OR ever_coder = 1)").all(itemId) as Array<{ session_id: string }>) ids.add(r.session_id);
    for (const r of this.db.prepare("SELECT DISTINCT session_id FROM item_evidence_ledger WHERE item_id = ? AND kind = 'file_edit'").all(itemId) as Array<{ session_id: string }>) ids.add(r.session_id);
    return [...ids];
  }

  appendEvidence(input: AppendEvidenceInput): LedgerEvidenceEntry {
    const itemId = requireId(input.itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS, "itemId");
    const sessionId = requireId(input.sessionId, GOVERNANCE_LIMITS.MAX_SESSION_ID_CHARS, "sessionId");
    const policyBlocked = Boolean(input.policyBlocked || input.kind === "policy_denied");
    const cmdText = input.command ? input.command.slice(0, GOVERNANCE_LIMITS.MAX_COMMAND_CHARS) : undefined;
    const exitCode = typeof input.exitCode === "number" && Number.isInteger(input.exitCode) ? input.exitCode : null;
    const classified = input.kind === "command"
      ? classifyGovernanceVerificationCommand(cmdText, exitCode, { policyBlocked })
      : { realVerification: false, policyBlocked, countsAsFailure: false };
    const id = `ev_${randomUUID().replace(/-/g, "").slice(0, ID_HEX_LEN)}`;
    const createdAt = input.createdAt ?? this.now();
    const binding = this.getSessionBinding(sessionId);
    const summary = input.summary ? input.summary.slice(0, GOVERNANCE_LIMITS.MAX_SUMMARY_CHARS) : undefined;

    return runWithBusyRetry(() => {
      if (input.kind === "file_edit" && binding && !binding.everCoder) {
        this.db.prepare("UPDATE item_governance_sessions SET ever_coder = 1, updated_at = ? WHERE session_id = ?").run(createdAt, sessionId);
      }
      const info = this.db.prepare(
        `INSERT INTO item_evidence_ledger (
          id, item_id, session_id, role, kind, command, exit_code, real_verification, policy_blocked, suppressed_fake_reason,
          touched_paths_json, summary, base_ref, head_sha, committed_patch_id, dirty_tree_hash, violations_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, itemId, sessionId, binding?.role ?? null, input.kind, cmdText ?? null, exitCode,
        classified.realVerification ? 1 : 0, policyBlocked ? 1 : 0, classified.suppressedFakeReason ?? null,
        input.touchedPaths?.length ? JSON.stringify(input.touchedPaths) : null, summary ?? null,
        input.fingerprint?.baseRef ?? null, input.fingerprint?.headSha ?? null, input.fingerprint?.committedPatchId ?? null,
        input.fingerprint?.dirtyTreeHash ?? null, input.violations ? JSON.stringify(input.violations.slice(0, GOVERNANCE_LIMITS.MAX_AUDIT_VIOLATIONS)) : null, createdAt,
      );
      return {
        id, seq: Number(info.lastInsertRowid), itemId, sessionId, ...(binding?.role ? { role: binding.role } : {}), kind: input.kind,
        ...(cmdText ? { command: cmdText } : {}), ...(exitCode !== null ? { exitCode } : {}),
        realVerification: classified.realVerification, policyBlocked,
        ...(classified.suppressedFakeReason ? { suppressedFakeReason: classified.suppressedFakeReason } : {}),
        ...(input.touchedPaths?.length ? { touchedPaths: [...input.touchedPaths] } : {}),
        ...(summary ? { summary } : {}), ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
        ...(input.violations ? { violations: [...input.violations] } : {}), createdAt,
      };
    });
  }

  listEvidence(itemId: string): LedgerEvidenceEntry[] {
    const rows = this.db.prepare("SELECT * FROM item_evidence_ledger WHERE item_id = ? ORDER BY seq ASC").all(itemId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id), seq: Number(r.seq), itemId: String(r.item_id), sessionId: String(r.session_id),
      ...(typeof r.role === "string" && isGovernanceRole(r.role) ? { role: r.role } : {}), kind: String(r.kind) as LedgerEvidenceKind,
      ...(typeof r.command === "string" ? { command: r.command } : {}), ...(typeof r.exit_code === "number" ? { exitCode: r.exit_code } : {}),
      realVerification: Number(r.real_verification) === 1, policyBlocked: Number(r.policy_blocked) === 1,
      ...(typeof r.suppressed_fake_reason === "string" ? { suppressedFakeReason: r.suppressed_fake_reason } : {}),
      ...(typeof r.touched_paths_json === "string" ? { touchedPaths: JSON.parse(r.touched_paths_json) as string[] } : {}),
      ...(typeof r.summary === "string" ? { summary: r.summary } : {}),
      ...(typeof r.committed_patch_id === "string" && typeof r.dirty_tree_hash === "string"
        ? { fingerprint: { baseRef: String(r.base_ref ?? ""), headSha: String(r.head_sha ?? ""), committedPatchId: r.committed_patch_id, dirtyTreeHash: r.dirty_tree_hash } }
        : {}),
      ...(typeof r.violations_json === "string" ? { violations: JSON.parse(r.violations_json) as GovernanceAuditViolation[] } : {}),
      createdAt: Number(r.created_at),
    }));
  }

  /** Issues a server-bound verdict (403 on unregistered/non-QA/Leader/spoofed role/ever_coder/fork collision). */
  issueVerdict(input: IssueVerdictInput): GovernanceVerdictRecord {
    const itemId = requireId(input.itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS, "itemId");
    const issuerSessionId = requireId(input.issuerSessionId, GOVERNANCE_LIMITS.MAX_SESSION_ID_CHARS, "issuerSessionId");
    if (!isVerdictStatus(input.status)) throw new GovernanceLedgerError(400, "bad_request", "status must be PASS, FAIL, or INCONCLUSIVE");
    const evidenceRef = (input.evidenceRef ?? "").trim();
    if (!evidenceRef || evidenceRef.length > GOVERNANCE_LIMITS.MAX_EVIDENCE_REF_CHARS) throw new GovernanceLedgerError(400, "bad_request", "valid evidenceRef is required");
    const [baseRef, headSha, committedPatchId, dirtyTreeHash] = [input.baseRef, input.headSha, input.committedPatchId, input.dirtyTreeHash].map((s) => (s ?? "").trim());
    if (!baseRef || !headSha || !committedPatchId || !dirtyTreeHash) throw new GovernanceLedgerError(400, "bad_request", "complete dual fingerprint is required");

    return runWithBusyRetry(() => {
      const binding = this.getSessionBinding(issuerSessionId);
      if (!binding) throw new GovernanceLedgerError(403, "forbidden", "签发会话未在服务端注册");
      if (binding.role !== "qa" && binding.role !== "strict_leader") throw new GovernanceLedgerError(403, "forbidden", `角色 ${binding.role} 无权签发验票`);
      if (binding.everCoder || this.hasCoderInLineage(issuerSessionId)) throw new GovernanceLedgerError(403, "forbidden", "曾作为开发或派生自开发会话，永久禁止签发验票");
      if (input.claimedRole !== undefined && input.claimedRole !== null && input.claimedRole !== "") throw new GovernanceLedgerError(403, "forbidden", "禁止客户端传入 role 字段，角色仅由服务端绑定");
      for (const coderSessionId of this.getCoderSessionIdsForItem(itemId)) {
        if (this.sharesSessionLineage(issuerSessionId, coderSessionId)) throw new GovernanceLedgerError(403, "forbidden", "签发会话与开发会话同源，禁止自审自签");
      }
      const peerRole: GovernanceVerdictRole = binding.role === "qa" ? "strict_leader" : "qa";
      const peerVerdict = this.getLatestVerdict(itemId, peerRole);
      if (peerVerdict && isDualFingerprintFresh(peerVerdict, { committedPatchId, dirtyTreeHash }) && this.sharesSessionLineage(issuerSessionId, peerVerdict.issuerSessionId)) {
        throw new GovernanceLedgerError(403, "forbidden", "质检验收与监督复核会话不可同源");
      }
      const id = `vrd_${randomUUID().replace(/-/g, "").slice(0, ID_HEX_LEN)}`;
      const issuedAt = this.now();
      const summary = input.summary?.trim() ? input.summary.trim().slice(0, GOVERNANCE_LIMITS.MAX_SUMMARY_CHARS) : undefined;
      const info = this.db.prepare(
        "INSERT INTO item_verdicts (id, item_id, role, issuer_session_id, status, evidence_ref, summary, base_ref, head_sha, committed_patch_id, dirty_tree_hash, issued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, itemId, binding.role, issuerSessionId, input.status, evidenceRef, summary ?? null, baseRef, headSha, committedPatchId, dirtyTreeHash, issuedAt);
      return { id, seq: Number(info.lastInsertRowid), itemId, role: binding.role, issuerSessionId, status: input.status, evidenceRef, ...(summary ? { summary } : {}), baseRef, headSha, committedPatchId, dirtyTreeHash, issuedAt };
    });
  }

  getLatestVerdict(itemId: string, role: GovernanceVerdictRole): GovernanceVerdictRecord | null {
    const r = this.db.prepare("SELECT * FROM item_verdicts WHERE item_id = ? AND role = ? ORDER BY seq DESC LIMIT 1").get(itemId, role) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id), seq: Number(r.seq), itemId: String(r.item_id), role: String(r.role) as GovernanceVerdictRole,
      issuerSessionId: String(r.issuer_session_id), status: String(r.status) as VerdictStatus, evidenceRef: String(r.evidence_ref),
      ...(typeof r.summary === "string" ? { summary: r.summary } : {}), baseRef: String(r.base_ref), headSha: String(r.head_sha),
      committedPatchId: String(r.committed_patch_id), dirtyTreeHash: String(r.dirty_tree_hash), issuedAt: Number(r.issued_at),
    };
  }

  private getLatestResetSeq(itemId: string): number {
    const r = this.db.prepare("SELECT reset_after_round_seq FROM item_circuit_resets WHERE item_id = ? ORDER BY seq DESC LIMIT 1").get(itemId) as { reset_after_round_seq: number } | undefined;
    return r ? Number(r.reset_after_round_seq) : ZERO_COUNT;
  }

  /** Admin-only explicit circuit breaker unlock for a given itemId. */
  resetCircuitBreaker(itemId: string, actor: string, reason: string): { itemId: string; resetAfterRoundSeq: number; resetAt: number } {
    const cleanItem = requireId(itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS, "itemId");
    const cleanReason = (reason ?? "").trim().slice(0, GOVERNANCE_LIMITS.MAX_SUMMARY_CHARS);
    if (!cleanReason) throw new GovernanceLedgerError(400, "bad_request", "解除熔断必须填写原因");
    return runWithBusyRetry(() => {
      const latest = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM item_review_rounds WHERE item_id = ?").get(cleanItem) as { max_seq: number };
      const resetAfterRoundSeq = Number(latest.max_seq);
      const resetAt = this.now();
      const id = `rst_${randomUUID().replace(/-/g, "").slice(0, ID_HEX_LEN)}`;
      this.db.prepare("INSERT INTO item_circuit_resets (id, item_id, reset_after_round_seq, actor, reason, reset_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, cleanItem, resetAfterRoundSeq, actor.slice(0, GOVERNANCE_LIMITS.MAX_SESSION_ID_CHARS), cleanReason, resetAt);
      return { itemId: cleanItem, resetAfterRoundSeq, resetAt };
    });
  }

  /** Records a review round with persistent item-level circuit lock & alternating-fingerprint protection. */
  recordReviewRound(input: RecordReviewRoundInput): GovernanceReviewRoundState {
    const itemId = requireId(input.itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS, "itemId");
    const fp = (input.findingFingerprint ?? "").trim().slice(0, GOVERNANCE_LIMITS.MAX_FINDING_FINGERPRINT_CHARS);
    if (!fp) throw new GovernanceLedgerError(400, "bad_request", "findingFingerprint is required");
    const resolvedCount = Math.max(ZERO_COUNT, Math.floor(Number(input.resolvedCount) || ZERO_COUNT));
    const remainingCount = Math.max(ZERO_COUNT, Math.floor(Number(input.remainingCount) || ZERO_COUNT));

    return runWithBusyRetry(() => {
      const resetSeq = this.getLatestResetSeq(itemId);
      const priorBroken = this.db.prepare("SELECT * FROM item_review_rounds WHERE item_id = ? AND seq > ? AND circuit_broken = 1 ORDER BY seq DESC LIMIT 1").get(itemId, resetSeq) as Record<string, unknown> | undefined;
      const prevSame = this.db.prepare("SELECT * FROM item_review_rounds WHERE item_id = ? AND seq > ? AND finding_fingerprint = ? ORDER BY seq DESC LIMIT 1").get(itemId, resetSeq, fp) as Record<string, unknown> | undefined;
      const prevAny = this.db.prepare("SELECT * FROM item_review_rounds WHERE item_id = ? AND seq > ? ORDER BY seq DESC LIMIT 1").get(itemId, resetSeq) as Record<string, unknown> | undefined;
      const unresolvedRow = this.db.prepare("SELECT COUNT(*) AS n FROM item_review_rounds WHERE item_id = ? AND seq > ? AND remaining_count > 0").get(itemId, resetSeq) as { n: number };

      const roundNumber = prevSame ? Number(prevSame.round_number) + 1 : 1;
      const totalItemUnresolvedRounds = Number(unresolvedRow.n) + (remainingCount > ZERO_COUNT ? 1 : ZERO_COUNT);
      let consecutiveSameFingerprint = ZERO_COUNT;
      let consecutiveZeroLanding = ZERO_COUNT;
      let triggerPremiseAttack = false;
      let circuitBroken = Boolean(priorBroken);
      let circuitBreakReason: GovernanceCircuitBreakReason | undefined =
        priorBroken ? ((priorBroken.circuit_break_reason as GovernanceCircuitBreakReason | null) ?? "max_review_rounds") : undefined;

      if (remainingCount > ZERO_COUNT) {
        consecutiveSameFingerprint = prevSame ? Number(prevSame.consecutive_same_fp) + 1 : 1;
        consecutiveZeroLanding = resolvedCount === ZERO_COUNT ? (prevAny ? Number(prevAny.consecutive_zero_landing) + 1 : 1) : ZERO_COUNT;
        triggerPremiseAttack = consecutiveSameFingerprint >= GOVERNANCE_LIMITS.PREMISE_ATTACK_THRESHOLD;
        const hitZero = consecutiveZeroLanding >= GOVERNANCE_LIMITS.MAX_ZERO_LANDING_ROUNDS;
        const hitMax = roundNumber >= GOVERNANCE_LIMITS.MAX_REVIEW_ROUNDS || totalItemUnresolvedRounds >= GOVERNANCE_LIMITS.MAX_REVIEW_ROUNDS;
        if (hitZero || hitMax) {
          circuitBroken = true;
          if (!circuitBreakReason) circuitBreakReason = hitZero && !hitMax ? "zero_landing_theater" : "max_review_rounds";
        }
      }

      const id = `rnd_${randomUUID().replace(/-/g, "").slice(0, ID_HEX_LEN)}`;
      const recordedAt = this.now();
      this.db.prepare(
        "INSERT INTO item_review_rounds (id, item_id, finding_fingerprint, round_number, resolved_count, remaining_count, consecutive_same_fp, consecutive_zero_landing, trigger_premise_attack, circuit_broken, circuit_break_reason, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, itemId, fp, roundNumber, resolvedCount, remainingCount, consecutiveSameFingerprint, consecutiveZeroLanding, triggerPremiseAttack ? 1 : 0, circuitBroken ? 1 : 0, circuitBreakReason ?? null, recordedAt);

      return this.withEscalation({
        id, itemId, findingFingerprint: fp, roundNumber: Math.max(roundNumber, totalItemUnresolvedRounds),
        resolvedCount, remainingCount, consecutiveSameFingerprint, consecutiveZeroLanding,
        triggerPremiseAttack, circuitBroken, circuitBreakReason, recordedAt,
      });
    });
  }

  getLatestReviewState(itemId: string): GovernanceReviewRoundState | null {
    const resetSeq = this.getLatestResetSeq(itemId);
    const r = this.db.prepare("SELECT * FROM item_review_rounds WHERE item_id = ? AND seq > ? ORDER BY seq DESC LIMIT 1").get(itemId, resetSeq) as Record<string, unknown> | undefined;
    if (!r) return null;
    const broken = this.db.prepare("SELECT * FROM item_review_rounds WHERE item_id = ? AND seq > ? AND circuit_broken = 1 ORDER BY seq DESC LIMIT 1").get(itemId, resetSeq) as Record<string, unknown> | undefined;
    const unresolved = this.db.prepare("SELECT COUNT(*) AS n FROM item_review_rounds WHERE item_id = ? AND seq > ? AND remaining_count > 0").get(itemId, resetSeq) as { n: number };
    const circuitBroken = Boolean(broken) || Number(r.circuit_broken) === 1;
    const circuitBreakReason = circuitBroken ? ((broken?.circuit_break_reason ?? r.circuit_break_reason ?? "max_review_rounds") as GovernanceCircuitBreakReason) : undefined;
    return this.withEscalation({
      id: String(r.id), itemId: String(r.item_id), findingFingerprint: String(r.finding_fingerprint),
      roundNumber: Math.max(Number(r.round_number), Number(unresolved.n)),
      resolvedCount: Number(r.resolved_count), remainingCount: Number(r.remaining_count),
      consecutiveSameFingerprint: Number(r.consecutive_same_fp), consecutiveZeroLanding: Number(r.consecutive_zero_landing),
      triggerPremiseAttack: Number(r.trigger_premise_attack) === 1, circuitBroken, circuitBreakReason, recordedAt: Number(r.recorded_at),
    });
  }

  private withEscalation(s: Omit<GovernanceReviewRoundState, "escalationPayload">): GovernanceReviewRoundState {
    if (!s.circuitBroken || !s.circuitBreakReason) return s;
    return {
      ...s,
      escalationPayload: {
        itemId: s.itemId, findingFingerprint: s.findingFingerprint, reason: s.circuitBreakReason,
        roundNumber: s.roundNumber, consecutiveZeroLanding: s.consecutiveZeroLanding,
        recommendedAction: s.circuitBreakReason === "zero_landing_theater"
          ? "连续两轮零落地，停止空转评审并升级人工拍板" : "已达三轮评审上限，停止继续重试并升级人工决策",
      },
    };
  }

  hasGovernanceRecords(itemId: string): boolean {
    for (const sql of [
      "SELECT 1 FROM item_governance_sessions WHERE item_id = ? LIMIT 1",
      "SELECT 1 FROM item_evidence_ledger WHERE item_id = ? LIMIT 1",
      "SELECT 1 FROM item_verdicts WHERE item_id = ? LIMIT 1",
      "SELECT 1 FROM item_review_rounds WHERE item_id = ? LIMIT 1",
    ]) { if (this.db.prepare(sql).get(itemId)) return true; }
    return false;
  }

  auditItemLedger(itemId: string) {
    const entries = this.listEvidence(itemId);
    let lastPassingCommandId: string | undefined;
    let lastPassingCommandAt: number | undefined;
    let lastEditSeq = -1;
    let lastPassSeq = -1;
    let lastSwallowSeq = -1;
    let lastEditAt: number | undefined;
    let unreportedCommandFailures = ZERO_COUNT;
    let latestAuditSnapshot: LedgerEvidenceEntry | undefined;
    const violations: GovernanceAuditViolation[] = [];
    const auditSnapshots: LedgerEvidenceEntry[] = [];

    for (const entry of entries) {
      const seq = entry.seq ?? entry.createdAt;
      if (entry.kind === "audit_snapshot") { latestAuditSnapshot = entry; auditSnapshots.push(entry); continue; }
      if (entry.policyBlocked || entry.kind === "policy_denied") continue;
      if (entry.kind === "file_edit") { lastEditSeq = seq; lastEditAt = entry.createdAt; continue; }
      if (entry.kind !== "command") continue;
      if (entry.suppressedFakeReason === "exit_code_swallowed") { lastSwallowSeq = seq; violations.push({ code: "EXIT_CODE_SWALLOWED", command: entry.command, detail: "存在吞掉非零退出码的伪验证命令" }); }
      else if (entry.suppressedFakeReason === "fake_verification_command") violations.push({ code: "FAKE_VERIFICATION_COMMAND", command: entry.command, detail: "无效空跑命令不计入验证" });
      if (typeof entry.exitCode === "number" && entry.exitCode !== ZERO_COUNT) {
        unreportedCommandFailures += 1;
        violations.push({ code: "UNREPORTED_COMMAND_FAILURE", command: entry.command, detail: `命令真实返回非零退出码（${entry.exitCode}）` });
      } else if (entry.realVerification && entry.exitCode === ZERO_COUNT) {
        unreportedCommandFailures = ZERO_COUNT; lastPassingCommandId = entry.id; lastPassingCommandAt = entry.createdAt; lastPassSeq = seq;
      }
    }
    const unverifiedTailEdit = lastEditSeq >= ZERO_COUNT && (lastPassSeq < ZERO_COUNT || lastEditSeq > lastPassSeq);
    const hasPostEditSwallowedCommand = lastSwallowSeq >= ZERO_COUNT && (lastEditSeq < ZERO_COUNT || lastSwallowSeq > lastEditSeq);
    if (unverifiedTailEdit) violations.push({ code: "UNVERIFIED_TAIL_EDIT", detail: "最后一次改码后尚未重跑真实验证" });
    return {
      unreportedCommandFailures, unverifiedTailEdit, hasPostEditSwallowedCommand,
      hasFreshPassingVerification: lastPassSeq >= ZERO_COUNT && !unverifiedTailEdit && !hasPostEditSwallowedCommand && unreportedCommandFailures === ZERO_COUNT,
      ...(lastPassingCommandId ? { lastPassingCommandId } : {}), ...(lastPassingCommandAt !== undefined ? { lastPassingCommandAt } : {}),
      ...(lastEditAt !== undefined ? { lastEditAt } : {}), ...(latestAuditSnapshot ? { latestAuditSnapshot } : {}), auditSnapshots, violations,
    };
  }

  private verdictView(rec: GovernanceVerdictRecord | null, live?: GovernanceDualFingerprint): GovernanceRoleVerdictView {
    if (!rec) return { status: null, freshness: "MISSING" };
    return { status: rec.status, freshness: !live || isDualFingerprintFresh(rec, live) ? "FRESH" : "STALE", record: rec };
  }

  /** Unlocks merge ONLY when all 4 deterministic gates pass, no persisted snapshot violations exist, and no circuit breaker is tripped. */
  verifyMergeGate(
    itemId: string,
    liveFingerprint: GovernanceDualFingerprint,
    gitAudit?: Pick<GovernanceAuditReport, "clean" | "violations" | "committedPatchId" | "dirtyTreeHash">,
  ): GovernanceMergeGateResult {
    const qaRaw = this.getLatestVerdict(itemId, "qa");
    const leaderRaw = this.getLatestVerdict(itemId, "strict_leader");
    const qaVerdict = this.verdictView(qaRaw, liveFingerprint);
    const strictLeaderVerdict = this.verdictView(leaderRaw, liveFingerprint);
    const ledgerAudit = this.auditItemLedger(itemId);
    const reviewState = this.getLatestReviewState(itemId) ?? undefined;
    const coderIds = this.getCoderSessionIdsForItem(itemId);
    const blockingReasons: string[] = [];

    const checkRoleGate = (label: string, rec: GovernanceVerdictRecord | null, view: GovernanceRoleVerdictView, peerRec?: GovernanceVerdictRecord | null) => {
      if (!rec || view.freshness === "MISSING") return { ok: false, reason: `缺少${label}验票` };
      if (view.freshness === "STALE") return { ok: false, reason: `代码已变更，${label}验票已失效，需重新核验` };
      if (!verdictCountsAsPass(rec.status)) return { ok: false, reason: `${label}验票未通过（${rec.status === "INCONCLUSIVE" ? "结论待定" : "未通过"}）` };
      if (this.hasCoderInLineage(rec.issuerSessionId) || coderIds.some((cid) => this.sharesSessionLineage(rec.issuerSessionId, cid))) return { ok: false, reason: `${label}签发会话与开发会话同源，禁止自审放行` };
      if (peerRec && this.sharesSessionLineage(rec.issuerSessionId, peerRec.issuerSessionId)) return { ok: false, reason: `${label}与另一评审方会话同源，无法独立双签` };
      return { ok: true, reason: `${label}新鲜通过` };
    };

    const qaPass = checkRoleGate("质检验收", qaRaw, qaVerdict);
    const strictLeaderPass = checkRoleGate("监督复核", leaderRaw, strictLeaderVerdict, qaRaw);
    const postEditVerificationPass =
      ledgerAudit.hasPostEditSwallowedCommand ? { ok: false, reason: "最近改码后存在吞掉退出码的伪验证命令，禁止放行" }
      : ledgerAudit.unreportedCommandFailures > ZERO_COUNT ? { ok: false, reason: `存在 ${ledgerAudit.unreportedCommandFailures} 项未收敛命令失败` }
      : ledgerAudit.unverifiedTailEdit ? { ok: false, reason: "最后一次改码后尚未重跑真实验证" }
      : !ledgerAudit.hasFreshPassingVerification ? { ok: false, reason: "缺少通过的真实测试或校验命令记录" }
      : { ok: true, reason: "已通过最后一次改码后的真实校验" };

    const matchingLedgerViolationCount = ledgerAudit.auditSnapshots
      .filter((s) => s.fingerprint && isDualFingerprintFresh(s.fingerprint, liveFingerprint))
      .reduce((acc, s) => acc + (s.violations?.length ?? ZERO_COUNT), ZERO_COUNT);

    const auditSrc = gitAudit
      ? { matches: isDualFingerprintFresh(gitAudit, liveFingerprint), clean: gitAudit.clean && gitAudit.violations.length === ZERO_COUNT && matchingLedgerViolationCount === ZERO_COUNT, count: gitAudit.violations.length + matchingLedgerViolationCount }
      : ledgerAudit.latestAuditSnapshot?.fingerprint
        ? { matches: isDualFingerprintFresh(ledgerAudit.latestAuditSnapshot.fingerprint, liveFingerprint), clean: matchingLedgerViolationCount === ZERO_COUNT && (ledgerAudit.latestAuditSnapshot.violations?.length ?? ZERO_COUNT) === ZERO_COUNT, count: Math.max(matchingLedgerViolationCount, ledgerAudit.latestAuditSnapshot.violations?.length ?? ZERO_COUNT) }
        : null;
    const gitAuditClean = !auditSrc ? { ok: false, reason: "尚未提交当前代码快照的审计报告" }
      : !auditSrc.matches ? { ok: false, reason: "代码审计快照已过期，需重新扫描" }
      : !auditSrc.clean ? { ok: false, reason: `代码审计存在 ${auditSrc.count} 项违规，禁止放行` }
      : { ok: true, reason: "代码审计通过（0 违规）" };

    for (const g of [qaPass, strictLeaderPass, postEditVerificationPass, gitAuditClean]) if (!g.ok) blockingReasons.push(g.reason);
    if (reviewState?.circuitBroken) {
      blockingReasons.push(reviewState.circuitBreakReason === "zero_landing_theater"
        ? "连续两轮零落地，已触发熔断锁，需人工解除" : "已达三轮评审上限，已触发熔断锁，需人工拍板");
    }

    return {
      itemId, allowed: qaPass.ok && strictLeaderPass.ok && postEditVerificationPass.ok && gitAuditClean.ok && !reviewState?.circuitBroken,
      liveFingerprint, qaVerdict, strictLeaderVerdict, gates: { qaPass, strictLeaderPass, postEditVerificationPass, gitAuditClean },
      ...(reviewState ? { reviewState } : {}), blockingReasons, checkedAt: this.now(),
    };
  }

  /** Returns `null` when an item has zero governance records (e.g. personal/manual tasks). */
  getItemSummary(itemId: string, liveFingerprint?: GovernanceDualFingerprint): GovernanceItemSummary | null {
    if (!this.hasGovernanceRecords(itemId)) return null;
    const qaRaw = this.getLatestVerdict(itemId, "qa");
    const leaderRaw = this.getLatestVerdict(itemId, "strict_leader");
    const ref = qaRaw ?? leaderRaw;
    const effectiveFp = liveFingerprint ?? (ref ? { baseRef: ref.baseRef, headSha: ref.headSha, committedPatchId: ref.committedPatchId, dirtyTreeHash: ref.dirtyTreeHash } : undefined);
    const ledgerAudit = this.auditItemLedger(itemId);
    const review = this.getLatestReviewState(itemId);
    const gate = effectiveFp ? this.verifyMergeGate(itemId, effectiveFp) : null;
    return {
      itemId,
      qaStatus: gate ? gate.qaVerdict.status : qaRaw?.status ?? null,
      qaFreshness: gate ? gate.qaVerdict.freshness : qaRaw ? "FRESH" : "MISSING",
      strictLeaderStatus: gate ? gate.strictLeaderVerdict.status : leaderRaw?.status ?? null,
      strictLeaderFreshness: gate ? gate.strictLeaderVerdict.freshness : leaderRaw ? "FRESH" : "MISSING",
      mergeAllowed: gate?.allowed ?? false,
      roundNumber: review?.roundNumber ?? ZERO_COUNT, maxReviewRounds: GOVERNANCE_LIMITS.MAX_REVIEW_ROUNDS,
      triggerPremiseAttack: review?.triggerPremiseAttack ?? false, circuitBroken: review?.circuitBroken ?? false,
      ...(review?.circuitBreakReason ? { circuitBreakReason: review.circuitBreakReason } : {}),
      violationCount: ledgerAudit.violations.length + (ledgerAudit.latestAuditSnapshot?.violations?.length ?? ZERO_COUNT),
      unverifiedTailEdit: ledgerAudit.unverifiedTailEdit, unreportedCommandFailures: ledgerAudit.unreportedCommandFailures,
      ...(effectiveFp ? { committedPatchId: effectiveFp.committedPatchId, dirtyTreeHash: effectiveFp.dirtyTreeHash } : {}),
      blockingReasons: gate?.blockingReasons ?? ["尚未完成双票核验与代码审计"], updatedAt: this.now(),
    };
  }
}
