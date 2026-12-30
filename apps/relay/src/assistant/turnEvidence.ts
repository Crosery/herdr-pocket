import { usageLogSuffix, usageTelemetryData } from "./turnUsage.ts";
import type { LlmUsage } from "./llm.ts";
import { clip, oneLine } from "./speech.ts";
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

export function textTurnEvent(
  who: string, totalMs: number,
  run: Pick<Evidence, "tools" | "guard"> & {
    ttftMs: number | null; usage?: LlmUsage; effectiveEffort?: string; configuredEffort?: string;
  },
  sample?: { asked: string; said: string },
): EventInput {
  const excerpt = sample ? ': "' + clip(oneLine(sample.asked), 120) + '" -> "' + clip(oneLine(sample.said), 120) + '"' : "";
  const ttftMs = run.ttftMs;
  const effortSuffix = run.effectiveEffort ? ` effort=${run.effectiveEffort}` : "";
  return {
    kind: "assistant.turn",
    msg: `text from ${who} ${totalMs}ms ttft=${ttftMs ?? "null"}ms${effortSuffix}${usageLogSuffix(run.usage)}${excerpt}`,
    data: {
      occasion: "text",
      from: who,
      ms: totalMs,
      totalMs,
      ttftMs,
      ...(run.configuredEffort ? { configuredEffort: run.configuredEffort } : {}),
      ...(run.effectiveEffort ? { effectiveEffort: run.effectiveEffort } : {}),
      ...usageTelemetryData(run.usage),
      tools: run.tools.join(",") || undefined,
      guard: run.guard.join(",") || undefined,
    },
  };
}
