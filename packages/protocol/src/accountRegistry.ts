/**
 * Wire contracts, centralized rate-limit constants, and zero-secret sanitization
 * helpers for local host multi-account registration, atomic switching, and
 * primary quota focus across Hostd, Desktop, HarmonyOS, and Mobile clients.
 *
 * Security invariant: OAuth access/refresh tokens, credential files, and OS keychain
 * payloads remain 100% local to the host machine. Only masked metadata defined here
 * may cross Relay/RPC boundaries.
 */

import type { AgentQuotaBar } from "./usageContracts.ts";
import { sanitizeAccountLabel } from "./quotaSummary.ts";

/** Providers supporting local host multi-account vaulting and atomic fast switch. */
export const MANAGED_ACCOUNT_PROVIDERS = ["claude", "codex", "google"] as const;
export type ManagedAccountProvider = (typeof MANAGED_ACCOUNT_PROVIDERS)[number];

/** Maximum registered accounts retained per managed provider on one host. */
export const MAX_REGISTERED_ACCOUNTS_PER_PROVIDER = 32;

/** Total hard cap of registered accounts across all providers on one host. */
export const MAX_TOTAL_REGISTERED_ACCOUNTS = 64;

/**
 * Minimum foreground sweep interval (ms) per provider before probing standby
 * accounts again (3 minutes). Prevents idle wakeups and upstream rate-limiting.
 */
export const STANDBY_QUOTA_SWEEP_MIN_INTERVAL_MS = 180_000;

/**
 * Mandatory sequential stagger delay (ms) between consecutive standby account
 * probes within one provider (2 seconds). Prohibits concurrent burst storms.
 */
export const STANDBY_ACCOUNT_STAGGER_MS = 2_000;

/**
 * Minimum circuit-breaker backoff (ms) applied after an upstream HTTP 429
 * response when `Retry-After` is absent or shorter (5 minutes).
 */
export const ACCOUNT_RETRY_AFTER_MIN_MS = 300_000;

/** Deterministic truncated SHA-256 hex length for `accountKey` deduplication. */
export const ACCOUNT_KEY_HEX_LEN = 16;

/** Maximum character length for a user-assigned or derived non-secret account label. */
export const REGISTERED_ACCOUNT_LABEL_MAX_CHARS = 48;

/** Maximum character length for a sanitized non-secret plan badge or status note. */
const ACCOUNT_META_MAX_CHARS = 120;
const ACCOUNT_PLAN_MAX_CHARS = 32;
const ACCOUNT_TOKEN_HEX_MIN_LEN = 32;
const ACCOUNT_TOKEN_B64_MIN_LEN = 24;
const ACCOUNT_TOKEN_MIXED_MIN_LEN = 32;
const ACCOUNT_TOKEN_UNBROKEN_MIN_LEN = 48;

import type { QuotaFocusTier } from "./usageContracts.ts";
export type { QuotaFocusTier } from "./usageContracts.ts";

/** Per-provider policy controlling which quota buckets are treated as primary vs secondary. */
export interface ProviderQuotaFocusPolicy {
  provider: string;
  defaultTier: QuotaFocusTier;
  primaryBucketHint?: string;
  secondaryBucketHint?: string;
}

/**
 * Declarative primary quota focus rules.
 * Google / Antigravity focuses strictly on Gemini buckets as `"primary"` while
 * retaining non-Gemini buckets (e.g. Claude/GPT) as `"secondary"` for optional expansion.
 */
export const PROVIDER_QUOTA_FOCUS_POLICIES: Readonly<Record<string, ProviderQuotaFocusPolicy>> = {
  google: {
    provider: "google",
    defaultTier: "primary",
    primaryBucketHint: "Gemini",
    secondaryBucketHint: "Claude/GPT",
  },
  claude: {
    provider: "claude",
    defaultTier: "primary",
  },
  openai: {
    provider: "openai",
    defaultTier: "primary",
  },
  codex: {
    provider: "codex",
    defaultTier: "primary",
  },
};

export type RegisteredAccountStatus =
  | "ok"
  | "exhausted"
  | "cooldown"
  | "expired"
  | "unprobed"
  | "signed_out"
  | "error";

/**
 * Strictly non-secret account projection transmitted over Relay/RPC and rendered in UI.
 * Never carries OAuth tokens, API keys, keychain blobs, or unmasked email addresses.
 */
export interface RegisteredAccountView {
  /** Local stable slot UUID on the host. */
  id: string;
  provider: ManagedAccountProvider;
  /** Deterministic hashed deduplication key (non-secret). */
  accountKey: string;
  /** Human-readable sanitized label (custom alias or masked email). */
  label: string;
  /** Masked email address (e.g. `al***@example.com`), never plaintext. */
  maskedEmail?: string;
  /** Deterministic truncated SHA-256 of `provider:email:<lower>` for cross-format/cross-host dedup (non-secret). */
  canonicalEmailHash?: string;
  /** Collision-free non-email disambiguator (e.g. `尾号 7k · #8580`), strictly `containsRawEmail === false`. */
  identityHint?: string;
  /** Stable group id shared by duplicate slots representing the same underlying account on one host. */
  duplicateGroupId?: string;
  /** Number of duplicate slots in this account's group (>1 indicates mergeable duplicates). */
  duplicateCount?: number;
  /** Host device ids known to hold a matching `canonicalEmailHash` copy of this account. */
  syncedHostIds?: string[];
  /** Non-secret plan tier label (e.g. `Max`, `Plus`, `Pro`). */
  plan?: string;
  /** True when this slot matches the host's currently active live login. */
  isActive: boolean;
  /** True when a valid local credential snapshot is vaulted on host for atomic switch. */
  switchable: boolean;
  /** Explicit boolean showing whether the local vaulted credential slot file exists on disk. */
  slotAvailable?: boolean;
  /** True when an exhausted/cooldown quota window has passed its reset timestamp. */
  resetElapsed?: boolean;
  status: RegisteredAccountStatus;
  statusNote?: string;
  /** Tightest remaining percentage (0..100) across primary quota windows, when known. */
  primaryRemainPct?: number;
  /** Earliest upcoming reset timestamp (epoch ms) among tracked primary windows, when known. */
  primaryResetAt?: number;
  /** Earliest reset timestamp shortcut matching UI countdown consumers. */
  resetAt?: number;
  /** Explicit HTTP 429 retry-after deadline (epoch ms), strictly separated from quota window resetAt. */
  retryAfterUntilMs?: number;
  /** Non-secret primary quota windows cached for this account. */
  quotaBars?: AgentQuotaBar[];
  /** Primary quota window projection for consumers expecting `primaryQuotaWindows`. */
  primaryQuotaWindows?: AgentQuotaBar[];
  /** Epoch ms when this account was last observed active or updated. */
  lastSeenAt: number;
  /** Epoch ms when quota was last probed for this account. */
  lastProbedAt?: number;
  /** Originating host device id. */
  hostId?: string;
  /** Originating host friendly name. */
  hostName?: string;
}

/** Alias exported for contract readability across hostd, desktop, and mobile modules. */
export type RegisteredAccountSummary = RegisteredAccountView;

export type AccountSwitchErrorCode =
  | "not_found"
  | "already_active"
  | "invalid_snapshot"
  | "signed_out"
  | "swap_failed"
  | "busy"
  | "unsupported"
  | "forbidden";

/** Controls which running provider sessions are restarted/recovered when switching accounts. */
export type AccountSwitchScope =
  | "quota_stuck_only"
  | "stuck_and_idle"
  | "all_provider_agents"
  | "credentials_only";

export interface AccountSwitchManualActionItem {
  reason: string;
  agentKeys?: string[];
  hint?: string;
}

/** Truthful switch effect receipt shared across `accounts.switch` and `accounts.switchAndRecover`. */
export interface AccountSwitchReceiptFields {
  verifiedLiveIdentity?: boolean;
  runningAgentsAffected?: number;
  restartedAgentKeys?: string[];
  stillOnOldAccountKeys?: string[];
  manualActionRequired?: AccountSwitchManualActionItem[];
  keychainAclBlocked?: boolean;
}

export interface AccountSwitchResult extends AccountSwitchReceiptFields {
  ok: boolean;
  provider: ManagedAccountProvider;
  previousAccountId?: string;
  activeAccountId?: string;
  rolledBack: boolean;
  error?: string;
  errorCode?: AccountSwitchErrorCode;
  accounts?: RegisteredAccountView[];
}

export interface AccountsListParams {
  provider?: ManagedAccountProvider;
  /** Explicit user refresh bypasses the 3-minute sweep interval (still obeys 429 Retry-After & cooldown skips). */
  forceRefresh?: boolean;
  /** Set `false` to skip foreground standby probing and return local registry immediately. */
  sweepStandby?: boolean;
}

export interface AccountsListResult {
  accounts: RegisteredAccountView[];
  updatedAt: number;
  hostId?: string;
  hostName?: string;
}

export interface AccountsCaptureParams {
  /** Capture a specific provider, or omit to capture all currently logged-in managed providers. */
  provider?: ManagedAccountProvider;
  /** Optional user-friendly custom alias (sanitized before persisting). */
  label?: string;
}

export interface AccountsCaptureResult {
  captured: RegisteredAccountView[];
  accounts: RegisteredAccountView[];
  updatedAt: number;
}

export interface AccountsSwitchParams {
  provider: ManagedAccountProvider;
  accountId: string;
}

export interface AccountsRemoveParams {
  provider: ManagedAccountProvider;
  accountId: string;
  /** Must be explicitly true to remove the currently active slot from the local vault (does not delete live host login). */
  allowActive?: boolean;
}

export interface AccountsRemoveResult {
  ok: boolean;
  removedId?: string;
  error?: string;
  accounts: RegisteredAccountView[];
}

export interface AccountsRenameParams {
  provider: ManagedAccountProvider;
  accountId: string;
  label: string;
}

export interface AccountsRenameResult {
  ok: boolean;
  account?: RegisteredAccountView;
  accounts: RegisteredAccountView[];
  error?: string;
}

export interface AccountsRenameRpc {
  params: AccountsRenameParams;
  result: AccountsRenameResult;
}

const SECRET_PREFIX_RE =
  /^(?:Bearer\s+|Basic\s+|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{6,}|gh[opurs]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_.-]{8,}|1\/\/[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9_-]{8,})/i;
const INLINE_SECRET_RE =
  /(?:(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]+)?|\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{8,}|gh[opurs]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_.-]{8,}|1\/\/[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9_-]{8,}))/gi;
const EMAIL_RE = /([A-Za-z0-9._%*+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const PURE_HEX_RE = /^[0-9a-fA-F]+$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const URLSAFE_RE = /^[A-Za-z0-9_-]+$/;
const UNBROKEN_ALNUM_RE = /^[A-Za-z0-9_]+$/;
const MASKED_LOCAL_RE = /^[^@]{0,2}\*{3}$/;

function isRandomSecretWord(word: string): boolean {
  if (!word || word.includes("@")) return false;
  if (word.length >= ACCOUNT_TOKEN_HEX_MIN_LEN && PURE_HEX_RE.test(word)) return true;
  if (word.length >= ACCOUNT_TOKEN_B64_MIN_LEN && B64_RE.test(word)) {
    const hasMixed = /[A-Z]/.test(word) && /[a-z]/.test(word) && /[0-9]/.test(word);
    if (word.endsWith("=") || word.includes("+") || (word.includes("/") && hasMixed)) return true;
  }
  if (word.length >= ACCOUNT_TOKEN_UNBROKEN_MIN_LEN && UNBROKEN_ALNUM_RE.test(word)) return true;
  if (
    word.length >= ACCOUNT_TOKEN_MIXED_MIN_LEN &&
    URLSAFE_RE.test(word) &&
    /[A-Z]/.test(word) &&
    /[a-z]/.test(word) &&
    /[0-9]/.test(word)
  ) {
    return true;
  }
  return false;
}

/** Type guard for the three managed multi-account providers (`claude`, `codex`, `google`). */
export function isManagedAccountProvider(raw: unknown): raw is ManagedAccountProvider {
  return raw === "claude" || raw === "codex" || raw === "google";
}

/** Normalizes provider/group aliases (`anthropic`, `openai`, `agy`, `antigravity`, `gemini`) into a managed provider key. */
export function normalizeManagedAccountProvider(raw: unknown): ManagedAccountProvider | null {
  if (typeof raw !== "string") return null;
  const low = raw.trim().toLowerCase();
  if (!low) return null;
  if (low === "claude" || low === "anthropic" || low === "claude-code" || low === "claude-cli") {
    return "claude";
  }
  if (low === "codex" || low === "openai" || low === "openai-codex" || low === "codex-cli") {
    return "codex";
  }
  if (
    low === "google" ||
    low === "agy" ||
    low === "antigravity" ||
    low === "google-antigravity" ||
    low === "gemini" ||
    low === "gemini-cli"
  ) {
    return "google";
  }
  return null;
}

/** Returns a concise Chinese/brand display label for a managed provider. */
export function managedAccountProviderTitle(provider: ManagedAccountProvider): string {
  switch (provider) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex (OpenAI)";
    case "google":
      return "Antigravity (Gemini)";
  }
}

/** Returns true if a string looks like an OAuth token, JWT, API key, or high-entropy credential. */
export function isSecretLikeAccountString(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (SECRET_PREFIX_RE.test(trimmed)) return true;
  INLINE_SECRET_RE.lastIndex = 0;
  if (INLINE_SECRET_RE.test(trimmed)) return true;
  if (!/\s/.test(trimmed) && isRandomSecretWord(trimmed)) return true;
  for (const part of trimmed.split(/\s+/)) {
    if (part.length >= ACCOUNT_TOKEN_B64_MIN_LEN && isRandomSecretWord(part)) {
      return true;
    }
  }
  return false;
}

/** Returns true if a string contains an unmasked email address (local part not masked with `***`). */
export function containsRawEmail(raw: unknown): boolean {
  if (typeof raw !== "string" || !raw.includes("@")) return false;
  EMAIL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMAIL_RE.exec(raw)) !== null) {
    const local = match[1] ?? "";
    if (!MASKED_LOCAL_RE.test(local)) {
      return true;
    }
  }
  return false;
}

/** Sanitizes a user custom label or account identifier: masks emails, rejects secrets, bounds length. */
export function sanitizeRegisteredAccountLabel(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (isSecretLikeAccountString(trimmed)) return undefined;
  if (trimmed.includes("@")) {
    return sanitizeAccountLabel(trimmed);
  }
  const clean = trimmed.replace(/\s+/g, " ").trim();
  if (!clean || isSecretLikeAccountString(clean)) return undefined;
  return clean.slice(0, REGISTERED_ACCOUNT_LABEL_MAX_CHARS);
}

function sanitizeSafeAccountMeta(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let cleaned = trimmed.replace(INLINE_SECRET_RE, "[redacted]");
  cleaned = cleaned.replace(EMAIL_RE, (_m, local: string, domain: string) => {
    const masked = sanitizeAccountLabel(`${local}@${domain}`);
    return masked ?? "***";
  });
  cleaned = cleaned.replace(/[A-Za-z0-9+/=_-]{24,}/g, (token) =>
    isRandomSecretWord(token) ? "[redacted]" : token,
  );
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
}

function sanitizeAccountQuotaBar(bar: AgentQuotaBar): AgentQuotaBar {
  const safeAccount = sanitizeAccountLabel(bar.account);
  const safeNote = sanitizeSafeAccountMeta(bar.note, ACCOUNT_META_MAX_CHARS);
  const safeLabel = sanitizeSafeAccountMeta(bar.label, ACCOUNT_META_MAX_CHARS) ?? "窗口额度";
  const usedPct =
    typeof bar.usedPct === "number" && Number.isFinite(bar.usedPct)
      ? Math.max(0, Math.min(100, Math.round(bar.usedPct * 10) / 10))
      : 0;
  return {
    provider: bar.provider.trim(),
    label: safeLabel,
    usedPct,
    ...(safeAccount ? { account: safeAccount } : {}),
    ...(typeof bar.resetAt === "number" && Number.isFinite(bar.resetAt) && bar.resetAt > 0
      ? { resetAt: bar.resetAt }
      : {}),
    ...(safeNote ? { note: safeNote } : {}),
    ...(typeof bar.windowMinutes === "number" &&
    Number.isFinite(bar.windowMinutes) &&
    bar.windowMinutes > 0
      ? { windowMinutes: bar.windowMinutes }
      : {}),
    ...(typeof bar.source === "string" && bar.source.trim() ? { source: bar.source.trim() } : {}),
    ...(bar.focusTier === "primary" || bar.focusTier === "secondary"
      ? { focusTier: bar.focusTier }
      : {}),
    ...(typeof bar.originProvider === "string" && bar.originProvider.trim()
      ? { originProvider: bar.originProvider.trim() }
      : {}),
    ...(bar.stale ? { stale: true } : {}),
    ...(typeof bar.hostId === "string" && bar.hostId.trim() ? { hostId: bar.hostId.trim() } : {}),
    ...(typeof bar.hostName === "string" && bar.hostName.trim()
      ? { hostName: bar.hostName.trim() }
      : {}),
  };
}

/**
 * Strips any secret-like tokens or raw unmasked emails from a `RegisteredAccountView`
 * before it leaves Hostd over Relay/RPC.
 */
export function sanitizeRegisteredAccountView(view: RegisteredAccountView): RegisteredAccountView {
  const maskedEmail = sanitizeAccountLabel(view.maskedEmail);
  const safeLabel =
    sanitizeRegisteredAccountLabel(view.label) ??
    maskedEmail ??
    `${managedAccountProviderTitle(view.provider)} 账号`;
  const plan = sanitizeSafeAccountMeta(view.plan, ACCOUNT_PLAN_MAX_CHARS);
  const statusNote = sanitizeSafeAccountMeta(view.statusNote, ACCOUNT_META_MAX_CHARS);
  const primaryRemainPct =
    typeof view.primaryRemainPct === "number" && Number.isFinite(view.primaryRemainPct)
      ? Math.max(0, Math.min(100, Math.round(view.primaryRemainPct * 10) / 10))
      : undefined;
  const primaryResetAt =
    typeof view.primaryResetAt === "number" &&
    Number.isFinite(view.primaryResetAt) &&
    view.primaryResetAt > 0
      ? view.primaryResetAt
      : typeof view.resetAt === "number" && Number.isFinite(view.resetAt) && view.resetAt > 0
        ? view.resetAt
        : undefined;
  const rawBars = Array.isArray(view.quotaBars)
    ? view.quotaBars
    : Array.isArray(view.primaryQuotaWindows)
      ? view.primaryQuotaWindows
      : undefined;
  const sanitizedBars = rawBars ? rawBars.map(sanitizeAccountQuotaBar) : undefined;
  const hostId = typeof view.hostId === "string" && view.hostId.trim() ? view.hostId.trim() : undefined;
  const hostName =
    typeof view.hostName === "string" && view.hostName.trim() ? view.hostName.trim() : undefined;
  const canonicalEmailHash =
    typeof view.canonicalEmailHash === "string" && /^[0-9a-f]{8,32}$/i.test(view.canonicalEmailHash.trim())
      ? view.canonicalEmailHash.trim().toLowerCase()
      : undefined;
  const identityHint = sanitizeSafeAccountMeta(view.identityHint, ACCOUNT_PLAN_MAX_CHARS);
  const duplicateGroupId =
    typeof view.duplicateGroupId === "string" && view.duplicateGroupId.trim()
      ? sanitizeSafeAccountMeta(view.duplicateGroupId, ACCOUNT_PLAN_MAX_CHARS)
      : undefined;
  const duplicateCount =
    typeof view.duplicateCount === "number" && Number.isInteger(view.duplicateCount) && view.duplicateCount >= 1
      ? Math.min(view.duplicateCount, MAX_TOTAL_REGISTERED_ACCOUNTS)
      : undefined;
  const syncedHostIds = Array.isArray(view.syncedHostIds)
    ? [...new Set(
        view.syncedHostIds
          .filter((h): h is string => typeof h === "string")
          .map((h) => h.trim())
          .filter((h) => Boolean(h) && !containsRawEmail(h) && !isSecretLikeAccountString(h)),
      )].slice(0, 32)
    : undefined;

  return {
    id: view.id,
    provider: view.provider,
    accountKey: view.accountKey.slice(0, ACCOUNT_KEY_HEX_LEN * 2),
    label: safeLabel,
    ...(maskedEmail ? { maskedEmail } : {}),
    ...(canonicalEmailHash ? { canonicalEmailHash } : {}),
    ...(identityHint ? { identityHint } : {}),
    ...(duplicateGroupId ? { duplicateGroupId } : {}),
    ...(duplicateCount !== undefined ? { duplicateCount } : {}),
    ...(syncedHostIds && syncedHostIds.length > 0 ? { syncedHostIds } : {}),
    ...(plan ? { plan } : {}),
    isActive: Boolean(view.isActive),
    switchable: Boolean(view.switchable),
    ...(view.slotAvailable !== undefined ? { slotAvailable: Boolean(view.slotAvailable) } : {}),
    ...(view.resetElapsed ? { resetElapsed: true } : {}),
    status: view.status,
    ...(statusNote ? { statusNote } : {}),
    ...(primaryRemainPct !== undefined ? { primaryRemainPct } : {}),
    ...(primaryResetAt !== undefined ? { primaryResetAt, resetAt: primaryResetAt } : {}),
    ...(typeof view.retryAfterUntilMs === "number" && Number.isFinite(view.retryAfterUntilMs) && view.retryAfterUntilMs > 0
      ? { retryAfterUntilMs: view.retryAfterUntilMs }
      : {}),
    ...(sanitizedBars ? { quotaBars: sanitizedBars, primaryQuotaWindows: sanitizedBars } : {}),
    lastSeenAt: Number.isFinite(view.lastSeenAt) && view.lastSeenAt > 0 ? view.lastSeenAt : 0,
    ...(typeof view.lastProbedAt === "number" &&
    Number.isFinite(view.lastProbedAt) &&
    view.lastProbedAt > 0
      ? { lastProbedAt: view.lastProbedAt }
      : {}),
    ...(hostId ? { hostId } : {}),
    ...(hostName ? { hostName } : {}),
  };
}

/**
 * Validates that a `RegisteredAccountView` (or serialized RPC object) contains zero
 * secret-shaped tokens, zero forbidden secret keys, and zero raw unmasked email addresses.
 */
export function assertZeroSecretRegisteredAccountView(view: unknown): {
  ok: boolean;
  violations: string[];
} {
  const violations: string[] = [];
  const FORBIDDEN_KEYS = new Set([
    "access_token",
    "accessToken",
    "refresh_token",
    "refreshToken",
    "id_token",
    "idToken",
    "api_key",
    "apiKey",
    "credentials",
    "rawJson",
    "secret",
    "password",
    "token",
  ]);

  const walk = (node: unknown, path: string): void => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      if (isSecretLikeAccountString(node)) {
        violations.push(`${path}: secret-like token detected`);
      }
      if (containsRawEmail(node)) {
        violations.push(`${path}: unmasked raw email detected`);
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${path}[${idx}]`));
      return;
    }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(k)) {
          violations.push(`${path}.${k}: forbidden secret field present`);
        }
        walk(v, `${path}.${k}`);
      }
    }
  };

  walk(view, "account");
  return { ok: violations.length === 0, violations };
}

/**
 * Deterministic gate deciding whether a standby account should skip its upstream
 * quota probe (e.g. exhausted with future `primaryResetAt` -> local countdown only,
 * active `429 Retry-After` window, `signed_out`, or rejected credential hash).
 */
export function shouldSkipStandbyQuotaProbe(
  account: Pick<RegisteredAccountView, "primaryRemainPct" | "primaryResetAt" | "status">,
  nowMs: number,
  opts?: { retryAfterUntilMs?: number; credHash?: string; rejectedCredHash?: string },
): {
  skip: boolean;
  reason?: "cooldown_local_countdown" | "retry_after" | "signed_out" | "rejected_cred_hash";
} {
  if (account.status === "signed_out") {
    return { skip: true, reason: "signed_out" };
  }
  if (opts?.credHash && opts?.rejectedCredHash && opts.credHash === opts.rejectedCredHash) {
    return { skip: true, reason: "rejected_cred_hash" };
  }
  if (
    typeof opts?.retryAfterUntilMs === "number" &&
    Number.isFinite(opts.retryAfterUntilMs) &&
    nowMs < opts.retryAfterUntilMs
  ) {
    return { skip: true, reason: "retry_after" };
  }
  if (
    account.primaryRemainPct === 0 &&
    typeof account.primaryResetAt === "number" &&
    Number.isFinite(account.primaryResetAt) &&
    nowMs < account.primaryResetAt
  ) {
    return { skip: true, reason: "cooldown_local_countdown" };
  }
  return { skip: false };
}
