/**
 * Desktop/HarmonyOS owner-only E2EE email reveal, privacy mask toggle,
 * 1-click canonical deduplication, and zero-knowledge cross-host pool sync client.
 *
 * Security invariants:
 * - Revealed owner emails live STRICTLY in volatile JS memory (`revealedEmails`) —
 *   NEVER persisted to localStorage/sessionStorage, NEVER logged, NEVER sent back to Relay.
 * - Cross-host credential sync passes ONLY opaque `AccountE2eeWireEnvelope` ciphertexts
 *   between `sourceHost` and `targetHost`; Desktop viewer memory never sees plaintext tokens.
 */

import { useSyncExternalStore } from "react";
import {
  generateAccountSyncKeypair,
  openAccountRevealLabels,
  type AccountsDedupResult,
  type AccountsRevealLabelsResult,
  type AccountsSyncBeginReceiveResult,
  type AccountsSyncExportSealedResult,
  type AccountsSyncImportSealedResult,
  type ManagedAccountProvider,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  switchAndRecoverAccount,
  type AccountsSwitchAndRecoverParams,
  type AccountsSwitchAndRecoverResult,
  type RawRpcCaller,
} from "./accountRecoveryClient";
import {
  ACCOUNTS_RPC_TIMEOUT_MS,
  applyHostAccountsUpdate,
  fetchHostAccounts,
  fetchMultiHostAccounts,
} from "./accountRegistryStore";
import type { HostQuotaTarget } from "./hostQuotasStore";
import { rpcCall } from "./relay";

const PRIVACY_MASK_STORAGE_KEY = "atmamis.quotas.privacyMask";
const ACCOUNT_POOL_SYNC_RPC_TIMEOUT_MS = 20_000;
const EMPTY_EMAIL_MAP: ReadonlyMap<string, string> = new Map();

// Volatile in-memory-only owner email cache (`${hostId}:${accountId}` -> raw email).
let revealedEmails = new Map<string, string>();
let privacyMaskEnabled = readInitialPrivacyMask();
let revealSeq = 0;
const revealInFlight = new Map<string, Promise<number>>();
const syncStoreListeners = new Set<() => void>();

function readInitialPrivacyMask(): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    return window.localStorage.getItem(PRIVACY_MASK_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function emitPoolSyncStore(): void {
  for (const fn of syncStoreListeners) fn();
}

function subscribePoolSyncStore(cb: () => void): () => void {
  syncStoreListeners.add(cb);
  return () => {
    syncStoreListeners.delete(cb);
  };
}

function invokePoolRpc<TResult>(
  hostId: string,
  method: string,
  params: unknown,
  timeoutMs: number,
  rpcImpl?: RawRpcCaller,
): Promise<TResult> {
  return (rpcImpl ?? (rpcCall as unknown as RawRpcCaller))(hostId, method, params, timeoutMs) as Promise<TResult>;
}

export function revealedEmailKey(hostId: string | undefined, accountId: string): string {
  return `${(hostId ?? "").trim()}:${accountId.trim()}`;
}

export function getRevealedAccountEmail(hostId: string | undefined, accountId: string): string | undefined {
  return revealedEmails.get(revealedEmailKey(hostId, accountId)) ?? revealedEmails.get(revealedEmailKey("", accountId));
}

export function useRevealedAccountEmails(): ReadonlyMap<string, string> {
  return useSyncExternalStore(subscribePoolSyncStore, () => revealedEmails, () => EMPTY_EMAIL_MAP);
}

export function getPrivacyMaskEnabled(): boolean {
  return privacyMaskEnabled;
}

export function setPrivacyMaskEnabled(masked: boolean): void {
  const next = Boolean(masked);
  if (next === privacyMaskEnabled) return;
  privacyMaskEnabled = next;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(PRIVACY_MASK_STORAGE_KEY, next ? "1" : "0");
    }
  } catch {
    // Ignore restricted storage environments.
  }
  emitPoolSyncStore();
}

export function togglePrivacyMaskEnabled(): boolean {
  setPrivacyMaskEnabled(!privacyMaskEnabled);
  return privacyMaskEnabled;
}

export function usePrivacyMask(): boolean {
  return useSyncExternalStore(subscribePoolSyncStore, () => privacyMaskEnabled, () => false);
}

export function resetAccountPoolSyncStateForTest(): void {
  revealedEmails = new Map();
  privacyMaskEnabled = false;
  revealInFlight.clear();
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(PRIVACY_MASK_STORAGE_KEY);
    }
  } catch {
    // Ignore.
  }
  emitPoolSyncStore();
}

/**
 * Fetches owner-only E2EE-sealed account emails from `hosts` using an ephemeral client
 * X25519 keypair and decrypts them strictly into volatile in-memory state.
 * Unsupported / empty hostd responses are silently ignored with zero errors or toasts.
 */
export async function revealOwnerAccountEmails(
  hosts: readonly HostQuotaTarget[],
  opts?: { provider?: ManagedAccountProvider; rpcCallImpl?: RawRpcCaller },
): Promise<number> {
  const targets = hosts.filter((h) => Boolean(h?.id?.trim()));
  if (targets.length === 0) return 0;

  let totalRevealed = 0;
  await Promise.all(
    targets.map(async (host) => {
      const hostId = host.id.trim();
      const flightKey = `${hostId}:${opts?.provider ?? "all"}`;
      const existing = revealInFlight.get(flightKey);
      if (existing) {
        totalRevealed += await existing;
        return;
      }
      let job!: Promise<number>;
      job = (async (): Promise<number> => {
        try {
          const kp = generateAccountSyncKeypair();
          const sessionId = `rev-${Date.now().toString(36)}-${++revealSeq}`;
          const res = await invokePoolRpc<AccountsRevealLabelsResult>(
            hostId,
            "accounts.revealLabels",
            {
              ...(opts?.provider ? { provider: opts.provider } : {}),
              sessionId,
              viewerPublicKeyB64: kp.publicKeyB64,
            },
            ACCOUNTS_RPC_TIMEOUT_MS,
            opts?.rpcCallImpl,
          );
          if (!res || res.ok !== true || !res.sealed) return 0;
          const opened = openAccountRevealLabels({
            hostId: res.hostId || hostId,
            sessionId: res.sessionId || sessionId,
            viewerPrivateKey: kp.privateKey,
            sealed: res.sealed,
          });
          const entries = Object.entries(opened.emailsByAccountId ?? {}).filter(
            ([id, email]) => Boolean(id.trim()) && typeof email === "string" && email.includes("@"),
          );
          if (entries.length === 0) return 0;
          const next = new Map(revealedEmails);
          for (const [acctId, email] of entries) {
            next.set(revealedEmailKey(hostId, acctId), email.trim());
          }
          revealedEmails = next;
          emitPoolSyncStore();
          return entries.length;
        } catch {
          return 0;
        } finally {
          if (revealInFlight.get(flightKey) === job) revealInFlight.delete(flightKey);
        }
      })();
      revealInFlight.set(flightKey, job);
      totalRevealed += await job;
    }),
  );
  return totalRevealed;
}

export interface AccountDisplayIdentity {
  primaryText: string;
  secondaryEmail?: string;
  identityHint?: string;
  isRevealed: boolean;
}

/**
 * Resolves the visible account identity respecting `privacyMask`:
 * - Clear mode (`!privacyMask`) with decrypted owner email shows clear email directly.
 * - Masked mode (`privacyMask`) or unrevealed fallback shows `maskedEmail` + collision-free `identityHint`.
 */
export function resolveAccountDisplayIdentity(
  acct: Pick<RegisteredAccountView, "id" | "hostId" | "label" | "maskedEmail" | "identityHint">,
  revealedMap: ReadonlyMap<string, string>,
  privacyMask: boolean,
): AccountDisplayIdentity {
  const revealed =
    revealedMap.get(revealedEmailKey(acct.hostId, acct.id)) ??
    revealedMap.get(revealedEmailKey("", acct.id));
  if (!privacyMask && revealed) {
    const labelClean = (acct.label ?? "").trim();
    const isCustomAlias =
      Boolean(labelClean) &&
      labelClean !== acct.maskedEmail &&
      !labelClean.includes("@") &&
      !labelClean.includes("***");
    return {
      primaryText: isCustomAlias ? labelClean : revealed,
      ...(isCustomAlias ? { secondaryEmail: revealed } : {}),
      isRevealed: true,
    };
  }
  const primaryText = (acct.label || acct.maskedEmail || acct.id || "").trim();
  const secondaryEmail =
    acct.maskedEmail && acct.maskedEmail.trim() && acct.maskedEmail.trim() !== primaryText
      ? acct.maskedEmail.trim()
      : undefined;
  return {
    primaryText,
    ...(secondaryEmail ? { secondaryEmail } : {}),
    ...(acct.identityHint?.trim() ? { identityHint: acct.identityHint.trim() } : {}),
    isRevealed: false,
  };
}

export interface DuplicatePoolSummary {
  duplicateSlotCount: number;
  duplicateGroupCount: number;
  hostIdsWithDuplicates: string[];
}

export function countDuplicateAccountSlots(accounts: readonly RegisteredAccountView[]): DuplicatePoolSummary {
  const byGroup = new Map<string, { hostId: string; count: number; declaredCount: number }>();
  for (const acct of accounts) {
    const hostId = (acct.hostId ?? "").trim();
    const groupToken = acct.duplicateGroupId?.trim() || acct.canonicalEmailHash?.trim();
    if (!groupToken) continue;
    const key = `${hostId}|${acct.provider}|${groupToken}`;
    const existing = byGroup.get(key);
    const declared = typeof acct.duplicateCount === "number" && acct.duplicateCount > 1 ? acct.duplicateCount : 1;
    if (existing) {
      existing.count += 1;
      existing.declaredCount = Math.max(existing.declaredCount, declared);
    } else {
      byGroup.set(key, { hostId, count: 1, declaredCount: declared });
    }
  }
  let duplicateSlotCount = 0;
  let duplicateGroupCount = 0;
  const hostIds = new Set<string>();
  for (const g of byGroup.values()) {
    const effective = Math.max(g.count, g.declaredCount);
    if (effective > 1) {
      duplicateGroupCount += 1;
      duplicateSlotCount += effective - 1;
      if (g.hostId) hostIds.add(g.hostId);
    }
  }
  return { duplicateSlotCount, duplicateGroupCount, hostIdsWithDuplicates: [...hostIds] };
}

export function isAccountSlotDuplicate(
  acct: RegisteredAccountView,
  allAccounts: readonly RegisteredAccountView[],
): boolean {
  if (Boolean(acct.duplicateGroupId) || (typeof acct.duplicateCount === "number" && acct.duplicateCount > 1)) {
    return true;
  }
  const hash = acct.canonicalEmailHash?.trim();
  if (!hash) return false;
  let matches = 0;
  for (const other of allAccounts) {
    if (other.provider === acct.provider && (other.hostId ?? "") === (acct.hostId ?? "") && other.canonicalEmailHash === hash) {
      matches += 1;
      if (matches > 1) return true;
    }
  }
  return false;
}

export function computeSyncedHostNames(
  acct: RegisteredAccountView,
  allAccounts: readonly RegisteredAccountView[],
  hostById: ReadonlyMap<string, HostQuotaTarget>,
): { hostIds: string[]; hostNames: string[]; count: number } {
  const ids = new Set<string>();
  if (acct.hostId?.trim()) ids.add(acct.hostId.trim());
  for (const hid of acct.syncedHostIds ?? []) {
    if (hid?.trim()) ids.add(hid.trim());
  }
  const hash = acct.canonicalEmailHash?.trim();
  const key = acct.accountKey?.trim();
  for (const other of allAccounts) {
    if (other.provider !== acct.provider || !other.hostId?.trim()) continue;
    const sameIdentity =
      (Boolean(hash) && other.canonicalEmailHash?.trim() === hash) ||
      (!hash && Boolean(key) && other.accountKey?.trim() === key);
    if (sameIdentity) ids.add(other.hostId.trim());
  }
  const hostIds = [...ids].sort((a, b) => a.localeCompare(b));
  const hostNames = hostIds.map((id) => hostById.get(id)?.name || (id === acct.hostId ? acct.hostName : undefined) || id);
  return { hostIds, hostNames, count: hostIds.length };
}

/** Runs `accounts.dedup` on one host and refreshes its registered account snapshot. */
export async function dedupHostAccounts(
  host: HostQuotaTarget,
  provider?: ManagedAccountProvider,
  opts?: { rpcCallImpl?: RawRpcCaller; fetchHostAccountsImpl?: typeof fetchHostAccounts },
): Promise<AccountsDedupResult> {
  const res = await invokePoolRpc<AccountsDedupResult>(
    host.id,
    "accounts.dedup",
    provider ? { provider } : {},
    ACCOUNTS_RPC_TIMEOUT_MS,
    opts?.rpcCallImpl,
  );
  if (res?.ok && Array.isArray(res.accounts)) {
    applyHostAccountsUpdate(host, res.accounts, provider);
  } else if (res?.ok) {
    await (opts?.fetchHostAccountsImpl ?? fetchHostAccounts)(host, { forceRefresh: true, sweepStandby: false }).catch(() => undefined);
  }
  return res;
}

export interface DedupAllHostsSummary {
  ok: boolean;
  totalMerged: number;
  hostCount: number;
  errors: string[];
}

export async function dedupAllHostsAccounts(
  hosts: readonly HostQuotaTarget[],
  provider?: ManagedAccountProvider,
  opts?: { rpcCallImpl?: RawRpcCaller; fetchHostAccountsImpl?: typeof fetchHostAccounts },
): Promise<DedupAllHostsSummary> {
  let totalMerged = 0;
  let hostCount = 0;
  const errors: string[] = [];
  for (const host of hosts) {
    try {
      const res = await dedupHostAccounts(host, provider, opts);
      if (res?.ok) {
        hostCount += 1;
        totalMerged += res.mergedCount ?? 0;
      } else if (res?.error) {
        errors.push(`${host.name}: ${res.error}`);
      }
    } catch (err) {
      errors.push(`${host.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!privacyMaskEnabled) void revealOwnerAccountEmails(hosts, { provider, rpcCallImpl: opts?.rpcCallImpl });
  return { ok: errors.length === 0, totalMerged, hostCount, errors };
}

export interface PairSyncResult {
  ok: boolean;
  imported: number;
  updated: number;
  skipped: number;
  itemCount: number;
  accounts?: RegisteredAccountView[];
  error?: string;
}

/**
 * Zero-Knowledge E2EE credential pool sync between `sourceHost` and `targetHost`:
 * `beginReceive` (target) -> `exportSealed` (source) -> `importSealed` (target).
 */
export async function syncProviderPoolBetweenHosts(
  sourceHost: HostQuotaTarget,
  targetHost: HostQuotaTarget,
  opts?: { provider?: ManagedAccountProvider; accountIds?: string[]; rpcCallImpl?: RawRpcCaller },
): Promise<PairSyncResult> {
  const begin = await invokePoolRpc<AccountsSyncBeginReceiveResult>(
    targetHost.id,
    "accounts.sync.beginReceive",
    { sourceHostId: sourceHost.id, ...(opts?.provider ? { provider: opts.provider } : {}) },
    ACCOUNT_POOL_SYNC_RPC_TIMEOUT_MS,
    opts?.rpcCallImpl,
  );
  if (!begin?.ok || !begin.sessionId || !begin.recipientPublicKeyB64) {
    return { ok: false, imported: 0, updated: 0, skipped: 0, itemCount: 0, error: begin?.error || "目标主机拒绝接收同步会话" };
  }
  const exported = await invokePoolRpc<AccountsSyncExportSealedResult>(
    sourceHost.id,
    "accounts.sync.exportSealed",
    {
      targetHostId: begin.targetHostId || targetHost.id,
      sessionId: begin.sessionId,
      recipientPublicKeyB64: begin.recipientPublicKeyB64,
      ...(opts?.provider ? { provider: opts.provider } : {}),
      ...(opts?.accountIds?.length ? { accountIds: opts.accountIds } : {}),
    },
    ACCOUNT_POOL_SYNC_RPC_TIMEOUT_MS,
    opts?.rpcCallImpl,
  );
  if (!exported?.ok) {
    return { ok: false, imported: 0, updated: 0, skipped: 0, itemCount: 0, error: exported?.error || "来源主机导出加密包失败" };
  }
  if (!exported.sealed || exported.itemCount === 0) {
    return { ok: true, imported: 0, updated: 0, skipped: 0, itemCount: 0 };
  }
  const imported = await invokePoolRpc<AccountsSyncImportSealedResult>(
    targetHost.id,
    "accounts.sync.importSealed",
    {
      sourceHostId: exported.sourceHostId || sourceHost.id,
      sessionId: begin.sessionId,
      sealed: exported.sealed,
      overwriteActive: false,
    },
    ACCOUNT_POOL_SYNC_RPC_TIMEOUT_MS,
    opts?.rpcCallImpl,
  );
  if (!imported?.ok) {
    return { ok: false, imported: 0, updated: 0, skipped: 0, itemCount: exported.itemCount, error: imported?.error || "目标主机导入加密包失败" };
  }
  if (Array.isArray(imported.accounts)) {
    applyHostAccountsUpdate(targetHost, imported.accounts, opts?.provider);
  }
  return {
    ok: true,
    imported: imported.imported ?? 0,
    updated: imported.updated ?? 0,
    skipped: imported.skipped ?? 0,
    itemCount: exported.itemCount,
    accounts: imported.accounts,
  };
}

export interface AccountPoolSyncSummary {
  ok: boolean;
  hostCount: number;
  imported: number;
  updated: number;
  skipped: number;
  errors: string[];
}

/** Synchronizes managed account pools across all online hosts via E2EE host-to-host envelopes. */
export async function syncProviderPoolAcrossHosts(
  hosts: readonly HostQuotaTarget[],
  opts?: {
    provider?: ManagedAccountProvider;
    accounts?: readonly RegisteredAccountView[];
    rpcCallImpl?: RawRpcCaller;
  },
): Promise<AccountPoolSyncSummary> {
  const unique = hosts.filter((h, i, arr) => Boolean(h?.id?.trim()) && arr.findIndex((x) => x.id === h.id) === i);
  if (unique.length < 2) {
    return { ok: false, hostCount: unique.length, imported: 0, updated: 0, skipped: 0, errors: ["需要至少 2 台在线电脑才能跨设备同步"] };
  }
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const source of unique) {
    if (opts?.accounts) {
      const hasSwitchable = opts.accounts.some(
        (a) => a.hostId === source.id && a.switchable && (!opts.provider || a.provider === opts.provider),
      );
      if (!hasSwitchable) continue;
    }
    for (const target of unique) {
      if (target.id === source.id) continue;
      try {
        const res = await syncProviderPoolBetweenHosts(source, target, {
          provider: opts?.provider,
          rpcCallImpl: opts?.rpcCallImpl,
        });
        if (res.ok) {
          imported += res.imported;
          updated += res.updated;
          skipped += res.skipped;
        } else if (res.error) {
          errors.push(`${source.name} → ${target.name}：${res.error}`);
        }
      } catch (err) {
        errors.push(`${source.name} → ${target.name}：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (!opts?.rpcCallImpl) {
    await fetchMultiHostAccounts(unique, { forceRefresh: true, sweepStandby: false }).catch(() => undefined);
  }
  if (!privacyMaskEnabled) void revealOwnerAccountEmails(unique, { provider: opts?.provider, rpcCallImpl: opts?.rpcCallImpl });
  return { ok: errors.length === 0, hostCount: unique.length, imported, updated, skipped, errors };
}

/** Pulls one standby account from `sourceHost` -> `targetHost` via E2EE sync, then switches + recovers on `targetHost`. */
export async function syncSingleAccountAndSwitch(
  sourceHost: HostQuotaTarget,
  targetHost: HostQuotaTarget,
  account: RegisteredAccountView,
  recoverParams?: Partial<Omit<AccountsSwitchAndRecoverParams, "provider" | "accountId">>,
  opts?: { rpcCallImpl?: RawRpcCaller },
): Promise<AccountsSwitchAndRecoverResult> {
  const synced = await syncProviderPoolBetweenHosts(sourceHost, targetHost, {
    provider: account.provider,
    accountIds: [account.id],
    rpcCallImpl: opts?.rpcCallImpl,
  });
  if (!synced.ok) {
    return {
      ok: false,
      provider: account.provider,
      switched: false,
      rolledBack: false,
      error: synced.error || `从 ${sourceHost.name} 拉取加密凭据失败`,
      summaryText: synced.error || `从 ${sourceHost.name} 拉取加密凭据失败`,
    };
  }
  const targetAccounts = synced.accounts ?? (await fetchHostAccounts(targetHost, { forceRefresh: true, sweepStandby: false })).accounts;
  const matched = targetAccounts.find(
    (a) =>
      a.provider === account.provider &&
      ((account.canonicalEmailHash && a.canonicalEmailHash === account.canonicalEmailHash) ||
        (account.accountKey && a.accountKey === account.accountKey) ||
        a.id === account.id),
  );
  const targetAccountId = matched?.id ?? account.id;
  return switchAndRecoverAccount(
    targetHost,
    {
      provider: account.provider,
      accountId: targetAccountId,
      recoverStuck: true,
      scope: "stuck_and_idle",
      autoContinue: true,
      trigger: "manual",
      ...recoverParams,
    },
    { rpcCallImpl: opts?.rpcCallImpl, ...(opts?.rpcCallImpl ? { fetchHostQuotasImpl: async () => null as never, fetchHostAccountsImpl: async () => ({ accounts: targetAccounts, updatedAt: Date.now(), loading: false }) } : {}) },
  );
}

/** Finds the highest-headroom switchable standby on ANOTHER online host when local host has no standby. */
export function findCrossHostStandbyCandidate(
  provider: ManagedAccountProvider,
  targetHostId: string,
  allAccounts: readonly RegisteredAccountView[],
  nowMs = Date.now(),
): { account: RegisteredAccountView; sourceHostId: string; remainPct: number | null } | null {
  const localActiveHashes = new Set<string>();
  for (const a of allAccounts) {
    if (a.provider === provider && a.hostId === targetHostId && a.isActive) {
      if (a.canonicalEmailHash) localActiveHashes.add(a.canonicalEmailHash);
      if (a.accountKey) localActiveHashes.add(a.accountKey);
    }
  }
  const candidates: RegisteredAccountView[] = [];
  for (const acct of allAccounts) {
    if (acct.provider !== provider || !acct.hostId || acct.hostId === targetHostId) continue;
    if (!acct.switchable || acct.slotAvailable === false) continue;
    if (acct.status === "expired" || acct.status === "signed_out") continue;
    if (typeof acct.retryAfterUntilMs === "number" && acct.retryAfterUntilMs > nowMs) continue;
    if (acct.canonicalEmailHash && localActiveHashes.has(acct.canonicalEmailHash)) continue;
    if (!acct.canonicalEmailHash && acct.accountKey && localActiveHashes.has(acct.accountKey)) continue;
    const rem = typeof acct.primaryRemainPct === "number" && Number.isFinite(acct.primaryRemainPct) ? acct.primaryRemainPct : null;
    if (rem !== null && rem <= 0) continue;
    candidates.push(acct);
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (b.primaryRemainPct ?? -1) - (a.primaryRemainPct ?? -1) || (b.lastProbedAt ?? 0) - (a.lastProbedAt ?? 0));
  const best = candidates[0]!;
  return {
    account: best,
    sourceHostId: best.hostId!,
    remainPct: typeof best.primaryRemainPct === "number" && Number.isFinite(best.primaryRemainPct) ? best.primaryRemainPct : null,
  };
}
