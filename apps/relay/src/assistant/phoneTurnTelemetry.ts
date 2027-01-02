/**
 * Phone / Feishu ACP effort bounding, safe cloud-LLM failover policy, and unified
 * `AssistantTelemetryTree` + `EventLog` tracing wrapper for `draftPhoneReply`.
 *
 * Extracted from `assistant.ts` to keep `assistant.ts` strictly at/below its ratchet cap.
 */
import type { AssistantAcpConfig, AssistantOrigin } from "@herdr-pocket/protocol";
import type { ChannelPartitionThreadScope } from "./channelContextBoundary.ts";
import type { Llm } from "./llmTypes.ts";
import { draftPhoneReply, type PhoneCapabilityTools, type PhoneReplyTelemetry, type PhoneTeamTools } from "./phoneReply.ts";
import type { AssistantTelemetryTree } from "./telemetryTree.ts";

/** Short phone IM messages (<= 80 chars, no complex multi-step query) use `"low"` ACP effort. */
export const PHONE_SHORT_QUERY_MAX_CHARS = 80;

const HIGH_EFFORT_VALUES = new Set(["high", "xhigh", "max", "very_high"]);

/**
 * Computes a bounded, partition-safe `AssistantAcpConfig` for `assistant:phone:*` turns:
 * - Always keeps `permissionMode: "ask"` and `fallbacks: []` (no local harness switching).
 * - Caps `effort` (`"low"` for short/simple turns, `"medium"` for complex turns — never `"high"`/`"xhigh"`).
 * - Enables safe failover to `fallbackLlm` (`fallbackToModel: true`) when a cloud fallback LLM is available.
 */
export function resolvePhoneAcpConfig(
  base: AssistantAcpConfig,
  opts?: { hasFallbackLlm?: boolean; queryText?: string },
): AssistantAcpConfig {
  const rawEffort = (base.effort ?? "").trim().toLowerCase();
  const queryLen = (opts?.queryText ?? "").trim().length;
  const targetDefault = queryLen > PHONE_SHORT_QUERY_MAX_CHARS ? "medium" : "low";
  let boundedEffort = rawEffort;
  if (!boundedEffort || boundedEffort === "auto" || HIGH_EFFORT_VALUES.has(boundedEffort)) {
    boundedEffort = targetDefault;
  } else if (boundedEffort === "medium" && queryLen > 0 && queryLen <= PHONE_SHORT_QUERY_MAX_CHARS) {
    boundedEffort = "low";
  }
  return {
    ...base,
    permissionMode: "ask",
    fallbacks: [],
    fallbackToModel: Boolean(opts?.hasFallbackLlm),
    effort: boundedEffort,
  };
}

export interface TracedPhoneReplyOptions {
  readonly telemetryTree: AssistantTelemetryTree;
  readonly recordEvent: (ev: {
    kind: string;
    level?: "debug" | "info" | "warn" | "error";
    msg: string;
    data?: Record<string, unknown>;
  }) => void;
  readonly assistantName: string;
  readonly llm: Llm;
  readonly origin: AssistantOrigin;
  readonly boundary: ChannelPartitionThreadScope;
  readonly partitionId: string;
  readonly signal: AbortSignal;
  readonly team?: PhoneTeamTools;
  readonly createCapabilities?: () => PhoneCapabilityTools;
  readonly inboundImages?: ReadonlyArray<{ mimeType: string; data: string }>;
  readonly maxTokens: number;
  readonly explicitTraceId?: string;
}

/**
 * Executes `draftPhoneReply` inside a real `AssistantTelemetryTree` trace (`connector` /
 * `<channel>.turn`) and emits a structured `social.turn` event on every outcome (ok, silent,
 * nudged, fallback, or error) so zero Feishu/IM turns go dark in traces or privacy telemetry.
 */
export async function runTracedPhoneReply(opts: TracedPhoneReplyOptions): Promise<string> {
  const channel = opts.origin.channel;
  const opName = `${channel}.turn`;
  const startedAt = Date.now();
  const owner = opts.boundary.partitionKey.contactScope === "owner_dm" && opts.origin.chatType === "dm";
  const rootSpan = opts.telemetryTree.startTrace(
    "connector",
    opName,
    {
      channel,
      chatType: opts.origin.chatType,
      owner,
      inboundImages: opts.inboundImages?.length ?? 0,
      ...(opts.origin.connectorId ? { connectorId: opts.origin.connectorId } : {}),
    },
    opts.explicitTraceId,
  );
  let tel: PhoneReplyTelemetry | undefined;
  let completed = false;
  let caughtErr: unknown;
  try {
    const reply = await draftPhoneReply({
      assistantName: opts.assistantName,
      llm: opts.llm,
      origin: opts.origin,
      boundary: opts.boundary,
      partitionId: opts.partitionId,
      signal: opts.signal,
      team: opts.team,
      createCapabilities: opts.createCapabilities,
      inboundImages: opts.inboundImages,
      maxTokens: opts.maxTokens,
      onTelemetry: (t) => {
        tel = t;
      },
    });
    completed = true;
    const durationMs = Math.max(0, Date.now() - startedAt);
    const dropReason = tel?.dropReason;
    const hasReply = reply.trim().length > 0;
    const status = opts.signal.aborted ? "aborted" : "ok";
    rootSpan.end(status, undefined, {
      durationMs,
      hasReply,
      roundsUsed: tel?.roundsUsed ?? 1,
      nudged: Boolean(tel?.nudged),
      fallbackUsed: Boolean(tel?.fallbackUsed),
      ...(dropReason ? { dropReason } : {}),
    });
    const isDropWarn = !hasReply && Boolean(dropReason && dropReason !== "no_reply" && dropReason !== "aborted");
    opts.recordEvent({
      kind: "social.turn",
      level: isDropWarn ? "warn" : "info",
      msg: `${opName} ${hasReply ? "ok" : dropReason ?? "empty"} ${durationMs}ms`,
      data: {
        traceId: rootSpan.traceId,
        channel,
        chatType: opts.origin.chatType,
        owner,
        ms: durationMs,
        roundsUsed: tel?.roundsUsed ?? 1,
        hasReply,
        ...(tel?.nudged ? { nudged: true } : {}),
        ...(tel?.fallbackUsed ? { fallbackUsed: true } : {}),
        ...(dropReason ? { dropReason, ...(isDropWarn ? { errorCode: dropReason } : {}) } : {}),
      },
    });
    return reply;
  } catch (err) {
    caughtErr = err;
    throw err;
  } finally {
    if (!completed) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const aborted = opts.signal.aborted;
      const errMsg = caughtErr instanceof Error ? caughtErr.message : String(caughtErr ?? "unknown_error");
      rootSpan.end(aborted ? "aborted" : "error", caughtErr, { durationMs });
      opts.recordEvent({
        kind: "social.turn",
        level: aborted ? "info" : "error",
        msg: `${opName} ${aborted ? "aborted" : "failed"} ${durationMs}ms: ${errMsg.slice(0, 160)}`,
        data: {
          traceId: rootSpan.traceId,
          channel,
          chatType: opts.origin.chatType,
          owner,
          ms: durationMs,
          errorCode: aborted ? "aborted" : /timeout|timed?\s*out|超时/i.test(errMsg) ? "timeout" : "turn_failed",
        },
      });
    }
  }
}
