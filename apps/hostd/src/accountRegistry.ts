/**
 * Local host multi-account vault, atomic fast-switch engine, and foreground-gated
 * standby quota tracker for managed OAuth CLI providers (`claude`, `codex`, `google`).
 *
 * Security & durability invariants:
 * - Vault directories use mode `0o700`; all metadata, credential snapshots, and
 *   `.stranded` crash-recovery backups use mode `0o600` written via same-dir `.tmp` +
 *   `fsync` + atomic `rename`.
 * - Raw tokens, credential files, and plaintext emails NEVER leave this module;
 *   every RPC view passes through `sanitizeRegisteredAccountView()`.
 * - macOS Keychain writes pipe commands via `security -i` stdin so tokens never
 *   appear in process `argv` (`ps`).
 * - Zero idle background timers: standby quota sweeps run strictly on-demand when
 *   an online foreground client queries `accounts.list`, with 3-minute per-provider
 *   gating, 2-second sequential staggering, cooldown local countdown skipping,
 *   429 `Retry-After` backoff, 401/403 credential-hash circuit breakers, and
 *   generation-based cancellation on switch/remove.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import {
  ACCOUNT_RETRY_AFTER_MIN_MS,
  MANAGED_ACCOUNT_PROVIDERS,
  MAX_REGISTERED_ACCOUNTS_PER_PROVIDER,
  MAX_TOTAL_REGISTERED_ACCOUNTS,
  STANDBY_ACCOUNT_STAGGER_MS,
  STANDBY_QUOTA_SWEEP_MIN_INTERVAL_MS,
  isPrimaryQuotaBar,
  sanitizeAccountLabel,
  sanitizeRegisteredAccountLabel,
  sanitizeRegisteredAccountView,
  shouldSkipStandbyQuotaProbe,
  type AccountRecoveryCandidate,
  type AccountsDedupResult,
  type AccountsRenameResult,
  type AccountSwitchResult,
  type AgentQuotaBar,
  type ManagedAccountProvider,
  type RegisteredAccountStatus,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  CLAUDE_JSON_OAUTH_SIBLING_KEY,
  KeychainAclError,
  applyClaudeSnapshotBidirectional,
  atomicWritePrivateVaultFile as atomicWritePrivateFile,
  createDefaultMacosKeychainBridge,
  ensurePrivateVaultDir as ensurePrivateDir,
  escapeSecurityInteractiveArg,
  extractJwtIdentityFields as extractJwtIdentity,
  isKeychainAclErrorMessage,
  parseMaybeHexKeychainJson,
  readClaudeJsonOAuthAccount,
  readSmallCredentialFileUtf8 as readSmallFileUtf8,
  verifyPostSwitchLiveIdentity,
  type AgyLoginStatusExecFn,
  type CodexDaemonInfo,
  type KeychainReadOutcome,
} from "./accountSwitchAdapter.ts";
export { escapeSecurityInteractiveArg };
import {
  applyAntigravitySnapshotToLive,
  probeAntigravityStandbyQuota,
  readLiveAntigravityCredential,
  type AgyProbeExecImpl,
  type AgySnapshotPayload,
} from "./accountVaultAgy.ts";
import {
  backfillRegistryCanonicalMetadata,
  computeDuplicateAnnotations,
  dedupProviderRegistryLocked,
  deriveCanonicalAccountKey,
  deriveNonEmailIdentityHint,
  extractIdentityFromSlotSnapshot,
  findMatchingVaultRecord,
  safeCanonicalEmailHash,
  type DuplicateAnnotation,
} from "./accountVaultDedup.ts";
import {
  fetchClaudeOAuthQuotasForStandby,
  fetchCodexWhamQuotasForStandby,
  parseAgyUsageJson,
  resolveQuotaCliCandidates,
  type StandbyQuotaProbeHttpResult,
} from "./usage.ts";

const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
const HTTP_STATUS_TOO_MANY_REQUESTS = 429;
const HTTP_STATUS_UNAUTHORIZED = 401;
const HTTP_STATUS_FORBIDDEN = 403;
const REGISTRY_SCHEMA_VERSION = 1;
const PCT_MAX = 100;
/** In-memory `listAccounts()` SWR fresh window (ms): instant `<1ms` response without touching disk/probes. */
const ACCOUNT_LIST_SWR_FRESH_MS = 30_000;
/** Bounded foreground settle budget (ms) for stale SWR revalidation before returning cached snapshot immediately. */
const ACCOUNT_LIST_SWR_SETTLE_MS = 10;

export type CodexAuthState = "present" | "incomplete" | "no-credential" | "missing" | "unreadable";

export interface AccountKeychainBridge {
  read(service: string, account?: string): Promise<string | null>;
  write(service: string, account: string, secret: string): Promise<void>;
  readWithStatus?(service: string, account?: string): Promise<KeychainReadOutcome>;
}

export type StandbyProbeFn = (ctx: {
  provider: ManagedAccountProvider;
  accountId: string;
  maskedEmail?: string;
  accessToken?: string;
  upstreamAccountId?: string;
  snapshot?: CredentialSnapshotPayload;
  signal: AbortSignal;
}) => Promise<StandbyQuotaProbeHttpResult>;

export interface AccountRegistryOptions {
  vaultRoot: string;
  homeDir?: string;
  codexHome?: string;
  claudeHome?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  keychain?: AccountKeychainBridge;
  probeStandby?: StandbyProbeFn;
  agyCliBins?: () => string[];
  agyProbeExec?: AgyProbeExecImpl;
  verifyAgyStatusExec?: AgyLoginStatusExecFn;
  detectCodexDaemons?: () => Promise<CodexDaemonInfo[]>;
  restartCodexDaemon?: (pids: readonly number[]) => Promise<{ restarted: boolean; signaledPids: number[]; error?: string }>;
  onProviderSwitched?: (provider: ManagedAccountProvider) => void;
  /** Optional hook invoked right before live credential commit (used for fault-injection rollback tests). */
  onBeforeSwapCommit?: (provider: ManagedAccountProvider, targetAccountId: string) => void;
  hostId?: () => string | undefined;
  hostName?: () => string | undefined;
}

interface CredentialSnapshotPayload {
  schemaVersion: 1;
  provider: ManagedAccountProvider;
  storageKind: "file" | "keychain" | "bundle";
  /** Primary file relative/target path hint (e.g. `auth.json`, `.credentials.json`, or token path). */
  targetPath?: string;
  /** Keychain account name when `storageKind === "keychain"`. */
  keychainAccount?: string;
  /** Raw credential contents (strictly local inside 0o700/0o600 vault). */
  rawContent: string;
  /** Optional sibling token files captured alongside primary file (e.g. unified Antigravity files). */
  siblings?: Record<string, string>;
  capturedAt: number;
}

interface ExtractedCredentialInfo {
  provider: ManagedAccountProvider;
  accountKey: string;
  credHash: string;
  canonicalEmailHash?: string;
  maskedEmail?: string;
  plan?: string;
  upstreamAccountId?: string;
  accessToken?: string;
  snapshot: CredentialSnapshotPayload;
}

interface StoredAccountRecord {
  id: string;
  provider: ManagedAccountProvider;
  accountKey: string;
  canonicalEmailHash?: string;
  identityHint?: string;
  upstreamAccountId?: string;
  label: string;
  maskedEmail?: string;
  plan?: string;
  status: RegisteredAccountStatus;
  statusNote?: string;
  primaryRemainPct?: number;
  primaryResetAt?: number;
  quotaBars?: AgentQuotaBar[];
  lastSeenAt: number;
  lastProbedAt?: number;
  credHash: string;
  rejectedCredHash?: string;
  retryAfterUntilMs?: number;
}

interface ProviderRegistryFile {
  schemaVersion: 1;
  provider: ManagedAccountProvider;
  activeAccountId?: string;
  accounts: StoredAccountRecord[];
  updatedAt: number;
}

interface StrandedBackupFile {
  schemaVersion: 1;
  provider: ManagedAccountProvider;
  createdAt: number;
  previousSnapshot: CredentialSnapshotPayload | null;
  liveTargetPath?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed || undefined;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Validates Codex `auth.json` payload structure without leaking secret fields. */
export function validateCodexAuthContent(raw: string | null): CodexAuthState {
  if (raw === null) return "missing";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "unreadable";
  }
  if (!isRecord(parsed)) return "unreadable";
  const authMode = nonEmptyString(parsed.auth_mode)?.toLowerCase();
  if (authMode === "api_key" || authMode === "apikey") {
    return "no-credential";
  }
  const tokens = isRecord(parsed.tokens) ? parsed.tokens : null;
  if (!tokens) return "no-credential";
  const accessToken = nonEmptyString(tokens.access_token ?? tokens.accessToken);
  const idToken = nonEmptyString(tokens.id_token ?? tokens.idToken);
  if (!accessToken && !idToken) return "incomplete";
  return "present";
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function computePrimaryQuotaMetrics(bars: readonly AgentQuotaBar[]): {
  primaryBars: AgentQuotaBar[];
  primaryRemainPct?: number;
  primaryResetAt?: number;
  status: RegisteredAccountStatus;
} {
  const primaryBars = bars.filter(isPrimaryQuotaBar);
  if (primaryBars.length === 0) {
    return { primaryBars: [], status: "unprobed" };
  }
  let minRemain = PCT_MAX;
  let earliestReset: number | undefined;
  let exhaustedReset: number | undefined;

  for (const bar of primaryBars) {
    const remain = Math.max(0, Math.min(PCT_MAX, Math.round((PCT_MAX - bar.usedPct) * 10) / 10));
    if (remain < minRemain) minRemain = remain;
    if (typeof bar.resetAt === "number" && Number.isFinite(bar.resetAt) && bar.resetAt > 0) {
      if (earliestReset === undefined || bar.resetAt < earliestReset) {
        earliestReset = bar.resetAt;
      }
      if (remain <= 0 && (exhaustedReset === undefined || bar.resetAt < exhaustedReset)) {
        exhaustedReset = bar.resetAt;
      }
    }
  }

  const primaryResetAt = exhaustedReset ?? earliestReset;
  const status: RegisteredAccountStatus =
    minRemain <= 0 ? (primaryResetAt !== undefined ? "cooldown" : "exhausted") : "ok";

  return {
    primaryBars,
    primaryRemainPct: minRemain,
    ...(primaryResetAt !== undefined ? { primaryResetAt } : {}),
    status,
  };
}

export class AccountRegistryManager {
  private readonly vaultRoot: string;
  private readonly homeDir: string;
  private readonly codexHome: string;
  private readonly claudeHome: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly keychain: AccountKeychainBridge;
  private readonly probeStandbyFn: StandbyProbeFn;
  private readonly agyCliBins?: () => string[];
  private readonly agyProbeExec?: AgyProbeExecImpl;
  private readonly verifyAgyStatusExec?: AgyLoginStatusExecFn;
  private readonly detectCodexDaemons?: () => Promise<CodexDaemonInfo[]>;
  private readonly restartCodexDaemon?: (pids: readonly number[]) => Promise<{ restarted: boolean; signaledPids: number[]; error?: string }>;
  private readonly onProviderSwitched?: (provider: ManagedAccountProvider) => void;
  private lastClaudeKeychainAclBlocked = false;
  private readonly onBeforeSwapCommit?: (provider: ManagedAccountProvider, targetAccountId: string) => void;
  private readonly hostIdProvider?: () => string | undefined;
  private readonly hostNameProvider?: () => string | undefined;

  private readonly providerLocks = new Map<ManagedAccountProvider, Promise<void>>();
  private readonly lastSweepAtMs = new Map<ManagedAccountProvider, number>();
  private readonly standbyGeneration = new Map<ManagedAccountProvider, number>();
  private readonly standbyInFlight = new Map<
    ManagedAccountProvider,
    { controller: AbortController; promise: Promise<void> }
  >();
  private readonly standbyBgTimers = new Map<ManagedAccountProvider, ReturnType<typeof setTimeout>>();
  private readonly listCache = new Map<ManagedAccountProvider, { views: RegisteredAccountView[]; cachedAt: number }>();
  private readonly listRefreshInFlight = new Map<string, Promise<RegisteredAccountView[]>>();
  private readonly listCacheVersion = new Map<ManagedAccountProvider, number>();
  private providerSweepCursor = 0;
  private readonly recoveredProviders = new Set<ManagedAccountProvider>();

  constructor(opts: AccountRegistryOptions) {
    this.vaultRoot = opts.vaultRoot;
    this.homeDir = opts.homeDir ?? homedir();
    this.env = opts.env ?? process.env;
    this.codexHome = opts.codexHome ?? (this.env.CODEX_HOME?.trim() || join(this.homeDir, ".codex"));
    this.claudeHome =
      opts.claudeHome ?? (this.env.CLAUDE_CONFIG_DIR?.trim() || join(this.homeDir, ".claude"));
    this.platform = opts.platform ?? process.platform;
    this.now = opts.now ?? (() => Date.now());
    this.sleepFn = opts.sleep ?? defaultAbortableSleep;
    this.keychain = opts.keychain ?? createDefaultMacosKeychainBridge();
    this.probeStandbyFn = opts.probeStandby ?? this.defaultStandbyProbe.bind(this);
    this.agyCliBins = opts.agyCliBins;
    this.agyProbeExec = opts.agyProbeExec;
    this.verifyAgyStatusExec = opts.verifyAgyStatusExec;
    this.detectCodexDaemons = opts.detectCodexDaemons;
    this.restartCodexDaemon = opts.restartCodexDaemon;
    this.onProviderSwitched = opts.onProviderSwitched;
    this.onBeforeSwapCommit = opts.onBeforeSwapCommit;
    this.hostIdProvider = opts.hostId;
    this.hostNameProvider = opts.hostName;
  }

  private providerDir(provider: ManagedAccountProvider): string {
    return join(this.vaultRoot, provider);
  }

  private slotsDir(provider: ManagedAccountProvider): string {
    return join(this.providerDir(provider), "slots");
  }

  private registryPath(provider: ManagedAccountProvider): string {
    return join(this.providerDir(provider), "registry.json");
  }

  private slotPath(provider: ManagedAccountProvider, id: string): string {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "");
    return join(this.slotsDir(provider), `${safeId}.cred.json`);
  }

  private strandedPath(provider: ManagedAccountProvider): string {
    return join(this.providerDir(provider), `.stranded.${provider}.json`);
  }

  private ensureProviderDirs(provider: ManagedAccountProvider): void {
    ensurePrivateDir(this.vaultRoot);
    ensurePrivateDir(this.providerDir(provider));
    ensurePrivateDir(this.slotsDir(provider));
  }

  private async withProviderLock<T>(
    provider: ManagedAccountProvider,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.providerLocks.get(provider) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this.providerLocks.set(provider, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.providerLocks.get(provider) === tail) {
        this.providerLocks.delete(provider);
      }
    }
  }

  private bumpStandbyGeneration(provider: ManagedAccountProvider): number {
    const next = (this.standbyGeneration.get(provider) ?? 0) + 1;
    this.standbyGeneration.set(provider, next);
    const bgTimer = this.standbyBgTimers?.get(provider);
    if (bgTimer) { clearTimeout(bgTimer); this.standbyBgTimers.delete(provider); }
    const active = this.standbyInFlight.get(provider);
    if (active) {
      active.controller.abort();
      this.standbyInFlight.delete(provider);
    }
    return next;
  }

  private invalidateListCache(provider?: ManagedAccountProvider): void {
    const targets: readonly ManagedAccountProvider[] = provider ? [provider] : MANAGED_ACCOUNT_PROVIDERS;
    for (const p of targets) {
      this.listCacheVersion.set(p, (this.listCacheVersion.get(p) ?? 0) + 1);
      this.listCache.delete(p);
    }
  }

  /** Cancels any active or queued standby sweeps (safe to call on host shutdown). */
  stop(): void {
    for (const p of MANAGED_ACCOUNT_PROVIDERS) this.bumpStandbyGeneration(p);
    this.invalidateListCache();
    this.listRefreshInFlight.clear();
  }

  private loadRegistry(provider: ManagedAccountProvider): ProviderRegistryFile {
    const raw = readSmallFileUtf8(this.registryPath(provider));
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed) && Array.isArray(parsed.accounts)) {
          return {
            schemaVersion: REGISTRY_SCHEMA_VERSION,
            provider,
            ...(typeof parsed.activeAccountId === "string" && parsed.activeAccountId
              ? { activeAccountId: parsed.activeAccountId }
              : {}),
            accounts: parsed.accounts as StoredAccountRecord[],
            updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
          };
        }
      } catch {
        // Corrupt registry falls back cleanly to empty state; slots remain on disk for re-capture.
      }
    }
    return {
      schemaVersion: REGISTRY_SCHEMA_VERSION,
      provider,
      accounts: [],
      updatedAt: 0,
    };
  }

  private saveRegistry(reg: ProviderRegistryFile): void {
    this.ensureProviderDirs(reg.provider);
    reg.updatedAt = this.now();
    atomicWritePrivateFile(this.registryPath(reg.provider), JSON.stringify(reg, null, 2));
  }

  private readSlot(provider: ManagedAccountProvider, id: string): CredentialSnapshotPayload | null {
    const raw = readSmallFileUtf8(this.slotPath(provider, id));
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        isRecord(parsed) &&
        parsed.provider === provider &&
        typeof parsed.rawContent === "string" &&
        parsed.rawContent.trim().length > 0 &&
        (parsed.storageKind === "file" ||
          parsed.storageKind === "keychain" ||
          parsed.storageKind === "bundle")
      ) {
        return parsed as unknown as CredentialSnapshotPayload;
      }
    } catch {
      return null;
    }
    return null;
  }

  private writeSlot(provider: ManagedAccountProvider, id: string, snap: CredentialSnapshotPayload): void {
    this.ensureProviderDirs(provider);
    atomicWritePrivateFile(this.slotPath(provider, id), JSON.stringify(snap));
  }

  private totalRegisteredCount(): number {
    let total = 0;
    for (const p of MANAGED_ACCOUNT_PROVIDERS) {
      total += this.loadRegistry(p).accounts.length;
    }
    return total;
  }

  private currentOsUsername(): string {
    try {
      return userInfo().username || this.env.USER || "user";
    } catch {
      return this.env.USER || "user";
    }
  }

  /** Recovers a `.stranded.<provider>.json` backup if a previous switch crashed mid-swap. */
  async recoverStrandedIfNeeded(provider: ManagedAccountProvider): Promise<boolean> {
    if (this.recoveredProviders.has(provider)) return false;
    this.recoveredProviders.add(provider);
    const sp = this.strandedPath(provider);
    const raw = readSmallFileUtf8(sp);
    if (!raw) return false;

    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.provider !== provider) {
        unlinkSync(sp);
        return false;
      }
      const backup = parsed as unknown as StrandedBackupFile;
      const liveNow = await this.readLiveCredential(provider);
      if (!liveNow && backup.previousSnapshot) {
        await this.applySnapshotToLive(provider, backup.previousSnapshot);
        unlinkSync(sp);
        return true;
      }
      unlinkSync(sp);
      return false;
    } catch {
      return false;
    }
  }

  private async readLiveCredential(
    provider: ManagedAccountProvider,
  ): Promise<ExtractedCredentialInfo | null> {
    const nowMs = this.now();
    if (provider === "codex") {
      const targetPath = join(this.codexHome, "auth.json");
      const raw = readSmallFileUtf8(targetPath);
      if (validateCodexAuthContent(raw) !== "present" || !raw) return null;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const tokens = parsed.tokens as Record<string, unknown>;
      const accessToken = nonEmptyString(tokens.access_token ?? tokens.accessToken);
      const idToken = nonEmptyString(tokens.id_token ?? tokens.idToken);
      const idJwt = extractJwtIdentity(idToken);
      const accJwt = extractJwtIdentity(accessToken);
      const upstreamId =
        nonEmptyString(tokens.account_id ?? tokens.accountId ?? parsed.account_id) ??
        idJwt.upstreamId ??
        accJwt.upstreamId;
      const rawEmail =
        idJwt.rawEmail ??
        accJwt.rawEmail ??
        nonEmptyString(parsed.email ?? tokens.email ?? parsed.account);
      const maskedEmail = sanitizeAccountLabel(rawEmail);
      const plan =
        idJwt.plan ?? accJwt.plan ?? nonEmptyString(parsed.plan_type ?? parsed.plan);
      const credHash = sha256Hex(raw);
      const canonicalEmailHash = safeCanonicalEmailHash("codex", rawEmail);
      const accountKey = deriveCanonicalAccountKey("codex", {
        upstreamId,
        rawEmail,
        normalizedPayload: raw,
      });
      return {
        provider: "codex",
        accountKey,
        credHash,
        ...(canonicalEmailHash ? { canonicalEmailHash } : {}),
        ...(maskedEmail ? { maskedEmail } : {}),
        ...(plan ? { plan } : {}),
        ...(upstreamId ? { upstreamAccountId: upstreamId } : {}),
        ...(accessToken ? { accessToken } : {}),
        snapshot: {
          schemaVersion: REGISTRY_SCHEMA_VERSION,
          provider: "codex",
          storageKind: "file",
          targetPath,
          rawContent: raw,
          capturedAt: nowMs,
        },
      };
    }

    if (provider === "claude") {
      const targetPath = join(this.claudeHome, ".credentials.json");
      let decoded: { text: string; parsed: Record<string, unknown> } | null = null;
      let storageKind: "file" | "keychain" = "file";
      let keychainAccount: string | undefined;
      this.lastClaudeKeychainAclBlocked = false;

      // On macOS, Claude Code reads macOS Keychain first; check Keychain before stale `.credentials.json`.
      if (this.platform === "darwin") {
        const kcRes: KeychainReadOutcome = this.keychain.readWithStatus
          ? await this.keychain.readWithStatus(CLAUDE_KEYCHAIN_SERVICE)
          : await this.keychain.read(CLAUDE_KEYCHAIN_SERVICE).then((v): KeychainReadOutcome => (v ? { ok: true, value: v } : { ok: false, notFound: true }));
        if (kcRes.aclBlocked) this.lastClaudeKeychainAclBlocked = true;
        if (kcRes.ok && kcRes.value) {
          decoded = parseMaybeHexKeychainJson(kcRes.value);
          if (decoded) {
            storageKind = "keychain";
            keychainAccount = this.currentOsUsername();
          }
        }
      }
      if (!decoded && !this.lastClaudeKeychainAclBlocked) {
        const fileRaw = readSmallFileUtf8(targetPath);
        if (fileRaw) decoded = parseMaybeHexKeychainJson(fileRaw);
      }
      if (!decoded) return null;

      const oauthObj = isRecord(decoded.parsed.claudeAiOauth) ? decoded.parsed.claudeAiOauth : decoded.parsed;
      const accessToken = nonEmptyString(oauthObj.accessToken ?? oauthObj.access_token);
      const refreshToken = nonEmptyString(oauthObj.refreshToken ?? oauthObj.refresh_token);
      if (!accessToken && !refreshToken) return null;

      const claudeJsonOauth = readClaudeJsonOAuthAccount(this.homeDir);
      const jwt = extractJwtIdentity(accessToken ?? oauthObj.idToken ?? oauthObj.id_token);
      const upstreamId =
        nonEmptyString(claudeJsonOauth?.accountUuid ?? claudeJsonOauth?.organizationUuid) ??
        nonEmptyString(oauthObj.accountUuid ?? oauthObj.account_uuid ?? oauthObj.organizationUuid ?? oauthObj.organization_uuid ?? decoded.parsed.accountUuid ?? decoded.parsed.account_uuid) ??
        jwt.upstreamId;
      const rawEmail =
        nonEmptyString(claudeJsonOauth?.emailAddress ?? claudeJsonOauth?.email) ??
        nonEmptyString(oauthObj.email ?? oauthObj.emailAddress ?? decoded.parsed.email ?? decoded.parsed.emailAddress) ??
        jwt.rawEmail;
      const maskedEmail = sanitizeAccountLabel(rawEmail);
      const plan =
        nonEmptyString(oauthObj.subscriptionType ?? oauthObj.subscription_type ?? oauthObj.rateLimitTier ?? oauthObj.plan) ??
        nonEmptyString(claudeJsonOauth?.billingType ?? claudeJsonOauth?.seatTier ?? claudeJsonOauth?.userRateLimitTier) ??
        jwt.plan;
      const siblings = claudeJsonOauth ? { [CLAUDE_JSON_OAUTH_SIBLING_KEY]: JSON.stringify(claudeJsonOauth) } : undefined;
      const credHash = sha256Hex(siblings ? `${decoded.text}|${siblings[CLAUDE_JSON_OAUTH_SIBLING_KEY]}` : decoded.text);
      const canonicalEmailHash = safeCanonicalEmailHash("claude", rawEmail);
      const accountKey = deriveCanonicalAccountKey("claude", {
        upstreamId,
        rawEmail,
        normalizedPayload: decoded.text,
      });

      return {
        provider: "claude",
        accountKey,
        credHash,
        ...(canonicalEmailHash ? { canonicalEmailHash } : {}),
        ...(maskedEmail ? { maskedEmail } : {}),
        ...(plan ? { plan } : {}),
        ...(upstreamId ? { upstreamAccountId: upstreamId } : {}),
        ...(accessToken ? { accessToken } : {}),
        snapshot: {
          schemaVersion: REGISTRY_SCHEMA_VERSION,
          provider: "claude",
          storageKind,
          ...(storageKind === "file" ? { targetPath } : { keychainAccount }),
          rawContent: decoded.text,
          ...(siblings ? { siblings } : {}),
          capturedAt: nowMs,
        },
      };
    }

    // provider === "google" (Antigravity `-unified`-first bundle, email-first canonical keying)
    return readLiveAntigravityCredential(this.homeDir, nowMs);
  }

  private validateSnapshotPayload(
    provider: ManagedAccountProvider,
    snap: CredentialSnapshotPayload | null,
  ): { ok: boolean; reason?: string } {
    if (!snap || !snap.rawContent.trim()) {
      return { ok: false, reason: "账号本地凭据快照不存在或为空" };
    }
    if (provider === "codex") {
      const state = validateCodexAuthContent(snap.rawContent);
      if (state !== "present") {
        return { ok: false, reason: `Codex 凭据快照不完整（${state}）` };
      }
      return { ok: true };
    }
    if (provider === "claude") {
      const decoded = parseMaybeHexKeychainJson(snap.rawContent);
      if (!decoded) return { ok: false, reason: "Claude 凭据快照 JSON 已损坏" };
      const oauthObj = isRecord(decoded.parsed.claudeAiOauth)
        ? decoded.parsed.claudeAiOauth
        : decoded.parsed;
      if (
        !nonEmptyString(oauthObj.accessToken ?? oauthObj.access_token) &&
        !nonEmptyString(oauthObj.refreshToken ?? oauthObj.refresh_token)
      ) {
        return { ok: false, reason: "Claude 凭据快照缺少 OAuth 令牌" };
      }
      return { ok: true };
    }
    // google / antigravity allows JSON or non-empty opaque token string
    return { ok: true };
  }

  private switchAdapterEnv() {
    return {
      homeDir: this.homeDir,
      codexHome: this.codexHome,
      claudeHome: this.claudeHome,
      platform: this.platform,
      env: this.env,
      keychain: this.keychain,
      currentOsUsername: () => this.currentOsUsername(),
      atomicWrite: atomicWritePrivateFile,
      resolveAgyCliBins: () => (this.agyCliBins ? this.agyCliBins() : resolveQuotaCliCandidates("agy")),
      ...(this.verifyAgyStatusExec ? { verifyAgyStatusExec: this.verifyAgyStatusExec } : {}),
      ...(this.detectCodexDaemons ? { detectCodexDaemons: this.detectCodexDaemons } : {}),
      ...(this.restartCodexDaemon ? { restartCodexDaemon: this.restartCodexDaemon } : {}),
    };
  }

  /** Returns whether the last macOS Claude Keychain read hit an ACL/interaction denial. */
  isClaudeKeychainAclBlocked(): boolean {
    return this.lastClaudeKeychainAclBlocked;
  }

  private async applySnapshotToLive(
    provider: ManagedAccountProvider,
    snap: CredentialSnapshotPayload,
  ): Promise<void> {
    if (provider === "codex") {
      atomicWritePrivateFile(join(this.codexHome, "auth.json"), snap.rawContent);
      return;
    }
    if (provider === "claude") {
      await applyClaudeSnapshotBidirectional(this.switchAdapterEnv(), snap);
      return;
    }
    applyAntigravitySnapshotToLive(this.homeDir, snap, atomicWritePrivateFile);
  }

  private upsertCapturedLocked(
    reg: ProviderRegistryFile,
    extracted: ExtractedCredentialInfo,
    customLabel?: string,
  ): StoredAccountRecord {
    const nowMs = this.now();
    backfillRegistryCanonicalMetadata(reg, (id) => this.readSlot(reg.provider, id));
    const safeCustomLabel = sanitizeRegisteredAccountLabel(customLabel);
    const existing = findMatchingVaultRecord(reg.provider, reg.accounts, extracted);
    const identityHint = deriveNonEmailIdentityHint({
      provider: reg.provider,
      maskedEmail: extracted.maskedEmail,
      canonicalEmailHash: extracted.canonicalEmailHash,
      accountKey: extracted.accountKey,
    });

    if (existing) {
      const credChanged = existing.credHash !== extracted.credHash;
      existing.credHash = extracted.credHash;
      existing.lastSeenAt = nowMs;
      if (extracted.canonicalEmailHash) existing.canonicalEmailHash = extracted.canonicalEmailHash;
      if (extracted.upstreamAccountId) existing.upstreamAccountId = extracted.upstreamAccountId;
      if (extracted.maskedEmail) existing.maskedEmail = extracted.maskedEmail;
      if (extracted.plan) existing.plan = extracted.plan;
      existing.identityHint = identityHint;
      if (reg.provider !== "codex" && extracted.canonicalEmailHash) existing.accountKey = extracted.accountKey;
      if (safeCustomLabel) existing.label = safeCustomLabel;
      else if (!existing.label && extracted.maskedEmail) existing.label = extracted.maskedEmail;
      if (credChanged) {
        delete existing.rejectedCredHash;
        if (existing.status === "expired" || existing.status === "signed_out") {
          existing.status = "ok"; delete existing.statusNote;
        }
      }
      reg.activeAccountId = existing.id;
      this.writeSlot(reg.provider, existing.id, extracted.snapshot);
      this.saveRegistry(reg);
      return existing;
    }

    if (reg.accounts.length >= MAX_REGISTERED_ACCOUNTS_PER_PROVIDER) {
      throw new Error(`单服务商已达最大登记账号上限（${MAX_REGISTERED_ACCOUNTS_PER_PROVIDER}）`);
    }
    if (this.totalRegisteredCount() >= MAX_TOTAL_REGISTERED_ACCOUNTS) {
      throw new Error(`本机已达总登记账号上限（${MAX_TOTAL_REGISTERED_ACCOUNTS}）`);
    }

    const id = randomUUID();
    const record: StoredAccountRecord = {
      id,
      provider: reg.provider,
      accountKey: extracted.accountKey,
      ...(extracted.canonicalEmailHash ? { canonicalEmailHash: extracted.canonicalEmailHash } : {}),
      identityHint,
      ...(extracted.upstreamAccountId ? { upstreamAccountId: extracted.upstreamAccountId } : {}),
      label: safeCustomLabel ?? extracted.maskedEmail ?? `${reg.provider}-${extracted.accountKey.slice(0, 6)}`,
      ...(extracted.maskedEmail ? { maskedEmail: extracted.maskedEmail } : {}),
      ...(extracted.plan ? { plan: extracted.plan } : {}),
      status: "unprobed",
      lastSeenAt: nowMs,
      credHash: extracted.credHash,
    };
    reg.accounts.push(record);
    reg.activeAccountId = record.id;
    this.writeSlot(reg.provider, record.id, extracted.snapshot);
    this.saveRegistry(reg);
    return record;
  }

  private evaluateWindowResetState(
    record: StoredAccountRecord,
    nowMs: number,
    opts?: { slotExists?: boolean; isActive?: boolean },
  ): { status: RegisteredAccountStatus; statusNote?: string; primaryRemainPct?: number; primaryResetAt?: number; retryAfterUntilMs?: number; resetElapsed?: boolean } {
    const status = record.status, statusNote = record.statusNote;
    if (typeof record.retryAfterUntilMs === "number" && record.retryAfterUntilMs > nowMs) {
      return { status, statusNote, primaryRemainPct: record.primaryRemainPct, primaryResetAt: record.primaryResetAt, retryAfterUntilMs: record.retryAfterUntilMs };
    }
    const postResetNote = opts?.slotExists === false
      ? "已过重置时间（缺少本地凭据快照，请重新登记）"
      : opts?.isActive === true
        ? "已过重置时间，待重新检测"
        : "已过重置时间，可切换使用";
    const primaryBars = (record.quotaBars ?? []).filter((b) => b.focusTier !== "secondary");
    const exhaustedBars = primaryBars.filter((b) => b.usedPct >= 100);
    if (exhaustedBars.length > 0 && (status === "cooldown" || status === "exhausted")) {
      const stillBlocked = exhaustedBars.filter((b) => typeof b.resetAt !== "number" || b.resetAt > nowMs);
      if (stillBlocked.length > 0) {
        const blockingResets = stillBlocked.map((b) => b.resetAt).filter((r): r is number => typeof r === "number" && Number.isFinite(r) && r > nowMs);
        const latestBlockingReset = blockingResets.length > 0 ? Math.max(...blockingResets) : record.primaryResetAt;
        return { status, statusNote, primaryRemainPct: record.primaryRemainPct, primaryResetAt: latestBlockingReset };
      }
      return { status: "ok", statusNote: postResetNote, resetElapsed: true };
    }
    if ((status === "cooldown" || status === "exhausted") && typeof record.primaryResetAt === "number" && nowMs >= record.primaryResetAt) {
      return { status: "ok", statusNote: postResetNote, resetElapsed: true };
    }
    return { status, statusNote, primaryRemainPct: record.primaryRemainPct, primaryResetAt: record.primaryResetAt };
  }

  private toView(record: StoredAccountRecord, activeAccountId: string | undefined, dup?: DuplicateAnnotation): RegisteredAccountView {
    const slotExists = existsSync(this.slotPath(record.provider, record.id));
    const hostId = this.hostIdProvider?.(), hostName = this.hostNameProvider?.();
    const isActive = record.id === activeAccountId;
    const resolved = this.evaluateWindowResetState(record, this.now(), { slotExists, isActive });
    const identityHint = record.identityHint ?? deriveNonEmailIdentityHint({
      provider: record.provider,
      maskedEmail: record.maskedEmail,
      canonicalEmailHash: record.canonicalEmailHash,
      accountKey: record.accountKey,
    });
    return sanitizeRegisteredAccountView({
      id: record.id, provider: record.provider, accountKey: record.accountKey, label: record.label,
      ...(record.maskedEmail ? { maskedEmail: record.maskedEmail } : {}),
      ...(record.canonicalEmailHash ? { canonicalEmailHash: record.canonicalEmailHash } : {}),
      identityHint,
      ...(dup ? { duplicateGroupId: dup.duplicateGroupId, duplicateCount: dup.duplicateCount } : {}),
      ...(record.plan ? { plan: record.plan } : {}),
      isActive, switchable: slotExists && record.status !== "signed_out", slotAvailable: slotExists,
      ...(resolved.resetElapsed ? { resetElapsed: true } : {}),
      status: resolved.status, ...(resolved.statusNote ? { statusNote: resolved.statusNote } : {}),
      ...(resolved.primaryRemainPct !== undefined ? { primaryRemainPct: resolved.primaryRemainPct } : {}),
      ...(resolved.primaryResetAt !== undefined ? { primaryResetAt: resolved.primaryResetAt, resetAt: resolved.primaryResetAt } : {}),
      ...(resolved.retryAfterUntilMs !== undefined ? { retryAfterUntilMs: resolved.retryAfterUntilMs } : {}),
      ...(record.quotaBars ? { quotaBars: record.quotaBars, primaryQuotaWindows: record.quotaBars } : {}),
      lastSeenAt: record.lastSeenAt, ...(record.lastProbedAt !== undefined ? { lastProbedAt: record.lastProbedAt } : {}),
      ...(hostId ? { hostId } : {}), ...(hostName ? { hostName } : {}),
    });
  }

  private listProviderViews(provider: ManagedAccountProvider): RegisteredAccountView[] {
    const reg = this.loadRegistry(provider);
    if (backfillRegistryCanonicalMetadata(reg, (id) => this.readSlot(provider, id))) {
      this.saveRegistry(reg);
    }
    const dupMap = computeDuplicateAnnotations(provider, reg.accounts);
    return reg.accounts
      .map((rec) => this.toView(rec, reg.activeAccountId, dupMap.get(rec.id)))
      .sort((a, b) => Number(b.isActive) - Number(a.isActive) || b.lastSeenAt - a.lastSeenAt);
  }

  /** Returns sanitized candidates enriched with local host recovery metadata (`retryAfterUntilMs`, `slotAvailable`, `resetElapsed`). */
  listRecoveryCandidates(provider: ManagedAccountProvider): AccountRecoveryCandidate[] {
    const reg = this.loadRegistry(provider);
    const nowMs = this.now();
    return reg.accounts.map((rec) => {
      const slotExists = existsSync(this.slotPath(rec.provider, rec.id));
      const isActive = rec.id === reg.activeAccountId;
      const resolved = this.evaluateWindowResetState(rec, nowMs, { slotExists, isActive });
      return {
        ...this.toView(rec, reg.activeAccountId),
        slotAvailable: slotExists,
        ...(resolved.resetElapsed ? { resetElapsed: true } : {}),
        ...(resolved.retryAfterUntilMs !== undefined ? { retryAfterUntilMs: resolved.retryAfterUntilMs } : {}),
      };
    });
  }

  /** Auto-captures an externally rotated/replaced CLI login into the local vault without losing previously vaulted slots. */
  async syncExternalCredentialChange(provider: ManagedAccountProvider): Promise<RegisteredAccountView | null> {
    await this.recoverStrandedIfNeeded(provider);
    return this.withProviderLock(provider, async () => {
      const extracted = await this.readLiveCredential(provider);
      if (!extracted) return null;
      const reg = this.loadRegistry(provider);
      const prevActive = reg.activeAccountId;
      try {
        const rec = this.upsertCapturedLocked(reg, extracted);
        if (prevActive && prevActive !== rec.id) this.bumpStandbyGeneration(provider);
        return this.toView(rec, reg.activeAccountId);
      } catch {
        return null;
      }
    });
  }

  /** Probes a single standby account slot on demand (e.g. `resetElapsed` or `unprobed` before auto-switching). */
  async probeStandbyAccountNow(provider: ManagedAccountProvider, accountId: string): Promise<AccountRecoveryCandidate | null> {
    const reg = this.loadRegistry(provider);
    const candidate = reg.accounts.find((a) => a.id === accountId);
    if (!candidate || candidate.id === reg.activeAccountId) return null;
    const snap = this.readSlot(provider, candidate.id);
    if (!snap) return null;
    const tokenMeta = this.extractAccessTokenFromSnapshot(provider, snap);
    const controller = new AbortController();
    const res = await this.probeStandbyFn({
      provider, accountId: candidate.id, maskedEmail: candidate.maskedEmail,
      accessToken: tokenMeta.accessToken, upstreamAccountId: tokenMeta.upstreamAccountId,
      snapshot: snap, signal: controller.signal,
    });
    await this.withProviderLock(provider, async () => {
      const liveReg = this.loadRegistry(provider);
      const rec = liveReg.accounts.find((a) => a.id === candidate.id);
      if (!rec || rec.id === liveReg.activeAccountId) return;
      const finishNow = this.now();
      rec.lastProbedAt = finishNow;
      if (res.expired || res.statusCode === HTTP_STATUS_UNAUTHORIZED || res.statusCode === HTTP_STATUS_FORBIDDEN) {
        rec.status = "expired"; rec.rejectedCredHash = rec.credHash;
        rec.statusNote = res.statusNote ?? "登录凭证已过期，切回并重新登录后自动恢复";
      } else if (res.statusCode === HTTP_STATUS_TOO_MANY_REQUESTS) {
        rec.retryAfterUntilMs = finishNow + Math.max(ACCOUNT_RETRY_AFTER_MIN_MS, res.retryAfterMs ?? ACCOUNT_RETRY_AFTER_MIN_INTERVAL_FALLBACK_MS);
        rec.statusNote = "额度接口限流中，已暂停待命探测";
      } else if (res.bars.length > 0) {
        const metrics = computePrimaryQuotaMetrics(res.bars);
        rec.quotaBars = metrics.primaryBars; rec.primaryRemainPct = metrics.primaryRemainPct;
        if (metrics.primaryResetAt !== undefined) rec.primaryResetAt = metrics.primaryResetAt; else delete rec.primaryResetAt;
        rec.status = metrics.status; delete rec.statusNote; delete rec.retryAfterUntilMs;
      }
      this.saveRegistry(liveReg);
      this.invalidateListCache(provider);
    });
    return this.listRecoveryCandidates(provider).find((a) => a.id === accountId) ?? null;
  }

  /** Captures currently active logged-in OAuth credential(s) into the local private vault (deduped by accountKey). */
  async captureCurrent(provider?: ManagedAccountProvider, customLabel?: string): Promise<{ captured: RegisteredAccountView[]; accounts: RegisteredAccountView[] }> {
    const targets: readonly ManagedAccountProvider[] = provider ? [provider] : MANAGED_ACCOUNT_PROVIDERS;
    const captured: RegisteredAccountView[] = [];
    for (const p of targets) {
      await this.recoverStrandedIfNeeded(p);
      const view = await this.withProviderLock(p, async () => {
        const extracted = await this.readLiveCredential(p);
        if (!extracted) return null;
        const reg = this.loadRegistry(p);
        const rec = this.upsertCapturedLocked(reg, extracted, provider ? customLabel : undefined);
        return this.toView(rec, reg.activeAccountId);
      });
      if (view) captured.push(view);
      this.invalidateListCache(p);
    }
    const accounts = provider ? this.listProviderViews(provider) : MANAGED_ACCOUNT_PROVIDERS.flatMap((p) => this.listProviderViews(p));
    return { captured, accounts };
  }

  /** Syncs freshly fetched active quota bars or live 401/429 failure state into the active vault slot. */
  syncActiveQuotaBars(provider: ManagedAccountProvider, bars: readonly AgentQuotaBar[], meta?: { status?: "ok" | "expired" | "rate_limited" | "error"; statusNote?: string; retryAfterMs?: number }): void {
    const reg = this.loadRegistry(provider);
    if (!reg.activeAccountId) return;
    const rec = reg.accounts.find((a) => a.id === reg.activeAccountId);
    if (!rec) return;
    const nowMs = this.now();
    if (meta?.status === "expired") {
      rec.status = "expired"; rec.lastProbedAt = nowMs; rec.statusNote = meta.statusNote ?? "登录凭证已过期，请重新登录";
      delete rec.quotaBars; delete rec.primaryRemainPct; this.saveRegistry(reg); this.invalidateListCache(provider); return;
    }
    if (meta?.status === "rate_limited") {
      rec.status = "cooldown"; rec.lastProbedAt = nowMs;
      rec.retryAfterUntilMs = nowMs + Math.max(ACCOUNT_RETRY_AFTER_MIN_MS, meta.retryAfterMs ?? ACCOUNT_RETRY_AFTER_MIN_MS);
      rec.statusNote = meta.statusNote ?? "额度接口限流中（429），稍后自动恢复";
      this.saveRegistry(reg); this.invalidateListCache(provider); return;
    }
    const metrics = computePrimaryQuotaMetrics(bars);
    if (metrics.primaryBars.length === 0) return;
    rec.quotaBars = metrics.primaryBars; rec.primaryRemainPct = metrics.primaryRemainPct;
    if (metrics.primaryResetAt !== undefined) rec.primaryResetAt = metrics.primaryResetAt;
    rec.status = metrics.status; rec.lastProbedAt = nowMs;
    delete rec.statusNote; delete rec.retryAfterUntilMs;
    this.saveRegistry(reg);
    this.invalidateListCache(provider);
  }

  private refreshListSingleFlight(sfKey: string, targets: readonly ManagedAccountProvider[], sweepStandby: boolean, forceRefresh: boolean): Promise<RegisteredAccountView[]> {
    const existing = this.listRefreshInFlight.get(sfKey);
    if (existing) return existing;
    const verBefore = new Map(targets.map((p) => [p, this.listCacheVersion.get(p) ?? 0] as const));
    const run = (async () => {
      for (const p of targets) {
        await this.recoverStrandedIfNeeded(p);
        await this.withProviderLock(p, async () => {
          const extracted = await this.readLiveCredential(p);
          if (!extracted) return;
          const reg = this.loadRegistry(p);
          try { this.upsertCapturedLocked(reg, extracted); } catch {
            const existingRec = reg.accounts.find((a) => a.accountKey === extracted.accountKey);
            if (existingRec) { reg.activeAccountId = existingRec.id; this.saveRegistry(reg); }
          }
        });
      }
      if (sweepStandby) {
        const deadlineMs = this.now() + STANDBY_ACCOUNT_STAGGER_MS;
        const ordered = targets.length > 1
          ? (() => { const s = (this.providerSweepCursor ?? 0) % targets.length; this.providerSweepCursor = (s + 1) % targets.length; return [...targets.slice(s), ...targets.slice(0, s)]; })()
          : targets;
        for (const p of ordered) {
          if (this.now() >= deadlineMs && ordered.length > 1) break;
          await this.maybeSweepStandbyQuotas(p, { forceRefresh, deadlineMs });
        }
      }
      const doneAt = this.now();
      return targets.flatMap((p) => {
        const views = this.listProviderViews(p);
        if ((this.listCacheVersion.get(p) ?? 0) === verBefore.get(p)) this.listCache.set(p, { views: views.map((v) => ({ ...v })), cachedAt: doneAt });
        return views;
      });
    })().finally(() => { if (this.listRefreshInFlight.get(sfKey) === run) this.listRefreshInFlight.delete(sfKey); });
    this.listRefreshInFlight.set(sfKey, run);
    return run;
  }

  /** Lists non-secret registered accounts on this host with in-memory SWR snapshot cache & single-flight refresh. */
  async listAccounts(opts?: { provider?: ManagedAccountProvider; forceRefresh?: boolean; sweepStandby?: boolean }): Promise<RegisteredAccountView[]> {
    const targets: readonly ManagedAccountProvider[] = opts?.provider ? [opts.provider] : MANAGED_ACCOUNT_PROVIDERS;
    const sweepStandby = opts?.sweepStandby !== false;
    const forceRefresh = opts?.forceRefresh === true;
    const sfKey = `${targets.join(",")}:${sweepStandby ? 1 : 0}`;
    if (!forceRefresh && targets.every((p) => this.listCache.has(p))) {
      const nowMs = this.now();
      const cached = () => targets.flatMap((p) => (this.listCache.get(p)?.views ?? []).map((v) => ({ ...v })));
      if (targets.every((p) => nowMs - (this.listCache.get(p)?.cachedAt ?? 0) < ACCOUNT_LIST_SWR_FRESH_MS) || this.listRefreshInFlight.has(sfKey)) {
        return cached();
      }
      const bg = this.refreshListSingleFlight(sfKey, targets, sweepStandby, false);
      bg.catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const settled = await Promise.race([
          bg.then((views) => ({ ok: true as const, views }), () => ({ ok: false as const })),
          new Promise<{ ok: false }>((r) => { timer = setTimeout(() => r({ ok: false }), ACCOUNT_LIST_SWR_SETTLE_MS); timer.unref?.(); }),
        ]);
        return settled.ok ? settled.views : cached();
      } finally { if (timer) clearTimeout(timer); }
    }
    return this.refreshListSingleFlight(forceRefresh ? `${sfKey}:force` : sfKey, targets, sweepStandby, forceRefresh);
  }

  /**
   * 4-step atomic fast switch serialized per provider:
   *   1. Auto-save currently active credential into its vault slot (preserves rotated refresh tokens).
   *   2. Validate target vaulted credential snapshot.
   *   3. Write `.stranded` backup + atomically replace live credential, rolling back 100% on any failure.
   *   4. Invalidate `usage.ts` quota cache, cancel stale standby sweeps, and return updated non-secret list.
   */
  async switchAccount(
    provider: ManagedAccountProvider,
    targetAccountId: string,
  ): Promise<AccountSwitchResult> {
    await this.recoverStrandedIfNeeded(provider);
    return this.withProviderLock(provider, async () => {
      const reg = this.loadRegistry(provider);
      const target = reg.accounts.find((a) => a.id === targetAccountId);
      if (!target) return { ok: false, provider, previousAccountId: reg.activeAccountId, activeAccountId: reg.activeAccountId, rolledBack: false, error: "未找到指定的本地已登记账号", errorCode: "not_found", accounts: this.listProviderViews(provider) };
      if (target.status === "signed_out") return { ok: false, provider, previousAccountId: reg.activeAccountId, activeAccountId: reg.activeAccountId, rolledBack: false, error: "该账号已标记退出登录，请重新登录后再切换", errorCode: "signed_out", accounts: this.listProviderViews(provider) };

      // Step 1: Save current live credential before switching away so fresh refresh tokens are never lost.
      const previousLive = await this.readLiveCredential(provider);
      let previousAccountId = reg.activeAccountId;
      if (previousLive) {
        const savedPrev = this.upsertCapturedLocked(reg, previousLive);
        previousAccountId = savedPrev.id;
      }

      // Step 2: Validate target slot snapshot.
      const targetSnap = this.readSlot(provider, target.id);
      const validation = this.validateSnapshotPayload(provider, targetSnap);
      if (!validation.ok || !targetSnap) {
        return {
          ok: false,
          provider,
          previousAccountId,
          activeAccountId: previousAccountId,
          rolledBack: false,
          error: validation.reason ?? "目标账号快照不可用",
          errorCode: "invalid_snapshot",
          accounts: this.listProviderViews(provider),
        };
      }

      // Step 3: Write `.stranded` backup & atomically swap live credentials with rollback closure.
      this.ensureProviderDirs(provider);
      const strandedFile = this.strandedPath(provider);
      const backup: StrandedBackupFile = {
        schemaVersion: REGISTRY_SCHEMA_VERSION,
        provider,
        createdAt: this.now(),
        previousSnapshot: previousLive?.snapshot ?? null,
        liveTargetPath: previousLive?.snapshot.targetPath ?? targetSnap.targetPath,
      };
      atomicWritePrivateFile(strandedFile, JSON.stringify(backup));

      const rollback = async (): Promise<boolean> => {
        try {
          if (previousLive?.snapshot) {
            await this.applySnapshotToLive(provider, previousLive.snapshot);
          }
          if (existsSync(strandedFile)) unlinkSync(strandedFile);
          return true;
        } catch {
          return false;
        }
      };

      let verification: Awaited<ReturnType<typeof verifyPostSwitchLiveIdentity>>;
      try {
        this.onBeforeSwapCommit?.(provider, target.id);
        await this.applySnapshotToLive(provider, targetSnap);
        verification = await verifyPostSwitchLiveIdentity(this.switchAdapterEnv(), provider, targetSnap);
      } catch (err) {
        const rolledBack = await rollback();
        const msg = err instanceof Error ? err.message : String(err);
        const keychainAclBlocked = err instanceof KeychainAclError || isKeychainAclErrorMessage(msg);
        return {
          ok: false, provider, previousAccountId, activeAccountId: previousAccountId, rolledBack,
          verifiedLiveIdentity: false, ...(keychainAclBlocked ? { keychainAclBlocked: true } : {}),
          error: rolledBack ? `切换失败，已自动回滚到原账号：${msg}` : `切换失败且回滚未完全成功：${msg}`,
          errorCode: "swap_failed", accounts: this.listProviderViews(provider),
        };
      }
      if (!verification.verified) {
        const rolledBack = await rollback();
        const reason = verification.reason ?? "切后实态校验未通过";
        return {
          ok: false, provider, previousAccountId, activeAccountId: previousAccountId, rolledBack,
          verifiedLiveIdentity: false, ...(verification.keychainAclBlocked ? { keychainAclBlocked: true } : {}),
          error: rolledBack ? `${reason}（已自动回滚到原账号）` : `${reason}（回滚未完全成功）`,
          errorCode: "swap_failed", accounts: this.listProviderViews(provider),
        };
      }

      if (existsSync(strandedFile)) { try { unlinkSync(strandedFile); } catch { /* Non-fatal cleanup. */ } }
      // Step 4: Persist new active slot, bump standby sweep generation, invalidate quota caches.
      const nowMs = this.now();
      target.lastSeenAt = nowMs;
      if (this.evaluateWindowResetState(target, nowMs).status === "ok" && (target.status === "cooldown" || target.status === "exhausted")) {
        target.status = "ok"; delete target.statusNote; delete target.primaryRemainPct; delete target.primaryResetAt;
      }
      reg.activeAccountId = target.id;
      this.saveRegistry(reg); this.invalidateListCache(provider); this.bumpStandbyGeneration(provider);
      try { this.onProviderSwitched?.(provider); } catch { /* Never fail switch result if cache observer throws. */ }
      return {
        ok: true, provider, ...(previousAccountId ? { previousAccountId } : {}), activeAccountId: target.id,
        rolledBack: false, verifiedLiveIdentity: true,
        ...(verification.manualActionRequired ? { manualActionRequired: verification.manualActionRequired } : {}),
        accounts: this.listProviderViews(provider),
      };
    });
  }

  /**
   * Removes a registered account slot and shreds its local vaulted credential file.
   * Refuses removing the active slot unless `allowActive: true` (never deletes the host's live CLI login).
   */
  async removeAccount(provider: ManagedAccountProvider, accountId: string, opts?: { allowActive?: boolean }): Promise<{ ok: boolean; removedId?: string; error?: string; accounts: RegisteredAccountView[] }> {
    await this.recoverStrandedIfNeeded(provider);
    return this.withProviderLock(provider, async () => {
      const reg = this.loadRegistry(provider);
      const idx = reg.accounts.findIndex((a) => a.id === accountId);
      if (idx < 0) return { ok: false, error: "未找到指定的本地已登记账号", accounts: this.listProviderViews(provider) };
      if (reg.activeAccountId === accountId && opts?.allowActive !== true) {
        return { ok: false, error: "当前活跃账号需先切换其他账号或显式确认后再移除登记", accounts: this.listProviderViews(provider) };
      }
      reg.accounts.splice(idx, 1);
      if (reg.activeAccountId === accountId) delete reg.activeAccountId;
      const sp = this.slotPath(provider, accountId);
      if (existsSync(sp)) { try { rmSync(sp, { force: true }); } catch { /* Best-effort removal. */ } }
      this.saveRegistry(reg); this.invalidateListCache(provider); this.bumpStandbyGeneration(provider);
      return { ok: true, removedId: accountId, accounts: this.listProviderViews(provider) };
    });
  }

  /** Renames a locally registered account slot with strict zero-secret label sanitization. */
  async renameAccount(provider: ManagedAccountProvider, accountId: string, label: string): Promise<AccountsRenameResult> {
    await this.recoverStrandedIfNeeded(provider);
    return this.withProviderLock(provider, async () => {
      const reg = this.loadRegistry(provider);
      const rec = reg.accounts.find((a) => a.id === accountId);
      if (!rec) return { ok: false, error: "未找到指定的本地已登记账号", accounts: this.listProviderViews(provider) };
      const safe = sanitizeRegisteredAccountLabel(label);
      if (!safe) return { ok: false, error: "别名不能为空且不可包含敏感凭据", accounts: this.listProviderViews(provider) };
      rec.label = safe;
      this.saveRegistry(reg);
      this.invalidateListCache(provider);
      return { ok: true, account: this.toView(rec, reg.activeAccountId), accounts: this.listProviderViews(provider) };
    });
  }

  /**
   * Foreground-only standby quota sweep for one provider:
   * - Single-flight per provider + generation guard.
   * - Enforces `STANDBY_QUOTA_SWEEP_MIN_INTERVAL_MS` (unless `forceRefresh`).
   * - Sequential staggered probing (`STANDBY_ACCOUNT_STAGGER_MS`, NEVER `Promise.all`).
   * - Skips upstream calls when `primaryRemainPct === 0 && now < primaryResetAt` (local countdown only).
   * - Honors `429 Retry-After` (floor `ACCOUNT_RETRY_AFTER_MIN_MS`) and `401/403` credential-hash circuit breakers.
   */
  async maybeSweepStandbyQuotas(
    provider: ManagedAccountProvider,
    opts?: { forceRefresh?: boolean; deadlineMs?: number },
  ): Promise<void> {
    const existing = this.standbyInFlight.get(provider);
    if (existing) {
      await existing.promise;
      return;
    }

    const nowMs = this.now();
    const lastSweep = this.lastSweepAtMs.get(provider) ?? 0;
    if (!opts?.forceRefresh && lastSweep > 0 && nowMs - lastSweep < STANDBY_QUOTA_SWEEP_MIN_INTERVAL_MS) {
      return;
    }

    const regSnapshot = this.loadRegistry(provider);
    // Stalest/unprobed first (stable sort) so budget-capped sweeps make steady forward progress without starving tail slots.
    const standbys = regSnapshot.accounts
      .filter((a) => a.id !== regSnapshot.activeAccountId)
      .sort((a, b) => (a.lastProbedAt ?? 0) - (b.lastProbedAt ?? 0));
    if (standbys.length === 0) return;

    const generation = this.standbyGeneration.get(provider) ?? 0;
    const controller = new AbortController();
    const deadlineMs = opts?.deadlineMs;
    let finished = false;
    const run = (async () => {
      let probedCount = 0;
      let truncatedByBudget = false;
      try {
        for (const candidate of standbys) {
          if (controller.signal.aborted) return;
          if ((this.standbyGeneration.get(provider) ?? 0) !== generation) return;

          const curNow = this.now();
          const skipDecision = shouldSkipStandbyQuotaProbe(
            { primaryRemainPct: candidate.primaryRemainPct, primaryResetAt: candidate.primaryResetAt, status: candidate.status },
            curNow,
            { retryAfterUntilMs: candidate.retryAfterUntilMs, credHash: candidate.credHash, rejectedCredHash: candidate.rejectedCredHash },
          );
          if (skipDecision.skip) continue;

          if (probedCount > 0) {
            if (typeof deadlineMs === "number" && this.now() + STANDBY_ACCOUNT_STAGGER_MS > deadlineMs) { truncatedByBudget = true; break; }
            try { await this.sleepFn(STANDBY_ACCOUNT_STAGGER_MS, controller.signal); } catch { return; }
          } else if (typeof deadlineMs === "number" && this.now() > deadlineMs) {
            truncatedByBudget = true;
            break;
          }
          if (controller.signal.aborted) return;
          if ((this.standbyGeneration.get(provider) ?? 0) !== generation) return;

          const snap = this.readSlot(provider, candidate.id);
          if (!snap) continue;
          const tokenMeta = this.extractAccessTokenFromSnapshot(provider, snap);
          probedCount += 1;

          const res = await this.probeStandbyFn({
            provider,
            accountId: candidate.id,
            maskedEmail: candidate.maskedEmail,
            accessToken: tokenMeta.accessToken,
            upstreamAccountId: tokenMeta.upstreamAccountId,
            snapshot: snap,
            signal: controller.signal,
          });

          if (controller.signal.aborted) return;
          if ((this.standbyGeneration.get(provider) ?? 0) !== generation) return;

          await this.withProviderLock(provider, async () => {
            if ((this.standbyGeneration.get(provider) ?? 0) !== generation) return;
            const liveReg = this.loadRegistry(provider);
            const rec = liveReg.accounts.find((a) => a.id === candidate.id);
            if (!rec || rec.id === liveReg.activeAccountId) return;

            const finishNow = this.now();
            rec.lastProbedAt = finishNow;

            if (res.expired || res.statusCode === HTTP_STATUS_UNAUTHORIZED || res.statusCode === HTTP_STATUS_FORBIDDEN) {
              rec.status = "expired"; rec.rejectedCredHash = rec.credHash;
              rec.statusNote = res.statusNote ?? "登录凭证已过期，切回并重新登录后自动恢复";
              this.saveRegistry(liveReg); return;
            }
            if (res.statusCode === HTTP_STATUS_TOO_MANY_REQUESTS) {
              const backoffMs = Math.max(ACCOUNT_RETRY_AFTER_MIN_MS, typeof res.retryAfterMs === "number" && Number.isFinite(res.retryAfterMs) ? res.retryAfterMs : ACCOUNT_RETRY_AFTER_MIN_INTERVAL_FALLBACK_MS);
              rec.retryAfterUntilMs = finishNow + backoffMs; rec.statusNote = "额度接口限流中，已暂停待命探测";
              this.saveRegistry(liveReg);
              return;
            }

            if (res.bars.length > 0) {
              const metrics = computePrimaryQuotaMetrics(res.bars);
              rec.quotaBars = metrics.primaryBars;
              rec.primaryRemainPct = metrics.primaryRemainPct;
              if (metrics.primaryResetAt !== undefined) rec.primaryResetAt = metrics.primaryResetAt;
              else delete rec.primaryResetAt;
              rec.status = metrics.status;
              delete rec.statusNote;
              delete rec.retryAfterUntilMs;
            }
            this.saveRegistry(liveReg);
          });
        }
        if (probedCount > 0 && !truncatedByBudget) {
          this.lastSweepAtMs.set(provider, this.now());
        } else if (truncatedByBudget && this.sleepFn === defaultAbortableSleep && !controller.signal.aborted && (this.standbyGeneration.get(provider) ?? 0) === generation && this.standbyBgTimers && !this.standbyBgTimers.has(provider)) {
          const t = setTimeout(() => {
            this.standbyBgTimers.delete(provider);
            if ((this.standbyGeneration.get(provider) ?? 0) === generation) void this.maybeSweepStandbyQuotas(provider, { forceRefresh: false });
          }, STANDBY_ACCOUNT_STAGGER_MS);
          t.unref?.();
          this.standbyBgTimers.set(provider, t);
        }
      } finally {
        finished = true;
        if (this.standbyInFlight.get(provider)?.controller === controller) {
          this.standbyInFlight.delete(provider);
        }
      }
    })();

    if (!finished) {
      this.standbyInFlight.set(provider, { controller, promise: run });
    }
    await run;
  }

  private extractAccessTokenFromSnapshot(
    provider: ManagedAccountProvider,
    snap: CredentialSnapshotPayload,
  ): { accessToken?: string; upstreamAccountId?: string } {
    try {
      const parsed: unknown = JSON.parse(snap.rawContent);
      if (!isRecord(parsed)) return {};
      if (provider === "codex" && isRecord(parsed.tokens)) {
        const accessToken = nonEmptyString(parsed.tokens.access_token ?? parsed.tokens.accessToken);
        const idJwt = extractJwtIdentity(parsed.tokens.id_token ?? parsed.tokens.idToken);
        const upstreamAccountId = nonEmptyString(parsed.tokens.account_id ?? parsed.tokens.accountId ?? parsed.account_id) ?? idJwt.upstreamId;
        return { ...(accessToken ? { accessToken } : {}), ...(upstreamAccountId ? { upstreamAccountId } : {}) };
      }
      if (provider === "claude") {
        const oauthObj = isRecord(parsed.claudeAiOauth) ? parsed.claudeAiOauth : parsed;
        const accessToken = nonEmptyString(oauthObj.accessToken ?? oauthObj.access_token);
        return { ...(accessToken ? { accessToken } : {}) };
      }
      return {};
    } catch { return {}; }
  }

  private async defaultStandbyProbe(ctx: {
    provider: ManagedAccountProvider;
    accountId: string;
    maskedEmail?: string;
    accessToken?: string;
    upstreamAccountId?: string;
    snapshot?: CredentialSnapshotPayload;
    signal: AbortSignal;
  }): Promise<StandbyQuotaProbeHttpResult> {
    if (ctx.provider === "google" && ctx.snapshot) {
      return probeAntigravityStandbyQuota({
        snapshot: ctx.snapshot as AgySnapshotPayload,
        maskedEmail: ctx.maskedEmail,
        signal: ctx.signal,
        resolveCliBins: () => (this.agyCliBins ? this.agyCliBins() : resolveQuotaCliCandidates("agy")),
        parseUsageJson: parseAgyUsageJson,
        atomicWrite: atomicWritePrivateFile,
        env: this.env,
        ...(this.agyProbeExec ? { execFileImpl: this.agyProbeExec } : {}),
      });
    }
    if (!ctx.accessToken) return { bars: [], expired: false };
    if (ctx.provider === "codex") {
      return fetchCodexWhamQuotasForStandby({
        accessToken: ctx.accessToken,
        accountId: ctx.upstreamAccountId,
        accountLabel: ctx.maskedEmail,
        signal: ctx.signal,
      });
    }
    if (ctx.provider === "claude") {
      return fetchClaudeOAuthQuotasForStandby({
        accessToken: ctx.accessToken,
        account: ctx.maskedEmail,
        signal: ctx.signal,
      });
    }
    return { bars: [], expired: false };
  }

  /** Atomically deduplicates duplicate slots across one or all managed providers (`active > -unified/newest > highest remainPct`). */
  async dedupAccounts(opts?: { provider?: ManagedAccountProvider; dryRun?: boolean }): Promise<AccountsDedupResult> {
    const targets: readonly ManagedAccountProvider[] = opts?.provider ? [opts.provider] : MANAGED_ACCOUNT_PROVIDERS;
    const mergedGroups: AccountsDedupResult["mergedGroups"] = [];
    let mergedCount = 0;
    for (const p of targets) {
      await this.recoverStrandedIfNeeded(p);
      await this.withProviderLock(p, async () => {
        const reg = this.loadRegistry(p);
        const res = dedupProviderRegistryLocked(reg, (id) => this.readSlot(p, id), (id) => {
          const sp = this.slotPath(p, id);
          if (existsSync(sp)) { try { rmSync(sp, { force: true }); } catch { /* best-effort */ } }
        }, { dryRun: opts?.dryRun === true });
        mergedCount += res.mergedCount;
        mergedGroups.push(...res.mergedGroups);
        if (!opts?.dryRun && res.mergedCount > 0) {
          this.saveRegistry(reg); this.invalidateListCache(p); this.bumpStandbyGeneration(p);
        }
      });
    }
    const accounts = targets.flatMap((p) => this.listProviderViews(p));
    return { ok: true, mergedCount, mergedGroups, accounts };
  }

  /** Owner-only local slot exporter (strictly for E2EE sync & E2EE email reveal on hostd; never sent unencrypted). */
  async exportLocalSlotsForOwner(
    provider: ManagedAccountProvider,
    accountIds?: readonly string[],
  ): Promise<Array<{ id: string; accountKey: string; canonicalEmailHash?: string; label: string; maskedEmail?: string; plan?: string; snapshot: CredentialSnapshotPayload }>> {
    await this.recoverStrandedIfNeeded(provider);
    return this.withProviderLock(provider, async () => {
      const reg = this.loadRegistry(provider);
      if (backfillRegistryCanonicalMetadata(reg, (id) => this.readSlot(provider, id))) this.saveRegistry(reg);
      const filter = accountIds?.length ? new Set(accountIds) : null;
      const out: Array<{ id: string; accountKey: string; canonicalEmailHash?: string; label: string; maskedEmail?: string; plan?: string; snapshot: CredentialSnapshotPayload }> = [];
      for (const rec of reg.accounts) {
        if (rec.status === "signed_out") continue;
        if (filter && !filter.has(rec.id)) continue;
        const snap = this.readSlot(provider, rec.id);
        if (!snap || !this.validateSnapshotPayload(provider, snap).ok) continue;
        out.push({ id: rec.id, accountKey: rec.accountKey, ...(rec.canonicalEmailHash ? { canonicalEmailHash: rec.canonicalEmailHash } : {}), label: rec.label, ...(rec.maskedEmail ? { maskedEmail: rec.maskedEmail } : {}), ...(rec.plan ? { plan: rec.plan } : {}), snapshot: snap });
      }
      return out;
    });
  }

  /** Validates and atomically upserts an E2EE-decrypted slot from another paired host without clobbering active live login. */
  async importSyncedSlot(opts: {
    provider: ManagedAccountProvider; snapshot: CredentialSnapshotPayload; customLabel?: string; plan?: string; overwriteActive?: boolean;
  }): Promise<"imported" | "updated" | "skipped"> {
    const { provider, snapshot } = opts;
    if (!this.validateSnapshotPayload(provider, snapshot).ok) return "skipped";
    await this.recoverStrandedIfNeeded(provider);
    return this.withProviderLock(provider, async () => {
      const reg = this.loadRegistry(provider);
      backfillRegistryCanonicalMetadata(reg, (id) => this.readSlot(provider, id));
      const idInfo = extractIdentityFromSlotSnapshot(provider, snapshot);
      const credHash = sha256Hex(JSON.stringify([snapshot.rawContent, snapshot.siblings ?? null]));
      const accountKey = deriveCanonicalAccountKey(provider, { rawEmail: idInfo.rawEmail, upstreamId: idInfo.upstreamAccountId, normalizedPayload: snapshot.rawContent });
      const existing = findMatchingVaultRecord(provider, reg.accounts, { accountKey, canonicalEmailHash: idInfo.canonicalEmailHash, upstreamAccountId: idInfo.upstreamAccountId });
      const nowMs = this.now();
      const identityHint = deriveNonEmailIdentityHint({ provider, rawEmail: idInfo.rawEmail, maskedEmail: idInfo.maskedEmail, canonicalEmailHash: idInfo.canonicalEmailHash, accountKey });

      if (existing) {
        if (existing.id === reg.activeAccountId && opts.overwriteActive !== true) return "skipped";
        const curSnap = this.readSlot(provider, existing.id);
        if (curSnap && curSnap.capturedAt > snapshot.capturedAt) return "skipped";
        existing.credHash = credHash;
        existing.lastSeenAt = Math.max(existing.lastSeenAt, nowMs);
        if (idInfo.canonicalEmailHash) existing.canonicalEmailHash = idInfo.canonicalEmailHash;
        if (idInfo.maskedEmail) existing.maskedEmail = idInfo.maskedEmail;
        if (idInfo.plan || opts.plan) existing.plan = idInfo.plan ?? opts.plan;
        existing.identityHint = identityHint;
        delete existing.rejectedCredHash;
        this.writeSlot(provider, existing.id, snapshot);
        this.saveRegistry(reg); this.invalidateListCache(provider);
        return "updated";
      }
      if (reg.accounts.length >= MAX_REGISTERED_ACCOUNTS_PER_PROVIDER || this.totalRegisteredCount() >= MAX_TOTAL_REGISTERED_ACCOUNTS) return "skipped";
      const safeLabel = sanitizeRegisteredAccountLabel(opts.customLabel);
      const rec: StoredAccountRecord = {
        id: randomUUID(), provider, accountKey,
        ...(idInfo.canonicalEmailHash ? { canonicalEmailHash: idInfo.canonicalEmailHash } : {}),
        identityHint, ...(idInfo.upstreamAccountId ? { upstreamAccountId: idInfo.upstreamAccountId } : {}),
        label: safeLabel ?? idInfo.maskedEmail ?? `${provider}-${accountKey.slice(0, 6)}`,
        ...(idInfo.maskedEmail ? { maskedEmail: idInfo.maskedEmail } : {}),
        ...(idInfo.plan || opts.plan ? { plan: idInfo.plan ?? opts.plan } : {}),
        status: "unprobed", lastSeenAt: nowMs, credHash,
      };
      reg.accounts.push(rec);
      this.writeSlot(provider, rec.id, snapshot);
      this.saveRegistry(reg); this.invalidateListCache(provider);
      return "imported";
    });
  }

  /** Helper for tests/diagnostics: returns all file paths currently inside `<vaultRoot>` (never contents). */
  listVaultPathsForAudit(): string[] {
    const out: string[] = [];
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        out.push(full);
        if (entry.isDirectory()) walk(full);
      }
    };
    walk(this.vaultRoot);
    return out;
  }
}

/** Explicit named fallback matching `ACCOUNT_RETRY_AFTER_MIN_MS` when 429 omits `Retry-After`. */
const ACCOUNT_RETRY_AFTER_MIN_INTERVAL_FALLBACK_MS = ACCOUNT_RETRY_AFTER_MIN_MS;
