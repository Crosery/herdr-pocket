/**
 * Cross-server host migration RPC & workspace data migration bundle contract (schema v1).
 *
 * Security invariants:
 * - Remote host migration targets MUST use HTTPS; plain HTTP is restricted strictly to loopback
 *   (`localhost`, `127.0.0.1`, `[::1]`) for local development and hermetic tests.
 * - Workspace migration bundles NEVER contain relay sealing/master keys, device bearer tokens,
 *   OAuth session tokens, connector vault secrets, or E2EE private keys.
 * - Provider API keys are omitted by default and exported ONLY when explicitly opted in.
 */
import type { AssistantMemoAiScope } from "./assistantMemo.ts";
import type { WorkspaceTask } from "./assistantWorkspace.ts";
import type { CollabBotLinkedSpace } from "./collabBotSpaces.ts";
import type {
  AssistantExecutionMode,
  AssistantSubAssistantConfig,
  ModelAuth,
  ModelProtocol,
  ModelRef,
} from "./providerContracts.ts";
import type { AssistantMemoryAuthority } from "./memoryLifecycle.ts";
import type { ProjectBotRecord } from "./projectBot.ts";
import { isSameOfficialRelayServer, readOfficialRelayUrl } from "./officialRelay.ts";

export const WORKSPACE_MIGRATION_SCHEMA_VERSION = 1 as const;
export const WORKSPACE_MIGRATION_BUNDLE_PATH = "/v1/workspace/migration-bundle" as const;
export const WORKSPACE_MIGRATION_IMPORT_PATH = "/v1/workspace/migration-import" as const;

export const HOST_MIGRATE_DEFAULT_VERIFY_TIMEOUT_MS = 10_000;
export const HOST_MIGRATE_MIN_VERIFY_TIMEOUT_MS = 1_500;
export const HOST_MIGRATE_MAX_VERIFY_TIMEOUT_MS = 30_000;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export interface HostMigrateServerParams {
  /** Normalized destination relay base URL (`https://...`, or loopback `http://...` for local testing). */
  targetServer: string;
  /** One-time host pairing code minted on `targetServer`. */
  pairCode: string;
  /** Optional human-readable target server label for audit logs. */
  targetLabel?: string;
  /** Optional verification timeout in ms for preflight, handshake, and cutover checks. */
  verifyTimeoutMs?: number;
}

export interface HostMigrateServerResult {
  ok: true;
  previousServer: string;
  targetServer: string;
  previousDeviceId: string;
  newDeviceId: string;
  backupPath: string;
  preservedAgents: number;
  migratedAt: number;
  rolledBack: false;
}

export interface WorkspaceMigrationMemoryEntry {
  id: string;
  fact: string;
  summary?: string;
  category?: string;
  tags: string[];
  scope: string;
  pinned: boolean;
  authority: AssistantMemoryAuthority;
  confidence: number;
  topicKey?: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceMigrationMemoEntry {
  id: string;
  assistantId: string;
  projectId?: string;
  content: string;
  pinned: boolean;
  aiReferenceEnabled: boolean;
  aiScope: AssistantMemoAiScope;
  expiresAt?: number | null;
  linkedMemoryNodeId?: string | null;
  createdAt: number;
  updatedAt: number;
  contentUpdatedAt?: number;
}

export interface WorkspaceMigrationCollabBotEntry {
  projectId: string;
  name: string;
  repoPath: string;
  color: string;
  soulSummary: string;
  memorySummary: string;
  advisorEnabled: boolean;
  roleKind?: ProjectBotRecord["roleKind"];
  avatarId?: string;
  specialty?: string;
  skills?: string[];
  linkedSpaces?: CollabBotLinkedSpace[];
  providerId?: string;
  model?: string;
  allowedTools?: ProjectBotRecord["allowedTools"];
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceMigrationAssistantPreferences {
  name?: string;
  executionMode?: AssistantExecutionMode;
  autoFailover?: boolean;
  compactReplies?: boolean;
  models?: ModelRef[];
  subAssistant?: AssistantSubAssistantConfig;
  onboardingCompleted?: boolean;
  updatedAt?: number;
  settings?: {
    confirm?: "never" | "always";
    busyMessageMode?: "steer" | "queue";
    avatarId?: string;
    customName?: string;
    statusIndicatorSkin?: string;
    agentIconTheme?: string;
    liveAvatarDiyEnabled?: boolean;
    teaHouseEnabled?: boolean;
    actionChainEnabled?: boolean;
    plugins?: Record<string, boolean>;
  };
}

export interface WorkspaceMigrationProviderEntry {
  id: string;
  label?: string;
  protocol: ModelProtocol;
  baseUrl: string;
  auth?: ModelAuth;
  hasKey: boolean;
  /** Present ONLY when exported with explicit `includeSecrets=1` opt-in. */
  apiKey?: string;
}

export interface WorkspaceMigrationBundle {
  schemaVersion: typeof WORKSPACE_MIGRATION_SCHEMA_VERSION;
  exportedAt: number;
  sourceServer?: string;
  includesSecrets: boolean;
  memories: WorkspaceMigrationMemoryEntry[];
  memos: WorkspaceMigrationMemoEntry[];
  tasks: WorkspaceTask[];
  collabBots: WorkspaceMigrationCollabBotEntry[];
  assistantPreferences: WorkspaceMigrationAssistantPreferences;
  providers?: WorkspaceMigrationProviderEntry[];
}

export interface WorkspaceMigrationImportOptions {
  memories?: boolean;
  memos?: boolean;
  tasks?: boolean;
  collabBots?: boolean;
  preferences?: boolean;
  providers?: boolean;
  includeSecrets?: boolean;
}

/** Partial exports use POST on the bundle route. Older GET-only relays reject it
 * instead of silently treating an unknown filter as permission to export everything. */
export type WorkspaceMigrationSelection = Required<WorkspaceMigrationImportOptions>;
const WORKSPACE_BUCKETS = ["memories", "memos", "tasks", "collabBots", "preferences", "providers"] as const;
export function isWorkspaceMigrationSelection(value: unknown): value is WorkspaceMigrationSelection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  return Object.keys(o).length === WORKSPACE_BUCKETS.length + 1 &&
    WORKSPACE_BUCKETS.every((key) => typeof o[key] === "boolean") && WORKSPACE_BUCKETS.some((key) => o[key]) &&
    typeof o.includeSecrets === "boolean" && (!o.includeSecrets || o.providers === true);
}

export function isFullWorkspaceSelection(selection: WorkspaceMigrationSelection): boolean {
  return WORKSPACE_BUCKETS.every((key) => selection[key]);
}

/** Apply at the source before serialization and again before sending to the destination. */
export function selectWorkspaceMigrationData(
  bundle: WorkspaceMigrationBundle, selection: WorkspaceMigrationSelection,
): WorkspaceMigrationBundle {
  const includeKeys = selection.providers && selection.includeSecrets && bundle.includesSecrets === true;
  const assistantPreferences: WorkspaceMigrationAssistantPreferences = selection.preferences ? { ...bundle.assistantPreferences } : {};
  if (!selection.providers) {
    delete assistantPreferences.models;
    if (assistantPreferences.subAssistant) {
      assistantPreferences.subAssistant = { ...assistantPreferences.subAssistant };
      delete assistantPreferences.subAssistant.model;
    }
  }
  return {
    schemaVersion: bundle.schemaVersion, exportedAt: bundle.exportedAt,
    includesSecrets: includeKeys,
    memories: selection.memories ? bundle.memories : [],
    memos: selection.memos ? bundle.memos : [],
    tasks: selection.tasks ? bundle.tasks : [],
    collabBots: !selection.collabBots ? [] : selection.providers ? bundle.collabBots :
      bundle.collabBots.map(({ providerId: _provider, model: _model, ...bot }) => bot),
    assistantPreferences,
    providers: selection.providers ? (bundle.providers ?? []).map(({ apiKey, ...p }) =>
      includeKeys && apiKey ? { ...p, apiKey } : p) : [],
  };
}

export interface WorkspaceMigrationBucketCount {
  added: number;
  updated: number;
  skipped: number;
}

export interface WorkspaceMigrationImportResult {
  ok: true;
  schemaVersion: typeof WORKSPACE_MIGRATION_SCHEMA_VERSION;
  importedAt: number;
  counts: {
    memories: WorkspaceMigrationBucketCount;
    memos: WorkspaceMigrationBucketCount;
    tasks: WorkspaceMigrationBucketCount;
    collabBots: WorkspaceMigrationBucketCount;
    providers: WorkspaceMigrationBucketCount;
    preferencesUpdated: boolean;
  };
  warnings: string[];
}

/**
 * Validates and normalizes a target relay URL for `host.migrateServer`.
 * Rejects non-HTTPS remote URLs, embedded credentials, query/hash suffixes, and invite/auth paths.
 * Permits plain HTTP strictly on loopback (`localhost`, `127.0.0.1`, `[::1]`).
 */
export function normalizeMigrationTargetServerUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed) || /[\\\s?#@]/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password || url.search || url.hash) return null;
    const host = url.hostname.toLowerCase().replace(/\.+$/, "");
    if (!host) return null;
    const isLoopback = LOOPBACK_HOSTS.has(host);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) return null;
    if (/\/(?:p|v1\/auth)\//i.test(url.pathname) || /%(?:2f|5c|00)/i.test(url.pathname)) return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** Clamps `verifyTimeoutMs` into the safe migration verification window. */
export function clampHostMigrateVerifyTimeoutMs(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return HOST_MIGRATE_DEFAULT_VERIFY_TIMEOUT_MS;
  return Math.max(HOST_MIGRATE_MIN_VERIFY_TIMEOUT_MS, Math.min(HOST_MIGRATE_MAX_VERIFY_TIMEOUT_MS, Math.round(raw)));
}

/** True when `raw` matches the configured official relay URL or an official managed Atmamis node hostname. */
export function isManagedOfficialServerUrl(raw?: string | null, officialUrlOverride?: string | null): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  const configured = officialUrlOverride !== undefined ? officialUrlOverride : readOfficialRelayUrl();
  if (configured && isSameOfficialRelayServer(raw, configured)) return true;
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`).hostname.toLowerCase().replace(/\.+$/, "");
    if (!host || !host.includes(".") || /\.(?:example|invalid|test|local|lan)$/i.test(host) || /(?:^|\.)example\.(?:com|org|net)$/i.test(host)) return false;
    return host === "atmamis.com" || host.endsWith(".atmamis.com") || host.startsWith("atmamis.");
  } catch { return false; }
}
