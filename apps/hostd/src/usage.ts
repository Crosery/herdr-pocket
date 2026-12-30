import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { open, readdir, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, normalize } from "node:path";
import { promisify } from "node:util";
import {
  deriveQuotaIdentityKey,
  inferQuotaWindowMinutes,
  type Agent,
  type AgentQuotaBar,
  type AgentUsageReport,
  type HostQuotasResult,
  type HostSubscriptionAccount,
  type HostSubscriptionAccountStatus,
  type ManagedAccountProvider,
  type QuotaFocusTier,
  type UsageRow,
} from "@herdr-pocket/protocol";
import { windowsQuotaCliCandidates, WINDOWS_EXECUTABLE_EXTS } from "./windowsQuotaCli.ts";
import { commonBins, findPrograms } from "./create.ts";
import { harnessId } from "./uniflo.ts";
import { measureHostStage } from "./hostStages.ts";
import { MAX_AUTH_FILE_BYTES, readSmallJsonFile, readNonEmptySmallFile } from "./usageLocalAuth.ts";
import { QuotaProjectionMemo } from "./hotReadCache.ts";
import {
  EXPLICIT_QUOTA_REFRESH_WAIT_MS, FORCE_REFRESH_COALESCE_MS, HTTP_STATUS_TOO_MANY_REQUESTS, QuotaSourceCircuitBreaker,
  awaitBoundedQuotaProbes, parseQuotaRetryAfterMs, primaryQuotaSourceForProvider,
  type HostQuotaSyncNotification,
} from "./usagePerformanceHelpers.ts";

const execFileAsync = promisify(execFile);

/** Freshness window for Uniflo 24h/7d aggregated usage windows. */
const WINDOW_CACHE_MS = 15_000;
/** Standard freshness TTL for OAuth quota SWR caches (30s). */
const QUOTA_CACHE_MS = 30_000;
/** Host-wide OAuth quota aggregation cache TTL (60s). */
export const HOST_QUOTAS_CACHE_MS = 60_000;
/** Extended negative cache TTL when an older `agy` CLI (<1.5.22) lacks the `usage` subcommand (10 min). */
export const AGY_UNSUPPORTED_TTL_MS = 10 * 60_000;
/** Negative cache TTL when a quota source has no OAuth credentials or CLI configured (60s). */
const QUOTA_UNCONFIGURED_TTL_MS = 60_000;
/** Cache TTL for resolved CLI binary paths (`omp`, `agy`, `gh`). */
const BIN_PATH_CACHE_MS = 5 * 60_000;
/** Default timeout for CLI quota subprocess probes (`gh auth token` and general fallback). */
export const QUOTA_CLI_TIMEOUT_MS = 10_000;
/** Extended background SWR timeout for `agy usage --json` (real CLI RPC typically takes 5-6s). */
export const AGY_CLI_TIMEOUT_MS = 10_000;
/** Background SWR timeout for `omp usage --json --redact`. */
export const OMP_CLI_TIMEOUT_MS = 6_000;
/** Max stdout buffer for CLI quota subprocesses (512 KiB). */
const QUOTA_CLI_MAX_BUFFER_BYTES = 512 * 1024;
/** Minimum valid reset timestamp (2000-01-01T00:00:00Z) filtering out epoch-zero (`1970-01-01`) sentinels. */
const MIN_VALID_RESET_EPOCH_MS = Date.UTC(2000, 0, 1);
/** Max characters retained for custom Antigravity group tags in quota bar labels. */
const MAX_AGY_GROUP_TAG_LEN = 20;
/** POSIX file mode bitmask checking execute permission (user/group/other). */
const POSIX_EXEC_MODE_MASK = 0o111;
/** Email redaction visible prefix length and mask suffix. */
const EMAIL_VISIBLE_PREFIX_CHARS = 2;
const EMAIL_MASK_SUFFIX = "***";
const MAX_MASKED_EMAIL_LOCAL_LEN = EMAIL_VISIBLE_PREFIX_CHARS + EMAIL_MASK_SUFFIX.length;
/** macOS Keychain service name where Claude Code stores OAuth credentials. */
export const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
/** Hard timeout for macOS Keychain lookup (`/usr/bin/security`) so background SWR never stalls. */
export const CLAUDE_KEYCHAIN_TIMEOUT_MS = 1_500;
/** Max stdout buffer for macOS Keychain lookup (64 KiB). */
const CLAUDE_KEYCHAIN_MAX_BUFFER_BYTES = 64 * 1024;
/** macOS system binary for non-interactive Keychain generic password reads. */
const MACOS_SECURITY_BIN = "/usr/bin/security";
/** Timeout for optional OAuth/subscription usage HTTPS probes (`wham/usage`, `api/oauth/usage`, Copilot, Kimi, MiniMax, OpenRouter, DeepSeek). */
export const QUOTA_HTTP_TIMEOUT_MS = 4_000;
/** Issue #42 gives a cold quota two seconds. Reserve half for bounded rollout discovery and publication. */
const CODEX_COLD_QUOTA_BUDGET_MS = 2_000;
const CODEX_COLD_WHAM_TIMEOUT_MS = CODEX_COLD_QUOTA_BUDGET_MS / 2;
/** Max quota bars returned per agent report/parser to keep payloads bounded. */
const MAX_QUOTA_BARS = 12;
/** Max deduplicated quota bars returned in host-wide `host.quotas` overview. */
const MAX_HOST_QUOTA_BARS = 24;
/** Max deduplicated subscription accounts returned in host-wide `host.quotas` overview. */
const MAX_HOST_SUBSCRIPTION_ACCOUNTS = 48;
/** Max characters retained for sanitized account label. */
const MAX_ACCOUNT_LABEL_LEN = 32;
/** Max characters retained for account plan badge. */
const MAX_ACCOUNT_PLAN_LEN = 32;
/** Max characters retained for account status note. */
const MAX_ACCOUNT_STATUS_NOTE_LEN = 120;
/** Max characters retained for account balance summary. */
const MAX_ACCOUNT_BALANCE_LEN = 48;
/** Max characters retained for quota bar label. */
const MAX_QUOTA_LABEL_LEN = 40;
/** Max characters retained for quota bar note. */
const MAX_QUOTA_NOTE_LEN = 80;
/** Max characters retained for model name suffix in quota bar label. */
const MAX_MODEL_TAG_LEN = 24;
/** Threshold distinguishing epoch milliseconds (> 1e12) from epoch seconds. */
const EPOCH_MS_THRESHOLD = 1e12;
/** Milliseconds per second. */
const MS_PER_SECOND = 1_000;
/** Seconds per minute. */
const SECONDS_PER_MINUTE = 60;
/** Minutes per hour. */
const MINUTES_PER_HOUR = 60;
/** Hours per 5-hour sliding quota window. */
const FIVE_HOUR_WINDOW_MINUTES = 5 * MINUTES_PER_HOUR;
/** Minutes per day (24h). */
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
/** Seconds per day (24h), also used as threshold distinguishing ms vs s in relative durations. */
const SECONDS_PER_DAY = MINUTES_PER_DAY * SECONDS_PER_MINUTE;
/** Minutes per week (7d). */
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
/** Days in standard monthly quota window (30d). */
const DAYS_PER_MONTH = 30;
/** Minutes per month (30d = 43,200 min). */
const MINUTES_PER_MONTH = DAYS_PER_MONTH * MINUTES_PER_DAY;
/** Percentage scaling/rounding constants. */
const PCT_MIN = 0;
const PCT_MAX = 100;
const PCT_ROUND_SCALE = 10;
/** HTTP auth failure status codes indicating expired/invalid subscription credentials. */
const HTTP_STATUS_UNAUTHORIZED = 401;
const HTTP_STATUS_FORBIDDEN = 403;
/** Default max Codex rollout files scanned for recent `rate_limits`. */
const DEFAULT_CODEX_ROLLOUT_MAX_FILES = 5;
/** Hard upper bound on Codex rollout files scanned per call. */
const MAX_CODEX_ROLLOUT_FILES_LIMIT = 20;
/** Default tail bytes read per Codex rollout `.jsonl` file (128 KiB). */
const DEFAULT_CODEX_ROLLOUT_TAIL_BYTES = 128 * 1024;
/** Probe two 4 KiB pages for the newest token event before reading the rest of the tail budget. */
const CODEX_ROLLOUT_PROBE_BYTES = 8 * 1024;
/** Min/max bounds on rollout tail read size. */
const MIN_CODEX_ROLLOUT_TAIL_BYTES = 1024;
const MAX_CODEX_ROLLOUT_TAIL_BYTES = 1024 * 1024;
/** Max directory recursion depth under `<codexHome>/sessions/` (`YYYY/MM/DD/rollout-*.jsonl`). */
const MAX_CODEX_SESSIONS_SCAN_DEPTH = 4;
/** Max filesystem entries walked when discovering recent Codex rollout files. */
const MAX_CODEX_SESSIONS_SCAN_ENTRIES = 2_048;
/** Max discovered rollout candidates stat'd for exact mtime ordering. */
const MAX_CODEX_STAT_CANDIDATES = 40;
/** Max HTTP response body bytes accepted from OAuth usage endpoints (128 KiB). */
const MAX_QUOTA_HTTP_BYTES = 128 * 1024;
/** Official Anthropic API hostname; any other `ANTHROPIC_BASE_URL` implies a third-party gateway. */
const ANTHROPIC_OFFICIAL_HOST = "api.anthropic.com";
/** Official Anthropic OAuth usage endpoint. */
const ANTHROPIC_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** Required Anthropic beta header for OAuth usage queries. */
const ANTHROPIC_OAUTH_BETA_HEADER = "oauth-2025-04-20";
/** Official Codex OAuth usage endpoint for the currently signed-in account. */
const CODEX_WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
/** Official GitHub Copilot internal user/quota endpoint. */
const COPILOT_USAGE_URL = "https://api.github.com/copilot_internal/user";
/** GitHub Copilot editor metadata headers expected by `copilot_internal/user`. */
const COPILOT_EDITOR_VERSION = "vscode/1.99.0";
const COPILOT_USER_AGENT = "GitHubCopilotChat/0.26.7";
/** Official Kimi Code usage endpoint. */
const KIMI_CODE_USAGE_URL = "https://api.kimi.com/coding/v1/usages";
/** Official MiniMax Coding Plan remaining quota endpoint. */
const MINIMAX_CODING_PLAN_URL = "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains";
/** Strictly required API key prefix for MiniMax Coding Plan token-plan keys. */
const MINIMAX_CODING_PLAN_KEY_PREFIX = "sk-cp-";
/** Official OpenRouter API key metadata/usage endpoint. */
const OPENROUTER_KEY_USAGE_URL = "https://openrouter.ai/api/v1/key";
/** Official DeepSeek account balance endpoint. */
const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";
/** Known MiniMax auth error status codes returned in `base_resp.status_code`. */
const MINIMAX_AUTH_ERROR_CODES = new Set<number>([
  HTTP_STATUS_UNAUTHORIZED,
  HTTP_STATUS_FORBIDDEN,
  1004,
  2049,
]);

const AGY_UNSUPPORTED_USAGE_RE =
  /(?:unexpected\s+argument|unrecognized\s+(?:sub)?command|unknown\s+(?:sub)?command)\s*:?\s*['"`]?usage['"`]?/i;
const SECRET_LIKE_ACCOUNT_CASE_SENSITIVE_RE =
  /^(?:eyJ[A-Za-z0-9_-]{3,}(?:\.[A-Za-z0-9_-]+)*|gh[pousr]_[A-Za-z0-9_-]{3,}|github_pat_[A-Za-z0-9_-]{3,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_-]+)/;
const SECRET_LIKE_ACCOUNT_CASE_INSENSITIVE_RE = /^(?:Bearer\s+|sk-[A-Za-z0-9_-]{3,})/i;
const EMBEDDED_SECRET_TOKEN_CASE_SENSITIVE_RE =
  /(?:^|[\s:=,"'(])(?:eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)*|gh[pousr]_[A-Za-z0-9_-]{4,}|github_pat_[A-Za-z0-9_-]{4,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_-]+)/;
const EMBEDDED_SECRET_TOKEN_CASE_INSENSITIVE_RE = /(?:^|[\s:=,"'(])(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]{4,})/i;
const INLINE_EMAIL_RE = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const PHONE_LIKE_LABEL_RE = /^\+?(?:\d[\s-]?){10,15}$/;
const PHONE_VISIBLE_PREFIX_CHARS = 3;
const PHONE_VISIBLE_SUFFIX_CHARS = 4;

export type { HostSubscriptionAccount, HostSubscriptionAccountStatus };

export type QuotaSourceId =
  | "agy"
  | "codex"
  | "claude"
  | "omp"
  | "pi"
  | "gemini"
  | "copilot"
  | "kimi"
  | "minimax"
  | "openrouter"
  | "deepseek"
  | "local_accounts";

const ALL_QUOTA_SOURCES: readonly QuotaSourceId[] = [
  "agy",
  "codex",
  "claude",
  "omp",
  "pi",
  "gemini",
  "copilot",
  "kimi",
  "minimax",
  "openrouter",
  "deepseek",
  "local_accounts",
];

const AGGREGATOR_QUOTA_SOURCES = new Set<string>(["omp", "pi"]);

const EVEN_HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;

interface CachedWindow {
  at: number;
  data: { rows: UsageRow[]; total: UsageRow };
}

interface SourceQuotaCacheEntry {
  /** True only for windows from the authenticated WHAM endpoint, never a rollout. */
  whamVerified?: boolean;
  at: number;
  ttlMs: number;
  bars: AgentQuotaBar[];
  accounts: HostSubscriptionAccount[];
}

export interface CodexOAuthDetection {
  isOAuth: boolean;
  accountLabel?: string;
  accountKey?: string;
  workspaceKey?: string;
  accessToken?: string;
  accountId?: string;
  plan?: string;
}

export interface PiOAuthProvider {
  provider: string;
  account?: string;
  accountKey?: string;
  workspaceKey?: string;
  accessToken?: string;
  accountId?: string;
}

export interface ClaudeOAuthDetection {
  isOAuth: boolean;
  accessToken?: string;
  account?: string;
  accountKey?: string;
  workspaceKey?: string;
  plan?: string;
}

export interface AntigravityOAuthInfo {
  hasOAuth: boolean;
  account?: string;
  accountKey?: string;
  plan?: string;
}

export type QuotaCliName = "omp" | "agy" | "gh";

export interface ResolveQuotaCliCandidatesOptions {
  pathEnv?: string;
  commonBinDirs?: readonly string[];
  realpathImpl?: (p: string) => string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export interface GeminiOAuthDetection {
  isOAuth: boolean;
  account?: string;
  expired?: boolean;
}

export interface KimiOAuthDetection {
  isOAuth: boolean;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  expired?: boolean;
  account?: string;
  plan?: string;
}

export interface OpenCodeAuthKeys {
  openrouterKey?: string;
  deepseekKey?: string;
  minimaxCodingPlanKey?: string;
  otherProviders: Array<{ provider: string; authType: string; account?: string }>;
}

export type ClaudeKeychainExec = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; signal?: AbortSignal },
) => Promise<{ stdout: string } | string>;

const windowCache = new Map<string, CachedWindow>();
const windowInFlight = new Map<string, Promise<{ rows: UsageRow[]; total: UsageRow } | null>>();
const sourceQuotaCache = new Map<QuotaSourceId, SourceQuotaCacheEntry>();
const sourceInFlight = new Map<QuotaSourceId, { controller: AbortController; promise: Promise<AgentQuotaBar[]>; startedAt: number }>();
const binPathCache = new Map<string, { at: number; bin: string | null }>();
let hostQuotasSnapshot: HostQuotasResult | null = null;
let quotaCacheEpoch = 0;
let usageQuotaRevision = 0;
let codexAuth: {
  stamp: string;
  identity: string;
  isOAuth: boolean;
  mtimeMs: number;
  requireAccountId: boolean;
} | undefined;
let piAuthStamp: string | undefined;
const quotaCircuitBreaker = new QuotaSourceCircuitBreaker();
const quotaProjectionMemo = new QuotaProjectionMemo();
let hostQuotaSyncHook: ((source: QuotaSourceId, bars: readonly AgentQuotaBar[], meta?: Pick<HostQuotaSyncNotification, "status" | "statusNote" | "retryAfterMs">) => void) | null = null;
let quotaSyncHookDepth = 0;

export function registerHostQuotaSyncHook(
  hook: ((source: QuotaSourceId, bars: readonly AgentQuotaBar[], meta?: Pick<HostQuotaSyncNotification, "status" | "statusNote" | "retryAfterMs">) => void) | null,
): void { hostQuotaSyncHook = hook; }

function setSourceQuotaCache(source: QuotaSourceId, entry: SourceQuotaCacheEntry, syncMeta?: Pick<HostQuotaSyncNotification, "status" | "statusNote" | "retryAfterMs">): void {
  sourceQuotaCache.set(source, entry);
  hostQuotasSnapshot = null; quotaProjectionMemo.clear();
  if (source === "codex" || source === "pi") usageQuotaRevision++;
  if (hostQuotaSyncHook && quotaSyncHookDepth === 0 && (source === "claude" || source === "codex" || source === "agy")) {
    quotaSyncHookDepth += 1;
    try { hostQuotaSyncHook(source, entry.bars, syncMeta); } catch {} finally { quotaSyncHookDepth -= 1; }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function nonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampUsedPct(raw: number): number {
  return Math.max(PCT_MIN, Math.min(PCT_MAX, Math.round(raw * PCT_ROUND_SCALE) / PCT_ROUND_SCALE));
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > EPOCH_MS_THRESHOLD ? Math.round(raw) : Math.round(raw * MS_PER_SECOND);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n > EPOCH_MS_THRESHOLD ? Math.round(n) : Math.round(n * MS_PER_SECOND);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

/** Parses a reset timestamp and rejects invalid or epoch-zero (`< 2000-01-01T00:00:00Z`) sentinels. */
function parseValidResetTimestampMs(raw: unknown): number | undefined {
  const ms = parseTimestampMs(raw);
  if (ms === undefined || ms < MIN_VALID_RESET_EPOCH_MS) return undefined;
  return ms;
}

function defaultCodexHome(homeDir = homedir()): string {
  return process.env.CODEX_HOME?.trim() || join(homeDir, ".codex");
}

function defaultPiHome(homeDir = homedir()): string {
  return join(homeDir, ".pi");
}

function defaultClaudeHome(homeDir = homedir()): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || join(homeDir, ".claude");
}

function parseFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isSecretLikeString(trimmed: string): boolean {
  return (
    SECRET_LIKE_ACCOUNT_CASE_SENSITIVE_RE.test(trimmed) ||
    SECRET_LIKE_ACCOUNT_CASE_INSENSITIVE_RE.test(trimmed)
  );
}

function hasEmbeddedSecretToken(text: string): boolean {
  return (
    EMBEDDED_SECRET_TOKEN_CASE_SENSITIVE_RE.test(text) ||
    EMBEDDED_SECRET_TOKEN_CASE_INSENSITIVE_RE.test(text)
  );
}

/**
 * Redacts email addresses (`us***@example.com`) and phone numbers (`138****5678`), and
 * rejects secret/token-shaped strings (`Bearer `, `sk-`, `gho_`, `ghu_`, `ghp_`, `eyJ`, `AIza`, `ya29.`)
 * so OAuth credentials and raw PII never leave `hostd`.
 */
export function sanitizeAccountLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (isSecretLikeString(trimmed)) return undefined;
  if (trimmed.includes("@")) {
    const [local, domain] = trimmed.split("@");
    if (local && local.endsWith(EMAIL_MASK_SUFFIX) && local.length <= MAX_MASKED_EMAIL_LOCAL_LEN) {
      return domain ? `${local}@${domain}` : local;
    }
    const masked =
      local && local.length > EMAIL_VISIBLE_PREFIX_CHARS
        ? `${local.slice(0, EMAIL_VISIBLE_PREFIX_CHARS)}${EMAIL_MASK_SUFFIX}`
        : EMAIL_MASK_SUFFIX;
    return domain ? `${masked}@${domain}` : masked;
  }
  if (PHONE_LIKE_LABEL_RE.test(trimmed)) {
    const compact = trimmed.replace(/[\s-]+/g, "");
    const prefix = compact.slice(0, PHONE_VISIBLE_PREFIX_CHARS);
    const suffix = compact.slice(-PHONE_VISIBLE_SUFFIX_CHARS);
    return `${prefix}****${suffix}`;
  }
  return trimmed.slice(0, MAX_ACCOUNT_LABEL_LEN);
}

/**
 * Sanitizes free-form metadata text (`plan`, `statusNote`, `balanceText`, `note`):
 * drops strings containing secret/token patterns, redacts inline email addresses, and bounds length.
 */
function sanitizeSafeText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (isSecretLikeString(trimmed) || hasEmbeddedSecretToken(trimmed)) return undefined;
  const redacted = trimmed.replace(INLINE_EMAIL_RE, (email) => sanitizeAccountLabel(email) ?? "***");
  const clean = redacted.replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, maxLen) : undefined;
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(decoded);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractJwtClaims(token: unknown): { accountLabel?: string; rawEmail?: string; accountId?: string; workspaceId?: string; planType?: string } {
  const payload = decodeJwtPayload(token);
  if (!payload) return {};
  const authClaim = isRecord(payload["https://api.openai.com/auth"])
    ? (payload["https://api.openai.com/auth"] as Record<string, unknown>) : undefined;
  const profileClaim = isRecord(payload["https://api.openai.com/profile"])
    ? (payload["https://api.openai.com/profile"] as Record<string, unknown>) : undefined;
  const emailCandidate = payload.email ?? profileClaim?.email ?? authClaim?.email ?? payload.preferred_username ?? payload.upn;
  const rawEmail = nonEmptyString(emailCandidate);
  const accountLabel = sanitizeAccountLabel(emailCandidate);
  const accountId = nonEmptyString(authClaim?.chatgpt_account_id ?? payload.account_id);
  const workspaceId = nonEmptyString(authClaim?.chatgpt_org_id ?? authClaim?.organization_id ?? authClaim?.workspace_id ?? payload.org_id ?? payload.workspace_id);
  const planType = nonEmptyString(authClaim?.chatgpt_plan_type ?? payload.plan_type);
  return {
    ...(accountLabel ? { accountLabel } : {}), ...(rawEmail ? { rawEmail } : {}),
    ...(accountId ? { accountId } : {}), ...(workspaceId ? { workspaceId } : {}), ...(planType ? { planType } : {}),
  };
}

function findOptionalSanitizedAccount(obj: Record<string, unknown>): string | undefined {
  const direct = sanitizeAccountLabel(
    obj.account ??
      obj.id_token_email ??
      obj.idTokenEmail ??
      obj.email ??
      obj.userEmail ??
      obj.user_email ??
      obj.accountEmail ??
      obj.account_email ??
      obj.redactedAccount,
  );
  if (direct) return direct;
  for (const nestedKey of ["user", "account", "metadata", "profile", "account_info"] as const) {
    const nested = obj[nestedKey];
    if (!isRecord(nested)) continue;
    const hit = sanitizeAccountLabel(
      nested.id_token_email ??
        nested.idTokenEmail ??
        nested.email ??
        nested.account ??
        nested.userEmail ??
        nested.user_email ??
        nested.label ??
        nested.name,
    );
    if (hit) return hit;
  }
  return undefined;
}

function parsePositiveMinutes(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  const rounded = Math.round(raw);
  return rounded > 0 ? rounded : undefined;
}

function parsePositiveSecondsAsMinutes(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  const rounded = Math.round(raw / SECONDS_PER_MINUTE);
  return rounded > 0 ? rounded : undefined;
}

function extractExplicitWindowMinutes(item: Record<string, unknown>): number | undefined {
  return (
    parsePositiveMinutes(item.windowMinutes) ??
    parsePositiveMinutes(item.window_minutes) ??
    parsePositiveSecondsAsMinutes(item.windowSeconds) ??
    parsePositiveSecondsAsMinutes(item.window_seconds) ??
    parsePositiveSecondsAsMinutes(item.limit_window_seconds) ??
    parsePositiveSecondsAsMinutes(item.limitWindowSeconds)
  );
}

function inferOmpSpecialPlan(rawProvider: string): string | undefined {
  const slug = rawProvider.trim().toLowerCase();
  if (slug === "google-ai-ultra") return "Google AI Ultra";
  if (slug === "google-antigravity") return "Antigravity";
  return undefined;
}

/**
 * Parses `omp usage --json --redact` output into both normalized `AgentQuotaBar[]` and
 * `HostSubscriptionAccount[]` (including `accountsWithoutUsage` entries such as `google-ai-ultra`).
 * Never forwards secrets or raw emails.
 */
export function parseOmpUsageReport(raw: string): {
  bars: AgentQuotaBar[];
  accounts: HostSubscriptionAccount[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { bars: [], accounts: [] };
  }
  if (!isRecord(parsed)) return { bars: [], accounts: [] };

  const bars: AgentQuotaBar[] = [];
  const accounts: HostSubscriptionAccount[] = [];

  const reports = parsed.reports;
  if (Array.isArray(reports)) {
    for (const r of reports) {
      if (!r || typeof r !== "object") continue;
      const rec = r as Record<string, unknown>;
      const provider = String(rec.provider ?? rec.providerId ?? rec.id ?? "").trim();
      if (!provider) continue;
      const rawAccountInput = rec.account ?? rec.email ?? rec.label ?? rec.credentialId ?? rec.redactedAccount;
      const rawAccountStr = nonEmptyString(rawAccountInput);
      const rawWorkspaceStr = nonEmptyString(rec.workspaceId ?? rec.workspace ?? rec.orgId ?? rec.organizationId);
      const account = sanitizeAccountLabel(rawAccountInput);
      const canonProvider = canonicalQuotaProvider(provider);
      const ompWorkspaceKey = rawWorkspaceStr ? deriveQuotaIdentityKey("ws", rawWorkspaceStr) : undefined;
      const ompAccountKey =
        rawAccountStr && account && !/\*{3,}/.test(rawAccountStr)
          ? deriveQuotaIdentityKey(canonProvider, rawAccountStr, rawWorkspaceStr)
          : undefined;
      const plan = sanitizeSafeText(rec.plan ?? rec.tier ?? rec.planName ?? inferOmpSpecialPlan(provider), MAX_ACCOUNT_PLAN_LEN);

      const bucketList: unknown[] = [];
      if (Array.isArray(rec.windows)) {
        bucketList.push(...rec.windows);
      } else if (Array.isArray(rec.buckets)) {
        bucketList.push(...rec.buckets);
      } else if (Array.isArray(rec.limits)) {
        bucketList.push(...rec.limits);
      } else if (Array.isArray(rec.groups)) {
        for (const grp of rec.groups) {
          if (!isRecord(grp) || !Array.isArray(grp.buckets)) continue;
          const grpName = nonEmptyString(grp.name ?? grp.label ?? grp.title ?? grp.id);
          for (const b of grp.buckets) {
            if (!isRecord(b)) continue;
            bucketList.push(grpName && !b.group ? { ...b, group: grpName } : b);
          }
        }
      } else {
        bucketList.push(rec);
      }

      const providerSlug = provider.toLowerCase();
      const isGooglePrimaryOmp =
        providerSlug === "google-ai-ultra" ||
        providerSlug === "google-antigravity" ||
        providerSlug === "antigravity";

      let reportBarCount = 0;
      for (const b of bucketList) {
        if (!b || typeof b !== "object") continue;
        const item = b as Record<string, unknown>;
        if (
          item.disabled === true ||
          item.enabled === false ||
          (typeof item.status === "string" && item.status.trim().toLowerCase() === "disabled")
        ) {
          continue;
        }
        const rawPct =
          typeof item.usedPct === "number"
            ? item.usedPct
            : typeof item.usedPercent === "number"
              ? item.usedPercent
              : typeof item.percent === "number"
                ? item.percent
                : typeof item.used_pct === "number"
                  ? item.used_pct
                  : typeof item.utilization === "number"
                    ? item.utilization * (item.utilization <= 1 ? PCT_MAX : 1)
                    : parseAgyBucketUsedPct(item);
        if (rawPct === undefined || !Number.isFinite(rawPct)) continue;
        const clamped = clampUsedPct(rawPct);
        const label =
          String(item.label ?? item.window ?? item.name ?? "额度占用")
            .trim()
            .slice(0, MAX_QUOTA_LABEL_LEN) || "额度占用";
        const resetAt = parseTimestampMs(
          item.resetAt ?? item.reset_at ?? item.resetsAt ?? item.resets_at ?? item.resetTime ?? item.reset_time,
        );
        const note = sanitizeSafeText(item.note, MAX_QUOTA_NOTE_LEN);
        const windowMinutes =
          extractExplicitWindowMinutes(item) ??
          inferQuotaWindowMinutes({ label }) ??
          (typeof item.window === "string" ? inferQuotaWindowMinutes({ label: item.window }) : undefined);
        const groupHint = nonEmptyString(item.group);
        const agySecondary =
          isGooglePrimaryOmp &&
          Boolean(
            (groupHint && /claude|gpt|openai|anthropic|3p|third[\s_-]?party/i.test(groupHint)) ||
              /claude\s*(?:\/|&|\band\b)\s*gpt/i.test(label),
          );
        if (bars.length < MAX_QUOTA_BARS) {
          bars.push({
            provider,
            ...(account ? { account } : {}),
            ...(ompAccountKey ? { accountKey: ompAccountKey } : {}),
            ...(ompWorkspaceKey ? { workspaceKey: ompWorkspaceKey } : {}),
            label,
            usedPct: clamped,
            ...(resetAt ? { resetAt } : {}),
            ...(note ? { note } : {}),
            ...(windowMinutes !== undefined ? { windowMinutes } : {}),
            ...(isGooglePrimaryOmp ? { focusTier: agySecondary ? "secondary" : "primary" } : {}),
            source: "omp",
          });
          reportBarCount += 1;
        }
      }

      accounts.push({
        id: `omp:${provider.toLowerCase()}${ompAccountKey ? `:${ompAccountKey}${ompWorkspaceKey ? `:${ompWorkspaceKey}` : ""}` : account ? `:${account}` : ""}`,
        provider: canonProvider,
        source: "omp",
        ...(account ? { account } : {}),
        ...(ompAccountKey ? { accountKey: ompAccountKey } : {}),
        ...(ompWorkspaceKey ? { workspaceKey: ompWorkspaceKey } : {}),
        ...(plan ? { plan } : {}),
        status: reportBarCount > 0 ? "ok" : "no_quota_api",
        ...(reportBarCount === 0 ? { statusNote: "OMP 已登记账号，暂无实时百分比接口" } : {}),
        quotaCount: reportBarCount,
      });
    }
  }

  const withoutUsage = parsed.accountsWithoutUsage;
  if (Array.isArray(withoutUsage)) {
    for (const entry of withoutUsage) {
      let rawProvider = "";
      let account: string | undefined;
      let rawAccountStr: string | undefined;
      let rawWorkspaceStr: string | undefined;
      let plan: string | undefined;
      let reason: string | undefined;

      if (typeof entry === "string") {
        rawProvider = entry.trim();
        plan = inferOmpSpecialPlan(rawProvider);
      } else if (isRecord(entry)) {
        rawProvider = String(entry.provider ?? entry.providerId ?? entry.id ?? "").trim();
        const rawAcc = entry.account ?? entry.email ?? entry.label ?? entry.credentialId ?? entry.redactedAccount;
        rawAccountStr = nonEmptyString(rawAcc);
        rawWorkspaceStr = nonEmptyString(entry.workspaceId ?? entry.workspace ?? entry.orgId ?? entry.organizationId);
        account = sanitizeAccountLabel(rawAcc);
        plan = sanitizeSafeText(
          entry.plan ?? entry.tier ?? entry.planName ?? inferOmpSpecialPlan(rawProvider),
          MAX_ACCOUNT_PLAN_LEN,
        );
        reason = sanitizeSafeText(entry.reason ?? entry.statusNote ?? entry.note, MAX_ACCOUNT_STATUS_NOTE_LEN);
      }

      if (!rawProvider || isSecretLikeString(rawProvider)) continue;
      const canonProvider = canonicalQuotaProvider(rawProvider);
      const ompWorkspaceKey = rawWorkspaceStr ? deriveQuotaIdentityKey("ws", rawWorkspaceStr) : undefined;
      const ompAccountKey =
        rawAccountStr && account && !/\*{3,}/.test(rawAccountStr)
          ? deriveQuotaIdentityKey(canonProvider, rawAccountStr, rawWorkspaceStr)
          : undefined;
      accounts.push({
        id: `omp:${rawProvider.toLowerCase()}${ompAccountKey ? `:${ompAccountKey}${ompWorkspaceKey ? `:${ompWorkspaceKey}` : ""}` : account ? `:${account}` : ""}`,
        provider: canonProvider,
        source: "omp",
        ...(account ? { account } : {}),
        ...(ompAccountKey ? { accountKey: ompAccountKey } : {}),
        ...(ompWorkspaceKey ? { workspaceKey: ompWorkspaceKey } : {}),
        ...(plan ? { plan } : {}),
        status: "no_quota_api",
        statusNote: reason ?? "OMP 已登记账号，暂无实时百分比接口",
        quotaCount: 0,
      });
    }
  }

  return { bars, accounts };
}

/** Parses `omp usage --json --redact` output defensively without forwarding secrets or emails. */
export function parseOmpUsageJson(raw: string): AgentQuotaBar[] {
  return parseOmpUsageReport(raw).bars;
}

/** Detects older `agy` CLI (<1.5.22) errors where the `usage` subcommand does not exist. */
export function isAgyUsageUnsupportedError(stderrOrMsg: string): boolean {
  if (typeof stderrOrMsg !== "string" || !stderrOrMsg.trim()) return false;
  return AGY_UNSUPPORTED_USAGE_RE.test(stderrOrMsg);
}

const AGY_THIRD_PARTY_GROUP_RE = /claude|gpt|openai|anthropic|\b3p\b|third[\s_-]?party/i;
const AGY_GOOGLE_PRIMARY_GROUP_RE =
  /gemini|google|antigravity|\bagy\b|ultra|argon|neon|carbon|hydrogen|credits?|overall|default|plan|primary/i;

function classifyAgyGroup(groupRaw: string): {
  provider: string;
  groupTag: string;
  originProvider: string;
  focusTier: QuotaFocusTier;
} {
  if (/gemini/i.test(groupRaw)) {
    return {
      provider: "google",
      groupTag: "Gemini",
      originProvider: "antigravity",
      focusTier: "primary",
    };
  }
  if (AGY_THIRD_PARTY_GROUP_RE.test(groupRaw)) {
    return {
      provider: "claude",
      groupTag: "Claude/GPT",
      originProvider: "antigravity",
      focusTier: "secondary",
    };
  }
  if (AGY_GOOGLE_PRIMARY_GROUP_RE.test(groupRaw)) {
    return {
      provider: "google",
      groupTag: groupRaw.slice(0, MAX_AGY_GROUP_TAG_LEN),
      originProvider: "antigravity",
      focusTier: "primary",
    };
  }
  const provider =
    groupRaw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "antigravity";
  return {
    provider,
    groupTag: groupRaw.slice(0, MAX_AGY_GROUP_TAG_LEN),
    originProvider: "antigravity",
    focusTier: "primary",
  };
}

function classifyAgyWindow(metricRaw: string): { windowTag: string; windowMinutes?: number } {
  if (/five\s*hour|5\s*h(?:our)?/i.test(metricRaw)) {
    return { windowTag: "5h", windowMinutes: FIVE_HOUR_WINDOW_MINUTES };
  }
  if (/week(?:ly)?|7\s*d(?:ay)?/i.test(metricRaw)) {
    return { windowTag: "7d", windowMinutes: MINUTES_PER_WEEK };
  }
  if (/dai?ly|24\s*h(?:our)?|1\s*d(?:ay)?/i.test(metricRaw)) {
    return { windowTag: "24h", windowMinutes: MINUTES_PER_DAY };
  }
  if (/month(?:ly)?|30\s*d(?:ay)?/i.test(metricRaw)) {
    return { windowTag: "30d", windowMinutes: MINUTES_PER_MONTH };
  }
  const windowTag =
    metricRaw
      .replace(/\b(?:limit\s+remaining|remaining|limit|left)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim() || "额度";
  const inferred = inferQuotaWindowMinutes({ label: metricRaw });
  return {
    windowTag,
    ...(inferred !== undefined ? { windowMinutes: inferred } : {}),
  };
}

function parseAgyBucketUsedPct(bucket: Record<string, unknown>): number | undefined {
  const remainingFrac = parseFiniteNumber(bucket.remaining_fraction ?? bucket.remainingFraction);
  if (remainingFrac !== undefined) {
    return clampUsedPct((1 - remainingFrac) * PCT_MAX);
  }
  const usedFrac = parseFiniteNumber(bucket.used_fraction ?? bucket.usedFraction);
  if (usedFrac !== undefined) {
    return clampUsedPct(usedFrac * PCT_MAX);
  }
  const remainingPct = parseFiniteNumber(
    bucket.remaining_percent ?? bucket.remainingPercent ?? bucket.remaining_pct ?? bucket.remainingPct,
  );
  if (remainingPct !== undefined) {
    return clampUsedPct(PCT_MAX - remainingPct);
  }
  const usedPct = parseFiniteNumber(
    bucket.used_percent ?? bucket.usedPercent ?? bucket.used_pct ?? bucket.usedPct,
  );
  if (usedPct !== undefined) {
    return clampUsedPct(usedPct);
  }
  return undefined;
}

function isValidAgyUsageJsonResponse(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw.trim());
    if (!isRecord(parsed)) return false;
    if (typeof parsed.status === "string") {
      return parsed.status.trim().toUpperCase() === "SUCCESS";
    }
    const commandData = isRecord(parsed.command) && isRecord(parsed.command.data) ? parsed.command.data : null;
    const rootData = isRecord(parsed.data) ? parsed.data : null;
    return (
      Array.isArray(commandData?.groups) ||
      Array.isArray(rootData?.groups) ||
      Array.isArray(parsed.groups) ||
      typeof parsed.response === "string"
    );
  } catch {
    return false;
  }
}

/**
 * Parses `agy usage --json` output into normalized `AgentQuotaBar[]`.
 * Prefers structured `command.data.groups[].buckets[]` (or `data.groups[]` / `groups[]`) for exact
 * `remaining_fraction` precision, falling back to the TSV `response` line parser when structured
 * groups are absent, and filters out invalid/epoch-zero (`1970-01-01`) reset timestamps.
 */
export function parseAgyUsageJson(raw: string): AgentQuotaBar[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  if (typeof parsed.status === "string" && parsed.status.trim().toUpperCase() !== "SUCCESS") {
    return [];
  }

  const commandData = isRecord(parsed.command) && isRecord(parsed.command.data) ? parsed.command.data : null;
  const rootData = isRecord(parsed.data) ? parsed.data : null;
  const account =
    findOptionalSanitizedAccount(parsed) ??
    (commandData ? findOptionalSanitizedAccount(commandData) : undefined) ??
    (rootData ? findOptionalSanitizedAccount(rootData) : undefined);

  const structuredGroups = Array.isArray(commandData?.groups)
    ? commandData.groups
    : Array.isArray(rootData?.groups)
      ? rootData.groups
      : Array.isArray(parsed.groups)
        ? parsed.groups
        : null;

  const bars: AgentQuotaBar[] = [];
  if (structuredGroups) {
    for (const rawGroup of structuredGroups) {
      if (!isRecord(rawGroup)) continue;
      const buckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : null;
      if (!buckets) continue;
      const groupName = nonEmptyString(rawGroup.name ?? rawGroup.label ?? rawGroup.title ?? rawGroup.id) ?? "";

      for (const rawBucket of buckets) {
        if (!isRecord(rawBucket)) continue;
        if (
          rawBucket.disabled === true ||
          rawBucket.enabled === false ||
          (typeof rawBucket.status === "string" && rawBucket.status.trim().toLowerCase() === "disabled")
        ) {
          continue;
        }
        const usedPct = parseAgyBucketUsedPct(rawBucket);
        if (usedPct === undefined) continue;

        const effectiveGroup = groupName || nonEmptyString(rawBucket.group ?? rawBucket.id) || "antigravity";
        const { provider, groupTag, originProvider, focusTier } = classifyAgyGroup(effectiveGroup);

        const windowHint =
          nonEmptyString(rawBucket.window) ??
          nonEmptyString(rawBucket.name) ??
          nonEmptyString(rawBucket.label) ??
          nonEmptyString(rawBucket.id) ??
          "";
        let win = classifyAgyWindow(windowHint);
        if (win.windowMinutes === undefined) {
          const altHint = nonEmptyString(rawBucket.name ?? rawBucket.label ?? rawBucket.id);
          if (altHint && altHint !== windowHint) {
            const alt = classifyAgyWindow(altHint);
            if (alt.windowMinutes !== undefined) win = alt;
          }
        }
        const windowMinutes = extractExplicitWindowMinutes(rawBucket) ?? win.windowMinutes;
        const label = `${win.windowTag} · ${groupTag}`.slice(0, MAX_QUOTA_LABEL_LEN);
        const resetAt = parseValidResetTimestampMs(
          rawBucket.reset_time ??
            rawBucket.resetTime ??
            rawBucket.reset_at ??
            rawBucket.resetAt ??
            rawBucket.resets_at ??
            rawBucket.resetsAt,
        );

        bars.push({
          provider,
          ...(account ? { account } : {}),
          label,
          usedPct,
          ...(resetAt ? { resetAt } : {}),
          ...(windowMinutes !== undefined ? { windowMinutes } : {}),
          source: "agy",
          originProvider,
          focusTier,
        });
        if (bars.length >= MAX_QUOTA_BARS) return bars;
      }
    }
    if (bars.length > 0) return bars;
  }

  const responseText = typeof parsed.response === "string" ? parsed.response : "";
  if (!responseText.trim()) return [];

  for (const rawLine of responseText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = rawLine.split("\t").map((c) => c.trim());
    const groupRaw = cols[0] ?? "";
    const metricRaw = cols[1] ?? "";
    const pctRaw = cols[2] ?? "";
    const resetRaw = cols[3] ?? "";
    if (!groupRaw || !metricRaw || !pctRaw) continue;

    const pctMatch = /^(-?\d+(?:\.\d+)?)\s*%?$/.exec(pctRaw);
    if (!pctMatch) continue;
    const parsedNum = Number(pctMatch[1]);
    if (!Number.isFinite(parsedNum)) continue;

    const isExplicitUsed = /\b(?:used|utilization)\b/i.test(metricRaw) && !/\b(?:remaining|left)\b/i.test(metricRaw);
    const usedPct = clampUsedPct(isExplicitUsed ? parsedNum : PCT_MAX - parsedNum);
    const { provider, groupTag, originProvider, focusTier } = classifyAgyGroup(groupRaw);
    const { windowTag, windowMinutes } = classifyAgyWindow(metricRaw);

    const label = `${windowTag} · ${groupTag}`.slice(0, MAX_QUOTA_LABEL_LEN);
    const resetAt = parseValidResetTimestampMs(resetRaw);

    bars.push({
      provider,
      ...(account ? { account } : {}),
      label,
      usedPct,
      ...(resetAt ? { resetAt } : {}),
      ...(windowMinutes !== undefined ? { windowMinutes } : {}),
      source: "agy",
      originProvider,
      focusTier,
    });
    if (bars.length >= MAX_QUOTA_BARS) return bars;
  }
  return bars;
}

function readAntigravityTokenFile(filePath: string): { exists: boolean; account?: string; accountKey?: string; plan?: string } {
  const raw = readNonEmptySmallFile(filePath);
  if (!raw) return { exists: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Plain non-JSON token file: valid presence marker, never expose raw token contents.
    return { exists: true };
  }

  if (!isRecord(parsed)) return { exists: true };

  const tokenObj = isRecord(parsed.token) ? parsed.token : null;
  const topJwt = extractJwtClaims(parsed.id_token ?? parsed.idToken);
  const nestedJwt = tokenObj ? extractJwtClaims(tokenObj.id_token ?? tokenObj.idToken) : {};
  const rawEmail = nonEmptyString(parsed.id_token_email ?? parsed.idTokenEmail ?? parsed.email ?? parsed.account) ?? topJwt.rawEmail ?? nestedJwt.rawEmail;
  const account = sanitizeAccountLabel(rawEmail) ?? findOptionalSanitizedAccount(parsed) ?? topJwt.accountLabel ?? nestedJwt.accountLabel ?? (tokenObj ? findOptionalSanitizedAccount(tokenObj) : undefined);
  const accountKey = deriveQuotaIdentityKey("google", rawEmail ?? topJwt.accountId ?? nestedJwt.accountId, topJwt.workspaceId ?? nestedJwt.workspaceId);
  const plan = sanitizeSafeText(parsed.plan ?? parsed.tier ?? parsed.plan_name ?? parsed.planName ?? parsed.subscription_tier, MAX_ACCOUNT_PLAN_LEN);
  return { exists: true, ...(account ? { account } : {}), ...(accountKey ? { accountKey } : {}), ...(plan ? { plan } : {}) };
}

export function readAntigravityOAuthInfo(homeDir = homedir()): AntigravityOAuthInfo {
  const tokenPaths = [join(homeDir, ".gemini", "antigravity", "antigravity-oauth-token"), join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token")];
  let hasOAuth = false, account: string | undefined, accountKey: string | undefined, plan: string | undefined;
  for (const tokenPath of tokenPaths) {
    const info = readAntigravityTokenFile(tokenPath);
    if (!info.exists) continue;
    hasOAuth = true;
    if (!account && info.account) account = info.account;
    if (!accountKey && info.accountKey) accountKey = info.accountKey;
    if (!plan && info.plan) plan = info.plan;
    if (account && accountKey && plan) break;
  }
  if (!hasOAuth || !account || !accountKey) {
    const piAgy = detectPiOAuthProviders(join(homeDir, ".pi")).find((p) => p.provider === "google-antigravity" || p.provider === "google-ai-ultra");
    if (piAgy) {
      hasOAuth = true;
      if (!account && piAgy.account) account = sanitizeAccountLabel(piAgy.account);
      if (!accountKey && piAgy.accountKey) accountKey = piAgy.accountKey;
      if (!plan && piAgy.provider === "google-ai-ultra") plan = "Google AI Ultra";
    }
  }
  if (!hasOAuth) return { hasOAuth: false };
  return { hasOAuth: true, ...(account ? { account } : {}), ...(accountKey ? { accountKey } : {}), plan: plan ?? "Antigravity" };
}

/**
 * Checks strictly whether Antigravity OAuth credentials exist on disk across:
 * `~/.gemini/antigravity/antigravity-oauth-token`,
 * `~/.gemini/antigravity-cli/antigravity-oauth-token`, or
 * `~/.pi/agent/auth.json` (`google-antigravity` entry with `type: "oauth"`).
 */
export function hasAntigravityOAuth(homeDir = homedir()): boolean {
  return readAntigravityOAuthInfo(homeDir).hasOAuth;
}

/**
 * Detects whether Gemini CLI has valid non-empty OAuth credentials at `~/.gemini/oauth_creds.json`
 * and enriches the sanitized account from `~/.gemini/google_accounts.json` (`active`) plus expiry
 * status from `expiry_date`. Never leaks raw tokens or emails and never triggers any network probe.
 */
export function detectGeminiCliOAuth(homeDir = homedir(), nowMs = Date.now()): GeminiOAuthDetection {
  const geminiDir = join(homeDir, ".gemini");
  const parsed = readSmallJsonFile(join(geminiDir, "oauth_creds.json"));
  if (!parsed) return { isOAuth: false };

  const accessToken = nonEmptyString(parsed.access_token ?? parsed.accessToken);
  const refreshToken = nonEmptyString(parsed.refresh_token ?? parsed.refreshToken);
  const idToken = nonEmptyString(parsed.id_token ?? parsed.idToken);
  if (!accessToken && !refreshToken && !idToken) {
    return { isOAuth: false };
  }

  const accountsFile = readSmallJsonFile(join(geminiDir, "google_accounts.json"));
  const activeAccount = accountsFile ? sanitizeAccountLabel(accountsFile.active) : undefined;
  const idClaims = extractJwtClaims(idToken);
  const account = activeAccount ?? idClaims.accountLabel ?? findOptionalSanitizedAccount(parsed);
  const expiryMs = parseTimestampMs(
    parsed.expiry_date ?? parsed.expiryDate ?? parsed.expires_at ?? parsed.expiresAt,
  );
  // Gemini CLI keeps a long-lived `refresh_token` and lazily refreshes the ~1h `access_token`
  // on next run, so an elapsed `expiry_date` with a present `refresh_token` is NOT expired (Issue #47).
  const expired = expiryMs !== undefined ? expiryMs <= nowMs && !refreshToken : undefined;
  return {
    isOAuth: true,
    ...(account ? { account } : {}),
    ...(expired !== undefined ? { expired } : {}),
  };
}

/**
 * Detects whether Codex CLI is configured with Codex OAuth (`~/.codex/auth.json`)
 * rather than plain `OPENAI_API_KEY` mode. Never leaks tokens into `accountLabel`.
 */
export function detectCodexOAuth(codexHome = defaultCodexHome()): CodexOAuthDetection {
  return parseCodexOAuth(readSmallJsonFile(join(codexHome, "auth.json")));
}

function parseCodexOAuth(parsed: Record<string, unknown> | null): CodexOAuthDetection {
  if (!parsed) return { isOAuth: false };

  const authMode = nonEmptyString(parsed.auth_mode)?.toLowerCase();
  if (authMode === "api_key" || authMode === "apikey") {
    return { isOAuth: false };
  }

  const tokens = isRecord(parsed.tokens) ? parsed.tokens : null;
  if (!tokens) return { isOAuth: false };

  const accessToken = nonEmptyString(tokens.access_token ?? tokens.accessToken);
  const idToken = nonEmptyString(tokens.id_token ?? tokens.idToken);
  if (!accessToken && !idToken) {
    return { isOAuth: false };
  }

  const idClaims = extractJwtClaims(idToken);
  const accessClaims = extractJwtClaims(accessToken);
  const accountId = nonEmptyString(tokens.account_id ?? tokens.accountId ?? parsed.account_id) ?? idClaims.accountId ?? accessClaims.accountId;
  const workspaceId = nonEmptyString(tokens.workspace_id ?? tokens.workspaceId ?? parsed.workspace_id ?? parsed.org_id) ?? idClaims.workspaceId ?? accessClaims.workspaceId;
  const rawEmail = idClaims.rawEmail ?? accessClaims.rawEmail ?? nonEmptyString(parsed.email ?? tokens.email ?? parsed.account);
  const planType = idClaims.planType ?? accessClaims.planType ?? nonEmptyString(parsed.plan_type);
  const plan = sanitizeSafeText(planType, MAX_ACCOUNT_PLAN_LEN);
  const accountLabel = idClaims.accountLabel ?? accessClaims.accountLabel ?? sanitizeAccountLabel(parsed.email ?? tokens.email ?? parsed.account) ?? sanitizeAccountLabel(planType);
  const workspaceKey = workspaceId ? deriveQuotaIdentityKey("ws", workspaceId) : undefined;
  const accountKey = deriveQuotaIdentityKey("openai", accountId ?? rawEmail, workspaceId ?? accountId);

  return {
    isOAuth: true,
    ...(accountLabel ? { accountLabel } : {}), ...(accountKey ? { accountKey } : {}), ...(workspaceKey ? { workspaceKey } : {}),
    ...(accessToken ? { accessToken } : {}), ...(accountId ? { accountId } : {}), ...(plan ? { plan } : {}),
  };
}

function authFileStamp(path: string) {
  try {
    const st = statSync(path, { throwIfNoEntry: false });
    // A credentials manager can preserve size and mtime on replacement. Also track
    // inode and change time, including a switch of CODEX_HOME itself.
    if (st?.isFile()) return {
      stamp: JSON.stringify([path, st.dev, st.ino, st.ctimeMs, st.mtimeMs, st.size]),
      mtimeMs: st.mtimeMs,
      changedMs: st.ctimeMs,
    };
  } catch {
    // An unreadable or removed login must also retire any positive cache.
  }
  return { stamp: path, mtimeMs: 0, changedMs: 0 };
}

function retireQuotaSource(source: "codex" | "pi"): void {
  const old = sourceInFlight.get(source);
  sourceInFlight.delete(source);
  sourceQuotaCache.delete(source);
  quotaCircuitBreaker.reset(source);
  hostQuotasSnapshot = null; quotaProjectionMemo.clear();
  usageQuotaRevision++;
  old?.controller.abort();
}

/** Check before serving ANY snapshot, including Host's short-lived agent.usage read cache.
 * Unchanged reads only stat two paths. Neither the RPC key nor the cache retains tokens. */
export function getUsageQuotaRevision(force = false): number {
  return measureHostStage("usageIdentity", () => validateUsageIdentity(force));
}

function validateUsageIdentity(force: boolean): number {
  const path = join(defaultCodexHome(), "auth.json");
  const file = authFileStamp(path);
  let codexChanged = false;
  if (force || file.stamp !== codexAuth?.stamp) {
    const parsed = readSmallJsonFile(path);
    const auth = parseCodexOAuth(parsed);
    const identity = JSON.stringify([nonEmptyString(parsed?.auth_mode), auth.isOAuth, auth.accountId, auth.accountLabel]);
    codexChanged = file.stamp !== codexAuth?.stamp || identity !== codexAuth.identity;
    // On cold discovery we can use a current, anonymous local rate limit. Once a
    // switch has been observed, neither file nor event timestamps prove ownership.
    // Keep requiring an explicit ID across token rotation, logout and re-login.
    const requireAccountId = Boolean(codexAuth && (
      codexAuth.requireAccountId || identity !== codexAuth.identity || (codexChanged && !auth.accountId)
    ));
    // A refreshed token invalidates the request, but a verified account ID allows
    // continuity. A masked label alone is never proof of account ownership.
    const retained = codexChanged && auth.isOAuth && auth.accountId && codexAuth?.identity === identity
      ? sourceQuotaCache.get("codex") : undefined;
    codexAuth = { ...file, identity, isOAuth: auth.isOAuth, requireAccountId };
    if (codexChanged) {
      retireQuotaSource("codex");
      if (retained?.whamVerified && retained.bars.length) setSourceQuotaCache("codex", {
        ...retained, at: 0, ttlMs: 0,
        bars: retained.bars.map(bar => ({ ...bar, stale: true })),
        accounts: retained.accounts.map(account => ({ ...account, stale: true })),
      });
    }
  }
  const pi = authFileStamp(join(defaultPiHome(), "agent", "auth.json"));
  // Pi's decision to delegate a matching account to Codex depends on both files.
  if (codexChanged || pi.stamp !== piAuthStamp) {
    piAuthStamp = pi.stamp;
    retireQuotaSource("pi");
  }
  return usageQuotaRevision;
}

function formatWindowMinutesLabel(windowMinutes: number | undefined, fallback: string): string {
  if (windowMinutes === undefined || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    return fallback;
  }
  const rounded = Math.round(windowMinutes);
  if (rounded === FIVE_HOUR_WINDOW_MINUTES) return "5h窗口";
  if (rounded === MINUTES_PER_WEEK) return "周额度";
  if (rounded === MINUTES_PER_MONTH) return "月额度";
  if (rounded % MINUTES_PER_DAY === 0) {
    const days = rounded / MINUTES_PER_DAY;
    if (days === 7) return "周额度";
    if (days === DAYS_PER_MONTH) return "月额度";
    if (days === 1) return "24h窗口";
    return `${days}天窗口`;
  }
  if (rounded % MINUTES_PER_HOUR === 0) {
    return `${rounded / MINUTES_PER_HOUR}h窗口`;
  }
  return `${rounded}m窗口`;
}

function parseCodexWindow(
  win: unknown,
  fallbackLabel: string,
  defaultWindowMinutes: number,
  account: string | undefined,
  note: string | undefined,
  nowMs: number,
): AgentQuotaBar | null {
  if (!isRecord(win)) return null;
  const rawPct =
    typeof win.used_percent === "number"
      ? win.used_percent
      : typeof win.usedPercent === "number"
        ? win.usedPercent
        : typeof win.used_pct === "number"
          ? win.used_pct
          : typeof win.usedPct === "number"
            ? win.usedPct
            : undefined;
  if (rawPct === undefined || !Number.isFinite(rawPct)) return null;

  const parsedWindowMinutes = extractExplicitWindowMinutes(win);
  const windowMinutes = parsedWindowMinutes ?? defaultWindowMinutes;

  let resetAt = parseTimestampMs(win.resets_at ?? win.reset_at ?? win.resetsAt ?? win.resetAt);
  if (resetAt === undefined) {
    const afterSec =
      typeof win.reset_after_seconds === "number"
        ? win.reset_after_seconds
        : typeof win.resetAfterSeconds === "number"
          ? win.resetAfterSeconds
          : undefined;
    if (afterSec !== undefined && Number.isFinite(afterSec) && afterSec > 0) {
      resetAt = nowMs + Math.round(afterSec * MS_PER_SECOND);
    }
  }

  return {
    provider: "openai",
    ...(account ? { account } : {}),
    label: formatWindowMinutesLabel(parsedWindowMinutes, fallbackLabel).slice(0, MAX_QUOTA_LABEL_LEN),
    usedPct: clampUsedPct(rawPct),
    ...(resetAt ? { resetAt } : {}),
    ...(note ? { note } : {}),
    windowMinutes,
    source: "codex",
  };
}

/**
 * Parses Codex rollout `event_msg` (`token_count`) `payload.rate_limits` objects
 * as well as Codex OAuth `/backend-api/wham/usage` payloads into `AgentQuotaBar[]`.
 */
export function parseCodexRateLimits(rateLimits: unknown, account?: string): AgentQuotaBar[] {
  if (!isRecord(rateLimits)) return [];
  const nowMs = Date.now();
  const container = isRecord(rateLimits.rate_limit) ? rateLimits.rate_limit : rateLimits;
  const safeAccount = sanitizeAccountLabel(
    account ?? rateLimits.email ?? rateLimits.account ?? container.email ?? container.account,
  );
  const rawPlan = nonEmptyString(rateLimits.plan_type ?? container.plan_type);
  const note = rawPlan ? rawPlan.slice(0, MAX_QUOTA_NOTE_LEN) : undefined;

  const primaryObj = isRecord(container.primary)
    ? container.primary
    : isRecord(container.primary_window)
      ? container.primary_window
      : null;
  const secondaryObj = isRecord(container.secondary)
    ? container.secondary
    : isRecord(container.secondary_window)
      ? container.secondary_window
      : null;

  const bars: AgentQuotaBar[] = [];
  const primaryBar = parseCodexWindow(primaryObj, "5h窗口", FIVE_HOUR_WINDOW_MINUTES, safeAccount, note, nowMs);
  if (primaryBar) bars.push(primaryBar);
  const secondaryBar = parseCodexWindow(secondaryObj, "周额度", MINUTES_PER_WEEK, safeAccount, note, nowMs);
  if (secondaryBar) bars.push(secondaryBar);
  return bars;
}

/** Parses Codex OAuth `/backend-api/wham/usage` JSON body into `AgentQuotaBar[]`. */
export function parseCodexWhamUsageJson(raw: string, account?: string): AgentQuotaBar[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return [];
  }
  return parseCodexRateLimits(parsed, account);
}

/** Positional reads may be short. Never parse a partially filled scratch buffer. */
async function readRolloutBytes(handle: FileHandle, buffer: Buffer, position: number): Promise<boolean> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (!bytesRead) return false;
    offset += bytesRead;
  }
  return true;
}

async function discoverCodexRolloutFiles(
  sessionsDir: string,
  maxFiles: number,
  targetSessionId?: string,
  minMtimeMs?: number,
): Promise<string[]> {
  const discovered: Array<{ path: string; matchedSession: boolean }> = [];
  let inspectedEntries = 0;
  let fallbackCount = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_CODEX_SESSIONS_SCAN_DEPTH || inspectedEntries >= MAX_CODEX_SESSIONS_SCAN_ENTRIES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Reverse-lexicographical order visits newest YYYY/MM/DD date directories & rollouts first.
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      if (inspectedEntries >= MAX_CODEX_SESSIONS_SCAN_ENTRIES) return;
      // Only the first fallback candidates compete by mtime. A requested session
      // may still match deeper in the tree, so keep looking for it up to the usual cap.
      if (!targetSessionId && fallbackCount >= MAX_CODEX_STAT_CANDIDATES) return;
      inspectedEntries += 1;
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
        const matchedSession = Boolean(targetSessionId && entry.name.includes(targetSessionId));
        if (!matchedSession) {
          if (fallbackCount >= MAX_CODEX_STAT_CANDIDATES) continue;
          fallbackCount++;
        }
        discovered.push({ path: join(dir, entry.name), matchedSession });
      }
    }
  }

  await walk(sessionsDir, 0);
  if (discovered.length === 0) return [];

  const statted = await Promise.all(
    discovered.map(async (item) => {
      try {
        const st = await stat(item.path);
        return { path: item.path, matchedSession: item.matchedSession, mtimeMs: st.mtimeMs };
      } catch {
        return null;
      }
    }),
  );

  const valid = statted.filter((x): x is { path: string; matchedSession: boolean; mtimeMs: number } => x !== null);
  valid.sort((a, b) => {
    if (a.matchedSession !== b.matchedSession) return a.matchedSession ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const item of valid) {
    if (minMtimeMs !== undefined && item.mtimeMs < minMtimeMs) continue;
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    ordered.push(item.path);
    if (ordered.length >= maxFiles) break;
  }
  return ordered;
}

/**
 * Zero-network local reader scanning the active session rollout file (when `sessionId` is provided)
 * or up to `maxFiles` (default 5) most recently modified `rollout-*.jsonl` files under
 * `<codexHome>/sessions/` (depth <= 4, default tail 128 KiB per file), searching backward for the latest
 * non-null `payload.rate_limits`.
 */
export async function readCodexRolloutRateLimits(
  codexHome: string,
  opts?: {
    sessionId?: string;
    maxFiles?: number;
    tailBytes?: number;
    account?: string;
    accountId?: string;
    requireAccountId?: boolean;
    minMtimeMs?: number;
  },
): Promise<AgentQuotaBar[]> {
  const sessionsDir = join(codexHome, "sessions");
  if (!existsSync(sessionsDir)) return [];

  const maxFiles = Math.max(
    1,
    Math.min(MAX_CODEX_ROLLOUT_FILES_LIMIT, opts?.maxFiles ?? DEFAULT_CODEX_ROLLOUT_MAX_FILES),
  );
  const tailBytes = Math.max(
    MIN_CODEX_ROLLOUT_TAIL_BYTES,
    Math.min(MAX_CODEX_ROLLOUT_TAIL_BYTES, opts?.tailBytes ?? DEFAULT_CODEX_ROLLOUT_TAIL_BYTES),
  );
  const targetSessionId = opts?.sessionId?.replace(/^codex:/i, "").trim() || undefined;
  const authFile = authFileStamp(join(codexHome, "auth.json"));
  const minMtimeMs = Math.max(opts?.minMtimeMs ?? 0, authFile.mtimeMs);
  const files = await discoverCodexRolloutFiles(sessionsDir, maxFiles, targetSessionId, minMtimeMs);

  let probe: Buffer | undefined;
  let full: Buffer | undefined;
  for (const filePath of files) {
    let handle: FileHandle | undefined;
    try {
      // Keep one descriptor and the original size across reads, even during rename or append.
      handle = await open(filePath, "r");
      const tail = await handle.stat();
      if (!tail.isFile() || tail.size <= 0 || tail.mtimeMs < minMtimeMs) continue;
      // A cold daemon may never have seen the previous login. A rollout created
      // before the current auth file changed can carry forward old anonymous events,
      // even if the file was touched or its saved mtime was skewed into the future.
      let requireAccountId = opts?.requireAccountId || tail.ctimeMs < authFile.changedMs;
      if (!requireAccountId && tail.birthtimeMs < authFile.changedMs) {
        // APFS lowers birthtime to a backdated mtime. For a file installed by
        // rename, the directory entry also changed at installation. A subsequent
        // append or touch alone cannot establish that the file is new.
        const installed = process.platform === "darwin" && tail.birthtimeMs === tail.mtimeMs
          ? await stat(dirname(filePath)).catch(() => null)
          : null;
        requireAccountId = !installed || installed.mtimeMs < tail.ctimeMs;
      }
      if (requireAccountId && !opts?.accountId) continue;
      const length = Math.min(tail.size, tailBytes);
      const probeLength = Math.min(length, CODEX_ROLLOUT_PROBE_BYTES);
      // A pooled suffix can leave a whole shared slab resident after the read.
      if (!probe || probe.length < probeLength) probe = Buffer.allocUnsafeSlow(probeLength);
      const suffix = probe.subarray(0, probeLength);
      if (!await readRolloutBytes(handle, suffix, tail.size - suffix.length)) continue;
      const remaining = length - suffix.length;
      const newline = suffix.indexOf(0x0a);
      if (!remaining || newline >= 0) {
        // A truncated window discards its first record up to LF. Preserve the
        // original no-LF case when the window consists of a single JSON value.
        const start = tail.size > suffix.length ? newline + 1 : 0;
        const bars = scanRolloutRecords(suffix.subarray(start), minMtimeMs, requireAccountId, opts);
        if (bars.length) return bars;
      }
      if (!remaining) continue;
      if (!full || full.length < length) full = Buffer.allocUnsafeSlow(length);
      if (!await readRolloutBytes(handle, full.subarray(0, remaining), tail.size - length)) continue;
      // Join only the unfinished record, in bytes, before decoding any split UTF-8.
      const copied = suffix.copy(full, remaining, 0, newline < 0 ? suffix.length : newline + 1);
      const older = full.subarray(0, remaining + copied);
      const start = tail.size > length ? older.indexOf(0x0a) + 1 : 0;
      const bars = scanRolloutRecords(older.subarray(start), minMtimeMs, requireAccountId, opts);
      if (bars.length) return bars;
    } catch {
      // Missing, replaced or unreadable candidates must not hide the next file.
      continue;
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  return [];
}

/** Search newest-first in bytes, decoding only complete records containing the ASCII marker. */
function scanRolloutRecords(
  bytes: Buffer,
  minMtimeMs: number,
  requireAccountId: boolean,
  opts?: { account?: string; accountId?: string },
): AgentQuotaBar[] {
  let end = bytes.length;
  while (end > 0) {
    const marker = bytes.lastIndexOf("rate_limits", end - 1);
    if (marker < 0) break;
    const begin = bytes.lastIndexOf(0x0a, marker) + 1;
    const next = bytes.indexOf(0x0a, marker);
    const line = bytes.toString("utf8", begin, next < 0 ? bytes.length : next).trim();
    end = begin;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    let rl: unknown;
    if (parsed.type === "event_msg" && isRecord(parsed.payload)) {
      const payload = parsed.payload;
      if (payload.type === "token_count" && isRecord(payload.rate_limits)) {
        rl = payload.rate_limits;
      }
    } else if (parsed.type === "token_count" && isRecord(parsed.rate_limits)) {
      rl = parsed.rate_limits;
    }
    if (!isRecord(rl)) continue;
    // Appending unrelated events can make a pre-switch rate limit look recent.
    const eventMs = parseTimestampMs(parsed.timestamp);
    if (eventMs !== undefined && eventMs < minMtimeMs) continue;
    const accountId = nonEmptyString(rl.account_id ?? rl.accountId ?? parsed.account_id ?? parsed.accountId);
    if (requireAccountId && (!opts?.accountId || !accountId)) continue;
    if (accountId && opts?.accountId && accountId !== opts.accountId) continue;
    const bars = parseCodexRateLimits(rl, opts?.account);
    if (bars.length > 0) return bars;
  }
  return [];
}

async function readBoundedResponseText(res: Response, maxBytes = MAX_QUOTA_HTTP_BYTES): Promise<string> {
  const lenHeader = res.headers?.get?.("content-length");
  if (lenHeader) {
    const parsedLen = Number(lenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) return "";
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return "";
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await res.text();
  return Buffer.byteLength(text, "utf8") <= maxBytes ? text : "";
}

function linkTimeoutAbort(timeoutMs: number, externalSignal?: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function parseRetryAfterHeaderMs(raw: string | null, nowMs = Date.now()): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.round(secs * MS_PER_SECOND);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return Math.round(dateMs - nowMs);
  }
  return undefined;
}

export interface StandbyQuotaProbeHttpResult {
  bars: AgentQuotaBar[];
  statusCode?: number;
  retryAfterMs?: number;
  expired: boolean;
  statusNote?: string;
}

/**
 * Detailed Codex OAuth quota probe exposing HTTP status and `Retry-After` headers
 * for circuit-broken standby account refreshes.
 */
export async function fetchCodexWhamQuotasForStandby(opts: {
  accessToken: string;
  accountId?: string;
  accountLabel?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<StandbyQuotaProbeHttpResult> {
  const token = opts.accessToken.trim();
  if (!token) return { bars: [], expired: false };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return { bars: [], expired: false };

  const { controller, cleanup } = linkTimeoutAbort(opts.timeoutMs ?? QUOTA_HTTP_TIMEOUT_MS, opts.signal);
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": "herdr-pocket",
    };
    if (opts.accountId?.trim()) {
      headers["ChatGPT-Account-Id"] = opts.accountId.trim();
    }
    const { signal } = controller;
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const res = await Promise.race([fetchFn(CODEX_WHAM_USAGE_URL, { method: "GET", headers, signal }), aborted]);
    const retryAfterMs = parseRetryAfterHeaderMs(res.headers?.get?.("retry-after") ?? null);
    if (res.status === HTTP_STATUS_UNAUTHORIZED || res.status === HTTP_STATUS_FORBIDDEN) {
      return {
        bars: [],
        statusCode: res.status,
        expired: true,
        statusNote: "Codex OAuth 登录已过期，请重新运行 codex login",
      };
    }
    if (!res.ok) {
      return {
        bars: [],
        statusCode: res.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        expired: false,
      };
    }
    const text = await Promise.race([readBoundedResponseText(res), aborted]);
    if (!text) return { bars: [], statusCode: res.status, expired: false };
    return {
      bars: parseCodexWhamUsageJson(text, opts.accountLabel),
      statusCode: res.status,
      expired: false,
    };
  } catch {
    return { bars: [], expired: false };
  } finally {
    cleanup();
  }
}

async function fetchCodexWhamQuotasWithStatus(opts: {
  accessToken: string;
  accountId?: string;
  accountLabel?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ bars: AgentQuotaBar[]; expired: boolean; rateLimited?: boolean; retryAfterMs?: number }> {
  const token = opts.accessToken.trim();
  if (!token) return { bars: [], expired: false };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return { bars: [], expired: false };

  const { controller, cleanup } = linkTimeoutAbort(opts.timeoutMs ?? QUOTA_HTTP_TIMEOUT_MS, opts.signal);
  try {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "herdr-pocket" };
    if (opts.accountId?.trim()) headers["ChatGPT-Account-Id"] = opts.accountId.trim();
    // Some transports only notice cancellation on the next read. Bound both phases even if a stalled transport never observes abort.
    const { signal } = controller;
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });
    const res = await Promise.race([fetchFn(CODEX_WHAM_USAGE_URL, { method: "GET", headers, signal }), aborted]);
    if (res.status === HTTP_STATUS_UNAUTHORIZED || res.status === HTTP_STATUS_FORBIDDEN) return { bars: [], expired: true };
    if (res.status === HTTP_STATUS_TOO_MANY_REQUESTS) {
      return { bars: [], expired: false, rateLimited: true, retryAfterMs: parseQuotaRetryAfterMs(res.headers?.get?.("retry-after")) };
    }
    if (!res.ok) return { bars: [], expired: false };
    const text = await Promise.race([readBoundedResponseText(res), aborted]);
    if (!text) return { bars: [], expired: false };
    return { bars: parseCodexWhamUsageJson(text, opts.accountLabel), expired: false };
  } catch { return { bars: [], expired: false }; } finally { cleanup(); }
}

/**
 * HTTP reader for Codex OAuth quotas (`CODEX_WHAM_USAGE_URL`),
 * strictly bounded by `QUOTA_HTTP_TIMEOUT_MS` and never logging tokens or headers.
 */
export async function fetchCodexWhamQuotas(opts: {
  accessToken: string;
  accountId?: string;
  accountLabel?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<AgentQuotaBar[]> {
  return (await fetchCodexWhamQuotasWithStatus(opts)).bars;
}

/**
 * Reads `<piHome>/agent/auth.json` and returns ONLY entries with `type === "oauth"`,
 * skipping `api_key`, empty objects, and non-object entries.
 */
export function detectPiOAuthProviders(piHome = defaultPiHome()): PiOAuthProvider[] {
  const parsed = readSmallJsonFile(join(piHome, "agent", "auth.json"));
  if (!parsed) return [];

  const providers: PiOAuthProvider[] = [];
  for (const [provider, entry] of Object.entries(parsed)) {
    if (!isRecord(entry) || entry.type !== "oauth") continue;
    const accessToken = nonEmptyString(entry.access ?? entry.access_token ?? entry.accessToken);
    const idToken = nonEmptyString(entry.id_token ?? entry.idToken);
    const idClaims = extractJwtClaims(idToken);
    const accessClaims = extractJwtClaims(accessToken);
    const accountId = nonEmptyString(entry.accountId ?? entry.account_id ?? entry.projectId) ?? idClaims.accountId ?? accessClaims.accountId;
    const workspaceId = nonEmptyString(entry.workspaceId ?? entry.workspace_id ?? entry.orgId) ?? idClaims.workspaceId ?? accessClaims.workspaceId;
    const rawId = nonEmptyString(entry.email ?? entry.account) ?? idClaims.rawEmail ?? accessClaims.rawEmail ?? accountId;
    const account = sanitizeAccountLabel(entry.email ?? entry.account ?? entry.label) ?? idClaims.accountLabel ?? accessClaims.accountLabel;
    const accountKey = deriveQuotaIdentityKey(canonicalQuotaProvider(provider), rawId, workspaceId);
    const workspaceKey = workspaceId ? deriveQuotaIdentityKey("ws", workspaceId) : undefined;
    providers.push({
      provider, ...(account ? { account } : {}), ...(accountKey ? { accountKey } : {}), ...(workspaceKey ? { workspaceKey } : {}),
      ...(accessToken ? { accessToken } : {}), ...(accountId ? { accountId } : {}),
    });
  }
  return providers;
}

function isOfficialAnthropicBaseUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.hostname.toLowerCase() === ANTHROPIC_OFFICIAL_HOST;
  } catch {
    return false;
  }
}

function isClaudeApiKeyOrThirdPartyEnv(
  env: NodeJS.ProcessEnv,
  ignoreThirdPartyBaseUrl = false,
): boolean {
  if (nonEmptyString(env.ANTHROPIC_API_KEY)) {
    return true;
  }
  if (!ignoreThirdPartyBaseUrl) {
    const baseUrl = nonEmptyString(env.ANTHROPIC_BASE_URL);
    if (baseUrl && !isOfficialAnthropicBaseUrl(baseUrl)) {
      return true;
    }
  }
  return false;
}

function extractClaudeOAuthFromObject(
  parsed: Record<string, unknown>,
  allowTopLevelToken: boolean,
): ClaudeOAuthDetection {
  const oauth = isRecord(parsed.claudeAiOauth)
    ? parsed.claudeAiOauth
    : allowTopLevelToken
      ? parsed
      : null;
  if (!oauth) return { isOAuth: false };

  const accessToken = nonEmptyString(oauth.accessToken ?? oauth.access_token);
  if (!accessToken) return { isOAuth: false };

  const rawIdentity = nonEmptyString(oauth.email ?? oauth.account ?? parsed.email ?? parsed.account ?? oauth.accountUuid ?? parsed.accountUuid);
  const rawWorkspace = nonEmptyString(oauth.organizationUuid ?? oauth.orgId ?? oauth.workspaceId ?? parsed.organizationUuid ?? parsed.workspaceId);
  const account = sanitizeAccountLabel(
    oauth.email ?? oauth.account ?? parsed.email ?? parsed.account ?? oauth.subscriptionType ?? oauth.rateLimitTier,
  );
  const workspaceKey = rawWorkspace ? deriveQuotaIdentityKey("ws", rawWorkspace) : undefined;
  const accountKey = deriveQuotaIdentityKey("claude", rawIdentity, rawWorkspace);
  const plan = sanitizeSafeText(oauth.subscriptionType ?? oauth.rateLimitTier, MAX_ACCOUNT_PLAN_LEN);

  return {
    isOAuth: true,
    accessToken,
    ...(account ? { account } : {}),
    ...(accountKey ? { accountKey } : {}),
    ...(workspaceKey ? { workspaceKey } : {}),
    ...(plan ? { plan } : {}),
  };
}

/**
 * Parses macOS Keychain `"Claude Code-credentials"` JSON (or hex-encoded UTF-8 JSON)
 * extracting `claudeAiOauth.accessToken` / `access_token` and a sanitized account label.
 * Never logs or throws on malformed payloads.
 */
export function parseClaudeKeychainCredentialsJson(raw: string): ClaudeOAuthDetection {
  if (typeof raw !== "string") return { isOAuth: false };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_AUTH_FILE_BYTES) return { isOAuth: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // macOS `security find-generic-password -w` hex-encodes items containing newlines or non-ASCII bytes.
    if (!EVEN_HEX_RE.test(trimmed)) return { isOAuth: false };
    try {
      const decoded = Buffer.from(trimmed, "hex").toString("utf8").trim();
      if (!decoded || decoded.length > MAX_AUTH_FILE_BYTES) return { isOAuth: false };
      parsed = JSON.parse(decoded);
    } catch {
      return { isOAuth: false };
    }
  }
  if (!isRecord(parsed)) return { isOAuth: false };
  return extractClaudeOAuthFromObject(parsed, true);
}

/**
 * Non-interactive macOS Keychain fallback for Claude Code OAuth credentials.
 * Only runs on `darwin` when `<claudeHome>` exists and neither `ANTHROPIC_API_KEY` nor
 * (unless `ignoreThirdPartyBaseUrl: true`) a third-party `ANTHROPIC_BASE_URL` is configured.
 * Strictly bounded by `CLAUDE_KEYCHAIN_TIMEOUT_MS` and swallows all errors silently.
 */
export async function readClaudeOAuthFromMacosKeychain(opts?: {
  claudeHome?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  execSecurity?: ClaudeKeychainExec;
  ignoreThirdPartyBaseUrl?: boolean;
}): Promise<ClaudeOAuthDetection> {
  const plat = opts?.platform ?? process.platform;
  if (plat !== "darwin") return { isOAuth: false };

  const env = opts?.env ?? process.env;
  if (isClaudeApiKeyOrThirdPartyEnv(env, opts?.ignoreThirdPartyBaseUrl === true)) {
    return { isOAuth: false };
  }
  if (opts?.signal?.aborted) return { isOAuth: false };

  const claudeHome = opts?.claudeHome ?? (env.CLAUDE_CONFIG_DIR?.trim() || defaultClaudeHome());
  try {
    if (!statSync(claudeHome).isDirectory()) return { isOAuth: false };
  } catch {
    return { isOAuth: false };
  }

  const execFn: ClaudeKeychainExec =
    opts?.execSecurity ??
    (async (file, args, options) => execFileAsync(file, [...args], options));

  try {
    const out = await execFn(
      MACOS_SECURITY_BIN,
      ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"],
      {
        timeout: CLAUDE_KEYCHAIN_TIMEOUT_MS,
        maxBuffer: CLAUDE_KEYCHAIN_MAX_BUFFER_BYTES,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
    const raw = typeof out === "string" ? out : typeof out?.stdout === "string" ? out.stdout : "";
    if (!raw) return { isOAuth: false };
    return parseClaudeKeychainCredentialsJson(raw);
  } catch {
    return { isOAuth: false };
  }
}

/**
 * Detects whether Claude Code is using official Anthropic OAuth (`~/.claude/.credentials.json`).
 * By default returns `{ isOAuth: false }` when `ANTHROPIC_API_KEY` or a third-party
 * `ANTHROPIC_BASE_URL` is configured. When `opts.ignoreThirdPartyBaseUrl` is `true`, still reads
 * ONLY official `claudeAiOauth` from `.credentials.json` without rejecting third-party proxy URLs.
 */
export function detectClaudeOAuth(
  claudeHome = defaultClaudeHome(),
  env: NodeJS.ProcessEnv = process.env,
  opts?: { ignoreThirdPartyBaseUrl?: boolean },
): ClaudeOAuthDetection {
  if (opts?.ignoreThirdPartyBaseUrl !== true && isClaudeApiKeyOrThirdPartyEnv(env, false)) {
    return { isOAuth: false };
  }

  const parsed = readSmallJsonFile(join(claudeHome, ".credentials.json"));
  if (!parsed) return { isOAuth: false };
  return extractClaudeOAuthFromObject(parsed, false);
}

const CLAUDE_OAUTH_BUCKETS: ReadonlyArray<{ key: string; label: string; windowMinutes: number }> = [
  { key: "five_hour", label: "5h窗口", windowMinutes: FIVE_HOUR_WINDOW_MINUTES },
  { key: "seven_day", label: "周额度", windowMinutes: MINUTES_PER_WEEK },
  { key: "seven_day_opus", label: "周额度 · Opus", windowMinutes: MINUTES_PER_WEEK },
  { key: "seven_day_sonnet", label: "周额度 · Sonnet", windowMinutes: MINUTES_PER_WEEK },
];

/**
 * Parses Anthropic `/api/oauth/usage` JSON responses (`five_hour`, `seven_day`,
 * `seven_day_opus`, `seven_day_sonnet`), supporting both `0..1` fractions and `0..100` percentages.
 */
export function parseClaudeOAuthUsageJson(raw: string, account?: string): AgentQuotaBar[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const safeAccount = sanitizeAccountLabel(account ?? parsed.email ?? parsed.account);

  const rawEntries: Array<{ label: string; windowMinutes: number; utilization: number; resetAt?: number }> = [];
  for (const spec of CLAUDE_OAUTH_BUCKETS) {
    const bucket = parsed[spec.key];
    if (!isRecord(bucket)) continue;
    const util = bucket.utilization;
    if (typeof util !== "number" || !Number.isFinite(util)) continue;
    const resetAt = parseTimestampMs(bucket.resets_at ?? bucket.reset_at ?? bucket.resetsAt ?? bucket.resetAt);
    rawEntries.push({
      label: spec.label,
      windowMinutes: spec.windowMinutes,
      utilization: util,
      ...(resetAt ? { resetAt } : {}),
    });
  }

  if (rawEntries.length === 0) return [];
  const hasFractional = rawEntries.some((e) => e.utilization > 0 && e.utilization < 1);
  const hasOverOne = rawEntries.some((e) => e.utilization > 1);

  return rawEntries.slice(0, MAX_QUOTA_BARS).map((e) => {
    const pct =
      e.utilization > 0 && e.utilization < 1
        ? e.utilization * PCT_MAX
        : e.utilization === 1 && (!hasOverOne || hasFractional)
          ? PCT_MAX
          : e.utilization;
    return {
      provider: "claude",
      ...(safeAccount ? { account: safeAccount } : {}),
      label: e.label,
      usedPct: clampUsedPct(pct),
      ...(e.resetAt ? { resetAt: e.resetAt } : {}),
      windowMinutes: e.windowMinutes,
      source: "claude",
    };
  });
}

async function fetchClaudeOAuthQuotasWithStatus(opts: {
  accessToken: string;
  account?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ bars: AgentQuotaBar[]; status: HostSubscriptionAccountStatus; statusNote?: string; rateLimited?: boolean; retryAfterMs?: number }> {
  const token = opts.accessToken.trim();
  if (!token) return { bars: [], status: "no_quota_api" };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return { bars: [], status: "no_quota_api" };
  const { controller, cleanup } = linkTimeoutAbort(opts.timeoutMs ?? QUOTA_HTTP_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetchFn(ANTHROPIC_OAUTH_USAGE_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": ANTHROPIC_OAUTH_BETA_HEADER, Accept: "application/json", "User-Agent": "herdr-pocket" },
      signal: controller.signal,
    });
    if (res.status === HTTP_STATUS_UNAUTHORIZED || res.status === HTTP_STATUS_FORBIDDEN) {
      return { bars: [], status: "expired", statusNote: "Claude OAuth 登录已过期，请重新运行 claude login" };
    }
    if (res.status === HTTP_STATUS_TOO_MANY_REQUESTS) {
      return { bars: [], status: "error", rateLimited: true, retryAfterMs: parseQuotaRetryAfterMs(res.headers?.get?.("retry-after")), statusNote: "Claude 额度接口限流中（429），稍后自动恢复" };
    }
    if (!res.ok) return { bars: [], status: "no_quota_api", statusNote: "已登录 Claude OAuth，额度接口暂不可用" };
    const text = await readBoundedResponseText(res);
    if (!text) return { bars: [], status: "no_quota_api", statusNote: "已登录 Claude OAuth，暂无实时额度数据" };
    const bars = parseClaudeOAuthUsageJson(text, opts.account);
    return bars.length > 0 ? { bars, status: "ok" } : { bars: [], status: "no_quota_api", statusNote: "已登录 Claude OAuth，暂无实时额度数据" };
  } catch { return { bars: [], status: "no_quota_api", statusNote: "已登录 Claude OAuth，额度接口暂不可用" }; } finally { cleanup(); }
}

/**
 * Fetches Claude Code OAuth usage from `https://api.anthropic.com/api/oauth/usage` with strict
 * timeout, `anthropic-beta: oauth-2025-04-20`, and silent error handling (never logs tokens).
 */
/**
 * Detailed Claude OAuth quota probe exposing HTTP status and `Retry-After` headers
 * for circuit-broken standby account refreshes.
 */
export async function fetchClaudeOAuthQuotasForStandby(opts: {
  accessToken: string;
  account?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<StandbyQuotaProbeHttpResult> {
  const token = opts.accessToken.trim();
  if (!token) return { bars: [], expired: false };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return { bars: [], expired: false };

  const { controller, cleanup } = linkTimeoutAbort(opts.timeoutMs ?? QUOTA_HTTP_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetchFn(ANTHROPIC_OAUTH_USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": ANTHROPIC_OAUTH_BETA_HEADER,
        Accept: "application/json",
        "User-Agent": "herdr-pocket",
      },
      signal: controller.signal,
    });
    const retryAfterMs = parseRetryAfterHeaderMs(res.headers?.get?.("retry-after") ?? null);
    if (res.status === HTTP_STATUS_UNAUTHORIZED || res.status === HTTP_STATUS_FORBIDDEN) {
      return {
        bars: [],
        statusCode: res.status,
        expired: true,
        statusNote: "Claude OAuth 登录已过期，请重新运行 claude login",
      };
    }
    if (!res.ok) {
      return {
        bars: [],
        statusCode: res.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        expired: false,
      };
    }
    const text = await readBoundedResponseText(res);
    if (!text) return { bars: [], statusCode: res.status, expired: false };
    return {
      bars: parseClaudeOAuthUsageJson(text, opts.account),
      statusCode: res.status,
      expired: false,
    };
  } catch {
    return { bars: [], expired: false };
  } finally {
    cleanup();
  }
}

export async function fetchClaudeOAuthQuotas(opts: {
  accessToken: string;
  account?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<AgentQuotaBar[]> {
  return (await fetchClaudeOAuthQuotasWithStatus(opts)).bars;
}

// ============================================================================
// GitHub Copilot Subscription Collector
// ============================================================================

const COPILOT_PLAN_LABELS: Readonly<Record<string, string>> = {
  free: "Free",
  individual_free: "Free",
  individual: "Individual",
  individual_pro: "Pro",
  pro: "Pro",
  pro_plus: "Pro+",
  individual_pro_plus: "Pro+",
  business: "Business",
  enterprise: "Enterprise",
};

function formatCopilotPlan(raw: unknown): string | undefined {
  const clean = nonEmptyString(raw);
  if (!clean) return undefined;
  const mapped = COPILOT_PLAN_LABELS[clean.toLowerCase()];
  if (mapped) return mapped;
  return sanitizeSafeText(clean, MAX_ACCOUNT_PLAN_LEN);
}

/**
 * Fallback detector reading GitHub Copilot local OAuth tokens from
 * `~/.config/github-copilot/hosts.json` or `~/.config/github-copilot/apps.json`.
 */
export function detectCopilotLocalToken(homeDir = homedir()): { token?: string; account?: string } {
  const copilotDir = join(homeDir, ".config", "github-copilot");
  for (const fileName of ["hosts.json", "apps.json"] as const) {
    const parsed = readSmallJsonFile(join(copilotDir, fileName));
    if (!parsed) continue;
    for (const entry of Object.values(parsed)) {
      if (!isRecord(entry)) continue;
      const token = nonEmptyString(entry.oauth_token ?? entry.oauthToken ?? entry.token);
      if (!token) continue;
      const account = sanitizeAccountLabel(entry.user ?? entry.login ?? entry.email);
      return { token, ...(account ? { account } : {}) };
    }
  }
  return {};
}

/**
 * Pure parser for GitHub `GET https://api.github.com/copilot_internal/user`.
 * Emits Premium Requests bar when metered (never fakes 0% for unlimited tiers) and a
 * `HostSubscriptionAccount` entry with sanitized login, plan, and unlimited chat/completions note.
 */
export function parseCopilotUsageJson(raw: string): {
  bars: AgentQuotaBar[];
  account?: HostSubscriptionAccount;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { bars: [] };
  }
  if (!isRecord(parsed)) return { bars: [] };

  const hasCopilotFields =
    parsed.copilot_plan !== undefined ||
    parsed.quota_snapshots !== undefined ||
    parsed.quota_reset_date_utc !== undefined ||
    parsed.quota_reset_date !== undefined ||
    parsed.login !== undefined;
  if (!hasCopilotFields) return { bars: [] };

  const accountLabel = sanitizeAccountLabel(parsed.login ?? parsed.email ?? parsed.user);
  const planLabel = formatCopilotPlan(parsed.copilot_plan ?? parsed.plan);
  const resetAt = parseTimestampMs(parsed.quota_reset_date_utc ?? parsed.quota_reset_date);
  const snapshots = isRecord(parsed.quota_snapshots) ? parsed.quota_snapshots : null;
  const chatSnap = snapshots && isRecord(snapshots.chat) ? snapshots.chat : null;
  const completionsSnap = snapshots && isRecord(snapshots.completions) ? snapshots.completions : null;
  const premiumSnap = snapshots && isRecord(snapshots.premium_interactions) ? snapshots.premium_interactions : null;

  const chatUnlimited = chatSnap?.unlimited === true;
  const completionsUnlimited = completionsSnap?.unlimited === true;
  const premiumUnlimited = premiumSnap?.unlimited === true;

  let unlimitedSummary: string | undefined;
  if (premiumUnlimited && chatUnlimited && completionsUnlimited) {
    unlimitedSummary = "不限量套餐";
  } else if (chatUnlimited && completionsUnlimited) {
    unlimitedSummary = "对话与补全不限量";
  } else if (chatUnlimited) {
    unlimitedSummary = "对话不限量";
  } else if (completionsUnlimited) {
    unlimitedSummary = "补全不限量";
  } else if (premiumUnlimited) {
    unlimitedSummary = "Premium 请求不限量";
  }

  const bars: AgentQuotaBar[] = [];
  if (premiumSnap && !premiumUnlimited) {
    const pctRemaining = parseFiniteNumber(premiumSnap.percent_remaining);
    const remaining = parseFiniteNumber(premiumSnap.remaining);
    const entitlement = parseFiniteNumber(premiumSnap.entitlement);
    let usedPct: number | undefined;
    if (pctRemaining !== undefined) {
      usedPct = clampUsedPct(PCT_MAX - pctRemaining);
    } else if (remaining !== undefined && entitlement !== undefined && entitlement > 0) {
      usedPct = clampUsedPct(((entitlement - remaining) / entitlement) * PCT_MAX);
    }
    if (usedPct !== undefined) {
      const ratioPart =
        remaining !== undefined && entitlement !== undefined && entitlement > 0
          ? `${Math.max(0, Math.round(remaining))}/${Math.round(entitlement)}`
          : undefined;
      const noteParts = [ratioPart, unlimitedSummary].filter((s): s is string => Boolean(s));
      const note =
        noteParts.length > 0 ? sanitizeSafeText(noteParts.join(" · "), MAX_QUOTA_NOTE_LEN) : undefined;
      bars.push({
        provider: "copilot",
        source: "copilot",
        ...(accountLabel ? { account: accountLabel } : {}),
        label: "Premium 请求",
        usedPct,
        ...(resetAt ? { resetAt } : {}),
        windowMinutes: MINUTES_PER_MONTH,
        ...(note ? { note } : {}),
      });
    }
  }

  const account: HostSubscriptionAccount = {
    id: "copilot:github",
    provider: "copilot",
    source: "copilot",
    ...(accountLabel ? { account: accountLabel } : {}),
    ...(planLabel ? { plan: planLabel } : {}),
    status: "ok",
    ...(unlimitedSummary ? { statusNote: unlimitedSummary } : {}),
    quotaCount: bars.length,
  };

  return { bars, account };
}

/**
 * Fetches GitHub Copilot usage from hardcoded `https://api.github.com/copilot_internal/user`.
 * Returns an `"expired"` account on HTTP 401/403 without emitting any fake 0% bar.
 */
export async function fetchCopilotQuotas(opts: {
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ bars: AgentQuotaBar[]; account?: HostSubscriptionAccount }> {
  const token = opts.token.trim();
  if (!token) return { bars: [] };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return { bars: [] };

  const { controller, cleanup } = linkTimeoutAbort(opts.timeoutMs ?? QUOTA_HTTP_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetchFn(COPILOT_USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/json",
        "Editor-Version": COPILOT_EDITOR_VERSION,
        "User-Agent": COPILOT_USER_AGENT,
      },
      signal: controller.signal,
    });
    if (res.status === HTTP_STATUS_UNAUTHORIZED || res.status === HTTP_STATUS_FORBIDDEN) {
      return {
        bars: [],
        account: {
          id: "copilot:github",
          provider: "copilot",
          source: "copilot",
          status: "expired",
          statusNote: "GitHub 登录已过期或无 Copilot 权限，请重新运行 gh auth login",
          quotaCount: 0,
        },
      };
    }
    if (!res.ok) return { bars: [] };
    const text = await readBoundedResponseText(res);
    if (!text) return { bars: [] };
    return parseCopilotUsageJson(text);
  } catch {
    return { bars: [] };
  } finally {
    cleanup();
  }
}

// ============================================================================
// Kimi Code OAuth & Usage Collector
// ============================================================================

/**
 * Reads `~/.kimi-code/credentials/kimi-code.json` ONLY if present and extracts OAuth token,
 * expiry timestamp, sanitized account label (email/username/phone), and plan.
 */
export function detectKimiCodeOAuth(homeDir = homedir(), nowMs = Date.now()): KimiOAuthDetection {
  const parsed = readSmallJsonFile(join(homeDir, ".kimi-code", "credentials", "kimi-code.json"));
  if (!parsed) return { isOAuth: false };

  const nested = isRecord(parsed.oauth)
    ? parsed.oauth
    : isRecord(parsed.credentials)
      ? parsed.credentials
      : parsed;

  const accessToken = nonEmptyString(
    nested.access_token ?? nested.accessToken ?? nested.token ?? parsed.access_token ?? parsed.accessToken ?? parsed.token,
  );
  const refreshToken = nonEmptyString(
    nested.refresh_token ?? nested.refreshToken ?? parsed.refresh_token ?? parsed.refreshToken,
  );
  if (!accessToken && !refreshToken) return { isOAuth: false };

  const expiresAt = parseTimestampMs(
    nested.expires_at ??
      nested.expiresAt ??
      nested.expiry_date ??
      nested.expiryDate ??
      parsed.expires_at ??
      parsed.expiresAt,
  );
  const expired = expiresAt !== undefined ? expiresAt <= nowMs : undefined;
  const jwtClaims = extractJwtClaims(accessToken);
  const account =
    sanitizeAccountLabel(
      nested.email ??
        nested.username ??
        nested.user_name ??
        nested.phone ??
        nested.mobile ??
        nested.account ??
        parsed.email ??
        parsed.username ??
        parsed.phone ??
        parsed.account,
    ) ??
    findOptionalSanitizedAccount(nested) ??
    findOptionalSanitizedAccount(parsed) ??
    jwtClaims.accountLabel;
  const plan = sanitizeSafeText(
    nested.plan ?? nested.plan_name ?? nested.planName ?? nested.tier ?? parsed.plan ?? parsed.plan_name ?? parsed.tier,
    MAX_ACCOUNT_PLAN_LEN,
  );

  return {
    isOAuth: true,
    ...(accessToken ? { accessToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(expired !== undefined ? { expired } : {}),
    ...(account ? { account } : {}),
    ...(plan ? { plan } : {}),
  };
}

function parseKimiWindowObjectMinutes(rawWindow: unknown): number | undefined {
  if (!isRecord(rawWindow)) return undefined;
  const duration = parseFiniteNumber(rawWindow.duration ?? rawWindow.value ?? rawWindow.length);
  if (duration === undefined || duration <= 0) return undefined;
  const unit = nonEmptyString(rawWindow.timeUnit ?? rawWindow.time_unit ?? rawWindow.unit)?.toUpperCase() ?? "";
  if (unit.includes("SECOND")) return Math.max(1, Math.round(duration / SECONDS_PER_MINUTE));
  if (unit.includes("MINUTE")) return Math.max(1, Math.round(duration));
  if (unit.includes("HOUR")) return Math.max(1, Math.round(duration * MINUTES_PER_HOUR));
  if (unit.includes("DAY")) return Math.max(1, Math.round(duration * MINUTES_PER_DAY));
  if (unit.includes("WEEK")) return Math.max(1, Math.round(duration * MINUTES_PER_WEEK));
  if (unit.includes("MONTH")) return Math.max(1, Math.round(duration * MINUTES_PER_MONTH));
  return undefined;
}

function inferKimiNamedWindow(keyOrLabel: string): { label: string; windowMinutes?: number } {
  const k = keyOrLabel.trim().toLowerCase();
  if (/^(?:5h|five[_\s-]?hour|5[_\s-]?hours?)$/.test(k)) {
    return { label: "5h窗口", windowMinutes: FIVE_HOUR_WINDOW_MINUTES };
  }
  if (/^(?:7d|week(?:ly)?|seven[_\s-]?day)$/.test(k)) {
    return { label: "周额度", windowMinutes: MINUTES_PER_WEEK };
  }
  if (/^(?:24h|1d|daily|day)$/.test(k)) {
    return { label: "日额度", windowMinutes: MINUTES_PER_DAY };
  }
  if (/^(?:30d|month(?:ly)?)$/.test(k)) {
    return { label: "月额度", windowMinutes: MINUTES_PER_MONTH };
  }
  const inferred = inferQuotaWindowMinutes({ label: keyOrLabel });
  const cleanLabel = sanitizeSafeText(keyOrLabel, MAX_QUOTA_LABEL_LEN) ?? "额度占用";
  return { label: cleanLabel, ...(inferred !== undefined ? { windowMinutes: inferred } : {}) };
}

function parseKimiSingleQuotaEntry(
  rawEntry: Record<string, unknown>,
  fallbackKey: string | undefined,
  safeAccount: string | undefined,
): AgentQuotaBar | null {
  const detail = isRecord(rawEntry.detail) ? rawEntry.detail : rawEntry;

  const usedPctExplicit = parseFiniteNumber(
    detail.used_percent ?? detail.usedPercent ?? detail.used_pct ?? detail.usedPct ?? rawEntry.used_percent ?? rawEntry.usedPercent,
  );
  const remainPctExplicit = parseFiniteNumber(
    detail.remaining_percent ??
      detail.remainingPercent ??
      detail.remaining_pct ??
      detail.remainingPct ??
      rawEntry.remaining_percent ??
      rawEntry.remainingPercent,
  );
  const utilization = parseFiniteNumber(detail.utilization ?? rawEntry.utilization);
  const usedCount = parseFiniteNumber(detail.used ?? detail.used_count ?? rawEntry.used);
  const remainingCount = parseFiniteNumber(detail.remaining ?? detail.remain ?? rawEntry.remaining);
  const totalCount = parseFiniteNumber(detail.limit ?? detail.total ?? detail.quota ?? detail.max ?? rawEntry.limit ?? rawEntry.total);

  let usedPct: number | undefined;
  let countNote: string | undefined;

  if (usedPctExplicit !== undefined) {
    usedPct = clampUsedPct(usedPctExplicit);
  } else if (remainPctExplicit !== undefined) {
    usedPct = clampUsedPct(PCT_MAX - remainPctExplicit);
  } else if (utilization !== undefined) {
    const scaled = utilization > 0 && utilization <= 1 ? utilization * PCT_MAX : utilization;
    usedPct = clampUsedPct(scaled);
  } else if (usedCount !== undefined && totalCount !== undefined && totalCount > 0) {
    usedPct = clampUsedPct((usedCount / totalCount) * PCT_MAX);
    countNote = `${Math.max(0, Math.round(usedCount))}/${Math.round(totalCount)}`;
  } else if (remainingCount !== undefined && totalCount !== undefined && totalCount > 0) {
    usedPct = clampUsedPct(((totalCount - remainingCount) / totalCount) * PCT_MAX);
    countNote = `${Math.max(0, Math.round(totalCount - remainingCount))}/${Math.round(totalCount)}`;
  }

  if (usedPct === undefined) return null;

  const explicitWindowMin =
    extractExplicitWindowMinutes(rawEntry) ??
    extractExplicitWindowMinutes(detail) ??
    parseKimiWindowObjectMinutes(rawEntry.window) ??
    parseKimiWindowObjectMinutes(detail.window);

  const rawLabelCandidate =
    nonEmptyString(rawEntry.label ?? rawEntry.name ?? rawEntry.title ?? detail.label ?? detail.name) ??
    (typeof rawEntry.window === "string" ? nonEmptyString(rawEntry.window) : undefined) ??
    (typeof detail.window === "string" ? nonEmptyString(detail.window) : undefined) ??
    nonEmptyString(rawEntry.scope ?? detail.scope) ??
    fallbackKey;

  let label: string;
  let windowMinutes = explicitWindowMin;
  if (rawLabelCandidate) {
    const named = inferKimiNamedWindow(rawLabelCandidate);
    label = named.label;
    if (windowMinutes === undefined) windowMinutes = named.windowMinutes;
  } else {
    label = formatWindowMinutesLabel(windowMinutes, "周期额度");
  }
  label = label.slice(0, MAX_QUOTA_LABEL_LEN) || "额度占用";

  const resetAt = parseTimestampMs(
    detail.reset_at ??
      detail.resetAt ??
      detail.next_reset_at ??
      detail.nextResetAt ??
      detail.reset_time ??
      detail.resetTime ??
      detail.resets_at ??
      detail.resetsAt ??
      rawEntry.reset_at ??
      rawEntry.resetAt ??
      rawEntry.next_reset_at ??
      rawEntry.nextResetAt ??
      rawEntry.reset_time ??
      rawEntry.resetTime,
  );
  const note = sanitizeSafeText(detail.note ?? rawEntry.note ?? countNote, MAX_QUOTA_NOTE_LEN);

  return {
    provider: "kimi",
    source: "kimi",
    ...(safeAccount ? { account: safeAccount } : {}),
    label,
    usedPct,
    ...(resetAt ? { resetAt } : {}),
    ...(note ? { note } : {}),
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
  };
}

const KIMI_NAMED_WINDOW_KEYS = ["5h", "five_hour", "daily", "24h", "7d", "weekly", "monthly", "30d"] as const;

/**
 * Pure parser for Kimi Code `GET https://api.kimi.com/coding/v1/usages`.
 * Supports flexible payload layouts (`data.usages`, `usages`, `limits`, `windows`, `usage`
 * single or keyed objects) and emits both `AgentQuotaBar[]` and a `HostSubscriptionAccount`.
 */
export function parseKimiUsageJson(
  raw: string,
  opts?: { account?: string; plan?: string },
): { bars: AgentQuotaBar[]; account?: HostSubscriptionAccount } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { bars: [] };
  }
  if (!isRecord(parsed)) return { bars: [] };

  const root = isRecord(parsed.data) ? parsed.data : parsed;
  const safeAccount =
    sanitizeAccountLabel(opts?.account) ??
    findOptionalSanitizedAccount(root) ??
    findOptionalSanitizedAccount(parsed);
  const plan = sanitizeSafeText(
    opts?.plan ?? root.plan ?? root.plan_name ?? root.planName ?? root.tier ?? parsed.plan,
    MAX_ACCOUNT_PLAN_LEN,
  );

  const bars: AgentQuotaBar[] = [];
  const pushBar = (bar: AgentQuotaBar | null) => {
    if (bar && bars.length < MAX_QUOTA_BARS) bars.push(bar);
  };

  for (const listKey of ["usages", "limits", "windows"] as const) {
    const arr = Array.isArray(root[listKey])
      ? root[listKey]
      : Array.isArray(parsed[listKey])
        ? parsed[listKey]
        : null;
    if (!arr) continue;
    for (const item of arr) {
      if (!isRecord(item)) continue;
      pushBar(parseKimiSingleQuotaEntry(item, undefined, safeAccount));
    }
  }

  const usageObj = isRecord(root.usage) ? root.usage : isRecord(parsed.usage) ? parsed.usage : null;
  if (usageObj) {
    let matchedNamedChild = false;
    for (const winKey of KIMI_NAMED_WINDOW_KEYS) {
      const child = usageObj[winKey];
      if (!isRecord(child)) continue;
      matchedNamedChild = true;
      pushBar(parseKimiSingleQuotaEntry(child, winKey, safeAccount));
    }
    if (!matchedNamedChild) {
      pushBar(parseKimiSingleQuotaEntry(usageObj, "周期额度", safeAccount));
    }
  }

  for (const winKey of KIMI_NAMED_WINDOW_KEYS) {
    const child = root[winKey];
    if (!isRecord(child)) continue;
    pushBar(parseKimiSingleQuotaEntry(child, winKey, safeAccount));
  }

  const accountId = safeAccount ? `kimi:${safeAccount}` : "kimi:code";
  const account: HostSubscriptionAccount = {
    id: accountId,
    provider: "kimi",
    source: "kimi",
    ...(safeAccount ? { account: safeAccount } : {}),
    ...(plan ? { plan } : {}),
    status: bars.length > 0 ? "ok" : "no_quota_api",
    ...(bars.length === 0 ? { statusNote: "已连接 Kimi Code，暂无可用额度明细" } : {}),
    quotaCount: bars.length,
  };

  return { bars, account };
}

/**
 * Fetches Kimi Code usage from hardcoded `https://api.kimi.com/coding/v1/usages`.
 * Returns an `"expired"` account on HTTP 401/403 or pre-detected expired token without refresh.
 */
export async function fetchKimiCodeQuotas(opts: {
  accessToken: string;
  account?: string;
  plan?: string;
  expiresAt?: number;
  hasRefreshToken?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ bars: AgentQuotaBar[]; account?: HostSubscriptionAccount }> {
  const safeAccount = sanitizeAccountLabel(opts.account);
  const safePlan = sanitizeSafeText(opts.plan, MAX_ACCOUNT_PLAN_LEN);
  const accountId = safeAccount ? `kimi:${safeAccount}` : "kimi:code";
  const expiredResult = {
    bars: [] as AgentQuotaBar[],
    account: {
      id: accountId,
      provider: "kimi",
      source: "kimi",
      ...(safeAccount ? { account: safeAccount } : {}),
      ...(safePlan ? { plan: safePlan } : {}),
      status: "expired" as const,
      statusNote: "Kimi Code 登录已过期，请重新登录",
      quotaCount: 0,
    },
  };

  if (opts.expiresAt !== undefined && opts.expiresAt <= Date.now() && !opts.hasRefreshToken) {
    return expiredResult;
  }

  const token = opts.accessToken.trim();
  if (!token) return { bars: [] };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return { bars: [] };

  const { controller, cleanup } = linkTimeoutAbort(opts.timeoutMs ?? QUOTA_HTTP_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetchFn(KIMI_CODE_USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": "herdr-pocket",
      },
      signal: controller.signal,
    });
    if (res.status === HTTP_STATUS_UNAUTHORIZED || res.status === HTTP_STATUS_FORBIDDEN) {
      return expiredResult;
    }
    if (!res.ok) return { bars: [] };
    const text = await readBoundedResponseText(res);
    if (!text) return { bars: [] };
    return parseKimiUsageJson(text, { account: safeAccount, plan: safePlan });
  } catch {
    return { bars: [] };
  } finally {
    cleanup();
  }
}

// ============================================================================
// OpenCode Auth Key Reader, MiniMax Coding Plan, OpenRouter & DeepSeek
// ============================================================================

/**
 * Reads `~/.local/share/opencode/auth.json` and relevant environment variables
 * (`OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `MINIMAX_CODING_PLAN_API_KEY`, `MINIMAX_API_KEY`)
 * internally for hostd probes without exposing any secret keys in `otherProviders`.
 */
export function detectOpenCodeAuthKeys(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): OpenCodeAuthKeys {
  let openrouterKey = nonEmptyString(env.OPENROUTER_API_KEY);
  let deepseekKey = nonEmptyString(env.DEEPSEEK_API_KEY);

  let minimaxCodingPlanKey: string | undefined;
  for (const envCandidate of [env.MINIMAX_CODING_PLAN_API_KEY, env.MINIMAX_API_KEY]) {
    const trimmed = nonEmptyString(envCandidate);
    if (trimmed && trimmed.startsWith(MINIMAX_CODING_PLAN_KEY_PREFIX)) {
      minimaxCodingPlanKey = trimmed;
      break;
    }
  }

  const otherProviders: OpenCodeAuthKeys["otherProviders"] = [];
  const parsed = readSmallJsonFile(join(homeDir, ".local", "share", "opencode", "auth.json"));
  if (parsed) {
    for (const [rawProvider, entry] of Object.entries(parsed)) {
      const providerSlug = rawProvider.trim().toLowerCase();
      if (!providerSlug || isSecretLikeString(providerSlug)) continue;
      if (!isRecord(entry)) continue;

      const key = nonEmptyString(entry.key ?? entry.apiKey ?? entry.api_key ?? entry.token);
      const access = nonEmptyString(entry.access ?? entry.access_token ?? entry.accessToken);
      const rawType = nonEmptyString(entry.type)?.toLowerCase();
      if (!key && !access && !rawType) continue;

      if (providerSlug.includes("openrouter")) {
        if (!openrouterKey && key) openrouterKey = key;
        continue;
      }
      if (providerSlug.includes("deepseek")) {
        if (!deepseekKey && key) deepseekKey = key;
        continue;
      }
      if (providerSlug.includes("minimax")) {
        const candidate = key ?? access;
        if (!minimaxCodingPlanKey && candidate && candidate.startsWith(MINIMAX_CODING_PLAN_KEY_PREFIX)) {
          minimaxCodingPlanKey = candidate;
        }
        continue;
      }

      const authType = rawType ?? (access ? "oauth" : "api");
      const account =
        sanitizeAccountLabel(entry.email ?? entry.account ?? entry.label) ??
        extractJwtClaims(access).accountLabel;
      otherProviders.push({
        provider: providerSlug,
        authType,
        ...(account ? { account } : {}),
      });
    }
  }

  return {
    ...(openrouterKey ? { openrouterKey } : {}),
    ...(deepseekKey ? { deepseekKey } : {}),
    ...(minimaxCodingPlanKey ? { minimaxCodingPlanKey } : {}),
    otherProviders,
  };
}

/**
 * Detects a MiniMax Coding Plan key strictly matching the `"sk-cp-"` prefix from
 * `MINIMAX_CODING_PLAN_API_KEY`, `MINIMAX_API_KEY`, or `~/.local/share/opencode/auth.json`.
 */
export function detectMiniMaxCodingPlanKey(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { apiKey?: string; source?: string } {
  for (const envCandidate of [env.MINIMAX_CODING_PLAN_API_KEY, env.MINIMAX_API_KEY]) {
    const trimmed = nonEmptyString(envCandidate);
    if (trimmed && trimmed.startsWith(MINIMAX_CODING_PLAN_KEY_PREFIX)) {
      return { apiKey: trimmed, source: "env" };
    }
  }
  const oc = detectOpenCodeAuthKeys(homeDir, {});
  if (oc.minimaxCodingPlanKey) {
    return { apiKey: oc.minimaxCodingPlanKey, source: "opencode" };
  }
  return {};
}

/**
 * Pure parser for MiniMax Coding Plan `GET https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains`.
 * Checks `base_resp.status_code` for auth/plan errors and normalizes `model_remains` into bars.
 */
export function parseMiniMaxCodingPlanJson(
  raw: string,
  nowMs = Date.now(),
): { bars: AgentQuotaBar[]; account?: HostSubscriptionAccount } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { bars: [] };
  }
  if (!isRecord(parsed)) return { bars: [] };

  const baseResp = isRecord(parsed.base_resp) ? parsed.base_resp : null;
  const statusCode = parseFiniteNumber(baseResp?.status_code) ?? 0;
  const statusMsg = nonEmptyString(baseResp?.status_msg) ?? "";

  if (statusCode !== 0) {
    const isAuthFailure =
      MINIMAX_AUTH_ERROR_CODES.has(statusCode) ||
      /(?:auth|token|api[\s_-]*key|expired|unauthoriz|invalid[\s_-]*key|认证|鉴权|过期|无效)/i.test(statusMsg);
    return {
      bars: [],
      account: {
        id: "minimax:coding-plan",
        provider: "minimax",
        source: "minimax",
        plan: "Coding Plan",
        status: isAuthFailure ? "expired" : "no_quota_api",
        statusNote: isAuthFailure
          ? "MiniMax Coding Plan 密钥已失效或过期"
          : "当前账号暂无有效 Coding Plan 套餐",
        quotaCount: 0,
      },
    };
  }

  const items = Array.isArray(parsed.model_remains) ? parsed.model_remains : null;
  if (!items) {
    if (!baseResp) return { bars: [] };
    return {
      bars: [],
      account: {
        id: "minimax:coding-plan",
        provider: "minimax",
        source: "minimax",
        plan: "Coding Plan",
        status: "no_quota_api",
        statusNote: "当前账号暂无有效 Coding Plan 套餐",
        quotaCount: 0,
      },
    };
  }

  const bars: AgentQuotaBar[] = [];
  for (const rawItem of items) {
    if (!isRecord(rawItem)) continue;
    const total = parseFiniteNumber(rawItem.current_interval_total_count ?? rawItem.total_count);
    if (total === undefined || total <= 0) continue;

    let used: number | undefined;
    if (typeof rawItem.current_interval_remaining_count === "number" && Number.isFinite(rawItem.current_interval_remaining_count)) {
      const remaining = Math.max(0, Math.min(total, rawItem.current_interval_remaining_count));
      used = Math.max(0, total - remaining);
    } else if (typeof rawItem.used_count === "number" && Number.isFinite(rawItem.used_count)) {
      used = Math.max(0, rawItem.used_count);
    } else if (
      typeof rawItem.current_interval_usage_count === "number" &&
      Number.isFinite(rawItem.current_interval_usage_count)
    ) {
      used = Math.max(0, rawItem.current_interval_usage_count);
    }
    if (used === undefined) continue;

    const usedPct = clampUsedPct((used / total) * PCT_MAX);
    const note = `${Math.round(used)}/${Math.round(total)}`;

    const startMs = parseTimestampMs(rawItem.start_time);
    const endMs = parseTimestampMs(rawItem.end_time);
    let windowMinutes = FIVE_HOUR_WINDOW_MINUTES;
    if (startMs !== undefined && endMs !== undefined && endMs > startMs) {
      windowMinutes = Math.max(1, Math.round((endMs - startMs) / (SECONDS_PER_MINUTE * MS_PER_SECOND)));
    }

    let resetAt = endMs;
    if (resetAt === undefined) {
      const remainsRaw = parseFiniteNumber(rawItem.remains_time);
      if (remainsRaw !== undefined && remainsRaw > 0) {
        const remainsMs = remainsRaw > SECONDS_PER_DAY ? Math.round(remainsRaw) : Math.round(remainsRaw * MS_PER_SECOND);
        resetAt = nowMs + remainsMs;
      }
    }

    const modelName = sanitizeSafeText(rawItem.model_name, MAX_MODEL_TAG_LEN);
    const windowTag = formatWindowMinutesLabel(windowMinutes, "5h窗口");
    const label = (modelName ? `${windowTag} · ${modelName}` : windowTag).slice(0, MAX_QUOTA_LABEL_LEN);

    bars.push({
      provider: "minimax",
      source: "minimax",
      label,
      usedPct,
      ...(resetAt ? { resetAt } : {}),
      note,
      windowMinutes,
    });
    if (bars.length >= MAX_QUOTA_BARS) break;
  }

  return {
    bars,
    account: {
      id: "minimax:coding-plan",
      provider: "minimax",
      source: "minimax",
      plan: "Coding Plan",
      status: bars.length > 0 ? "ok" : "no_quota_api",
      ...(bars.length === 0 ? { statusNote: "当前账号暂无有效 Coding Plan 套餐" } : {}),
      quotaCount: bars.length,
    },
  };
}

/**
 * Fetches MiniMax Coding Plan remaining quota from hardcoded
 * `https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains`.
 * Returns `"expired"` on HTTP 401/403 without emitting any fake 0% bar.
 */
export async function fetchMiniMaxCodingPlanQuotas(opts: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ bars: AgentQuotaBar[]; account?: HostSubscriptionAccount }> {
  const key = opts.apiKey.trim();
  if (!key) return { bars: [] };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return { bars: [] };

  const { controller, cleanup } = linkTimeoutAbort(opts.timeoutMs ?? QUOTA_HTTP_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetchFn(MINIMAX_CODING_PLAN_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        "User-Agent": "herdr-pocket",
      },
      signal: controller.signal,
    });
    if (res.status === HTTP_STATUS_UNAUTHORIZED || res.status === HTTP_STATUS_FORBIDDEN) {
      return {
        bars: [],
        account: {
          id: "minimax:coding-plan",
          provider: "minimax",
          source: "minimax",
          plan: "Coding Plan",
          status: "expired",
          statusNote: "MiniMax Coding Plan 密钥已失效或过期",
          quotaCount: 0,
        },
      };
    }
    if (!res.ok) return { bars: [] };
    const text = await readBoundedResponseText(res);
    if (!text) return { bars: [] };
    return parseMiniMaxCodingPlanJson(text);
  } catch {
    return { bars: [] };
  } finally {
    cleanup();
  }
}

function formatUsdAmount(amount: number): string {
  return `$${Math.max(0, amount).toFixed(2)}`;
}

/**
 * Pure parser for OpenRouter `GET https://openrouter.ai/api/v1/key`.
 * Emits a quota bar ONLY when `data.limit` is finite and `> 0`; unlimited pay-as-you-go keys emit
 * an account balance summary with zero fake 0% bars.
 */
export function parseOpenRouterKeyJson(raw: string): {
  bars: AgentQuotaBar[];
  account?: HostSubscriptionAccount;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { bars: [] };
  }
  if (!isRecord(parsed)) return { bars: [] };

  const data = isRecord(parsed.data) ? parsed.data : parsed;
  const hasKeyFields =
    data.usage !== undefined ||
    data.limit !== undefined ||
    data.limit_remaining !== undefined ||
    data.is_free_tier !== undefined ||
    data.label !== undefined;
  if (!hasKeyFields) return { bars: [] };

  const usage = Math.max(0, parseFiniteNumber(data.usage) ?? 0);
  const limit = parseFiniteNumber(data.limit);
  const limitRemaining = parseFiniteNumber(data.limit_remaining);
  const isFreeTier = data.is_free_tier === true;
  const plan = isFreeTier ? "Free" : "Pay-as-you-go";
  // OpenRouter `data.label` often starts with `sk-or-v1-...`; sanitizeAccountLabel rejects token shapes.
  const accountLabel = sanitizeAccountLabel(data.label);

  if (limit !== undefined && limit > 0) {
    const remaining = limitRemaining !== undefined ? Math.max(0, limitRemaining) : Math.max(0, limit - usage);
    const usedPct = clampUsedPct((usage / limit) * PCT_MAX);
    const balanceText = `剩 ${formatUsdAmount(remaining)} / ${formatUsdAmount(limit)}`.slice(0, MAX_ACCOUNT_BALANCE_LEN);
    const bar: AgentQuotaBar = {
      provider: "openrouter",
      source: "openrouter",
      ...(accountLabel ? { account: accountLabel } : {}),
      label: "额度上限",
      usedPct,
      note: balanceText,
    };
    const account: HostSubscriptionAccount = {
      id: "openrouter:key",
      provider: "openrouter",
      source: "openrouter",
      ...(accountLabel ? { account: accountLabel } : {}),
      plan,
      status: "ok",
      balanceText,
      quotaCount: 1,
    };
    return { bars: [bar], account };
  }

  const balanceText = `已用 ${formatUsdAmount(usage)}`.slice(0, MAX_ACCOUNT_BALANCE_LEN);
  const account: HostSubscriptionAccount = {
    id: "openrouter:key",
    provider: "openrouter",
    source: "openrouter",
    ...(accountLabel ? { account: accountLabel } : {}),
    plan,
    status: "ok",
    balanceText,
    statusNote: "按量计费（无硬上限）",
    quotaCount: 0,
  };
  return { bars: [], account };
}

/**
 * Fetches OpenRouter key usage/limit from hardcoded `https://openrouter.ai/api/v1/key`.
 * Returns `"expired"` on HTTP 401/403 without emitting any fake 0% bar.
 */
export async function fetchOpenRouterQuotas(opts: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ bars: AgentQuotaBar[]; account?: HostSubscriptionAccount }> {
  const key = opts.apiKey.trim();
  if (!key) return { bars: [] };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return { bars: [] };

  const { controller, cleanup } = linkTimeoutAbort(opts.timeoutMs ?? QUOTA_HTTP_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetchFn(OPENROUTER_KEY_USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        "User-Agent": "herdr-pocket",
      },
      signal: controller.signal,
    });
    if (res.status === HTTP_STATUS_UNAUTHORIZED || res.status === HTTP_STATUS_FORBIDDEN) {
      return {
        bars: [],
        account: {
          id: "openrouter:key",
          provider: "openrouter",
          source: "openrouter",
          status: "expired",
          statusNote: "OpenRouter API Key 已失效或过期",
          quotaCount: 0,
        },
      };
    }
    if (!res.ok) return { bars: [] };
    const text = await readBoundedResponseText(res);
    if (!text) return { bars: [] };
    return parseOpenRouterKeyJson(text);
  } catch {
    return { bars: [] };
  } finally {
    cleanup();
  }
}

function formatCurrencyBalance(currencyRaw: unknown, amountRaw: unknown): string | undefined {
  const amount = parseFiniteNumber(amountRaw);
  if (amount === undefined) return undefined;
  const currency = (nonEmptyString(currencyRaw) ?? "CNY").toUpperCase();
  const formatted = amount.toFixed(2);
  if (currency === "CNY" || currency === "RMB") return `¥${formatted}`;
  if (currency === "USD") return `$${formatted}`;
  if (currency === "EUR") return `€${formatted}`;
  return `${currency} ${formatted}`;
}

/**
 * Pure parser for DeepSeek `GET https://api.deepseek.com/user/balance`.
 * Emits a `HostSubscriptionAccount` with formatted currency balance (`¥` / `$`) and availability status.
 */
export function parseDeepSeekBalanceJson(raw: string): {
  bars: AgentQuotaBar[];
  account?: HostSubscriptionAccount;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { bars: [] };
  }
  if (!isRecord(parsed)) return { bars: [] };

  const hasDeepSeekFields =
    typeof parsed.is_available === "boolean" || Array.isArray(parsed.balance_infos);
  if (!hasDeepSeekFields) return { bars: [] };

  const isAvailable = parsed.is_available === true;
  const infos = Array.isArray(parsed.balance_infos) ? parsed.balance_infos : [];
  const parts: string[] = [];
  for (const item of infos) {
    if (!isRecord(item)) continue;
    const text = formatCurrencyBalance(
      item.currency,
      item.total_balance ?? item.topped_up_balance ?? item.granted_balance,
    );
    if (text) parts.push(text);
  }
  const balanceText =
    parts.length > 0 ? sanitizeSafeText(parts.join(" / "), MAX_ACCOUNT_BALANCE_LEN) : undefined;

  return {
    bars: [],
    account: {
      id: "deepseek:balance",
      provider: "deepseek",
      source: "deepseek",
      plan: "API Balance",
      status: isAvailable ? "ok" : "error",
      ...(balanceText ? { balanceText } : {}),
      statusNote: isAvailable ? "按量余额可用" : "余额不足",
      quotaCount: 0,
    },
  };
}

/**
 * Fetches DeepSeek pay-as-you-go balance from hardcoded `https://api.deepseek.com/user/balance`.
 * Returns `"expired"` on HTTP 401/403 without emitting any fake 0% bar.
 */
export async function fetchDeepSeekBalance(opts: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ bars: AgentQuotaBar[]; account?: HostSubscriptionAccount }> {
  const key = opts.apiKey.trim();
  if (!key) return { bars: [] };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return { bars: [] };

  const { controller, cleanup } = linkTimeoutAbort(opts.timeoutMs ?? QUOTA_HTTP_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetchFn(DEEPSEEK_BALANCE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        "User-Agent": "herdr-pocket",
      },
      signal: controller.signal,
    });
    if (res.status === HTTP_STATUS_UNAUTHORIZED || res.status === HTTP_STATUS_FORBIDDEN) {
      return {
        bars: [],
        account: {
          id: "deepseek:balance",
          provider: "deepseek",
          source: "deepseek",
          plan: "API Balance",
          status: "expired",
          statusNote: "DeepSeek API Key 已失效或过期",
          quotaCount: 0,
        },
      };
    }
    if (!res.ok) return { bars: [] };
    const text = await readBoundedResponseText(res);
    if (!text) return { bars: [] };
    return parseDeepSeekBalanceJson(text);
  } catch {
    return { bars: [] };
  } finally {
    cleanup();
  }
}

/**
 * Zero-network local detector for secondary subscription/credential sources without a direct
 * quota API: remaining providers in `~/.local/share/opencode/auth.json` (excluding dedicated
 * `minimax`/`openrouter`/`deepseek`) and local Cursor auth/config markers (`~/.cursor`).
 * Never exposes secrets, tokens, or raw emails.
 */
export function detectLocalSubscriptionAccounts(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): HostSubscriptionAccount[] {
  const accounts: HostSubscriptionAccount[] = [];

  const oc = detectOpenCodeAuthKeys(homeDir, env);
  for (const item of oc.otherProviders) {
    const canonProvider = canonicalQuotaProvider(item.provider);
    accounts.push({
      id: `opencode:${item.provider}${item.account ? `:${item.account}` : ""}`,
      provider: canonProvider,
      source: "opencode",
      ...(item.account ? { account: item.account } : {}),
      plan: item.authType === "oauth" ? "OAuth" : "API Key",
      status: "no_quota_api",
      statusNote: "OpenCode 已配置凭据（暂无实时额度接口）",
      quotaCount: 0,
    });
  }

  const cursorDir = join(homeDir, ".cursor");
  const cursorCliConfig = readSmallJsonFile(join(cursorDir, "cli-config.json"));
  const cursorAuthJson = readSmallJsonFile(join(cursorDir, "auth.json"));
  const cursorHasMarker =
    cursorCliConfig !== null ||
    cursorAuthJson !== null ||
    existsSync(join(cursorDir, "ai-tracking", "ai-code-tracking.db")) ||
    existsSync(join(cursorDir, "ide_state.json")) ||
    existsSync(join(homeDir, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"));

  if (cursorHasMarker) {
    const cursorAuthInfo =
      cursorCliConfig && isRecord(cursorCliConfig.authInfo) ? cursorCliConfig.authInfo : null;
    const cursorAccount =
      (cursorAuthInfo ? findOptionalSanitizedAccount(cursorAuthInfo) : undefined) ??
      (cursorCliConfig ? findOptionalSanitizedAccount(cursorCliConfig) : undefined) ??
      (cursorAuthJson ? findOptionalSanitizedAccount(cursorAuthJson) : undefined);
    accounts.push({
      id: "cursor:local",
      provider: "cursor",
      source: "cursor",
      ...(cursorAccount ? { account: cursorAccount } : {}),
      status: "no_quota_api",
      statusNote: "已检测到 Cursor 本地配置（暂无实时额度接口）",
      quotaCount: 0,
    });
  }

  return accounts;
}

function canonicalQuotaProvider(provider: string): string {
  const p = provider.trim().toLowerCase();
  if (p === "openai" || p === "openai-codex" || p === "codex" || p === "chatgpt") return "openai";
  if (p === "anthropic" || p === "claude" || p === "claude-code") return "claude";
  if (
    p === "google" ||
    p === "gemini" ||
    p === "google-gemini" ||
    p === "google-gemini-cli" ||
    p === "google-antigravity" ||
    p === "google-ai-ultra" ||
    p === "antigravity"
  ) {
    return "google";
  }
  if (p === "github-copilot" || p === "copilot" || p === "gh-copilot" || p === "copilot-cli") return "copilot";
  if (p === "kimi" || p === "kimi-code" || p === "kimi-coding" || p === "moonshot" || p === "moonshot-ai") return "kimi";
  if (p === "minimax" || p === "minimax-code" || p === "minimax-coding" || p === "minimax-cn") return "minimax";
  if (p === "deepseek" || p === "deepseek-ai") return "deepseek";
  if (p === "openrouter") return "openrouter";
  return p;
}

function canonicalWindowAndQualifier(label: string): string {
  const trimmed = label.trim();
  const dotParts = trimmed.split("·").map((s) => s.trim());
  const head = dotParts[0] ?? trimmed;
  const qualifier = dotParts.length > 1 ? dotParts.slice(1).join("·").toLowerCase() : "";

  let windowKey: string;
  if (/5\s*h|five\s*hour|5小时/i.test(head)) {
    windowKey = "5h";
  } else if (/7\s*d|week(?:ly)?|周额度|7天/i.test(head)) {
    windowKey = "7d";
  } else if (/24\s*h|dai?ly|1\s*d(?:ay)?|日额度/i.test(head)) {
    windowKey = "24h";
  } else if (/30\s*d|month(?:ly)?|月额度/i.test(head)) {
    windowKey = "30d";
  } else {
    windowKey = head.toLowerCase().replace(/\s+/g, " ");
  }
  return qualifier ? `${windowKey}|${qualifier}` : windowKey;
}

const SPECIFICITY_WEIGHT_RESET_AT = 4;
const SPECIFICITY_WEIGHT_ACCOUNT = 4;
const SPECIFICITY_WEIGHT_NOTE = 2;
const SPECIFICITY_WEIGHT_WINDOW_MINUTES = 2;
const SPECIFICITY_WEIGHT_DIRECT_SOURCE = 1;

function barSpecificityScore(bar: AgentQuotaBar): number {
  let score = 0;
  if (bar.resetAt !== undefined) score += SPECIFICITY_WEIGHT_RESET_AT;
  if (bar.account) score += SPECIFICITY_WEIGHT_ACCOUNT;
  if (bar.note) score += SPECIFICITY_WEIGHT_NOTE;
  if (bar.windowMinutes !== undefined) score += SPECIFICITY_WEIGHT_WINDOW_MINUTES;
  if (bar.source && !AGGREGATOR_QUOTA_SOURCES.has(bar.source.toLowerCase())) {
    score += SPECIFICITY_WEIGHT_DIRECT_SOURCE;
  }
  return score;
}

interface TimedQuotaBar {
  bar: AgentQuotaBar;
  at: number;
}

function deduplicateTimedQuotaBars(items: TimedQuotaBar[]): AgentQuotaBar[] {
  interface KeptEntry { bar: AgentQuotaBar; at: number; baseKey: string; identityKey: string; }
  const kept: KeptEntry[] = [];
  for (const item of items) {
    const baseKey = `${canonicalQuotaProvider(item.bar.provider)}|${canonicalWindowAndQualifier(item.bar.label)}`;
    const identityKey = item.bar.accountKey
      ? `id:${item.bar.accountKey}${item.bar.workspaceKey ? `|ws:${item.bar.workspaceKey}` : ""}`
      : (item.bar.account ?? "").trim().toLowerCase();
    const itemAt = item.bar.lastSuccessAt ?? item.bar.sampledAt ?? item.at;
    const existingIdx = kept.findIndex((k) => {
      if (k.baseKey !== baseKey) return false;
      if (k.identityKey !== identityKey) {
        if (k.identityKey.startsWith("id:") || identityKey.startsWith("id:")) return false;
        if (k.identityKey && identityKey) return false;
      }
      return true;
    });
    if (existingIdx < 0) { kept.push({ bar: item.bar, at: itemAt, baseKey, identityKey }); continue; }
    const existing = kept[existingIdx]!;
    const curStale = Boolean(existing.bar.stale), newStale = Boolean(item.bar.stale);
    const shouldReplace = curStale !== newStale
      ? curStale
      : itemAt > existing.at || (itemAt === existing.at && barSpecificityScore(item.bar) > barSpecificityScore(existing.bar));
    if (shouldReplace) kept[existingIdx] = { bar: item.bar, at: itemAt, baseKey, identityKey };
  }
  return kept.map((k) => k.bar);
}

/**
 * Deduplicates merged quota bars across multiple CLI/OAuth sources while keeping distinct
 * accounts and distinct model/pool qualifiers (e.g. `5h · Claude/GPT` vs `5h窗口`).
 */
export function deduplicateQuotaBars(bars: AgentQuotaBar[]): AgentQuotaBar[] {
  return deduplicateTimedQuotaBars(bars.map((bar) => ({ bar, at: 0 })));
}

const ACCOUNT_STATUS_SIGNAL_RANK: Readonly<Record<HostSubscriptionAccountStatus, number>> = {
  ok: 4,
  needs_cli_upgrade: 3,
  expired: 2,
  error: 1,
  no_quota_api: 0,
};

const ACCOUNT_DETAIL_WEIGHT_BALANCE = 4;
const ACCOUNT_DETAIL_WEIGHT_PLAN = 2;
const ACCOUNT_DETAIL_WEIGHT_NOTE = 1;

function accountDetailScore(acc: HostSubscriptionAccount): number {
  let score = 0;
  if (acc.balanceText) score += ACCOUNT_DETAIL_WEIGHT_BALANCE;
  if (acc.plan) score += ACCOUNT_DETAIL_WEIGHT_PLAN;
  if (acc.statusNote) score += ACCOUNT_DETAIL_WEIGHT_NOTE;
  return score;
}

function compareAccountPriority(a: HostSubscriptionAccount, b: HostSubscriptionAccount): number {
  const rankDiff = ACCOUNT_STATUS_SIGNAL_RANK[b.status] - ACCOUNT_STATUS_SIGNAL_RANK[a.status];
  if (rankDiff !== 0) return rankDiff;
  const quotaDiff = b.quotaCount - a.quotaCount;
  if (quotaDiff !== 0) return quotaDiff;
  const detailDiff = accountDetailScore(b) - accountDetailScore(a);
  if (detailDiff !== 0) return detailDiff;
  const provDiff = canonicalQuotaProvider(a.provider).localeCompare(canonicalQuotaProvider(b.provider));
  if (provDiff !== 0) return provDiff;
  const srcDiff = a.source.localeCompare(b.source);
  if (srcDiff !== 0) return srcDiff;
  return a.id.localeCompare(b.id);
}

/**
 * Deduplicates host subscription accounts by `(provider, source, account)`, keeping the
 * higher-signal status/metadata entry, and sorts deterministically by signal priority.
 */
export function deduplicateSubscriptionAccounts(
  accounts: readonly HostSubscriptionAccount[],
): HostSubscriptionAccount[] {
  const byKey = new Map<string, HostSubscriptionAccount>();
  for (const acc of accounts) {
    const providerKey = canonicalQuotaProvider(acc.provider);
    const sourceKey = acc.source.trim().toLowerCase();
    const accountKey = acc.accountKey
      ? `id:${acc.accountKey}${acc.workspaceKey ? `|ws:${acc.workspaceKey}` : ""}`
      : (acc.account ?? "").trim().toLowerCase();
    const key = `${providerKey}|${sourceKey}|${accountKey}`;
    const existing = byKey.get(key);
    if (!existing || compareAccountPriority(acc, existing) < 0) {
      byKey.set(key, acc);
    }
  }
  return [...byKey.values()].sort(compareAccountPriority).slice(0, MAX_HOST_SUBSCRIPTION_ACCOUNTS);
}

function inferProviderFromModel(
  model: string | undefined,
): "openai" | "claude" | "google" | "kimi" | "minimax" | "deepseek" | "copilot" | null {
  if (!model) return null;
  const m = model.toLowerCase();
  if (/claude|sonnet|opus|haiku|anthropic/.test(m)) return "claude";
  if (/gemini|veo|imagen|google/.test(m)) return "google";
  if (/gpt|codex|chatgpt|openai|\bo[134](?:[-._\s]|$)/.test(m)) return "openai";
  if (/kimi|moonshot/.test(m)) return "kimi";
  if (/minimax|abab/.test(m)) return "minimax";
  if (/deepseek/.test(m)) return "deepseek";
  if (/copilot/.test(m)) return "copilot";
  return null;
}

/**
 * Stable-sorts quota bars to show the active agent's harness & model provider first
 * without mutating the input array.
 */
export function prioritizeQuotasForAgent(
  bars: AgentQuotaBar[],
  harness?: string,
  model?: string,
): AgentQuotaBar[] {
  if (bars.length <= 1) return bars.slice();
  const h = (harness ? (harnessId(harness) ?? harness) : "").toLowerCase().trim();
  const modelProv = inferProviderFromModel(model);

  const scoreBar = (bar: AgentQuotaBar): number => {
    const prov = canonicalQuotaProvider(bar.provider);
    const isAgyGemini = /·\s*gemini\b/i.test(bar.label);
    const isAgyClaudeGpt = /·\s*claude\/gpt\b/i.test(bar.label);
    const isAgyBar = isAgyGemini || isAgyClaudeGpt;

    if (h === "antigravity" || h === "agy") {
      if (modelProv === "claude" || modelProv === "openai") {
        if (isAgyClaudeGpt) return 0;
        if (isAgyGemini) return 1;
        if (prov === modelProv) return 2;
        if (prov === "google") return 3;
        return 4;
      }
      if (isAgyGemini) return 0;
      if (isAgyClaudeGpt) return 1;
      if (prov === "google") return 2;
      return 3;
    }

    if (h === "codex") {
      if (prov === "openai") return 0;
      if (modelProv && prov === modelProv) return 1;
      return 2;
    }

    if (h === "claude" || h === "claude-code") {
      if (prov === "claude" && !isAgyBar) return 0;
      if (prov === "claude" && isAgyBar) return 1;
      if (modelProv && prov === modelProv) return 2;
      return 3;
    }

    if (h === "gemini" || h === "gemini-cli") {
      if (prov === "google") return 0;
      if (modelProv && prov === modelProv) return 1;
      return 2;
    }

    if (h === "kimi" || h === "kimi-code") {
      if (prov === "kimi") return 0;
      if (modelProv && prov === modelProv) return 1;
      return 2;
    }

    if (h === "minimax" || h === "mcode") {
      if (prov === "minimax") return 0;
      if (modelProv && prov === modelProv) return 1;
      return 2;
    }

    if (h === "copilot" || h === "gh-copilot") {
      if (prov === "copilot") return 0;
      if (modelProv && prov === modelProv) return 1;
      return 2;
    }

    if (h === "deepseek" || h === "dsh") {
      if (prov === "deepseek") return 0;
      if (modelProv && prov === modelProv) return 1;
      return 2;
    }

    if (modelProv) {
      if (prov === modelProv && !isAgyBar) return 0;
      if (prov === modelProv && isAgyBar) return 1;
      return 2;
    }

    return 0;
  };

  return bars
    .map((bar, index) => ({ bar, index, score: scoreBar(bar) }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((x) => x.bar);
}

function isExecutableCandidate(filePath: string, isWin: boolean): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (isWin) return true;
    return (st.mode & POSIX_EXEC_MODE_MASK) !== 0;
  } catch {
    return false;
  }
}

/**
 * Resolves all distinct executable candidates for a quota CLI (`omp`, `agy`, `gh`) in priority order:
 * 1) Directories in `opts.pathEnv ?? process.env.PATH`
 * 2) `${homedir()}/.local/bin`
 * 3) `/opt/homebrew/bin`
 * 4) `/usr/local/bin`
 * 5) Remaining directories from `commonBins()`
 *
 * Deduplicates symlinks to the same underlying binary via canonical `realpathSync` (falling back
 * to normalized path on error) while preserving distinct installations (e.g. `~/.local/bin/agy`
 * vs `/opt/homebrew/bin/agy`, or `~/.local/bin/omp` vs `~/.bun/bin/omp`) for runtime fall-through.
 */
export function resolveQuotaCliCandidates(
  name: QuotaCliName,
  opts?: ResolveQuotaCliCandidatesOptions,
): string[] {
  const plat = opts?.platform ?? process.platform;
  const isWin = plat === "win32";
  const pathDelim = isWin ? ";" : delimiter;
  const rawPathEnv = opts?.pathEnv !== undefined ? opts.pathEnv : (process.env.PATH ?? "");
  const pathDirs = rawPathEnv
    .split(pathDelim)
    .map((d) => d.trim())
    .filter(Boolean);

  const home = opts?.homeDir ?? homedir();
  const extraDirs =
    opts?.commonBinDirs !== undefined
      ? [...opts.commonBinDirs]
      : isWin
        ? [join(home, ".local", "bin"), ...commonBins(home)]
        : [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", ...commonBins(home)];

  const realpathFn = opts?.realpathImpl ?? realpathSync;
  const seenDirs = new Set<string>();
  const seenCanonical = new Set<string>();
  const candidates: string[] = [];

  for (const rawDir of [...pathDirs, ...extraDirs]) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const normDir = normalize(dir);
    if (seenDirs.has(normDir)) continue;
    seenDirs.add(normDir);

    const exts = isWin ? WINDOWS_EXECUTABLE_EXTS : ([""] as const);
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      if (!isExecutableCandidate(candidate, isWin)) continue;
      let canonical: string;
      try {
        canonical = realpathFn(candidate);
      } catch {
        canonical = normalize(candidate);
      }
      if (seenCanonical.has(canonical)) continue;
      seenCanonical.add(canonical);
      candidates.push(candidate);
      if (isWin) break;
    }
  }

  return candidates;
}

function cacheWorkingQuotaCliBinary(name: QuotaCliName, bin: string, epoch: number): void {
  if (epoch === quotaCacheEpoch) {
    binPathCache.set(name, { at: Date.now(), bin });
  }
}

async function resolveQuotaCliCandidatesAsync(name: QuotaCliName, epoch: number): Promise<string[]> {
  const isWin = process.platform === "win32";
  const cached = binPathCache.get(name);
  const hasFreshCache = Boolean(cached && Date.now() - cached.at < BIN_PATH_CACHE_MS);
  if (isWin) {
    const hits = await windowsQuotaCliCandidates(name, {
      preferred: hasFreshCache ? cached?.bin ?? undefined : undefined,
      skipFallback: hasFreshCache && cached?.bin === null,
    });
    if (!hits.length && !hasFreshCache && epoch === quotaCacheEpoch) binPathCache.set(name, { at: Date.now(), bin: null });
    return hits;
  }
  const ordered = resolveQuotaCliCandidates(name);
  if (hasFreshCache && cached?.bin && isExecutableCandidate(cached.bin, false)) {
    const canonical = (file: string) => {
      try { return realpathSync(file); } catch { return normalize(file); }
    };
    const preferred = canonical(cached.bin);
    return [cached.bin, ...ordered.filter(file => canonical(file) !== preferred)];
  }
  if (ordered.length || (hasFreshCache && cached?.bin === null)) return ordered;
  const shellBin = (await findPrograms([name])).get(name);
  if (shellBin && isExecutableCandidate(shellBin, false)) ordered.push(shellBin);
  if (ordered.length === 0 && epoch === quotaCacheEpoch) {
    binPathCache.set(name, { at: Date.now(), bin: null });
  }
  return ordered;
}

function hasOmpConfig(homeDir = homedir()): boolean {
  const ompDir = join(homeDir, ".omp");
  return existsSync(join(ompDir, "agent", "agent.db")) || existsSync(ompDir);
}

function yieldBackgroundTick(): Promise<void> {
  return new Promise<void>((resolve) => {
    const imm = setImmediate(resolve);
    imm.unref?.();
  });
}

function startSourceRefresh(
  source: QuotaSourceId,
  opts?: { codexSessionId?: string; forceRefresh?: boolean; bypassRateLimit?: boolean },
): Promise<AgentQuotaBar[]> {
  const existing = sourceInFlight.get(source);
  if (existing) return existing.promise;
  let syncMeta: Pick<HostQuotaSyncNotification, "status" | "statusNote" | "retryAfterMs"> | undefined;

  const epoch = quotaCacheEpoch;
  const ac = new AbortController();
  const current = () => epoch === quotaCacheEpoch && !ac.signal.aborted;
  const job = (async () => {
    // Yield one tick so request-path callers finish in O(1) before any background fs/CLI/HTTP probe starts.
    await yieldBackgroundTick();
    if (!current()) return [];
    try {
      const home = homedir();
      let result: Omit<SourceQuotaCacheEntry, "at">;

      switch (source) {
        case "omp": {
          if (!hasOmpConfig(home)) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const candidates = await resolveQuotaCliCandidatesAsync("omp", epoch);
          if (epoch !== quotaCacheEpoch) return [];
          if (candidates.length === 0) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }

          let chosenBars: AgentQuotaBar[] = [];
          let chosenAccounts: HostSubscriptionAccount[] = [];
          let anySucceeded = false;
          let lastErr: unknown;

          for (const bin of candidates) {
            if (epoch !== quotaCacheEpoch || ac.signal.aborted) return [];
            try {
              const { stdout } = await execFileAsync(bin, ["usage", "--json", "--redact"], {
                timeout: OMP_CLI_TIMEOUT_MS,
                maxBuffer: QUOTA_CLI_MAX_BUFFER_BYTES,
                signal: ac.signal,
              });
              anySucceeded = true;
              const parsed = parseOmpUsageReport(stdout);
              if (parsed.bars.length > 0 || parsed.accounts.length > 0) {
                chosenBars = parsed.bars;
                chosenAccounts = parsed.accounts;
                cacheWorkingQuotaCliBinary("omp", bin, epoch);
                break;
              }
            } catch (err) {
              lastErr = err;
            }
          }

          if (!anySucceeded && lastErr !== undefined) {
            throw lastErr;
          }
          result = { bars: chosenBars, accounts: chosenAccounts, ttlMs: QUOTA_CACHE_MS };
          break;
        }

        case "agy": {
          const agyInfo = readAntigravityOAuthInfo(home);
          if (!agyInfo.hasOAuth) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const agyPlan = agyInfo.plan ?? "Antigravity";
          const candidates = await resolveQuotaCliCandidatesAsync("agy", epoch);
          if (epoch !== quotaCacheEpoch) return [];
          if (candidates.length === 0) {
            result = {
              bars: [],
              accounts: [
                {
                  id: "agy:antigravity",
                  provider: "google",
                  source: "agy",
                  ...(agyInfo.account ? { account: agyInfo.account } : {}),
                  plan: agyPlan,
                  status: "no_quota_api",
                  statusNote: "已检测到 Antigravity OAuth，未找到 agy 命令",
                  quotaCount: 0,
                },
              ],
              ttlMs: QUOTA_UNCONFIGURED_TTL_MS,
            };
            break;
          }

          let resolvedBars: AgentQuotaBar[] | null = null;
          let workingBin: string | null = null;
          let unsupportedCount = 0;
          let lastOtherErr: unknown;

          for (const bin of candidates) {
            if (epoch !== quotaCacheEpoch || ac.signal.aborted) return [];
            try {
              const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
                timeout: AGY_CLI_TIMEOUT_MS,
                maxBuffer: QUOTA_CLI_MAX_BUFFER_BYTES,
                signal: ac.signal,
              });
              const parsedBars = parseAgyUsageJson(stdout);
              const enrichedBars = parsedBars.map((b) =>
                !b.account && agyInfo.account ? { ...b, account: agyInfo.account } : b,
              );
              if (enrichedBars.length > 0) {
                resolvedBars = enrichedBars;
                workingBin = bin;
                break;
              }
              if (isValidAgyUsageJsonResponse(stdout) && resolvedBars === null) {
                resolvedBars = enrichedBars;
                workingBin = bin;
              }
            } catch (err) {
              const errObj = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
              const combined = [errObj.stderr, errObj.stdout, errObj.message]
                .filter((x): x is string => typeof x === "string")
                .join("\n");
              if (isAgyUsageUnsupportedError(combined)) {
                unsupportedCount += 1;
                continue;
              }
              lastOtherErr = err;
            }
          }

          if (workingBin) {
            cacheWorkingQuotaCliBinary("agy", workingBin, epoch);
          }

          if (resolvedBars !== null) {
            const agyAccount = resolvedBars.find((b) => b.account)?.account ?? agyInfo.account;
            const agyIdField = agyInfo.accountKey ? { accountKey: agyInfo.accountKey } : {};
            const taggedAgyBars = resolvedBars.map((b) => ({ ...agyIdField, ...b }));
            result = {
              bars: taggedAgyBars,
              accounts: [
                {
                  id: "agy:antigravity",
                  provider: "google",
                  source: "agy",
                  ...(agyAccount ? { account: agyAccount } : {}),
                  ...agyIdField,
                  plan: agyPlan,
                  status: taggedAgyBars.length > 0 ? "ok" : "no_quota_api",
                  ...(taggedAgyBars.length === 0 ? { statusNote: "Antigravity 暂未返回实时额度数据" } : {}),
                  quotaCount: taggedAgyBars.length,
                },
              ],
              ttlMs: QUOTA_CACHE_MS,
            };
          } else if (unsupportedCount === candidates.length) {
            result = {
              bars: [],
              accounts: [
                {
                  id: "agy:antigravity",
                  provider: "google",
                  source: "agy",
                  ...(agyInfo.account ? { account: agyInfo.account } : {}),
                  plan: agyPlan,
                  status: "needs_cli_upgrade",
                  statusNote: "当前 agy 版本过旧（< 1.5.22），请升级以获取实时额度",
                  quotaCount: 0,
                },
              ],
              ttlMs: AGY_UNSUPPORTED_TTL_MS,
            };
          } else if (lastOtherErr !== undefined) {
            const prev = sourceQuotaCache.get("agy");
            if (prev && prev.bars.length > 0) {
              throw lastOtherErr;
            }
            result = {
              bars: [],
              accounts: [
                {
                  id: "agy:antigravity",
                  provider: "google",
                  source: "agy",
                  ...(agyInfo.account ? { account: agyInfo.account } : {}),
                  plan: agyPlan,
                  status: "no_quota_api",
                  statusNote: "Antigravity 额度查询暂不可用",
                  quotaCount: 0,
                },
              ],
              ttlMs: QUOTA_CACHE_MS,
            };
          } else {
            result = {
              bars: [],
              accounts: [
                {
                  id: "agy:antigravity",
                  provider: "google",
                  source: "agy",
                  ...(agyInfo.account ? { account: agyInfo.account } : {}),
                  plan: agyPlan,
                  status: "no_quota_api",
                  statusNote: "Antigravity 暂未返回实时额度数据",
                  quotaCount: 0,
                },
              ],
              ttlMs: QUOTA_CACHE_MS,
            };
          }
          break;
        }

        case "codex": {
          const codexHome = defaultCodexHome(home);
          const auth = detectCodexOAuth(codexHome);
          if (!auth.isOAuth) { result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS }; break; }
          const previous = sourceQuotaCache.get("codex");
          const breaker = quotaCircuitBreaker.shouldSkipProbe("codex", Date.now(), { forceRefresh: opts?.forceRefresh, bypassRateLimit: opts?.bypassRateLimit });
          if (breaker.skip) {
            const rlAcc: HostSubscriptionAccount = { id: auth.accountLabel ? `codex:${auth.accountLabel}` : "codex:openai", provider: "openai", source: "codex", ...(auth.accountLabel ? { account: auth.accountLabel } : {}), ...(auth.plan ? { plan: auth.plan } : {}), status: "error", statusNote: breaker.statusNote, quotaCount: previous?.bars.length ?? 0, stale: true };
            syncMeta = { status: "rate_limited", statusNote: breaker.statusNote, retryAfterMs: breaker.remainingMs };
            result = { whamVerified: previous?.whamVerified, bars: (previous?.bars ?? []).map((b) => ({ ...b, stale: true })), accounts: [rlAcc], ttlMs: breaker.remainingMs ?? QUOTA_CACHE_MS };
            break;
          }
          const wham = auth.accessToken
            ? await fetchCodexWhamQuotasWithStatus({ accessToken: auth.accessToken, accountId: auth.accountId, accountLabel: auth.accountLabel, timeoutMs: sourceQuotaCache.has("codex") ? QUOTA_HTTP_TIMEOUT_MS : CODEX_COLD_WHAM_TIMEOUT_MS, signal: ac.signal })
            : { bars: [], expired: false };
          if (!current()) return [];
          if (wham.rateLimited) {
            const rl = quotaCircuitBreaker.recordRateLimit("codex", Date.now(), wham.retryAfterMs);
            const rlAcc: HostSubscriptionAccount = { id: auth.accountLabel ? `codex:${auth.accountLabel}` : "codex:openai", provider: "openai", source: "codex", ...(auth.accountLabel ? { account: auth.accountLabel } : {}), ...(auth.plan ? { plan: auth.plan } : {}), status: "error", statusNote: rl.statusNote, quotaCount: previous?.bars.length ?? 0, stale: true };
            syncMeta = { status: "rate_limited", statusNote: rl.statusNote, retryAfterMs: rl.backoffMs };
            result = { whamVerified: previous?.whamVerified, bars: (previous?.bars ?? []).map((b) => ({ ...b, stale: true })), accounts: [rlAcc], ttlMs: rl.backoffMs };
            break;
          }
          if (wham.bars.length > 0) quotaCircuitBreaker.recordSuccess("codex");
          if (!wham.expired && !wham.bars.length && previous?.bars.length) {
            result = { whamVerified: previous.whamVerified, bars: previous.bars.map(bar => ({ ...bar, stale: true })), accounts: previous.accounts.map(account => ({ ...account, stale: true })), ttlMs: QUOTA_CACHE_MS };
            break;
          }
          const rawBars = wham.expired || wham.bars.length ? wham.bars : await readCodexRolloutRateLimits(codexHome, { sessionId: opts?.codexSessionId, account: auth.accountLabel, accountId: auth.accountId, requireAccountId: codexAuth?.requireAccountId, minMtimeMs: codexAuth?.mtimeMs });
          const codexIdFields = { ...(auth.accountKey ? { accountKey: auth.accountKey } : {}), ...(auth.workspaceKey ? { workspaceKey: auth.workspaceKey } : {}) };
          const sameCodexOwner = (b: AgentQuotaBar): boolean => {
            if (auth.accountKey || b.accountKey) { if (!auth.accountKey || b.accountKey !== auth.accountKey) return false; }
            if (auth.workspaceKey || b.workspaceKey) { if (!auth.workspaceKey || b.workspaceKey !== auth.workspaceKey) return false; }
            return !auth.accountLabel || !b.account || b.account === auth.accountLabel;
          };
          const bars = (() => {
            if (wham.expired || !previous?.bars.length || rawBars.length === 0) return rawBars;
            const barKey = (b: AgentQuotaBar): string => `${b.provider}:${b.source ?? ""}:${b.windowMinutes ?? b.label}`;
            const presentKeys = new Set(rawBars.map(barKey));
            const missingPrev = previous.bars.filter((b) => !presentKeys.has(barKey(b)) && sameCodexOwner(b)).map((b) => ({ ...b, stale: true }));
            return missingPrev.length > 0 ? [...rawBars, ...missingPrev] : rawBars;
          })().map((b) => ({ ...codexIdFields, ...b }));
          const plan = sanitizeSafeText(bars[0]?.note ?? auth.plan, MAX_ACCOUNT_PLAN_LEN);
          const statusNote = bars.length === 0 ? (wham.expired ? "Codex OAuth 登录已过期，请重新运行 codex login" : "已登录 Codex OAuth，暂无近期额度记录") : undefined;
          const codexAccountId = auth.accountKey ? `codex:${auth.accountKey}${auth.workspaceKey ? `:${auth.workspaceKey}` : ""}` : auth.accountLabel ? `codex:${auth.accountLabel}` : "codex:openai";
          const codexAccount: HostSubscriptionAccount = { id: codexAccountId, provider: "openai", source: "codex", ...(auth.accountLabel ? { account: auth.accountLabel } : {}), ...codexIdFields, ...(plan ? { plan } : {}), status: bars.length > 0 ? "ok" : wham.expired ? "expired" : "no_quota_api", ...(statusNote ? { statusNote } : {}), quotaCount: bars.length };
          if (wham.expired) syncMeta = { status: "expired", statusNote };
          result = { bars, accounts: [codexAccount], ttlMs: QUOTA_CACHE_MS, whamVerified: wham.bars.length > 0 };
          break;
        }

        case "claude": {
          const claudeHome = defaultClaudeHome(home);
          let auth = detectClaudeOAuth(claudeHome, process.env, { ignoreThirdPartyBaseUrl: true });
          if (!auth.isOAuth || !auth.accessToken) {
            auth = await readClaudeOAuthFromMacosKeychain({ claudeHome, ignoreThirdPartyBaseUrl: true, signal: ac.signal });
            if (epoch !== quotaCacheEpoch) return [];
          }
          if (!auth.isOAuth || !auth.accessToken) { result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS }; break; }
          const previous = sourceQuotaCache.get("claude");
          const breaker = quotaCircuitBreaker.shouldSkipProbe("claude", Date.now(), { forceRefresh: opts?.forceRefresh, bypassRateLimit: opts?.bypassRateLimit });
          if (breaker.skip) {
            const rlAcc: HostSubscriptionAccount = { id: auth.account ? `claude:${auth.account}` : "claude:oauth", provider: "claude", source: "claude", ...(auth.account ? { account: auth.account } : {}), ...(auth.plan ? { plan: auth.plan } : {}), status: "error", statusNote: breaker.statusNote, quotaCount: previous?.bars.length ?? 0, stale: true };
            syncMeta = { status: "rate_limited", statusNote: breaker.statusNote, retryAfterMs: breaker.remainingMs };
            result = { bars: (previous?.bars ?? []).map((b) => ({ ...b, stale: true })), accounts: [rlAcc], ttlMs: breaker.remainingMs ?? QUOTA_CACHE_MS };
            break;
          }
          const fetched = await fetchClaudeOAuthQuotasWithStatus({ accessToken: auth.accessToken, account: auth.account, signal: ac.signal });
          if (fetched.rateLimited) {
            const rl = quotaCircuitBreaker.recordRateLimit("claude", Date.now(), fetched.retryAfterMs);
            const rlAcc: HostSubscriptionAccount = { id: auth.account ? `claude:${auth.account}` : "claude:oauth", provider: "claude", source: "claude", ...(auth.account ? { account: auth.account } : {}), ...(auth.plan ? { plan: auth.plan } : {}), status: "error", statusNote: rl.statusNote, quotaCount: previous?.bars.length ?? 0, stale: true };
            syncMeta = { status: "rate_limited", statusNote: rl.statusNote, retryAfterMs: rl.backoffMs };
            result = { bars: (previous?.bars ?? []).map((b) => ({ ...b, stale: true })), accounts: [rlAcc], ttlMs: rl.backoffMs };
            break;
          }
          if (fetched.bars.length > 0) quotaCircuitBreaker.recordSuccess("claude");
          else if (fetched.status === "expired") syncMeta = { status: "expired", statusNote: fetched.statusNote };
          const claudeIdFields = { ...(auth.accountKey ? { accountKey: auth.accountKey } : {}), ...(auth.workspaceKey ? { workspaceKey: auth.workspaceKey } : {}) };
          const claudeBars = fetched.bars.map((b) => ({ ...claudeIdFields, ...b }));
          const claudeAccount: HostSubscriptionAccount = { id: auth.account ? `claude:${auth.account}` : "claude:oauth", provider: "claude", source: "claude", ...(auth.account ? { account: auth.account } : {}), ...claudeIdFields, ...(auth.plan ? { plan: auth.plan } : {}), status: fetched.status, ...(fetched.statusNote ? { statusNote: fetched.statusNote } : {}), quotaCount: claudeBars.length };
          result = { bars: claudeBars, accounts: [claudeAccount], ttlMs: QUOTA_CACHE_MS };
          break;
        }

        case "pi": {
          const piProviders = detectPiOAuthProviders(defaultPiHome(home));
          if (piProviders.length === 0) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const codexHome = defaultCodexHome(home);
          const directCodex = detectCodexOAuth(codexHome);
          const directClaude = detectClaudeOAuth(defaultClaudeHome(home), process.env, {
            ignoreThirdPartyBaseUrl: true,
          });
          const collected: AgentQuotaBar[] = [];
          const accounts: HostSubscriptionAccount[] = [];

          for (const entry of piProviders) {
            if (!current()) return [];
            const key = entry.provider.toLowerCase();
            const canonProvider = canonicalQuotaProvider(entry.provider);
            const accId = `pi:${key}${entry.account ? `:${entry.account}` : ""}`;

            if (key === "openai-codex" || key === "codex") {
              // Masked emails and plan labels are not account identifiers.
              const sameAsDirect = directCodex.isOAuth && Boolean(
                entry.accountId && directCodex.accountId
                  ? entry.accountId === directCodex.accountId
                  : entry.accessToken && entry.accessToken === directCodex.accessToken,
              );
              if (sameAsDirect) {
                accounts.push({
                  id: accId,
                  provider: canonProvider,
                  source: "pi",
                  ...(entry.account ? { account: entry.account } : {}),
                  status: "no_quota_api",
                  statusNote: "Pi 已登记 Codex OAuth（由 Codex 直连采集）",
                  quotaCount: 0,
                });
                continue;
              }
              // Only the direct collector owns ~/.codex/sessions. A distinct Pi
              // identity must never inherit that account's anonymous rollout.
              const { bars: codexBars, expired } = entry.accessToken
                ? await fetchCodexWhamQuotasWithStatus({
                    accessToken: entry.accessToken,
                    accountId: entry.accountId,
                    accountLabel: entry.account,
                    signal: ac.signal,
                  })
                : { bars: [], expired: false };
              collected.push(...codexBars.map((bar) => ({ ...bar, source: "pi" })));
              accounts.push({
                id: accId,
                provider: canonProvider,
                source: "pi",
                ...(entry.account ? { account: entry.account } : {}),
                status: codexBars.length > 0 ? "ok" : expired ? "expired" : "no_quota_api",
                ...(codexBars.length === 0
                  ? { statusNote: expired ? "Pi Codex OAuth 已过期" : "Pi 已登记 Codex OAuth" }
                  : {}),
                quotaCount: codexBars.length,
              });
            } else if (key === "anthropic" || key === "claude") {
              const sameAsDirect =
                directClaude.isOAuth &&
                (!entry.account || !directClaude.account || entry.account === directClaude.account);
              if (sameAsDirect || !entry.accessToken) {
                accounts.push({
                  id: accId,
                  provider: canonProvider,
                  source: "pi",
                  ...(entry.account ? { account: entry.account } : {}),
                  status: "no_quota_api",
                  statusNote: sameAsDirect
                    ? "Pi 已登记 Claude OAuth（由 Claude 直连采集）"
                    : "Pi 已登记 Claude OAuth",
                  quotaCount: 0,
                });
                continue;
              }
              const claudeRes = await fetchClaudeOAuthQuotasWithStatus({
                accessToken: entry.accessToken,
                account: entry.account,
                signal: ac.signal,
              });
              collected.push(...claudeRes.bars.map((bar) => ({ ...bar, source: "pi" })));
              accounts.push({
                id: accId,
                provider: canonProvider,
                source: "pi",
                ...(entry.account ? { account: entry.account } : {}),
                status: claudeRes.status,
                ...(claudeRes.statusNote ? { statusNote: claudeRes.statusNote } : {}),
                quotaCount: claudeRes.bars.length,
              });
            } else {
              // `google-antigravity` is handled by `agy`; `google-gemini-cli` and others have no quota API yet.
              accounts.push({
                id: accId,
                provider: canonProvider,
                source: "pi",
                ...(entry.account ? { account: entry.account } : {}),
                status: "no_quota_api",
                statusNote: "Pi 已登记 OAuth 账号（暂无实时额度接口）",
                quotaCount: 0,
              });
            }
          }
          result = { bars: collected, accounts, ttlMs: QUOTA_CACHE_MS };
          break;
        }

        case "gemini": {
          const gem = detectGeminiCliOAuth(home);
          if (!gem.isOAuth) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const expired = gem.expired === true;
          result = {
            bars: [],
            accounts: [
              {
                id: "gemini:cli",
                provider: "google",
                source: "gemini",
                ...(gem.account ? { account: gem.account } : {}),
                status: expired ? "expired" : "no_quota_api",
                statusNote: expired
                  ? "Gemini CLI OAuth 令牌已过期，请重新登录"
                  : "已登录 Gemini CLI（暂无实时额度接口）",
                quotaCount: 0,
              },
            ],
            ttlMs: QUOTA_CACHE_MS,
          };
          break;
        }

        case "copilot": {
          let token: string | undefined;
          let fallbackAccount: string | undefined;

          const ghCandidates = await resolveQuotaCliCandidatesAsync("gh", epoch);
          if (epoch !== quotaCacheEpoch) return [];
          for (const ghBin of ghCandidates) {
            if (epoch !== quotaCacheEpoch || ac.signal.aborted) return [];
            try {
              const { stdout } = await execFileAsync(ghBin, ["auth", "token"], {
                timeout: QUOTA_CLI_TIMEOUT_MS,
                maxBuffer: QUOTA_CLI_MAX_BUFFER_BYTES,
                signal: ac.signal,
              });
              const parsedToken = nonEmptyString(stdout);
              if (parsedToken) {
                token = parsedToken;
                cacheWorkingQuotaCliBinary("gh", ghBin, epoch);
                break;
              }
            } catch {
              // `gh` installed but not authenticated; try next candidate or local Copilot token files.
            }
          }
          if (!token) {
            const local = detectCopilotLocalToken(home);
            token = local.token;
            fallbackAccount = local.account;
          }
          if (!token) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const copilotRes = await fetchCopilotQuotas({ token, signal: ac.signal });
          const account = copilotRes.account
            ? {
                ...copilotRes.account,
                ...(!copilotRes.account.account && fallbackAccount ? { account: fallbackAccount } : {}),
              }
            : undefined;
          result = {
            bars: copilotRes.bars,
            accounts: account ? [account] : [],
            ttlMs: QUOTA_CACHE_MS,
          };
          break;
        }

        case "kimi": {
          const auth = detectKimiCodeOAuth(home);
          if (!auth.isOAuth) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const kimiId = auth.account ? `kimi:${auth.account}` : "kimi:code";
          if (auth.expired && !auth.refreshToken) {
            result = {
              bars: [],
              accounts: [
                {
                  id: kimiId,
                  provider: "kimi",
                  source: "kimi",
                  ...(auth.account ? { account: auth.account } : {}),
                  ...(auth.plan ? { plan: auth.plan } : {}),
                  status: "expired",
                  statusNote: "Kimi Code 登录已过期，请重新登录",
                  quotaCount: 0,
                },
              ],
              ttlMs: QUOTA_CACHE_MS,
            };
            break;
          }
          if (!auth.accessToken) {
            result = {
              bars: [],
              accounts: [
                {
                  id: kimiId,
                  provider: "kimi",
                  source: "kimi",
                  ...(auth.account ? { account: auth.account } : {}),
                  ...(auth.plan ? { plan: auth.plan } : {}),
                  status: "no_quota_api",
                  statusNote: "已登录 Kimi Code（暂无可用访问令牌）",
                  quotaCount: 0,
                },
              ],
              ttlMs: QUOTA_CACHE_MS,
            };
            break;
          }
          const kimiRes = await fetchKimiCodeQuotas({
            accessToken: auth.accessToken,
            account: auth.account,
            plan: auth.plan,
            expiresAt: auth.expiresAt,
            hasRefreshToken: Boolean(auth.refreshToken),
            signal: ac.signal,
          });
          const fallbackAccount: HostSubscriptionAccount = {
            id: kimiId,
            provider: "kimi",
            source: "kimi",
            ...(auth.account ? { account: auth.account } : {}),
            ...(auth.plan ? { plan: auth.plan } : {}),
            status: "no_quota_api",
            statusNote: "已登录 Kimi Code（额度接口暂不可用）",
            quotaCount: 0,
          };
          result = {
            bars: kimiRes.bars,
            accounts: [kimiRes.account ?? fallbackAccount],
            ttlMs: QUOTA_CACHE_MS,
          };
          break;
        }

        case "minimax": {
          const detected = detectMiniMaxCodingPlanKey(home);
          if (!detected.apiKey) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const mmRes = await fetchMiniMaxCodingPlanQuotas({
            apiKey: detected.apiKey,
            signal: ac.signal,
          });
          result = {
            bars: mmRes.bars,
            accounts: mmRes.account ? [mmRes.account] : [],
            ttlMs: QUOTA_CACHE_MS,
          };
          break;
        }

        case "openrouter": {
          const oc = detectOpenCodeAuthKeys(home);
          if (!oc.openrouterKey) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const orRes = await fetchOpenRouterQuotas({
            apiKey: oc.openrouterKey,
            signal: ac.signal,
          });
          result = {
            bars: orRes.bars,
            accounts: orRes.account ? [orRes.account] : [],
            ttlMs: QUOTA_CACHE_MS,
          };
          break;
        }

        case "deepseek": {
          const oc = detectOpenCodeAuthKeys(home);
          if (!oc.deepseekKey) {
            result = { bars: [], accounts: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const dsRes = await fetchDeepSeekBalance({
            apiKey: oc.deepseekKey,
            signal: ac.signal,
          });
          result = {
            bars: dsRes.bars,
            accounts: dsRes.account ? [dsRes.account] : [],
            ttlMs: QUOTA_CACHE_MS,
          };
          break;
        }

        case "local_accounts": {
          const localAccounts = detectLocalSubscriptionAccounts(home);
          result = {
            bars: [],
            accounts: localAccounts,
            ttlMs: localAccounts.length > 0 ? QUOTA_CACHE_MS : QUOTA_UNCONFIGURED_TTL_MS,
          };
          break;
        }
      }

      if (current()) {
        setSourceQuotaCache(source, { ...result, at: Date.now() }, syncMeta);
      }
      return result.bars;
    } catch {
      const prev = sourceQuotaCache.get(source);
      const prevSuccessAt = prev?.at;
      const fallback = (prev?.bars ?? []).map((b) => ({
        ...b, stale: true,
        ...(b.lastSuccessAt !== undefined ? {} : prevSuccessAt ? { lastSuccessAt: prevSuccessAt } : {}),
      }));
      const fallbackAccounts = (prev?.accounts ?? []).map((a) => ({
        ...a, stale: true,
        ...(a.lastSuccessAt !== undefined ? {} : prevSuccessAt ? { lastSuccessAt: prevSuccessAt } : {}),
      }));
      if (current()) {
        setSourceQuotaCache(source, { at: Date.now(), ttlMs: QUOTA_CACHE_MS, bars: fallback, accounts: fallbackAccounts });
      }
      return fallback;
    } finally {
      if (sourceInFlight.get(source)?.controller === ac) sourceInFlight.delete(source);
    }
  })();

  sourceInFlight.set(source, { controller: ac, promise: job, startedAt: Date.now() });
  return job;
}

function shouldReuseCachedSourceOnForce(
  source: QuotaSourceId,
  now: number,
  bypassRateLimit = false,
  providerScoped = false,
): boolean {
  if (bypassRateLimit) return false;
  if (quotaCircuitBreaker.shouldSkipProbe(source, now, { forceRefresh: true, bypassRateLimit }).skip) return true;
  if (!providerScoped) return false;
  const cached = sourceQuotaCache.get(source);
  return Boolean(cached && now - cached.at < FORCE_REFRESH_COALESCE_MS);
}

function scheduleAllQuotaRefreshes(opts?: { codexSessionId?: string; forceRefresh?: boolean; bypassRateLimit?: boolean }): void {
  const now = Date.now();
  const force = opts?.forceRefresh === true;
  for (const source of ALL_QUOTA_SOURCES) {
    if (sourceInFlight.has(source)) continue;
    if (force) {
      if (shouldReuseCachedSourceOnForce(source, now, opts?.bypassRateLimit, false)) continue;
    } else {
      const cached = sourceQuotaCache.get(source);
      if (cached && now - cached.at < cached.ttlMs) continue;
    }
    void startSourceRefresh(source, opts);
  }
}

function getCachedMergedQuotas(harness?: string, model?: string): AgentQuotaBar[] {
  const stamp = `${usageQuotaRevision}:${computeHostQuotasSnapshot().updatedAt}:${sourceQuotaCache.size}`;
  return quotaProjectionMemo.getOrCompute(stamp, harness, model, () => {
    const timed: TimedQuotaBar[] = [];
    for (const source of ALL_QUOTA_SOURCES) {
      const entry = sourceQuotaCache.get(source);
      if (!entry || entry.bars.length === 0) continue;
      for (const bar of entry.bars) timed.push({ bar, at: entry.at });
    }
    if (timed.length === 0) return [];
    const deduped = deduplicateTimedQuotaBars(timed);
    return (harness || model ? prioritizeQuotasForAgent(deduped, harness, model) : deduped).slice(0, MAX_QUOTA_BARS);
  });
}

/**
 * Reconciles `omp` `google-ai-ultra` / `google-antigravity` `no_quota_api` entries against live
 * primary Google/Antigravity quota bars collected on the same host (e.g. from `agy usage --json`),
 * preventing active Google AI Ultra subscriptions from being misclassified as lacking live quota.
 */
export function reconcileQuotaAccountsWithLiveBars(
  accounts: readonly HostSubscriptionAccount[],
  bars: readonly AgentQuotaBar[],
): HostSubscriptionAccount[] {
  if (accounts.length === 0 || bars.length === 0) return accounts.slice();
  const liveGooglePrimaryBars = bars.filter(
    (b) => canonicalQuotaProvider(b.provider) === "google" && b.focusTier !== "secondary",
  );
  if (liveGooglePrimaryBars.length === 0) return accounts.slice();

  const hasUltraAccount = accounts.some(
    (a) =>
      canonicalQuotaProvider(a.provider) === "google" &&
      (a.id.toLowerCase().includes("google-ai-ultra") || (a.plan ?? "").toLowerCase().includes("google ai ultra")),
  );

  return accounts.map((acc) => {
    const accProv = canonicalQuotaProvider(acc.provider);
    if (accProv !== "google") return acc;

    if (
      acc.source === "omp" &&
      acc.status === "no_quota_api" &&
      (acc.id.toLowerCase().includes("google-ai-ultra") ||
        acc.id.toLowerCase().includes("google-antigravity") ||
        (acc.plan ?? "").toLowerCase().includes("google ai ultra"))
    ) {
      const accLabel = (acc.account ?? "").trim().toLowerCase();
      const matchingBars = liveGooglePrimaryBars.filter((b) => {
        const bAcc = (b.account ?? "").trim().toLowerCase();
        return !accLabel || !bAcc || bAcc === accLabel;
      });
      if (matchingBars.length > 0) {
        const next: HostSubscriptionAccount = {
          ...acc,
          status: "ok",
          quotaCount: matchingBars.length,
          statusNote: "已关联 Antigravity 实时额度",
        };
        return next;
      }
    }

    if (
      acc.source === "agy" &&
      acc.status === "ok" &&
      hasUltraAccount &&
      (!acc.plan || acc.plan === "Antigravity")
    ) {
      return { ...acc, plan: "Google AI Ultra" };
    }

    return acc;
  });
}

function computeHostQuotasSnapshot(): HostQuotasResult {
  if (hostQuotasSnapshot !== null) return hostQuotasSnapshot;
  const timed: TimedQuotaBar[] = [];
  const rawAccounts: HostSubscriptionAccount[] = [];
  const activeSources = new Set<string>();
  let latestAt = 0;

  for (const source of ALL_QUOTA_SOURCES) {
    const entry = sourceQuotaCache.get(source);
    if (!entry) continue;
    const hasPayload = entry.bars.length > 0 || entry.accounts.length > 0;
    if (hasPayload && entry.at > latestAt) latestAt = entry.at;
    if (entry.bars.length > 0) {
      activeSources.add(source);
      for (const rawBar of entry.bars) {
        const sampledAt = rawBar.sampledAt ?? entry.at;
        const lastSuccessAt = rawBar.stale ? rawBar.lastSuccessAt : (rawBar.lastSuccessAt ?? sampledAt);
        const bar: AgentQuotaBar = {
          ...rawBar,
          ...(sampledAt > 0 ? { sampledAt } : {}),
          ...(lastSuccessAt !== undefined && lastSuccessAt > 0 ? { lastSuccessAt } : {}),
        };
        timed.push({ bar, at: lastSuccessAt ?? sampledAt });
      }
    }
    if (entry.accounts.length > 0) {
      for (const rawAcc of entry.accounts) {
        const sampledAt = rawAcc.sampledAt ?? entry.at;
        const lastSuccessAt = rawAcc.stale ? rawAcc.lastSuccessAt : (rawAcc.lastSuccessAt ?? sampledAt);
        rawAccounts.push({
          ...rawAcc,
          ...(sampledAt > 0 ? { sampledAt } : {}),
          ...(lastSuccessAt !== undefined && lastSuccessAt > 0 ? { lastSuccessAt } : {}),
        });
        activeSources.add(source === "local_accounts" ? rawAcc.source : source);
      }
    }
  }

  const quotas = timed.length > 0 ? deduplicateTimedQuotaBars(timed).slice(0, MAX_HOST_QUOTA_BARS) : [];
  const reconciledAccounts = rawAccounts.length > 0 ? reconcileQuotaAccountsWithLiveBars(rawAccounts, quotas) : [];
  const accounts = reconciledAccounts.length > 0 ? deduplicateSubscriptionAccounts(reconciledAccounts) : [];
  hostQuotasSnapshot = { quotas, updatedAt: latestAt, sources: [...activeSources].sort(), accounts };
  return hostQuotasSnapshot;
}

function hasHostStaleSource(now: number): boolean {
  for (const source of ALL_QUOTA_SOURCES) {
    const cached = sourceQuotaCache.get(source);
    if (!cached) return true;
    const hostGateMs = Math.max(cached.ttlMs, HOST_QUOTAS_CACHE_MS);
    if (now - cached.at >= hostGateMs) return true;
  }
  return false;
}

/**
 * Host-wide non-blocking O(1) OAuth & subscription quota reader across all configured host sources
 * (`agy`, `codex`, `claude`, `omp`, `pi`, `gemini`, `copilot`, `kimi`, `minimax`, `openrouter`,
 * `deepseek`, `local_accounts`). Returns cached deduplicated bars, subscription accounts ledger,
 * latest refresh timestamp, and sorted active source ids immediately (<5ms) while scheduling
 * single-flight background SWR refreshes when empty, stale (`>= HOST_QUOTAS_CACHE_MS`), or forced.
 */
export function getHostOAuthQuotas(opts?: { forceRefresh?: boolean }): HostQuotasResult {
  const forceRefresh = opts?.forceRefresh === true;
  getUsageQuotaRevision(forceRefresh);
  const snapshot = computeHostQuotasSnapshot();
  const now = Date.now();
  const isStale = snapshot.updatedAt === 0 || now - snapshot.updatedAt >= HOST_QUOTAS_CACHE_MS || hasHostStaleSource(now);

  if (forceRefresh || isStale) {
    scheduleAllQuotaRefreshes(forceRefresh ? { forceRefresh: true } : undefined);
  }

  return {
    quotas: snapshot.quotas.slice(),
    updatedAt: snapshot.updatedAt,
    sources: snapshot.sources.slice(),
    accounts: (snapshot.accounts ?? []).slice(),
  };
}

function buildHostQuotasSnapshotResult(): HostQuotasResult {
  const snapshot = computeHostQuotasSnapshot();
  return {
    quotas: snapshot.quotas.slice(),
    updatedAt: snapshot.updatedAt,
    sources: snapshot.sources.slice(),
    accounts: (snapshot.accounts ?? []).slice(),
  };
}

/** An explicit refresh waits boundedly for primary OAuth probes (or a single managed provider) in one RPC. */
export async function refreshHostOAuthQuotas(opts?: { provider?: ManagedAccountProvider; timeoutMs?: number; bypassRateLimit?: boolean }): Promise<HostQuotasResult> {
  const timeoutMs = opts?.timeoutMs ?? EXPLICIT_QUOTA_REFRESH_WAIT_MS;
  if (opts?.provider) {
    return refreshProviderQuotaNow(opts.provider, timeoutMs, { bypassRateLimit: opts.bypassRateLimit });
  }
  getUsageQuotaRevision(true);
  scheduleAllQuotaRefreshes({ forceRefresh: true, bypassRateLimit: opts?.bypassRateLimit });
  const now = Date.now();
  const entries = (["codex", "claude", "agy"] as const)
    .map((s) => sourceInFlight.get(s))
    .filter((e): e is { controller: AbortController; promise: Promise<AgentQuotaBar[]>; startedAt: number } => Boolean(e));
  if (entries.length > 0) {
    const oldestStart = Math.min(...entries.map((e) => e.startedAt));
    const remainingMs = Math.max(0, timeoutMs - Math.max(0, now - oldestStart));
    if (remainingMs > 0) await awaitBoundedQuotaProbes(entries.map((e) => e.promise), remainingMs);
  }
  return buildHostQuotasSnapshotResult();
}

/** Triggers and boundedly awaits a single-source live quota probe for one managed provider without waking unrelated sources. */
export async function refreshProviderQuotaNow(
  provider: ManagedAccountProvider,
  timeoutMs: number = EXPLICIT_QUOTA_REFRESH_WAIT_MS,
  opts?: { bypassRateLimit?: boolean },
): Promise<HostQuotasResult> {
  const src = primaryQuotaSourceForProvider(provider);
  validateUsageIdentity(false);
  const now = Date.now();
  if (opts?.bypassRateLimit) quotaCircuitBreaker.reset(src);
  let entry = sourceInFlight.get(src);
  if (!entry && !shouldReuseCachedSourceOnForce(src, now, opts?.bypassRateLimit, true)) {
    void startSourceRefresh(src, { forceRefresh: true, bypassRateLimit: opts?.bypassRateLimit });
    entry = sourceInFlight.get(src);
  }
  if (entry) {
    const remainingMs = Math.max(0, timeoutMs - Math.max(0, Date.now() - entry.startedAt));
    if (remainingMs > 0) await awaitBoundedQuotaProbes([entry.promise], remainingMs);
  }
  return buildHostQuotasSnapshotResult();
}

/**
 * Non-blocking stale-while-revalidate reader across all configured OAuth quota sources
 * (`agy`, `codex`, `claude`, `omp`, `pi`, `gemini`): returns cached quota bars immediately in O(1) (~0ms)
 * and refreshes missing or expired sources asynchronously in the background.
 */
export async function getDefaultOmpQuotas(opts?: {
  harness?: string;
  model?: string;
  sessionKey?: string;
}): Promise<AgentQuotaBar[]> {
  getUsageQuotaRevision();
  const isCodex = opts?.harness ? (harnessId(opts.harness) ?? opts.harness).toLowerCase() === "codex" : false;
  scheduleAllQuotaRefreshes(isCodex && opts?.sessionKey ? { codexSessionId: opts.sessionKey } : undefined);
  return getCachedMergedQuotas(opts?.harness, opts?.model);
}

/** Seeds all configured OAuth quota caches asynchronously in the background without blocking startup or RPCs. */
export function warmOmpQuotasInBackground(): void {
  getUsageQuotaRevision();
  scheduleAllQuotaRefreshes();
}

export interface CachedSessionUsageSummary {
  steps: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  costUsd: number;
  unpricedSteps: number;
  contextTokens?: number;
  contextLimit?: number;
  model?: string;
}

export interface UsageLike {
  sessionUsage: import("./uniflo.ts").UnifloAdapter["sessionUsage"];
  cachedSessionSummary?(sessionKey: string): CachedSessionUsageSummary | null;
  usage(since: string | undefined, groupBy: string): Promise<{ since?: number; rows: UsageRow[]; total: UsageRow }>;
}

/** Returns a monotonic cache-timestamp stamp for cached 24h/7d usage windows so callers invalidate on refresh. */
export function getUsageWindowCacheStamp(): string {
  return `${windowCache.get("24h")?.at ?? 0}:${windowCache.get("7d")?.at ?? 0}`;
}

function getWarmWindowUsage(since: "24h" | "7d"): { rows: UsageRow[]; total: UsageRow } | null {
  const hit = windowCache.get(since);
  if (hit && Date.now() - hit.at < WINDOW_CACHE_MS) return hit.data;
  return hit?.data ?? null;
}

async function cachedWindowUsage(
  uniflo: UsageLike,
  since: "24h" | "7d",
): Promise<{ rows: UsageRow[]; total: UsageRow } | null> {
  const hit = windowCache.get(since);
  if (hit && Date.now() - hit.at < WINDOW_CACHE_MS) return hit.data;
  const runRefresh = () => {
    const existing = windowInFlight.get(since);
    if (existing) return existing;
    let p: Promise<{ rows: UsageRow[]; total: UsageRow } | null> | null = null;
    p = (async () => {
      try {
        const res = await uniflo.usage(since, "harness");
        const data = { rows: res.rows, total: res.total };
        windowCache.set(since, { at: Date.now(), data });
        return data;
      } catch {
        return windowCache.get(since)?.data ?? null;
      } finally {
        if (windowInFlight.get(since) === p) windowInFlight.delete(since);
      }
    })();
    windowInFlight.set(since, p);
    return p;
  };
  if (hit) {
    // Serve warm stale window immediately and revalidate asynchronously.
    void runRefresh();
    return hit.data;
  }
  return runRefresh();
}

function pickHarnessWindow(
  win: { rows: UsageRow[]; total: UsageRow } | null,
  harness: string,
): { harness?: UsageRow; total: UsageRow } | null {
  if (!win) return null;
  const norm = (harnessId(harness) ?? harness).toLowerCase();
  const matched = win.rows.find((r) => r.key.toLowerCase() === norm || r.label.toLowerCase() === harness.toLowerCase());
  return { ...(matched ? { harness: matched } : {}), total: win.total };
}

/**
 * Invalidates cached quota entries for a managed provider after an atomic account switch,
 * bumps `usageQuotaRevision`, aborts stale in-flight requests, and triggers a non-blocking refresh.
 */
export function invalidateQuotaSourceCache(
  provider: ManagedAccountProvider | QuotaSourceId | "all" = "all",
  opts?: { scheduleRefresh?: boolean },
): void {
  const targetSources: QuotaSourceId[] = (() => {
    if (provider === "all") return [...ALL_QUOTA_SOURCES];
    if (provider === "claude") return ["claude", "pi", "local_accounts"];
    if (provider === "codex") return ["codex", "pi", "local_accounts"];
    if (provider === "google") return ["agy", "gemini", "pi", "local_accounts"];
    return [provider, "local_accounts"];
  })();

  for (const src of targetSources) {
    const inFlight = sourceInFlight.get(src);
    sourceInFlight.delete(src);
    sourceQuotaCache.delete(src);
    quotaCircuitBreaker.reset(src);
    inFlight?.controller.abort();
  }

  if (provider === "codex" || provider === "all") {
    codexAuth = codexAuth ? { ...codexAuth, stamp: "", requireAccountId: true } : undefined;
    validateUsageIdentity(true);
  }
  if (provider === "claude" || provider === "google") {
    piAuthStamp = undefined;
  }
  hostQuotasSnapshot = null; quotaProjectionMemo.clear();
  usageQuotaRevision += 1;

  if (opts?.scheduleRefresh !== false) {
    const primarySource: QuotaSourceId | null =
      provider === "claude"
        ? "claude"
        : provider === "codex"
          ? "codex"
          : provider === "google"
            ? "agy"
            : null;
    if (primarySource) {
      void startSourceRefresh(primarySource);
    } else if (provider === "all") {
      scheduleAllQuotaRefreshes({ forceRefresh: true });
    }
  }
}

export function clearUsageCachesForTest(): void {
  windowCache.clear();
  windowInFlight.clear();
  quotaCacheEpoch += 1;
  for (const { controller } of sourceInFlight.values()) controller.abort();
  codexAuth = undefined;
  piAuthStamp = undefined;
  usageQuotaRevision++;
  sourceQuotaCache.clear();
  sourceInFlight.clear();
  quotaCircuitBreaker.reset();
  binPathCache.clear();
  hostQuotasSnapshot = null; quotaProjectionMemo.clear();
}

export async function getAgentUsageReport(
  agent: Agent,
  opts: {
    uniflo?: UsageLike;
    unifloReady?: boolean;
    sessionKey?: string;
    lite?: boolean;
    quotaRevision?: number;
    readOmpQuotas?: () => Promise<AgentQuotaBar[]>;
  } = {},
): Promise<AgentUsageReport> {
  const effectiveKey = opts.sessionKey ?? agent.sessionKey;
  const uniflo = opts.unifloReady === false ? undefined : opts.uniflo;
  const isLite = opts.lite === true;
  const isCodex = (harnessId(agent.harness) ?? agent.harness).toLowerCase() === "codex";

  const sessionPromise =
    uniflo && effectiveKey
      ? uniflo
          .sessionUsage(effectiveKey, isLite ? { skipModels: true, includeSubagents: false } : { includeSubagents: true })
          .catch(() => null)
      : Promise.resolve(null);
  const w24Promise = uniflo
    ? isLite
      ? Promise.resolve(getWarmWindowUsage("24h"))
      : cachedWindowUsage(uniflo, "24h")
    : Promise.resolve(null);
  const w7Promise = uniflo
    ? isLite
      ? Promise.resolve(getWarmWindowUsage("7d"))
      : cachedWindowUsage(uniflo, "7d")
    : Promise.resolve(null);

  const hasCustomQuotaReader = typeof opts.readOmpQuotas === "function";
  const revision = opts.quotaRevision ?? getUsageQuotaRevision();
  let quotaPromise: Promise<AgentQuotaBar[]>;
  if (isLite) {
    // Lite mode NEVER invokes opts.readOmpQuotas; when using default SWR collector, schedule non-blocking
    // background refresh and immediately serve warm cached quotas in O(1).
    if (!hasCustomQuotaReader) {
      scheduleAllQuotaRefreshes(isCodex && effectiveKey ? { codexSessionId: effectiveKey } : undefined);
    }
    quotaPromise = Promise.resolve(getCachedMergedQuotas(agent.harness, agent.model));
  } else if (hasCustomQuotaReader) {
    quotaPromise = opts.readOmpQuotas!().catch(() => []);
  } else {
    quotaPromise = getDefaultOmpQuotas({
      harness: agent.harness,
      model: agent.model,
      sessionKey: effectiveKey,
    }).catch(() => []);
  }

  const [detail, w24, w7, rawQuotas] = await Promise.all([sessionPromise, w24Promise, w7Promise, quotaPromise]);
  const cachedSummary = !detail && uniflo && effectiveKey ? (uniflo.cachedSessionSummary?.(effectiveKey) ?? null) : null;

  let session: AgentUsageReport["session"] = null;
  if (detail) {
    session = {
      turns: detail.turns,
      ...(detail.turnOutputRate ? { turnOutputRate: detail.turnOutputRate } : {}),
      steps: detail.steps,
      prompts: detail.prompts,
      input: detail.input,
      output: detail.output,
      cacheRead: detail.cacheRead,
      cacheWrite: detail.cacheWrite,
      reasoning: detail.reasoning,
      costUsd: detail.costUsd,
      unpricedSteps: detail.unpricedSteps,
      ...(detail.contextTokens !== undefined
        ? { contextTokens: detail.contextTokens }
        : agent.contextTokens !== undefined
          ? { contextTokens: agent.contextTokens }
          : {}),
      ...(detail.contextLimit !== undefined
        ? { contextLimit: detail.contextLimit }
        : agent.contextLimit !== undefined
          ? { contextLimit: agent.contextLimit }
          : {}),
      ...(detail.contextPct !== undefined
        ? { contextPct: detail.contextPct }
        : agent.contextTokens !== undefined && agent.contextLimit
          ? { contextPct: (agent.contextTokens / agent.contextLimit) * 100 }
          : {}),
      ...(detail.todayCostUsd !== undefined ? { todayCostUsd: detail.todayCostUsd } : {}),
      ...(detail.todayUnpricedSteps !== undefined ? { todayUnpricedSteps: detail.todayUnpricedSteps } : {}),
      ...(detail.todaySteps !== undefined ? { todaySteps: detail.todaySteps } : {}),
      ...(detail.todayTokens !== undefined ? { todayTokens: detail.todayTokens } : {}),
      ...(detail.subagentCount !== undefined ? { subagentCount: detail.subagentCount } : {}),
      ...(detail.subagentSteps !== undefined ? { subagentSteps: detail.subagentSteps } : {}),
      ...(detail.subagentCostUsd !== undefined ? { subagentCostUsd: detail.subagentCostUsd } : {}),
      ...(detail.subagentUnpricedSteps !== undefined ? { subagentUnpricedSteps: detail.subagentUnpricedSteps } : {}),
      ...(detail.subagentTokens !== undefined ? { subagentTokens: detail.subagentTokens } : {}),
      ...(detail.todaySubagentCostUsd !== undefined ? { todaySubagentCostUsd: detail.todaySubagentCostUsd } : {}),
      ...(detail.todaySubagentSteps !== undefined ? { todaySubagentSteps: detail.todaySubagentSteps } : {}),
      ...(detail.todaySubagentTokens !== undefined ? { todaySubagentTokens: detail.todaySubagentTokens } : {}),
    };
  } else if (cachedSummary) {
    const contextTokens = cachedSummary.contextTokens ?? agent.contextTokens;
    const contextLimit = cachedSummary.contextLimit ?? agent.contextLimit;
    session = {
      turns: agent.turn ?? 0,
      steps: cachedSummary.steps,
      prompts: agent.turn ?? 0,
      input: cachedSummary.input,
      output: cachedSummary.output,
      cacheRead: cachedSummary.cacheRead,
      cacheWrite: cachedSummary.cacheWrite,
      reasoning: cachedSummary.reasoning,
      costUsd: cachedSummary.costUsd,
      unpricedSteps: cachedSummary.unpricedSteps,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(contextLimit !== undefined ? { contextLimit } : {}),
      ...(contextTokens !== undefined && contextLimit ? { contextPct: (contextTokens / contextLimit) * 100 } : {}),
    };
  } else if (agent.costUsd !== undefined || agent.contextTokens !== undefined || agent.contextLimit !== undefined) {
    session = {
      turns: agent.turn ?? 0,
      steps: 0,
      prompts: agent.turn ?? 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      costUsd: agent.costUsd ?? 0,
      unpricedSteps: 0,
      ...(agent.contextTokens !== undefined ? { contextTokens: agent.contextTokens } : {}),
      ...(agent.contextLimit !== undefined ? { contextLimit: agent.contextLimit } : {}),
      ...(agent.contextTokens !== undefined && agent.contextLimit
        ? { contextPct: (agent.contextTokens / agent.contextLimit) * 100 }
        : {}),
    };
  }

  const resolvedModel = detail?.model ?? cachedSummary?.model ?? agent.model;
  if (opts.quotaRevision === undefined) validateUsageIdentity(false);
  const hostSnapshot = computeHostQuotasSnapshot();
  // Re-prioritize using resolvedModel when using the default SWR cache (keep custom non-lite readOmpQuotas exact).
  const quotas =
    (isLite || !hasCustomQuotaReader) && (resolvedModel !== agent.model || revision !== usageQuotaRevision)
      ? getCachedMergedQuotas(agent.harness, resolvedModel)
      : rawQuotas;

  // Determine per-harness authMode ("oauth" vs "api_key") so non-OAuth API-mode sessions
  // (e.g. OMP/DSH running on API keys) show consumption instead of hijacking unrelated CLI OAuth bars (Issue #47).
  const normHarness = (harnessId(agent.harness) ?? agent.harness ?? "").trim().toLowerCase();
  const matchesOwnHarness = (src?: string): boolean => {
    const s = (src ?? "").trim().toLowerCase();
    if (!s || !normHarness) return false;
    if (s === normHarness) return true;
    if ((normHarness === "claude-code" || normHarness === "claude") && s === "claude") return true;
    if ((normHarness === "antigravity" || normHarness === "agy") && (s === "agy" || s === "antigravity")) return true;
    if ((normHarness === "omp" || normHarness === "pi") && (s === "omp" || s === "pi")) return true;
    return false;
  };
  const hasOwnOAuth =
    (isCodex && codexAuth?.isOAuth) ||
    quotas.some((b) => matchesOwnHarness(b.source)) ||
    (hostSnapshot.accounts ?? []).some((a) => matchesOwnHarness(a.source));
  const authMode: "oauth" | "api_key" = hasOwnOAuth ? "oauth" : "api_key";

  return {
    harness: agent.harness,
    ...(effectiveKey ? { sessionKey: effectiveKey } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    authMode,
    session,
    models: detail?.models ?? [],
    day24h: pickHarnessWindow(w24, agent.harness),
    day7d: pickHarnessWindow(w7, agent.harness),
    quotas,
  };
}
