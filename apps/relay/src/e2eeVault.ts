/**
 * Zero-Knowledge E2EE Ciphertext Vault (`atmamis.e2ee.v1`) on Relay.
 *
 * Security invariants:
 * - Relay stores ONLY verified `E2eeCipherEnvelopeV1` ciphertext blobs, ciphertext SHA-256
 *   digests, optional tenant-scoped OSS object keys, and HMAC-SHA256 blind indexes.
 * - Relay strictly rejects any payload carrying plaintext markers or cryptographic key material.
 * - Every read, search, and delete query is strictly scoped to `ctx.tenantId`, preventing
 *   cross-tenant IDOR even if an attacker guesses an exact `blobId` or blind-index token.
 * - Per-blob and per-tenant ciphertext byte quotas prevent storage exhaustion on 4C4G hosts.
 */
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  E2EE_CIPHER_SUITE,
  E2EE_ENVELOPE_VERSION,
  findForbiddenE2eeFields,
  validateE2eeEnvelopeShape,
  type E2eeCipherEnvelopeV1,
  type E2eeResourceKind,
} from "@herdr-pocket/protocol";
import {
  OPAQUE_TENANT_DENIAL_MESSAGE,
  TenantIsolationError,
  deriveTenantHash,
  type TenantContext,
} from "./tenantIsolation.ts";

/** Maximum inline ciphertext size stored directly in SQLite (2 MiB); larger files offload to OSS/CDN. */
export const E2EE_VAULT_DEFAULT_MAX_BLOB_BYTES = 2 * 1024 * 1024;
/** Default aggregate ciphertext storage quota per tenant (64 MiB). */
export const E2EE_VAULT_DEFAULT_TENANT_QUOTA_BYTES = 64 * 1024 * 1024;
/** Maximum blind index tokens accepted per blob. */
export const E2EE_VAULT_MAX_BLIND_INDEXES_PER_BLOB = 32;
/** Maximum search results returned per blind-index query. */
export const E2EE_VAULT_MAX_SEARCH_RESULTS = 100;

const BLOB_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const BLIND_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;

export interface E2eeVaultOptions {
  readonly maxBlobBytes?: number;
  readonly maxTenantQuotaBytes?: number;
  readonly ossKeyPrefix?: string;
}

export interface StoredE2eeBlob {
  readonly id: string;
  readonly envelope: E2eeCipherEnvelopeV1;
  readonly ciphertextBytes: number;
  readonly ossObjectKey?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface E2eeVaultUsage {
  readonly tenantId: string;
  readonly blobCount: number;
  readonly usedBytes: number;
  readonly maxQuotaBytes: number;
}

interface BlobRow {
  id: string;
  tenant_id: string;
  resource_kind: string;
  resource_id: string;
  key_version: number;
  nonce: string;
  ciphertext: string;
  ciphertext_bytes: number;
  content_sha256: string;
  oss_object_key: string | null;
  created_at: number;
  updated_at: number;
}

export class E2eeVaultError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "E2eeVaultError";
    this.status = status;
    this.code = code;
  }
}

function validateTenantOssObjectKey(ctx: TenantContext, rawKey: unknown, globalPrefix?: string): string | undefined {
  if (rawKey === undefined || rawKey === null) return undefined;
  if (typeof rawKey !== "string" || !rawKey.trim()) {
    throw new E2eeVaultError(400, "invalid_oss_key", "ossObjectKey must be a non-empty string");
  }
  const key = rawKey.trim();
  if (key.includes("..") || key.includes("\\") || key.startsWith("/") || /[\x00-\x1f]/.test(key)) {
    throw new E2eeVaultError(400, "invalid_oss_key", "ossObjectKey contains illegal path characters");
  }
  const cleanPrefix = globalPrefix ? `${globalPrefix.replace(/^\/+|\/+$/g, "")}/` : "";
  const requiredPrefix = `${cleanPrefix}tenants/${deriveTenantHash(ctx.tenantId)}/`;
  if (!key.startsWith(requiredPrefix) || key.length <= requiredPrefix.length) {
    throw new E2eeVaultError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
  }
  return key;
}

export class E2eeVaultStore {
  private readonly db: DatabaseSync;
  private readonly maxBlobBytes: number;
  private readonly maxTenantQuotaBytes: number;
  private readonly ossKeyPrefix?: string;

  constructor(db: DatabaseSync, opts: E2eeVaultOptions = {}) {
    this.db = db;
    this.maxBlobBytes = opts.maxBlobBytes ?? E2EE_VAULT_DEFAULT_MAX_BLOB_BYTES;
    this.maxTenantQuotaBytes = opts.maxTenantQuotaBytes ?? E2EE_VAULT_DEFAULT_TENANT_QUOTA_BYTES;
    this.ossKeyPrefix = opts.ossKeyPrefix;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS e2ee_blobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        resource_kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        key_version INTEGER NOT NULL,
        nonce TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        ciphertext_bytes INTEGER NOT NULL,
        content_sha256 TEXT NOT NULL,
        oss_object_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS e2ee_blobs_tenant ON e2ee_blobs (tenant_id, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS e2ee_blobs_tenant_resource
        ON e2ee_blobs (tenant_id, resource_kind, resource_id);
      CREATE TABLE IF NOT EXISTS e2ee_blind_indexes (
        tenant_id TEXT NOT NULL,
        token TEXT NOT NULL,
        blob_id TEXT NOT NULL,
        PRIMARY KEY (tenant_id, token, blob_id)
      );
      CREATE INDEX IF NOT EXISTS e2ee_blind_indexes_lookup ON e2ee_blind_indexes (tenant_id, token);
      CREATE INDEX IF NOT EXISTS e2ee_blind_indexes_blob ON e2ee_blind_indexes (blob_id);
    `);
  }

  /**
   * Stores a validated zero-knowledge ciphertext envelope for `ctx.tenantId`.
   * Rejects plaintext fields, key-material fields, tenant mismatches, and quota overruns.
   */
  putBlob(
    ctx: TenantContext,
    rawInput: unknown,
    opts?: { readonly blobId?: string; readonly ossObjectKey?: string; readonly nowMs?: number },
  ): StoredE2eeBlob {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      throw new E2eeVaultError(400, "invalid_envelope", "request payload must be a JSON object");
    }
    const outerForbidden = findForbiddenE2eeFields(rawInput);
    if (outerForbidden) {
      throw new E2eeVaultError(
        400,
        "forbidden_plaintext_or_key",
        `zero-knowledge guard rejected plaintext or key field "${outerForbidden}"`,
      );
    }

    const inputObj = rawInput as Record<string, unknown>;
    const rawEnvelope = "envelope" in inputObj ? inputObj.envelope : rawInput;
    const rawOssKey = opts?.ossObjectKey ?? ("ossObjectKey" in inputObj ? inputObj.ossObjectKey : undefined);
    const rawBlobId = opts?.blobId ?? (typeof inputObj.blobId === "string" ? inputObj.blobId : undefined);

    if ("envelope" in inputObj) {
      for (const k of Object.keys(inputObj)) {
        if (k !== "envelope" && k !== "ossObjectKey" && k !== "blobId") {
          throw new E2eeVaultError(400, "invalid_envelope", `unexpected wrapper field "${k}"`);
        }
      }
    }

    const validated = validateE2eeEnvelopeShape(rawEnvelope);
    if (!validated.ok) {
      throw new E2eeVaultError(400, validated.code, validated.message);
    }

    const { envelope, ciphertextBytes } = validated;
    if (envelope.tenantId !== ctx.tenantId) {
      throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    if (ciphertextBytes > this.maxBlobBytes) {
      throw new E2eeVaultError(
        413,
        "blob_too_large",
        `ciphertext exceeds inline limit of ${this.maxBlobBytes} bytes; use OSS offload`,
      );
    }
    if (envelope.blindIndexes && envelope.blindIndexes.length > E2EE_VAULT_MAX_BLIND_INDEXES_PER_BLOB) {
      throw new E2eeVaultError(
        400,
        "too_many_blind_indexes",
        `at most ${E2EE_VAULT_MAX_BLIND_INDEXES_PER_BLOB} blind indexes allowed per blob`,
      );
    }

    const ossObjectKey = validateTenantOssObjectKey(ctx, rawOssKey, this.ossKeyPrefix);
    const now = opts?.nowMs ?? Date.now();
    const explicitBlobId = rawBlobId?.trim() || "";
    if (explicitBlobId && !BLOB_ID_RE.test(explicitBlobId)) {
      throw new E2eeVaultError(400, "invalid_blob_id", "invalid blobId format");
    }

    let blobId = explicitBlobId;
    let createdAt = now;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingById = blobId
        ? (this.db
            .prepare("SELECT tenant_id, resource_kind, resource_id, ciphertext_bytes, created_at FROM e2ee_blobs WHERE id = ?")
            .get(blobId) as
            | { tenant_id: string; resource_kind: string; resource_id: string; ciphertext_bytes: number; created_at: number }
            | undefined)
        : undefined;
      if (existingById && existingById.tenant_id !== ctx.tenantId) {
        throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
      }
      if (
        existingById &&
        (existingById.resource_kind !== envelope.resourceKind || existingById.resource_id !== envelope.resourceId)
      ) {
        throw new E2eeVaultError(409, "conflict", "blobId is already bound to a different resource");
      }

      const existingByResource = this.db
        .prepare("SELECT id, ciphertext_bytes, created_at FROM e2ee_blobs WHERE tenant_id = ? AND resource_kind = ? AND resource_id = ?")
        .get(ctx.tenantId, envelope.resourceKind, envelope.resourceId) as
        | { id: string; ciphertext_bytes: number; created_at: number }
        | undefined;

      if (blobId && existingByResource && existingByResource.id !== blobId) {
        throw new E2eeVaultError(409, "conflict", "resource already exists under a different blobId");
      }
      if (!blobId) {
        blobId = existingByResource?.id ?? `b_${randomBytes(16).toString("base64url")}`;
      }

      const usage = this.getTenantUsage(ctx);
      const replacedBytes = existingById
        ? existingById.ciphertext_bytes
        : existingByResource
          ? existingByResource.ciphertext_bytes
          : 0;
      const projectedBytes = usage.usedBytes - replacedBytes + ciphertextBytes;
      if (projectedBytes > this.maxTenantQuotaBytes) {
        throw new E2eeVaultError(
          413,
          "tenant_quota_exceeded",
          `tenant ciphertext quota exceeded (${projectedBytes} > ${this.maxTenantQuotaBytes} bytes)`,
        );
      }

      createdAt = existingById?.created_at ?? existingByResource?.created_at ?? now;
      this.db
        .prepare(
          `INSERT INTO e2ee_blobs
            (id, tenant_id, resource_kind, resource_id, key_version, nonce, ciphertext, ciphertext_bytes, content_sha256, oss_object_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
            resource_kind = excluded.resource_kind,
            resource_id = excluded.resource_id,
            key_version = excluded.key_version,
            nonce = excluded.nonce,
            ciphertext = excluded.ciphertext,
            ciphertext_bytes = excluded.ciphertext_bytes,
            content_sha256 = excluded.content_sha256,
            oss_object_key = excluded.oss_object_key,
            updated_at = excluded.updated_at`,
        )
        .run(
          blobId,
          ctx.tenantId,
          envelope.resourceKind,
          envelope.resourceId,
          envelope.keyVersion,
          envelope.nonce,
          envelope.ciphertext,
          ciphertextBytes,
          envelope.contentSha256,
          ossObjectKey ?? null,
          createdAt,
          now,
        );

      this.db.prepare("DELETE FROM e2ee_blind_indexes WHERE blob_id = ?").run(blobId);
      if (envelope.blindIndexes && envelope.blindIndexes.length > 0) {
        const insertIdx = this.db.prepare(
          "INSERT OR IGNORE INTO e2ee_blind_indexes (tenant_id, token, blob_id) VALUES (?, ?, ?)",
        );
        for (const token of envelope.blindIndexes) {
          insertIdx.run(ctx.tenantId, token, blobId);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }

    return {
      id: blobId,
      envelope,
      ciphertextBytes,
      ...(ossObjectKey ? { ossObjectKey } : {}),
      createdAt,
      updatedAt: now,
    };
  }

  /** Fetches a ciphertext blob strictly scoped to `ctx.tenantId`; throws opaque 404 on miss or cross-tenant IDOR. */
  getBlob(ctx: TenantContext, blobId: string): StoredE2eeBlob {
    if (!BLOB_ID_RE.test(blobId)) {
      throw new TenantIsolationError(404, "not_found", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    const row = this.db
      .prepare("SELECT * FROM e2ee_blobs WHERE id = ? AND tenant_id = ?")
      .get(blobId, ctx.tenantId) as BlobRow | undefined;
    if (!row) {
      throw new TenantIsolationError(404, "not_found", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    return this.rowToBlob(row);
  }

  /** Deletes a ciphertext blob strictly scoped to `ctx.tenantId`. */
  deleteBlob(ctx: TenantContext, blobId: string): void {
    if (!BLOB_ID_RE.test(blobId)) {
      throw new TenantIsolationError(404, "not_found", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    const res = this.db
      .prepare("DELETE FROM e2ee_blobs WHERE id = ? AND tenant_id = ?")
      .run(blobId, ctx.tenantId);
    if (Number(res.changes) === 0) {
      throw new TenantIsolationError(404, "not_found", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    this.db.prepare("DELETE FROM e2ee_blind_indexes WHERE blob_id = ? AND tenant_id = ?").run(blobId, ctx.tenantId);
  }

  /** Searches encrypted blobs by HMAC-SHA256 blind index token strictly within `ctx.tenantId`. */
  searchByBlindIndex(ctx: TenantContext, token: string, limit = 25): StoredE2eeBlob[] {
    if (typeof token !== "string" || !BLIND_TOKEN_RE.test(token.trim())) {
      throw new E2eeVaultError(400, "invalid_blind_token", "invalid blind index token format");
    }
    const capped = Math.max(1, Math.min(E2EE_VAULT_MAX_SEARCH_RESULTS, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT b.* FROM e2ee_blobs b
         INNER JOIN e2ee_blind_indexes i ON i.blob_id = b.id AND i.tenant_id = b.tenant_id
         WHERE i.tenant_id = ? AND i.token = ?
         ORDER BY b.updated_at DESC
         LIMIT ?`,
      )
      .all(ctx.tenantId, token.trim(), capped) as unknown as BlobRow[];
    return rows.map((r) => this.rowToBlob(r));
  }

  /** Returns ciphertext count and storage consumption for `ctx.tenantId`. */
  getTenantUsage(ctx: TenantContext): E2eeVaultUsage {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(ciphertext_bytes), 0) AS total FROM e2ee_blobs WHERE tenant_id = ?")
      .get(ctx.tenantId) as { cnt: number; total: number } | undefined;
    return {
      tenantId: ctx.tenantId,
      blobCount: Number(row?.cnt ?? 0),
      usedBytes: Number(row?.total ?? 0),
      maxQuotaBytes: this.maxTenantQuotaBytes,
    };
  }

  private rowToBlob(row: BlobRow): StoredE2eeBlob {
    const idxRows = this.db
      .prepare("SELECT token FROM e2ee_blind_indexes WHERE blob_id = ? AND tenant_id = ? ORDER BY token ASC")
      .all(row.id, row.tenant_id) as Array<{ token: string }>;
    const blindIndexes = idxRows.map((r) => r.token);
    return {
      id: row.id,
      envelope: {
        v: E2EE_ENVELOPE_VERSION,
        alg: E2EE_CIPHER_SUITE,
        tenantId: row.tenant_id,
        resourceKind: row.resource_kind as E2eeResourceKind,
        resourceId: row.resource_id,
        keyVersion: row.key_version,
        nonce: row.nonce,
        ciphertext: row.ciphertext,
        contentSha256: row.content_sha256,
        ...(blindIndexes.length > 0 ? { blindIndexes } : {}),
      },
      ciphertextBytes: row.ciphertext_bytes,
      ...(row.oss_object_key ? { ossObjectKey: row.oss_object_key } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
