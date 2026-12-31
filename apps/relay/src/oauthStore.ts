/**
 * SQLite persistence for GitHub & Google OAuth 2.0 accounts, one-time PKCE/state/nonce records,
 * and hashed control-plane session tokens.
 *
 * Security invariants:
 * - NEVER stores plaintext session tokens (SHA-256 hash only).
 * - NEVER persists third-party OAuth `access_token`, `refresh_token`, or `id_token`.
 * - NEVER stores E2EE keys or content decryption material.
 * - Enforces atomic single-use `state` consumption and refuses to unlink the last identity
 *   on an account (preventing self-lockout).
 */
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  createOAuthTenantContext,
  parseTenantId,
  type TenantContext,
  type TenantId,
} from "./tenantIsolation.ts";

export type OAuthProvider = "github" | "google";

export interface OAuthAccountRecord {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly displayName: string;
  readonly primaryEmail?: string;
  readonly avatarUrl?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface OAuthIdentityRecord {
  readonly provider: OAuthProvider;
  readonly providerUserId: string;
  readonly accountId: string;
  readonly email?: string;
  readonly emailVerified: boolean;
  readonly username?: string;
  readonly linkedAt: number;
}

export interface OAuthStateRecord {
  readonly provider: OAuthProvider;
  readonly codeVerifier: string;
  readonly nonce: string;
  readonly redirectUri: string;
  readonly clientRedirectUri?: string;
  readonly linkAccountId?: string;
  readonly expiresAt: number;
}

export interface VerifiedOAuthSession {
  readonly account: OAuthAccountRecord;
  readonly identities: readonly OAuthIdentityRecord[];
  readonly provider: OAuthProvider;
  readonly tenantContext: TenantContext;
  readonly expiresAt: number;
}

export class OAuthStoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "OAuthStoreError";
    this.status = status;
    this.code = code;
  }
}

export function hashOAuthSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

interface AccountRow {
  id: string;
  tenant_id: string;
  display_name: string;
  primary_email: string | null;
  avatar_url: string | null;
  created_at: number;
  updated_at: number;
}

interface IdentityRow {
  provider: string;
  provider_user_id: string;
  account_id: string;
  email: string | null;
  email_verified: number;
  username: string | null;
  linked_at: number;
}

interface StateRow {
  provider: string;
  code_verifier: string;
  nonce: string;
  redirect_uri: string;
  client_redirect_uri: string | null;
  link_account_id: string | null;
  expires_at: number;
}

interface SessionRow {
  account_id: string;
  tenant_id: string;
  provider: string;
  expires_at: number;
  revoked_at: number | null;
}

export class OAuthStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_accounts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        primary_email TEXT,
        avatar_url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_identities (
        provider TEXT NOT NULL,
        provider_user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        email TEXT,
        email_verified INTEGER NOT NULL DEFAULT 0,
        username TEXT,
        linked_at INTEGER NOT NULL,
        PRIMARY KEY (provider, provider_user_id)
      );
      CREATE INDEX IF NOT EXISTS oauth_identities_account ON oauth_identities (account_id);
      CREATE INDEX IF NOT EXISTS oauth_identities_email ON oauth_identities (email, email_verified);
      CREATE TABLE IF NOT EXISTS oauth_states (
        state_hash TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        nonce TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        client_redirect_uri TEXT,
        link_account_id TEXT,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS oauth_states_expires ON oauth_states (expires_at);
      CREATE TABLE IF NOT EXISTS oauth_sessions (
        token_hash TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS oauth_sessions_account ON oauth_sessions (account_id);
      CREATE INDEX IF NOT EXISTS oauth_sessions_expires ON oauth_sessions (expires_at);
    `);
    const stateCols = new Set(
      (this.db.prepare("PRAGMA table_info(oauth_states)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!stateCols.has("client_redirect_uri")) {
      this.db.exec("ALTER TABLE oauth_states ADD COLUMN client_redirect_uri TEXT");
    }
  }

  /** Stores a one-time OAuth authorization state (hashed) bound to PKCE verifier, nonce, and redirect URIs. */
  saveState(params: {
    readonly rawState: string;
    readonly provider: OAuthProvider;
    readonly codeVerifier: string;
    readonly nonce: string;
    readonly redirectUri: string;
    readonly clientRedirectUri?: string;
    readonly linkAccountId?: string;
    readonly expiresAt: number;
  }): void {
    const hash = hashOAuthSecret(params.rawState);
    this.db
      .prepare(
        `INSERT INTO oauth_states
          (state_hash, provider, code_verifier, nonce, redirect_uri, client_redirect_uri, link_account_id, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        hash,
        params.provider,
        params.codeVerifier,
        params.nonce,
        params.redirectUri,
        params.clientRedirectUri ?? null,
        params.linkAccountId ?? null,
        params.expiresAt,
      );
  }

  /** Atomically consumes a one-time state record; returns `null` if missing, expired, wrong provider, or replayed. */
  consumeStateOnce(provider: OAuthProvider, rawState: string, nowMs = Date.now()): OAuthStateRecord | null {
    if (!rawState.trim()) return null;
    const hash = hashOAuthSecret(rawState.trim());
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const upd = this.db
        .prepare(
          `UPDATE oauth_states
           SET consumed_at = ?
           WHERE state_hash = ? AND provider = ? AND consumed_at IS NULL AND expires_at > ?`,
        )
        .run(nowMs, hash, provider, nowMs);
      if (Number(upd.changes) !== 1) {
        this.db.exec("COMMIT");
        return null;
      }
      const row = this.db
        .prepare(
          "SELECT provider, code_verifier, nonce, redirect_uri, client_redirect_uri, link_account_id, expires_at FROM oauth_states WHERE state_hash = ?",
        )
        .get(hash) as StateRow | undefined;
      this.db.exec("COMMIT");
      if (!row) return null;
      return {
        provider: row.provider as OAuthProvider,
        codeVerifier: row.code_verifier,
        nonce: row.nonce,
        redirectUri: row.redirect_uri,
        ...(row.client_redirect_uri ? { clientRedirectUri: row.client_redirect_uri } : {}),
        ...(row.link_account_id ? { linkAccountId: row.link_account_id } : {}),
        expiresAt: row.expires_at,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Resolves or creates a tenant-bound account for an authenticated external OAuth identity. */
  upsertAccountForIdentity(params: {
    readonly provider: OAuthProvider;
    readonly providerUserId: string;
    readonly displayName: string;
    readonly email?: string;
    readonly emailVerified: boolean;
    readonly username?: string;
    readonly avatarUrl?: string;
    readonly linkAccountId?: string;
    readonly nowMs?: number;
  }): { readonly account: OAuthAccountRecord; readonly identities: readonly OAuthIdentityRecord[]; readonly created: boolean } {
    const now = params.nowMs ?? Date.now();
    const normalizedEmail = params.email?.trim().toLowerCase() || undefined;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingIdentity = this.db
        .prepare("SELECT * FROM oauth_identities WHERE provider = ? AND provider_user_id = ?")
        .get(params.provider, params.providerUserId) as IdentityRow | undefined;

      if (existingIdentity) {
        if (params.linkAccountId && existingIdentity.account_id !== params.linkAccountId) {
          throw new OAuthStoreError(409, "identity_already_linked", "this OAuth identity is already linked to another account");
        }
        this.db
          .prepare(
            "UPDATE oauth_identities SET email = ?, email_verified = ?, username = ? WHERE provider = ? AND provider_user_id = ?",
          )
          .run(
            normalizedEmail ?? null,
            params.emailVerified ? 1 : 0,
            params.username ?? null,
            params.provider,
            params.providerUserId,
          );
        this.db
          .prepare("UPDATE oauth_accounts SET updated_at = ? WHERE id = ?")
          .run(now, existingIdentity.account_id);
        const account = this.getAccountById(existingIdentity.account_id)!;
        const identities = this.listIdentities(account.id);
        this.db.exec("COMMIT");
        return { account, identities, created: false };
      }

      let targetAccountId: string | null = null;
      let created = false;

      if (params.linkAccountId) {
        const linkedAcc = this.getAccountById(params.linkAccountId);
        if (!linkedAcc) {
          throw new OAuthStoreError(404, "account_not_found", "target account for identity link not found");
        }
        const alreadyProvider = this.db
          .prepare("SELECT 1 FROM oauth_identities WHERE account_id = ? AND provider = ?")
          .get(linkedAcc.id, params.provider);
        if (alreadyProvider) {
          throw new OAuthStoreError(409, "provider_already_linked", `provider "${params.provider}" is already linked to this account`);
        }
        targetAccountId = linkedAcc.id;
      } else if (normalizedEmail && params.emailVerified) {
        // Auto-merge ONLY when both the incoming email AND an existing identity email are verified.
        const matched = this.db
          .prepare("SELECT account_id FROM oauth_identities WHERE email = ? AND email_verified = 1 LIMIT 1")
          .get(normalizedEmail) as { account_id: string } | undefined;
        if (matched) targetAccountId = matched.account_id;
      }

      if (!targetAccountId) {
        targetAccountId = `acct_${randomBytes(12).toString("hex")}`;
        const tenantId = `t_${randomBytes(12).toString("hex")}`;
        this.db
          .prepare(
            `INSERT INTO oauth_accounts (id, tenant_id, display_name, primary_email, avatar_url, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            targetAccountId,
            tenantId,
            params.displayName.slice(0, 80) || "Herdr User",
            params.emailVerified && normalizedEmail ? normalizedEmail : null,
            params.avatarUrl ?? null,
            now,
            now,
          );
        created = true;
      } else {
        this.db.prepare("UPDATE oauth_accounts SET updated_at = ? WHERE id = ?").run(now, targetAccountId);
      }

      this.db
        .prepare(
          `INSERT INTO oauth_identities (provider, provider_user_id, account_id, email, email_verified, username, linked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.provider,
          params.providerUserId,
          targetAccountId,
          normalizedEmail ?? null,
          params.emailVerified ? 1 : 0,
          params.username ?? null,
          now,
        );

      const account = this.getAccountById(targetAccountId)!;
      const identities = this.listIdentities(targetAccountId);
      this.db.exec("COMMIT");
      return { account, identities, created };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Unlinks an OAuth identity from `accountId`; blocks unlinking the last remaining login method. */
  unlinkIdentity(accountId: string, provider: OAuthProvider): readonly OAuthIdentityRecord[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.listIdentities(accountId);
      if (!existing.some((i) => i.provider === provider)) {
        throw new OAuthStoreError(404, "identity_not_found", `provider "${provider}" is not linked to this account`);
      }
      if (existing.length <= 1) {
        throw new OAuthStoreError(
          409,
          "last_identity_lockout",
          "cannot unlink the last remaining login identity on this account",
        );
      }
      this.db.prepare("DELETE FROM oauth_identities WHERE account_id = ? AND provider = ?").run(accountId, provider);
      const remaining = this.listIdentities(accountId);
      this.db.exec("COMMIT");
      return remaining;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Issues a control-plane OAuth session token; persists ONLY its SHA-256 hash. */
  issueSession(
    account: OAuthAccountRecord,
    provider: OAuthProvider,
    ttlSec: number,
    nowMs = Date.now(),
  ): { readonly sessionToken: string; readonly expiresAt: number } {
    const sessionToken = `ps_${randomBytes(32).toString("base64url")}`;
    const expiresAt = nowMs + ttlSec * 1000;
    this.db
      .prepare(
        `INSERT INTO oauth_sessions (token_hash, account_id, tenant_id, provider, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(hashOAuthSecret(sessionToken), account.id, account.tenantId, provider, nowMs, expiresAt);
    return { sessionToken, expiresAt };
  }

  /** Verifies a Bearer session token and returns its control-plane `TenantContext` (`canDecryptE2eeContent: false`). */
  verifySessionToken(rawToken: string, nowMs = Date.now()): VerifiedOAuthSession | null {
    const token = rawToken.trim();
    if (!token.startsWith("ps_")) return null;
    const row = this.db
      .prepare("SELECT account_id, tenant_id, provider, expires_at, revoked_at FROM oauth_sessions WHERE token_hash = ?")
      .get(hashOAuthSecret(token)) as SessionRow | undefined;
    if (!row || row.revoked_at !== null || row.expires_at <= nowMs) return null;
    const account = this.getAccountById(row.account_id);
    if (!account || account.tenantId !== row.tenant_id) return null;
    const provider = row.provider as OAuthProvider;
    return {
      account,
      identities: this.listIdentities(account.id),
      provider,
      tenantContext: createOAuthTenantContext({
        tenantId: account.tenantId,
        accountId: account.id,
        provider,
      }),
      expiresAt: row.expires_at,
    };
  }

  /** Revokes a single session token. */
  revokeSession(rawToken: string, nowMs = Date.now()): boolean {
    if (!rawToken.trim()) return false;
    const res = this.db
      .prepare("UPDATE oauth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .run(nowMs, hashOAuthSecret(rawToken.trim()));
    return Number(res.changes) > 0;
  }

  getAccountById(accountId: string): OAuthAccountRecord | null {
    const row = this.db.prepare("SELECT * FROM oauth_accounts WHERE id = ?").get(accountId) as AccountRow | undefined;
    return row ? this.toAccount(row) : null;
  }

  listIdentities(accountId: string): OAuthIdentityRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM oauth_identities WHERE account_id = ? ORDER BY linked_at ASC")
      .all(accountId) as unknown as IdentityRow[];
    return rows.map((r) => ({
      provider: r.provider as OAuthProvider,
      providerUserId: r.provider_user_id,
      accountId: r.account_id,
      ...(r.email ? { email: r.email } : {}),
      emailVerified: r.email_verified === 1,
      ...(r.username ? { username: r.username } : {}),
      linkedAt: r.linked_at,
    }));
  }

  pruneExpiredStates(nowMs = Date.now()): number {
    const res = this.db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").run(nowMs);
    return Number(res.changes);
  }

  /** Deletes expired sessions and long-revoked sessions so `oauth_sessions` stays bounded on 4C4G hosts. */
  pruneExpiredSessions(nowMs = Date.now(), revokedGraceMs = 86_400_000): number {
    const revokedCutoff = nowMs - Math.max(0, Math.floor(revokedGraceMs));
    const res = this.db
      .prepare("DELETE FROM oauth_sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)")
      .run(nowMs, revokedCutoff);
    return Number(res.changes);
  }

  private toAccount(r: AccountRow): OAuthAccountRecord {
    return {
      id: r.id,
      tenantId: parseTenantId(r.tenant_id),
      displayName: r.display_name,
      ...(r.primary_email ? { primaryEmail: r.primary_email } : {}),
      ...(r.avatar_url ? { avatarUrl: r.avatar_url } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
}
