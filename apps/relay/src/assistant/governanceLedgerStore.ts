/**
 * Relay Single-Authority Tamper-Evident Governance Ledger Store.
 * SQLite WAL persistence with append-only triggers (`item_evidence_ledger`,
 * `item_verdicts`, `item_review_rounds`) and server-owned session role registry.
 */
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  GOVERNANCE_LIMITS, isDualFingerprintFresh, isGovernanceRole, isValidGovernanceIdentifier,
  isVerdictStatus, verdictCountsAsPass,
  type GovernanceAuditReport, type GovernanceAuditViolation, type GovernanceCircuitBreakReason,
  type GovernanceDualFingerprint, type GovernanceItemSummary, type GovernanceMergeGateResult,
  type GovernanceReviewRoundState, type GovernanceRole, type GovernanceRoleVerdictView,
  type GovernanceSessionBinding, type GovernanceVerdictRecord, type GovernanceVerdictRole,
  type LedgerEvidenceEntry, type LedgerEvidenceKind, type VerdictStatus,
} from "@herdr-pocket/protocol";

const MAX_FORK_LINEAGE_HOPS = 16;
const BUSY_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const FAKE_CMD_RE = /^\s*(?:echo|printf|true|:)(?:\s|$)|(?:^|\s)(?:--version|-V|--help|-h|--collect-only|--co|--list-tests|--dry-run)(?:\s|$)/i;
const SWALLOWER_RE = /(?:\|\|\s*(?:echo|printf|true|:|exit\s+0)\b|;\s*(?:echo|printf|true|:|exit\s+0)(?:\s|$))/i;

export class GovernanceLedgerError extends Error {
  readonly status: number;
  readonly code: "bad_request" | "forbidden" | "not_found" | "conflict";
  constructor(status: number, code: "bad_request" | "forbidden" | "not_found" | "conflict", message: string) {
    super(message);
    this.status = status;
    this.code = code;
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

function classifyServerCommand(command: string | undefined, exitCode: unknown, policyBlocked: boolean) {
  if (policyBlocked) return { realVerification: false, countsAsFailure: false };
  const cmd = (command ?? "").trim();
  const hasInt = typeof exitCode === "number" && Number.isInteger(exitCode);
  if (cmd && SWALLOWER_RE.test(cmd)) return { realVerification: false, suppressedFakeReason: "exit_code_swallowed", countsAsFailure: hasInt && exitCode !== 0 };
  if (cmd && FAKE_CMD_RE.test(cmd)) return { realVerification: false, suppressedFakeReason: "fake_verification_command", countsAsFailure: hasInt && exitCode !== 0 };
  if (!cmd || !hasInt) return { realVerification: false, countsAsFailure: false };
  return { realVerification: exitCode === 0, countsAsFailure: exitCode !== 0 };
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
        session_id TEXT PRIMARY KEY, item_id TEXT, role TEXT NOT NULL,
        parent_session_id TEXT, root_session_id TEXT, registered_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gov_sessions_item ON item_governance_sessions(item_id, role);
      CREATE TABLE IF NOT EXISTS item_evidence_ledger (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL,
        session_id TEXT NOT NULL, role TEXT, kind TEXT NOT NULL, command TEXT, exit_code INTEGER,
        real_verification INTEGER NOT NULL DEFAULT 0, policy_blocked INTEGER NOT NULL DEFAULT 0,
        suppressed_fake_reason TEXT, touched_paths_json TEXT, summary TEXT, base_ref TEXT, head_sha TEXT,
        committed_patch_id TEXT, dirty_tree_hash TEXT, violations_json TEXT, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gov_evidence_item ON item_evidence_ledger(item_id, seq);
      CREATE TRIGGER IF NOT EXISTS trg_gov_evidence_no_update BEFORE UPDATE ON item_evidence_ledger BEGIN SELECT RAISE(ABORT, 'item_evidence_ledger is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_gov_evidence_no_delete BEFORE DELETE ON item_evidence_ledger BEGIN SELECT RAISE(ABORT, 'item_evidence_ledger is append-only'); END;
      CREATE TABLE IF NOT EXISTS item_verdicts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL,
        role TEXT NOT NULL, issuer_session_id TEXT NOT NULL, status TEXT NOT NULL, evidence_ref TEXT NOT NULL,
        summary TEXT, base_ref TEXT NOT NULL, head_sha TEXT NOT NULL, committed_patch_id TEXT NOT NULL,
        dirty_tree_hash TEXT NOT NULL, issued_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gov_verdicts_item_role ON item_verdicts(item_id, role, seq);
      CREATE TRIGGER IF NOT EXISTS trg_gov_verdicts_no_update BEFORE UPDATE ON item_verdicts BEGIN SELECT RAISE(ABORT, 'item_verdicts is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_gov_verdicts_no_delete BEFORE DELETE ON item_verdicts BEGIN SELECT RAISE(ABORT, 'item_verdicts is append-only'); END;
      CREATE TABLE IF NOT EXISTS item_review_rounds (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL,
        finding_fingerprint TEXT NOT NULL, round_number INTEGER NOT NULL, resolved_count INTEGER NOT NULL,
        remaining_count INTEGER NOT NULL, consecutive_same_fp INTEGER NOT NULL, consecutive_zero_landing INTEGER NOT NULL,
        trigger_premise_attack INTEGER NOT NULL, circuit_broken INTEGER NOT NULL, circuit_break_reason TEXT, recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gov_rounds_item ON item_review_rounds(item_id, seq);
      CREATE INDEX IF NOT EXISTS idx_gov_rounds_item_fp ON item_review_rounds(item_id, finding_fingerprint, seq);
      CREATE TRIGGER IF NOT EXISTS trg_gov_rounds_no_update BEFORE UPDATE ON item_review_rounds BEGIN SELECT RAISE(ABORT, 'item_review_rounds is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_gov_rounds_no_delete BEFORE DELETE ON item_review_rounds BEGIN SELECT RAISE(ABORT, 'item_review_rounds is append-only'); END;
    `);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) { try { this.db.close(); } catch { /* ignore */ } }
  }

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
      this.db.prepare(
        `INSERT INTO item_governance_sessions (session_id, item_id, role, parent_session_id, root_session_id, registered_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           item_id = COALESCE(excluded.item_id, item_governance_sessions.item_id),
           role = excluded.role,
           parent_session_id = COALESCE(excluded.parent_session_id, item_governance_sessions.parent_session_id),
           root_session_id = COALESCE(excluded.root_session_id, item_governance_sessions.root_session_id),
           updated_at = excluded.updated_at`,
      ).run(sid, input.itemId ?? null, input.role, parentId, resolvedRoot, existing?.registeredAt ?? ts, ts);
      return this.getSessionBinding(sid)!;
    });
  }

  getSessionBinding(sessionId: string): GovernanceSessionBinding | null {
    const r = this.db.prepare("SELECT * FROM item_governance_sessions WHERE session_id = ?").get(sessionId) as Record<string, unknown> | undefined;
    if (!r || !isGovernanceRole(r.role)) return null;
    return {
      sessionId: String(r.session_id),
      ...(typeof r.item_id === "string" ? { itemId: r.item_id } : {}),
      role: r.role,
      ...(typeof r.parent_session_id === "string" ? { parentSessionId: r.parent_session_id } : {}),
      ...(typeof r.root_session_id === "string" ? { rootSessionId: r.root_session_id } : {}),
      registeredAt: Number(r.registered_at),
      updatedAt: Number(r.updated_at),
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

  private sharesSessionLineage(aId: string, bId: string): boolean {
    if (aId === bId) return true;
    const a = this.collectLineageIds(aId);
    for (const id of this.collectLineageIds(bId)) if (a.has(id)) return true;
    return false;
  }

  private getCoderSessionIdsForItem(itemId: string): string[] {
    const ids = new Set<string>();
    for (const r of this.db.prepare("SELECT session_id FROM item_governance_sessions WHERE item_id = ? AND role = 'coder'").all(itemId) as Array<{ session_id: string }>) ids.add(r.session_id);
    for (const r of this.db.prepare("SELECT DISTINCT session_id FROM item_evidence_ledger WHERE item_id = ? AND kind = 'file_edit'").all(itemId) as Array<{ session_id: string }>) ids.add(r.session_id);
    return [...ids];
  }

  appendEvidence(input: AppendEvidenceInput): LedgerEvidenceEntry {
    const itemId = requireId(input.itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS, "itemId");
    const sessionId = requireId(input.sessionId, GOVERNANCE_LIMITS.MAX_SESSION_ID_CHARS, "sessionId");
    const policyBlocked = Boolean(input.policyBlocked || input.kind === "policy_denied");
    const cmdText = input.command ? input.command.slice(0, GOVERNANCE_LIMITS.MAX_COMMAND_CHARS) : undefined;
    const exitCode = typeof input.exitCode === "number" && Number.isInteger(input.exitCode) ? input.exitCode : null;
    const classified = input.kind === "command" ? classifyServerCommand(cmdText, exitCode, policyBlocked) : { realVerification: false, countsAsFailure: false };
    const id = `ev_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createdAt = input.createdAt ?? this.now();
    const binding = this.getSessionBinding(sessionId);
    const summary = input.summary ? input.summary.slice(0, GOVERNANCE_LIMITS.MAX_SUMMARY_CHARS) : undefined;

    return runWithBusyRetry(() => {
      const info = this.db.prepare(
        `INSERT INTO item_evidence_ledger (
          id, item_id, session_id, role, kind, command, exit_code, real_verification, policy_blocked,
          suppressed_fake_reason, touched_paths_json, summary, base_ref, head_sha, committed_patch_id,
          dirty_tree_hash, violations_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, itemId, sessionId, binding?.role ?? null, input.kind, cmdText ?? null, exitCode,
        classified.realVerification ? 1 : 0, policyBlocked ? 1 : 0, classified.suppressedFakeReason ?? null,
        input.touchedPaths?.length ? JSON.stringify(input.touchedPaths) : null, summary ?? null,
        input.fingerprint?.baseRef ?? null, input.fingerprint?.headSha ?? null,
        input.fingerprint?.committedPatchId ?? null, input.fingerprint?.dirtyTreeHash ?? null,
        input.violations ? JSON.stringify(input.violations.slice(0, GOVERNANCE_LIMITS.MAX_AUDIT_VIOLATIONS)) : null, createdAt,
      );
      return {
        id, seq: Number(info.lastInsertRowid), itemId, sessionId,
        ...(binding?.role ? { role: binding.role } : {}), kind: input.kind,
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
      ...(typeof r.role === "string" && isGovernanceRole(r.role) ? { role: r.role } : {}),
      kind: String(r.kind) as LedgerEvidenceKind,
      ...(typeof r.command === "string" ? { command: r.command } : {}),
      ...(typeof r.exit_code === "number" ? { exitCode: r.exit_code } : {}),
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

  /** Issues a server-bound verdict (403 on unregistered/non-QA/Leader/spoofed role/coder or fork collision). */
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
      if (!binding) throw new GovernanceLedgerError(403, "forbidden", "issuer session is not registered");
      if (binding.role !== "qa" && binding.role !== "strict_leader") throw new GovernanceLedgerError(403, "forbidden", `session role "${binding.role}" cannot issue verdicts`);
      if (input.claimedRole !== undefined && input.claimedRole !== null && input.claimedRole !== "") throw new GovernanceLedgerError(403, "forbidden", "client-supplied role is forbidden; role is strictly server-bound");
      for (const coderSessionId of this.getCoderSessionIdsForItem(itemId)) {
        if (this.sharesSessionLineage(issuerSessionId, coderSessionId)) throw new GovernanceLedgerError(403, "forbidden", `issuer "${issuerSessionId}" collides with coder session "${coderSessionId}"`);
      }
      const peerRole: GovernanceVerdictRole = binding.role === "qa" ? "strict_leader" : "qa";
      const peerVerdict = this.getLatestVerdict(itemId, peerRole);
      if (peerVerdict && isDualFingerprintFresh(peerVerdict, { committedPatchId, dirtyTreeHash }) && this.sharesSessionLineage(issuerSessionId, peerVerdict.issuerSessionId)) {
        throw new GovernanceLedgerError(403, "forbidden", `issuer "${issuerSessionId}" shares lineage with ${peerRole} session "${peerVerdict.issuerSessionId}"`);
      }
      const id = `vrd_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const issuedAt = this.now();
      const summary = input.summary?.trim() ? input.summary.trim().slice(0, GOVERNANCE_LIMITS.MAX_SUMMARY_CHARS) : undefined;
      const info = this.db.prepare(
        `INSERT INTO item_verdicts (id, item_id, role, issuer_session_id, status, evidence_ref, summary, base_ref, head_sha, committed_patch_id, dirty_tree_hash, issued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

  /** Records a review round and evaluates premise-attack & 3-round / 2x zero-landing circuit breaker. */
  recordReviewRound(input: RecordReviewRoundInput): GovernanceReviewRoundState {
    const itemId = requireId(input.itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS, "itemId");
    const fp = (input.findingFingerprint ?? "").trim().slice(0, GOVERNANCE_LIMITS.MAX_FINDING_FINGERPRINT_CHARS);
    if (!fp) throw new GovernanceLedgerError(400, "bad_request", "findingFingerprint is required");
    const resolvedCount = Math.max(0, Math.floor(Number(input.resolvedCount) || 0));
    const remainingCount = Math.max(0, Math.floor(Number(input.remainingCount) || 0));

    return runWithBusyRetry(() => {
      const prevSame = this.db.prepare("SELECT * FROM item_review_rounds WHERE item_id = ? AND finding_fingerprint = ? ORDER BY seq DESC LIMIT 1").get(itemId, fp) as Record<string, unknown> | undefined;
      const prevAny = this.db.prepare("SELECT * FROM item_review_rounds WHERE item_id = ? ORDER BY seq DESC LIMIT 1").get(itemId) as Record<string, unknown> | undefined;
      const roundNumber = prevSame ? Number(prevSame.round_number) + 1 : 1;
      let consecutiveSameFingerprint = 0;
      let consecutiveZeroLanding = 0;
      let triggerPremiseAttack = false;
      let circuitBroken = false;
      let circuitBreakReason: GovernanceCircuitBreakReason | undefined;

      if (remainingCount > 0) {
        consecutiveSameFingerprint = prevSame ? Number(prevSame.consecutive_same_fp) + 1 : 1;
        consecutiveZeroLanding = resolvedCount === 0 ? (prevAny ? Number(prevAny.consecutive_zero_landing) + 1 : 1) : 0;
        triggerPremiseAttack = consecutiveSameFingerprint >= GOVERNANCE_LIMITS.PREMISE_ATTACK_THRESHOLD;
        const hitZero = consecutiveZeroLanding >= GOVERNANCE_LIMITS.MAX_ZERO_LANDING_ROUNDS;
        const hitMax = roundNumber >= GOVERNANCE_LIMITS.MAX_REVIEW_ROUNDS;
        circuitBroken = hitZero || hitMax;
        if (hitZero && !hitMax) circuitBreakReason = "zero_landing_theater";
        else if (hitMax) circuitBreakReason = "max_review_rounds";
      }

      const id = `rnd_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const recordedAt = this.now();
      this.db.prepare(
        `INSERT INTO item_review_rounds (id, item_id, finding_fingerprint, round_number, resolved_count, remaining_count, consecutive_same_fp, consecutive_zero_landing, trigger_premise_attack, circuit_broken, circuit_break_reason, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, itemId, fp, roundNumber, resolvedCount, remainingCount, consecutiveSameFingerprint, consecutiveZeroLanding, triggerPremiseAttack ? 1 : 0, circuitBroken ? 1 : 0, circuitBreakReason ?? null, recordedAt);

      return this.withEscalation({
        id, itemId, findingFingerprint: fp, roundNumber, resolvedCount, remainingCount,
        consecutiveSameFingerprint, consecutiveZeroLanding, triggerPremiseAttack, circuitBroken, circuitBreakReason, recordedAt,
      });
    });
  }

  getLatestReviewState(itemId: string): GovernanceReviewRoundState | null {
    const r = this.db.prepare("SELECT * FROM item_review_rounds WHERE item_id = ? ORDER BY seq DESC LIMIT 1").get(itemId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return this.withEscalation({
      id: String(r.id), itemId: String(r.item_id), findingFingerprint: String(r.finding_fingerprint),
      roundNumber: Number(r.round_number), resolvedCount: Number(r.resolved_count), remainingCount: Number(r.remaining_count),
      consecutiveSameFingerprint: Number(r.consecutive_same_fp), consecutiveZeroLanding: Number(r.consecutive_zero_landing),
      triggerPremiseAttack: Number(r.trigger_premise_attack) === 1, circuitBroken: Number(r.circuit_broken) === 1,
      circuitBreakReason: (r.circuit_break_reason as GovernanceCircuitBreakReason | null) ?? undefined, recordedAt: Number(r.recorded_at),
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
          ? "连续两轮零落地，停止空转评审并升级人工拍板"
          : "同一问题已达 3 轮评审上限，停止继续重试并升级人工决策",
      },
    };
  }

  auditItemLedger(itemId: string) {
    const entries = this.listEvidence(itemId);
    let lastPassingCommandId: string | undefined;
    let lastPassingCommandAt: number | undefined;
    let lastEditSeq = -1;
    let lastPassSeq = -1;
    let lastEditAt: number | undefined;
    let unreportedCommandFailures = 0;
    let latestAuditSnapshot: LedgerEvidenceEntry | undefined;
    const violations: GovernanceAuditViolation[] = [];

    for (const entry of entries) {
      const seq = entry.seq ?? entry.createdAt;
      if (entry.kind === "audit_snapshot") { latestAuditSnapshot = entry; continue; }
      if (entry.policyBlocked || entry.kind === "policy_denied") continue;
      if (entry.kind === "file_edit") { lastEditSeq = seq; lastEditAt = entry.createdAt; continue; }
      if (entry.kind !== "command") continue;
      if (entry.suppressedFakeReason === "exit_code_swallowed") violations.push({ code: "EXIT_CODE_SWALLOWED", command: entry.command, detail: "Exit-code swallower detected" });
      else if (entry.suppressedFakeReason === "fake_verification_command") violations.push({ code: "FAKE_VERIFICATION_COMMAND", command: entry.command, detail: "Fake verification command ignored" });
      if (typeof entry.exitCode === "number" && entry.exitCode !== 0) {
        unreportedCommandFailures += 1;
        violations.push({ code: "UNREPORTED_COMMAND_FAILURE", command: entry.command, detail: `Non-zero exit code (${entry.exitCode})` });
      } else if (entry.realVerification && entry.exitCode === 0) {
        unreportedCommandFailures = 0; lastPassingCommandId = entry.id; lastPassingCommandAt = entry.createdAt; lastPassSeq = seq;
      }
    }
    const unverifiedTailEdit = lastEditSeq >= 0 && (lastPassSeq < 0 || lastEditSeq > lastPassSeq);
    if (unverifiedTailEdit) violations.push({ code: "UNVERIFIED_TAIL_EDIT", detail: "Code edited after last real passing verification" });
    return {
      unreportedCommandFailures, unverifiedTailEdit,
      hasFreshPassingVerification: lastPassSeq >= 0 && !unverifiedTailEdit && unreportedCommandFailures === 0,
      ...(lastPassingCommandId ? { lastPassingCommandId } : {}),
      ...(lastPassingCommandAt !== undefined ? { lastPassingCommandAt } : {}),
      ...(lastEditAt !== undefined ? { lastEditAt } : {}),
      ...(latestAuditSnapshot ? { latestAuditSnapshot } : {}), violations,
    };
  }

  private verdictView(rec: GovernanceVerdictRecord | null, live?: GovernanceDualFingerprint): GovernanceRoleVerdictView {
    if (!rec) return { status: null, freshness: "MISSING" };
    return { status: rec.status, freshness: !live || isDualFingerprintFresh(rec, live) ? "FRESH" : "STALE", record: rec };
  }

  /** Unlocks merge ONLY when all 4 deterministic gates pass and no circuit breaker is tripped. */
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
      if (!rec || view.freshness === "MISSING") return { ok: false, reason: `missing ${label} verdict` };
      if (view.freshness === "STALE") return { ok: false, reason: `${label} verdict fingerprint is STALE` };
      if (!verdictCountsAsPass(rec.status)) return { ok: false, reason: `${label} verdict status is ${rec.status} (must be PASS)` };
      if (coderIds.some((cid) => this.sharesSessionLineage(rec.issuerSessionId, cid))) return { ok: false, reason: `${label} issuer collides with coder lineage` };
      if (peerRec && this.sharesSessionLineage(rec.issuerSessionId, peerRec.issuerSessionId)) return { ok: false, reason: `${label} issuer collides with peer verdict lineage` };
      return { ok: true, reason: `fresh ${label} PASS verified` };
    };

    const qaPass = checkRoleGate("QA", qaRaw, qaVerdict);
    const strictLeaderPass = checkRoleGate("Strict Leader", leaderRaw, strictLeaderVerdict, qaRaw);
    const postEditVerificationPass =
      ledgerAudit.unreportedCommandFailures > 0 ? { ok: false, reason: `unreported command failure count is ${ledgerAudit.unreportedCommandFailures}` }
      : ledgerAudit.unverifiedTailEdit ? { ok: false, reason: "unverified tail edit after last passing verification" }
      : !ledgerAudit.hasFreshPassingVerification ? { ok: false, reason: "missing real exit_code=0 verification command in ledger" }
      : { ok: true, reason: "post-edit real exit_code=0 verification present" };

    const auditSrc = gitAudit
      ? { matches: isDualFingerprintFresh(gitAudit, liveFingerprint), clean: gitAudit.clean && gitAudit.violations.length === 0, count: gitAudit.violations.length }
      : ledgerAudit.latestAuditSnapshot?.fingerprint
        ? { matches: isDualFingerprintFresh(ledgerAudit.latestAuditSnapshot.fingerprint, liveFingerprint), clean: (ledgerAudit.latestAuditSnapshot.violations?.length ?? 0) === 0, count: ledgerAudit.latestAuditSnapshot.violations?.length ?? 0 }
        : null;
    const gitAuditClean = !auditSrc ? { ok: false, reason: "missing clean git diff audit for live fingerprint" }
      : !auditSrc.matches ? { ok: false, reason: "git audit fingerprint is STALE" }
      : !auditSrc.clean ? { ok: false, reason: `git diff audit has ${auditSrc.count} violation(s)` }
      : { ok: true, reason: "git diff audit clean (0 violations)" };

    for (const g of [qaPass, strictLeaderPass, postEditVerificationPass, gitAuditClean]) if (!g.ok) blockingReasons.push(g.reason);
    if (reviewState?.circuitBroken) blockingReasons.push(`review circuit breaker tripped (${reviewState.circuitBreakReason ?? "max_review_rounds"})`);

    return {
      itemId,
      allowed: qaPass.ok && strictLeaderPass.ok && postEditVerificationPass.ok && gitAuditClean.ok && !reviewState?.circuitBroken,
      liveFingerprint, qaVerdict, strictLeaderVerdict,
      gates: { qaPass, strictLeaderPass, postEditVerificationPass, gitAuditClean },
      ...(reviewState ? { reviewState } : {}), blockingReasons, checkedAt: this.now(),
    };
  }

  getItemSummary(itemId: string, liveFingerprint?: GovernanceDualFingerprint): GovernanceItemSummary {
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
      roundNumber: review?.roundNumber ?? 0,
      maxReviewRounds: GOVERNANCE_LIMITS.MAX_REVIEW_ROUNDS,
      triggerPremiseAttack: review?.triggerPremiseAttack ?? false,
      circuitBroken: review?.circuitBroken ?? false,
      ...(review?.circuitBreakReason ? { circuitBreakReason: review.circuitBreakReason } : {}),
      violationCount: ledgerAudit.violations.length + (ledgerAudit.latestAuditSnapshot?.violations?.length ?? 0),
      unverifiedTailEdit: ledgerAudit.unverifiedTailEdit,
      unreportedCommandFailures: ledgerAudit.unreportedCommandFailures,
      ...(effectiveFp ? { committedPatchId: effectiveFp.committedPatchId, dirtyTreeHash: effectiveFp.dirtyTreeHash } : {}),
      blockingReasons: gate?.blockingReasons ?? ["尚未完成双票与审计校验"],
      updatedAt: this.now(),
    };
  }
}
