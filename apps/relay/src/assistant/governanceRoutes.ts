/**
 * HTTP route dispatcher for Relay Governance Ledger & Merge Lock endpoints:
 * - `POST /v1/assistant/governance/sessions` (STRICTLY `admin` only — viewer/host 403)
 * - `POST /v1/assistant/governance/items/:itemId/circuit-reset` (STRICTLY `admin` only — 403)
 * - `POST /v1/assistant/governance/items/:itemId/evidence` (admin / viewer / host)
 * - `GET  /v1/assistant/governance/items/:itemId/audit` (admin / viewer / host)
 * - `POST /v1/assistant/governance/items/:itemId/verdicts` (admin / viewer / host; role bound server-side)
 * - `GET  /v1/assistant/governance/items/:itemId/verdicts/verify` (admin / viewer / host)
 * - `POST /v1/assistant/governance/items/:itemId/rounds` (admin / viewer / host)
 * - `POST /v1/assistant/governance/items/:itemId/merge-gate` (admin / viewer / host; strict gitAudit schema)
 * - `GET  /v1/assistant/governance/items/:itemId/summary` (admin / viewer / host; returns null when ungoverned)
 */
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import {
  GOVERNANCE_API_PREFIX,
  GOVERNANCE_LIMITS,
  isExactGovernanceRoute,
  isGovernanceRole,
  isVerdictStatus,
  type Device,
  type GovernanceAuditReport,
  type GovernanceDualFingerprint,
  type LedgerEvidenceKind,
  type RpcErrorCode,
} from "@herdr-pocket/protocol";
import { GovernanceLedgerError, GovernanceLedgerStore } from "./governanceLedgerStore.ts";

const SESSIONS_PATH = `${GOVERNANCE_API_PREFIX}/sessions`;
const ITEM_EVIDENCE_RE = /^\/v1\/assistant\/governance\/items\/([^/]+)\/evidence$/;
const ITEM_AUDIT_RE = /^\/v1\/assistant\/governance\/items\/([^/]+)\/audit$/;
const ITEM_VERDICTS_RE = /^\/v1\/assistant\/governance\/items\/([^/]+)\/verdicts$/;
const ITEM_VERDICTS_VERIFY_RE = /^\/v1\/assistant\/governance\/items\/([^/]+)\/verdicts\/verify$/;
const ITEM_ROUNDS_RE = /^\/v1\/assistant\/governance\/items\/([^/]+)\/rounds$/;
const ITEM_CIRCUIT_RESET_RE = /^\/v1\/assistant\/governance\/items\/([^/]+)\/circuit-reset$/;
const ITEM_MERGE_GATE_RE = /^\/v1\/assistant\/governance\/items\/([^/]+)\/merge-gate$/;
const ITEM_SUMMARY_RE = /^\/v1\/assistant\/governance\/items\/([^/]+)\/summary$/;

const VALID_EVIDENCE_KINDS = new Set<LedgerEvidenceKind>(["command", "file_edit", "policy_denied", "audit_snapshot"]);

const ledgerByStoreKey = new WeakMap<object, GovernanceLedgerStore>();

export interface GovernanceRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  auth: Device | "admin" | null;
  httpServer: Server;
  dbPath: string;
  storeKey: object;
  readJson: (req: IncomingMessage, maxBytes: number) => Promise<Record<string, unknown> | null | undefined>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}

/** Resolves (or lazily initializes) the Relay-scoped `GovernanceLedgerStore`, closing cleanly with `httpServer`. */
export function resolveGovernanceLedgerStore(storeKey: object, dbPath: string, httpServer?: Server): GovernanceLedgerStore {
  const existing = ledgerByStoreKey.get(storeKey);
  if (existing) return existing;
  const created = new GovernanceLedgerStore(dbPath);
  ledgerByStoreKey.set(storeKey, created);
  httpServer?.once("close", () => created.close());
  return created;
}

function decodeItemId(raw: string): string {
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    throw new GovernanceLedgerError(400, "bad_request", "invalid URL-encoded itemId");
  }
}

function parseFingerprintFromQuery(url: URL): GovernanceDualFingerprint | undefined {
  const committedPatchId = url.searchParams.get("committedPatchId")?.trim() ?? "";
  const dirtyTreeHash = url.searchParams.get("dirtyTreeHash")?.trim() ?? "";
  if (!committedPatchId || !dirtyTreeHash) return undefined;
  return {
    baseRef: url.searchParams.get("baseRef")?.trim() || "HEAD~1",
    headSha: url.searchParams.get("headSha")?.trim() || "HEAD",
    committedPatchId,
    dirtyTreeHash,
  };
}

function parseFingerprintFromBody(raw: unknown): GovernanceDualFingerprint | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const committedPatchId = typeof obj.committedPatchId === "string" ? obj.committedPatchId.trim() : "";
  const dirtyTreeHash = typeof obj.dirtyTreeHash === "string" ? obj.dirtyTreeHash.trim() : "";
  const baseRef = typeof obj.baseRef === "string" ? obj.baseRef.trim() : "";
  const headSha = typeof obj.headSha === "string" ? obj.headSha.trim() : "";
  if (!committedPatchId || !dirtyTreeHash || !baseRef || !headSha) return undefined;
  return { baseRef, headSha, committedPatchId, dirtyTreeHash };
}

function parseValidatedGitAudit(
  raw: unknown,
): Pick<GovernanceAuditReport, "clean" | "violations" | "committedPatchId" | "dirtyTreeHash"> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new GovernanceLedgerError(400, "bad_request", "gitAudit must be a valid object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.clean !== "boolean") throw new GovernanceLedgerError(400, "bad_request", "gitAudit.clean must be a boolean");
  if (!Array.isArray(obj.violations)) throw new GovernanceLedgerError(400, "bad_request", "gitAudit.violations must be an array");
  const committedPatchId = typeof obj.committedPatchId === "string" ? obj.committedPatchId.trim() : "";
  const dirtyTreeHash = typeof obj.dirtyTreeHash === "string" ? obj.dirtyTreeHash.trim() : "";
  if (!committedPatchId || !dirtyTreeHash) {
    throw new GovernanceLedgerError(400, "bad_request", "gitAudit.committedPatchId and dirtyTreeHash are required");
  }
  for (const item of obj.violations) {
    if (!item || typeof item !== "object" || typeof (item as { code?: unknown }).code !== "string" || typeof (item as { detail?: unknown }).detail !== "string") {
      throw new GovernanceLedgerError(400, "bad_request", "each gitAudit violation must contain string code and detail");
    }
  }
  return {
    clean: obj.clean,
    violations: obj.violations as GovernanceAuditReport["violations"],
    committedPatchId,
    dirtyTreeHash,
  };
}

function mapErrorCode(code: GovernanceLedgerError["code"]): RpcErrorCode {
  if (code === "forbidden") return "unauthorized";
  if (code === "not_found") return "not_found";
  return "bad_request";
}

/** Handles all exact `/v1/assistant/governance*` routes; returns true if matched. */
export async function handleGovernanceRoutes(deps: GovernanceRouteDeps): Promise<boolean> {
  const { req, res, path, auth, httpServer, dbPath, storeKey, readJson, sendJson, sendError } = deps;
  if (!isExactGovernanceRoute(path)) return false;

  if (!auth) {
    sendError(res, 401, "unauthorized", "需要有效的设备或管理员令牌");
    return true;
  }

  const ledger = resolveGovernanceLedgerStore(storeKey, dbPath, httpServer);
  const url = new URL(req.url ?? path, "http://relay");

  try {
    if (req.method === "POST" && path === SESSIONS_PATH) {
      if (auth !== "admin") {
        sendError(res, 403, "unauthorized", "仅管理员令牌可注册治理会话角色");
        return true;
      }
      const body = (await readJson(req, GOVERNANCE_LIMITS.MAX_HTTP_BODY_BYTES)) ?? {};
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      if (!isGovernanceRole(body.role)) {
        sendError(res, 400, "bad_request", "valid governance role is required");
        return true;
      }
      const binding = ledger.registerSession({
        sessionId,
        role: body.role,
        ...(typeof body.itemId === "string" && body.itemId.trim() ? { itemId: body.itemId.trim() } : {}),
        ...(typeof body.parentSessionId === "string" && body.parentSessionId.trim() ? { parentSessionId: body.parentSessionId.trim() } : {}),
        ...(typeof body.rootSessionId === "string" && body.rootSessionId.trim() ? { rootSessionId: body.rootSessionId.trim() } : {}),
      });
      sendJson(res, 200, { session: binding });
      return true;
    }

    const resetMatch = ITEM_CIRCUIT_RESET_RE.exec(path);
    if (resetMatch && req.method === "POST") {
      if (auth !== "admin") {
        sendError(res, 403, "unauthorized", "仅管理员令牌可解除熔断保护锁");
        return true;
      }
      const itemId = decodeItemId(resetMatch[1]!);
      const body = (await readJson(req, GOVERNANCE_LIMITS.MAX_HTTP_BODY_BYTES)) ?? {};
      const reason = typeof body.reason === "string" ? body.reason : "";
      const reset = ledger.resetCircuitBreaker(itemId, "admin", reason);
      sendJson(res, 200, { reset });
      return true;
    }

    const evidenceMatch = ITEM_EVIDENCE_RE.exec(path);
    if (evidenceMatch && req.method === "POST") {
      const itemId = decodeItemId(evidenceMatch[1]!);
      const body = (await readJson(req, GOVERNANCE_LIMITS.MAX_HTTP_BODY_BYTES)) ?? {};
      const kind = typeof body.kind === "string" ? (body.kind as LedgerEvidenceKind) : ("" as LedgerEvidenceKind);
      if (!VALID_EVIDENCE_KINDS.has(kind)) {
        sendError(res, 400, "bad_request", "invalid evidence kind");
        return true;
      }
      const entry = ledger.appendEvidence({
        itemId,
        sessionId: typeof body.sessionId === "string" ? body.sessionId.trim() : "",
        kind,
        ...(typeof body.command === "string" ? { command: body.command } : {}),
        ...(typeof body.exitCode === "number" ? { exitCode: body.exitCode } : {}),
        policyBlocked: Boolean(body.policyBlocked),
        ...(Array.isArray(body.touchedPaths) ? { touchedPaths: body.touchedPaths.filter((p): p is string => typeof p === "string") } : {}),
        ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
        ...(parseFingerprintFromBody(body.fingerprint) ? { fingerprint: parseFingerprintFromBody(body.fingerprint) } : {}),
        ...(Array.isArray(body.violations) ? { violations: body.violations as GovernanceAuditReport["violations"] } : {}),
      });
      sendJson(res, 200, { entry });
      return true;
    }

    const auditMatch = ITEM_AUDIT_RE.exec(path);
    if (auditMatch && req.method === "GET") {
      const itemId = decodeItemId(auditMatch[1]!);
      const liveFp = parseFingerprintFromQuery(url);
      const ledgerAudit = ledger.auditItemLedger(itemId);
      const summary = ledger.getItemSummary(itemId, liveFp);
      const reviewState = ledger.getLatestReviewState(itemId);
      sendJson(res, 200, { itemId, audit: ledgerAudit, summary, hasGovernance: summary !== null, ...(reviewState ? { reviewState } : {}) });
      return true;
    }

    const verdictsMatch = ITEM_VERDICTS_RE.exec(path);
    if (verdictsMatch && req.method === "POST") {
      const itemId = decodeItemId(verdictsMatch[1]!);
      const body = (await readJson(req, GOVERNANCE_LIMITS.MAX_HTTP_BODY_BYTES)) ?? {};
      const status = typeof body.status === "string" ? body.status.trim().toUpperCase() : "";
      if (!isVerdictStatus(status)) {
        sendError(res, 400, "bad_request", "status must be PASS, FAIL, or INCONCLUSIVE");
        return true;
      }
      const verdict = ledger.issueVerdict({
        itemId,
        issuerSessionId: typeof body.issuerSessionId === "string" ? body.issuerSessionId.trim() : "",
        status,
        evidenceRef: typeof body.evidenceRef === "string" ? body.evidenceRef.trim() : "",
        ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
        baseRef: typeof body.baseRef === "string" ? body.baseRef.trim() : "",
        headSha: typeof body.headSha === "string" ? body.headSha.trim() : "",
        committedPatchId: typeof body.committedPatchId === "string" ? body.committedPatchId.trim() : "",
        dirtyTreeHash: typeof body.dirtyTreeHash === "string" ? body.dirtyTreeHash.trim() : "",
        ...(Object.hasOwn(body, "role") ? { claimedRole: body.role } : {}),
      });
      sendJson(res, 200, { verdict });
      return true;
    }

    const verifyMatch = ITEM_VERDICTS_VERIFY_RE.exec(path);
    if (verifyMatch && req.method === "GET") {
      const itemId = decodeItemId(verifyMatch[1]!);
      const liveFp = parseFingerprintFromQuery(url);
      if (!liveFp) {
        sendError(res, 400, "bad_request", "committedPatchId and dirtyTreeHash query parameters are required");
        return true;
      }
      sendJson(res, 200, ledger.verifyMergeGate(itemId, liveFp));
      return true;
    }

    const roundsMatch = ITEM_ROUNDS_RE.exec(path);
    if (roundsMatch && req.method === "POST") {
      const itemId = decodeItemId(roundsMatch[1]!);
      const body = (await readJson(req, GOVERNANCE_LIMITS.MAX_HTTP_BODY_BYTES)) ?? {};
      const state = ledger.recordReviewRound({
        itemId,
        findingFingerprint: typeof body.findingFingerprint === "string" ? body.findingFingerprint : "",
        resolvedCount: typeof body.resolvedCount === "number" ? body.resolvedCount : 0,
        remainingCount: typeof body.remainingCount === "number" ? body.remainingCount : 0,
      });
      sendJson(res, 200, { reviewState: state });
      return true;
    }

    const mergeGateMatch = ITEM_MERGE_GATE_RE.exec(path);
    if (mergeGateMatch && req.method === "POST") {
      const itemId = decodeItemId(mergeGateMatch[1]!);
      const body = (await readJson(req, GOVERNANCE_LIMITS.MAX_HTTP_BODY_BYTES)) ?? {};
      const liveFp = parseFingerprintFromBody(body.liveFingerprint ?? body);
      if (!liveFp) {
        sendError(res, 400, "bad_request", "complete liveFingerprint is required");
        return true;
      }
      const gitAudit = parseValidatedGitAudit(body.gitAudit);
      sendJson(res, 200, ledger.verifyMergeGate(itemId, liveFp, gitAudit));
      return true;
    }

    const summaryMatch = ITEM_SUMMARY_RE.exec(path);
    if (summaryMatch && req.method === "GET") {
      const itemId = decodeItemId(summaryMatch[1]!);
      const liveFp = parseFingerprintFromQuery(url);
      const summary = ledger.getItemSummary(itemId, liveFp);
      sendJson(res, 200, { summary, hasGovernance: summary !== null });
      return true;
    }

    sendError(res, 404, "not_found", "unknown governance route");
    return true;
  } catch (err) {
    if (err instanceof GovernanceLedgerError) {
      sendError(res, err.status, mapErrorCode(err.code), err.message);
      return true;
    }
    throw err;
  }
}
