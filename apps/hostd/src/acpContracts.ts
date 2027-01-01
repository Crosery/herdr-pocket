import type { AcpHarnessHealth, AcpPermissionMode, AcpProbeStatus, AcpPromptImageBlock } from "@herdr-pocket/protocol";
import type { BuiltinAcpBridgeKind } from "./acpBuiltinBridges.ts";

export type AcpFailureStage =
  | "configure_model_mismatch"
  | "configure_effort_mismatch"
  | "configure_effort_unsupported"
  | "cooldown_skip"
  | "session_load"
  | "prompt_rpc"
  | "rpc_error";

export type AcpHarnessId =
  | "omp"
  | "claude"
  | "codex"
  | "opencode"
  | "gemini"
  | "cursor"
  | "prime"
  | "kimi"
  | "mimocode"
  | "pi"
  | "dsh"
  | "codebuddy"
  | "workbuddy"
  | "droid"
  | "amp"
  | "kiro"
  | "cline"
  | "auggie"
  | "copilot"
  | "iflow"
  | "qwen"
  | "goose"
  | "antigravity"
  | (string & {});
export interface AcpCommandSpec {
  command: string;
  args?: readonly string[];
}
export interface AcpHarnessConfig {
  id: AcpHarnessId;
  label?: string;
  command: string;
  args?: readonly string[];
  alternates?: readonly AcpCommandSpec[];
  /** Optional home subdirectory (e.g. `.workbuddy`) required to consider this harness installed. */
  requiresHomeSubdir?: string;
  builtinBridge?: {
    kind: BuiltinAcpBridgeKind;
    cliCandidates: readonly string[];
  };
}
export interface AcpModelOption {
  id: string;
  label?: string;
  description?: string;
  isDefault?: boolean;
  thinkingLevels?: string[];
  reasoning?: boolean;
}
export interface AcpHarnessInfo {
  health?: AcpHarnessHealth;
  id: AcpHarnessId;
  label: string;
  available: boolean;
  command: string;
  args: string[];
  supportsModelSelect: boolean;
  supportsSessionResume: boolean;
  supportsEffort?: boolean;
  version?: string;
  models?: AcpModelOption[];
  authRequired?: boolean;
  probeStatus?: AcpProbeStatus;
  probeError?: AcpFailureReason;
  recommended?: boolean;
}

export interface AcpPermissionOption {
  optionId: string;
  kind?: string;
  name?: string;
}
export type AcpPermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };
export interface AcpPermissionRequestEvent {
  tool: AcpToolStep;
  options: readonly AcpPermissionOption[];
  sessionId: string;
  signal: AbortSignal;
  /** Working directory of the active ACP session for symlink and path-boundary policy checks. */
  cwd: string;
  /** Raw tool call arguments provided by the ACP harness (for permission policy checks). */
  rawInput?: unknown;
  /** File paths referenced in the ACP toolCall `locations` array. */
  locations?: readonly string[];
}

export interface AcpFallbackCandidate { harness?: AcpHarnessId; model?: string; effort?: string }
export interface AcpSavedSession {
  sessionKey: string;
  cwd: string;
  harness: AcpHarnessId;
  sessionId: string;
  /** Accumulated approximate UTF-8 payload bytes observed across turns on this session. */
  approxBytes?: number;
  /** Accumulated inline screenshot count observed across turns on this session. */
  imageCount?: number;
  /** Accumulated completed turn count on this session. */
  turnCount?: number;
  /** Last activity epoch timestamp (ms). */
  updatedAt?: number;
}

export interface AcpToolStep {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
  detail?: string;
  toolName?: string;
}
export interface AcpStatus {
  type: "attempt" | "cooldown" | "fallback" | "ready" | "update" | "permission_required" | "done";
  harness: AcpHarnessId;
  model?: string;
  update?: string;
  reason?: AcpFailureReason;
  tool?: AcpToolStep;
}
export interface AcpSessionRequest {
  sessionKey: string;
  sessionId?: string;
  harness: AcpHarnessId;
  cwd?: string;
  system?: string;
  model?: string;
  effort?: string;
  mode?: string;
  /** When true, Relay owns tool execution; disable native harness CLI tools and deny stray native permission prompts. */
  disableNativeTools?: boolean;
  /** When true, evict any persisted session for `(cwd, sessionKey, harness)` and open a clean `session/new`. */
  forceNewSession?: boolean;
  configOptions?: Readonly<Record<string, string | boolean>>;
  signal?: AbortSignal;
}
export interface AcpPromptRequest extends AcpSessionRequest {
  recoveryContext?: string;
  prompt: string;
  images?: readonly AcpPromptImageBlock[];
  fallbacks?: readonly AcpFallbackCandidate[];
  fallbackToRelayModel?: boolean;
  permissionMode?: AcpPermissionMode;
  onPermissionRequest?: (
    req: AcpPermissionRequestEvent,
  ) => AcpPermissionDecision | Promise<AcpPermissionDecision>;
  timeoutMs?: number;
  firstTokenTimeoutMs?: number;
  /** Clear stale cooldown for the requested primary harness/model before running (e.g. after explicit user switch). */
  clearCooldown?: boolean;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onToolStep?: (step: AcpToolStep) => void;
  onStatus?: (event: AcpStatus) => void;
}
export type AcpFailureReason =
  | "rate_limit" | "quota" | "timeout" | "first_token_timeout" | "model_unavailable" | "harness_unavailable"
  | "process_exit" | "auth_required" | "upstream_unavailable" | "protocol_error" | "permission_required"
  | "tool_loop" | "cancelled" | "closed" | "queue_full" | "invalid_request" | "resume_failed" | "output_limit" | "rpc_error";
export interface AcpAttempt extends AcpFallbackCandidate {
  harness: AcpHarnessId;
  status: "ok" | "failed" | "skipped";
  reason?: AcpFailureReason;
  stage?: AcpFailureStage;
  cooldownUntil?: number;
}
export type AcpPromptResult = {
  text: string;
  steps: string[];
  attempted: AcpAttempt[];
  fellBack: boolean;
  fallbackReason?: AcpFailureReason;
  sessionId?: string;
  usedHarness?: AcpHarnessId;
  usedModel?: string;
  usedEffort?: string;
  selectionWarning?: string;
  /** True when the host rotated or recovered a saved session before prompting. */
  sessionRotated?: boolean;
  /** Machine-readable reason for session rotation. */
  sessionRotationReason?: string;
} & (
  | { ok: true; sessionId: string; usedHarness: AcpHarnessId; stopReason: string }
  | { ok: false; reason: AcpFailureReason; stage?: AcpFailureStage; error: string; fallbackToModelMode: boolean; permission?: AcpToolStep }
);
