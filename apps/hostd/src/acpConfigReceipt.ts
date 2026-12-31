/**
 * Shift-Left Layer 1 protocol invariants for ACP configuration write receipts,
 * cooldown scoping, and sanitized prompt-failure observability.
 *
 * Eliminates the JSON-RPC async push race where a delayed `config_option_update`
 * notification from write #N (or initial session defaults) arrives while write #(N+1)
 * is in flight and previously discarded #(N+1)'s authoritative confirmation response.
 */
import type { AcpAttempt, AcpFailureReason, AcpPromptResult } from "./acpAssistantRunner.ts";

type Json = Record<string, unknown>;

export type AcpFailureStage =
  | "configure_model_mismatch"
  | "configure_effort_mismatch"
  | "configure_effort_unsupported"
  | "cooldown_skip"
  | "session_load"
  | "prompt_rpc"
  | "rpc_error";

export type AcpConfigWriteExpect =
  | { readonly kind: "model"; readonly value: string }
  | { readonly kind: "effort"; readonly value: string; readonly expectedModel?: string }
  | { readonly kind: "other" };

export interface AcpConfigWriteReceipt {
  readonly model?: string;
  readonly effort?: string;
  readonly ackOnly: boolean;
  readonly winningOptions?: Json[];
  readonly authoritativeConfirmed: boolean;
}

export interface ConfirmedAcpConfig {
  readonly model?: string;
  readonly effort?: string;
  readonly previousModel?: string;
  readonly previousEffort?: string;
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly confirmedAtMs: number;
}

/** Guard window (ms) after a confirmed `configure()` write during which delayed pre-write/default pushes are ignored. */
export const ACP_STALE_CONFIG_PUSH_GUARD_MS = 2_000;

const THOUGHT_OPTION_NAMES = ["thought_level", "reasoning_effort", "effort", "thinking"] as const;

function asObj(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

function asStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function findConfigOption(options: readonly Json[] | undefined, names: readonly string[]): Json | undefined {
  if (!options?.length) return undefined;
  return options.find((opt) => names.includes(String(opt.category)) || names.includes(String(opt.id)));
}

export function extractModelFromOptions(options: readonly Json[] | undefined): string | undefined {
  return asStr(findConfigOption(options, ["model"])?.currentValue);
}

export function extractEffortFromOptions(options: readonly Json[] | undefined): string | undefined {
  return asStr(findConfigOption(options, THOUGHT_OPTION_NAMES)?.currentValue);
}

function extractResultModelFallback(result: Json): string | undefined {
  return (
    asStr(asObj(result.models ?? asObj(result._meta).modelState).currentModelId) ??
    asStr(result.currentModelId)
  );
}

/**
 * Single-source-of-truth receipt resolver for `session/set_config_option` & `session/set_model`.
 *
 * Monotonic causal confirmation rule:
 * 1. If the RPC `result` explicitly confirms the exact target of this write (`model === target`
 *    or `effort.toLowerCase() === target.toLowerCase()` with consistent `model`), `result` is
 *    unconditionally authoritative — a delayed async `config_option_update` push from an earlier
 *    write (#3) or session initialization NEVER overrides a confirmed response (#4).
 * 2. Otherwise, if a `config_option_update` arrived during this call (e.g. adapter emitted a
 *    canonical resolved alias or returned `configOptions: []` while pushing the real config),
 *    adopt the pushed snapshot.
 * 3. Otherwise fall back to the response snapshot, or `ackOnly: true` for empty `{}` ACKs.
 */
export function resolveConfigWriteReceipt(input: {
  readonly result: Json;
  readonly pushedDuringCall?: readonly Json[];
  readonly expect: AcpConfigWriteExpect;
}): AcpConfigWriteReceipt {
  const { result, expect } = input;
  const respOptions = Array.isArray(result.configOptions) ? result.configOptions.map(asObj) : undefined;
  const pushedOptions = input.pushedDuringCall ? input.pushedDuringCall.map(asObj) : undefined;

  const respModel = extractModelFromOptions(respOptions) ?? extractResultModelFallback(result);
  const respEffort = extractEffortFromOptions(respOptions);
  const pushModel = extractModelFromOptions(pushedOptions);
  const pushEffort = extractEffortFromOptions(pushedOptions);

  let respConfirmsTarget = false;
  if (expect.kind === "model") {
    respConfirmsTarget = respModel !== undefined && respModel === expect.value;
  } else if (expect.kind === "effort") {
    const effortMatches =
      respEffort !== undefined && respEffort.toLowerCase() === expect.value.toLowerCase();
    const modelConsistent =
      !respModel || !expect.expectedModel || respModel === expect.expectedModel;
    respConfirmsTarget = effortMatches && modelConsistent;
  }

  if (respConfirmsTarget) {
    return {
      model: respModel,
      effort: respEffort,
      ackOnly: false,
      ...(respOptions !== undefined ? { winningOptions: respOptions } : {}),
      authoritativeConfirmed: true,
    };
  }

  if (pushedOptions !== undefined) {
    return {
      model: pushModel ?? respModel,
      effort: pushEffort ?? respEffort,
      ackOnly: false,
      winningOptions: pushedOptions,
      authoritativeConfirmed: false,
    };
  }

  if (respOptions !== undefined || respModel !== undefined || respEffort !== undefined) {
    return {
      model: respModel,
      effort: respEffort,
      ackOnly: false,
      ...(respOptions !== undefined ? { winningOptions: respOptions } : {}),
      authoritativeConfirmed: false,
    };
  }

  return {
    model: undefined,
    effort: undefined,
    ackOnly: Object.keys(result).length === 0,
    authoritativeConfirmed: false,
  };
}

/**
 * Guards post-`configure()` `event()` handling against stale delayed `config_option_update`
 * notifications from earlier writes or initial session defaults that arrive after the final
 * confirmed `session/set_config_option` RPC already returned.
 */
export function shouldIgnoreStaleConfigPush(
  incomingOptions: readonly Json[],
  confirmed: ConfirmedAcpConfig | undefined,
  nowMs: number,
): boolean {
  if (!confirmed) return false;
  if (nowMs - confirmed.confirmedAtMs > ACP_STALE_CONFIG_PUSH_GUARD_MS) return false;
  const inModel = extractModelFromOptions(incomingOptions);
  const inEffort = extractEffortFromOptions(incomingOptions);
  // Stale initial-default or previous-model snapshot arriving after a confirmed model switch.
  if (
    confirmed.model &&
    inModel &&
    inModel !== confirmed.model &&
    ((confirmed.defaultModel !== undefined && inModel === confirmed.defaultModel) ||
      (confirmed.previousModel !== undefined && inModel === confirmed.previousModel))
  ) {
    return true;
  }
  // Stale push from a previous model/effort write carrying pre-write effort on the same model.
  if (
    confirmed.effort &&
    (!inModel || !confirmed.model || inModel === confirmed.model) &&
    inEffort !== undefined &&
    inEffort.toLowerCase() !== confirmed.effort.toLowerCase() &&
    ((confirmed.previousEffort !== undefined && inEffort.toLowerCase() === confirmed.previousEffort.toLowerCase()) ||
      (confirmed.defaultEffort !== undefined && inEffort.toLowerCase() === confirmed.defaultEffort.toLowerCase()))
  ) {
    return true;
  }
  return false;
}

/** Scopes ACP cooldown entries so background wakes/schedules never lock out foreground interactive chats. */
export function scopedAcpCooldownKey(
  candidate: { readonly harness: string; readonly model?: string },
  isBackground: boolean,
): string {
  return JSON.stringify([isBackground ? "bg" : "fg", candidate.harness, candidate.model ?? ""]);
}

/** Clears both foreground and background cooldown entries matching the target harness (and optional model). */
export function clearAcpCooldownKeys(
  cooling: Map<string, unknown>,
  target?: { readonly harness?: string; readonly model?: string },
): void {
  if (!target?.harness?.trim()) {
    cooling.clear();
    return;
  }
  const harness = target.harness.trim();
  const model = target.model?.trim();
  for (const key of [...cooling.keys()]) {
    try {
      const parsed = JSON.parse(key);
      if (!Array.isArray(parsed)) continue;
      const isScoped = parsed.length === 3 && (parsed[0] === "fg" || parsed[0] === "bg");
      const kHarness = isScoped ? parsed[1] : parsed[0];
      const kModel = isScoped ? parsed[2] : parsed[1];
      if (kHarness !== harness) continue;
      if (model && kModel !== model && kModel !== "") continue;
      cooling.delete(key);
    } catch {
      // ignore non-JSON keys
    }
  }
}

/**
 * Explicit upstream rate limits still enter cooldown (bypassable via `clearCooldown: true`),
 * while single-candidate `model_unavailable` / probe failures with no fallback never self-DOS.
 */
export function shouldRecordAcpCooldown(
  candidateCount: number,
  reason: AcpFailureReason,
  noCooldownReasons: ReadonlySet<AcpFailureReason>,
): boolean {
  if (noCooldownReasons.has(reason)) return false;
  if (candidateCount <= 1 && reason !== "rate_limit") return false;
  return true;
}

/** Sanitized metadata-only failure payload for `host.ts` `acp.prompt.failed` observability (zero prompts or secrets). */
export function buildAcpPromptFailureEvent(input: {
  readonly harness: string;
  readonly model?: unknown;
  readonly effort?: unknown;
  readonly sessionKey: string;
  readonly res: AcpPromptResult;
  readonly ms: number;
}): Record<string, unknown> {
  const { harness, model, effort, sessionKey, res, ms } = input;
  const attemptedSummary = (res.attempted ?? []).slice(0, 6).map((a: AcpAttempt) => ({
    harness: a.harness,
    ...(a.model ? { model: a.model } : {}),
    status: a.status,
    ...(a.reason ? { reason: a.reason } : {}),
    ...(a.stage ? { stage: a.stage } : {}),
  }));
  return {
    harness,
    ...(typeof model === "string" && model.trim() ? { model: model.trim() } : {}),
    ...(typeof effort === "string" && effort.trim() ? { effort: effort.trim() } : {}),
    sessionKey,
    reason: res.ok ? undefined : res.reason,
    ...(res.ok ? {} : res.stage ? { stage: res.stage } : {}),
    ...(res.fallbackReason ? { fallbackReason: res.fallbackReason } : {}),
    attempted: attemptedSummary,
    ms: Math.max(0, Math.round(ms)),
  };
}
