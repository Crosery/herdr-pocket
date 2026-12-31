import {
  ACP_MAX_IMAGE_BASE64_CHARS, ACP_MAX_PROMPT_IMAGES, ACP_RECOVERY_CONTEXT_MAX_CHARS,
  type AcpPromptImageBlock, type AcpPromptParams,
} from "@herdr-pocket/protocol";
import type { AcpFailureReason, AcpPromptRequest, AcpSavedSession } from "./acpAssistantRunner.ts";
import type { AcpFailureStage } from "./acpConfigReceipt.ts";

type Json = Record<string, unknown>;
type ResumeMethod = "session/load" | "session/resume";
type ResumeIssue = "missing" | "unsupported" | "invalid_reply" | "different_session" | "rejected";
export type ResumeDiagnostic = {
  stage: ResumeMethod | "capabilities";
  issue: ResumeIssue;
  code?: number;
};

// Never persist or surface the upstream message, session id, request arguments, or stderr.
export class Failure extends Error {
  readonly reason: AcpFailureReason;
  readonly code?: number;
  readonly resume?: ResumeDiagnostic;
  readonly exhausted?: true;
  readonly stage?: AcpFailureStage;
  constructor(
    reason: AcpFailureReason,
    code?: number,
    resume?: ResumeDiagnostic,
    exhausted?: true,
    stage?: AcpFailureStage,
  ) {
    super(reason);
    this.reason = reason;
    this.code = code;
    this.resume = resume;
    if (exhausted) this.exhausted = true;
    if (stage) this.stage = stage;
  }
}

export function reasonOf(error: unknown): AcpFailureReason {
  return error instanceof Failure ? error.reason : "rpc_error";
}

export function stageOf(error: unknown): AcpFailureStage | undefined {
  return error instanceof Failure ? error.stage : "rpc_error";
}

/**
 * Once the primary candidate already failed with a retryable reason and entered fallback,
 * a broken secondary candidate's opaque rpc_error/protocol_error must not abort remaining
 * backups or suppress relay-model fallback.
 */
export function canSkipBrokenFallbackFailure(
  attemptedCount: number,
  fallbackReason: AcpFailureReason | undefined,
  reason: AcpFailureReason,
): boolean {
  return (
    attemptedCount > 1 &&
    fallbackReason !== undefined &&
    (reason === "rpc_error" || reason === "protocol_error")
  );
}

/** Preserves the primary retryable failure reason when the final backup failed with an opaque adapter error. */
export function resolveExhaustedFallbackReason(
  lastReason: AcpFailureReason | undefined,
  fallbackReason: AcpFailureReason | undefined,
): AcpFailureReason {
  const effectiveLast = lastReason ?? "harness_unavailable";
  return (effectiveLast === "rpc_error" || effectiveLast === "protocol_error") && fallbackReason
    ? fallbackReason
    : effectiveLast;
}

export function resumeFailure(stage: ResumeDiagnostic["stage"], issue: ResumeIssue, code?: number): Failure {
  return new Failure("resume_failed", code, { stage, issue, ...(code !== undefined ? { code } : {}) }, undefined, "session_load");
}

function missingSignal(value: unknown, expectedId: string | undefined): "missing" | "conflict" | undefined {
  if (typeof value !== "string" || !expectedId) return;
  // An adapter may report an internal error with the actual cause in data.details.
  // Require a dedicated session error, and an exact match if the adapter named the missing id.
  const match = /^(?:acp[ _-])?(?:session[ _-](?:not[ _-]found|expired|does not exist)|unknown[ _-]session)(?:\s*:\s*(.+))?$/i.exec(value.trim());
  if (match) return !match[1] || match[1] === expectedId ? "missing" : "conflict";
}

// Only diagnostic fields understood by this bridge can certify record absence.
// An unclassified nested cause may instead be a transient outage or denial.
const RESUME_DATA_FIELDS = new Set(["code", "status", "type", "message", "details", "sessionId", "session_id"]);

export function rpcFailure(error: Json, method: string, expectedId?: string): Failure {
  const code = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
  const data = error.data && typeof error.data === "object" && !Array.isArray(error.data) ? error.data as Json : {};
  const restoring = method === "session/load" || method === "session/resume";
  const fields = [error.message, data.code, data.status, data.message, data.type, data.details, typeof error.data === "string" ? error.data : undefined];
  // A saved id is opaque. Strip only an exact, positively identified missing-session
  // field, not any separate service/permission diagnostic in the same response.
  const signals = restoring ? fields.map(value => missingSignal(value, expectedId)) : [];
  const details = [code, ...fields.filter((_, i) => signals[i] !== "missing")]
    .filter(v => typeof v === "string" || typeof v === "number").join(" ");
  const quota = /quota|resource.exhausted|weekly limit|credit balance|配额|额度/i.test(details);
  // Keep the 429 retry policy. A simple rate limit is not proof of an empty account.
  if (/\b429\b|rate[ _-]?limit|too many requests/i.test(details)) {
    const exhausted = /insufficient.quota|quota(?:\s+(?:has been|is))?[ _-]+(?:exhausted|exceeded|depleted)|(?:配额|额度)已?用尽/i.test(details);
    return new Failure("rate_limit", code, undefined, exhausted || undefined);
  }
  if (quota) return new Failure("quota", code);
  if (/timed?[-_ ]?out|deadline.exceeded|超时/i.test(details)) return new Failure("timeout", code);
  if (/\b401\b|auth(?:entication)?[ _-]required|not authenticated|log[ -]?in required|use\s+\/login|no\s+api\s+key\s+found|token\s+has\s+been\s+expired|oauth\s+refresh\s+failed/i.test(details)) return new Failure("auth_required", code);
  if (/model.*(?:unavailable|not.found|not.available|unsupported|does not exist)|(?:unknown|invalid|unsupported)(?:\s+acp)?\s+model|no\s+model\s+selected/i.test(details)) return new Failure("model_unavailable", code, undefined, undefined, "rpc_error");
  if (/\b50[0234]\b|overloaded|service unavailable/i.test(details)) return new Failure("upstream_unavailable", code);
  if (restoring) {
    if (code === undefined || !expectedId || typeof error.message !== "string" ||
        (error.data != null && typeof error.data !== "string" && error.data !== data) ||
        Object.keys(data).some(k => !RESUME_DATA_FIELDS.has(k)) || signals.includes("conflict")
        || [data.sessionId, data.session_id].some(id => id !== undefined && id !== expectedId)) {
      return resumeFailure(method, "rejected", code);
    }
    const neutral = (v: unknown) => v == null ||
      (typeof v === "string" && /^internal[ _-]error[.]?$/i.test(v.trim()));
    // A method error may negotiate the *other* advertised method, never retry itself.
    if (code === -32601 && fields.every(v => neutral(v) ||
        (typeof v === "string" && /^(?:method[ _-]not[ _-]found|unsupported(?:[ _-]method)?)[.]?$/i.test(v.trim())))) {
      return resumeFailure(method, "unsupported", code);
    }
    const missing = signals.includes("missing") && (code === -32603 || code === -32002 || code === 404) &&
      fields.every((v, i) => neutral(v) || signals[i] === "missing" || v === 404 || v === "404");
    return resumeFailure(method, missing ? "missing" : "rejected", code);
  }
  return new Failure("rpc_error", code);
}

/** Only a pre-prompt failure on the exact auto-saved session may replace it. Not a retry policy. */
export function recoveryReason(error: unknown) {
  if (!(error instanceof Failure)) return;
  if (error.resume?.issue === "missing") return "saved_session_missing";
  if (error.resume?.issue === "unsupported") return "resume_unsupported";
}

/** Only a fresh peer sees the minimal text replay. Never promote prior material to the system role. */
export function withRecoveryContext(request: AcpPromptRequest): AcpPromptRequest {
  const history = request.recoveryContext;
  if (typeof history !== "string" || !history.trim() || history.length > ACP_RECOVERY_CONTEXT_MAX_CHARS) return request;
  return { ...request, prompt: history + "\n\n[本次输入]\n" + request.prompt };
}

/** Keep image and recovery input limits at the host boundary, including callers other than the relay. */
export function acpPromptExtras(p: Pick<AcpPromptParams, "images" | "recoveryContext">) {
  const images: AcpPromptImageBlock[] = [];
  if (Array.isArray(p.images)) {
    for (const raw of p.images) {
      if (images.length >= ACP_MAX_PROMPT_IMAGES) break;
      if (!raw || typeof raw !== "object") continue;
      const mimeType = typeof raw.mimeType === "string" ? raw.mimeType.trim().toLowerCase() : "";
      const data = typeof raw.data === "string" ? raw.data.trim() : "";
      if (!/^image\/[a-z0-9.+-]+$/.test(mimeType) || !data || data.length > ACP_MAX_IMAGE_BASE64_CHARS) continue;
      images.push({ mimeType, data });
    }
  }
  const { recoveryContext } = p;
  return {
    ...(images.length ? { images } : {}),
    ...(typeof recoveryContext === "string" && recoveryContext.length <= ACP_RECOVERY_CONTEXT_MAX_CHARS ? { recoveryContext } : {}),
  };
}

/** Include the actual prompt sent (including a recovery prefix), not just the new text. */
export function completedSessionRecord(
  identity: Pick<AcpSavedSession, "cwd" | "sessionKey" | "harness" | "sessionId">,
  saved: AcpSavedSession | undefined,
  request: AcpPromptRequest,
  answer: string,
  now: number,
): AcpSavedSession {
  const previous = saved?.sessionId === identity.sessionId ? saved : undefined;
  const imageBytes = request.images?.reduce((n, img) => n + Buffer.byteLength(img.data ?? ""), 0) ?? 0;
  return {
    ...identity,
    approxBytes: (previous?.approxBytes ?? 0) + Buffer.byteLength(request.prompt) + Buffer.byteLength(answer) + imageBytes,
    imageCount: (previous?.imageCount ?? 0) + (request.images?.length ?? 0),
    turnCount: (previous?.turnCount ?? 0) + 1,
    updatedAt: now,
  };
}

/**
 * Queueing serializes calls, not restoreSessions or observer callbacks. A successful prompt
 * may return its answer after a newer restore; it must never overwrite that restore's record.
 * Track the actual object rather than the id, which can be reused across generations.
 */
export function savedSessionLease(
  records: Map<string, AcpSavedSession>, key: string,
  write: (entry: AcpSavedSession) => void, publish: () => void,
) {
  let owned = records.get(key);
  const current = () => records.get(key) === owned;
  function check() {
    if (!current()) throw new Failure("resume_failed");
    return owned;
  }
  function replace(entry?: AcpSavedSession) {
    check();
    if (entry) write(entry);
    else if (!records.delete(key)) return;
    owned = entry;
    publish();
  }
  return { current, check, replace };
}

export type SavedSessionLease = ReturnType<typeof savedSessionLease>;

export const ACP_MISSING_SESSION_TTL_MS = 30 * 60_000;
export const ACP_EPHEMERAL_HARNESS_MISS_THRESHOLD = 2;
const ACP_MISSING_SESSION_MAX_ENTRIES = 256;

/**
 * Bounded short-term negative cache for ACP `session/load` / `session/resume` `missing` (-32603/-32002)
 * receipts. Prevents repeated doomed `session/load` probes against:
 *  1) an exact `(harness, cwd, sessionId)` already proven missing, and
 *  2) a `(harness, cwd)` pair whose saved sessions repeatedly vanish across cold subprocess restarts
 *     (ephemeral in-memory ACP backends), while never affecting warm in-memory slot reuse or explicit `sessionId` calls.
 */
export class AcpMissingSessionTracker {
  private readonly missingIds = new Map<string, number>();
  private readonly harnessMisses = new Map<string, { count: number; lastAt: number; cooldownUntil: number }>();

  private idKey(harness: string, cwd: string, sessionId: string): string {
    return `${harness}\0${cwd}\0${sessionId}`;
  }

  private scopeKey(harness: string, cwd: string): string {
    return `${harness}\0${cwd}`;
  }

  shouldSkipAutoRestore(harness: string, cwd: string, sessionId: string, now: number): boolean {
    const idExp = this.missingIds.get(this.idKey(harness, cwd, sessionId));
    if (idExp !== undefined) {
      if (idExp > now) return true;
      this.missingIds.delete(this.idKey(harness, cwd, sessionId));
    }
    const scope = this.harnessMisses.get(this.scopeKey(harness, cwd));
    if (scope) {
      if (scope.cooldownUntil > now) return true;
      if (now - scope.lastAt > ACP_MISSING_SESSION_TTL_MS) this.harnessMisses.delete(this.scopeKey(harness, cwd));
    }
    return false;
  }

  recordMissing(harness: string, cwd: string, sessionId: string | undefined, now: number, autoRestore: boolean): void {
    if (sessionId) {
      const k = this.idKey(harness, cwd, sessionId);
      this.missingIds.delete(k);
      this.missingIds.set(k, now + ACP_MISSING_SESSION_TTL_MS);
      while (this.missingIds.size > ACP_MISSING_SESSION_MAX_ENTRIES) {
        const oldest = this.missingIds.keys().next().value;
        if (oldest === undefined) break;
        this.missingIds.delete(oldest);
      }
    }
    if (!autoRestore) return;
    const sk = this.scopeKey(harness, cwd);
    const prev = this.harnessMisses.get(sk);
    const freshCount = prev && now - prev.lastAt <= ACP_MISSING_SESSION_TTL_MS ? prev.count + 1 : 1;
    const cooldownUntil = freshCount >= ACP_EPHEMERAL_HARNESS_MISS_THRESHOLD ? now + ACP_MISSING_SESSION_TTL_MS : 0;
    this.harnessMisses.delete(sk);
    this.harnessMisses.set(sk, { count: freshCount, lastAt: now, cooldownUntil });
    while (this.harnessMisses.size > ACP_MISSING_SESSION_MAX_ENTRIES) {
      const oldest = this.harnessMisses.keys().next().value;
      if (oldest === undefined) break;
      this.harnessMisses.delete(oldest);
    }
  }

  recordRestoreSuccess(harness: string, cwd: string, sessionId: string): void {
    this.missingIds.delete(this.idKey(harness, cwd, sessionId));
    this.harnessMisses.delete(this.scopeKey(harness, cwd));
  }

  clear(): void {
    this.missingIds.clear();
    this.harnessMisses.clear();
  }
}
