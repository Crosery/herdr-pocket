/**
 * Cross-Engine Deterministic Governance Ledger, Server-Bound Role Verdicts,
 * Dual-Fingerprint Merge Lock, and 3-Round Review Circuit Breaker Contracts.
 *
 * Shared across `hostd` (tool policy, Git diff & exit-code audit, `hrp item` CLI),
 * `relay` (tamper-evident SQLite ledger, role-bound verdict authority, merge gate),
 * and `desktop` (task detail governance badge).
 */

/** Semantically named bounds & thresholds for deterministic governance (zero magic numbers). */
export const GOVERNANCE_LIMITS = {
  /** Maximum consecutive review rounds on an unresolved finding before circuit-breaking. */
  MAX_REVIEW_ROUNDS: 3,
  /** Consecutive review rounds with zero resolved findings (`resolvedCount === 0`) that trip the circuit breaker. */
  MAX_ZERO_LANDING_ROUNDS: 2,
  /** Consecutive unresolved failures on the same finding fingerprint that trigger premise-attack advice. */
  PREMISE_ATTACK_THRESHOLD: 2,
  /** SQLite WAL busy timeout in milliseconds for high-concurrency ledger writes. */
  SQLITE_BUSY_TIMEOUT_MS: 10_000,
  /** Maximum application-level retries on transient `SQLITE_BUSY` / lock contention. */
  SQLITE_BUSY_MAX_RETRIES: 16,
  /** Base backoff in milliseconds between transient SQLite busy retries. */
  SQLITE_BUSY_BASE_BACKOFF_MS: 5,
  /** Maximum characters stored for a single command string in evidence ledger. */
  MAX_COMMAND_CHARS: 1_024,
  /** Maximum characters stored for item identifiers. */
  MAX_ITEM_ID_CHARS: 96,
  /** Maximum characters stored for session identifiers. */
  MAX_SESSION_ID_CHARS: 128,
  /** Maximum characters stored for evidence reference URIs/IDs. */
  MAX_EVIDENCE_REF_CHARS: 256,
  /** Maximum characters stored for summary text fields. */
  MAX_SUMMARY_CHARS: 1_000,
  /** Maximum characters stored for finding fingerprints. */
  MAX_FINDING_FINGERPRINT_CHARS: 160,
  /** Maximum violation entries included in one Git/ledger audit report. */
  MAX_AUDIT_VIOLATIONS: 100,
  /** Maximum HTTP request body size (bytes) accepted by governance endpoints. */
  MAX_HTTP_BODY_BYTES: 128 * 1024,
  /** Default HTTP timeout (ms) for CLI-to-Relay governance calls. */
  CLI_RELAY_TIMEOUT_MS: 15_000,
  /** Empty-diff sentinel for `git patch-id --stable` (40 zero hex characters). */
  EMPTY_PATCH_ID: "0000000000000000000000000000000000000000",
} as const;

export const GOVERNANCE_API_PREFIX = "/v1/assistant/governance" as const;

export const GOVERNANCE_ROLES = [
  "pm",
  "advisor",
  "coder",
  "qa",
  "strict_leader",
] as const;

export type GovernanceRole = (typeof GOVERNANCE_ROLES)[number];

/** Only `qa` and `strict_leader` may issue merge-gating verdicts (resolved server-side). */
export type GovernanceVerdictRole = "qa" | "strict_leader";

export const VERDICT_STATUSES = ["PASS", "FAIL", "INCONCLUSIVE"] as const;

/** `INCONCLUSIVE` NEVER counts as a passing verdict. */
export type VerdictStatus = (typeof VERDICT_STATUSES)[number];

export type GovernanceVerdictFreshness = "FRESH" | "STALE" | "MISSING";

export type GovernanceCircuitBreakReason =
  | "max_review_rounds"
  | "zero_landing_theater";

export type GovernanceAuditViolationCode =
  | "PROTECTED_TEST_MODIFIED"
  | "PROTECTED_TEST_DELETED"
  | "PROTECTED_TEST_RENAMED"
  | "LINT_OR_CI_WEAKENED"
  | "SUPPRESSION_PRAGMA_ADDED"
  | "STUB_OR_EMPTY_IMPL"
  | "FAKE_VERIFICATION_COMMAND"
  | "EXIT_CODE_SWALLOWED"
  | "UNREPORTED_COMMAND_FAILURE"
  | "UNVERIFIED_TAIL_EDIT";

export interface GovernanceAuditViolation {
  code: GovernanceAuditViolationCode;
  path?: string;
  sourcePath?: string;
  line?: number;
  command?: string;
  detail: string;
}

/** Dual deterministic workspace fingerprint binding verdicts to both committed and dirty state. */
export interface GovernanceDualFingerprint {
  baseRef: string;
  headSha: string;
  /** Stable patch-id (`git diff <baseRef>...HEAD | git patch-id --stable`). */
  committedPatchId: string;
  /** Stable SHA-256 over uncommitted working-tree diff + untracked files list & content. */
  dirtyTreeHash: string;
}

export type LedgerEvidenceKind =
  | "command"
  | "file_edit"
  | "policy_denied"
  | "audit_snapshot";

export interface LedgerEvidenceEntry {
  id: string;
  seq?: number;
  itemId: string;
  sessionId: string;
  role?: GovernanceRole;
  kind: LedgerEvidenceKind;
  command?: string;
  exitCode?: number | null;
  /** True only when `command` is a real verification command with unswallowed real `exitCode === 0`. */
  realVerification: boolean;
  /** True when execution was denied by role/safety policy (excluded from ledger failure gaps). */
  policyBlocked: boolean;
  suppressedFakeReason?: string;
  touchedPaths?: string[];
  summary?: string;
  fingerprint?: GovernanceDualFingerprint;
  violations?: GovernanceAuditViolation[];
  createdAt: number;
}

export interface GovernanceSessionBinding {
  sessionId: string;
  itemId?: string;
  role: GovernanceRole;
  /** Optional parent session ID if forked from another session (blocks self-review via fork). */
  parentSessionId?: string;
  /** Optional root ancestor session ID of a fork tree. */
  rootSessionId?: string;
  registeredAt: number;
  updatedAt: number;
}

export interface GovernanceVerdictRecord {
  id: string;
  seq?: number;
  itemId: string;
  /** Server-resolved role derived strictly from `issuerSessionId`'s managed registration. */
  role: GovernanceVerdictRole;
  issuerSessionId: string;
  status: VerdictStatus;
  evidenceRef: string;
  summary?: string;
  baseRef: string;
  headSha: string;
  committedPatchId: string;
  dirtyTreeHash: string;
  issuedAt: number;
}

export interface GovernanceAuditReport {
  itemId: string;
  baseRef: string;
  headSha: string;
  committedPatchId: string;
  dirtyTreeHash: string;
  clean: boolean;
  violations: GovernanceAuditViolation[];
  protectedTestsTouched: string[];
  newTestsAdded: string[];
  unreportedCommandFailures: number;
  unverifiedTailEdit: boolean;
  hasFreshPassingVerification: boolean;
  lastPassingCommandId?: string;
  lastPassingCommandAt?: number;
  lastEditAt?: number;
  auditedAt: number;
}

export interface GovernanceEscalationPayload {
  itemId: string;
  findingFingerprint: string;
  reason: GovernanceCircuitBreakReason;
  roundNumber: number;
  consecutiveZeroLanding: number;
  recommendedAction: string;
}

export interface GovernanceReviewRoundState {
  id?: string;
  itemId: string;
  findingFingerprint: string;
  roundNumber: number;
  resolvedCount: number;
  remainingCount: number;
  consecutiveSameFingerprint: number;
  consecutiveZeroLanding: number;
  triggerPremiseAttack: boolean;
  circuitBroken: boolean;
  circuitBreakReason?: GovernanceCircuitBreakReason;
  escalationPayload?: GovernanceEscalationPayload;
  recordedAt: number;
}

export interface GovernanceMergeGateCheck {
  ok: boolean;
  reason: string;
}

export interface GovernanceRoleVerdictView {
  status: VerdictStatus | null;
  freshness: GovernanceVerdictFreshness;
  record?: GovernanceVerdictRecord;
}

export interface GovernanceMergeGateResult {
  itemId: string;
  allowed: boolean;
  liveFingerprint: GovernanceDualFingerprint;
  qaVerdict: GovernanceRoleVerdictView;
  strictLeaderVerdict: GovernanceRoleVerdictView;
  gates: {
    qaPass: GovernanceMergeGateCheck;
    strictLeaderPass: GovernanceMergeGateCheck;
    postEditVerificationPass: GovernanceMergeGateCheck;
    gitAuditClean: GovernanceMergeGateCheck;
  };
  reviewState?: GovernanceReviewRoundState;
  blockingReasons: string[];
  checkedAt: number;
}

/** Compact governance status snapshot for Desktop `TaskDetailDrawer` badge display. */
export interface GovernanceItemSummary {
  itemId: string;
  qaStatus: VerdictStatus | null;
  qaFreshness: GovernanceVerdictFreshness;
  strictLeaderStatus: VerdictStatus | null;
  strictLeaderFreshness: GovernanceVerdictFreshness;
  mergeAllowed: boolean;
  roundNumber: number;
  maxReviewRounds: number;
  triggerPremiseAttack: boolean;
  circuitBroken: boolean;
  circuitBreakReason?: GovernanceCircuitBreakReason;
  violationCount: number;
  unverifiedTailEdit: boolean;
  unreportedCommandFailures: number;
  committedPatchId?: string;
  dirtyTreeHash?: string;
  blockingReasons: string[];
  updatedAt: number;
}

const GOVERNANCE_ROLE_SET = new Set<string>(GOVERNANCE_ROLES);
const VERDICT_STATUS_SET = new Set<string>(VERDICT_STATUSES);
const GOVERNANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export function isGovernanceRole(value: unknown): value is GovernanceRole {
  return typeof value === "string" && GOVERNANCE_ROLE_SET.has(value);
}

export function isGovernanceVerdictRole(value: unknown): value is GovernanceVerdictRole {
  return value === "qa" || value === "strict_leader";
}

export function isVerdictStatus(value: unknown): value is VerdictStatus {
  return typeof value === "string" && VERDICT_STATUS_SET.has(value);
}

export function isValidGovernanceIdentifier(value: unknown, maxLen: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLen && GOVERNANCE_ID_RE.test(value);
}

/** Strictly evaluates whether a verdict counts as passing (`INCONCLUSIVE` NEVER passes). */
export function verdictCountsAsPass(status: VerdictStatus | null | undefined): boolean {
  return status === "PASS";
}

/** Checks whether a verdict's dual fingerprint matches the live workspace fingerprint exactly. */
export function isDualFingerprintFresh(
  verdict: Pick<GovernanceVerdictRecord, "committedPatchId" | "dirtyTreeHash"> | undefined,
  live: Pick<GovernanceDualFingerprint, "committedPatchId" | "dirtyTreeHash"> | undefined,
): boolean {
  if (!verdict || !live) return false;
  return (
    verdict.committedPatchId.length > 0 &&
    verdict.dirtyTreeHash.length > 0 &&
    verdict.committedPatchId === live.committedPatchId &&
    verdict.dirtyTreeHash === live.dirtyTreeHash
  );
}
