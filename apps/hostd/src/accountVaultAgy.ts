/**
 * Antigravity (Google) OAuth credential vaulting, `-unified`-first resolution,
 * isolated standby quota probing (`HOME=<tmp> AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`),
 * and external credential file-stamp change tracking.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  ACCOUNT_KEY_HEX_LEN, ACCOUNT_RETRY_AFTER_MIN_MS, computeCanonicalEmailHash, deriveQuotaIdentityKey, sanitizeAccountLabel,
  type AgentQuotaBar, type ManagedAccountProvider,
} from "@herdr-pocket/protocol";

const execFileAsync = promisify(execFile);
const PRIVATE_DIR_MODE = 0o700;
const MAX_AGY_TOKEN_BYTES = 512 * 1024;
const MAX_AGY_PLAN_CHARS = 32;
const AGY_PROBE_TIMEOUT_MS = 15_000;
const AGY_PROBE_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_TOO_MANY_REQUESTS = 429;

export const AGY_UNIFIED_TOKEN_FILE = "antigravity-oauth-token-unified";
export const AGY_UNIFIED_SESSION_FILE = "antigravity-oauth-token-unified-session";
export const AGY_LEGACY_TOKEN_FILE = "antigravity-oauth-token";
const AGY_SIBLING_FILES = [AGY_UNIFIED_TOKEN_FILE, AGY_UNIFIED_SESSION_FILE, AGY_LEGACY_TOKEN_FILE] as const;

const AGY_EXPIRED_ERR_RE = /\b(?:not\s+signed\s+in|unauthenticated|invalid_grant|unauthorized|token\s+expired|401|403)\b/i;
const AGY_RATE_LIMIT_ERR_RE = /\b(?:429|rate[\s_-]?limit|too\s+many\s+requests|resource_exhausted)\b/i;
const AGY_UNSUPPORTED_ERR_RE = /unknown\s+command|unrecognized\s+(?:sub)?command|unknown\s+flag/i;
const MEANINGLESS_TIER_RE = /^(?:none|null|unknown|n\/a)$/i;

export interface AgySnapshotPayload {
  schemaVersion: 1; provider: "google"; storageKind: "bundle";
  targetPath?: string; rawContent: string; siblings?: Record<string, string>; capturedAt: number;
}
export interface AgyExtractedCredential {
  provider: "google"; accountKey: string; credHash: string;
  canonicalEmailHash?: string; maskedEmail?: string; plan?: string; upstreamAccountId?: string; accessToken?: string;
  snapshot: AgySnapshotPayload;
}
export interface AgyOAuthSummary {
  hasOAuth: boolean; account?: string; accountKey?: string; plan?: string; sourcePath?: string;
}
export interface AgyStandbyProbeResult {
  bars: AgentQuotaBar[]; statusCode?: number; retryAfterMs?: number; expired: boolean; statusNote?: string;
}
export type AgyProbeExecImpl = (
  file: string, args: readonly string[],
  opts: { timeout: number; maxBuffer: number; signal: AbortSignal; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

let externalAccountChangeHook: ((provider: ManagedAccountProvider) => void) | null = null;
export function registerExternalAccountChangeHook(hook: ((provider: ManagedAccountProvider) => void) | null): void {
  externalAccountChangeHook = hook;
}
export function notifyExternalAccountCredentialChange(provider: ManagedAccountProvider): void {
  try { externalAccountChangeHook?.(provider); } catch { /* never break quota reads */ }
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const sha256Hex = (input: string): string => createHash("sha256").update(input, "utf8").digest("hex");

function readSmallUtf8(filePath: string): string | null {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0 || st.size > MAX_AGY_TOKEN_BYTES) return null;
    const raw = readFileSync(filePath, "utf8");
    return raw.trim() ? raw : null;
  } catch { return null; }
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length < 2) return null;
  const b64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  try {
    const parsed: unknown = JSON.parse(Buffer.from(`${b64}${pad}`, "base64").toString("utf8"));
    return isRec(parsed) ? parsed : null;
  } catch { return null; }
}

/** Candidate Antigravity OAuth paths in strict modern-first (`-unified`) priority order. */
export function resolveAntigravityTokenCandidates(homeDir = homedir()): string[] {
  return [
    join(homeDir, ".gemini", "antigravity-cli", AGY_UNIFIED_TOKEN_FILE),
    join(homeDir, ".gemini", "antigravity", AGY_UNIFIED_TOKEN_FILE),
    join(homeDir, ".gemini", "antigravity-cli", AGY_LEGACY_TOKEN_FILE),
    join(homeDir, ".gemini", "antigravity", AGY_LEGACY_TOKEN_FILE),
  ];
}

export function resolvePrimaryAntigravityTokenPath(homeDir = homedir()): string {
  const candidates = resolveAntigravityTokenCandidates(homeDir);
  for (const p of candidates) if (readSmallUtf8(p) !== null) return p;
  return candidates[0]!;
}

/** Metadata stamp (`dev/ino/ctime/mtime/size`) across all Antigravity token paths for external change detection. */
export function computeAntigravityAuthStamp(homeDir = homedir()): string {
  return resolveAntigravityTokenCandidates(homeDir).map((p) => {
    try {
      const st = statSync(p, { throwIfNoEntry: false });
      return st?.isFile() ? `${p}:${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}` : `${p}:-`;
    } catch { return `${p}:!`; }
  }).join("|");
}

function cleanPlan(raw: unknown): string | undefined {
  const s = nonEmpty(raw);
  return !s || MEANINGLESS_TIER_RE.test(s) ? undefined : s.replace(/\s+/g, " ").slice(0, MAX_AGY_PLAN_CHARS);
}

/** Extracts non-secret identity fields from an Antigravity token JSON payload (unified or legacy). */
export function parseAntigravityTokenPayload(raw: string): {
  upstreamId?: string; rawEmail?: string; plan?: string; accessToken?: string; hasIdentityFields: boolean;
} {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { plan: "Antigravity", hasIdentityFields: false }; }
  if (!isRec(parsed)) return { plan: "Antigravity", hasIdentityFields: false };
  const nested = [parsed.token, parsed.oauth, parsed.credentials, parsed.user, parsed.account_info, parsed.profile].filter(isRec);
  const pick = (...keys: string[]): unknown => {
    for (const k of keys) if (parsed[k] !== undefined && parsed[k] !== null && parsed[k] !== "") return parsed[k];
    for (const obj of nested) for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
    return undefined;
  };
  const idToken = pick("id_token", "idToken");
  const accessToken = nonEmpty(pick("access_token", "accessToken"));
  const refreshToken = nonEmpty(pick("refresh_token", "refreshToken"));
  const jwt = decodeJwtPayload(idToken) ?? decodeJwtPayload(accessToken);
  const upstreamId = nonEmpty(pick("sub", "user_id", "userId", "account_id", "accountId")) ?? nonEmpty(jwt?.sub);
  const rawEmail = nonEmpty(pick("id_token_email", "idTokenEmail", "email", "account_email", "account")) ?? nonEmpty(jwt?.email);
  const plan = cleanPlan(pick("tier_display_name", "tierDisplayName", "plan_name", "planName", "subscription_tier", "plan", "tier"));
  const hasIdentityFields = Boolean(upstreamId || rawEmail || accessToken || refreshToken || idToken || plan);
  return { ...(upstreamId ? { upstreamId } : {}), ...(rawEmail ? { rawEmail } : {}), ...(plan ? { plan } : {}), ...(accessToken ? { accessToken } : {}), hasIdentityFields };
}

/** Reads active Antigravity OAuth summary (`-unified` first, never polluted by legacy zombie files). */
export function readAntigravityOAuthSummary(homeDir = homedir()): AgyOAuthSummary {
  let fallback: AgyOAuthSummary | null = null;
  for (const tokenPath of resolveAntigravityTokenCandidates(homeDir)) {
    const raw = readSmallUtf8(tokenPath);
    if (!raw) continue;
    const info = parseAntigravityTokenPayload(raw);
    const account = sanitizeAccountLabel(info.rawEmail);
    const accountKey = deriveQuotaIdentityKey("google", info.rawEmail ?? info.upstreamId);
    const summary: AgyOAuthSummary = { hasOAuth: true, ...(account ? { account } : {}), ...(accountKey ? { accountKey } : {}), plan: info.plan ?? "Antigravity", sourcePath: tokenPath };
    if (info.hasIdentityFields && (account || accountKey)) return summary;
    if (!fallback) fallback = summary;
  }
  return fallback ?? { hasOAuth: false };
}

/** Captures the active Antigravity credential bundle (`-unified` first, preserving siblings cleanly). */
export function readLiveAntigravityCredential(homeDir: string, nowMs: number): AgyExtractedCredential | null {
  const tokenPath = resolvePrimaryAntigravityTokenPath(homeDir);
  const raw = readSmallUtf8(tokenPath);
  if (!raw) return null;
  const dir = dirname(tokenPath);
  const primaryName = basename(tokenPath);
  const siblings: Record<string, string> = {};
  for (const name of AGY_SIBLING_FILES) {
    if (name === primaryName) continue;
    const sibRaw = readSmallUtf8(join(dir, name));
    if (sibRaw !== null) siblings[name] = sibRaw;
  }
  let parsed = parseAntigravityTokenPayload(raw);
  if (parsed.hasIdentityFields && primaryName === AGY_UNIFIED_TOKEN_FILE && siblings[AGY_LEGACY_TOKEN_FILE]) {
    const leg = parseAntigravityTokenPayload(siblings[AGY_LEGACY_TOKEN_FILE]!);
    const sameEmail = Boolean(parsed.rawEmail && leg.rawEmail && parsed.rawEmail.toLowerCase() === leg.rawEmail.toLowerCase());
    const sameSub = Boolean(parsed.upstreamId && leg.upstreamId && parsed.upstreamId === leg.upstreamId);
    if (leg.hasIdentityFields && !sameEmail && !sameSub) delete siblings[AGY_LEGACY_TOKEN_FILE];
  }
  if (!parsed.hasIdentityFields && siblings[AGY_LEGACY_TOKEN_FILE]) {
    parsed = parseAntigravityTokenPayload(siblings[AGY_LEGACY_TOKEN_FILE]!);
  }
  const maskedEmail = sanitizeAccountLabel(parsed.rawEmail);
  const hashInput = JSON.stringify([primaryName, raw, Object.keys(siblings).sort().map((k) => [k, siblings[k]])]);
  const credHash = sha256Hex(hashInput);
  const normalizedEmail = parsed.rawEmail?.trim().toLowerCase();
  const canonicalEmailHash = normalizedEmail && normalizedEmail.includes("@")
    ? computeCanonicalEmailHash("google", normalizedEmail)
    : undefined;
  // Email-first canonical keying prevents legacy (`sub`) vs `-unified` (`id_token_email`) duplicate splits.
  const accountKey = canonicalEmailHash
    ?? (parsed.upstreamId
      ? sha256Hex(`google:id:${parsed.upstreamId}`).slice(0, ACCOUNT_KEY_HEX_LEN)
      : sha256Hex(`google:cred:${credHash}`).slice(0, ACCOUNT_KEY_HEX_LEN));
  return {
    provider: "google", accountKey, credHash,
    ...(canonicalEmailHash ? { canonicalEmailHash } : {}),
    ...(maskedEmail ? { maskedEmail } : {}),
    plan: parsed.plan ?? "Antigravity", ...(parsed.upstreamId ? { upstreamAccountId: parsed.upstreamId } : {}),
    ...(parsed.accessToken ? { accessToken: parsed.accessToken } : {}),
    snapshot: { schemaVersion: 1, provider: "google", storageKind: "bundle", targetPath: tokenPath, rawContent: raw, ...(Object.keys(siblings).length > 0 ? { siblings } : {}), capturedAt: nowMs },
  };
}

/**
 * Bidirectional 3-file atomic mirror for Antigravity (`google`):
 * Atomically updates ALL 3 paths (`antigravity-cli/-unified`, `antigravity-cli/legacy`,
 * `antigravity/legacy`) regardless of whether the source slot was legacy or `-unified`,
 * and clears stale `-unified-session` files in both directories.
 */
export function applyAntigravitySnapshotToLive(
  homeDir: string,
  snap: Pick<AgySnapshotPayload, "targetPath" | "rawContent" | "siblings">,
  atomicWrite: (targetPath: string, content: string) => void,
): void {
  const cliDir = join(homeDir, ".gemini", "antigravity-cli");
  const legacyDir = join(homeDir, ".gemini", "antigravity");
  const cliUnified = join(cliDir, AGY_UNIFIED_TOKEN_FILE);
  const cliLegacy = join(cliDir, AGY_LEGACY_TOKEN_FILE);
  const legacyOld = join(legacyDir, AGY_LEGACY_TOKEN_FILE);
  const targetPath = snap.targetPath || cliUnified;
  const primaryName = basename(targetPath);
  const siblings = snap.siblings ?? {};

  const unifiedContent = primaryName === AGY_UNIFIED_TOKEN_FILE
    ? snap.rawContent
    : (typeof siblings[AGY_UNIFIED_TOKEN_FILE] === "string" ? siblings[AGY_UNIFIED_TOKEN_FILE]! : snap.rawContent);
  const legacyContent = primaryName === AGY_LEGACY_TOKEN_FILE
    ? snap.rawContent
    : (typeof siblings[AGY_LEGACY_TOKEN_FILE] === "string" ? siblings[AGY_LEGACY_TOKEN_FILE]! : snap.rawContent);

  atomicWrite(cliUnified, unifiedContent);
  atomicWrite(cliLegacy, legacyContent);
  atomicWrite(legacyOld, legacyContent);

  for (const dir of [cliDir, legacyDir]) {
    const sessPath = join(dir, AGY_UNIFIED_SESSION_FILE);
    if (typeof siblings[AGY_UNIFIED_SESSION_FILE] === "string") atomicWrite(sessPath, siblings[AGY_UNIFIED_SESSION_FILE]!);
    else if (existsSync(sessPath)) { try { unlinkSync(sessPath); } catch { /* best-effort */ } }
  }
  if (targetPath !== cliUnified && targetPath !== cliLegacy && targetPath !== legacyOld) {
    atomicWrite(targetPath, snap.rawContent);
  }
}

export interface ProbeAgyStandbyOptions {
  snapshot: Pick<AgySnapshotPayload, "targetPath" | "rawContent" | "siblings">;
  maskedEmail?: string; signal: AbortSignal; resolveCliBins: () => string[];
  parseUsageJson: (stdout: string) => AgentQuotaBar[];
  atomicWrite: (targetPath: string, content: string) => void;
  tempRoot?: string; env?: NodeJS.ProcessEnv; execFileImpl?: AgyProbeExecImpl;
}

/**
 * Probes a standby Antigravity slot's live 5h/7d quotas using an isolated `0o700` temp HOME
 * and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, deleting the temp HOME immediately afterward.
 */
export async function probeAntigravityStandbyQuota(opts: ProbeAgyStandbyOptions): Promise<AgyStandbyProbeResult> {
  const bins = opts.resolveCliBins();
  if (bins.length === 0) return { bars: [], expired: false };
  const isolatedHome = mkdtempSync(join(opts.tempRoot ?? tmpdir(), "hp-agy-probe-"));
  try {
    try { chmodSync(isolatedHome, PRIVATE_DIR_MODE); } catch { /* non-POSIX */ }
    const cliDir = join(isolatedHome, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    const unifiedContent = basename(opts.snapshot.targetPath ?? "") === AGY_UNIFIED_TOKEN_FILE
      ? opts.snapshot.rawContent : (opts.snapshot.siblings?.[AGY_UNIFIED_TOKEN_FILE] ?? opts.snapshot.rawContent);
    opts.atomicWrite(join(cliDir, AGY_UNIFIED_TOKEN_FILE), unifiedContent);
    if (opts.snapshot.siblings?.[AGY_UNIFIED_SESSION_FILE]) {
      opts.atomicWrite(join(cliDir, AGY_UNIFIED_SESSION_FILE), opts.snapshot.siblings[AGY_UNIFIED_SESSION_FILE]!);
    }
    const legacyContent = basename(opts.snapshot.targetPath ?? "") === AGY_LEGACY_TOKEN_FILE
      ? opts.snapshot.rawContent : (opts.snapshot.siblings?.[AGY_LEGACY_TOKEN_FILE] ?? unifiedContent);
    opts.atomicWrite(join(cliDir, AGY_LEGACY_TOKEN_FILE), legacyContent);

    const probeEnv: NodeJS.ProcessEnv = {
      ...(opts.env ?? process.env), HOME: isolatedHome, USERPROFILE: isolatedHome,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      XDG_CONFIG_HOME: join(isolatedHome, ".config"), XDG_STATE_HOME: join(isolatedHome, ".local", "state"),
    };
    const runExec = opts.execFileImpl ?? ((file, args, execOpts) => execFileAsync(file, [...args], execOpts));
    for (const bin of bins) {
      if (opts.signal.aborted) return { bars: [], expired: false };
      try {
        const { stdout } = await runExec(bin, ["usage", "--json"], {
          timeout: AGY_PROBE_TIMEOUT_MS, maxBuffer: AGY_PROBE_MAX_BUFFER_BYTES, signal: opts.signal, env: probeEnv,
        });
        const bars = opts.parseUsageJson(stdout).map((b) => (!b.account && opts.maskedEmail ? { ...b, account: opts.maskedEmail } : b));
        if (bars.length > 0) return { bars, statusCode: HTTP_OK, expired: false };
      } catch (err) {
        const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
        const combined = [e.stderr, e.stdout, e.message].filter((x): x is string => typeof x === "string").join("\n");
        if (AGY_UNSUPPORTED_ERR_RE.test(combined)) continue;
        if (AGY_RATE_LIMIT_ERR_RE.test(combined)) {
          return { bars: [], statusCode: HTTP_TOO_MANY_REQUESTS, retryAfterMs: ACCOUNT_RETRY_AFTER_MIN_MS, expired: false };
        }
        if (AGY_EXPIRED_ERR_RE.test(combined)) {
          return { bars: [], statusCode: HTTP_UNAUTHORIZED, expired: true, statusNote: "Antigravity 登录凭证已过期，切回并重新登录后自动恢复" };
        }
      }
    }
    return { bars: [], expired: false };
  } finally {
    try { rmSync(isolatedHome, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}
