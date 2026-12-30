/**
 * OAuth-to-Device Enrollment & Host Pair-Code Bridge (`Track R1`).
 *
 * Bridges Official Server OAuth 2.0 / OIDC control-plane sessions (`ps_...`) into
 * real Relay device tokens (`hp_...`) and one-time host pairing codes without
 * requiring an admin token:
 * - `POST /v1/auth/device`: validates a Bearer OAuth session, mints (or rotates an
 *   already-owned) Relay device, and atomically binds `(device.id, tenantId)` in
 *   `tenant_device_bindings` using cryptographic `device_token` proof.
 * - `POST /v1/auth/pair-code`: validates a Bearer OAuth session and mints a one-time
 *   `kind: "host"` pairing code tagged with the owning tenant so `POST /v1/pair`
 *   binds the newly paired host into the same tenant automatically.
 *
 * Security invariants:
 * - Strictly requires `Authorization: Bearer ps_...` (never query-string tokens).
 * - Never logs `sessionToken`, minted device `token`, or pairing codes.
 * - Enforces per-account active device caps and sliding-window rate limits.
 * - Cross-tenant `deviceId` probes return identical opaque 403 denials (zero oracle).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { pairLink, type Device, type DeviceKind } from "@herdr-pocket/protocol";
import { DEFAULT_MAX_HTTP_JSON_BODY, readHttpBody } from "./httpAuth.ts";
import type { OAuthAccountsService } from "./oauthAccounts.ts";
import type { OAuthAccountRecord, OAuthProvider, OAuthStore, VerifiedOAuthSession } from "./oauthStore.ts";
import type { Store } from "./store.ts";
import {
  OPAQUE_TENANT_DENIAL_MESSAGE,
  TenantIsolationError,
  createDeviceTenantContext,
  createOAuthTenantContext,
  isValidDeviceId,
  parseTenantId,
  type TenantId,
  type TenantOwnershipStore,
} from "./tenantIsolation.ts";

/** Maximum active Relay devices bound to one OAuth account (prevents device-table DoS from a leaked session). */
export const DEFAULT_MAX_ACTIVE_DEVICES_PER_ACCOUNT = 64;
/** Sliding-window cap on `POST /v1/auth/device` enrollments per OAuth account. */
export const DEFAULT_DEVICE_ENROLL_RATE_LIMIT = 16;
/** Sliding-window cap on `POST /v1/auth/pair-code` host pair-code mints per OAuth account. */
export const DEFAULT_PAIR_CODE_RATE_LIMIT = 16;
/** Sliding rate-limit window duration (10 minutes, aligned with Relay pairing rate window). */
export const DEFAULT_OAUTH_BRIDGE_RATE_WINDOW_MS = 10 * 60_000;

const MAX_RATE_LIMIT_TRACKED_KEYS = 4_096;
const MAX_DEVICE_NAME_LEN = 64;
const MAX_PLATFORM_LEN = 32;
const OAUTH_PAIR_CODE_CREATOR_PREFIX = "oauth:";

export interface OAuthDeviceBridgeOptions {
  readonly maxActiveDevicesPerAccount?: number;
  readonly enrollRateLimit?: number;
  readonly pairCodeRateLimit?: number;
  readonly rateWindowMs?: number;
}

export interface OAuthDeviceBridgeDeps extends OAuthDeviceBridgeOptions {
  readonly db: DatabaseSync;
  readonly store: Store;
  readonly oauth: OAuthAccountsService;
  readonly oauthStore: OAuthStore;
  readonly tenants: TenantOwnershipStore;
  readonly getPublicUrl: (req?: IncomingMessage) => string;
  readonly onDeviceEnrolled?: (device: Device) => Device;
  readonly now?: () => number;
}

export interface OAuthDeviceEnrollResult {
  readonly ok: true;
  readonly device: Device;
  readonly token: string;
  readonly tenantId: TenantId;
  readonly account: OAuthAccountRecord;
  readonly provider: OAuthProvider;
}

export interface OAuthHostPairCodeResult {
  readonly ok: true;
  readonly code: string;
  readonly kind: "host";
  readonly expiresAt: number;
  readonly tenantId: TenantId;
  readonly link: string;
}

export class OAuthDeviceBridgeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = "OAuthDeviceBridgeError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

/** Formats non-secret OAuth creator metadata stored in `pair_codes.created_by`. */
export function formatOAuthPairCodeCreator(
  tenantId: TenantId,
  accountId: string,
  provider: OAuthProvider,
): string {
  return `${OAUTH_PAIR_CODE_CREATOR_PREFIX}${tenantId}:${accountId}:${provider}`;
}

/** Parses OAuth creator metadata from `pair_codes.created_by`, or returns `null` for non-OAuth codes. */
export function parseOAuthPairCodeCreator(
  raw: string | null | undefined,
): { readonly tenantId: TenantId; readonly accountId: string; readonly provider: OAuthProvider } | null {
  if (typeof raw !== "string" || !raw.startsWith(OAUTH_PAIR_CODE_CREATOR_PREFIX)) return null;
  const parts = raw.slice(OAUTH_PAIR_CODE_CREATOR_PREFIX.length).split(":");
  if (parts.length !== 3) return null;
  const [rawTenantId, accountId, provider] = parts;
  if (!rawTenantId || !accountId || (provider !== "github" && provider !== "google")) return null;
  try {
    return { tenantId: parseTenantId(rawTenantId), accountId, provider };
  } catch {
    return null;
  }
}

function sanitizeText(raw: string, maxLen: number): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

async function readOptionalJsonObject(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_HTTP_JSON_BODY,
): Promise<Record<string, unknown>> {
  const buf = await readHttpBody(req, maxBytes);
  if (buf === null) {
    throw new OAuthDeviceBridgeError(413, "payload_too_large", "request body exceeds size limit");
  }
  if (buf.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new OAuthDeviceBridgeError(400, "invalid_payload", "request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OAuthDeviceBridgeError(400, "invalid_payload", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

export class OAuthDeviceBridge {
  private readonly db: DatabaseSync;
  private readonly store: Store;
  private readonly oauth: OAuthAccountsService;
  private readonly oauthStore: OAuthStore;
  private readonly tenants: TenantOwnershipStore;
  private readonly getPublicUrl: (req?: IncomingMessage) => string;
  private readonly onDeviceEnrolled?: (device: Device) => Device;
  private readonly maxActiveDevicesPerAccount: number;
  private readonly enrollRateLimit: number;
  private readonly pairCodeRateLimit: number;
  private readonly rateWindowMs: number;
  private readonly now: () => number;

  private readonly enrollRates = new Map<string, number[]>();
  private readonly pairCodeRates = new Map<string, number[]>();

  constructor(deps: OAuthDeviceBridgeDeps) {
    this.db = deps.db;
    this.store = deps.store;
    this.oauth = deps.oauth;
    this.oauthStore = deps.oauthStore;
    this.tenants = deps.tenants;
    this.getPublicUrl = deps.getPublicUrl;
    this.onDeviceEnrolled = deps.onDeviceEnrolled;
    this.maxActiveDevicesPerAccount = Math.max(
      1,
      Math.floor(deps.maxActiveDevicesPerAccount ?? DEFAULT_MAX_ACTIVE_DEVICES_PER_ACCOUNT),
    );
    this.enrollRateLimit = Math.max(1, Math.floor(deps.enrollRateLimit ?? DEFAULT_DEVICE_ENROLL_RATE_LIMIT));
    this.pairCodeRateLimit = Math.max(1, Math.floor(deps.pairCodeRateLimit ?? DEFAULT_PAIR_CODE_RATE_LIMIT));
    this.rateWindowMs = Math.max(1_000, Math.floor(deps.rateWindowMs ?? DEFAULT_OAUTH_BRIDGE_RATE_WINDOW_MS));
    this.now = deps.now ?? (() => Date.now());
  }

  /** Counts active (non-deleted) Relay devices bound to `tenantId`. */
  countActiveDevicesForTenant(tenantId: TenantId): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n
         FROM tenant_device_bindings b
         INNER JOIN devices d ON d.id = b.device_id
         WHERE b.tenant_id = ?`,
      )
      .get(tenantId) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  private consumeRateQuota(
    buckets: Map<string, number[]>,
    accountId: string,
    limit: number,
    nowMs: number,
    actionLabel: string,
  ): void {
    const cutoff = nowMs - this.rateWindowMs;
    const prev = buckets.get(accountId);
    const active = prev ? prev.filter((ts) => ts > cutoff) : [];
    if (active.length >= limit) {
      buckets.set(accountId, active);
      const retryAfterSec = Math.max(1, Math.ceil((active[0]! + this.rateWindowMs - nowMs) / 1000));
      throw new OAuthDeviceBridgeError(
        429,
        "rate_limited",
        `too many ${actionLabel} requests for this account; retry later`,
        retryAfterSec,
      );
    }
    if (!buckets.has(accountId) && buckets.size >= MAX_RATE_LIMIT_TRACKED_KEYS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
    active.push(nowMs);
    buckets.set(accountId, active);
  }

  /** Enrolls (or rotates an already-owned) Relay device for an authenticated OAuth session. */
  enrollDevice(
    session: VerifiedOAuthSession,
    body: Record<string, unknown>,
  ): OAuthDeviceEnrollResult {
    const rawKind = body.kind;
    let kind: DeviceKind;
    if (rawKind === undefined || rawKind === null || rawKind === "") {
      kind = "viewer";
    } else if (rawKind === "viewer" || rawKind === "host") {
      kind = rawKind;
    } else {
      throw new OAuthDeviceBridgeError(400, "invalid_device_kind", 'kind must be "viewer" or "host"');
    }

    let explicitName: string | undefined;
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== "string") {
        throw new OAuthDeviceBridgeError(400, "invalid_device_name", "name must be a string");
      }
      const cleaned = sanitizeText(body.name, MAX_DEVICE_NAME_LEN);
      if (cleaned) explicitName = cleaned;
    }

    let platform: string | undefined;
    if (body.platform !== undefined && body.platform !== null) {
      if (typeof body.platform !== "string") {
        throw new OAuthDeviceBridgeError(400, "invalid_platform", "platform must be a string");
      }
      const cleaned = sanitizeText(body.platform, MAX_PLATFORM_LEN);
      if (cleaned) platform = cleaned;
    }

    let requestedDeviceId: string | undefined;
    if (body.deviceId !== undefined && body.deviceId !== null) {
      if (typeof body.deviceId !== "string") {
        throw new OAuthDeviceBridgeError(400, "invalid_device_id", "deviceId must be a string");
      }
      const trimmed = body.deviceId.trim();
      if (trimmed) {
        if (!isValidDeviceId(trimmed)) {
          throw new OAuthDeviceBridgeError(400, "invalid_device_id", "invalid deviceId format");
        }
        requestedDeviceId = trimmed;
      }
    }

    const nowMs = this.now();
    this.consumeRateQuota(this.enrollRates, session.account.id, this.enrollRateLimit, nowMs, "device enrollment");

    const fallbackBase =
      sanitizeText(session.account.displayName, MAX_DEVICE_NAME_LEN) ||
      (kind === "host" ? "Atmamis Host" : "Atmamis Viewer");
    const defaultName = platform
      ? sanitizeText(`${fallbackBase} (${platform})`, MAX_DEVICE_NAME_LEN)
      : fallbackBase;

    let enrolled: { device: Device; token: string };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (requestedDeviceId) {
        const owner = this.tenants.getDeviceTenant(requestedDeviceId);
        const existing = this.store.getDevice(requestedDeviceId);
        if (owner !== session.account.tenantId || !existing) {
          throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
        }
        if (existing.kind !== kind) {
          throw new OAuthDeviceBridgeError(
            400,
            "device_kind_mismatch",
            "existing device kind does not match enrollment request",
          );
        }
        const rotated = this.store.rotateDeviceToken(existing.id, {
          ...(explicitName ? { name: explicitName } : {}),
          ...(platform ? { platform } : {}),
        });
        if (!rotated) {
          throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
        }
        enrolled = rotated;
      } else {
        const activeCount = this.countActiveDevicesForTenant(session.account.tenantId);
        if (activeCount >= this.maxActiveDevicesPerAccount) {
          throw new OAuthDeviceBridgeError(
            429,
            "device_limit_exceeded",
            `maximum active devices (${this.maxActiveDevicesPerAccount}) reached for this account`,
          );
        }
        const name = this.store.uniqueName(explicitName ?? defaultName);
        const created = this.store.createDevice({
          name,
          kind,
          ...(platform ? { platform } : {}),
        });
        // Atomically bind inside the same SQLite transaction with cryptographic token proof.
        this.tenants.bindDevice(session.tenantContext, created.device.id, {
          nowMs,
          proof: { kind: "device_token", token: created.token },
          requireProof: true,
        });
        enrolled = created;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error so the original failure surfaces
      }
      throw err;
    }

    const device = this.onDeviceEnrolled ? this.onDeviceEnrolled(enrolled.device) : enrolled.device;
    return {
      ok: true,
      device,
      token: enrolled.token,
      tenantId: session.account.tenantId,
      account: session.account,
      provider: session.provider,
    };
  }

  /** Mints a one-time `kind: "host"` pairing code owned by the authenticated OAuth account. */
  mintHostPairCode(
    session: VerifiedOAuthSession,
    body: Record<string, unknown>,
    publicUrl: string,
  ): OAuthHostPairCodeResult {
    if (body.kind !== undefined && body.kind !== null && body.kind !== "host") {
      throw new OAuthDeviceBridgeError(400, "invalid_pair_kind", 'only "host" pair codes may be minted');
    }
    let ttlSec: number | undefined;
    if (body.ttlSec !== undefined && body.ttlSec !== null) {
      if (typeof body.ttlSec !== "number" || !Number.isFinite(body.ttlSec) || body.ttlSec <= 0) {
        throw new OAuthDeviceBridgeError(400, "invalid_ttl", "ttlSec must be a positive number");
      }
      ttlSec = Math.floor(body.ttlSec);
    }

    const nowMs = this.now();
    this.consumeRateQuota(this.pairCodeRates, session.account.id, this.pairCodeRateLimit, nowMs, "pair-code");

    const activeCount = this.countActiveDevicesForTenant(session.account.tenantId);
    if (activeCount >= this.maxActiveDevicesPerAccount) {
      throw new OAuthDeviceBridgeError(
        429,
        "device_limit_exceeded",
        `maximum active devices (${this.maxActiveDevicesPerAccount}) reached for this account`,
      );
    }

    const row = this.store.createPairCode({
      kind: "host",
      ...(ttlSec !== undefined ? { ttlSec } : {}),
      createdBy: formatOAuthPairCodeCreator(session.account.tenantId, session.account.id, session.provider),
    });

    return {
      ok: true,
      code: row.code,
      kind: "host",
      expiresAt: row.expiresAt,
      tenantId: session.account.tenantId,
      link: pairLink(publicUrl, row.code),
    };
  }

  /**
   * Automatically binds a device paired via `POST /v1/pair` when its pair code was minted by
   * `POST /v1/auth/pair-code` OR by a tenant-bound viewer device via `POST /v1/pair/codes`.
   * Never steals a device already bound to another tenant.
   */
  bindPairedDeviceForOAuthCode(
    createdBy: string | null | undefined,
    device: Device,
    token: string,
  ): boolean {
    if (typeof createdBy !== "string" || !createdBy || createdBy === "admin" || createdBy === "setup") {
      return false;
    }
    const existingOwner = this.tenants.getDeviceTenant(device.id);
    const parsed = parseOAuthPairCodeCreator(createdBy);
    if (parsed) {
      const account = this.oauthStore.getAccountById(parsed.accountId);
      if (!account || account.tenantId !== parsed.tenantId) return false;
      if (existingOwner === account.tenantId) return true;
      if (existingOwner !== null) return false;
      const ctx = createOAuthTenantContext({
        tenantId: account.tenantId,
        accountId: account.id,
        provider: parsed.provider,
      });
      this.tenants.bindDevice(ctx, device.id, {
        nowMs: this.now(),
        proof: { kind: "device_token", token },
        requireProof: true,
      });
      return true;
    }
    // Traditional `POST /v1/pair/codes` minted by a tenant-bound viewer device inherits that tenant.
    const creatorTenant = this.tenants.getDeviceTenant(createdBy);
    if (!creatorTenant) return false;
    if (existingOwner === creatorTenant) return true;
    if (existingOwner !== null) return false;
    const ctx = createDeviceTenantContext({ id: createdBy }, creatorTenant);
    this.tenants.bindDevice(ctx, device.id, {
      nowMs: this.now(),
      proof: { kind: "device_token", token },
      requireProof: true,
    });
    return true;
  }

  /** Handles `POST /v1/auth/device` and `POST /v1/auth/pair-code`; returns `true` when matched. */
  async handleHttp(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (path !== "/v1/auth/device" && path !== "/v1/auth/pair-code") return false;
    if (req.method !== "POST") {
      sendJson(res, 405, { error: { code: "method_not_allowed", message: "POST required" } }, { Allow: "POST" });
      return true;
    }

    const session = this.oauth.authenticateRequest(req);
    if (!session) {
      sendJson(res, 401, { error: { code: "unauthorized", message: "valid OAuth session token required" } });
      return true;
    }

    try {
      const body = await readOptionalJsonObject(req);
      if (path === "/v1/auth/device") {
        const result = this.enrollDevice(session, body);
        sendJson(res, 201, result);
        return true;
      }
      const result = this.mintHostPairCode(session, body, this.getPublicUrl(req));
      sendJson(res, 200, result);
      return true;
    } catch (err) {
      if (err instanceof OAuthDeviceBridgeError) {
        sendJson(
          res,
          err.status,
          { error: { code: err.code, message: err.message } },
          err.retryAfterSec !== undefined ? { "Retry-After": String(err.retryAfterSec) } : undefined,
        );
        return true;
      }
      if (err instanceof TenantIsolationError) {
        sendJson(res, err.status, { error: { code: err.code, message: err.message } });
        return true;
      }
      sendJson(res, 500, { error: { code: "internal", message: "internal authentication error" } });
      return true;
    }
  }
}
