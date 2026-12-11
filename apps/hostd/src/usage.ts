import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  inferQuotaWindowMinutes,
  type Agent,
  type AgentQuotaBar,
  type AgentUsageModelRow,
  type AgentUsageReport,
  type HostQuotasResult,
  type UsageRow,
} from "@herdr-pocket/protocol";
import { commonBins, findPrograms } from "./create.ts";
import { harnessId } from "./uniflo.ts";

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
/** Cache TTL for resolved CLI binary paths (`omp`, `agy`). */
const BIN_PATH_CACHE_MS = 5 * 60_000;
/** Timeout for CLI quota subprocess probes (`omp usage`, `agy usage`). */
const QUOTA_CLI_TIMEOUT_MS = 3_500;
/** Max stdout buffer for CLI quota subprocesses (512 KiB). */
const QUOTA_CLI_MAX_BUFFER_BYTES = 512 * 1024;
/** macOS Keychain service name where Claude Code stores OAuth credentials. */
export const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
/** Hard timeout for macOS Keychain lookup (`/usr/bin/security`) so background SWR never stalls. */
export const CLAUDE_KEYCHAIN_TIMEOUT_MS = 1_500;
/** Max stdout buffer for macOS Keychain lookup (64 KiB). */
const CLAUDE_KEYCHAIN_MAX_BUFFER_BYTES = 64 * 1024;
/** macOS system binary for non-interactive Keychain generic password reads. */
const MACOS_SECURITY_BIN = "/usr/bin/security";
/** Timeout for optional OAuth usage HTTPS probes (`wham/usage`, `api/oauth/usage`). */
export const QUOTA_HTTP_TIMEOUT_MS = 3_000;
/** Max quota bars returned per agent report/parser to keep payloads bounded. */
const MAX_QUOTA_BARS = 12;
/** Max deduplicated quota bars returned in host-wide `host.quotas` overview. */
const MAX_HOST_QUOTA_BARS = 24;
/** Max characters retained for sanitized account label. */
const MAX_ACCOUNT_LABEL_LEN = 32;
/** Max characters retained for quota bar label. */
const MAX_QUOTA_LABEL_LEN = 40;
/** Max characters retained for quota bar note. */
const MAX_QUOTA_NOTE_LEN = 80;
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
/** Minutes per week (7d). */
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
/** Percentage scaling/rounding constants. */
const PCT_MIN = 0;
const PCT_MAX = 100;
const PCT_ROUND_SCALE = 10;
/** Default max Codex rollout files scanned for recent `rate_limits`. */
const DEFAULT_CODEX_ROLLOUT_MAX_FILES = 5;
/** Hard upper bound on Codex rollout files scanned per call. */
const MAX_CODEX_ROLLOUT_FILES_LIMIT = 20;
/** Default tail bytes read per Codex rollout `.jsonl` file (128 KiB). */
const DEFAULT_CODEX_ROLLOUT_TAIL_BYTES = 128 * 1024;
/** Min/max bounds on rollout tail read size. */
const MIN_CODEX_ROLLOUT_TAIL_BYTES = 1024;
const MAX_CODEX_ROLLOUT_TAIL_BYTES = 1024 * 1024;
/** Max directory recursion depth under `<codexHome>/sessions/` (`YYYY/MM/DD/rollout-*.jsonl`). */
const MAX_CODEX_SESSIONS_SCAN_DEPTH = 4;
/** Max filesystem entries walked when discovering recent Codex rollout files. */
const MAX_CODEX_SESSIONS_SCAN_ENTRIES = 2_048;
/** Max discovered rollout candidates stat'd for exact mtime ordering. */
const MAX_CODEX_STAT_CANDIDATES = 40;
/** Max byte size accepted when reading small local OAuth metadata JSON files (256 KiB). */
const MAX_AUTH_FILE_BYTES = 256 * 1024;
/** Max HTTP response body bytes accepted from OAuth usage endpoints (128 KiB). */
const MAX_QUOTA_HTTP_BYTES = 128 * 1024;
/** Official Anthropic API hostname; any other `ANTHROPIC_BASE_URL` implies a third-party gateway. */
const ANTHROPIC_OFFICIAL_HOST = "api.anthropic.com";
/** Official Anthropic OAuth usage endpoint. */
const ANTHROPIC_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** Required Anthropic beta header for OAuth usage queries. */
const ANTHROPIC_OAUTH_BETA_HEADER = "oauth-2025-04-20";
/** Official ChatGPT/Codex OAuth usage endpoint (fallback when local rollout has no rate_limits). */
const CODEX_WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

const AGY_UNSUPPORTED_USAGE_RE =
  /(?:unexpected\s+argument|unrecognized\s+(?:sub)?command|unknown\s+(?:sub)?command)\s*:?\s*['"`]?usage['"`]?/i;
const SECRET_LIKE_ACCOUNT_RE =
  /^(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|Bearer\s+|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_-]+)/i;

type QuotaSourceId = "agy" | "codex" | "claude" | "omp" | "pi" | "gemini";

const ALL_QUOTA_SOURCES: readonly QuotaSourceId[] = ["agy", "codex", "claude", "omp", "pi", "gemini"];

const AGGREGATOR_QUOTA_SOURCES = new Set<string>(["omp", "pi"]);

const EVEN_HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;

interface CachedWindow {
  at: number;
  data: { rows: UsageRow[]; total: UsageRow };
}

interface SourceQuotaCacheEntry {
  at: number;
  ttlMs: number;
  bars: AgentQuotaBar[];
}

export interface CodexOAuthDetection {
  isOAuth: boolean;
  accountLabel?: string;
  accessToken?: string;
  accountId?: string;
}

export interface PiOAuthProvider {
  provider: string;
  account?: string;
  accessToken?: string;
  accountId?: string;
}

export interface ClaudeOAuthDetection {
  isOAuth: boolean;
  accessToken?: string;
  account?: string;
}

export interface GeminiOAuthDetection {
  isOAuth: boolean;
  account?: string;
}

export type ClaudeKeychainExec = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; signal?: AbortSignal },
) => Promise<{ stdout: string } | string>;

const windowCache = new Map<string, CachedWindow>();
const windowInFlight = new Map<string, Promise<{ rows: UsageRow[]; total: UsageRow } | null>>();
const sourceQuotaCache = new Map<QuotaSourceId, SourceQuotaCacheEntry>();
const sourceInFlight = new Map<QuotaSourceId, Promise<AgentQuotaBar[]>>();
const binPathCache = new Map<string, { at: number; bin: string | null }>();
const activeRefreshControllers = new Set<AbortController>();
let hostQuotasSnapshot: HostQuotasResult | null = null;
let quotaCacheEpoch = 0;

function setSourceQuotaCache(source: QuotaSourceId, entry: SourceQuotaCacheEntry): void {
  sourceQuotaCache.set(source, entry);
  hostQuotasSnapshot = null;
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

function readSmallJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_AUTH_FILE_BYTES) return null;
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasNonEmptyFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_AUTH_FILE_BYTES) return false;
    return readFileSync(filePath, "utf8").trim().length > 0;
  } catch {
    return false;
  }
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

/**
 * Redacts email addresses (`us***@example.com`) and rejects secret/token-shaped strings so
 * OAuth credentials and raw emails never leave `hostd`.
 */
export function sanitizeAccountLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (SECRET_LIKE_ACCOUNT_RE.test(trimmed)) return undefined;
  if (trimmed.includes("@")) {
    const [local, domain] = trimmed.split("@");
    const masked = local && local.length > 2 ? `${local.slice(0, 2)}***` : "***";
    return domain ? `${masked}@${domain}` : masked;
  }
  return trimmed.slice(0, MAX_ACCOUNT_LABEL_LEN);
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

function extractJwtClaims(token: unknown): { accountLabel?: string; accountId?: string; planType?: string } {
  const payload = decodeJwtPayload(token);
  if (!payload) return {};
  const authClaim = isRecord(payload["https://api.openai.com/auth"])
    ? (payload["https://api.openai.com/auth"] as Record<string, unknown>)
    : undefined;
  const profileClaim = isRecord(payload["https://api.openai.com/profile"])
    ? (payload["https://api.openai.com/profile"] as Record<string, unknown>)
    : undefined;
  const emailCandidate =
    payload.email ??
    profileClaim?.email ??
    authClaim?.email ??
    payload.preferred_username ??
    payload.upn;
  const accountLabel = sanitizeAccountLabel(emailCandidate);
  const accountId = nonEmptyString(authClaim?.chatgpt_account_id ?? payload.account_id);
  const planType = nonEmptyString(authClaim?.chatgpt_plan_type ?? payload.plan_type);
  return {
    ...(accountLabel ? { accountLabel } : {}),
    ...(accountId ? { accountId } : {}),
    ...(planType ? { planType } : {}),
  };
}

function findOptionalSanitizedAccount(obj: Record<string, unknown>): string | undefined {
  const direct = sanitizeAccountLabel(
    obj.account ??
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
      nested.email ?? nested.account ?? nested.userEmail ?? nested.user_email ?? nested.label ?? nested.name,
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

/** Parses `omp usage --json --redact` output defensively without forwarding secrets or emails. */
export function parseOmpUsageJson(raw: string): AgentQuotaBar[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const reports = (parsed as { reports?: unknown }).reports;
  if (!Array.isArray(reports)) return [];

  const bars: AgentQuotaBar[] = [];
  for (const r of reports) {
    if (!r || typeof r !== "object") continue;
    const rec = r as Record<string, unknown>;
    const provider = String(rec.provider ?? rec.providerId ?? rec.id ?? "").trim();
    if (!provider) continue;
    const account = sanitizeAccountLabel(rec.account ?? rec.label ?? rec.credentialId ?? rec.redactedAccount);

    const bucketList = Array.isArray(rec.windows)
      ? rec.windows
      : Array.isArray(rec.buckets)
        ? rec.buckets
        : Array.isArray(rec.limits)
          ? rec.limits
          : [rec];

    for (const b of bucketList) {
      if (!b || typeof b !== "object") continue;
      const item = b as Record<string, unknown>;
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
                  : undefined;
      if (rawPct === undefined || !Number.isFinite(rawPct)) continue;
      const clamped = clampUsedPct(rawPct);
      const label =
        String(item.label ?? item.window ?? item.name ?? "额度占用")
          .trim()
          .slice(0, MAX_QUOTA_LABEL_LEN) || "额度占用";
      const resetAt = parseTimestampMs(item.resetAt ?? item.reset_at ?? item.resetsAt ?? item.resets_at);
      const note =
        typeof item.note === "string" && item.note.trim()
          ? item.note.trim().slice(0, MAX_QUOTA_NOTE_LEN)
          : undefined;
      const windowMinutes =
        extractExplicitWindowMinutes(item) ??
        inferQuotaWindowMinutes({ label }) ??
        (typeof item.window === "string" ? inferQuotaWindowMinutes({ label: item.window }) : undefined);
      bars.push({
        provider,
        ...(account ? { account } : {}),
        label,
        usedPct: clamped,
        ...(resetAt ? { resetAt } : {}),
        ...(note ? { note } : {}),
        ...(windowMinutes !== undefined ? { windowMinutes } : {}),
        source: "omp",
      });
      if (bars.length >= MAX_QUOTA_BARS) return bars;
    }
  }
  return bars;
}

/** Detects older `agy` CLI (<1.5.22) errors where the `usage` subcommand does not exist. */
export function isAgyUsageUnsupportedError(stderrOrMsg: string): boolean {
  if (typeof stderrOrMsg !== "string" || !stderrOrMsg.trim()) return false;
  return AGY_UNSUPPORTED_USAGE_RE.test(stderrOrMsg);
}

/** Parses `agy usage --json` TSV-in-JSON output into normalized `AgentQuotaBar[]`. */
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
  const responseText = typeof parsed.response === "string" ? parsed.response : "";
  if (!responseText.trim()) return [];
  const account = findOptionalSanitizedAccount(parsed);

  const bars: AgentQuotaBar[] = [];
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

    let provider: string;
    let groupTag: string;
    if (/gemini/i.test(groupRaw)) {
      provider = "google";
      groupTag = "Gemini";
    } else if (/claude|gpt/i.test(groupRaw)) {
      provider = "claude";
      groupTag = "Claude/GPT";
    } else {
      provider =
        groupRaw
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || "antigravity";
      groupTag = groupRaw.slice(0, 20);
    }

    let windowTag: string;
    let windowMinutes: number | undefined;
    if (/five\s*hour|5\s*h(?:our)?/i.test(metricRaw)) {
      windowTag = "5h";
      windowMinutes = FIVE_HOUR_WINDOW_MINUTES;
    } else if (/week(?:ly)?|7\s*d(?:ay)?/i.test(metricRaw)) {
      windowTag = "7d";
      windowMinutes = MINUTES_PER_WEEK;
    } else if (/dai?ly|24\s*h(?:our)?|1\s*d(?:ay)?/i.test(metricRaw)) {
      windowTag = "24h";
      windowMinutes = MINUTES_PER_DAY;
    } else {
      windowTag =
        metricRaw
          .replace(/\b(?:limit\s+remaining|remaining|limit|left)\b/gi, "")
          .replace(/\s+/g, " ")
          .trim() || "额度";
      windowMinutes = inferQuotaWindowMinutes({ label: metricRaw });
    }

    const label = `${windowTag} · ${groupTag}`.slice(0, MAX_QUOTA_LABEL_LEN);
    const resetAt = parseTimestampMs(resetRaw);

    bars.push({
      provider,
      ...(account ? { account } : {}),
      label,
      usedPct,
      ...(resetAt ? { resetAt } : {}),
      ...(windowMinutes !== undefined ? { windowMinutes } : {}),
      source: "agy",
    });
    if (bars.length >= MAX_QUOTA_BARS) return bars;
  }
  return bars;
}

/**
 * Checks strictly whether Antigravity OAuth credentials exist on disk:
 * `~/.gemini/antigravity-cli/antigravity-oauth-token` (non-empty file) or
 * `~/.pi/agent/auth.json` containing a `google-antigravity` entry with `type: "oauth"`.
 */
export function hasAntigravityOAuth(homeDir = homedir()): boolean {
  const tokenPath = join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  if (hasNonEmptyFile(tokenPath)) return true;
  const piProviders = detectPiOAuthProviders(join(homeDir, ".pi"));
  return piProviders.some((p) => p.provider === "google-antigravity");
}

/**
 * Detects whether Gemini CLI has valid non-empty OAuth credentials at `~/.gemini/oauth_creds.json`.
 * Never leaks raw tokens or emails and never triggers any network probe.
 */
export function detectGeminiCliOAuth(homeDir = homedir()): GeminiOAuthDetection {
  const parsed = readSmallJsonFile(join(homeDir, ".gemini", "oauth_creds.json"));
  if (!parsed) return { isOAuth: false };

  const accessToken = nonEmptyString(parsed.access_token ?? parsed.accessToken);
  const refreshToken = nonEmptyString(parsed.refresh_token ?? parsed.refreshToken);
  const idToken = nonEmptyString(parsed.id_token ?? parsed.idToken);
  if (!accessToken && !refreshToken && !idToken) {
    return { isOAuth: false };
  }

  const idClaims = extractJwtClaims(idToken);
  const account = idClaims.accountLabel ?? findOptionalSanitizedAccount(parsed);
  return {
    isOAuth: true,
    ...(account ? { account } : {}),
  };
}

/**
 * Detects whether Codex CLI is configured with ChatGPT OAuth (`~/.codex/auth.json`)
 * rather than plain `OPENAI_API_KEY` mode. Never leaks tokens into `accountLabel`.
 */
export function detectCodexOAuth(codexHome = defaultCodexHome()): CodexOAuthDetection {
  const parsed = readSmallJsonFile(join(codexHome, "auth.json"));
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
  const accountId =
    nonEmptyString(tokens.account_id ?? tokens.accountId ?? parsed.account_id) ??
    idClaims.accountId ??
    accessClaims.accountId;
  const planType = idClaims.planType ?? accessClaims.planType ?? nonEmptyString(parsed.plan_type);
  const accountLabel =
    idClaims.accountLabel ??
    accessClaims.accountLabel ??
    sanitizeAccountLabel(parsed.email ?? tokens.email ?? parsed.account) ??
    sanitizeAccountLabel(planType);

  return {
    isOAuth: true,
    ...(accountLabel ? { accountLabel } : {}),
    ...(accessToken ? { accessToken } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

function formatWindowMinutesLabel(windowMinutes: number | undefined, fallback: string): string {
  if (windowMinutes === undefined || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    return fallback;
  }
  const rounded = Math.round(windowMinutes);
  if (rounded === FIVE_HOUR_WINDOW_MINUTES) return "5h窗口";
  if (rounded === MINUTES_PER_WEEK) return "周额度";
  if (rounded % MINUTES_PER_DAY === 0) {
    const days = rounded / MINUTES_PER_DAY;
    if (days === 7) return "周额度";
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
 * as well as ChatGPT `/backend-api/wham/usage` payloads into `AgentQuotaBar[]`.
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

/** Parses ChatGPT `/backend-api/wham/usage` JSON body into `AgentQuotaBar[]`. */
export function parseCodexWhamUsageJson(raw: string, account?: string): AgentQuotaBar[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return [];
  }
  return parseCodexRateLimits(parsed, account);
}

async function readFileTailUtf8(
  filePath: string,
  tailBytes: number,
): Promise<{ text: string; truncated: boolean } | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0) return null;
    const readLen = Math.min(st.size, tailBytes);
    const start = Math.max(0, st.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await handle.read(buf, 0, readLen, start);
    if (bytesRead <= 0) return null;
    return {
      text: buf.subarray(0, bytesRead).toString("utf8"),
      truncated: start > 0,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function discoverCodexRolloutFiles(
  sessionsDir: string,
  maxFiles: number,
  targetSessionId?: string,
): Promise<string[]> {
  const discovered: Array<{ path: string; matchedSession: boolean }> = [];
  let inspectedEntries = 0;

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
      inspectedEntries += 1;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
        const matchedSession = Boolean(targetSessionId && entry.name.includes(targetSessionId));
        discovered.push({ path: fullPath, matchedSession });
      }
    }
  }

  await walk(sessionsDir, 0);
  if (discovered.length === 0) return [];

  const matched = discovered.filter((d) => d.matchedSession);
  const rest = discovered.filter((d) => !d.matchedSession).slice(0, MAX_CODEX_STAT_CANDIDATES);
  const toStat = [...matched, ...rest];

  const statted = await Promise.all(
    toStat.map(async (item) => {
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
 * `<codexHome>/sessions/` (depth <= 4, tail <= 128 KiB per file), searching backward for the latest
 * non-null `payload.rate_limits`.
 */
export async function readCodexRolloutRateLimits(
  codexHome: string,
  opts?: { sessionId?: string; maxFiles?: number; tailBytes?: number; account?: string },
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
  const files = await discoverCodexRolloutFiles(sessionsDir, maxFiles, targetSessionId);

  for (const filePath of files) {
    const tail = await readFileTailUtf8(filePath, tailBytes);
    if (!tail) continue;
    let text = tail.text;
    if (tail.truncated) {
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    }
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line || !line.includes("rate_limits")) continue;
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
      if (!rl) continue;
      const bars = parseCodexRateLimits(rl, opts?.account);
      if (bars.length > 0) return bars;
    }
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

/**
 * Optional safe HTTP fallback for Codex OAuth quotas (`chatgpt.com/backend-api/wham/usage`),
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
  const token = opts.accessToken.trim();
  if (!token) return [];
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return [];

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
    const res = await fetchFn(CODEX_WHAM_USAGE_URL, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const text = await readBoundedResponseText(res);
    if (!text) return [];
    return parseCodexWhamUsageJson(text, opts.accountLabel);
  } catch {
    return [];
  } finally {
    cleanup();
  }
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
    const accountId =
      nonEmptyString(entry.accountId ?? entry.account_id ?? entry.projectId) ??
      idClaims.accountId ??
      accessClaims.accountId;
    const account =
      sanitizeAccountLabel(entry.email ?? entry.account ?? entry.label) ??
      idClaims.accountLabel ??
      accessClaims.accountLabel;

    providers.push({
      provider,
      ...(account ? { account } : {}),
      ...(accessToken ? { accessToken } : {}),
      ...(accountId ? { accountId } : {}),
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

function isClaudeApiKeyOrThirdPartyEnv(env: NodeJS.ProcessEnv): boolean {
  if (nonEmptyString(env.ANTHROPIC_API_KEY)) {
    return true;
  }
  const baseUrl = nonEmptyString(env.ANTHROPIC_BASE_URL);
  if (baseUrl && !isOfficialAnthropicBaseUrl(baseUrl)) {
    return true;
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

  const account = sanitizeAccountLabel(
    oauth.email ?? oauth.account ?? parsed.email ?? parsed.account ?? oauth.subscriptionType ?? oauth.rateLimitTier,
  );

  return {
    isOAuth: true,
    accessToken,
    ...(account ? { account } : {}),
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
 * Only runs on `darwin` when `<claudeHome>` exists and neither `ANTHROPIC_API_KEY` nor a
 * third-party `ANTHROPIC_BASE_URL` is configured. Strictly bounded by `CLAUDE_KEYCHAIN_TIMEOUT_MS`
 * and swallows all errors silently (no prompt, no log, no throw).
 */
export async function readClaudeOAuthFromMacosKeychain(opts?: {
  claudeHome?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  execSecurity?: ClaudeKeychainExec;
}): Promise<ClaudeOAuthDetection> {
  const plat = opts?.platform ?? process.platform;
  if (plat !== "darwin") return { isOAuth: false };

  const env = opts?.env ?? process.env;
  if (isClaudeApiKeyOrThirdPartyEnv(env)) {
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
 * Returns `{ isOAuth: false }` immediately when `ANTHROPIC_API_KEY` or a third-party
 * `ANTHROPIC_BASE_URL` is configured.
 */
export function detectClaudeOAuth(
  claudeHome = defaultClaudeHome(),
  env: NodeJS.ProcessEnv = process.env,
): ClaudeOAuthDetection {
  if (isClaudeApiKeyOrThirdPartyEnv(env)) {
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

/**
 * Fetches Claude Code OAuth usage from `https://api.anthropic.com/api/oauth/usage` with strict
 * timeout, `anthropic-beta: oauth-2025-04-20`, and silent error handling (never logs tokens).
 */
export async function fetchClaudeOAuthQuotas(opts: {
  accessToken: string;
  account?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<AgentQuotaBar[]> {
  const token = opts.accessToken.trim();
  if (!token) return [];
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return [];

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
    if (!res.ok) return [];
    const text = await readBoundedResponseText(res);
    if (!text) return [];
    return parseClaudeOAuthUsageJson(text, opts.account);
  } catch {
    return [];
  } finally {
    cleanup();
  }
}

function canonicalQuotaProvider(provider: string): string {
  const p = provider.trim().toLowerCase();
  if (p === "openai" || p === "openai-codex" || p === "codex" || p === "chatgpt") return "openai";
  if (p === "anthropic" || p === "claude" || p === "claude-code") return "claude";
  if (
    p === "google" ||
    p === "gemini" ||
    p === "google-gemini" ||
    p === "google-antigravity" ||
    p === "antigravity"
  ) {
    return "google";
  }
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
  interface KeptEntry {
    bar: AgentQuotaBar;
    at: number;
    baseKey: string;
    accountKey: string;
  }
  const kept: KeptEntry[] = [];

  for (const item of items) {
    const baseKey = `${canonicalQuotaProvider(item.bar.provider)}|${canonicalWindowAndQualifier(item.bar.label)}`;
    const accountKey = (item.bar.account ?? "").trim().toLowerCase();

    const existingIdx = kept.findIndex((k) => {
      if (k.baseKey !== baseKey) return false;
      // Distinct non-empty accounts represent different accounts and must both stay.
      if (k.accountKey && accountKey && k.accountKey !== accountKey) return false;
      return true;
    });

    if (existingIdx < 0) {
      kept.push({ bar: item.bar, at: item.at, baseKey, accountKey });
      continue;
    }

    const existing = kept[existingIdx]!;
    const newScore = barSpecificityScore(item.bar);
    const oldScore = barSpecificityScore(existing.bar);
    const shouldReplace =
      item.at > existing.at || (item.at === existing.at && newScore > oldScore);
    if (shouldReplace) {
      kept[existingIdx] = { bar: item.bar, at: item.at, baseKey, accountKey };
    }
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

function inferProviderFromModel(model: string | undefined): "openai" | "claude" | "google" | null {
  if (!model) return null;
  const m = model.toLowerCase();
  if (/claude|sonnet|opus|haiku|anthropic/.test(m)) return "claude";
  if (/gemini|veo|imagen|google/.test(m)) return "google";
  if (/gpt|codex|chatgpt|openai|\bo[134](?:[-._\s]|$)/.test(m)) return "openai";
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

function findBinaryInCommonBins(name: string): string | null {
  if (process.platform === "win32") return null;
  for (const dir of commonBins()) {
    const candidate = join(dir, name);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {
      // keep scanning
    }
  }
  return null;
}

async function resolveQuotaCliBinary(name: "omp" | "agy", epoch: number): Promise<string | null> {
  const cached = binPathCache.get(name);
  if (cached && Date.now() - cached.at < BIN_PATH_CACHE_MS) return cached.bin;
  const quick = findBinaryInCommonBins(name);
  if (quick) {
    if (epoch === quotaCacheEpoch) binPathCache.set(name, { at: Date.now(), bin: quick });
    return quick;
  }
  const found = await findPrograms([name]);
  const bin = found.get(name) ?? null;
  if (epoch === quotaCacheEpoch) binPathCache.set(name, { at: Date.now(), bin });
  return bin;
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
  opts?: { codexSessionId?: string },
): Promise<AgentQuotaBar[]> {
  const existing = sourceInFlight.get(source);
  if (existing) return existing;

  const epoch = quotaCacheEpoch;
  let job: Promise<AgentQuotaBar[]> | null = null;
  job = (async () => {
    // Yield one tick so request-path callers finish in O(1) before any background fs/CLI/HTTP probe starts.
    await yieldBackgroundTick();
    if (epoch !== quotaCacheEpoch) return [];

    const ac = new AbortController();
    activeRefreshControllers.add(ac);
    try {
      const home = homedir();
      let result: { bars: AgentQuotaBar[]; ttlMs: number };

      switch (source) {
        case "omp": {
          if (!hasOmpConfig(home)) {
            result = { bars: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const bin = await resolveQuotaCliBinary("omp", epoch);
          if (epoch !== quotaCacheEpoch) return [];
          if (!bin) {
            result = { bars: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const { stdout } = await execFileAsync(bin, ["usage", "--json", "--redact"], {
            timeout: QUOTA_CLI_TIMEOUT_MS,
            maxBuffer: QUOTA_CLI_MAX_BUFFER_BYTES,
            signal: ac.signal,
          });
          result = { bars: parseOmpUsageJson(stdout), ttlMs: QUOTA_CACHE_MS };
          break;
        }

        case "agy": {
          if (!hasAntigravityOAuth(home)) {
            result = { bars: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const bin = await resolveQuotaCliBinary("agy", epoch);
          if (epoch !== quotaCacheEpoch) return [];
          if (!bin) {
            result = { bars: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          try {
            const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
              timeout: QUOTA_CLI_TIMEOUT_MS,
              maxBuffer: QUOTA_CLI_MAX_BUFFER_BYTES,
              signal: ac.signal,
            });
            result = { bars: parseAgyUsageJson(stdout), ttlMs: QUOTA_CACHE_MS };
          } catch (err) {
            const errObj = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
            const combined = [errObj.stderr, errObj.stdout, errObj.message]
              .filter((x): x is string => typeof x === "string")
              .join("\n");
            if (isAgyUsageUnsupportedError(combined)) {
              result = { bars: [], ttlMs: AGY_UNSUPPORTED_TTL_MS };
            } else {
              throw err;
            }
          }
          break;
        }

        case "codex": {
          const codexHome = defaultCodexHome(home);
          const auth = detectCodexOAuth(codexHome);
          if (!auth.isOAuth) {
            result = { bars: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          let bars = await readCodexRolloutRateLimits(codexHome, {
            sessionId: opts?.codexSessionId,
            account: auth.accountLabel,
          });
          if (epoch !== quotaCacheEpoch) return [];
          if (bars.length === 0 && auth.accessToken) {
            bars = await fetchCodexWhamQuotas({
              accessToken: auth.accessToken,
              accountId: auth.accountId,
              accountLabel: auth.accountLabel,
              signal: ac.signal,
            });
          }
          result = { bars, ttlMs: QUOTA_CACHE_MS };
          break;
        }

        case "claude": {
          const claudeHome = defaultClaudeHome(home);
          let auth = detectClaudeOAuth(claudeHome);
          if (!auth.isOAuth || !auth.accessToken) {
            auth = await readClaudeOAuthFromMacosKeychain({ claudeHome, signal: ac.signal });
            if (epoch !== quotaCacheEpoch) return [];
          }
          if (!auth.isOAuth || !auth.accessToken) {
            result = { bars: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const bars = await fetchClaudeOAuthQuotas({
            accessToken: auth.accessToken,
            account: auth.account,
            signal: ac.signal,
          });
          result = { bars, ttlMs: QUOTA_CACHE_MS };
          break;
        }

        case "pi": {
          const piProviders = detectPiOAuthProviders(defaultPiHome(home));
          if (piProviders.length === 0) {
            result = { bars: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
            break;
          }
          const codexHome = defaultCodexHome(home);
          const directCodex = detectCodexOAuth(codexHome);
          const directClaude = detectClaudeOAuth(defaultClaudeHome(home));
          const collected: AgentQuotaBar[] = [];

          for (const entry of piProviders) {
            if (epoch !== quotaCacheEpoch) return [];
            const key = entry.provider.toLowerCase();
            if (key === "openai-codex" || key === "codex") {
              // Avoid duplicate probing when ~/.codex/auth.json already handles the same OAuth account.
              const sameAsDirect =
                directCodex.isOAuth &&
                (!entry.account || !directCodex.accountLabel || entry.account === directCodex.accountLabel);
              if (sameAsDirect) continue;
              let codexBars = await readCodexRolloutRateLimits(codexHome, {
                sessionId: opts?.codexSessionId,
                account: entry.account,
              });
              if (codexBars.length === 0 && entry.accessToken) {
                codexBars = await fetchCodexWhamQuotas({
                  accessToken: entry.accessToken,
                  accountId: entry.accountId,
                  accountLabel: entry.account,
                  signal: ac.signal,
                });
              }
              collected.push(...codexBars.map((bar) => ({ ...bar, source: "pi" })));
            } else if (key === "anthropic" || key === "claude") {
              const sameAsDirect =
                directClaude.isOAuth &&
                (!entry.account || !directClaude.account || entry.account === directClaude.account);
              if (sameAsDirect || !entry.accessToken) continue;
              const claudeBars = await fetchClaudeOAuthQuotas({
                accessToken: entry.accessToken,
                account: entry.account,
                signal: ac.signal,
              });
              collected.push(...claudeBars.map((bar) => ({ ...bar, source: "pi" })));
            }
            // `google-antigravity` is handled by the dedicated `agy` source via `hasAntigravityOAuth`.
            // `google-gemini-cli` has no CLI quota endpoint yet; skip silently without probing.
          }
          result = { bars: collected, ttlMs: QUOTA_CACHE_MS };
          break;
        }

        case "gemini": {
          // Optional safe local check only: skip when Antigravity already covers Google quotas,
          // and never emit synthetic 0% bars or probe unconfigured endpoints.
          if (!hasAntigravityOAuth(home)) {
            detectGeminiCliOAuth(home);
          }
          result = { bars: [], ttlMs: QUOTA_UNCONFIGURED_TTL_MS };
          break;
        }
      }

      if (epoch === quotaCacheEpoch) {
        setSourceQuotaCache(source, { at: Date.now(), ttlMs: result.ttlMs, bars: result.bars });
      }
      return result.bars;
    } catch {
      const fallback = sourceQuotaCache.get(source)?.bars ?? [];
      if (epoch === quotaCacheEpoch) {
        setSourceQuotaCache(source, { at: Date.now(), ttlMs: QUOTA_CACHE_MS, bars: fallback });
      }
      return fallback;
    } finally {
      activeRefreshControllers.delete(ac);
      if (sourceInFlight.get(source) === job) sourceInFlight.delete(source);
    }
  })();

  sourceInFlight.set(source, job);
  return job;
}

function scheduleAllQuotaRefreshes(opts?: { codexSessionId?: string; forceRefresh?: boolean }): void {
  const now = Date.now();
  const force = opts?.forceRefresh === true;
  for (const source of ALL_QUOTA_SOURCES) {
    if (sourceInFlight.has(source)) continue;
    if (!force) {
      const cached = sourceQuotaCache.get(source);
      if (cached && now - cached.at < cached.ttlMs) continue;
    }
    void startSourceRefresh(source, opts);
  }
}

function getCachedMergedQuotas(harness?: string, model?: string): AgentQuotaBar[] {
  const timed: TimedQuotaBar[] = [];
  for (const source of ALL_QUOTA_SOURCES) {
    const entry = sourceQuotaCache.get(source);
    if (!entry || entry.bars.length === 0) continue;
    for (const bar of entry.bars) {
      timed.push({ bar, at: entry.at });
    }
  }
  if (timed.length === 0) return [];
  const deduped = deduplicateTimedQuotaBars(timed);
  const ordered = harness || model ? prioritizeQuotasForAgent(deduped, harness, model) : deduped;
  return ordered.slice(0, MAX_QUOTA_BARS);
}

function computeHostQuotasSnapshot(): HostQuotasResult {
  if (hostQuotasSnapshot !== null) {
    return hostQuotasSnapshot;
  }

  const timed: TimedQuotaBar[] = [];
  const activeSources = new Set<string>();
  let latestAt = 0;

  for (const source of ALL_QUOTA_SOURCES) {
    const entry = sourceQuotaCache.get(source);
    if (!entry) continue;
    if (entry.at > latestAt) latestAt = entry.at;
    if (entry.bars.length === 0) continue;
    activeSources.add(source);
    for (const bar of entry.bars) {
      timed.push({ bar, at: entry.at });
    }
  }

  const quotas = timed.length > 0 ? deduplicateTimedQuotaBars(timed).slice(0, MAX_HOST_QUOTA_BARS) : [];
  const sources = [...activeSources].sort();
  hostQuotasSnapshot = {
    quotas,
    updatedAt: latestAt,
    sources,
  };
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
 * Host-wide non-blocking O(1) OAuth quota reader across all configured host CLIs
 * (`agy`, `codex`, `claude`, `omp`, `pi`, `gemini`). Returns cached deduplicated bars,
 * latest refresh timestamp, and sorted active source ids immediately (<5ms) while
 * scheduling single-flight background SWR refreshes when empty, stale (`>= HOST_QUOTAS_CACHE_MS`),
 * or when `forceRefresh` is requested.
 */
export function getHostOAuthQuotas(opts?: { forceRefresh?: boolean }): HostQuotasResult {
  const snapshot = computeHostQuotasSnapshot();
  const forceRefresh = opts?.forceRefresh === true;
  const now = Date.now();
  const isStale = snapshot.updatedAt === 0 || now - snapshot.updatedAt >= HOST_QUOTAS_CACHE_MS || hasHostStaleSource(now);

  if (forceRefresh || isStale) {
    scheduleAllQuotaRefreshes(forceRefresh ? { forceRefresh: true } : undefined);
  }

  return {
    quotas: snapshot.quotas.slice(),
    updatedAt: snapshot.updatedAt,
    sources: snapshot.sources.slice(),
  };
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
  const isCodex = opts?.harness ? (harnessId(opts.harness) ?? opts.harness).toLowerCase() === "codex" : false;
  scheduleAllQuotaRefreshes(isCodex && opts?.sessionKey ? { codexSessionId: opts.sessionKey } : undefined);
  return getCachedMergedQuotas(opts?.harness, opts?.model);
}

/** Seeds all configured OAuth quota caches asynchronously in the background without blocking startup or RPCs. */
export function warmOmpQuotasInBackground(): void {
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
  sessionUsage(
    sessionKey: string,
    opts?: { skipModels?: boolean; includeSubagents?: boolean },
  ): Promise<{
    turns: number;
    steps: number;
    prompts: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    costUsd: number;
    unpricedSteps: number;
    contextTokens?: number;
    contextLimit?: number;
    contextPct?: number;
    todayCostUsd?: number;
    todayUnpricedSteps?: number;
    todaySteps?: number;
    todayTokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    subagentCount?: number;
    subagentSteps?: number;
    subagentCostUsd?: number;
    subagentUnpricedSteps?: number;
    subagentTokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    todaySubagentCostUsd?: number;
    todaySubagentSteps?: number;
    todaySubagentTokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    model?: string;
    models: AgentUsageModelRow[];
  }>;
  cachedSessionSummary?(sessionKey: string): CachedSessionUsageSummary | null;
  usage(since: string | undefined, groupBy: string): Promise<{ since?: number; rows: UsageRow[]; total: UsageRow }>;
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

export function clearUsageCachesForTest(): void {
  windowCache.clear();
  windowInFlight.clear();
  quotaCacheEpoch += 1;
  for (const ac of activeRefreshControllers) {
    ac.abort();
  }
  activeRefreshControllers.clear();
  sourceQuotaCache.clear();
  sourceInFlight.clear();
  binPathCache.clear();
  hostQuotasSnapshot = null;
}

export async function getAgentUsageReport(
  agent: Agent,
  opts: {
    uniflo?: UsageLike;
    unifloReady?: boolean;
    sessionKey?: string;
    lite?: boolean;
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
  // Re-prioritize using resolvedModel when using the default SWR cache (keep custom non-lite readOmpQuotas exact).
  const quotas =
    (isLite || !hasCustomQuotaReader) && resolvedModel !== agent.model
      ? getCachedMergedQuotas(agent.harness, resolvedModel)
      : rawQuotas;

  return {
    harness: agent.harness,
    ...(effectiveKey ? { sessionKey: effectiveKey } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    session,
    models: detail?.models ?? [],
    day24h: pickHarnessWindow(w24, agent.harness),
    day7d: pickHarnessWindow(w7, agent.harness),
    quotas,
  };
}
