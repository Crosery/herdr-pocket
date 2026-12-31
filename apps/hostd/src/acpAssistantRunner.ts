import { AcpMissingSessionTracker, canSkipBrokenFallbackFailure, completedSessionRecord, Failure, reasonOf, recoveryReason, resolveExhaustedFallbackReason, resumeFailure, rpcFailure, savedSessionLease, stageOf, withRecoveryContext, type ResumeDiagnostic, type SavedSessionLease } from "./acpRecovery.ts";
import { clearAcpCooldownKeys, resolveConfigWriteReceipt, scopedAcpCooldownKey, shouldIgnoreStaleConfigPush, shouldRecordAcpCooldown, type AcpConfigWriteExpect, type AcpFailureStage, type ConfirmedAcpConfig } from "./acpConfigReceipt.ts";
import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AcpCatalogAuthority, catalogFailure, emptyHarness } from "./acpCatalogAuthority.ts";
import { brandEnv, invalidateAcpHarness, type AcpHarnessHealth, snapReasoningLevel, ACP_PROBE_TIMEOUT_MS, type AcpPermissionMode, type AcpProbeStatus, type AcpPromptImageBlock } from "@herdr-pocket/protocol";
import { stateDir } from "@herdr-pocket/update";
import { BUILTIN_CLI_ACP_BRIDGE_JS, type BuiltinAcpBridgeKind } from "./acpBuiltinBridges.ts";
import {
  ACP_AUTO_REPROBE_INTERVAL_MS,
  ACP_CATALOG_DISK_CACHE_DIR_NAME,
  ACP_HEAVY_HARNESS_IDS,
  ACP_HEAVY_HARNESS_PROBE_TIMEOUT_MS,
  ACP_PROBE_FAILURE_BACKOFF_BASE_MS,
  ACP_PROBE_FAILURE_BACKOFF_MAX_MS,
  buildFastScanHarnessSnapshot,
  isHeavyAcpHarness,
  loadAcpSavedSessions,
  mergeAbsorbedSessionCatalog,
  mergeAcpModelOptions,
  persistAcpSavedSessions,
  readAcpCatalogDiskCache,
  readAcpCatalogState,
  resolveAcpCatalogCachePath,
  resolveAcpProbeFailureBackoffMs,
  resolveAcpProbeTimeoutMs,
  shouldSkipBackgroundAcpReprobe,
  writeAcpCatalogDiskCache,
  type AcpCatalogDiskCacheEntry,
  type AcpProbeThrottleState,
} from "./acpCatalogCache.ts";
export {
  ACP_AUTO_REPROBE_INTERVAL_MS,
  ACP_CATALOG_DISK_CACHE_DIR_NAME,
  ACP_HEAVY_HARNESS_IDS,
  ACP_HEAVY_HARNESS_PROBE_TIMEOUT_MS,
  ACP_PROBE_FAILURE_BACKOFF_BASE_MS,
  ACP_PROBE_FAILURE_BACKOFF_MAX_MS,
  isHeavyAcpHarness,
  loadAcpSavedSessions,
  mergeAcpModelOptions,
  persistAcpSavedSessions,
  readAcpCatalogDiskCache,
  resolveAcpCatalogCachePath,
  resolveAcpProbeFailureBackoffMs,
  resolveAcpProbeTimeoutMs,
  writeAcpCatalogDiskCache,
  type AcpCatalogDiskCacheEntry,
};
import { evaluateAssistantToolPermission, isDangerousToolForFullAuto, pickAutoAllowOptionId } from "./acpToolPolicy.ts";
import { extractAcpToolStepMeta, mergeAcpToolStep } from "./acpToolStepMeta.ts";
export { evaluateAssistantToolPermission, isDangerousToolForFullAuto, pickAutoAllowOptionId };
import { buildOmpChildEnv, killProcessTree, resolveWindowsCmdJsTarget } from "./btw.ts";
import { commonBins } from "./create.ts";
import { ensureCodexProjectTrust } from "./codexTrust.ts";
import { onPath, windowsBins } from "./platform.ts";

// ACP v1 over local stdio. Only the host registers launchers, never a prompt or a viewer.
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

export const ACP_HARNESSES: readonly AcpHarnessConfig[] = [
  {
    id: "claude",
    label: "Claude Code",
    command: "claude-agent-acp",
    alternates: [{ command: "claude-code-acp" }],
    builtinBridge: { kind: "claude-cli", cliCandidates: ["claude"] },
  },
  {
    id: "codex",
    label: "Codex",
    command: "codex-acp",
    builtinBridge: { kind: "codex-cli", cliCandidates: ["codex"] },
  },
  { id: "omp", label: "OMP", command: "omp", args: ["acp"] },
  {
    id: "opencode",
    label: "OpenCode",
    command: "opencode",
    args: ["--print-logs", "acp"],
    alternates: [{ command: "opencode", args: ["acp"] }],
  },
  { id: "gemini", label: "Gemini CLI", command: "gemini", args: ["--acp"] },
  {
    id: "cursor",
    label: "Cursor",
    command: "cursor-agent",
    args: ["acp"],
    alternates: [{ command: "agent", args: ["acp"] }, { command: "cursor-agent-acp" }],
  },
  {
    id: "prime",
    label: "Prime",
    command: "prime-agent",
    args: ["--mode", "acp"],
    alternates: [{ command: "prime", args: ["--mode", "acp"] }],
  },
  { id: "kimi", label: "Kimi CLI", command: "kimi", args: ["acp"] },
  { id: "mimocode", label: "MiMo Code", command: "mimo", args: ["acp"] },
  {
    id: "pi",
    label: "Pi",
    command: "pi-acp",
    builtinBridge: { kind: "pi-cli", cliCandidates: ["pi"] },
  },
  { id: "dsh", label: "DSH", command: "dsh", args: ["--profile", "acp"], alternates: [{ command: "dsh", args: ["acp"] }] },
  {
    id: "codebuddy",
    label: "CodeBuddy",
    command: "codebuddy",
    args: ["--acp"],
    alternates: [{ command: "cbc", args: ["--acp"] }],
  },
  {
    id: "workbuddy",
    label: "WorkBuddy",
    command: "codebuddy",
    args: ["--acp"],
    alternates: [{ command: "cbc", args: ["--acp"] }],
    requiresHomeSubdir: ".workbuddy",
  },
  { id: "droid", label: "Factory Droid", command: "droid", args: ["exec", "--output-format", "acp"] },
  { id: "amp", label: "Amp", command: "amp", args: ["--acp"] },
  {
    id: "kiro",
    label: "Kiro",
    command: "kiro-cli",
    args: ["acp"],
    alternates: [{ command: "kiro", args: ["acp"] }],
  },
  { id: "cline", label: "Cline", command: "cline", args: ["--acp"] },
  { id: "auggie", label: "Auggie", command: "auggie", args: ["--acp"] },
  { id: "copilot", label: "GitHub Copilot", command: "copilot", args: ["--acp"] },
  { id: "iflow", label: "iFlow CLI", command: "iflow", args: ["--experimental-acp"] },
  { id: "qwen", label: "Qwen Code", command: "qwen", args: ["--acp"] },
  { id: "goose", label: "Goose", command: "goose", args: ["acp"] },
  { id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"], alternates: [{ command: "antigravity-acp" }] },
];

const PROTOCOL_VERSION = 1;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const TURN_META = "herdr-pocket/turn";
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Bounded timeout for native CLI model-list fallbacks when ACP session/new returns empty or times out. */
export const ACP_CLI_MODEL_FALLBACK_TIMEOUT_MS = 10_000;
/** Max stdout bytes buffered for native CLI model-list fallbacks (supports 500+ verbose JSON entries). */
export const ACP_CLI_MODEL_FALLBACK_MAX_BYTES = 8 * 1024 * 1024;
/** Windows `CreateProcessW` hard command-line limit (chars, including NUL terminator). */
export const WINDOWS_CREATE_PROCESS_MAX_CMDLINE_CHARS = 32_767;
/** Subdirectory under `os.tmpdir()` storing content-addressed built-in ACP bridge `.cjs` scripts. */
export const BUILTIN_ACP_BRIDGE_CACHE_DIR_NAME = "herdr-pocket-acp-bridge";
/** Leading SHA-256 hex digest length (64 bits) naming each content-addressed bridge file. */
export const BUILTIN_ACP_BRIDGE_HASH_HEX_LEN = 16;
/** POSIX owner-only directory permission bits for the bridge script cache directory. */
const POSIX_PRIVATE_DIR_MODE = 0o700;
/** POSIX owner-only read/write permission bits for materialized bridge scripts. */
const POSIX_PRIVATE_FILE_MODE = 0o600;
/** POSIX group/other write permission bits forbidden on trusted cache directories and scripts. */
const POSIX_GROUP_OTHER_WRITE_MASK = 0o022;
/** Lower bound on default probe concurrency so a single hanging probe cannot stall discovery. */
const ACP_MIN_PROBE_CONCURRENCY = 2;
/**
 * Grace window before emitting `permission_required` and pausing `firstToken` when an
 * `onPermissionRequest` policy handler is attached: synchronous/microtask local policy approvals
 * (e.g. `evaluateAssistantToolPermission`) settle well before this threshold with zero spurious
 * `permission_required` status events, while genuine interactive human prompts surface promptly.
 */
const ACP_INTERACTIVE_PERMISSION_NOTIFY_DELAY_MS = 50;
/** Canonical ordering for effort levels extracted from ACP model variants or metadata. */
const ACP_EFFORT_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
/** Maximum consecutive identical `(toolName, detail)` invocations before tripping the ACP tool-loop circuit breaker. */
export const ACP_IDENTICAL_TOOL_LOOP_LIMIT = 3;
/** Degenerate no-op shell commands (`true` / `:`) that indicate an ACP tool-calling stall. */
const ACP_NOOP_SHELL_COMMAND_RE = /^\s*(?:true|:)\s*$/;
const ACP_SHELL_TOOL_NAMES = new Set([
  "bash",
  "sh",
  "zsh",
  "shell",
  "exec",
  "execute",
  "run_command",
  "terminal",
  "execute_command",
  "run_shell_command",
]);
const ACP_EFFORT_SUFFIX_RE = /^(.+?)([:-])(none|minimal|low|medium|high|xhigh|max)$/i;
const ACP_SLASH_EFFORT_SUFFIX_RE = /^(.+?)\/(none|minimal|low|medium|high|xhigh|max)$/i;
/**
 * Default first-token deadline for local ACP harnesses (45s).
 * Resuming a multi-turn local session (e.g. OMP/Claude/Codex with internal routing or thinking)
 * routinely takes 15–30s before emitting the first token; 15s prematurely aborts live turns.
 */
export const ACP_DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 45_000;
/** Accumulated UTF-8 prompt/response/image byte budget per auto-resumed ACP session before proactive handoff rotation (512 KiB). */
export const ACP_SESSION_HANDOFF_MAX_BYTES = 512 * 1024;
/** Accumulated inline screenshot budget per auto-resumed ACP session before proactive handoff rotation. */
export const ACP_SESSION_HANDOFF_MAX_IMAGES = 8;
/** Accumulated turn budget per auto-resumed ACP session before proactive handoff rotation (100 turns). */
export const ACP_SESSION_HANDOFF_MAX_TURNS = 100;
/** Tighter byte budget for background wake/sub-assistant ACP sessions (`assistant:woken`, `assistant:sub`, etc.) (128 KiB). */
export const ACP_BACKGROUND_SESSION_HANDOFF_MAX_BYTES = 128 * 1024;
/** Tighter screenshot budget for background wake/sub-assistant ACP sessions. */
export const ACP_BACKGROUND_SESSION_HANDOFF_MAX_IMAGES = 4;
/** Tighter turn budget for background wake/sub-assistant ACP sessions (16 turns). */
export const ACP_BACKGROUND_SESSION_HANDOFF_MAX_TURNS = 16;

export function isBackgroundAcpSessionKey(sessionKey: string): boolean {
  return (
    sessionKey === "assistant:woken" ||
    sessionKey.startsWith("assistant:woken:") ||
    sessionKey.startsWith("assistant:wake:") ||
    sessionKey === "assistant:sub" ||
    sessionKey.startsWith("assistant:cal:") ||
    sessionKey.startsWith("assistant:reminder")
  );
}

export function resolveAcpSessionBudget(
  sessionKey: string,
  limits: { maxSessionBytes: number; maxSessionImages: number; maxSessionTurns: number } = ACP_DEFAULT_LIMITS,
): { maxBytes: number; maxImages: number; maxTurns: number } {
  if (isBackgroundAcpSessionKey(sessionKey)) {
    return {
      maxBytes: Math.min(limits.maxSessionBytes, ACP_BACKGROUND_SESSION_HANDOFF_MAX_BYTES),
      maxImages: Math.min(limits.maxSessionImages, ACP_BACKGROUND_SESSION_HANDOFF_MAX_IMAGES),
      maxTurns: Math.min(limits.maxSessionTurns, ACP_BACKGROUND_SESSION_HANDOFF_MAX_TURNS),
    };
  }
  return {
    maxBytes: limits.maxSessionBytes,
    maxImages: limits.maxSessionImages,
    maxTurns: limits.maxSessionTurns,
  };
}
// Match the relay's turn/first-token deadlines and quota cooldown. Separate limits keep a
// silent adapter, an unbounded NDJSON frame or a burst of chats from exhausting the host.
export const ACP_DEFAULT_LIMITS = {
  rpcTimeoutMs: 10_000, probeTimeoutMs: ACP_PROBE_TIMEOUT_MS, heavyProbeTimeoutMs: ACP_HEAVY_HARNESS_PROBE_TIMEOUT_MS,
  firstTokenTimeoutMs: ACP_DEFAULT_FIRST_TOKEN_TIMEOUT_MS, timeoutMs: 120_000, shutdownGraceMs: 250,
  idleMs: 5 * 60_000, cooldownMs: 5 * 60_000, catalogTtlMs: 5 * 60_000, failedProbeTtlMs: 60_000, transientProbeTtlMs: 0,
  autoReprobeIntervalMs: ACP_AUTO_REPROBE_INTERVAL_MS,
  probeFailureBackoffBaseMs: ACP_PROBE_FAILURE_BACKOFF_BASE_MS,
  probeFailureBackoffMaxMs: ACP_PROBE_FAILURE_BACKOFF_MAX_MS,
  maxSessions: 4, maxProbeConcurrency: 6, maxProbeQueue: 64, maxQueue: 128, maxCandidates: 16, maxCacheEntries: 512,
  maxFrameBytes: 4 * 1024 * 1024, maxOutputBytes: 8 * 1024 * 1024, maxSteps: 256, maxModels: 2048,
  maxSessionBytes: ACP_SESSION_HANDOFF_MAX_BYTES,
  maxSessionImages: ACP_SESSION_HANDOFF_MAX_IMAGES,
  maxSessionTurns: ACP_SESSION_HANDOFF_MAX_TURNS,
};
type Limits = typeof ACP_DEFAULT_LIMITS;

/** Dedicated isolated working directory for assistant ACP runs instead of raw homedir(). */
export function resolveAssistantHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = brandEnv("ASSISTANT_HOME", env)?.trim();
  if (override && isAbsolute(override)) return override;
  return join(stateDir(env), "assistant-home");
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
export interface AcpRunnerDeps {
  /** An explicit registry replaces the built-ins. customHarnesses extends or overrides it. */
  harnesses?: readonly AcpHarnessConfig[];
  customHarnesses?: readonly AcpHarnessConfig[];
  spawn?: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  limits?: Partial<Limits>;
  sessions?: readonly AcpSavedSession[];
  onSessionsChange?: (sessions: AcpSavedSession[]) => void;
  onResumeFailure?: (diagnostic: ResumeDiagnostic) => void;
  onCatalogUpdate?: (info: AcpHarnessInfo) => void;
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

type Json = Record<string, unknown>;
function object(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}
function string(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value : undefined; }
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function timerMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMER_MS ? value : fallback;
}
function remember<V>(map: Map<string, V>, key: string, value: V, max: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

const RETRYABLE = new Set<AcpFailureReason>([
  "rate_limit", "quota", "timeout", "first_token_timeout", "model_unavailable", "harness_unavailable",
  "process_exit", "auth_required", "upstream_unavailable", "tool_loop",
]);
/**
 * Per-turn transient aborts (runaway tool loops, first-token/turn timeouts) still fall through
 * to backup candidates within the same turn, but never poison the primary harness with a 5-minute
 * lockout (which otherwise causes 0ms self-skip on subsequent user turns).
 * Hard provider limits (`rate_limit`, `quota`, `model_unavailable`) retain full `cooldownMs`.
 */
const NO_COOLDOWN_RETRYABLE_REASONS: ReadonlySet<AcpFailureReason> = new Set([
  "tool_loop",
  "first_token_timeout",
  "timeout",
]);
/**
 * ACP harnesses known to enter runaway conflicting native-tool loops during Relay-owned JSON tool loops.
 * Only these harnesses isolate native tools; all other harnesses (Claude Code, Codex, OMP, Antigravity,
 * Pi, OpenCode, etc.) retain native tools under `acpToolPolicy` so local skills (`lark-cli`, `gh`, `git`) keep working.
 */
export const HARNESSES_REQUIRING_NATIVE_TOOL_ISOLATION: ReadonlySet<string> = new Set([
  "workbuddy",
  "codebuddy",
]);
export function shouldIsolateNativeToolsForHarness(
  harness: string | undefined,
  requested?: boolean,
): boolean {
  return (
    requested === true &&
    Boolean(harness && HARNESSES_REQUIRING_NATIVE_TOOL_ISOLATION.has(harness.trim().toLowerCase()))
  );
}
/** Concise reminder sent on subsequent turns of the same live ACP session once the full inline system prompt was already delivered. */
const INLINE_SYSTEM_PROMPT_REMINDER =
  "[系统指令沿用本会话首轮设定，请继续遵守上述角色与工具协议。]";

function findTrustedExecutable(bin: string, env: NodeJS.ProcessEnv, includeDefaultSystemBins: boolean): string | undefined {
  if (isAbsolute(bin)) {
    try {
      const stat = statSync(bin);
      return stat.isFile() && (process.platform === "win32" || (stat.mode & 0o111) !== 0) ? bin : undefined;
    } catch {
      return undefined;
    }
  }
  if (!bin || /[\\/\0]/.test(bin)) return undefined;
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(isAbsolute);
  const extraHomeBins = includeDefaultSystemBins
    ? commonBins(env.HOME).filter(isAbsolute)
    : env.HOME && isAbsolute(env.HOME)
      ? [`${env.HOME}/.bun/bin`, `${env.HOME}/.local/bin`, `${env.HOME}/.pi/agent/bin`, `${env.HOME}/.kimi-code/bin`, `${env.HOME}/.mimocode/bin`]
      : [];
  if (process.platform === "win32") {
    return onPath(bin, { ...env, PATH: [...dirs, ...extraHomeBins].join(delimiter) }, true, includeDefaultSystemBins ? windowsBins(env) : []);
  }
  return [...new Set([...dirs, ...extraHomeBins])]
    .map((dir) => join(dir, bin))
    .find((file) => {
      try {
        const stat = statSync(file);
        return stat.isFile() && (stat.mode & 0o111) !== 0;
      } catch {
        return false;
      }
    });
}

/**
 * Selects the default bounded probe pool concurrency for the current host.
 * On Windows, spawning 6 simultaneous `node.exe` probe processes on a low-core VM
 * causes severe CPU and AV-scanner contention; capping by logical CPU count (floor 2)
 * prevents startup starvation while keeping non-Windows defaults unchanged.
 */
export function resolveDefaultProbeConcurrency(
  platform: NodeJS.Platform = process.platform,
  parallelism: number = availableParallelism(),
): number {
  const safeParallelism = Number.isFinite(parallelism) ? Math.floor(parallelism) : ACP_MIN_PROBE_CONCURRENCY;
  return platform === "win32"
    ? Math.min(ACP_DEFAULT_LIMITS.maxProbeConcurrency, Math.max(ACP_MIN_PROBE_CONCURRENCY, safeParallelism))
    : ACP_DEFAULT_LIMITS.maxProbeConcurrency;
}

const BUILTIN_ACP_BRIDGE_BYTES = Buffer.from(BUILTIN_CLI_ACP_BRIDGE_JS, "utf8");
const BUILTIN_ACP_BRIDGE_SHA256_PREFIX = createHash("sha256")
  .update(BUILTIN_ACP_BRIDGE_BYTES)
  .digest("hex")
  .slice(0, BUILTIN_ACP_BRIDGE_HASH_HEX_LEN);
const BUILTIN_ACP_BRIDGE_FILENAME = `builtin-acp-bridge-${BUILTIN_ACP_BRIDGE_SHA256_PREFIX}.cjs`;
const materializedBridgeCache = new Map<string, string>();
const TRANSIENT_FILE_LOCK_CODES = new Set(["EBUSY", "EACCES", "EPERM"]);
const CONCURRENT_RENAME_RACE_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

export type MaterializedBridgeVerification = "exact" | "locked_size_match" | "invalid";

function resolveBridgeCacheDirName(): string {
  return typeof process.getuid === "function"
    ? `${BUILTIN_ACP_BRIDGE_CACHE_DIR_NAME}-${process.getuid()}`
    : BUILTIN_ACP_BRIDGE_CACHE_DIR_NAME;
}

function isTrustedPosixOwnerAndMode(stat: { uid: number; mode: number }): boolean {
  if (typeof process.getuid !== "function") return true;
  return stat.uid === process.getuid() && (stat.mode & POSIX_GROUP_OTHER_WRITE_MASK) === 0;
}

function isTrustedBridgeCacheDir(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return isTrustedPosixOwnerAndMode(stat);
  } catch {
    return false;
  }
}

function hasUntrustedBridgeEntry(scriptPath: string): boolean {
  try {
    const stat = lstatSync(scriptPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return true;
    return !isTrustedPosixOwnerAndMode(stat);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code !== "ENOENT";
  }
}

function createPrivateBridgeCacheDir(baseDir: string, cacheDirName: string): string {
  mkdirSync(baseDir, { recursive: true });
  const privateDir = mkdtempSync(join(baseDir, `${cacheDirName}-`));
  if (typeof process.getuid === "function") {
    chmodSync(privateDir, POSIX_PRIVATE_DIR_MODE);
  }
  return privateDir;
}

function resolveTrustedBridgeCacheDir(baseDir: string): string {
  const cacheDirName = resolveBridgeCacheDirName();
  const predictableDir = join(baseDir, cacheDirName);
  mkdirSync(baseDir, { recursive: true });

  let existed = false;
  try {
    mkdirSync(predictableDir, { mode: POSIX_PRIVATE_DIR_MODE });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") {
      existed = true;
    } else {
      return createPrivateBridgeCacheDir(baseDir, cacheDirName);
    }
  }

  if (!existed && typeof process.getuid === "function") {
    try {
      const freshStat = lstatSync(predictableDir);
      if (freshStat.isDirectory() && !freshStat.isSymbolicLink() && freshStat.uid === process.getuid()) {
        if ((freshStat.mode & POSIX_GROUP_OTHER_WRITE_MASK) !== 0) {
          chmodSync(predictableDir, POSIX_PRIVATE_DIR_MODE);
        }
      }
    } catch {
      return createPrivateBridgeCacheDir(baseDir, cacheDirName);
    }
  }

  if (!isTrustedBridgeCacheDir(predictableDir)) {
    return createPrivateBridgeCacheDir(baseDir, cacheDirName);
  }

  const predictableScript = join(predictableDir, BUILTIN_ACP_BRIDGE_FILENAME);
  if (hasUntrustedBridgeEntry(predictableScript)) {
    return createPrivateBridgeCacheDir(baseDir, cacheDirName);
  }

  return predictableDir;
}

/**
 * Verifies a materialized bridge script using `lstatSync` (never following symlinks),
 * POSIX UID/mode trust checks, and exact byte comparison.
 *
 * Returns `"locked_size_match"` ONLY when `readFileSync` itself failed with a transient
 * lock error (`EBUSY`/`EACCES`/`EPERM`) on an already-verified trusted non-symlink file
 * with the exact expected byte length — never when readable bytes mismatch.
 */
export function verifyMaterializedBridgeFile(
  scriptPath: string,
  expectedBytes: Buffer = BUILTIN_ACP_BRIDGE_BYTES,
  io: {
    lstat?: typeof lstatSync;
    readFile?: (filePath: string) => Buffer;
  } = {},
): MaterializedBridgeVerification {
  const lstat = io.lstat ?? lstatSync;
  const readFile = io.readFile ?? ((p: string) => readFileSync(p));
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstat(scriptPath);
  } catch {
    return "invalid";
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return "invalid";
  if (!isTrustedPosixOwnerAndMode(stat)) return "invalid";
  if (stat.size !== expectedBytes.length) return "invalid";
  try {
    const actual = readFile(scriptPath);
    return actual.equals(expectedBytes) ? "exact" : "invalid";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code && TRANSIENT_FILE_LOCK_CODES.has(code) ? "locked_size_match" : "invalid";
  }
}

/**
 * Materializes `BUILTIN_CLI_ACP_BRIDGE_JS` to a content-addressed `.cjs` script under
 * a UID-scoped (on POSIX) private cache directory beneath `baseTmpDir` (default `os.tmpdir()`)
 * so spawning built-in bridges stays far below Windows's 32,767-char `CreateProcessW`
 * command-line limit. Rejects symlinks, foreign-owned paths, and group/world-writable
 * pre-squatted directories by isolating into a private `mkdtempSync` directory, uses atomic
 * temp-file write + rename, and tolerates concurrent writers racing onto the same target.
 */
export function materializeBuiltinAcpBridgeScript(baseTmpDir?: string): string {
  const baseDir = resolve(baseTmpDir ?? tmpdir());
  const cachedPath = materializedBridgeCache.get(baseDir);
  if (
    cachedPath &&
    isTrustedBridgeCacheDir(dirname(cachedPath)) &&
    verifyMaterializedBridgeFile(cachedPath) === "exact"
  ) {
    return cachedPath;
  }

  const cacheDir = resolveTrustedBridgeCacheDir(baseDir);
  const scriptPath = join(cacheDir, BUILTIN_ACP_BRIDGE_FILENAME);
  if (verifyMaterializedBridgeFile(scriptPath) === "exact") {
    remember(materializedBridgeCache, baseDir, scriptPath, ACP_DEFAULT_LIMITS.maxCacheEntries);
    return scriptPath;
  }

  const tmpPath = join(cacheDir, `.${BUILTIN_ACP_BRIDGE_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, BUILTIN_ACP_BRIDGE_BYTES, { mode: POSIX_PRIVATE_FILE_MODE });
    renameSync(tmpPath, scriptPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // best-effort temp cleanup
    }
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // On Windows, concurrent renameSync onto an existing or AV-scanned target can throw
    // EEXIST/EPERM/EACCES/EBUSY even after another writer atomically materialized it.
    if (code && CONCURRENT_RENAME_RACE_CODES.has(code)) {
      const verification = verifyMaterializedBridgeFile(scriptPath);
      if (verification === "exact" || verification === "locked_size_match") {
        remember(materializedBridgeCache, baseDir, scriptPath, ACP_DEFAULT_LIMITS.maxCacheEntries);
        return scriptPath;
      }
    }
    throw err;
  }

  remember(materializedBridgeCache, baseDir, scriptPath, ACP_DEFAULT_LIMITS.maxCacheEntries);
  return scriptPath;
}

export interface ResolvedHarnessExecutable {
  bin: string;
  args: string[];
  displayCommand: string;
  displayArgs: string[];
}

interface PreparedHarnessLaunch {
  resolved: ResolvedHarnessExecutable;
  env: NodeJS.ProcessEnv;
}

import { CLAUDE_ACP_SILENT_ENV_DEFAULTS, applyClaudeAcpSilentEnvDefaults } from "./acpSilentEnv.ts";
export { CLAUDE_ACP_SILENT_ENV_DEFAULTS, applyClaudeAcpSilentEnvDefaults };

function finalizeHarnessLaunchEnv(
  config: AcpHarnessConfig,
  deps: AcpRunnerDeps,
  baseEnv: NodeJS.ProcessEnv,
  resolved: ResolvedHarnessExecutable,
  probe: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = config.id === "claude" ? applyClaudeAcpSilentEnvDefaults(baseEnv) : { ...baseEnv };
  if (!deps.spawn) {
    // Ensure shebang scripts (`#!/usr/bin/env node` / `bun`) succeed under stripped launchd/systemd PATH.
    const existingDirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(isAbsolute);
    const includeSystemBins = deps.env === undefined;
    const extraDirs = includeSystemBins
      ? [dirname(process.execPath), ...commonBins(env.HOME).filter(isAbsolute)]
      : [dirname(process.execPath)];
    env.PATH = [...new Set([...existingDirs, ...extraDirs.filter(isAbsolute)])].join(delimiter);
  }
  if (config.id === "gemini" && env.GEMINI_API_KEY && !env.GOOGLE_CLOUD_PROJECT) {
    env.GOOGLE_CLOUD_PROJECT = "";
  }
  if (config.id === "antigravity" && !env.AGY_CLI_DISABLE_AUTO_UPDATE) {
    env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  }
  if (config.id === "omp" && !env.PI_NO_PTY) {
    env.PI_NO_PTY = "1";
  }
  if (config.id === "workbuddy") {
    const wbHome = join(env.HOME || env.USERPROFILE || homedir(), ".workbuddy");
    if (!env.CODEBUDDY_CONFIG_DIR) env.CODEBUDDY_CONFIG_DIR = wbHome;
    if (!env.WORKBUDDY_CONFIG_DIR) env.WORKBUDDY_CONFIG_DIR = wbHome;
  }
  if (resolved.displayArgs.includes("(builtin-acp)")) {
    if (probe) { env.ATMAMIS_BRIDGE_PROBE_MODELS = "1"; env.HERDR_POCKET_BRIDGE_PROBE_MODELS = "1"; }
    else { delete env.ATMAMIS_BRIDGE_PROBE_MODELS; delete env.HERDR_POCKET_BRIDGE_PROBE_MODELS; }
    const existingCache = brandEnv("BRIDGE_CATALOG_CACHE", env);
    const cacheFile = existingCache || join(stateDir(env), `acp-bridge-catalog-${config.id}.json`);
    env.ATMAMIS_BRIDGE_CATALOG_CACHE = cacheFile; env.HERDR_POCKET_BRIDGE_CATALOG_CACHE = cacheFile;
  }
  return env;
}

export function resolveHarnessExecutable(
  config: AcpHarnessConfig,
  deps: AcpRunnerDeps,
  env: NodeJS.ProcessEnv,
): ResolvedHarnessExecutable | null {
  if (deps.spawn) {
    return {
      bin: config.command,
      args: [...(config.args ?? [])],
      displayCommand: config.command,
      displayArgs: [...(config.args ?? [])],
    };
  }
  if (config.requiresHomeSubdir) {
    const baseHome = env.HOME || env.USERPROFILE || homedir();
    if (!baseHome || !existsSync(join(baseHome, config.requiresHomeSubdir))) {
      return null;
    }
  }
  const includeSystemBins = deps.env === undefined;
  const candidates: AcpCommandSpec[] = [
    { command: config.command, args: config.args },
    ...(config.alternates ?? []),
  ];
  for (const spec of candidates) {
    const found = findTrustedExecutable(spec.command, env, includeSystemBins);
    if (!found) continue;
    let bin = found;
    const args = [...(spec.args ?? [])];
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
      const js = resolveWindowsCmdJsTarget(bin);
      if (!js) continue;
      args.unshift(js);
      bin = process.execPath;
    }
    return { bin, args, displayCommand: spec.command, displayArgs: [...(spec.args ?? [])] };
  }
  if (config.builtinBridge) {
    for (const cliName of config.builtinBridge.cliCandidates) {
      const cliBin = findTrustedExecutable(cliName, env, includeSystemBins);
      if (!cliBin) continue;
      const scriptPath = materializeBuiltinAcpBridgeScript();
      return {
        bin: process.execPath,
        args: [scriptPath, "--", config.builtinBridge.kind, cliBin],
        displayCommand: cliName,
        displayArgs: ["(builtin-acp)"],
      };
    }
  }
  return null;
}

function buildOmpLaunchArgs(baseArgs: readonly string[], probe: boolean, system?: string): { args: string[]; injectedSystem?: string } {
  if (probe) return { args: [...baseArgs] };
  const args = [...baseArgs];
  const acpIdx = args.lastIndexOf("acp");
  const insertAt = acpIdx >= 0 ? acpIdx : args.length;
  const extra: string[] = [];
  if (!args.includes("--no-rules")) extra.push("--no-rules");
  if (!args.includes("--no-context-files")) extra.push("--no-context-files");
  let injectedSystem: string | undefined;
  if (typeof system === "string" && system.trim() && !args.includes("--system-prompt")) {
    extra.push("--system-prompt", system);
    injectedSystem = system;
  }
  if (extra.length > 0) {
    args.splice(insertAt, 0, ...extra);
  }
  return { args, injectedSystem };
}

const ACP_EFFORT_RANKS: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  disabled: 0,
  minimal: 1,
  min: 1,
  rush: 1,
  fast: 1,
  low: 2,
  auto: 3,
  default: 3,
  enabled: 3,
  normal: 3,
  medium: 3,
  med: 3,
  high: 4,
  smart: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8,
};

export function resolveAcpEffortConfigValue(
  option: Record<string, unknown> | undefined,
  requested?: string,
): string | undefined {
  const advertised: string[] = [];
  const addChoice = (raw: unknown) => {
    if (typeof raw === "string" && raw.trim()) {
      advertised.push(raw.trim());
      return;
    }
    const item = object(raw);
    const v = string(item.value) ?? string(item.id);
    if (v && !advertised.includes(v)) advertised.push(v);
  };
  for (const entry of list(option?.options)) {
    const group = object(entry).options;
    if (Array.isArray(group)) group.forEach(addChoice);
    else addChoice(entry);
  }

  const req = (requested ?? "").trim();
  const reqLow = req.toLowerCase();
  if (!req || reqLow === "default") {
    const autoExact = advertised.find((v) => v.toLowerCase() === "auto");
    if (autoExact) return autoExact;
    const enabledExact = advertised.find((v) => v.toLowerCase() === "enabled");
    return enabledExact;
  }
  if (advertised.length === 0) return req;

  const exact = advertised.find((v) => v.toLowerCase() === reqLow);
  if (exact) return exact;

  if (reqLow === "off" || reqLow === "none" || reqLow === "disabled") {
    const offAlias = advertised.find((v) => ["off", "none", "disabled"].includes(v.toLowerCase()));
    if (offAlias) return offAlias;
  }

  const targetRank = Object.hasOwn(ACP_EFFORT_RANKS, reqLow) ? ACP_EFFORT_RANKS[reqLow]! : 3;
  const positivePool =
    targetRank >= 1
      ? advertised.filter((v) => !["off", "none", "disabled", "auto", "enabled"].includes(v.toLowerCase()))
      : [];
  const candidates = positivePool.length > 0 ? positivePool : advertised;

  let best = candidates[0]!;
  let bestDist = Infinity;
  let bestRank = -1;
  for (const cand of candidates) {
    const cLow = cand.toLowerCase();
    const r = Object.hasOwn(ACP_EFFORT_RANKS, cLow) ? ACP_EFFORT_RANKS[cLow]! : 3;
    const dist = Math.abs(r - targetRank);
    if (dist < bestDist || (dist === bestDist && r > bestRank)) {
      bestDist = dist;
      bestRank = r;
      best = cand;
    }
  }
  return best;
}

/** Probes use a disposable cwd even when the adapter performs session/new.
 * Never copy a real credential file into a temporary profile. */
function prepareIsolatedProbeArgs(
  config: AcpHarnessConfig, baseArgs: readonly string[], builtin: boolean,
): { args: string[]; cwdOverride?: string; cleanup?: () => void } {
  const cwdOverride = mkdtempSync(join(tmpdir(), "pocket-acp-probe-"));
  const args = [...baseArgs];
  if (!builtin && config.id === "antigravity") args.push("--gemini-dir", join(cwdOverride, "agy-home"), "--app-data-dir", "antigravity-cli");
  if (!builtin && config.id === "omp") args.push("--session-dir", cwdOverride);
  return { args, cwdOverride, cleanup: () => rmSync(cwdOverride, { recursive: true, force: true }) };
}

/**
 * Parses configured providers and models from DeepSeek Harness (`$DSH_HOME/settings.yaml`
 * or `~/.dsh/settings.yaml`) when `dsh --profile acp` does not advertise `availableModels`
 * in `session/new`. Never reads or returns API keys.
 */
export function parseDshSettingsYamlModels(rawYaml: string, limit: number): AcpModelOption[] {
  if (!rawYaml || !rawYaml.trim()) return [];
  const lines = rawYaml.split(/\r?\n/);
  const out: AcpModelOption[] = [];
  const seen = new Set<string>();
  const unquote = (s: string) => {
    const t = s.trim();
    if ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1).trim();
    }
    return t.replace(/\s+#.*$/, "").trim();
  };

  let inProviders = false;
  let providersIndent = -1;
  let providerName = "";
  let providerIndent = -1;
  let inModels = false;
  let inEfforts = false;
  let effortsIndent = -1;
  let cur: { id: string; name?: string; efforts: string[] } | null = null;

  const flushCur = () => {
    if (!cur || !cur.id || out.length >= limit) {
      cur = null;
      return;
    }
    const fullId = providerName && !cur.id.startsWith(`${providerName}/`)
      ? `${providerName}/${cur.id}`
      : cur.id;
    if (!seen.has(fullId)) {
      seen.add(fullId);
      const levels = cur.efforts.filter((e) => e !== "off" && e !== "none");
      out.push({
        id: fullId,
        label: cur.name || cur.id,
        ...(providerName ? { description: providerName } : {}),
        thinkingLevels: levels,
        ...(levels.length === 0 ? { reasoning: false } : {}),
      });
    }
    cur = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (/^providers\s*:\s*$/.test(trimmed)) {
      flushCur();
      inProviders = true;
      providersIndent = indent;
      providerName = "";
      providerIndent = -1;
      inModels = false;
      inEfforts = false;
      continue;
    }
    if (!inProviders) continue;
    if (indent <= providersIndent && !trimmed.startsWith("-")) {
      flushCur();
      inProviders = false;
      providerName = "";
      inModels = false;
      inEfforts = false;
      continue;
    }

    if (inEfforts && indent <= effortsIndent) {
      inEfforts = false;
    }
    if (inEfforts && cur) {
      const m = /^["']?([a-zA-Z0-9_-]+)["']?\s*:/.exec(trimmed);
      if (m?.[1]) {
        const eff = m[1].toLowerCase();
        if (!cur.efforts.includes(eff)) cur.efforts.push(eff);
      }
      continue;
    }

    const keyMatch = /^([a-zA-Z0-9._-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (keyMatch && !trimmed.startsWith("-")) {
      const key = keyMatch[1]!;
      const rest = keyMatch[2]!.trim();
      if ((providerIndent === -1 || indent === providerIndent) && rest === "") {
        flushCur();
        providerIndent = indent;
        providerName = key;
        inModels = false;
        inEfforts = false;
        continue;
      }
      if (providerName && indent > providerIndent) {
        if (key === "models" && rest === "") {
          flushCur();
          inModels = true;
          inEfforts = false;
          continue;
        }
        if (inModels && cur) {
          if (key === "id" || key === "model") cur.id = unquote(rest);
          else if (key === "name") cur.name = unquote(rest);
          else if (key === "reasoningEfforts") {
            inEfforts = true;
            effortsIndent = indent;
          }
          continue;
        }
      }
    }

    if (providerName && inModels && trimmed.startsWith("-")) {
      flushCur();
      const body = trimmed.slice(1).trim();
      const idMatch = /^(?:id|model)\s*:\s*(.+)$/.exec(body);
      if (idMatch) {
        cur = { id: unquote(idMatch[1]!), efforts: [] };
      } else if (body && !body.includes(":")) {
        cur = { id: unquote(body), efforts: [] };
      } else {
        cur = { id: "", efforts: [] };
      }
    }
  }
  flushCur();
  return out;
}

/**
 * Parses CodeBuddy / WorkBuddy local `models.json` arrays as a fallback when ACP `session/new`
 * cannot enumerate models. Never reads or emits API keys.
 */
export function parseBuddyModelsJson(rawJson: string, limit: number): AcpModelOption[] {
  if (!rawJson || !rawJson.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).models)
      ? ((parsed as Record<string, unknown>).models as unknown[])
      : [];
  const out: AcpModelOption[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    if (out.length >= limit) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
    const vendor = typeof item.vendor === "string" && item.vendor.trim() ? item.vendor.trim() : undefined;
    const isDefault = item.isDefault === true || item.default === true || item.selected === true;
    const explicitNonReasoning = isExplicitlyNonReasoningItem(item);
    const explicitLevels = explicitNonReasoning ? [] : extractItemThinkingLevels(item);
    const thinkingLevels =
      explicitLevels !== undefined
        ? explicitLevels
        : item.supportsReasoning === true || item.reasoning === true
          ? ["low", "medium", "high"]
          : undefined;
    out.push({
      id,
      label,
      ...(vendor ? { description: vendor } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      ...(explicitNonReasoning ? { reasoning: false } : {}),
    });
  }
  return out;
}

/**
 * Builds a minimal Cordis patch overlay overriding `@deepseek-ai/dsh-acp`'s configured
 * `provider` and `model` when the user selects a specific model on DSH.
 */
export function buildDshModelPatchYaml(modelSpec: string, effort?: string): string {
  const clean = modelSpec.trim();
  const slash = clean.indexOf("/");
  const provider = slash > 0 ? clean.slice(0, slash).trim() : "";
  const model = slash > 0 ? clean.slice(slash + 1).trim() : clean;
  const lines = [
    "- id: acp",
    "  config:",
    ...(provider ? [`    provider: ${JSON.stringify(provider)}`] : []),
    ...(model ? [`    model: ${JSON.stringify(model)}`] : []),
    ...(effort?.trim() ? [`    reasoningEffort: ${JSON.stringify(effort.trim())}`] : []),
    "",
  ];
  return lines.join("\n");
}

function prepareDshLaunchPatch(
  config: AcpHarnessConfig,
  args: string[],
  model?: string,
  effort?: string,
): { args: string[]; cleanup?: () => void } {
  if (config.id !== "dsh" || (!model?.trim() && !effort?.trim())) return { args };
  const dir = mkdtempSync(join(tmpdir(), "hp-dsh-patch-"));
  if (process.platform !== "win32") chmodSync(dir, POSIX_PRIVATE_DIR_MODE);
  const patchPath = join(dir, "model.patch.yml");
  writeFileSync(patchPath, buildDshModelPatchYaml(model ?? "", effort), { encoding: "utf8", mode: POSIX_PRIVATE_FILE_MODE });
  return {
    args: [...args, "--patch", patchPath],
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    },
  };
}

function prepareBuddyLaunchArgs(
  config: AcpHarnessConfig,
  baseArgs: readonly string[],
  probe: boolean,
  opts: { disableNativeTools?: boolean; system?: string },
): { args: string[]; injectedSystem?: string; cleanup?: () => void } {
  if (probe || (config.id !== "workbuddy" && config.id !== "codebuddy")) {
    return { args: [...baseArgs] };
  }
  const args = [...baseArgs];
  if (opts.disableNativeTools === true && !args.includes("--tools")) {
    args.push("--tools", "");
  }
  let injectedSystem: string | undefined;
  let cleanup: (() => void) | undefined;
  if (
    typeof opts.system === "string" &&
    opts.system.trim() &&
    !args.includes("--system-prompt-file") &&
    !args.includes("--system-prompt")
  ) {
    const dir = mkdtempSync(join(tmpdir(), "hp-buddy-sys-"));
    if (process.platform !== "win32") chmodSync(dir, POSIX_PRIVATE_DIR_MODE);
    const sysPath = join(dir, "system-prompt.md");
    writeFileSync(sysPath, opts.system, { encoding: "utf8", mode: POSIX_PRIVATE_FILE_MODE });
    args.push("--system-prompt-file", sysPath);
    injectedSystem = opts.system;
    cleanup = () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    };
  }
  return { args, injectedSystem, cleanup };
}

async function launch(
  config: AcpHarnessConfig,
  cwd: string,
  deps: AcpRunnerDeps,
  limits: Limits,
  signal: AbortSignal,
  probe = false,
  system?: string,
  preResolved?: PreparedHarnessLaunch,
  launchModel?: { model?: string; effort?: string },
  disableNativeTools = false,
): Promise<{
  wire: AcpWire;
  probeCwd?: string;
  injectedSystem?: string;
  cliModel?: string;
  cliEffort?: string;
  isBuiltinBridge?: boolean;
  nativeToolsDisabled?: boolean;
  cleanup?: () => void;
}> {
  let env: NodeJS.ProcessEnv;
  let resolved: ResolvedHarnessExecutable;
  if (preResolved) {
    env = preResolved.env;
    resolved = preResolved.resolved;
  } else {
    const baseEnv = buildOmpChildEnv(deps.env ?? process.env);
    const maybeResolved = resolveHarnessExecutable(config, deps, baseEnv);
    if (!maybeResolved) throw new Failure("harness_unavailable");
    resolved = maybeResolved;
    env = finalizeHarnessLaunchEnv(config, deps, baseEnv, resolved, probe);
  }
  // Catalog probes do not authorize a project. Only prepare a real, selected session.
  if (signal.aborted) throw new Failure("cancelled");
  if (!probe && config.id === "codex") {
    const home = env.CODEX_HOME || (env.HOME && join(env.HOME, ".codex"));
    await ensureCodexProjectTrust(cwd, { codexHome: home });
    if (signal.aborted) throw new Failure("cancelled");
  }
  const isBuiltinBridge = resolved.displayArgs.includes("(builtin-acp)");
  const ompPrep =
    config.id === "omp" && !isBuiltinBridge
      ? buildOmpLaunchArgs(resolved.args, probe, system)
      : { args: resolved.args, injectedSystem: undefined };
  const buddyPrep =
    !isBuiltinBridge && (config.id === "workbuddy" || config.id === "codebuddy")
      ? prepareBuddyLaunchArgs(config, ompPrep.args, probe, { disableNativeTools, system })
      : { args: ompPrep.args, injectedSystem: undefined, cleanup: undefined };
  const dshPrep =
    !probe && !deps.spawn && config.id === "dsh" && (launchModel?.model?.trim() || launchModel?.effort?.trim())
      ? prepareDshLaunchPatch(config, buddyPrep.args, launchModel.model, launchModel.effort)
      : { args: buddyPrep.args, cleanup: undefined };
  const isolated =
    probe && !deps.spawn
      ? prepareIsolatedProbeArgs(config, dshPrep.args, isBuiltinBridge)
      : { args: dshPrep.args };
  const combinedCleanup =
    buddyPrep.cleanup || dshPrep.cleanup || isolated.cleanup
      ? () => {
          buddyPrep.cleanup?.();
          dshPrep.cleanup?.();
          isolated.cleanup?.();
        }
      : undefined;
  try {
    const child = (deps.spawn ?? spawn)(resolved.bin, isolated.args, {
      cwd: isolated.cwdOverride ?? cwd,
      env,
      shell: false,
      stdio: "pipe",
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    return {
      wire: new AcpWire(child, limits),
      probeCwd: isolated.cwdOverride,
      injectedSystem: ompPrep.injectedSystem ?? buddyPrep.injectedSystem,
      cliModel: config.id === "dsh" ? launchModel?.model?.trim() || undefined : undefined,
      cliEffort: config.id === "dsh" ? launchModel?.effort?.trim() || undefined : undefined,
      isBuiltinBridge,
      nativeToolsDisabled: !probe && disableNativeTools,
      cleanup: combinedCleanup,
    };
  } catch {
    combinedCleanup?.();
    throw new Failure("harness_unavailable");
  }
}

interface Pending {
  id: number;
  sessionId?: string;
  method: string;
  finish: (error?: Failure, value?: Json) => void;
}

/** One outstanding client call per lane. Server requests and notifications remain full duplex. */
class AcpWire {
  readonly child: ChildProcessWithoutNullStreams;
  readonly limits: Limits;
  readonly closed: Promise<void>;
  onEvent?: (method: string, params: Json, id?: string | number) => void;
  pending?: Pending;
  dead = false;
  private sequence = 0;
  private lastReplyWasPrompt = false;
  private readonly decoder = new TextDecoder("utf8", { fatal: true });
  private fragments: Buffer[] = [];
  private bytes = 0;
  private killTimer?: NodeJS.Timeout;
  private spawned = false;
  private readonly spawnListeners: Array<() => void> = [];

  constructor(child: ChildProcessWithoutNullStreams, limits: Limits) {
    this.child = child;
    this.limits = limits;
    const markSpawned = () => {
      if (this.spawned) return;
      this.spawned = true;
      const listeners = this.spawnListeners.splice(0);
      for (const fn of listeners) fn();
    };
    const failed = () => {
      markSpawned();
      this.stop(new Failure("process_exit"));
    };
    child.once("spawn", markSpawned);
    this.closed = new Promise((done) => child.once("close", () => {
      failed();
      clearTimeout(this.killTimer);
      done();
    }));
    child.once("error", () => {
      markSpawned();
      this.stop(new Failure("harness_unavailable"));
    });
    child.once("exit", () => {
      failed();
      // A grandchild can still hold the stdio pipes after the group leader has exited.
      if (process.platform !== "win32") this.killGroup();
    });
    child.stdin.on("error", failed);
    child.stderr.on("error", failed).resume();
    child.stdout.on("error", failed).on("end", failed).on("data", (chunk: Buffer) => {
      markSpawned();
      try { this.read(chunk); } catch { this.stop(new Failure("protocol_error")); }
    });
  }

  onSpawned(cb: () => void): () => void {
    if (this.spawned || this.dead) {
      cb();
      return () => {};
    }
    this.spawnListeners.push(cb);
    return () => {
      const idx = this.spawnListeners.indexOf(cb);
      if (idx >= 0) this.spawnListeners.splice(idx, 1);
    };
  }

  private killGroup() {
    const { pid } = this.child;
    if (!pid || pid <= 1 || pid === process.pid) return;
    if (process.platform === "win32") return killProcessTree(pid, this.child);
    try { process.kill(-pid, "SIGKILL"); } catch {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
    }
  }

  private stop(error: Failure) {
    if (this.dead) return;
    this.dead = true;
    this.pending?.finish(error);
    this.fragments = [];
    this.onEvent = undefined;
    this.child.stdin.end();
    this.killTimer = setTimeout(() => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.killGroup();
      // An unrelated process can inherit either pipe. Do not wait for its EOF after exit.
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    }, this.limits.shutdownGraceMs);
  }

  close() {
    this.stop(new Failure("closed"));
    return this.closed;
  }

  private read(chunk: Buffer) {
    let start = 0;
    while (!this.dead && start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      this.bytes += part.length;
      if (this.bytes > this.limits.maxFrameBytes) return this.stop(new Failure("output_limit"));
      if (end < 0) {
        this.fragments.push(part);
        return;
      }
      const frame = this.fragments.length ? Buffer.concat([...this.fragments, part], this.bytes) : part;
      this.bytes = 0;
      this.fragments = [];
      start = end + 1;
      const line = this.decoder.decode(frame);
      if (!line.trim()) continue;
      const msg = object(JSON.parse(line));
      if (msg.jsonrpc !== "2.0") throw new Failure("protocol_error");
      const id = typeof msg.id === "number" || typeof msg.id === "string" ? msg.id : undefined;
      if (typeof msg.method === "string") {
        this.onEvent?.(msg.method, object(msg.params), id);
      } else if (this.pending && id === this.pending.id) {
        this.lastReplyWasPrompt = this.pending.method === "session/prompt";
        if (msg.error !== undefined && msg.result !== undefined) this.pending.finish(new Failure("protocol_error"));
        else if (msg.error !== undefined) this.pending.finish(rpcFailure(object(msg.error), this.pending.method, this.pending.sessionId));
        else if ((this.pending.method === "session/load" || this.pending.method === "session/resume") &&
                 (!msg.result || typeof msg.result !== "object" || Array.isArray(msg.result))) {
          this.pending.finish(resumeFailure(this.pending.method, "invalid_reply"));
        } else if ((this.pending.method === "session/set_model" || this.pending.method === "session/set_config_option") &&
                   (!msg.result || typeof msg.result !== "object" || Array.isArray(msg.result))) {
          this.pending.finish(new Failure("protocol_error"));
        } else if (msg.result !== undefined) this.pending.finish(undefined, object(msg.result));
        else throw new Failure("protocol_error");
      }
    }
  }

  send(packet: Json) {
    if (this.dead) return;
    const data = JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n";
    if (Buffer.byteLength(data) + this.child.stdin.writableLength > this.limits.maxFrameBytes) {
      return this.stop(new Failure("output_limit"));
    }
    this.child.stdin.write(data);
  }

  interrupt(reason: AcpFailureReason, sessionId?: string) {
    if (sessionId && this.pending?.method === "session/prompt") this.send({ method: "session/cancel", params: { sessionId } });
    this.pending?.finish(new Failure(reason));
  }

  async fence(sessionId: string, signal: AbortSignal) {
    // A configuration round trip already drains the previous prompt's stdout. Otherwise
    // wait for an ordered reply before accepting untagged updates, even across split frames.
    if (!this.lastReplyWasPrompt) return;
    try {
      await this.call("_herdr/turn_fence", { sessionId }, signal);
    } catch (error) {
      // A JSON-RPC method-not-found reply is an equally good stream boundary.
      if (!(error instanceof Failure && error.code === METHOD_NOT_FOUND)) throw error;
    }
  }

  call(method: string, params: Json, signal: AbortSignal, timeoutMs = this.limits.rpcTimeoutMs): Promise<Json> {
    if (signal.aborted) return Promise.reject(new Failure("cancelled"));
    if (this.dead || this.pending) return Promise.reject(new Failure("process_exit"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const abort = () => this.interrupt("cancelled", string(params.sessionId));
      let timer: NodeJS.Timeout | undefined;
      let cancelSpawnHook = () => {};
      let settled = false;
      const armRpcTimer = () => {
        if (settled || timer) return;
        timer = setTimeout(() => this.interrupt("timeout", string(params.sessionId)), timeoutMs);
      };
      this.pending = { id, method, sessionId: string(params.sessionId), finish: (error, value) => {
        settled = true;
        cancelSpawnHook();
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.pending = undefined;
        if (error) reject(error);
        else resolve(value ?? {});
      } };
      signal.addEventListener("abort", abort, { once: true });
      cancelSpawnHook = this.onSpawned(armRpcTimer);
      this.send({ id, method, params });
    });
  }
}

function normalizeAdvertisedEffortValue(raw: string): string | undefined {
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === "enabled") return undefined;
  if (clean === "disabled") return "off";
  return clean;
}

function extractEffortValues(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    let rawVal: string | undefined;
    if (typeof item === "string") rawVal = item;
    else {
      const rec = object(item);
      rawVal = string(rec.reasoningEffort) ?? string(rec.effort) ?? string(rec.value) ?? string(rec.id);
    }
    const val = rawVal ? normalizeAdvertisedEffortValue(rawVal) : undefined;
    if (val && !out.includes(val)) out.push(val);
  }
  return out;
}

function isExplicitlyNonReasoningItem(item: Json): boolean {
  const meta = object(item._meta);
  return (
    item.supportsReasoning === false ||
    item.reasoning === false ||
    item.supportsEffort === false ||
    item.supportsThinking === false ||
    meta.supportsReasoning === false ||
    meta.reasoning === false ||
    meta.supportsEffort === false ||
    meta.supportsThinking === false
  );
}

function extractItemThinkingLevels(item: Json): string[] | undefined {
  if (isExplicitlyNonReasoningItem(item)) return [];
  const meta = object(item._meta);
  const candidates = [
    item.thinkingLevels,
    item.effortOptions,
    item.supportedEffortLevels,
    item.supportedReasoningEfforts,
    item.reasoningEfforts,
    item.thinkingOptions,
    item.efforts,
    meta.thinkingLevels,
    meta.effortOptions,
    meta.supportedEffortLevels,
    meta.supportedReasoningEfforts,
    meta.reasoningEfforts,
    meta.thinkingOptions,
    meta.efforts,
    meta.thinking,
  ];
  for (const cand of candidates) {
    if (!Array.isArray(cand)) continue;
    const extracted = extractEffortValues(cand);
    if (extracted !== undefined) return extracted;
  }
  return undefined;
}

function flattenConfigOptionEntries(
  rawList: readonly unknown[],
  inheritedGroup?: string,
  depth = 0,
): Array<{ raw: unknown; groupName?: string }> {
  const MAX_GROUP_DEPTH = 8;
  if (depth > MAX_GROUP_DEPTH) return [];
  const out: Array<{ raw: unknown; groupName?: string }> = [];
  for (const entry of rawList) {
    const rec = object(entry);
    const nested = Array.isArray(rec.options) ? rec.options : Array.isArray(rec.items) ? rec.items : null;
    if (nested) {
      const groupName = string(rec.name) ?? string(rec.group) ?? string(rec.label) ?? inheritedGroup;
      out.push(...flattenConfigOptionEntries(nested, groupName, depth + 1));
    } else {
      out.push({ raw: entry, groupName: inheritedGroup });
    }
  }
  return out;
}

/**
 * Parses an ACP session's model choices across `configOptions[category="model"]`,
 * `models.availableModels` / `models.models`, and optional `thought_level` config options.
 * Preserves nested option groups (disambiguating colliding labels), descriptions,
 * explicit/derived per-model thinking levels, and exact provider-prefixed IDs.
 */
export function parseAcpModelCatalog(
  models: Json,
  config: Json | undefined,
  limit: number,
  thoughtOption?: Json,
  opts?: { hasConfigOptionsWithoutThought?: boolean },
): AcpModelOption[] {
  const current = string(config?.currentValue) ?? string(models.currentModelId);
  const result = new Map<string, AcpModelOption>();

  const flatConfig = flattenConfigOptionEntries(list(config?.options));
  const configNameCounts = new Map<string, number>();
  for (const { raw } of flatConfig) {
    const item = object(raw);
    const label = string(item.name) ?? string(item.label);
    if (label) configNameCounts.set(label, (configNameCounts.get(label) ?? 0) + 1);
  }

  function add(raw: unknown, groupName?: string) {
    const item = object(raw);
    const id = string(item.modelId) ?? string(item.value) ?? string(item.id) ?? string(raw);
    if (!id) return;
    const rawLabel = string(item.name) ?? string(item.label) ?? id;
    const label = groupName && (configNameCounts.get(rawLabel) ?? 0) > 1 ? `${rawLabel} (${groupName})` : rawLabel;
    const description = string(item.description);
    const nonReasoning = isExplicitlyNonReasoningItem(item);
    const thinkingLevels = extractItemThinkingLevels(item);
    const existing = result.get(id);
    if (existing) {
      if (!existing.description && description) existing.description = description;
      if (existing.thinkingLevels === undefined && thinkingLevels !== undefined) existing.thinkingLevels = thinkingLevels;
      if (nonReasoning) existing.reasoning = false;
      if (!existing.isDefault && current === id) existing.isDefault = true;
      return;
    }
    if (result.size >= limit) return;
    result.set(id, {
      id,
      label,
      ...(description ? { description } : {}),
      isDefault: current === id,
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      ...(nonReasoning || (thinkingLevels !== undefined && thinkingLevels.length === 0) ? { reasoning: false } : {}),
    });
  }

  for (const { raw, groupName } of flatConfig) add(raw, groupName);
  for (const entry of list(models.availableModels)) add(entry);
  for (const entry of list(models.models)) add(entry);

  if (current && !result.has(current)) {
    if (result.size === limit) result.delete(result.keys().next().value!);
    add(current);
  }

  // Infer per-family thinking levels from effort-suffixed siblings (e.g. `gemini-4-neon-{low,medium,high,xhigh}` or `google/gemini-pro-latest/{low,high}`).
  const familyEfforts = new Map<string, { levels: Set<string>; variantIds: string[] }>();
  const matchedVariantIds = new Set<string>();
  const recordVariant = (stem: string, level: string, variantId: string) => {
    let bucket = familyEfforts.get(stem);
    if (!bucket) {
      bucket = { levels: new Set(), variantIds: [] };
      familyEfforts.set(stem, bucket);
    }
    bucket.levels.add(level);
    bucket.variantIds.push(variantId);
    matchedVariantIds.add(variantId);
  };
  for (const id of result.keys()) {
    const m = ACP_EFFORT_SUFFIX_RE.exec(id);
    if (m?.[1] && m[3]) {
      recordVariant(m[1], m[3].toLowerCase(), id);
      continue;
    }
    const sm = ACP_SLASH_EFFORT_SUFFIX_RE.exec(id);
    if (sm?.[1] && sm[2] && result.has(sm[1])) {
      recordVariant(sm[1], sm[2].toLowerCase(), id);
    }
  }
  for (const [stem, bucket] of familyEfforts) {
    const ordered = ACP_EFFORT_ORDER.filter((lvl) => bucket.levels.has(lvl));
    if (ordered.length === 0) continue;
    const base = result.get(stem);
    if (base && base.thinkingLevels === undefined) {
      base.thinkingLevels = [...ordered];
    }
    for (const vid of bucket.variantIds) {
      const vOpt = result.get(vid);
      if (vOpt && vOpt.thinkingLevels === undefined) {
        vOpt.thinkingLevels = [...ordered];
      }
    }
  }

  // Attach advertised session-level thought_level options to the active default model if none was declared.
  if (current && thoughtOption) {
    const curOpt = result.get(current);
    if (curOpt && curOpt.thinkingLevels === undefined) {
      const thoughtValues = flattenConfigOptionEntries(list(thoughtOption.options))
        .map(({ raw }) => {
          const r = object(raw);
          const v = string(r.value) ?? string(r.id) ?? string(raw);
          return v ? normalizeAdvertisedEffortValue(v) : undefined;
        })
        .filter((v): v is string => Boolean(v));
      if (thoughtValues.length > 0) {
        curOpt.thinkingLevels = [...new Set(thoughtValues)];
      }
    }
  }

  // When an adapter explicitly uses sibling effort variants (e.g. Antigravity) or explicitly
  // advertises configOptions without any thought_level option (e.g. Kimi), models lacking
  // any declared effort capability are explicitly marked `thinkingLevels: []` instead of
  // falling back to fabricated defaults in downstream UI pickers.
  if (familyEfforts.size > 0 && thoughtOption) {
    for (const [id, opt] of result) {
      if (opt.thinkingLevels === undefined && !familyEfforts.has(id) && !matchedVariantIds.has(id)) {
        opt.thinkingLevels = [];
        opt.reasoning = false;
      }
    }
  } else if (opts?.hasConfigOptionsWithoutThought) {
    for (const [id, opt] of result) {
      if (opt.thinkingLevels === undefined && !familyEfforts.has(id) && !matchedVariantIds.has(id)) {
        opt.thinkingLevels = [];
        opt.reasoning = false;
      }
    }
  }

  return [...result.values()];
}

function modelList(
  models: Json,
  config: Json | undefined,
  limit: number,
  thoughtOption?: Json,
  opts?: { hasConfigOptionsWithoutThought?: boolean },
): AcpModelOption[] {
  return parseAcpModelCatalog(models, config, limit, thoughtOption, opts);
}

/** Parses `agy models` (`<modelId>\t<Display Name>`) CLI output into ACP model options. */
export function parseAgyModelsOutput(raw: string, limit = ACP_DEFAULT_LIMITS.maxModels): AcpModelOption[] {
  const rawModels: Array<{ modelId: string; name: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || (/^model\b/i.test(clean) && !clean.includes("\t"))) continue;
    const [idPart, ...rest] = clean.split("\t");
    const id = idPart?.trim();
    if (!id || /\s/.test(id)) continue;
    const name = rest.join("\t").trim() || id;
    rawModels.push({ modelId: id, name });
  }
  return parseAcpModelCatalog({ availableModels: rawModels }, undefined, limit);
}

/** Parses `opencode models --verbose` / `mimo models --verbose` output (`<provider>/<id>` + optional JSON block). */
export function parseOpencodeVerboseModelsOutput(raw: string, limit = ACP_DEFAULT_LIMITS.maxModels): AcpModelOption[] {
  const lines = raw.split(/\r?\n/);
  const out: AcpModelOption[] = [];
  const seen = new Set<string>();
  const isValidSlug = (s: string) => {
    const slash = s.indexOf("/");
    return slash > 0 && slash < s.length - 1 && !/\s/.test(s) && !s.startsWith("{");
  };
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    const head = (lines[i] ?? "").split(" — ")[0]?.trim() ?? "";
    if (!isValidSlug(head)) continue;
    let meta: Json | undefined;
    if (lines[i + 1]?.trimStart().startsWith("{")) {
      const start = i + 1;
      let end = start;
      while (end < lines.length) {
        const cur = (lines[end] ?? "").trimEnd();
        if (cur === "}" || (end === start && cur === "{}")) break;
        end++;
      }
      const block = lines.slice(start, end + 1).join("\n");
      i = end;
      try {
        meta = object(JSON.parse(block));
      } catch {
        meta = undefined;
      }
    }
    if (seen.has(head)) continue;
    seen.add(head);
    const name = string(meta?.name) ?? head;
    const variantsObj = object(meta?.variants);
    const variantKeys = Object.keys(variantsObj)
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    const caps = object(meta?.capabilities);
    const explicitNonReasoning = caps.reasoning === false || meta?.reasoning === false;
    const thinkingLevels = explicitNonReasoning ? [] : variantKeys.length > 0 ? variantKeys : undefined;
    out.push({
      id: head,
      label: name,
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      ...(explicitNonReasoning ? { reasoning: false } : {}),
    });
  }
  return out;
}

/** Parses `gemini models list -o json` CLI output into ACP model options. */
export function parseGeminiModelsJsonOutput(raw: string, limit = ACP_DEFAULT_LIMITS.maxModels): AcpModelOption[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : list(object(parsed).models);
  const out: AcpModelOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (out.length >= limit) break;
    const item = object(row);
    const id = string(item.modelId) ?? string(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = string(item.displayName) ?? string(item.name) ?? id;
    const description = string(item.description);
    out.push({ id, label, ...(description ? { description } : {}) });
  }
  return out;
}

/** Parses `omp models --json` CLI output into ACP model options (chat models only). */
export function parseOmpModelsJsonOutput(raw: string, limit = ACP_DEFAULT_LIMITS.maxModels): AcpModelOption[] {
  const trimmed = raw.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) return [];
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return [];
    }
  }
  const rows = list(object(parsed).models);
  const out: AcpModelOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (out.length >= limit) break;
    const item = object(row);
    if (typeof item.kind === "string" && item.kind !== "chat") continue;
    const provider = string(item.provider);
    const rawId = string(item.id);
    const id = string(item.selector) ?? (provider && rawId ? `${provider}/${rawId}` : rawId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = string(item.name) ?? id;
    const thinkingLevels =
      item.reasoning === false
        ? []
        : extractEffortValues(item.thinking) ?? extractEffortValues(object(item.thinking).efforts);
    out.push({
      id,
      label,
      ...(provider ? { description: provider } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      ...(item.reasoning === false ? { reasoning: false } : {}),
    });
  }
  return out;
}

/** Parses Cursor ACP `cursor/list_available_models` extension RPC response. */
export function parseCursorListAvailableModelsResult(raw: unknown, limit = ACP_DEFAULT_LIMITS.maxModels): AcpModelOption[] {
  const rows = list(object(raw).models);
  const out: AcpModelOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (out.length >= limit) break;
    const item = object(row);
    const id = string(item.value) ?? string(item.id) ?? string(item.modelId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = string(item.name) ?? string(item.label) ?? id;
    const description = string(item.description);
    const cfgOpts = list(item.configOptions).map(object);
    const thoughtOpt = cfgOpts.find((o) => o.category === "thought_level" || o.id === "thought_level" || o.id === "effort");
    const thinkingLevels = thoughtOpt
      ? flattenConfigOptionEntries(list(thoughtOpt.options))
          .map(({ raw: entry }) => {
            const r = object(entry);
            return (string(r.value) ?? string(r.id) ?? string(entry))?.trim().toLowerCase();
          })
          .filter((v): v is string => Boolean(v))
      : undefined;
    out.push({
      id,
      label,
      ...(description ? { description } : {}),
      ...(thinkingLevels?.length ? { thinkingLevels: [...new Set(thinkingLevels)] } : {}),
    });
  }
  return out;
}

/** Parses `cursor-agent models` / `cursor-agent --list-models` CLI output. */
export function parseCursorModelsTextOutput(raw: string, limit = ACP_DEFAULT_LIMITS.maxModels): AcpModelOption[] {
  const out: AcpModelOption[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    if (out.length >= limit) break;
    const clean = line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim();
    if (!clean || /^no models available/i.test(clean) || /^available models/i.test(clean)) continue;
    const match = /^(?:[*-]\s+)?([a-z0-9][a-z0-9._:/-]+)\s*(?:[-–—]\s*(.+))?$/i.exec(clean);
    const id = match?.[1]?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const tail = match?.[2]?.trim() ?? "";
    const isDefault = /\(default\)|\(current\)/i.test(tail);
    const label = tail.replace(/\s*\((?:default|current)\)\s*/gi, "").trim() || id;
    out.push({ id, label, ...(isDefault ? { isDefault: true } : {}) });
  }
  return out;
}

async function runCliCommandText(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  timeoutMs = ACP_CLI_MODEL_FALLBACK_TIMEOUT_MS,
): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), "pocket-models-"));
  try {
    return await new Promise<string>((resolveText) => {
      if (signal.aborted) return resolveText("");
      const child = execFile(
        bin,
        [...args],
        {
          env, cwd, killSignal: "SIGKILL",
          timeout: timeoutMs,
          maxBuffer: ACP_CLI_MODEL_FALLBACK_MAX_BYTES,
          windowsHide: true,
        },
        (_err, stdout) => {
          signal.removeEventListener("abort", onAbort);
          resolveText(typeof stdout === "string" ? stdout : "");
        },
      );
      const onAbort = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function probeCliModelsFallback(
  config: AcpHarnessConfig,
  bin: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  limit: number,
): Promise<AcpModelOption[]> {
  if (config.id === "antigravity") {
    const out = await runCliCommandText(bin, ["models"], env, signal);
    return parseAgyModelsOutput(out, limit);
  }
  if (config.id === "opencode" || config.id === "mimocode") {
    const out = await runCliCommandText(bin, ["models", "--verbose"], env, signal);
    const parsed = parseOpencodeVerboseModelsOutput(out, limit);
    if (parsed.length > 0) return parsed;
    const plain = await runCliCommandText(bin, ["models"], env, signal);
    return parseOpencodeVerboseModelsOutput(plain, limit);
  }
  if (config.id === "gemini") {
    const out = await runCliCommandText(bin, ["models", "list", "-o", "json"], env, signal);
    return parseGeminiModelsJsonOutput(out, limit);
  }
  if (config.id === "omp") {
    const out = await runCliCommandText(bin, ["models", "--json"], env, signal);
    return parseOmpModelsJsonOutput(out, limit);
  }
  if (config.id === "cursor") {
    const out = await runCliCommandText(bin, ["models"], env, signal);
    return parseCursorModelsTextOutput(out, limit);
  }
  if (config.id === "dsh") {
    const dshHome = env.DSH_HOME?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".dsh");
    const settingsPath = join(dshHome, "settings.yaml");
    if (existsSync(settingsPath)) {
      try {
        return parseDshSettingsYamlModels(readFileSync(settingsPath, "utf8"), limit);
      } catch {
        return [];
      }
    }
    return [];
  }
  if (config.id === "workbuddy" || config.id === "codebuddy") {
    const userHome = env.HOME || env.USERPROFILE || homedir();
    const dir =
      config.id === "workbuddy"
        ? env.WORKBUDDY_CONFIG_DIR?.trim() || env.CODEBUDDY_CONFIG_DIR?.trim() || join(userHome, ".workbuddy")
        : env.CODEBUDDY_CONFIG_DIR?.trim() || join(userHome, ".codebuddy");
    const modelsPath = join(dir, "models.json");
    if (existsSync(modelsPath)) {
      try {
        const parsed = parseBuddyModelsJson(readFileSync(modelsPath, "utf8"), limit);
        if (parsed.length > 0) return parsed;
      } catch {
        // A failed local lookup is not a live directory.
      }
    }
  }
  return [];
}

function toolStep(tool: Json): AcpToolStep {
  return extractAcpToolStepMeta(tool);
}

function withinProject(path: unknown, cwd: string): boolean {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) return false;
  try {
    // Resolve symlinks before `..`, including in the workspace itself. Unknown paths require consent.
    const target = realpathSync.native(isAbsolute(path) ? path : `${cwd}${sep}${path}`);
    const rel = relative(realpathSync.native(cwd), target);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch { return false; }
}

function safeTool(tool: Json, cwd: string): boolean {
  if (tool.kind !== "read" && tool.kind !== "search" && tool.kind !== "think") return false;
  if (!string(tool.toolCallId)) return false;
  if (tool.locations !== undefined && (!Array.isArray(tool.locations) ||
      !tool.locations.every((location) => withinProject(object(location).path, cwd)))) return false;
  const input = tool.rawInput;
  if (input === undefined || input === null) return true;
  if (typeof input !== "object" || Array.isArray(input)) return false;
  return Object.entries(object(input)).every(([key, value]) => {
    if (["file_path", "filePath", "path"].includes(key)) return withinProject(value, cwd);
    return ["query", "pattern", "offset", "limit", "line"].includes(key) && (typeof value === "string" || typeof value === "number");
  });
}

function isShellLikeTool(step: AcpToolStep, rawTool: Json): boolean {
  const kind = (step.kind ?? string(rawTool.kind) ?? "").trim().toLowerCase();
  if (kind === "execute" || kind === "command") return true;
  const toolName = (step.toolName ?? "").trim().toLowerCase();
  if (toolName && ACP_SHELL_TOOL_NAMES.has(toolName)) return true;
  const title = (step.title ?? string(rawTool.title) ?? "").trim();
  return /^(?:bash|sh|zsh|shell|exec|execute|run_command|terminal)\b/i.test(title);
}

function extractToolCommandText(step: AcpToolStep, rawTool: Json): string {
  const rawInput = object(rawTool.rawInput);
  for (const key of ["command", "cmd", "script"]) {
    const val = rawInput[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  if (typeof step.detail === "string" && step.detail.trim()) return step.detail.trim();
  const title = (step.title ?? string(rawTool.title) ?? "").trim();
  const inlineMatch = /^(?:bash|sh|zsh|shell|exec|execute|run_command|terminal)\s*[:(]\s*(.+?)\s*\)?$/i.exec(title);
  if (inlineMatch?.[1]) return inlineMatch[1].trim().replace(/^["']|["']$/g, "");
  return "";
}

/**
 * Deterministic per-turn tool-loop circuit breaker:
 * 1) Immediately breaks on degenerate no-op shell commands (`true` / `:`).
 * 2) Breaks when `>= ACP_IDENTICAL_TOOL_LOOP_LIMIT` (3) consecutive distinct invocations repeat
 *    the exact same `(toolName, detail)` signature (deduplicated per `toolCallId` so streaming
 *    `tool_call_update` frames for one call never false-positive).
 */
function checkAndTrackToolLoop(turn: Turn, step: AcpToolStep, rawTool: Json, isUpdate: boolean): boolean {
  const cmd = extractToolCommandText(step, rawTool);
  if (cmd && isShellLikeTool(step, rawTool) && ACP_NOOP_SHELL_COMMAND_RE.test(cmd)) {
    return true;
  }
  const normTool = (step.toolName || step.kind || string(rawTool.kind) || step.title || "").trim().toLowerCase();
  const normDetail = (cmd || step.detail || "").trim();
  if (!normTool && !normDetail) return false;
  const sig = `${normTool}\0${normDetail}`;

  if (step.toolCallId) {
    const prevSig = turn.countedToolCallSigs.get(step.toolCallId);
    if (prevSig !== undefined) {
      // Refine stored signature if initial `tool_call` omitted detail and `tool_call_update` supplies it,
      // without double-counting the same invocation.
      if (prevSig.endsWith("\0") && normDetail) {
        turn.countedToolCallSigs.set(step.toolCallId, sig);
        if (turn.lastToolLoopSig === prevSig) {
          turn.lastToolLoopSig = sig;
        }
      }
      return false;
    }
    turn.countedToolCallSigs.set(step.toolCallId, sig);
  } else if (isUpdate) {
    return false;
  }

  if (sig === turn.lastToolLoopSig) {
    turn.identicalToolLoopStreak += 1;
  } else {
    turn.lastToolLoopSig = sig;
    turn.identicalToolLoopStreak = 1;
  }
  return turn.identicalToolLoopStreak >= ACP_IDENTICAL_TOOL_LOOP_LIMIT;
}

interface Turn {
  id: string;
  request: AcpPromptRequest;
  signal: AbortSignal;
  notify: (event: Pick<AcpStatus, "type" | "tool" | "update">) => void;
  text: string;
  bytes: number;
  steps: string[];
  toolStepsById: Map<string, AcpToolStep>;
  recordedStepIds: Set<string>;
  countedToolCallSigs: Map<string, string>;
  lastToolLoopSig: string;
  identicalToolLoopStreak: number;
  loopBroken: boolean;
  unsafeToRetry: boolean;
  permission?: AcpToolStep;
  firstToken?: NodeJS.Timeout;
}

class AcpSession {
  readonly wire: AcpWire;
  readonly harness: AcpHarnessId;
  readonly cwd: string;
  sessionId?: string;
  capabilities: Json = {};
  version?: string;
  model?: string;
  private defaultModel?: string;
  private defaultEffort?: string;
  private system?: string;
  private inlineSystemPromptHash?: string;
  private inlineSystemPromptSent = false;
  private readonly cliInjectedSystem?: string;
  private readonly cliPinnedModel?: string;
  private readonly cliPinnedEffort?: string;
  private readonly isBuiltinBridge: boolean;
  private readonly nativeToolsDisabled: boolean;
  private readonly launchCleanup?: () => void;
  private appliedEffort?: string;
  // Legacy peers acknowledge writes with {}. Keep that request separate from
  // actual readback, including on a reused session and when clearing overrides.
  private pendingModel?: string;
  get requestedOrObservedModel() { return this.pendingModel ?? this.model; }
  usedEffort?: string;
  selectionWarning?: string;
  private closing?: Promise<void>;
  private config: Json[] = [];
  private models: Json = {};
  private modes = false;
  private configRevision = 0;
  private writingConfig = false;
  private pushedConfigDuringWrite?: Json[];
  private confirmedConfig?: ConfirmedAcpConfig;
  private earlyConfig?: { id: string; options: Json[] };
  private turn?: Turn;
  private loadingReplay = false;
  loadReplayBytes = 0;
  loadReplayImages = 0;

  constructor(
    config: AcpHarnessConfig,
    cwd: string,
    wire: AcpWire,
    cliInjectedSystem?: string,
    cliPinnedModel?: string,
    cliPinnedEffort?: string,
    launchCleanup?: () => void,
    isBuiltinBridge = false,
    nativeToolsDisabled = false,
  ) {
    this.wire = wire;
    this.harness = config.id;
    this.cwd = cwd;
    this.cliInjectedSystem = cliInjectedSystem;
    this.cliPinnedModel = cliPinnedModel;
    this.cliPinnedEffort = cliPinnedEffort;
    this.launchCleanup = launchCleanup;
    this.isBuiltinBridge = isBuiltinBridge;
    this.nativeToolsDisabled = nativeToolsDisabled;
    this.wire.onEvent = (method, params, id) => this.event(method, params, id);
  }

  get canLoad() { return this.capabilities.loadSession === true; }
  get canResume() { return this.supports("resume"); }
  get closed() { return !!this.closing || this.wire.dead; }
  needsEffortResetRestart(effort?: string) {
    if (this.appliedEffort === undefined) return false;
    const reqEffort = effort?.trim() || "";
    if (reqEffort) return false;
    if (this.isBuiltinBridge) return false;
    const effortOpt = this.thoughtOption;
    if (!effortOpt) return false;
    const resetVal = resolveAcpEffortConfigValue(effortOpt, "") ?? this.defaultEffort;
    return !resetVal;
  }
  needsCliModelChange(model?: string, effort?: string) {
    if (this.harness !== "dsh") return false;
    const requestedModel = model?.trim() || undefined;
    const requestedEffort = effort?.trim() || undefined;
    return requestedModel !== this.cliPinnedModel || requestedEffort !== this.cliPinnedEffort;
  }
  needsNativeToolsChange(disableNativeTools?: boolean) {
    return Boolean(disableNativeTools) !== this.nativeToolsDisabled;
  }
  needsSystemChange(system?: string) {
    const canInject =
      this.supports("systemPrompt") ||
      this.cliInjectedSystem !== undefined ||
      ((this.harness === "omp" || this.harness === "workbuddy" || this.harness === "codebuddy") &&
        Boolean(system?.trim()));
    return canInject && this.system !== system;
  }
  get thoughtOption() { return this.option("thought_level", "reasoning_effort", "effort", "thinking"); }
  get hasThoughtOption() { return Boolean(this.thoughtOption); }
  get hasConfigOptions() { return this.config.length > 0; }
  get catalog() {
    const thoughtOption = this.thoughtOption;
    return modelList(
      this.models,
      this.option("model"),
      this.wire.limits.maxModels,
      thoughtOption,
      { hasConfigOptionsWithoutThought: this.config.length > 0 && !thoughtOption },
    );
  }
  // currentModelId can outlive login. Never turn an explicitly empty
  // inventory into a one-entry directory by re-adding the stale selection.
  get emptyInventory() {
    const entries = this.models.availableModels ?? this.models.models;
    // The built-in adapter can run its implicit default without a picker.
    if (this.isBuiltinBridge && this.models.currentModelId === "default") return false;
    return Array.isArray(entries) && !entries.length && !list(this.option("model")?.options).length;
  }
  get canSelect() { return !!this.option("model") || !!this.models.availableModels || this.capabilities.modelSelection === true; }
  get supportsImages() { return object(this.capabilities.promptCapabilities).image === true; }
  supports(name: string) {
    const value = object(this.capabilities.sessionCapabilities)[name];
    return value === true || (value !== null && typeof value === "object" && !Array.isArray(value));
  }

  private option(...names: string[]) {
    return this.config.find((opt) => names.includes(String(opt.category)) || names.includes(String(opt.id)));
  }
  private apply(data: Json, revision: number) {
    const models = data.models ?? object(data._meta).modelState;
    if (models) this.models = Array.isArray(models) ? { availableModels: models } : object(models);
    if (data.modes) this.modes = true;
    // A config_option_update received during a write supersedes the response to that write.
    if (revision === this.configRevision && Array.isArray(data.configOptions)) this.config = data.configOptions.map(object);
  }

  async initialize(signal: AbortSignal, timeoutMs?: number) {
    const init = await this.wire.call("initialize", {
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "herdr-pocket", version: "1" },
    }, signal, timeoutMs);
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new Failure("protocol_error");
    this.capabilities = object(init.agentCapabilities);
    this.version = string(object(init.agentInfo).version);
    this.apply(init, this.configRevision);
  }

  async probeCursorModels(signal: AbortSignal, timeoutMs?: number): Promise<AcpModelOption[] | null> {
    try {
      const res = await this.wire.call("cursor/list_available_models", {}, signal, timeoutMs);
      const parsed = parseCursorListAvailableModelsResult(res, this.wire.limits.maxModels);
      return parsed.length > 0 ? parsed : null;
    } catch (err) {
      if (catalogFailure(err, true)) throw err;
      return null;
    }
  }

  async open(signal: AbortSignal, sessionId?: string, system?: string, timeoutMs?: number) {
    const useWireSystem = this.supports("systemPrompt");
    this.system = useWireSystem ? system : this.cliInjectedSystem;
    const systemPrompt = useWireSystem && this.system ? { mode: "append", content: [{ type: "text", text: this.system }] } : undefined;
    const params = { cwd: this.cwd, mcpServers: [], sessionId, systemPrompt };
    const revision = this.configRevision;
    let data: Json;
    if (sessionId !== undefined) {
      if (!string(sessionId)) throw new Failure("invalid_request");
      if (!this.canLoad && !this.canResume) throw resumeFailure("capabilities", "unsupported");
      let method: "session/load" | "session/resume" = this.canLoad ? "session/load" : "session/resume";
      this.loadingReplay = true;
      this.loadReplayBytes = 0;
      this.loadReplayImages = 0;
      try {
        try {
          data = await this.wire.call(method, params, signal, timeoutMs);
        } catch (error) {
          if (method !== "session/load" || !(error instanceof Failure) ||
              error.resume?.issue !== "unsupported" || !this.canResume) throw error;
          method = "session/resume";
          data = await this.wire.call(method, params, signal, timeoutMs);
        }
      } finally {
        this.loadingReplay = false;
      }
      if (data.sessionId !== undefined && data.sessionId !== sessionId) throw resumeFailure(method, "different_session");
      this.sessionId = sessionId;
    } else {
      this.loadReplayBytes = 0;
      this.loadReplayImages = 0;
      data = await this.wire.call("session/new", params, signal, timeoutMs);
      this.sessionId = string(data.sessionId);
      if (!this.sessionId) throw new Failure("protocol_error");
    }
    this.apply(data, revision);
    if (this.earlyConfig?.id === this.sessionId) this.config = this.earlyConfig.options;
    this.earlyConfig = undefined;
    this.model = string(this.option("model")?.currentValue) ?? string(this.models.currentModelId);
    this.defaultModel = this.model;
    this.defaultEffort = string(this.thoughtOption?.currentValue);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      if (this.sessionId && this.supports("close") && !this.wire.dead && !this.wire.pending) {
        await this.wire.call("session/close", { sessionId: this.sessionId }, new AbortController().signal,
          this.wire.limits.shutdownGraceMs).catch(() => {});
      }
      await this.wire.close();
      this.launchCleanup?.();
    })();
    return this.closing;
  }

  async configure(request: AcpSessionRequest, signal: AbortSignal) {
    const sessionId = this.sessionId!;
    this.usedEffort = this.selectionWarning = undefined;
    const warn = (message: string) => {
      this.selectionWarning = this.selectionWarning ? this.selectionWarning + "；" + message : message;
    };
    const write = async (method: string, params: Json, expect: AcpConfigWriteExpect = { kind: "other" }) => {
      const prevModel = this.requestedOrObservedModel, prevEffort = string(this.thoughtOption?.currentValue);
      this.pushedConfigDuringWrite = undefined;
      this.writingConfig = true;
      let result: Json;
      try { result = await this.wire.call(method, { sessionId, ...params }, signal); } finally { this.writingConfig = false; }
      const pushed = this.pushedConfigDuringWrite;
      this.pushedConfigDuringWrite = undefined;
      const receipt = resolveConfigWriteReceipt({ result, pushedDuringCall: pushed, expect });
      this.apply({ ...result, configOptions: undefined }, this.configRevision);
      if (receipt.winningOptions !== undefined) this.config = receipt.winningOptions;
      if (receipt.authoritativeConfirmed) {
        this.confirmedConfig = { model: receipt.model ?? this.requestedOrObservedModel, effort: receipt.effort ?? prevEffort, previousModel: prevModel, previousEffort: prevEffort, defaultModel: this.defaultModel, defaultEffort: this.defaultEffort, confirmedAtMs: Date.now() };
      }
      return receipt;
    };
    const set = (configId: string, value: string | boolean, expect: AcpConfigWriteExpect = { kind: "other" }) =>
      write("session/set_config_option", { configId, value, ...(typeof value === "boolean" ? { type: "boolean" } : {}) }, expect);
    const choices = (opt?: Json) => flattenConfigOptionEntries(list(opt?.options))
      .map(({ raw }) => string(object(raw).value) ?? string(object(raw).id) ?? string(raw)).filter((v): v is string => !!v);
    const options = choices(this.option("model"));
    let model = request.model === undefined || request.model === "" ? this.defaultModel : string(request.model);
    const effort = request.effort?.trim().toLowerCase() || "";
    const variant = model && effort && !this.thoughtOption
      ? options.find(id => id === model + "/" + effort || id === model + "-" + effort) : undefined;
    if (variant) model = variant;
    if (model && this.requestedOrObservedModel !== model) {
      const previous = this.requestedOrObservedModel, id = string(this.option("model")?.id);
      const modelExpect: AcpConfigWriteExpect = { kind: "model", value: model };
      const legacy = () => write("session/set_model", { modelId: model }, modelExpect);
      let receipt: Awaited<ReturnType<typeof write>>;
      try {
        receipt = await (id ? set(id, model, modelExpect) : legacy());
      } catch (err) {
        if (!(err instanceof Failure) || err.code !== METHOD_NOT_FOUND) throw err;
        receipt = await (id ? legacy() : set("model", model, modelExpect));
      }
      const selected = receipt.model;
      if (selected && selected !== model && (selected === previous || options.includes(model) || /[/:]/.test(model))) {
        this.pendingModel = undefined;
        this.model = selected;
        throw new Failure("model_unavailable", undefined, undefined, undefined, "configure_model_mismatch");
      }
      if (!selected && !receipt.ackOnly) throw new Failure("model_unavailable", undefined, undefined, undefined, "configure_model_mismatch");
      this.pendingModel = receipt.ackOnly ? model : undefined;
      if (selected) this.model = selected;
      if (selected && selected !== model) warn("适配器已将别名解析为实际模型");
    }
    const opt = this.thoughtOption;
    const applyEffort = async (value: string) => {
      const expected = this.requestedOrObservedModel;
      if (this.appliedEffort && !this.pendingModel && value && this.appliedEffort.toLowerCase() === value.toLowerCase() && string(opt?.currentValue)?.toLowerCase() === value.toLowerCase()) {
        this.usedEffort = string(opt?.currentValue); return;
      }
      const receipt = await set(string(opt?.id) ?? "reasoning_effort", value, { kind: "effort", value, expectedModel: expected });
      if (receipt.model && expected && receipt.model !== expected) throw new Failure("model_unavailable", undefined, undefined, undefined, "configure_model_mismatch");
      this.appliedEffort = value || undefined;
      if (receipt.effort && receipt.effort.toLowerCase() !== value.toLowerCase()) throw new Failure("model_unavailable", undefined, undefined, undefined, "configure_effort_mismatch");
      if (!receipt.effort && value && !receipt.ackOnly) throw new Failure("model_unavailable", undefined, undefined, undefined, "configure_effort_mismatch");
      if (receipt.ackOnly) warn("适配器未回报实际思考等级");
      if (receipt.model && this.pendingModel === receipt.model) { this.model = receipt.model; this.pendingModel = undefined; }
      this.usedEffort = receipt.effort;
    };
    if (effort && variant) {
      if (this.model === variant && !this.pendingModel) this.usedEffort = effort;
      else warn("适配器未回报实际思考等级");
    } else if (effort && (opt || !this.config.length)) {
      const levels = choices(opt);
      const resolved = snapReasoningLevel(effort, levels) ?? resolveAcpEffortConfigValue(opt, effort);
      const off = /^(?:off|none|disabled)$/i;
      // Older select-only peers clamp to their highest advertised effort.
      // Preserve this legacy request only after an opaque model ACK; do not
      // silently enable persistent or turn an explicit opt-out into reasoning.
      const legacyClamp = this.pendingModel && effort === "persistent" && resolved &&
        levels.includes(resolved) && /^(?:minimal|low|medium|high|xhigh|max|ultra)$/i.test(resolved);
      if (!resolved || off.test(effort) !== off.test(resolved) ||
          (!legacyClamp && (effort === "persistent") !== (resolved.toLowerCase() === "persistent"))) throw new Failure("model_unavailable");
      try {
        await applyEffort(resolved);
        if (resolved.toLowerCase() !== effort) warn(legacyClamp
          ? "不支持持续模式，已调整为 " + resolved + " 请求" : "已按适配器支持的思考等级调整");
      } catch (err) {
        if (!(err instanceof Failure) || (err.code !== METHOD_NOT_FOUND && err.code !== INVALID_PARAMS)) throw err;
        if (opt) throw new Failure("model_unavailable");
        warn("适配器不支持指定思考等级");
      }
    } else if (effort) {
      warn("当前模型不支持指定思考等级");
    } else if (this.appliedEffort !== undefined && opt) {
      const reset = this.isBuiltinBridge ? "" : resolveAcpEffortConfigValue(opt, "") ?? this.defaultEffort;
      if (reset === undefined) throw new Failure("model_unavailable");
      await applyEffort(reset);
      this.appliedEffort = undefined;
    }
    if (request.mode) {
      const mode = string(this.option("mode")?.id);
      if (mode || !this.modes) await set(mode ?? "mode", request.mode);
      else await this.wire.call("session/set_mode", { sessionId, modeId: request.mode }, signal);
    }
    for (const [id, value] of Object.entries(request.configOptions ?? {})) await set(id, value);
    if (this.pendingModel) warn("适配器未回报实际模型");
  }

  private event(method: string, params: Json, id?: number | string) {
    const matches = this.sessionId !== undefined && this.sessionId === params.sessionId;
    const tag = object(params._meta)[TURN_META];
    const current = tag === undefined || tag === this.turn?.id;
    const turn = matches && current && this.wire.pending?.method === "session/prompt" ? this.turn : undefined;
    if (id !== undefined) {
      if (method !== "session/request_permission") {
        this.wire.send({ id, error: { code: METHOD_NOT_FOUND, message: "Unsupported client method" } });
        return;
      }
      const tool = object(params.toolCall);
      const rawOptions = list(params.options).map(object);
      const permOptions: AcpPermissionOption[] = rawOptions.flatMap((v) => {
        const optId = string(v.optionId);
        if (!optId) return [];
        return [{ optionId: optId, kind: string(v.kind), name: string(v.name) }];
      });
      const locations = list(tool.locations)
        .map((loc) => string(object(loc).path))
        .filter((p): p is string => Boolean(p));
      if (this.nativeToolsDisabled || shouldIsolateNativeToolsForHarness(this.harness, turn?.request.disableNativeTools)) {
        const rejectOpt = permOptions.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
        this.wire.send({
          id,
          result: {
            outcome: rejectOpt
              ? { outcome: "selected", optionId: rejectOpt.optionId }
              : { outcome: "cancelled" },
          },
        });
        if (turn && !turn.loopBroken) {
          const deniedStep = toolStep(tool);
          if (checkAndTrackToolLoop(turn, deniedStep, tool, false)) {
            turn.loopBroken = true;
            this.wire.interrupt("tool_loop", this.sessionId);
          }
        }
        return;
      }
      const allowOnce = rawOptions.find((v) => v.kind === "allow_once");
      const autoOptionId =
        turn?.request.permissionMode === "auto" && safeTool(tool, this.cwd)
          ? string(allowOnce?.optionId)
          : turn?.request.permissionMode === "full" &&
              !isDangerousToolForFullAuto(
                {
                  kind: string(tool.kind),
                  title: string(tool.title),
                  rawInput: tool.rawInput,
                  locations,
                  cwd: this.cwd,
                },
                { cwd: this.cwd },
              ).dangerous
            ? pickAutoAllowOptionId(permOptions)
            : undefined;
      if (autoOptionId) {
        this.wire.send({ id, result: { outcome: { outcome: "selected", optionId: autoOptionId } } });
        return;
      }
      const step = toolStep(tool);
      const handler = turn?.request.onPermissionRequest;
      if (turn && handler && this.sessionId) {
        const validIds = new Set(permOptions.map((o) => o.optionId));
        const turnSignal = turn.signal;
        const reqEvent: AcpPermissionRequestEvent = {
          tool: step,
          options: permOptions,
          sessionId: this.sessionId,
          signal: turnSignal,
          cwd: this.cwd,
          ...(tool.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
          ...(locations.length > 0 ? { locations } : {}),
        };
        let notifiedPermissionRequired = false;
        let clearedFirstTokenForInteractiveWait = false;
        const markPermissionRequired = () => {
          if (notifiedPermissionRequired || turnSignal.aborted || this.wire.dead || this.turn !== turn) return;
          notifiedPermissionRequired = true;
          turn.permission = step;
          turn.notify({ type: "permission_required", tool: step });
          clearTimeout(turn.firstToken);
          clearedFirstTokenForInteractiveWait = true;
        };
        const applyDecision = (decision: AcpPermissionDecision) => {
          if (turnSignal.aborted || this.wire.dead || this.turn !== turn) return;
          if (decision.outcome === "selected" && validIds.has(decision.optionId)) {
            if (turn.permission === step) turn.permission = undefined;
            if (clearedFirstTokenForInteractiveWait && turn.bytes === 0 && turn.steps.length === 0) {
              turn.firstToken = setTimeout(
                () => this.wire.interrupt("first_token_timeout", this.sessionId),
                timerMs(turn.request.firstTokenTimeoutMs, this.wire.limits.firstTokenTimeoutMs),
              );
            }
            this.wire.send({ id, result: { outcome: { outcome: "selected", optionId: decision.optionId } } });
            return;
          }
          markPermissionRequired();
          this.wire.send({ id, result: { outcome: { outcome: "cancelled" } } });
          this.wire.interrupt("permission_required", this.sessionId);
        };
        const rejectDecision = () => {
          if (turnSignal.aborted || this.wire.dead || this.turn !== turn) return;
          markPermissionRequired();
          this.wire.send({ id, result: { outcome: { outcome: "cancelled" } } });
          this.wire.interrupt("permission_required", this.sessionId);
        };

        let resultOrPromise: AcpPermissionDecision | Promise<AcpPermissionDecision>;
        try {
          resultOrPromise = handler(reqEvent);
        } catch {
          rejectDecision();
          return;
        }
        // Fast synchronous policy evaluation (e.g. hostd's evaluateAssistantToolPermission)
        // resolves immediately with zero spurious `permission_required` events and keeps `firstToken` armed.
        if (resultOrPromise && typeof (resultOrPromise as Promise<AcpPermissionDecision>).then !== "function") {
          applyDecision(resultOrPromise as AcpPermissionDecision);
          return;
        }

        let settled = false;
        const interactiveNotifyTimer = setTimeout(() => {
          if (!settled) markPermissionRequired();
        }, ACP_INTERACTIVE_PERMISSION_NOTIFY_DELAY_MS);
        interactiveNotifyTimer.unref();

        const onAbort = () => {
          settled = true;
          clearTimeout(interactiveNotifyTimer);
          if (!this.wire.dead) this.wire.send({ id, result: { outcome: { outcome: "cancelled" } } });
        };
        turnSignal.addEventListener("abort", onAbort, { once: true });
        void Promise.resolve(resultOrPromise)
          .then(
            (decision) => {
              settled = true;
              clearTimeout(interactiveNotifyTimer);
              applyDecision(decision);
            },
            () => {
              settled = true;
              clearTimeout(interactiveNotifyTimer);
              rejectDecision();
            },
          )
          .finally(() => {
            clearTimeout(interactiveNotifyTimer);
            turnSignal.removeEventListener("abort", onAbort);
          });
        return;
      }
      this.wire.send({ id, result: { outcome: { outcome: "cancelled" } } });
      if (turn) {
        turn.permission = step;
        turn.notify({ type: "permission_required", tool: step });
        this.wire.interrupt("permission_required", this.sessionId);
      }
      return;
    }
    if (method !== "session/update" || !current) return;
    const update = object(params.update);
    const kind = string(update.sessionUpdate);
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      const options = update.configOptions.map(object);
      if (matches) {
        this.configRevision++;
        if (this.writingConfig) this.pushedConfigDuringWrite = options;
        else if (!shouldIgnoreStaleConfigPush(options, this.confirmedConfig, Date.now())) {
          this.config = options;
          const selected = string(this.option("model")?.currentValue);
          if (selected) { this.model = selected; this.pendingModel = undefined; }
        }
      } else if (!this.sessionId && typeof params.sessionId === "string") {
        this.earlyConfig = { id: params.sessionId, options };
      }
    }
    // Track replay volume during session/load so legacy multi-MB transcripts without prior
    // telemetry are detected immediately and rotated to a fresh session.
    if (this.loadingReplay && !turn) {
      try {
        this.loadReplayBytes += Buffer.byteLength(JSON.stringify(update), "utf8");
      } catch {
        // ignore unserializable payloads
      }
      const rawContent = update.content;
      if (Array.isArray(rawContent)) {
        for (const item of rawContent) {
          if (object(item).type === "image") this.loadReplayImages += 1;
        }
      } else if (object(rawContent).type === "image") {
        this.loadReplayImages += 1;
      }
      return;
    }
    // History replay during load, foreign sessions and post-response updates are not new output.
    if (!turn || !kind) return;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = object(update.content);
      if (content.type !== "text" || typeof content.text !== "string" || !content.text) return;
      clearTimeout(turn.firstToken);
      turn.bytes += Buffer.byteLength(content.text);
      if (turn.bytes > this.wire.limits.maxOutputBytes) return this.wire.interrupt("output_limit", this.sessionId);
      if (kind === "agent_thought_chunk") turn.request.onReasoning?.(content.text);
      else {
        turn.unsafeToRetry = true;
        turn.text += content.text;
        turn.request.onDelta?.(content.text);
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      clearTimeout(turn.firstToken);
      if (!safeTool(update, this.cwd)) turn.unsafeToRetry = true;
      const incoming = toolStep(update);
      const stepId = incoming.toolCallId;
      const step = mergeAcpToolStep(stepId ? turn.toolStepsById.get(stepId) : undefined, incoming);
      if (stepId) {
        turn.toolStepsById.set(stepId, step);
      }
      const stepLabel =
        step.title && step.detail && !step.title.includes(step.detail)
          ? `${step.title}: ${step.detail}`
          : (step.title ?? step.toolName);
      if (stepLabel && (!stepId || !turn.recordedStepIds.has(stepId)) && turn.steps.length < this.wire.limits.maxSteps) {
        turn.bytes += Buffer.byteLength(stepLabel);
        if (turn.bytes > this.wire.limits.maxOutputBytes) return this.wire.interrupt("output_limit", this.sessionId);
        turn.steps.push(stepLabel);
        if (stepId) turn.recordedStepIds.add(stepId);
      }
      turn.request.onToolStep?.(step);
      if (!turn.loopBroken && checkAndTrackToolLoop(turn, step, update, kind === "tool_call_update")) {
        turn.loopBroken = true;
        this.wire.interrupt("tool_loop", this.sessionId);
        return;
      }
    } else turn.notify({ type: "update", update: kind });
  }

  async prompt(turn: Turn, signal: AbortSignal) {
    const { request } = turn;
    await this.wire.fence(this.sessionId!, signal);
    turn.signal = signal;
    this.turn = turn;
    const { limits } = this.wire;
    const prompt: Json[] = [];
    let pendingInlineSystemHash: string | undefined;
    if (request.system && !this.system) {
      const nextSystemHash = createHash("sha256").update(request.system).digest("hex");
      if (this.inlineSystemPromptSent && this.inlineSystemPromptHash === nextSystemHash) {
        prompt.push({ type: "text", text: INLINE_SYSTEM_PROMPT_REMINDER });
      } else {
        prompt.push({ type: "text", text: request.system });
        pendingInlineSystemHash = nextSystemHash;
      }
    }
    const validImages = (request.images ?? []).filter(
      (img) => img && typeof img.mimeType === "string" && /^image\/[a-z0-9.+-]+$/i.test(img.mimeType.trim()) && typeof img.data === "string" && img.data.trim().length > 0,
    );
    if (validImages.length > 0 && this.supportsImages) {
      for (const img of validImages) {
        prompt.push({ type: "image", mimeType: img.mimeType.trim().toLowerCase(), data: img.data.trim() });
      }
    }
    const imageNote = validImages.length > 0 && !this.supportsImages
      ? `\n[当前本地智能体未声明原生图片输入能力，已忽略 ${validImages.length} 张附件截图]`
      : "";
    prompt.push({ type: "text", text: `${request.prompt}${imageNote}` });
    turn.firstToken = setTimeout(() => this.wire.interrupt("first_token_timeout", this.sessionId),
      timerMs(request.firstTokenTimeoutMs, limits.firstTokenTimeoutMs));
    try {
      const response = await this.wire.call("session/prompt", { sessionId: this.sessionId, prompt, _meta: { [TURN_META]: turn.id } }, signal,
        timerMs(request.timeoutMs, limits.timeoutMs));
      const reason = string(response.stopReason);
      if (!reason) throw new Failure("protocol_error");
      if (reason === "cancelled") throw new Failure("cancelled");
      if (pendingInlineSystemHash !== undefined) {
        this.inlineSystemPromptHash = pendingInlineSystemHash;
        this.inlineSystemPromptSent = true;
      }
      return reason;
    } finally {
      clearTimeout(turn.firstToken);
      this.turn = undefined;
    }
  }
}

interface Slot {
  session?: AcpSession;
  controller?: AbortController;
  key?: string;
  timer?: NodeJS.Timeout;
  lastUsedSeq: number;
}
interface Job {
  key: string;
  sessionKey?: string;
  launch: (slot: Slot, evicted?: Slot) => void;
  cancel: () => void;
}
interface ProbeJob {
  launch: () => void;
  cancel: () => void;
}
interface ProbeOptions {
  cwd?: string;
  refresh?: boolean;
  /** Serve stale cached catalog immediately while triggering a single-flight background refresh. */
  staleWhileRevalidate?: boolean;
  /** On a completely cold cache, return fast binary-presence discovery immediately while probing full models in the background. */
  fastScan?: boolean;
  /** When set alongside `fastScan`, only take the instant return path when non-empty disk-cached models exist. */
  fastScanDiskModelsOnly?: boolean;
}
interface Candidate extends AcpFallbackCandidate { harness: AcpHarnessId }
function savedKey({ cwd, sessionKey, harness }: Omit<AcpSavedSession, "sessionId">) {
  return JSON.stringify([cwd, sessionKey, harness]);
}
function candidateKey(candidate: Candidate) { return JSON.stringify([candidate.harness, candidate.model ?? ""]); }
function ordered(request: AcpPromptRequest): Candidate[] {
  const { harness, model, effort } = request;
  const result = new Map<string, Candidate>();
  for (const item of [{ harness, model, effort }, ...(request.fallbacks ?? [])]) {
    const target = item.harness ?? harness;
    const candidate = { harness: target, model: item.model ?? (item.effort && target === harness ? model : undefined), effort: item.effort };
    const key = JSON.stringify([target, candidate.model, candidate.effort]);
    if (!result.has(key)) result.set(key, candidate);
  }
  return [...result.values()];
}

/** A slot owns at most one live adapter. The logical conversation stays locked across failover. */
export class AcpAssistantRunner {
  private readonly deps: AcpRunnerDeps;
  private readonly limits: Limits;
  private readonly now: () => number;
  private readonly adapters = new Map<string, AcpHarnessConfig>();
  private readonly slots = new Map<string, Slot>();
  private readonly waiting: Job[] = [];
  private readonly running = new Set<Promise<void>>();
  private slotSeq = 0;
  private probeActive = 0;
  private readonly probeWaiting: ProbeJob[] = [];
  private readonly probeRunning = new Set<Promise<void>>();
  private readonly probeControllers = new Set<AbortController>();
  private readonly sessions = new Map<string, AcpSavedSession>();
  private readonly missingSessions = new AcpMissingSessionTracker();
  private readonly cooling = new Map<string, { reason: AcpFailureReason; cooldownUntil: number }>();
  private readonly probes = new Map<string, Promise<AcpHarnessInfo>>();
  private readonly catalog = new Map<string, { info: AcpHarnessInfo; expires: number }>();
  private readonly absorbedCatalog = new Map<string, { info: AcpHarnessInfo; updatedAt: number }>();
  private readonly absorbedByHarness = new Map<string, { info: AcpHarnessInfo; updatedAt: number }>();
  private readonly probeThrottle = new Map<string, AcpProbeThrottleState>();
  private readonly authority = new AcpCatalogAuthority(this.catalog, this.absorbedCatalog, this.absorbedByHarness);
  private readonly catalogListeners = new Set<(info: AcpHarnessInfo) => void>();
  private closing?: Promise<void>;

  constructor(deps: AcpRunnerDeps = {}) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.limits = {
      ...ACP_DEFAULT_LIMITS,
      ...deps.limits,
      maxProbeConcurrency: deps.limits?.maxProbeConcurrency ?? resolveDefaultProbeConcurrency(),
    };
    for (const [key, value] of Object.entries(this.limits)) {
      const min = ["maxQueue", "maxProbeQueue", "cooldownMs", "catalogTtlMs", "idleMs", "failedProbeTtlMs", "transientProbeTtlMs", "autoReprobeIntervalMs", "probeFailureBackoffBaseMs", "probeFailureBackoffMaxMs"].includes(key) ? 0 : 1;
      if (!Number.isSafeInteger(value) || value < min || value > MAX_TIMER_MS) throw new Failure("invalid_request");
    }
    for (const config of [...(deps.harnesses ?? ACP_HARNESSES), ...(deps.customHarnesses ?? [])]) {
      this.adapters.set(config.id, { ...config, args: [...(config.args ?? [])] });
    }
    if (deps.sessions?.length) this.restoreSessions(deps.sessions);
  }

  /** Restores previously persisted session IDs into the runner lookup map without spawning processes. */
  restoreSessions(sessions: readonly AcpSavedSession[]): number {
    let count = 0;
    for (const saved of sessions) {
      if (!string(saved.sessionId) || !string(saved.sessionKey) || !isAbsolute(saved.cwd)) throw new Failure("invalid_request");
      remember(this.sessions, savedKey(saved), { ...saved }, this.limits.maxCacheEntries);
      count += 1;
    }
    return count;
  }

  /** Persist the returned mapping in host-owned storage, never the process or its environment. */
  snapshotSessions(): AcpSavedSession[] { return [...this.sessions.values()].map((entry) => ({ ...entry })); }

  private schedule<T>(key: string, signal: AbortSignal | undefined, work: (slot: Slot, signal: AbortSignal) => Promise<T>, sessionKey?: string): Promise<T> {
    if (this.closing) return Promise.reject(new Failure("closed"));
    if (signal?.aborted) return Promise.reject(new Failure("cancelled"));
    if (this.waiting.length >= this.limits.maxQueue && !this.available(key)) return Promise.reject(new Failure("queue_full"));
    return new Promise((done, reject) => {
      const job: Job = {
        key,
        sessionKey,
        cancel: () => {
          const index = this.waiting.indexOf(job);
          if (index >= 0) this.waiting.splice(index, 1);
          signal?.removeEventListener("abort", job.cancel);
          reject(new Failure(this.closing ? "closed" : "cancelled"));
        },
        launch: (slot, evicted) => {
          signal?.removeEventListener("abort", job.cancel);
          const controller = new AbortController();
          slot.controller = controller;
          slot.key = sessionKey;
          slot.lastUsedSeq = ++this.slotSeq;
          const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
          const task = Promise.resolve().then(async () => {
            await evicted?.session?.close();
            if (combined.aborted) throw new Failure("cancelled");
            return work(slot, combined);
          }).then(done, reject).finally(() => {
            this.running.delete(task);
            delete slot.controller;
            delete slot.key;
            slot.lastUsedSeq = ++this.slotSeq;
            if (this.closing) return;
            if (!slot.session) this.slots.delete(key);
            else {
              // Keep a closing slot reserved until its process has actually been reaped.
              slot.timer = setTimeout(() => {
                const session = slot.session!;
                void session.close().then(() => {
                  if (this.slots.get(key) === slot && slot.session === session && !slot.controller) this.slots.delete(key);
                });
              }, this.limits.idleMs);
              slot.timer.unref();
            }
            this.drain();
          });
          this.running.add(task);
        },
      };
      signal?.addEventListener("abort", job.cancel, { once: true });
      this.waiting.push(job);
      this.drain();
    });
  }

  private available(key: string) {
    if (this.slots.has(key)) return !this.slots.get(key)?.controller;
    return this.slots.size < this.limits.maxSessions || [...this.slots.values()].some((slot) => !slot.controller);
  }

  private drain() {
    while (!this.closing && this.waiting.length) {
      // A hot conversation must not block unrelated work queued after it.
      const index = this.waiting.findIndex((job) => this.available(job.key));
      if (index < 0) return;
      const job = this.waiting.splice(index, 1)[0]!;
      const slot = this.slots.get(job.key) ?? { lastUsedSeq: 0 };
      let evicted: Slot | undefined;
      this.slots.delete(job.key);
      if (this.slots.size >= this.limits.maxSessions) {
        let lruKey: string | undefined;
        let lruSlot: Slot | undefined;
        for (const [candidateKey, entry] of this.slots) {
          if (entry.controller) continue;
          if (!lruSlot || entry.lastUsedSeq < lruSlot.lastUsedSeq) {
            lruKey = candidateKey;
            lruSlot = entry;
          }
        }
        if (lruKey && lruSlot) {
          this.slots.delete(lruKey);
          clearTimeout(lruSlot.timer);
          evicted = lruSlot;
        }
      }
      clearTimeout(slot.timer);
      slot.lastUsedSeq = ++this.slotSeq;
      this.slots.set(job.key, slot);
      job.launch(slot, evicted);
    }
  }

  /**
   * Dedicated bounded probe pool isolated from warm conversation slots.
   * Starts the per-probe timeout at OS process spawn time (never while waiting in the queue
   * or during pre-spawn process creation) and allows refreshing per-RPC-phase deadlines
   * while clearing the watchdog before teardown (`session.close()`).
   */
  private scheduleProbe<T>(
    timeoutMs: number,
    work: (
      signal: AbortSignal,
      deadline: { armOnSpawn: (wire: AcpWire) => void; reset: () => void; clear: () => void },
    ) => Promise<T>,
  ): Promise<T> {
    if (this.closing) return Promise.reject(new Failure("closed"));
    if (this.probeWaiting.length >= this.limits.maxProbeQueue && this.probeActive >= this.limits.maxProbeConcurrency) {
      return Promise.reject(new Failure("queue_full"));
    }
    return new Promise((done, reject) => {
      const job: ProbeJob = {
        cancel: () => {
          const index = this.probeWaiting.indexOf(job);
          if (index >= 0) this.probeWaiting.splice(index, 1);
          reject(new Failure(this.closing ? "closed" : "cancelled"));
        },
        launch: () => {
          this.probeActive += 1;
          const controller = new AbortController();
          this.probeControllers.add(controller);
          let timer: NodeJS.Timeout | undefined;
          let cancelSpawnHook: (() => void) | undefined;
          let cleared = false;
          const clearTimer = () => {
            cleared = true;
            cancelSpawnHook?.();
            cancelSpawnHook = undefined;
            if (timer) {
              clearTimeout(timer);
              timer = undefined;
            }
          };
          const armTimer = () => {
            if (cleared || controller.signal.aborted) return;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
              controller.abort(new Failure("timeout"));
            }, timeoutMs);
            timer.unref?.();
          };
          const deadline = {
            armOnSpawn: (wire: AcpWire) => {
              if (cleared || controller.signal.aborted) return;
              cancelSpawnHook?.();
              cancelSpawnHook = wire.onSpawned(armTimer);
            },
            reset: () => {
              if (cleared || controller.signal.aborted) return;
              armTimer();
            },
            clear: clearTimer,
          };
          const task = Promise.resolve()
            .then(async () => {
              if (controller.signal.aborted) {
                throw controller.signal.reason instanceof Failure ? controller.signal.reason : new Failure("cancelled");
              }
              return work(controller.signal, deadline);
            })
            .catch((err) => {
              if (controller.signal.aborted && controller.signal.reason instanceof Failure) {
                const errReason = reasonOf(err);
                if (errReason === "cancelled" || errReason === "closed" || errReason === "process_exit") {
                  throw controller.signal.reason;
                }
              }
              throw err;
            })
            .then(done, reject)
            .finally(() => {
              clearTimer();
              this.probeControllers.delete(controller);
              this.probeRunning.delete(task);
              this.probeActive -= 1;
              this.drainProbes();
            });
          this.probeRunning.add(task);
        },
      };
      this.probeWaiting.push(job);
      this.drainProbes();
    });
  }

  private drainProbes() {
    while (!this.closing && this.probeWaiting.length && this.probeActive < this.limits.maxProbeConcurrency) {
      const job = this.probeWaiting.shift()!;
      job.launch();
    }
  }

  cancel(sessionKey: string): boolean {
    let found = false;
    for (const job of [...this.waiting]) {
      if (job.sessionKey !== sessionKey) continue;
      job.cancel();
      found = true;
    }
    for (const slot of this.slots.values()) {
      if (slot.key !== sessionKey || !slot.controller) continue;
      slot.controller.abort();
      found = true;
    }
    return found;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = Promise.resolve().then(async () => {
      for (const job of [...this.waiting]) job.cancel();
      for (const pjob of [...this.probeWaiting]) pjob.cancel();
      for (const slot of this.slots.values()) {
        clearTimeout(slot.timer);
        slot.controller?.abort();
      }
      for (const ac of this.probeControllers) ac.abort(new Failure("closed"));
      await Promise.all([...this.running, ...this.probeRunning]);
      await Promise.all([...this.slots.values()].map((slot) => slot.session?.close()));
      this.slots.clear();
      this.catalog.clear();
      this.authority.clear();
      this.absorbedCatalog.clear();
      this.absorbedByHarness.clear();
      this.probeThrottle.clear();
      this.cooling.clear();
      this.missingSessions.clear();
    });
    return this.closing;
  }
  dispose() { return this.close(); }

  /** Subscribes to live ACP catalog/model updates (from probes or passive live session absorption). */
  subscribeCatalogUpdates(listener: (info: AcpHarnessInfo) => void): () => void {
    this.catalogListeners.add(listener);
    return () => { this.catalogListeners.delete(listener); };
  }

  private emitCatalogUpdate(info: AcpHarnessInfo): void {
    if (!this.deps.onCatalogUpdate && this.catalogListeners.size === 0) return;
    const snap = structuredClone(info);
    try { this.deps.onCatalogUpdate?.(snap); } catch { /* ignore subscriber error */ }
    for (const listener of this.catalogListeners) {
      try { listener(structuredClone(snap)); } catch { /* ignore subscriber error */ }
    }
  }

  private shouldUseDiskCatalogCache(_env?: NodeJS.ProcessEnv): boolean {
    if (!this.deps.spawn) return true;
    return Boolean(this.deps.env?.ATMAMIS_HOME?.trim() || this.deps.env?.ATMA_HOME?.trim() || this.deps.env?.HERDR_POCKET_HOME?.trim() || this.deps.env?.ATMAMIS_STATE?.trim() || this.deps.env?.ATMA_STATE?.trim() || this.deps.env?.HERDR_POCKET_STATE?.trim());
  }

  private effectiveAutoReprobeIntervalMs(harnessId: string): number {
    return isHeavyAcpHarness(harnessId)
      ? this.limits.autoReprobeIntervalMs
      : Math.min(this.limits.autoReprobeIntervalMs, this.limits.catalogTtlMs);
  }

  /**
   * Passively absorbs real models & thinkingLevels observed from any live ACP session handshake
   * into memory + atomic disk cache without ever overwriting non-empty models with `[]`.
   */
  private absorbLiveSessionCatalog(config: AcpHarnessConfig, cwd: string, session: AcpSession, order: number, completed = false): void {
    if (this.closing || this.authority.newer(config.id, order) || session.emptyInventory ||
        (!completed && this.authority.denied(config.id))) return;
    const observed = session.catalog;
    if (observed.length === 0) return;
    const key = JSON.stringify(["probe", cwd, config.id]);
    const preEnv = buildOmpChildEnv(this.deps.env ?? process.env);
    const useDisk = this.shouldUseDiskCatalogCache(preEnv);
    const prevCatalog = this.catalog.get(key);
    const diskCached = useDisk ? readAcpCatalogDiskCache(config.id, preEnv, this.limits.maxModels) : null;
    const merged = mergeAbsorbedSessionCatalog<AcpHarnessInfo>({
      config,
      prevInfo: prevCatalog?.info ?? this.absorbedCatalog.get(key)?.info ?? this.absorbedByHarness.get(config.id)?.info,
      diskCached,
      observed,
      hasThoughtOption: session.hasThoughtOption,
      hasConfigOptions: session.hasConfigOptions,
      canSelect: session.canSelect,
      canResume: session.canLoad || session.canResume,
      sessionVersion: session.version,
      maxModels: this.limits.maxModels,
    });
    if (!merged) return;
    const now = this.now();
    merged.nextInfo.health = "healthy";
    this.authority.record(merged.nextInfo, order, now, useDisk && merged.changed ? preEnv : undefined);
    if (!this.closing) {
      remember(this.absorbedCatalog, key, { info: merged.nextInfo, updatedAt: now }, this.limits.maxCacheEntries);
      remember(this.absorbedByHarness, config.id, { info: merged.nextInfo, updatedAt: now }, this.limits.maxCacheEntries);
      if (prevCatalog) remember(this.catalog, key, { info: merged.nextInfo, expires: now + this.limits.catalogTtlMs }, this.limits.maxCacheEntries);
      const suffix = `,${JSON.stringify(config.id)}]`;
      for (const [entryKey, entry] of [...this.catalog.entries()]) {
        if (entryKey === key || !entryKey.endsWith(suffix)) continue;
        const syncedModels = mergeAcpModelOptions(entry.info.models, merged.nextInfo.models, this.limits.maxModels);
        const syncedInfo: AcpHarnessInfo = {
          ...entry.info, available: true, health: "healthy", authRequired: undefined, probeError: undefined, probeStatus: "installed",
          supportsModelSelect: merged.nextInfo.supportsModelSelect || syncedModels.length > 0,
          ...(merged.nextInfo.version && !entry.info.version ? { version: merged.nextInfo.version } : {}),
          ...(merged.nextInfo.supportsEffort !== undefined ? { supportsEffort: merged.nextInfo.supportsEffort } : {}),
          models: syncedModels,
        };
        remember(this.catalog, entryKey, { info: syncedInfo, expires: now + this.limits.catalogTtlMs }, this.limits.maxCacheEntries);
      }
      for (const [entryKey, entry] of [...this.absorbedCatalog.entries()]) {
        if (entryKey === key || !entryKey.endsWith(suffix)) continue;
        const syncedModels = mergeAcpModelOptions(entry.info.models, merged.nextInfo.models, this.limits.maxModels);
        remember(this.absorbedCatalog, entryKey, { info: { ...entry.info, models: syncedModels }, updatedAt: now }, this.limits.maxCacheEntries);
      }
      remember(this.probeThrottle, key, { lastAttemptAt: now, lastSuccessAt: now, consecutiveFailures: 0, nextRetryAt: 0 }, this.limits.maxCacheEntries);
    }
    if (merged.changed) this.emitCatalogUpdate(merged.nextInfo);
  }

  private recordRefusal(harness: AcpHarnessId, order: number, error: unknown) {
    const config = this.adapters.get(harness);
    const issue = catalogFailure(error);
    if (this.closing || !config || !issue || this.authority.newer(harness, order)) return;
    const info = invalidateAcpHarness(emptyHarness(config), issue);
    const env = this.shouldUseDiskCatalogCache() ? buildOmpChildEnv(this.deps.env ?? process.env) : undefined;
    this.authority.record(info, order, this.now(), env);
    this.emitCatalogUpdate(info);
  }

  private async probe(config: AcpHarnessConfig, options: ProbeOptions) {
    const cwd = resolve(options.cwd ?? process.cwd());
    const key = JSON.stringify(["probe", cwd, config.id]);
    const preEnv = buildOmpChildEnv(this.deps.env ?? process.env);
    const diskEnv = this.shouldUseDiskCatalogCache(preEnv) ? preEnv : undefined;
    let disk: AcpCatalogDiskCacheEntry | null | undefined;
    const readDisk = () => {
      if (!diskEnv || this.authority.denied(config.id)) return null;
      if (disk === undefined) {
        const record = readAcpCatalogState(config.id, diskEnv, this.limits.maxModels);
        if (record && "issue" in record) {
          this.authority.restore(config, record.issue, record.updatedAt);
          return null;
        }
        disk = record;
      }
      return disk;
    };
    const cached = this.catalog.get(key);
    if (!options.refresh && !this.authority.has(config.id) && !cached) readDisk();
    const denied = this.authority.denied(config.id);
    if (denied && !options.refresh) {
      const age = this.now() - denied.at;
      const fresh = age >= 0 && age < this.limits.failedProbeTtlMs;
      if (fresh || options.fastScan || options.staleWhileRevalidate) {
        if (!fresh && !this.closing && !this.probes.has(key) && !shouldSkipBackgroundAcpReprobe({
          now: this.now(), isHeavy: isHeavyAcpHarness(config.id), throttle: this.probeThrottle.get(key),
          hasDiskModels: false, autoReprobeIntervalMs: this.effectiveAutoReprobeIntervalMs(config.id),
        })) void this.probe(config, { cwd, refresh: true }).catch(() => {});
        return structuredClone(denied.info);
      }
    }
    if (cached && !options.refresh && !denied) {
      if (cached.expires > this.now()) return structuredClone(cached.info);
      if (options.staleWhileRevalidate) {
        if (!this.probes.has(key) && !this.closing && !shouldSkipBackgroundAcpReprobe({
          now: this.now(), isHeavy: isHeavyAcpHarness(config.id), throttle: this.probeThrottle.get(key),
          hasDiskModels: Boolean(cached.info.models?.length), autoReprobeIntervalMs: this.effectiveAutoReprobeIntervalMs(config.id),
        })) void this.probe(config, { cwd, refresh: true }).catch(() => {});
        return structuredClone(cached.info);
      }
    }
    const absorbed = !options.refresh && (options.fastScan || options.staleWhileRevalidate)
      ? (this.absorbedCatalog.get(key) ?? this.absorbedByHarness.get(config.id))
      : undefined;
    if (absorbed?.info.models?.length) {
      if (!this.probes.has(key) && !this.closing && !shouldSkipBackgroundAcpReprobe({
        now: this.now(), isHeavy: isHeavyAcpHarness(config.id), throttle: this.probeThrottle.get(key),
        diskUpdatedAt: absorbed.updatedAt, hasDiskModels: true, autoReprobeIntervalMs: this.effectiveAutoReprobeIntervalMs(config.id),
      })) void this.probe(config, { cwd, refresh: false }).catch(() => {});
      return structuredClone(absorbed.info);
    }
    const active = this.probes.get(key);
    if (active) {
      if (options.fastScan && !options.refresh) {
        const resolved = resolveHarnessExecutable(config, this.deps, preEnv);
        if (resolved) {
          const diskCached = readDisk();
          if (!options.fastScanDiskModelsOnly || Boolean(diskCached?.models.length)) {
            return structuredClone(buildFastScanHarnessSnapshot<AcpHarnessInfo>({
              id: config.id, label: config.label ?? config.id,
              command: this.deps.spawn ? config.command : resolved.displayCommand,
              args: this.deps.spawn ? [...(config.args ?? [])] : resolved.displayArgs,
            }, diskCached));
          }
        }
      }
      return structuredClone(await active);
    }
    const info = emptyHarness(config);
    const resolved = resolveHarnessExecutable(config, this.deps, preEnv);
    if (!resolved) {
      info.health = "unavailable";
      info.probeStatus = "missing_binary";
      info.probeError = "harness_unavailable";
      if (!this.closing) remember(this.catalog, key, { info, expires: this.now() + this.limits.failedProbeTtlMs }, this.limits.maxCacheEntries);
      return structuredClone(info);
    }
    if (!this.deps.spawn) {
      info.command = resolved.displayCommand;
      info.args = resolved.displayArgs;
    }
    if (options.fastScan && !options.refresh) {
      const diskCached = readDisk();
      if (!options.fastScanDiskModelsOnly || Boolean(diskCached?.models.length)) {
        const fastInfo = buildFastScanHarnessSnapshot<AcpHarnessInfo>(info, diskCached);
        if (!this.closing && !this.probes.has(key) && !shouldSkipBackgroundAcpReprobe({
          now: this.now(), isHeavy: isHeavyAcpHarness(config.id), throttle: this.probeThrottle.get(key),
          diskUpdatedAt: diskCached?.updatedAt, hasDiskModels: Boolean(diskCached?.models.length),
          autoReprobeIntervalMs: this.effectiveAutoReprobeIntervalMs(config.id),
        })) void this.probe(config, { cwd, refresh: false }).catch(() => {});
        return structuredClone(fastInfo);
      }
    }
    const launchEnv = finalizeHarnessLaunchEnv(config, this.deps, preEnv, resolved, true);
    const preResolved: PreparedHarnessLaunch = { resolved, env: launchEnv };
    const probeBudgetMs = resolveAcpProbeTimeoutMs(
      config.id,
      Math.max(this.limits.rpcTimeoutMs, this.limits.probeTimeoutMs),
      this.limits.heavyProbeTimeoutMs,
    );
    const attemptAt = this.now();
    const prevThrottle = this.probeThrottle.get(key);
    remember(this.probeThrottle, key, {
      lastAttemptAt: attemptAt,
      lastSuccessAt: prevThrottle?.lastSuccessAt ?? 0,
      consecutiveFailures: prevThrottle?.consecutiveFailures ?? 0,
      nextRetryAt: prevThrottle?.nextRetryAt ?? 0,
    }, this.limits.maxCacheEntries);
    const order = this.authority.next();
    let sessionOpenTransientFailure = false;
    const probe = this.scheduleProbe(probeBudgetMs, async (signal, deadline) => {
      const launched = await launch(config, cwd, this.deps, this.limits, signal, true, undefined, preResolved);
      deadline.armOnSpawn(launched.wire);
      const session = new AcpSession(config, launched.probeCwd ?? cwd, launched.wire, launched.injectedSystem,
        undefined, undefined, undefined, launched.isBuiltinBridge);
      try {
        await session.initialize(signal, probeBudgetMs);
        deadline.reset();
        info.available = true;
        info.probeStatus = "installed";
        info.version = session.version;
        info.supportsSessionResume = session.canLoad || session.canResume;
        let models = session.emptyInventory ? [] : session.catalog;
        if (!models.length && config.id === "cursor") {
          const cursorModels = await session.probeCursorModels(signal, probeBudgetMs);
          if (cursorModels?.length) models = cursorModels;
        }
        if (!models.length) {
          deadline.reset();
          // Some adapters only reveal choices in session/new, others require login first.
          await session.open(signal, undefined, undefined, probeBudgetMs).catch((err) => {
            if (catalogFailure(err, true)) throw err;
            sessionOpenTransientFailure = true;
          });
          if (session.sessionId && session.supports("delete")) {
            deadline.reset();
            await session.wire.call("session/delete", { sessionId: session.sessionId }, signal, probeBudgetMs)
              .then(() => { session.sessionId = undefined; }, () => {});
          }
          if (!sessionOpenTransientFailure && session.emptyInventory) return invalidateAcpHarness(info, "unavailable");
          models = session.catalog;
        }
        if (
          models.length === 0 &&
          !this.deps.spawn &&
          !resolved.displayArgs.includes("(builtin-acp)")
        ) {
          deadline.reset();
          const cliFallback = await probeCliModelsFallback(
            config,
            resolved.bin,
            launchEnv,
            signal,
            this.limits.maxModels,
          ).catch(() => []);
          if (cliFallback.length > 0) {
            models = cliFallback;
            sessionOpenTransientFailure = false;
          }
        }
        if (
          models.length > 0 &&
          !this.deps.spawn &&
          !resolved.displayArgs.includes("(builtin-acp)") &&
          (config.id === "omp" || config.id === "opencode" || config.id === "mimocode") &&
          models.some((m) => m.thinkingLevels === undefined)
        ) {
          deadline.reset();
          const cliMeta = await probeCliModelsFallback(
            config,
            resolved.bin,
            launchEnv,
            signal,
            this.limits.maxModels,
          ).catch(() => []);
          if (cliMeta.length > 0) {
            const sessionThoughtValues =
              config.id === "omp" && session.thoughtOption
                ? flattenConfigOptionEntries(list(session.thoughtOption.options))
                    .map(({ raw }) => {
                      const r = object(raw);
                      const v = string(r.value) ?? string(r.id) ?? string(raw);
                      return v ? normalizeAdvertisedEffortValue(v) : undefined;
                    })
                    .filter((v): v is string => Boolean(v))
                : [];
            const ompPrefixes = ["off", "auto"].filter((prefix) => sessionThoughtValues.includes(prefix));
            const metaById = new Map(cliMeta.map((m) => [m.id.toLowerCase(), m]));
            models = models.map((m) => {
              if (m.thinkingLevels !== undefined) return m;
              const hit = metaById.get(m.id.toLowerCase());
              if (!hit || hit.thinkingLevels === undefined) return m;
              if (hit.thinkingLevels.length === 0) {
                return { ...m, thinkingLevels: [], reasoning: false };
              }
              const mergedLevels =
                ompPrefixes.length > 0
                  ? [...new Set([...ompPrefixes, ...hit.thinkingLevels])]
                  : [...hit.thinkingLevels];
              return { ...m, thinkingLevels: mergedLevels };
            });
          }
        }
        if (!models.length) {
          if (!sessionOpenTransientFailure) return invalidateAcpHarness(info, "unavailable");
          // A transport failure (not an empty session/new) may display
          // cached capability hints. It cannot renew their age or health.
          const prior = readDisk() ?? cached?.info;
          if (prior?.models?.length) {
            models = prior.models;
            info.supportsEffort = prior.supportsEffort;
          }
        }
        const anyModelHasLevels = models.some((m) => (m.thinkingLevels?.length ?? 0) > 0);
        const allModelsExplicitlyEmpty = models.length > 0 && models.every((m) => m.thinkingLevels !== undefined && m.thinkingLevels.length === 0);
        if (session.hasThoughtOption || anyModelHasLevels) {
          info.supportsEffort = true;
        } else if ((session.hasConfigOptions && !session.hasThoughtOption) || allModelsExplicitlyEmpty) {
          info.supportsEffort = false;
        }
        info.models = models;
        info.supportsModelSelect = session.canSelect || models.length > 0;
        if (!sessionOpenTransientFailure) info.health = "healthy";
        return info;
      } finally {
        deadline.clear();
        try { await session.close(); } finally { launched.cleanup?.(); }
      }
    }).catch((err) => {
      const reason = reasonOf(err);
      info.probeError = reason;
      const issue = catalogFailure(err, true);
      if (issue) return invalidateAcpHarness(info, issue);
      if (reason === "timeout" || reason === "first_token_timeout") {
        info.probeStatus = "timeout";
      } else if (reason === "cancelled" || reason === "closed") {
        info.probeStatus = "cancelled";
      } else if (reason === "harness_unavailable" && !this.deps.spawn) {
        info.probeStatus = "missing_binary";
      } else {
        info.probeStatus = "error";
      }
      return info;
    }).then((result) => {
      this.probes.delete(key);
      const superseded = this.authority.newer(config.id, order);
      if (superseded) return superseded;
      const settledAt = this.now();
      if (!this.closing) this.authority.record(result, order, settledAt, diskEnv);
      const failed = !result.available || Boolean(result.probeError) || sessionOpenTransientFailure;
      const curThrottle = this.probeThrottle.get(key);
      if (failed) {
        const failures = (curThrottle?.consecutiveFailures ?? 0) + 1;
        const backoffMs = resolveAcpProbeFailureBackoffMs(failures, this.limits.probeFailureBackoffBaseMs, this.limits.probeFailureBackoffMaxMs);
        remember(this.probeThrottle, key, { lastAttemptAt: settledAt, lastSuccessAt: curThrottle?.lastSuccessAt ?? 0, consecutiveFailures: failures, nextRetryAt: settledAt + backoffMs }, this.limits.maxCacheEntries);
      } else {
        remember(this.probeThrottle, key, { lastAttemptAt: settledAt, lastSuccessAt: settledAt, consecutiveFailures: 0, nextRetryAt: 0 }, this.limits.maxCacheEntries);
      }
      // Never poison the 5-minute catalog cache with an empty model list after a transient session/new failure.
      const ttl = result.available
        ? (sessionOpenTransientFailure ? this.limits.transientProbeTtlMs : this.limits.catalogTtlMs)
        : result.probeStatus === "missing_binary" || result.probeStatus === "auth_required"
          ? this.limits.failedProbeTtlMs
          : this.limits.transientProbeTtlMs;
      if (!this.closing && ttl > 0) {
        remember(this.catalog, key, { info: result, expires: settledAt + ttl }, this.limits.maxCacheEntries);
      }
      if (!this.closing && result.health) this.emitCatalogUpdate(result);
      return this.authority.denied(config.id)?.info ?? result;
    });
    this.probes.set(key, probe);
    return structuredClone(await probe);
  }

  discoverAcpHarnesses(options: ProbeOptions = {}): Promise<AcpHarnessInfo[]> {
    return Promise.all([...this.adapters.values()].map((config) => this.probe(config, options)));
  }

  async probeHarness(harness: AcpHarnessId, options: ProbeOptions = {}): Promise<AcpHarnessInfo | null> {
    const config = this.adapters.get(harness);
    if (!config) return null;
    return this.probe(config, options);
  }

  async listModels(harness: AcpHarnessId, options: ProbeOptions = {}): Promise<AcpModelOption[]> {
    const probed = await this.probeHarness(harness, options);
    return probed?.models ?? [];
  }

  private savedLease(key: string) {
    return savedSessionLease(this.sessions, key,
      entry => remember(this.sessions, key, entry, this.limits.maxCacheEntries),
      () => this.deps.onSessionsChange?.(this.snapshotSessions()));
  }

  private async attach(slot: Slot, request: AcpSessionRequest, signal: AbortSignal, lease?: SavedSessionLease, catalogOrder = this.authority.next()) {
    const { harness, sessionKey } = request;
    const cwd = resolve(request.cwd ?? process.cwd());
    const config = this.adapters.get(harness);
    if (!config) throw new Failure("harness_unavailable");
    lease ??= this.savedLease(savedKey({ cwd, sessionKey, harness }));
    const forceNew = request.forceNewSession === true && !request.sessionId;
    const observed = lease.check();
    const sessionId = forceNew ? undefined : (request.sessionId ?? observed?.sessionId);
    const isolateNativeTools = shouldIsolateNativeToolsForHarness(harness, request.disableNativeTools);
    let session = slot.session;
    const reuseInitializedForNew = Boolean(
      session && forceNew && !session.closed && !session.sessionId &&
      !session.needsSystemChange(request.system) && !session.needsNativeToolsChange(isolateNativeTools) &&
      !session.needsCliModelChange(request.model, request.effort) && !session.needsEffortResetRestart(request.effort) &&
      session.harness === harness,
    );
    if (
      session && !reuseInitializedForNew &&
      (forceNew ||
        session.closed ||
        session.needsSystemChange(request.system) ||
        session.needsNativeToolsChange(isolateNativeTools) ||
        session.needsCliModelChange(request.model, request.effort) ||
        session.needsEffortResetRestart(request.effort) ||
        session.harness !== harness ||
        (sessionId && sessionId !== session.sessionId))
    ) {
      await session.close();
      delete slot.session;
      session = undefined;
    }
    if (signal.aborted) throw new Failure("cancelled");
    if (!session || reuseInitializedForNew) {
      if (!session) {
        const launched = await launch(
          config, cwd, this.deps, this.limits, signal, false, request.system, undefined,
          { model: request.model, effort: request.effort }, isolateNativeTools,
        );
        session = new AcpSession(
          config, cwd, launched.wire, launched.injectedSystem, launched.cliModel, launched.cliEffort,
          launched.cleanup, launched.isBuiltinBridge, launched.nativeToolsDisabled === true,
        );
        slot.session = session;
        await session.initialize(signal);
      }
      try {
        await session.open(signal, sessionId, request.system);
        if (sessionId) this.missingSessions.recordRestoreSuccess(harness, cwd, sessionId);
      } catch (error) {
        if (error instanceof Failure && error.resume) {
          if (error.resume.issue === "missing") this.missingSessions.recordMissing(harness, cwd, sessionId, this.now(), !request.sessionId);
          this.deps.onResumeFailure?.(error.resume);
        }
        throw error;
      }
      if (signal.aborted) throw new Failure("cancelled");
      lease.check();
      this.absorbLiveSessionCatalog(config, cwd, session, catalogOrder);
      if (session.canLoad || session.canResume) {
        const prior = observed?.sessionId === session.sessionId ? observed : undefined;
        const replayBytes = Math.max(prior?.approxBytes ?? 0, session.loadReplayBytes);
        const replayImages = Math.max(prior?.imageCount ?? 0, session.loadReplayImages);
        lease.replace({
          ...prior, cwd, harness, sessionKey, sessionId: session.sessionId!,
          ...(replayBytes > 0 ? { approxBytes: replayBytes } : {}),
          ...(replayImages > 0 ? { imageCount: replayImages } : {}),
        });
      }
    }
    lease.check();
    await session.configure(request, signal);
    lease.check();
    this.absorbLiveSessionCatalog(config, cwd, session, catalogOrder);
    return session;
  }

  /** Attach on click without generating a turn. The next prompt with the same key reuses the peer. */
  resumeSession(request: AcpSessionRequest & { sessionId: string }): Promise<AcpSavedSession> {
    if (!string(request.sessionId) || !string(request.sessionKey)) return Promise.reject(new Failure("invalid_request"));
    const cwd = resolve(request.cwd ?? process.cwd());
    return this.schedule(JSON.stringify([cwd, request.sessionKey]), request.signal, async (slot, signal) => {
      const order = this.authority.next();
      try {
        const session = await this.attach(slot, request, signal, undefined, order);
        return { cwd, harness: session.harness, sessionKey: request.sessionKey, sessionId: session.sessionId! };
      } catch (error) {
        if (!signal.aborted) this.recordRefusal(request.harness, order, error);
        await slot.session?.close();
        delete slot.session;
        throw error;
      }
    }, request.sessionKey);
  }

  /** Clears cooldown entries globally or for a specific harness/model (e.g. after explicit user switch). */
  clearCooldown(target?: { harness?: AcpHarnessId; model?: string }): void {
    clearAcpCooldownKeys(this.cooling, target);
  }

  async runPromptWithFallback(request: AcpPromptRequest): Promise<AcpPromptResult> {
    const attempted: AcpAttempt[] = [];
    let fallbackReason: AcpFailureReason | undefined;
    const failure = (reason: AcpFailureReason, exhausted = false, turn?: Turn, stage?: AcpFailureStage): AcpPromptResult => ({
      ok: false, reason, ...(stage ? { stage } : {}), error: reason, text: turn?.text ?? "", steps: turn?.steps ?? [], permission: turn?.permission,
      attempted, fellBack: attempted.length > 1, fallbackReason,
      fallbackToModelMode: exhausted && request.fallbackToRelayModel === true,
    });
    if (!string(request.harness) || !string(request.sessionKey) || typeof request.prompt !== "string" ||
        (request.sessionId !== undefined && !string(request.sessionId)) ||
        (request.fallbacks?.length ?? 0) >= this.limits.maxCandidates) return failure("invalid_request");
    const cwd = resolve(request.cwd ?? process.cwd());
    try {
      return await this.schedule(JSON.stringify([cwd, request.sessionKey]), request.signal, async (slot, signal) => {
        const candidates = ordered(request);
        const isBackground = isBackgroundAcpSessionKey(request.sessionKey);
        if (request.clearCooldown === true && candidates[0]) {
          this.clearCooldown({ harness: candidates[0].harness, model: candidates[0].model });
        }
        for (const candidate of candidates) {
          if (signal.aborted) return failure("cancelled");
          const key = scopedAcpCooldownKey(candidate, isBackground);
          const cooling = this.cooling.get(key);
          const notify = (event: Omit<AcpStatus, "harness" | "model">) => request.onStatus?.({ ...candidate, ...event });
          if (cooling && cooling.cooldownUntil > this.now()) {
            attempted.push({ ...candidate, status: "skipped", stage: "cooldown_skip", ...cooling });
            fallbackReason ??= cooling.reason;
            notify({ type: "cooldown", reason: cooling.reason });
            continue;
          }
          this.cooling.delete(key);
          notify({ type: attempted.length ? "fallback" : "attempt", reason: fallbackReason });
          const turn: Turn = {
            id: randomUUID(),
            request,
            signal,
            notify,
            text: "",
            bytes: 0,
            steps: [],
            toolStepsById: new Map(),
            recordedStepIds: new Set(),
            countedToolCallSigs: new Map(),
            lastToolLoopSig: "",
            identicalToolLoopStreak: 0,
            loopBroken: false,
            unsafeToRetry: false,
          };
          const explicitSessionId = candidate.harness === request.harness ? request.sessionId : undefined;
          const candidateSavedKey = savedKey({ cwd, sessionKey: request.sessionKey, harness: candidate.harness });
          const lease = this.savedLease(candidateSavedKey);
          const existingSaved = !explicitSessionId ? lease.check() : undefined;
          const warmLoaded = Boolean(existingSaved && slot.session && !slot.session.closed && slot.session.harness === candidate.harness && slot.session.sessionId === existingSaved.sessionId);
          const skipKnownMissing = Boolean(existingSaved && !warmLoaded && this.missingSessions.shouldSkipAutoRestore(candidate.harness, cwd, existingSaved.sessionId, this.now()));
          const sessionBudget = resolveAcpSessionBudget(request.sessionKey, this.limits);
          const budgetExceeded = Boolean(existingSaved) && ((existingSaved!.approxBytes ?? 0) >= sessionBudget.maxBytes || (existingSaved!.imageCount ?? 0) >= sessionBudget.maxImages || (existingSaved!.turnCount ?? 0) >= sessionBudget.maxTurns);
          let shouldRotate = !explicitSessionId && (request.forceNewSession === true || budgetExceeded || skipKnownMissing);
          let sessionRotationReason = shouldRotate ? (request.forceNewSession === true ? "relay_handoff" : skipKnownMissing ? "saved_session_missing" : "session_budget_exceeded") : undefined;
          if (shouldRotate) {
            if (slot.session) {
              await slot.session.close();
              delete slot.session;
            }
            if (signal.aborted) return failure("cancelled");
            lease.replace();
          }
          let catalogOrder = this.authority.next();
          let hadAutoLoadedSession = !shouldRotate && !!existingSaved;
          try {
            const target = { ...request, ...candidate, cwd, sessionId: explicitSessionId, forceNewSession: shouldRotate };
            let session: AcpSession;
            try {
              session = await this.attach(slot, target, signal, lease, catalogOrder);
            } catch (error) {
              const reason = recoveryReason(error);
              if (!reason || !hadAutoLoadedSession || !lease.current() || request.sessionId || signal.aborted || turn.unsafeToRetry) throw error;
              if (!slot.session || slot.session.closed || slot.session.sessionId) {
                await slot.session?.close();
                delete slot.session;
              }
              if (signal.aborted) throw error;
              lease.replace();
              hadAutoLoadedSession = false;
              shouldRotate = true;
              sessionRotationReason = reason;
              session = await this.attach(slot, { ...target, forceNewSession: true }, signal, lease, catalogOrder);
            }
            // If an auto-resumed legacy session replayed more bytes/images than allowed for this sessionKey,
            // evict it right away and open a clean session/new before prompting.
            if (
              !explicitSessionId &&
              !shouldRotate &&
              (session.loadReplayBytes >= sessionBudget.maxBytes ||
                session.loadReplayImages >= sessionBudget.maxImages)
            ) {
              shouldRotate = true;
              sessionRotationReason = "session_budget_exceeded";
              hadAutoLoadedSession = false;
              await session.close();
              delete slot.session;
              if (signal.aborted) throw new Failure("cancelled");
              lease.replace();
              session = await this.attach(slot, { ...target, forceNewSession: true }, signal, lease, catalogOrder);
            }
            if (shouldRotate && !request.forceNewSession && candidate.harness === request.harness) {
              turn.request = withRecoveryContext(request);
            }
            notify({ type: "ready" });
            lease.check();
            catalogOrder = this.authority.next();
            const stopReason = await session.prompt(turn, signal);
            const activeCfg = this.adapters.get(candidate.harness);
            if (activeCfg) this.absorbLiveSessionCatalog(activeCfg, cwd, session, catalogOrder, true);
            // Update persisted ACP session volume telemetry so future turns auto-rotate before bloat stalls.
            if ((session.canLoad || session.canResume) && lease.current()) {
              const prev = lease.check();
              const record = completedSessionRecord(
                { cwd, harness: candidate.harness, sessionKey: request.sessionKey, sessionId: session.sessionId! },
                prev, turn.request, turn.text, this.now(),
              );
              lease.replace(record);
            }
            attempted.push({ ...candidate, status: "ok" });
            notify({ type: "done" });
            return {
              ok: true, text: turn.text, steps: turn.steps, attempted, sessionId: session.sessionId!, stopReason,
              usedHarness: candidate.harness, usedModel: session.requestedOrObservedModel ?? candidate.model,
              ...(session.usedEffort ? { usedEffort: session.usedEffort } : {}),
              ...(session.selectionWarning ? { selectionWarning: session.selectionWarning } : {}),
              fellBack: attempted.length > 1, fallbackReason,
              ...(shouldRotate ? { sessionRotated: true, sessionRotationReason } : {}),
            };
          } catch (error) {
            const reason = signal.aborted ? "cancelled" : reasonOf(error);
            const stage = signal.aborted ? undefined : stageOf(error);
            if (!signal.aborted) this.recordRefusal(candidate.harness, catalogOrder, error);
            const attempt: AcpAttempt = { ...candidate, status: "failed", reason, ...(stage ? { stage } : {}) };
            attempted.push(attempt);
            if (!slot.session?.sessionId || !["rate_limit", "quota", "model_unavailable"].includes(reason)) {
              await slot.session?.close();
              delete slot.session;
            }
            if (
              hadAutoLoadedSession &&
              (reason === "first_token_timeout" || reason === "timeout") &&
              lease.current()
            ) lease.replace();
            const allowRetryDespiteTool = reason === "tool_loop" && turn.text.length === 0;
            if ((!RETRYABLE.has(reason) && !canSkipBrokenFallbackFailure(attempted.length, fallbackReason, reason)) || signal.aborted || (turn.unsafeToRetry && !allowRetryDespiteTool)) return failure(reason, false, turn, stage);
            if (shouldRecordAcpCooldown(candidates.length, reason, NO_COOLDOWN_RETRYABLE_REASONS)) {
              const cooldownUntil = this.now() + this.limits.cooldownMs;
              attempt.cooldownUntil = cooldownUntil;
              remember(this.cooling, key, { reason, cooldownUntil }, this.limits.maxCacheEntries);
            }
            fallbackReason ??= reason;
          }
        }
        return failure(resolveExhaustedFallbackReason(attempted.at(-1)?.reason, fallbackReason), true, undefined, attempted.at(-1)?.stage);
      }, request.sessionKey);
    } catch (error) { return failure(reasonOf(error)); }
  }
}

// A shared dependency object scopes the standalone discovery cache. Never key it solely by a
// launcher name: two hosts or test registries may expose different accounts under the same ID.
const defaultOptions: AcpRunnerDeps = {};
const registries = new WeakMap<AcpRunnerDeps, AcpAssistantRunner>();
function discoveryRunner(options: AcpRunnerDeps) {
  let runner = registries.get(options);
  if (!runner) {
    runner = new AcpAssistantRunner(options);
    registries.set(options, runner);
  }
  return runner;
}
export function discoverAcpHarnesses(options: AcpRunnerDeps & ProbeOptions = defaultOptions) {
  return discoveryRunner(options).discoverAcpHarnesses(options);
}
export function listModels(harness: AcpHarnessId, options: AcpRunnerDeps & ProbeOptions = defaultOptions) {
  return discoveryRunner(options).listModels(harness, options);
}
