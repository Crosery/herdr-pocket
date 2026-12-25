/**
 * Five-Layer Private Assistant Core Contracts (`v0.3.46-beta.14`).
 *
 * Centralizes shared wire types, domain invariants, and semantically named
 * bounds across:
 * - Layer 1: Persistent host assistant workspace & OS-supervised managed services
 * - Layer 2: Non-blocking parallel sub-agent orchestration
 * - Layer 3B/3C: On-demand lazy skill playbooks, signed inbound webhooks & condition hooks
 * - Layer 4: Three-tier structured persistent memory & silent nightly consolidation
 * - Layer 5: Unbypassable system-level safety boundary & runtime credential vault injection
 */

/** Semantically named bounds and protocol invariants for the 5-layer assistant core. */
export const ASSISTANT_FIVE_LAYER_LIMITS = {
  /** Subdirectories initialized inside `~/.herdr-pocket/assistant/`. */
  workspaceSubdirs: ["workspace", "services", "skills", "notes"] as const,
  /** Maximum managed background services registered on one host. */
  maxManagedServices: 64,
  /** Maximum argv elements permitted per managed service definition. */
  maxServiceArgs: 64,
  /** Maximum environment variable entries permitted per managed service definition. */
  maxServiceEnvEntries: 64,
  /** Default tail line count returned by `assistant.service.logs`. */
  defaultServiceLogLines: 100,
  /** Hard upper bound on tail line count returned by `assistant.service.logs`. */
  maxServiceLogLines: 500,
  /** Default byte cap on returned log content (16 KiB). */
  defaultServiceLogBytes: 16 * 1024,
  /** Hard byte cap on returned log content per RPC (64 KiB). */
  maxServiceLogBytes: 64 * 1024,
  /** Per-service on-disk log rotation/truncation ceiling (2 MiB). */
  serviceLogFileMaxBytes: 2 * 1024 * 1024,

  /** Maximum concurrently executing parallel sub-agents in Relay. */
  maxConcurrentSubagents: 6,
  /** Maximum queued sub-agents waiting behind active concurrency slots. */
  maxQueuedSubagents: 32,
  /** Maximum retained terminal sub-agent job records in memory. */
  maxSubagentHistory: 100,
  /** Default timeout per sub-agent job (5 minutes). */
  defaultSubagentTimeoutMs: 5 * 60_000,
  /** Hard maximum timeout per sub-agent job (30 minutes). */
  maxSubagentTimeoutMs: 30 * 60_000,

  /** Maximum registered skill playbooks loaded lazily. */
  maxSkillPlaybooks: 32,
  /** Maximum UTF-8 byte size per skill playbook markdown file (8 KiB). */
  maxSkillPlaybookBytes: 8 * 1024,
  /** Maximum persistent inbound webhooks per Relay instance. */
  maxWebhooks: 64,
  /** Allowed clock skew / replay window for `X-Pocket-Timestamp` (5 minutes). */
  webhookReplayWindowMs: 5 * 60_000,
  /** Maximum HTTP request payload accepted by inbound webhook endpoint (128 KiB). */
  webhookMaxBodyBytes: 128 * 1024,
  /** Canonical HMAC-SHA256 signature HTTP header name (lowercase). */
  webhookSignatureHeader: "x-pocket-signature-256",
  /** Optional replay-protection timestamp HTTP header name (lowercase). */
  webhookTimestampHeader: "x-pocket-timestamp",
  /** Maximum persistent condition-watch hooks per Relay instance. */
  maxConditionHooks: 64,

  /** Days to keep raw `daily_notes` before nightly consolidation prunes stale entries. */
  dailyNoteRetentionDays: 14,
  /** Maximum active `owner_rules` entries retained in structured memory. */
  maxOwnerRules: 200,
  /** Maximum active `profiles` entries retained in structured memory. */
  maxProfiles: 200,
  /** Maximum `daily_notes` entries recorded for a single calendar date. */
  maxDailyNotesPerDay: 100,
  /** Local wall-clock hour (0..23) when nightly silent self-consolidation runs (03:00). */
  nightlyConsolidationHourLocal: 3,

  /** Prefix identifying a logical secret reference resolved only at I/O runtime. */
  vaultRefPrefix: "vault:",
  /** Replacement marker written by bidirectional secret erasure. */
  redactedSecretMarker: "[REDACTED_SECRET]",
  /** Default TTL for pending high-risk system safety approval records (10 minutes). */
  safetyApprovalTtlMs: 10 * 60_000,
} as const;

export const MAX_CONCURRENT_SUBAGENTS = ASSISTANT_FIVE_LAYER_LIMITS.maxConcurrentSubagents;
export const MAX_QUEUED_SUBAGENTS = ASSISTANT_FIVE_LAYER_LIMITS.maxQueuedSubagents;
export const MAX_SUBAGENT_HISTORY = ASSISTANT_FIVE_LAYER_LIMITS.maxSubagentHistory;
export const WEBHOOK_REPLAY_WINDOW_MS = ASSISTANT_FIVE_LAYER_LIMITS.webhookReplayWindowMs;
export const DAILY_NOTE_RETENTION_DAYS = ASSISTANT_FIVE_LAYER_LIMITS.dailyNoteRetentionDays;
export const VAULT_REF_PREFIX = ASSISTANT_FIVE_LAYER_LIMITS.vaultRefPrefix;
export const REDACTED_SECRET_MARKER = ASSISTANT_FIVE_LAYER_LIMITS.redactedSecretMarker;

/** Strict LLM tool identifier pattern required by Anthropic & OpenAI APIs (no dots). */
export const ASSISTANT_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Strict identifier pattern for managed host services (prevents path traversal & shell meta). */
export const ASSISTANT_SERVICE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Strict key pattern for runtime vault logical references (`vault:<key>`). */
export const RUNTIME_VAULT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

// ---------------------------------------------------------------------------
// Layer 1: Persistent Host Assistant Workspace & Managed Background Services
// ---------------------------------------------------------------------------

export type AssistantWorkspaceSubdir = (typeof ASSISTANT_FIVE_LAYER_LIMITS.workspaceSubdirs)[number];

export interface AssistantWorkspaceLayout {
  rootDir: string;
  workspaceDir: string;
  servicesDir: string;
  logsDir: string;
  unitsDir: string;
  skillsDir: string;
  notesDir: string;
  registryPath: string;
}

export type AssistantServiceSupervisorKind = "launchd" | "systemd" | "watchdog" | "mock";

export type AssistantServiceAction =
  | "assistant.service.list"
  | "assistant.service.register"
  | "assistant.service.restart"
  | "assistant.service.logs"
  | "assistant.service.stop";

export type AssistantManagedServiceStatus = "registered" | "running" | "stopped" | "failed";

export interface AssistantManagedServiceSpec {
  /** Unique service ID matching `ASSISTANT_SERVICE_ID_RE`. */
  id: string;
  /** Optional human-readable label. */
  label?: string;
  /** Executable binary name or absolute path (no shell interpolation). */
  command: string;
  /** Strict argv array (never concatenated into a shell string). */
  args?: string[];
  /** Working directory; defaults to `workspace/` and must stay inside authorized roots. */
  cwd?: string;
  /** Optional non-sensitive environment variables applied to the child process. */
  env?: Record<string, string>;
  /** Automatically restart on unexpected exit. */
  autoRestart?: boolean;
  /** Short description of the service purpose. */
  description?: string;
}

export interface AssistantManagedServiceRecord {
  id: string;
  label: string;
  command: string;
  args: string[];
  cwd: string;
  /** Only variable names are exposed in public records; values stay local. */
  envKeys: string[];
  autoRestart: boolean;
  description?: string;
  supervisor: AssistantServiceSupervisorKind;
  unitPath?: string;
  logPath: string;
  status: AssistantManagedServiceStatus;
  pid?: number;
  restartCount: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  lastStartedAt?: number;
  lastStoppedAt?: number;
}

export interface AssistantServiceListParams {
  status?: AssistantManagedServiceStatus | "all";
}

export interface AssistantServiceListResult {
  layout: AssistantWorkspaceLayout;
  services: AssistantManagedServiceRecord[];
}

export interface AssistantServiceRegisterParams extends AssistantManagedServiceSpec {
  /** Start immediately after registration (default: true). */
  start?: boolean;
}

export interface AssistantServiceRegisterResult {
  service: AssistantManagedServiceRecord;
  unitContent?: string;
}

export interface AssistantServiceIdParams {
  id: string;
}

export interface AssistantServiceActionResult {
  service: AssistantManagedServiceRecord;
}

export interface AssistantServiceLogsParams {
  id: string;
  lines?: number;
  maxBytes?: number;
}

export interface AssistantServiceLogsResult {
  id: string;
  logPath: string;
  lines: string[];
  truncated: boolean;
  totalBytes: number;
}

// ---------------------------------------------------------------------------
// Layer 2: Non-Blocking Parallel Sub-Agent Engine
// ---------------------------------------------------------------------------

export type AssistantSubagentStatus =
  | "queued"
  | "running"
  | "completed"
  | "blocked"
  | "failed"
  | "cancelled";

export interface SubagentSpawnParams {
  task: string;
  title?: string;
  kind?: string;
  timeoutMs?: number;
  channel?: string;
  meta?: Record<string, unknown>;
}

export interface AssistantSubagentJob {
  jobId: string;
  title: string;
  task: string;
  kind: string;
  status: AssistantSubagentStatus;
  phase: string;
  progressPct?: number;
  summary?: string;
  output?: string;
  blockerReason?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  timeoutMs: number;
  mailboxDelivered?: boolean;
  channel?: string;
  meta?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Layer 3B & 3C: Lazy Skill Playbooks, Signed Webhooks & Condition Hooks
// ---------------------------------------------------------------------------

export interface AssistantSkillPlaybook {
  id: string;
  title: string;
  summary: string;
  triggers: string[];
  content: string;
  source: "builtin" | "workspace";
  byteLength: number;
}

export interface AssistantWebhookRecord {
  hookId: string;
  name: string;
  description?: string;
  endpointPath: string;
  enabled: boolean;
  channel: string;
  createdAt: number;
  updatedAt: number;
  lastTriggeredAt?: number;
  triggerCount: number;
  /** Last 4 characters of signing secret for display only; plaintext is never persisted unsealed. */
  secretHint: string;
}

export type AssistantConditionOperator =
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "eq"
  | "neq"
  | "contains"
  | "matches";

export interface AssistantConditionHookRecord {
  hookId: string;
  name: string;
  metric: string;
  operator: AssistantConditionOperator;
  threshold: string | number | boolean;
  promptTemplate: string;
  channel: string;
  enabled: boolean;
  /** Persisted edge-trigger state: fires strictly on `false -> true` transitions. */
  lastConditionMet: boolean;
  triggerCount: number;
  lastEvaluatedAt?: number;
  lastTriggeredAt?: number;
  createdAt: number;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Layer 4: Three-Tier Structured Persistent Memory & Nightly Consolidation
// ---------------------------------------------------------------------------

export type StructuredMemoryTier = "owner_rules" | "profiles" | "daily_notes";

export interface StructuredMemoryEntry {
  id: string;
  tier: StructuredMemoryTier;
  key: string;
  content: string;
  priority: number;
  tags: string[];
  /** Calendar date (`YYYY-MM-DD`) for `daily_notes` entries. */
  dateKey?: string;
  source?: string;
  confidence: number;
  mentionCount: number;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
}

export interface MemoryConsolidationResult {
  dateKey: string;
  skipped: boolean;
  processedNotes: number;
  promotedRules: number;
  updatedProfiles: number;
  prunedNotes: number;
  /** Nightly self-consolidation is strictly silent and emits zero user notifications. */
  notificationsSent: 0;
  ranAt: number;
}

// ---------------------------------------------------------------------------
// Layer 5: Unbypassable System Safety Boundary & Runtime Vault Injection
// ---------------------------------------------------------------------------

export type AssistantToolRiskClass = "read_only" | "local_safe" | "high_risk_write";

export interface RuntimeVaultSecretRef {
  /** Full logical reference string (`vault:<secretKey>`). */
  ref: string;
  /** Key name inside Relay's sealed credential vault. */
  secretKey: string;
}

export interface SafetyBoundaryApprovalCard {
  actionId: string;
  toolName: string;
  riskClass: "high_risk_write";
  summary: string;
  /** Arguments with all secrets redacted and spoofed approval flags stripped. */
  redactedArgs: Record<string, unknown>;
  payloadHash: string;
  expiresAt: number;
}

export interface SafetyBoundaryDecision {
  allowed: boolean;
  riskClass: AssistantToolRiskClass;
  requiresApproval: boolean;
  reason: string;
  /** Any spoofed bypass flags stripped by the system layer (`approved`, `bypassApproval`, `force`, etc.). */
  strippedSpoofedFlags: string[];
  /** Sanitized arguments with spoofed flags stripped (vault references preserved intact). */
  sanitizedArgs: Record<string, unknown>;
  payloadHash: string;
  approvalCard?: SafetyBoundaryApprovalCard;
}

export * from "./governanceLedger.ts";
