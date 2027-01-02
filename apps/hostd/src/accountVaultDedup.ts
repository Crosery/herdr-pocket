/**
 * Canonical identity keying, lazy `canonicalEmailHash` backfill, collision-free
 * non-email `identityHint` derivation, duplicate group annotation, and atomic
 * deterministic deduplication for Hostd's local multi-account vault.
 *
 * Security invariant: plaintext emails are NEVER persisted into `registry.json`
 * or returned in `RegisteredAccountView` — they are read strictly on demand from
 * local `0o600` `.cred.json` slots to compute hashes and sanitized hints.
 */

import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
  ACCOUNT_KEY_HEX_LEN,
  computeCanonicalEmailHash,
  containsRawEmail,
  isSecretLikeAccountString,
  sanitizeAccountLabel,
  sanitizeRegisteredAccountLabel,
  type AccountsDedupMergedGroup,
  type AgentQuotaBar,
  type ManagedAccountProvider,
  type RegisteredAccountStatus,
} from "@herdr-pocket/protocol";
import { AGY_UNIFIED_TOKEN_FILE, parseAntigravityTokenPayload } from "./accountVaultAgy.ts";

/** Short fingerprint suffix length embedded inside non-email `identityHint`. */
const IDENTITY_HINT_FINGERPRINT_LEN = 4;
/** Fallback key prefix length when no email exists on a slot. */
const IDENTITY_HINT_KEY_FALLBACK_LEN = 6;
const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface VaultSnapshotLike {
  schemaVersion: 1;
  provider: ManagedAccountProvider;
  storageKind: "file" | "keychain" | "bundle";
  targetPath?: string;
  keychainAccount?: string;
  rawContent: string;
  siblings?: Record<string, string>;
  capturedAt: number;
}

export interface StoredVaultAccountLike {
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

export interface ProviderVaultRegistryLike {
  schemaVersion: 1;
  provider: ManagedAccountProvider;
  activeAccountId?: string;
  accounts: StoredVaultAccountLike[];
  updatedAt: number;
}

export interface ExtractedSlotIdentity {
  rawEmail?: string;
  canonicalEmailHash?: string;
  maskedEmail?: string;
  upstreamAccountId?: string;
  plan?: string;
  isUnifiedFormat: boolean;
}

export interface DuplicateAnnotation {
  duplicateGroupId: string;
  duplicateCount: number;
}

export interface DedupMergeOutcome {
  provider: ManagedAccountProvider;
  mergedCount: number;
  mergedGroups: AccountsDedupMergedGroup[];
  removedIds: string[];
  keptIds: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmpty(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed || undefined;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length < 2) return null;
  const b64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  try {
    const parsed: unknown = JSON.parse(Buffer.from(`${b64}${pad}`, "base64").toString("utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Normalizes a raw email to lowercase trimmed canonical form, rejecting secret-like or malformed strings. */
export function normalizeCanonicalEmail(rawEmail?: unknown): string | undefined {
  if (typeof rawEmail !== "string") return undefined;
  const normalized = rawEmail.trim().toLowerCase();
  if (!normalized || !BASIC_EMAIL_RE.test(normalized)) return undefined;
  if (isSecretLikeAccountString(normalized)) return undefined;
  return normalized;
}

/** Safe wrapper around protocol `computeCanonicalEmailHash` returning `undefined` on invalid emails. */
export function safeCanonicalEmailHash(
  provider: ManagedAccountProvider,
  rawEmail?: unknown,
): string | undefined {
  const normalized = normalizeCanonicalEmail(rawEmail);
  if (!normalized) return undefined;
  return computeCanonicalEmailHash(provider, normalized);
}

/**
 * Email-first deterministic account key derivation.
 * - `google` (Antigravity) & `claude`: email first, then upstreamId, then credential hash —
 *   eliminates legacy (`sub`) vs `-unified` (`id_token_email`) duplicate splits and Claude token drift.
 * - `codex`: upstream workspace id first (preserves separate Personal vs Team workspaces under one email),
 *   with `canonicalEmailHash` still linking cross-host identity cleanly.
 */
export function deriveCanonicalAccountKey(
  provider: ManagedAccountProvider,
  opts: { rawEmail?: string; upstreamId?: string; normalizedPayload: string },
): string {
  const email = normalizeCanonicalEmail(opts.rawEmail);
  const upstream = nonEmpty(opts.upstreamId);
  if (provider === "codex") {
    if (upstream) return sha256Hex(`codex:id:${upstream}`).slice(0, ACCOUNT_KEY_HEX_LEN);
    if (email) return computeCanonicalEmailHash("codex", email);
  } else {
    if (email) return computeCanonicalEmailHash(provider, email);
    if (upstream) return sha256Hex(`${provider}:id:${upstream}`).slice(0, ACCOUNT_KEY_HEX_LEN);
  }
  const payloadHash = sha256Hex(opts.normalizedPayload);
  return sha256Hex(`${provider}:cred:${payloadHash}`).slice(0, ACCOUNT_KEY_HEX_LEN);
}

/**
 * Builds a collision-free, human-distinguishable non-email identity hint (never contains `@` or secrets).
 * Example: `gmail · #1453` or `#a8d300`. Strictly passes `containsRawEmail === false`.
 */
export function deriveNonEmailIdentityHint(opts: {
  provider: ManagedAccountProvider;
  rawEmail?: string;
  maskedEmail?: string;
  canonicalEmailHash?: string;
  accountKey: string;
}): string {
  const email = normalizeCanonicalEmail(opts.rawEmail);
  const emailHash = opts.canonicalEmailHash ?? (email ? computeCanonicalEmailHash(opts.provider, email) : undefined);
  let domainBrand = "";
  const domainSource = email ?? opts.maskedEmail;
  if (domainSource && domainSource.includes("@")) {
    const domain = domainSource.split("@")[1]?.trim().toLowerCase() ?? "";
    const firstLabel = domain.split(".")[0]?.replace(/[^a-z0-9-]/g, "") ?? "";
    if (firstLabel.length >= 2 && firstLabel.length <= 16) domainBrand = firstLabel;
  }
  const fp = (emailHash ?? opts.accountKey).slice(0, emailHash ? IDENTITY_HINT_FINGERPRINT_LEN : IDENTITY_HINT_KEY_FALLBACK_LEN);
  const candidate = domainBrand ? `${domainBrand} · #${fp}` : `#${fp}`;
  if (containsRawEmail(candidate) || isSecretLikeAccountString(candidate)) {
    return `#${opts.accountKey.slice(0, IDENTITY_HINT_KEY_FALLBACK_LEN)}`;
  }
  return candidate;
}

/** Extracts identity metadata (including raw email for local hashing/reveal) from a vaulted `0o600` slot. */
export function extractIdentityFromSlotSnapshot(
  provider: ManagedAccountProvider,
  snap: VaultSnapshotLike | null,
): ExtractedSlotIdentity {
  if (!snap || !snap.rawContent.trim()) return { isUnifiedFormat: false };
  const isUnifiedFormat =
    provider === "google" &&
    (basename(snap.targetPath ?? "") === AGY_UNIFIED_TOKEN_FILE ||
      typeof snap.siblings?.[AGY_UNIFIED_TOKEN_FILE] === "string");

  if (provider === "google") {
    let info = parseAntigravityTokenPayload(snap.rawContent);
    if (!info.rawEmail && snap.siblings) {
      for (const sibRaw of Object.values(snap.siblings)) {
        const sibInfo = parseAntigravityTokenPayload(sibRaw);
        if (sibInfo.rawEmail || sibInfo.upstreamId) {
          info = {
            ...info,
            ...(sibInfo.rawEmail && !info.rawEmail ? { rawEmail: sibInfo.rawEmail } : {}),
            ...(sibInfo.upstreamId && !info.upstreamId ? { upstreamId: sibInfo.upstreamId } : {}),
            ...(sibInfo.plan && !info.plan ? { plan: sibInfo.plan } : {}),
          };
          if (info.rawEmail) break;
        }
      }
    }
    const rawEmail = normalizeCanonicalEmail(info.rawEmail);
    const canonicalEmailHash = rawEmail ? computeCanonicalEmailHash("google", rawEmail) : undefined;
    const maskedEmail = sanitizeAccountLabel(rawEmail);
    return {
      ...(rawEmail ? { rawEmail } : {}),
      ...(canonicalEmailHash ? { canonicalEmailHash } : {}),
      ...(maskedEmail ? { maskedEmail } : {}),
      ...(info.upstreamId ? { upstreamAccountId: info.upstreamId } : {}),
      ...(info.plan ? { plan: info.plan } : {}),
      isUnifiedFormat,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(snap.rawContent);
  } catch {
    return { isUnifiedFormat };
  }
  if (!isRecord(parsed)) return { isUnifiedFormat };

  if (provider === "codex") {
    const tokens = isRecord(parsed.tokens) ? parsed.tokens : {};
    const idJwt = decodeJwtPayload(tokens.id_token ?? tokens.idToken);
    const accJwt = decodeJwtPayload(tokens.access_token ?? tokens.accessToken);
    const authNs = isRecord(idJwt?.["https://api.openai.com/auth"])
      ? idJwt["https://api.openai.com/auth"]
      : isRecord(accJwt?.["https://api.openai.com/auth"])
        ? accJwt["https://api.openai.com/auth"]
        : null;
    const profileNs = isRecord(idJwt?.["https://api.openai.com/profile"])
      ? idJwt["https://api.openai.com/profile"]
      : null;
    const rawEmail = normalizeCanonicalEmail(
      nonEmpty(idJwt?.email) ??
        nonEmpty(profileNs?.email) ??
        nonEmpty(accJwt?.email) ??
        nonEmpty(parsed.email) ??
        nonEmpty(tokens.email),
    );
    const upstreamAccountId =
      nonEmpty(tokens.account_id ?? tokens.accountId ?? parsed.account_id) ??
      nonEmpty(authNs?.chatgpt_account_id ?? authNs?.user_id ?? idJwt?.sub ?? accJwt?.sub);
    const plan = nonEmpty(authNs?.chatgpt_plan_type ?? idJwt?.plan_type ?? parsed.plan_type ?? parsed.plan);
    const canonicalEmailHash = rawEmail ? computeCanonicalEmailHash("codex", rawEmail) : undefined;
    const maskedEmail = sanitizeAccountLabel(rawEmail);
    return {
      ...(rawEmail ? { rawEmail } : {}),
      ...(canonicalEmailHash ? { canonicalEmailHash } : {}),
      ...(maskedEmail ? { maskedEmail } : {}),
      ...(upstreamAccountId ? { upstreamAccountId } : {}),
      ...(plan ? { plan } : {}),
      isUnifiedFormat: true,
    };
  }

  // Claude: combine `claudeAiOauth` + optional `siblings["claude.json:oauthAccount"]`
  const oauthObj = isRecord(parsed.claudeAiOauth) ? parsed.claudeAiOauth : parsed;
  let claudeJsonOauth: Record<string, unknown> | null = null;
  const sibOauth = snap.siblings?.["claude.json:oauthAccount"];
  if (typeof sibOauth === "string") {
    try {
      const p: unknown = JSON.parse(sibOauth);
      if (isRecord(p)) claudeJsonOauth = p;
    } catch {
      // Ignore malformed sibling metadata.
    }
  }
  const jwt = decodeJwtPayload(oauthObj.accessToken ?? oauthObj.access_token ?? oauthObj.idToken ?? oauthObj.id_token);
  const rawEmail = normalizeCanonicalEmail(
    nonEmpty(claudeJsonOauth?.emailAddress ?? claudeJsonOauth?.email) ??
      nonEmpty(oauthObj.email ?? oauthObj.emailAddress ?? parsed.email ?? parsed.emailAddress) ??
      nonEmpty(jwt?.email),
  );
  const upstreamAccountId =
    nonEmpty(claudeJsonOauth?.accountUuid ?? claudeJsonOauth?.organizationUuid) ??
    nonEmpty(oauthObj.accountUuid ?? oauthObj.account_uuid ?? oauthObj.organizationUuid ?? parsed.accountUuid) ??
    nonEmpty(jwt?.sub);
  const plan =
    nonEmpty(oauthObj.subscriptionType ?? oauthObj.subscription_type ?? oauthObj.rateLimitTier) ??
    nonEmpty(claudeJsonOauth?.billingType ?? claudeJsonOauth?.seatTier ?? claudeJsonOauth?.userRateLimitTier);
  const canonicalEmailHash = rawEmail ? computeCanonicalEmailHash("claude", rawEmail) : undefined;
  const maskedEmail = sanitizeAccountLabel(rawEmail);
  return {
    ...(rawEmail ? { rawEmail } : {}),
    ...(canonicalEmailHash ? { canonicalEmailHash } : {}),
    ...(maskedEmail ? { maskedEmail } : {}),
    ...(upstreamAccountId ? { upstreamAccountId } : {}),
    ...(plan ? { plan } : {}),
    isUnifiedFormat: true,
  };
}

/** Lazily backfills `canonicalEmailHash` & collision-free `identityHint` on legacy vaults without touching secrets. */
export function backfillRegistryCanonicalMetadata(
  reg: ProviderVaultRegistryLike,
  readSlot: (id: string) => VaultSnapshotLike | null,
): boolean {
  let dirty = false;
  for (const rec of reg.accounts) {
    if (rec.canonicalEmailHash && rec.identityHint && !containsRawEmail(rec.identityHint)) continue;
    const snap = readSlot(rec.id);
    const idInfo = extractIdentityFromSlotSnapshot(reg.provider, snap);
    if (!rec.canonicalEmailHash && idInfo.canonicalEmailHash) {
      rec.canonicalEmailHash = idInfo.canonicalEmailHash;
      dirty = true;
    }
    if (!rec.upstreamAccountId && idInfo.upstreamAccountId) {
      rec.upstreamAccountId = idInfo.upstreamAccountId;
      dirty = true;
    }
    if (!rec.maskedEmail && idInfo.maskedEmail) {
      rec.maskedEmail = idInfo.maskedEmail;
      dirty = true;
    }
    const nextHint = deriveNonEmailIdentityHint({
      provider: reg.provider,
      rawEmail: idInfo.rawEmail,
      maskedEmail: rec.maskedEmail ?? idInfo.maskedEmail,
      canonicalEmailHash: rec.canonicalEmailHash,
      accountKey: rec.accountKey,
    });
    if (rec.identityHint !== nextHint) {
      rec.identityHint = nextHint;
      dirty = true;
    }
  }
  return dirty;
}

/** Computes canonical dedup group key for a stored record (same email merges legacy + unified splits). */
export function resolveDedupGroupKey(
  provider: ManagedAccountProvider,
  rec: Pick<StoredVaultAccountLike, "accountKey" | "canonicalEmailHash" | "upstreamAccountId">,
): string {
  if (rec.canonicalEmailHash) {
    if (provider === "codex" && rec.upstreamAccountId) {
      return `codex:${rec.canonicalEmailHash}:${rec.upstreamAccountId}`;
    }
    return `${provider}:${rec.canonicalEmailHash}`;
  }
  return `${provider}:key:${rec.accountKey}`;
}

/** Finds an existing slot matching an extracted credential (exact `accountKey` or same canonical email group). */
export function findMatchingVaultRecord<T extends StoredVaultAccountLike>(
  provider: ManagedAccountProvider,
  accounts: readonly T[],
  candidate: { accountKey: string; canonicalEmailHash?: string; upstreamAccountId?: string },
): T | undefined {
  const exact = accounts.find((a) => a.accountKey === candidate.accountKey);
  if (exact) return exact;
  if (!candidate.canonicalEmailHash) return undefined;
  return accounts.find((a) => {
    if (a.canonicalEmailHash !== candidate.canonicalEmailHash) return false;
    if (provider === "codex" && a.upstreamAccountId && candidate.upstreamAccountId) {
      return a.upstreamAccountId === candidate.upstreamAccountId;
    }
    return true;
  });
}

/** Computes `duplicateGroupId` & `duplicateCount` for any records colliding on canonical identity. */
export function computeDuplicateAnnotations(
  provider: ManagedAccountProvider,
  accounts: readonly StoredVaultAccountLike[],
): Map<string, DuplicateAnnotation> {
  const groups = new Map<string, StoredVaultAccountLike[]>();
  for (const rec of accounts) {
    const gk = resolveDedupGroupKey(provider, rec);
    const list = groups.get(gk);
    if (list) list.push(rec);
    else groups.set(gk, [rec]);
  }
  const out = new Map<string, DuplicateAnnotation>();
  for (const [gk, members] of groups.entries()) {
    if (members.length <= 1) continue;
    const groupId = `dup:${provider}:${sha256Hex(gk).slice(0, 8)}`;
    for (const m of members) {
      out.set(m.id, { duplicateGroupId: groupId, duplicateCount: members.length });
    }
  }
  return out;
}

function isCustomUserAlias(rec: StoredVaultAccountLike): boolean {
  const label = rec.label.trim();
  if (!label) return false;
  if (rec.maskedEmail && label === rec.maskedEmail) return false;
  if (label.startsWith(`${rec.provider}-`)) return false;
  if (label.includes("@")) return false;
  return Boolean(sanitizeRegisteredAccountLabel(label));
}

/**
 * Atomically merges duplicate slots in `reg` using deterministic winner priority:
 *   1. `isActive` slot
 *   2. Modern `-unified` snapshot format over legacy format
 *   3. Newest `lastSeenAt`
 *   4. Highest known `primaryRemainPct`
 *   5. Lexicographical `id` tie-breaker
 * Preserves custom user alias from any merged loser and deletes loser `.cred.json` files (unless `dryRun`).
 */
export function dedupProviderRegistryLocked(
  reg: ProviderVaultRegistryLike,
  readSlot: (id: string) => VaultSnapshotLike | null,
  removeSlotFile: (id: string) => void,
  opts?: { dryRun?: boolean },
): DedupMergeOutcome {
  backfillRegistryCanonicalMetadata(reg, readSlot);
  const groups = new Map<string, StoredVaultAccountLike[]>();
  for (const rec of reg.accounts) {
    const gk = resolveDedupGroupKey(reg.provider, rec);
    const list = groups.get(gk);
    if (list) list.push(rec);
    else groups.set(gk, [rec]);
  }

  let mergedCount = 0;
  const mergedGroups: AccountsDedupMergedGroup[] = [];
  const removedIds: string[] = [];
  const keptIds: string[] = [];
  const survivors: StoredVaultAccountLike[] = [];

  for (const members of groups.values()) {
    if (members.length === 1) {
      survivors.push(members[0]!);
      keptIds.push(members[0]!.id);
      continue;
    }
    const formatById = new Map<string, boolean>();
    for (const m of members) {
      formatById.set(m.id, extractIdentityFromSlotSnapshot(reg.provider, readSlot(m.id)).isUnifiedFormat);
    }

    const sorted = [...members].sort((a, b) => {
      const aActive = Number(a.id === reg.activeAccountId);
      const bActive = Number(b.id === reg.activeAccountId);
      if (aActive !== bActive) return bActive - aActive;
      const aUnified = Number(formatById.get(a.id) ?? false);
      const bUnified = Number(formatById.get(b.id) ?? false);
      if (aUnified !== bUnified) return bUnified - aUnified;
      if (a.lastSeenAt !== b.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
      const aRem = typeof a.primaryRemainPct === "number" ? a.primaryRemainPct : -1;
      const bRem = typeof b.primaryRemainPct === "number" ? b.primaryRemainPct : -1;
      if (aRem !== bRem) return bRem - aRem;
      return a.id.localeCompare(b.id);
    });

    const winner = sorted[0]!;
    const winnerIsUnified = formatById.get(winner.id) ?? false;
    const losers = sorted.slice(1);
    const loserIds = losers.map((l) => l.id);
    mergedCount += loserIds.length;
    mergedGroups.push({
      provider: reg.provider,
      canonicalEmailHash: winner.canonicalEmailHash ?? winner.accountKey,
      keptAccountId: winner.id,
      removedAccountIds: loserIds,
    });
    removedIds.push(...loserIds);
    keptIds.push(winner.id);

    if (opts?.dryRun) {
      survivors.push(...members);
      continue;
    }

    if (!isCustomUserAlias(winner)) {
      const customLoser = losers.find(isCustomUserAlias);
      if (customLoser) winner.label = customLoser.label;
    }
    for (const loser of losers) {
      if (!winner.maskedEmail && loser.maskedEmail) winner.maskedEmail = loser.maskedEmail;
      if (!winner.plan && loser.plan) winner.plan = loser.plan;
      if (!winner.canonicalEmailHash && loser.canonicalEmailHash) winner.canonicalEmailHash = loser.canonicalEmailHash;
      if (!winner.identityHint && loser.identityHint) winner.identityHint = loser.identityHint;
      const loserIsUnified = formatById.get(loser.id) ?? false;
      if (winner.status === "unprobed" && (!winnerIsUnified || loserIsUnified) && loser.quotaBars?.length) {
        winner.quotaBars = loser.quotaBars;
        winner.primaryRemainPct = loser.primaryRemainPct;
        winner.primaryResetAt = loser.primaryResetAt;
        winner.status = loser.status;
        winner.lastProbedAt = loser.lastProbedAt;
      }
      if (reg.activeAccountId === loser.id) reg.activeAccountId = winner.id;
      removeSlotFile(loser.id);
    }

    if (winner.canonicalEmailHash && reg.provider !== "codex") {
      const snap = readSlot(winner.id);
      const idInfo = extractIdentityFromSlotSnapshot(reg.provider, snap);
      if (idInfo.rawEmail) {
        winner.accountKey = deriveCanonicalAccountKey(reg.provider, {
          rawEmail: idInfo.rawEmail,
          upstreamId: idInfo.upstreamAccountId,
          normalizedPayload: snap?.rawContent ?? winner.credHash,
        });
      }
    }
    survivors.push(winner);
  }

  if (!opts?.dryRun) reg.accounts = survivors;
  return { provider: reg.provider, mergedCount, mergedGroups, removedIds, keptIds };
}
