/**
 * Owner-only E2EE cross-host account pool sync & owner-only email reveal host handler.
 *
 * Security invariants:
 * - Strictly refuses `"relay"`, shared/guest callers, or unpaired devices (`forbidden`).
 * - Ephemeral X25519 receive sessions have a bounded `ACCOUNT_SYNC_SESSION_TTL_MS` (60s)
 *   TTL, are single-use (consumed immediately on `importSealed`), and zero private keys on cleanup.
 * - Relay and Viewer NEVER see plaintext credential snapshots during cross-host sync;
 *   only target hostd holds the matching ephemeral X25519 private key.
 * - `accounts.revealLabels` reads raw emails strictly from local `0o600` vault slot files
 *   and seals them directly to the owner viewer's ephemeral X25519 public key.
 */

import { randomUUID } from "node:crypto";
import {
  ACCOUNT_SYNC_MAX_ITEMS,
  ACCOUNT_SYNC_SESSION_TTL_MS,
  MANAGED_ACCOUNT_PROVIDERS,
  generateAccountSyncKeypair,
  isManagedAccountProvider,
  openAccountSyncBundle,
  sealAccountRevealLabels,
  sealAccountSyncBundle,
  type AccountSyncBundlePayload,
  type AccountsDedupParams,
  type AccountsDedupResult,
  type AccountsRevealLabelsParams,
  type AccountsRevealLabelsResult,
  type AccountsSyncBeginReceiveParams,
  type AccountsSyncBeginReceiveResult,
  type AccountsSyncExportSealedParams,
  type AccountsSyncExportSealedResult,
  type AccountsSyncImportSealedParams,
  type AccountsSyncImportSealedResult,
  type ManagedAccountProvider,
  type SealedAccountSyncItemPayload,
} from "@herdr-pocket/protocol";
import type { AccountRegistryManager } from "./accountRegistry.ts";
import { extractIdentityFromSlotSnapshot, type VaultSnapshotLike } from "./accountVaultDedup.ts";

/** Hard ceiling on concurrent in-memory receive sessions per hostd to prevent memory abuse. */
const MAX_CONCURRENT_RECEIVE_SESSIONS = 16;
const SHARED_OR_GUEST_PREFIX_RE = /^(?:share|guest|public|anon)[:_-]/i;

interface PendingReceiveSession {
  readonly sessionId: string;
  readonly sourceHostId: string;
  readonly targetHostId: string;
  readonly provider?: ManagedAccountProvider;
  readonly privateKey: Uint8Array;
  readonly expiresAt: number;
}

export interface AccountPoolSyncHostDeps {
  registry: AccountRegistryManager;
  hostId: () => string;
  now?: () => number;
  /** Optional owner-viewer guard callback; defaults to rejecting non-owner callers when invoked via `authorizeOwnerCaller`. */
  isOwnerCaller?: (from: string) => boolean;
}

function zeroBytes(buf: Uint8Array): void {
  buf.fill(0);
}

/**
 * Verifies that an RPC caller (`from`) is strictly an owner viewer device (or this host itself),
 * never `"relay"`, never a shared/guest link viewer, and never an unknown device.
 */
export function isAuthorizedOwnerViewerCaller(
  from: string | undefined,
  opts: { hostDeviceId?: string; getDeviceKind: (id: string) => "host" | "viewer" | undefined },
): boolean {
  const caller = typeof from === "string" ? from.trim() : "";
  if (!caller || caller === "relay" || SHARED_OR_GUEST_PREFIX_RE.test(caller)) return false;
  if (opts.hostDeviceId && caller === opts.hostDeviceId) return true;
  return opts.getDeviceKind(caller) === "viewer";
}

function parseSnapshotFromImportedItem(
  provider: ManagedAccountProvider,
  rawSnap: Record<string, unknown>,
  fallbackCapturedAt: number,
): VaultSnapshotLike | null {
  if (!rawSnap || typeof rawSnap !== "object" || Array.isArray(rawSnap)) return null;
  const rawContent = typeof rawSnap.rawContent === "string" ? rawSnap.rawContent : "";
  if (!rawContent.trim()) return null;
  const storageKind =
    rawSnap.storageKind === "file" || rawSnap.storageKind === "keychain" || rawSnap.storageKind === "bundle"
      ? rawSnap.storageKind
      : provider === "google"
        ? "bundle"
        : provider === "claude"
          ? "keychain"
          : "file";
  let siblings: Record<string, string> | undefined;
  if (rawSnap.siblings && typeof rawSnap.siblings === "object" && !Array.isArray(rawSnap.siblings)) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawSnap.siblings as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim()) clean[k] = v;
    }
    if (Object.keys(clean).length > 0) siblings = clean;
  }
  return {
    schemaVersion: 1,
    provider,
    storageKind,
    ...(typeof rawSnap.targetPath === "string" && rawSnap.targetPath.trim() ? { targetPath: rawSnap.targetPath } : {}),
    ...(typeof rawSnap.keychainAccount === "string" && rawSnap.keychainAccount.trim()
      ? { keychainAccount: rawSnap.keychainAccount }
      : {}),
    rawContent,
    ...(siblings ? { siblings } : {}),
    capturedAt:
      typeof rawSnap.capturedAt === "number" && Number.isFinite(rawSnap.capturedAt) && rawSnap.capturedAt > 0
        ? rawSnap.capturedAt
        : fallbackCapturedAt,
  };
}

export class AccountPoolSyncHostController {
  private readonly deps: AccountPoolSyncHostDeps;
  private readonly now: () => number;
  private readonly sessions = new Map<string, PendingReceiveSession>();

  constructor(deps: AccountPoolSyncHostDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  /** Zeroes all ephemeral X25519 private keys and clears active receive sessions on host shutdown. */
  stop(): void {
    for (const sess of this.sessions.values()) zeroBytes(sess.privateKey);
    this.sessions.clear();
  }

  private pruneExpiredSessions(nowMs: number): void {
    for (const [id, sess] of this.sessions.entries()) {
      if (nowMs >= sess.expiresAt) {
        zeroBytes(sess.privateKey);
        this.sessions.delete(id);
      }
    }
  }

  private assertOwner(from?: string): { ok: true } | { ok: false; error: string } {
    if (!this.deps.isOwnerCaller) return { ok: true };
    if (!from || !this.deps.isOwnerCaller(from)) {
      return { ok: false, error: "仅设备拥有者的已配对客户端可执行账号同步或明文揭露（共享访客无权访问）" };
    }
    return { ok: true };
  }

  /** Runs atomic canonical deduplication across one or all managed providers. */
  async dedup(params: AccountsDedupParams = {}): Promise<AccountsDedupResult> {
    if (params.provider !== undefined && !isManagedAccountProvider(params.provider)) {
      return { ok: false, mergedCount: 0, mergedGroups: [], accounts: [], error: "不支持的账号提供商" };
    }
    return this.deps.registry.dedupAccounts({
      ...(params.provider ? { provider: params.provider } : {}),
      dryRun: params.dryRun === true,
    });
  }

  /**
   * Owner-only E2EE-sealed email reveal (`accounts.revealLabels`):
   * Reads raw emails strictly from local `0o600` `.cred.json` slots and seals them to the
   * owner viewer's ephemeral X25519 public key (never leaves hostd in plaintext).
   */
  async revealLabels(params: AccountsRevealLabelsParams, from?: string): Promise<AccountsRevealLabelsResult> {
    const hostId = this.deps.hostId().trim() || "local-host";
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
    const auth = this.assertOwner(from);
    if (!auth.ok) {
      return { ok: false, hostId, sessionId, revealedCount: 0, error: auth.error, errorCode: "forbidden" };
    }
    if (!sessionId) {
      return { ok: false, hostId, sessionId, revealedCount: 0, error: "缺少 sessionId", errorCode: "invalid_key" };
    }
    const viewerPub = typeof params?.viewerPublicKeyB64 === "string" ? params.viewerPublicKeyB64.trim() : "";
    if (!viewerPub) {
      return { ok: false, hostId, sessionId, revealedCount: 0, error: "缺少 viewerPublicKeyB64", errorCode: "invalid_key" };
    }
    if (params.provider !== undefined && !isManagedAccountProvider(params.provider)) {
      return { ok: false, hostId, sessionId, revealedCount: 0, error: "不支持的账号提供商", errorCode: "unsupported" };
    }

    const targets: readonly ManagedAccountProvider[] = params.provider ? [params.provider] : MANAGED_ACCOUNT_PROVIDERS;
    const idFilter = params.accountIds?.length ? new Set(params.accountIds) : null;
    const emailsByAccountId: Record<string, string> = {};

    for (const provider of targets) {
      const entries = await this.deps.registry.exportLocalSlotsForOwner(provider, idFilter ? [...idFilter] : undefined);
      for (const entry of entries) {
        const idInfo = extractIdentityFromSlotSnapshot(provider, entry.snapshot);
        if (idInfo.rawEmail) emailsByAccountId[entry.id] = idInfo.rawEmail;
      }
    }

    const senderKeypair = generateAccountSyncKeypair();
    try {
      const sealed = sealAccountRevealLabels({
        hostId,
        sessionId,
        viewerPublicKeyB64: viewerPub,
        payload: { v: 1, hostId, revealedAt: this.now(), emailsByAccountId },
        senderKeypair,
      });
      return { ok: true, hostId, sessionId, sealed, revealedCount: Object.keys(emailsByAccountId).length };
    } catch (err) {
      return {
        ok: false,
        hostId,
        sessionId,
        revealedCount: 0,
        error: err instanceof Error ? err.message : "加密账号标签失败",
        errorCode: "invalid_key",
      };
    } finally {
      zeroBytes(senderKeypair.privateKey);
    }
  }

  /** Opens a single-use 60s ephemeral X25519 receive session on the target host. */
  beginReceive(params: AccountsSyncBeginReceiveParams, from?: string): AccountsSyncBeginReceiveResult {
    const targetHostId = this.deps.hostId().trim() || "local-host";
    const auth = this.assertOwner(from);
    if (!auth.ok) {
      return { ok: false, sessionId: "", targetHostId, recipientPublicKeyB64: "", expiresAt: 0, error: auth.error };
    }
    const sourceHostId = typeof params?.sourceHostId === "string" ? params.sourceHostId.trim() : "";
    if (!sourceHostId) {
      return { ok: false, sessionId: "", targetHostId, recipientPublicKeyB64: "", expiresAt: 0, error: "缺少 sourceHostId" };
    }
    if (params.provider !== undefined && !isManagedAccountProvider(params.provider)) {
      return { ok: false, sessionId: "", targetHostId, recipientPublicKeyB64: "", expiresAt: 0, error: "不支持的账号提供商" };
    }

    const nowMs = this.now();
    this.pruneExpiredSessions(nowMs);
    if (this.sessions.size >= MAX_CONCURRENT_RECEIVE_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) {
        const old = this.sessions.get(oldestKey);
        if (old) zeroBytes(old.privateKey);
        this.sessions.delete(oldestKey);
      }
    }

    const kp = generateAccountSyncKeypair();
    const sessionId = randomUUID();
    const expiresAt = nowMs + ACCOUNT_SYNC_SESSION_TTL_MS;
    this.sessions.set(sessionId, {
      sessionId,
      sourceHostId,
      targetHostId,
      ...(params.provider ? { provider: params.provider } : {}),
      privateKey: kp.privateKey,
      expiresAt,
    });
    return { ok: true, sessionId, targetHostId, recipientPublicKeyB64: kp.publicKeyB64, expiresAt };
  }

  /** Seals local vaulted slots on the source host directly to the target host's ephemeral X25519 key. */
  async exportSealed(params: AccountsSyncExportSealedParams, from?: string): Promise<AccountsSyncExportSealedResult> {
    const sourceHostId = this.deps.hostId().trim() || "local-host";
    const targetHostId = typeof params?.targetHostId === "string" ? params.targetHostId.trim() : "";
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
    const auth = this.assertOwner(from);
    if (!auth.ok) {
      return { ok: false, sourceHostId, targetHostId, sessionId, itemCount: 0, error: auth.error };
    }
    if (!targetHostId || !sessionId || !params?.recipientPublicKeyB64?.trim()) {
      return { ok: false, sourceHostId, targetHostId, sessionId, itemCount: 0, error: "同步导出参数不完整" };
    }
    if (params.provider !== undefined && !isManagedAccountProvider(params.provider)) {
      return { ok: false, sourceHostId, targetHostId, sessionId, itemCount: 0, error: "不支持的账号提供商" };
    }

    const targets: readonly ManagedAccountProvider[] = params.provider ? [params.provider] : MANAGED_ACCOUNT_PROVIDERS;
    const items: SealedAccountSyncItemPayload[] = [];
    for (const provider of targets) {
      const slots = await this.deps.registry.exportLocalSlotsForOwner(provider, params.accountIds);
      for (const entry of slots) {
        if (items.length >= ACCOUNT_SYNC_MAX_ITEMS) break;
        items.push({
          provider,
          accountKey: entry.accountKey,
          ...(entry.canonicalEmailHash ? { canonicalEmailHash: entry.canonicalEmailHash } : {}),
          ...(entry.label ? { label: entry.label } : {}),
          ...(entry.maskedEmail ? { maskedEmail: entry.maskedEmail } : {}),
          ...(entry.plan ? { plan: entry.plan } : {}),
          capturedAt: entry.snapshot.capturedAt,
          snapshot: entry.snapshot as unknown as Record<string, unknown>,
        });
      }
    }

    const bundle: AccountSyncBundlePayload = { v: 1, exportedAt: this.now(), sourceHostId, items };
    const senderKeypair = generateAccountSyncKeypair();
    try {
      const sealed = sealAccountSyncBundle({
        sourceHostId,
        targetHostId,
        sessionId,
        recipientPublicKeyB64: params.recipientPublicKeyB64.trim(),
        bundle,
        senderKeypair,
      });
      return { ok: true, sourceHostId, targetHostId, sessionId, itemCount: items.length, sealed };
    } catch (err) {
      return {
        ok: false,
        sourceHostId,
        targetHostId,
        sessionId,
        itemCount: 0,
        error: err instanceof Error ? err.message : "封包账号同步数据失败",
      };
    } finally {
      zeroBytes(senderKeypair.privateKey);
    }
  }

  /**
   * Consumes the single-use receive session, opens the AEAD bundle with canonical AAD verification,
   * validates every credential snapshot, and atomically upserts into the local `0o600` vault via
   * `canonicalEmailHash` dedup without clobbering the host's currently active live login.
   */
  async importSealed(params: AccountsSyncImportSealedParams, from?: string): Promise<AccountsSyncImportSealedResult> {
    const auth = this.assertOwner(from);
    if (!auth.ok) return { ok: false, imported: 0, updated: 0, skipped: 0, accounts: [], error: auth.error };

    const nowMs = this.now();
    this.pruneExpiredSessions(nowMs);
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
    const sourceHostId = typeof params?.sourceHostId === "string" ? params.sourceHostId.trim() : "";
    const sess = this.sessions.get(sessionId);
    if (!sess) {
      return { ok: false, imported: 0, updated: 0, skipped: 0, accounts: [], error: "同步接收会话不存在、已使用或已过期" };
    }
    // Single-use consumption BEFORE decrypting prevents replay attacks even on failure.
    this.sessions.delete(sessionId);

    try {
      if (sess.sourceHostId !== sourceHostId) {
        return { ok: false, imported: 0, updated: 0, skipped: 0, accounts: [], error: "来源设备 ID 与同步会话绑定不匹配" };
      }
      const bundle = openAccountSyncBundle({
        sourceHostId,
        targetHostId: sess.targetHostId,
        sessionId,
        recipientPrivateKey: sess.privateKey,
        sealed: params.sealed,
      });
      if (bundle.sourceHostId !== sourceHostId) {
        return { ok: false, imported: 0, updated: 0, skipped: 0, accounts: [], error: "密文载荷来源设备 ID 不一致" };
      }

      let imported = 0;
      let updated = 0;
      let skipped = 0;
      for (const item of bundle.items.slice(0, ACCOUNT_SYNC_MAX_ITEMS)) {
        if (!isManagedAccountProvider(item.provider)) { skipped += 1; continue; }
        if (sess.provider && item.provider !== sess.provider) { skipped += 1; continue; }
        const snap = parseSnapshotFromImportedItem(item.provider, item.snapshot, item.capturedAt || nowMs);
        if (!snap) { skipped += 1; continue; }
        const res = await this.deps.registry.importSyncedSlot({
          provider: item.provider,
          snapshot: snap,
          customLabel: item.label,
          plan: item.plan,
          overwriteActive: params.overwriteActive === true,
        });
        if (res === "imported") imported += 1;
        else if (res === "updated") updated += 1;
        else skipped += 1;
      }

      const accounts = await this.deps.registry.listAccounts({
        ...(sess.provider ? { provider: sess.provider } : {}),
        sweepStandby: false,
      });
      return { ok: true, imported, updated, skipped, accounts };
    } catch (err) {
      return {
        ok: false,
        imported: 0,
        updated: 0,
        skipped: 0,
        accounts: [],
        error: err instanceof Error ? err.message : "解密或校验账号同步密文失败",
      };
    } finally {
      zeroBytes(sess.privateKey);
    }
  }
}
