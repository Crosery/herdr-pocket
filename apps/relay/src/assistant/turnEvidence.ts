import { usageLogSuffix, usageTelemetryData } from "./turnUsage.ts";
import type { LlmUsage } from "./llmTypes.ts";
import type { AssistantActionState, AssistantTraceStep } from "@herdr-pocket/protocol";
import type { EventInput } from "../eventlog.ts";
import { evaluateHumanLikeness } from "./humanLikeness.ts";
import {
  detectUnverifiedCompletionClaim,
  hasDomainMatchedToolReceipt,
} from "./proactivePromiseLedger.ts";

interface Evidence {
  traceSteps: readonly Pick<AssistantTraceStep, "status">[];
  actionStates: readonly AssistantActionState[];
  tools: readonly string[];
  guard: readonly string[];
  goalPhase?: string;
  handoffPending: boolean;
}

/** Style is not outcome. No assistant prose, stopped stream or tool invocation
 * can prove a goal completed; that requires an independent domain receipt. */
export function replyEvidence(request: string, trace: Evidence, replyText?: string) {
  if (/^(?:算了吧?|取消|先停(?:一下)?|停止|不用了|别做了|停下|cancel|stop|never mind)[。.!！]*$/iu.test(request.trim())) return "cancel_requested";
  if (trace.actionStates.includes("outcome_unknown")) return "outcome_unknown";
  if (trace.actionStates.some(s => s === "failed" || s === "expired") ||
      trace.traceSteps.some(s => s.status === "error")) return "failed_step";
  if (trace.actionStates.includes("cancelled")) return "cancelled";
  if (trace.goalPhase === "blocked") return "blocked";
  if (trace.actionStates.some(s => s === "pending" || s === "running") || trace.handoffPending) return "pending";
  if (trace.guard.length) return "unverified_claim";
  if (replyText && detectUnverifiedCompletionClaim(replyText)) {
    const receipts = trace.tools.map((toolName) => ({ toolName, ok: true }));
    if (!hasDomainMatchedToolReceipt(replyText, receipts).matched) {
      return "unverified_claim";
    }
  }
  return trace.tools.length || trace.actionStates.length || trace.goalPhase ? "requires_receipt" : "reply_only";
}

export function replyTelemetry(
  occasion: "text" | "external_im", request: string, reply: string, trace: Evidence,
): EventInput {
  const outcome = replyEvidence(request, trace, reply);
  const style = evaluateHumanLikeness(reply.trim());
  // Numeric style scores are comparable only for dialogue. Keep the anti-slop
  // diagnostics on task turns without grading an incomplete task as a success.
  const scored = outcome === "reply_only";
  const stats = scored ? { styleScore: style.score, stylePassed: style.passed } : {};
  return {
    kind: "assistant.turn", level: !style.passed || outcome === "failed_step" ? "warn" : "info",
    msg: "reply_style(" + occasion + ") outcome=" + outcome + " violations=" + style.violations.length,
    data: {
      occasion, metric: "reply_style", outcome, ...stats, charCount: style.charCount,
      sentenceCount: style.sentenceCount, violationCount: style.violations.length,
      violationKinds: style.violations.map(v => v.kind).join(",") || undefined,
    },
  };
}

export function scheduleReplyTelemetry(
  occasion: "text" | "external_im", request: string, reply: string, trace: Evidence,
  closed: () => boolean, publish: (e: EventInput) => void,
) {
  if (!reply.trim() || closed()) return;
  setImmediate(() => {
    if (closed()) return;
    try { publish(replyTelemetry(occasion, request, reply, trace)); }
    catch { /* Metrics never block a reply. */ }
  });
}

export function classifyTurnErrorCode(err: unknown): string {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && /^[a-z0-9_.-]{1,48}$/i.test(code.trim())) {
      return code.trim().toLowerCase();
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const lower = msg.toLowerCase();
  if (lower.includes("first_token_timeout")) return "first_token_timeout";
  if (lower.includes("empty_reply")) return "empty_reply";
  if (lower.includes("cancelled") || lower.includes("abort")) return "cancelled";
  if (/timeout|timed out|超时/.test(lower)) return "timeout";
  if (/\b429\b|rate[ _-]?limit|quota/.test(lower)) return "rate_limit";
  if (/\b401\b|\b403\b|auth_required|unauthorized/.test(lower)) return "auth_error";
  if (lower.includes("model_unavailable")) return "model_unavailable";
  if (/\b5\d\d\b|bad gateway|unavailable/.test(lower)) return "upstream_5xx";
  if (/no displayable answer/.test(lower)) return "empty_reply";
  return "turn_error";
}

function charLen(text?: string): number | undefined {
  return typeof text === "string" ? Array.from(text).length : undefined;
}

/**
 * Structured metadata-only `assistant.turn` event (M-01).
 * Never writes raw user prompts or assistant prose into the global `events` table.
 */
export function textTurnEvent(
  who: string,
  totalMs: number,
  run: Pick<Evidence, "tools" | "guard"> & {
    ttftMs: number | null;
    usage?: LlmUsage;
    effectiveEffort?: string;
    configuredEffort?: string;
  },
  sample?: { asked: string; said: string },
  opts?: { label?: string; occasion?: "text" | "call" | "external_im"; extraCounts?: { sayChars?: number; keepChars?: number } },
): EventInput {
  const ttftMs = run.ttftMs;
  const effortSuffix = run.effectiveEffort ? ` effort=${run.effectiveEffort}` : "";
  const askedChars = charLen(sample?.asked);
  const saidChars = opts?.extraCounts?.sayChars ?? charLen(sample?.said);
  const keepChars = opts?.extraCounts?.keepChars;
  const label = opts?.label ?? `text from ${who}`;
  const lenSuffix = [
    askedChars !== undefined ? `in=${askedChars}` : "",
    saidChars !== undefined ? `out=${saidChars}` : "",
    keepChars !== undefined ? `keep=${keepChars}` : "",
    `tools=${run.tools.length}`,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    kind: "assistant.turn",
    msg: `${label} ${totalMs}ms ttft=${ttftMs ?? "null"}ms${effortSuffix} ${lenSuffix}${usageLogSuffix(run.usage)}`,
    data: {
      occasion: opts?.occasion ?? "text",
      from: who,
      ms: totalMs,
      totalMs,
      ttftMs,
      toolCount: run.tools.length,
      guardCount: run.guard.length,
      ...(askedChars !== undefined ? { askedChars } : {}),
      ...(saidChars !== undefined ? { saidChars } : {}),
      ...(keepChars !== undefined ? { keepChars } : {}),
      ...(run.configuredEffort ? { configuredEffort: run.configuredEffort } : {}),
      ...(run.effectiveEffort ? { effectiveEffort: run.effectiveEffort } : {}),
      ...usageTelemetryData(run.usage),
      tools: run.tools.join(",") || undefined,
      guard: run.guard.join(",") || undefined,
    },
  };
}

/** Structured metadata-only failed/timed-out `assistant.turn` event (M-01). */
export function failedTurnEvent(input: {
  label: string;
  level: "warn" | "error";
  occasion: "text" | "call" | "external_im";
  totalMs: number;
  ttftMs: number | null;
  errorCode: string;
  askedChars?: number;
  configuredEffort?: string;
  effectiveEffort?: string;
}): EventInput {
  return {
    kind: "assistant.turn",
    level: input.level,
    msg: `${input.label} (${input.errorCode}) after ${input.totalMs}ms`,
    data: {
      occasion: input.occasion,
      errorCode: input.errorCode,
      ms: input.totalMs,
      totalMs: input.totalMs,
      ttftMs: input.ttftMs,
      ...(input.askedChars !== undefined ? { askedChars: input.askedChars } : {}),
      ...(input.configuredEffort ? { configuredEffort: input.configuredEffort } : {}),
      ...(input.effectiveEffort ? { effectiveEffort: input.effectiveEffort } : {}),
    },
  };
}
