/**
 * Multi-Tenant Isolation & Control-Plane / Content-Plane Boundary (Shift Left Layer 1).
 *
 * Security invariants encoded in types and single-source guards:
 * 1. `TenantId` is a branded, strictly validated identifier (`t_<id>` or lowercase slug).
 * 2. `TenantContext` explicitly encodes `authPlane: "control_plane"` and
 *    `canDecryptE2eeContent: false` — proving at compile-time and runtime that OAuth login
 *    sessions and Relay control-plane tokens NEVER gain E2EE content decryption rights.
 * 3. Every cross-tenant IDOR check returns a constant, oracle-free error message so an
 *    attacker guessing a foreign `deviceId`, `fileId`, or `blobId` cannot distinguish
 *    "exists in another tenant" from "does not exist".
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Device } from "@herdr-pocket/protocol";

export type TenantId = string & { readonly __brand: "TenantId" };

export type PrincipalKind = "oauth_account" | "device" | "admin";

export interface TenantContext {
  readonly tenantId: TenantId;
  readonly principalId: string;
  readonly principalKind: PrincipalKind;
  readonly authPlane: "control_plane";
  /** Hard invariant: control-plane authentication never unlocks E2EE content keys. */
  readonly canDecryptE2eeContent: false;
  readonly provider?: "github" | "google";
}

export type TenantErrorCode =
  | "invalid_tenant"
  | "not_found"
  | "forbidden"
  | "zero_knowledge_boundary"
  | "conflict";

/** Opaque constant message used for all cross-tenant IDOR / missing-resource denials. */
export const OPAQUE_TENANT_DENIAL_MESSAGE = "resource not found or access denied";

export class TenantIsolationError extends Error {
  readonly status: number;
  readonly code: TenantErrorCode;
  constructor(status: number, code: TenantErrorCode, message: string = OPAQUE_TENANT_DENIAL_MESSAGE) {
    super(message);
    this.name = "TenantIsolationError";
    this.status = status;
    this.code = code;
  }
}

const TENANT_ID_RE = /^[a-z0-9][a-z0-9_.:-]{2,63}$/i;
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/** Returns true if `deviceId` conforms to the Relay device identifier syntax. */
export function isValidDeviceId(deviceId: string): boolean {
  return DEVICE_ID_RE.test(deviceId);
}

/**
 * Ownership proof required to bind a `deviceId` to a tenant.
 * Encodes the anti-hijack contract in types so callers cannot accidentally omit proof.
 */
export type DeviceBindProof =
  | { readonly kind: "device_token"; readonly token: string }
  | { readonly kind: "device_self" }
  | { readonly kind: "authorizer_callback" }
  | { readonly kind: "unregistered_synthetic_compat" };

export interface BindDeviceOptions {
  readonly nowMs?: number;
  readonly proof?: DeviceBindProof;
  readonly requireProof?: boolean;
}

function verifyDeviceTokenDigest(rawToken: string, expectedSha256Hex: string): boolean {
  const token = rawToken.trim();
  if (!token || !SHA256_HEX_RE.test(expectedSha256Hex)) return false;
  const actual = createHash("sha256").update(token).digest();
  const expected = Buffer.from(expectedSha256Hex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Parses and brands a validated `TenantId`, throwing on malformed input or traversal chars. */
export function parseTenantId(raw: unknown): TenantId {
  if (typeof raw !== "string") {
    throw new TenantIsolationError(400, "invalid_tenant", "tenantId must be a string");
  }
  const trimmed = raw.trim();
  if (!TENANT_ID_RE.test(trimmed) || trimmed.includes("..")) {
    throw new TenantIsolationError(400, "invalid_tenant", "invalid tenantId format");
  }
  return trimmed as TenantId;
}

/** Deterministic 24-hex hash derived from `tenantId` for OSS object key isolation (`tenants/<hash>/...`). */
export function deriveTenantHash(tenantId: TenantId): string {
  return createHash("sha256").update(`herdr-pocket-tenant-v1\0${tenantId}`).digest("hex").slice(0, 24);
}

/** Derives a single-owner local tenant id for legacy self-hosted device tokens without OAuth accounts. */
export function deriveLegacyDeviceTenantId(device: Pick<Device, "id">): TenantId {
  const digest = createHash("sha256").update(`legacy-device-tenant-v1\0${device.id}`).digest("hex").slice(0, 24);
  return `t_dev_${digest}` as TenantId;
}

/** Builds a control-plane `TenantContext` for an authenticated OAuth user session. */
export function createOAuthTenantContext(params: {
  readonly tenantId: string;
  readonly accountId: string;
  readonly provider: "github" | "google";
}): TenantContext {
  return Object.freeze({
    tenantId: parseTenantId(params.tenantId),
    principalId: params.accountId,
    principalKind: "oauth_account",
    authPlane: "control_plane",
    canDecryptE2eeContent: false,
    provider: params.provider,
  });
}

/** Builds a control-plane `TenantContext` for a paired device token bound to a tenant. */
export function createDeviceTenantContext(device: Pick<Device, "id">, boundTenantId?: string | null): TenantContext {
  const tenantId = boundTenantId ? parseTenantId(boundTenantId) : deriveLegacyDeviceTenantId(device);
  return Object.freeze({
    tenantId,
    principalId: device.id,
    principalKind: "device",
    authPlane: "control_plane",
    canDecryptE2eeContent: false,
  });
}

/**
 * Single-source ownership assertion for any tenant-scoped resource (`blobId`, `fileId`, `ossKey`).
 * Returns an identical opaque 404/denial whether the resource is absent or belongs to another tenant.
 */
export function assertResourceOwnedByTenant(
  ctx: TenantContext,
  ownerTenantId: string | null | undefined,
): void {
  if (!ownerTenantId || ownerTenantId !== ctx.tenantId) {
    throw new TenantIsolationError(404, "not_found", OPAQUE_TENANT_DENIAL_MESSAGE);
  }
}

/**
 * Hard zero-knowledge boundary guard: rejects any control-plane / OAuth session request
 * attempting to obtain E2EE content decryption keys from the Relay.
 */
export function assertControlPlaneCannotAccessE2eeKey(ctx: TenantContext): never {
  const scope = ctx.canDecryptE2eeContent ? "unexpected" : ctx.authPlane;
  throw new TenantIsolationError(
    403,
    "zero_knowledge_boundary",
    `Relay operates in zero-knowledge mode (${scope}) and never stores or releases E2EE decryption keys`,
  );
}

/**
 * Honest architectural disclosure separating E2EE ciphertext paths, control-plane metadata,
 * and legacy optional cloud-hosted plaintext features (never misrepresented as E2EE).
 */
export const PLANE_BOUNDARY_MANIFEST = Object.freeze({
  version: "v1",
  planes: Object.freeze({
    control_plane_metadata: Object.freeze({
      description: "Authentication, tenant routing, device inventory, quotas, and allowlisted latency telemetry",
      examples: Object.freeze([
        "oauth_login_sessions",
        "tenant_device_bindings",
        "oss_presign_quotas",
        "allowlisted_privacy_telemetry",
      ]),
      holdsE2eeDecryptionKeys: false,
    }),
    e2ee_ciphertext_only: Object.freeze({
      description: "Client-encrypted XChaCha20-Poly1305 envelopes and HMAC-SHA256 blind indexes; Relay cannot decrypt",
      protocol: "atmamis.e2ee.v1",
      examples: Object.freeze([
        "e2ee_vault_blobs",
        "oss_e2ee_ciphertext_objects",
        "tea_house_encrypted_rooms",
      ]),
      serverCanDecrypt: false,
    }),
    cloud_plaintext_explicit: Object.freeze({
      description: "Optional cloud-hosted assistant LLM and voice transcription features that require server-side plaintext processing when explicitly enabled by the user",
      examples: Object.freeze([
        "hosted_assistant_llm_calls",
        "hosted_voice_transcription",
      ]),
      isEndToEndEncrypted: false,
    }),
  }),
});

/** SQLite-backed mapping binding `deviceId -> tenantId` to block cross-tenant device IDOR. */
export class TenantOwnershipStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenant_device_bindings (
        device_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        bound_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tenant_device_bindings_tenant ON tenant_device_bindings (tenant_id);
    `);
  }

  private hasDevicesTable(): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'devices'")
      .get() as { ok: number } | undefined;
    return Boolean(row?.ok);
  }

  /** Returns true when the Relay `devices` table contains at least one paired device. */
  hasRegisteredDevices(): boolean {
    if (!this.hasDevicesTable()) return false;
    const row = this.db.prepare("SELECT 1 AS ok FROM devices LIMIT 1").get() as { ok: number } | undefined;
    return Boolean(row?.ok);
  }

  /** Looks up the stored SHA-256 token hash for a paired device, or `null` if unregistered. */
  getRegisteredDeviceTokenHash(deviceId: string): string | null {
    if (!DEVICE_ID_RE.test(deviceId) || !this.hasDevicesTable()) return null;
    const row = this.db
      .prepare("SELECT token_hash FROM devices WHERE id = ?")
      .get(deviceId) as { token_hash: string } | undefined;
    return typeof row?.token_hash === "string" ? row.token_hash : null;
  }

  private assertDeviceOwnershipProof(
    ctx: TenantContext,
    deviceId: string,
    proof: DeviceBindProof | undefined,
    requireProof: boolean,
  ): void {
    const registeredHash = this.getRegisteredDeviceTokenHash(deviceId);
    if (proof?.kind === "authorizer_callback") {
      return;
    }
    if (proof?.kind === "device_self") {
      if (ctx.principalKind === "device" && ctx.principalId === deviceId) return;
      throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    if (proof?.kind === "device_token") {
      if (registeredHash !== null && verifyDeviceTokenDigest(proof.token, registeredHash)) return;
      throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    // Unproven binds are strictly forbidden for any registered device, any relay with paired devices,
    // or whenever strict bind proof is required. Only an empty-registry synthetic harness may opt in.
    if (
      registeredHash !== null ||
      requireProof ||
      this.hasRegisteredDevices() ||
      proof?.kind !== "unregistered_synthetic_compat"
    ) {
      throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
  }

  /** Binds a device to `ctx.tenantId`; enforces ownership proof and rejects hijacking. */
  bindDevice(
    ctx: TenantContext,
    deviceId: string,
    nowOrOpts: number | BindDeviceOptions = Date.now(),
  ): { deviceId: string; tenantId: TenantId } {
    if (!DEVICE_ID_RE.test(deviceId)) {
      throw new TenantIsolationError(400, "invalid_tenant", "invalid deviceId format");
    }
    const opts: BindDeviceOptions = typeof nowOrOpts === "number" ? { nowMs: nowOrOpts } : nowOrOpts;
    const nowMs = opts.nowMs ?? Date.now();
    const existing = this.getDeviceTenant(deviceId);
    if (existing && existing !== ctx.tenantId) {
      throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    this.assertDeviceOwnershipProof(ctx, deviceId, opts.proof, opts.requireProof === true);
    if (!existing) {
      this.db
        .prepare("INSERT INTO tenant_device_bindings (device_id, tenant_id, bound_by, created_at) VALUES (?, ?, ?, ?)")
        .run(deviceId, ctx.tenantId, ctx.principalId, nowMs);
    }
    return { deviceId, tenantId: ctx.tenantId };
  }

  unbindDevice(ctx: TenantContext, deviceId: string): boolean {
    if (!DEVICE_ID_RE.test(deviceId)) return false;
    const res = this.db
      .prepare("DELETE FROM tenant_device_bindings WHERE device_id = ? AND tenant_id = ?")
      .run(deviceId, ctx.tenantId);
    return Number(res.changes) > 0;
  }

  /** Removes any tenant binding row for a permanently deleted device (prevents ghost bindings). */
  deleteDeviceBinding(deviceId: string): boolean {
    if (!DEVICE_ID_RE.test(deviceId)) return false;
    const res = this.db.prepare("DELETE FROM tenant_device_bindings WHERE device_id = ?").run(deviceId);
    return Number(res.changes) > 0;
  }

  /** Returns true if at least one device has been bound to a tenant on this Relay. */
  hasAnyBinding(): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM tenant_device_bindings LIMIT 1")
      .get() as { ok: number } | undefined;
    return Boolean(row?.ok);
  }

  getDeviceTenant(deviceId: string): TenantId | null {
    const row = this.db
      .prepare("SELECT tenant_id FROM tenant_device_bindings WHERE device_id = ?")
      .get(deviceId) as { tenant_id: string } | undefined;
    return row ? (row.tenant_id as TenantId) : null;
  }

  listTenantDeviceIds(tenantId: TenantId): string[] {
    const rows = this.db
      .prepare("SELECT device_id FROM tenant_device_bindings WHERE tenant_id = ? ORDER BY created_at ASC")
      .all(tenantId) as Array<{ device_id: string }>;
    return rows.map((r) => r.device_id);
  }

  /** Verifies that `deviceId` is owned by `ctx.tenantId`; throws opaque 404/denial on any mismatch. */
  assertDeviceOwnedByTenant(ctx: TenantContext, deviceId: string): void {
    if (!DEVICE_ID_RE.test(deviceId)) {
      throw new TenantIsolationError(404, "not_found", OPAQUE_TENANT_DENIAL_MESSAGE);
    }
    const owner = this.getDeviceTenant(deviceId);
    assertResourceOwnedByTenant(ctx, owner);
  }
}
