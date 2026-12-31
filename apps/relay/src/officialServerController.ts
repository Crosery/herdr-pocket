/**
 * Thin HTTP & Service Coordinator for Official Server Hardening (`T-018` + `T-033`).
 *
 * Keeps `apps/relay/src/server.ts` slim and under its line-count ratchet while wiring:
 * - Module A: Qiniu / S3 OSS CDN offload (`/v1/oss/*` + release installer CDN redirects)
 * - Module B: Multi-tenant isolation (`/v1/tenant/*`, `/v1/security/boundary`),
 *   Zero-Knowledge E2EE Vault (`/v1/e2ee/*`), and Content-Free Privacy Telemetry (`/v1/telemetry/*`)
 * - Module C: Fast Binary File Transfer & Directory ETag 304 (`/v1/files-fast/*`)
 * - Module E: GitHub & Google OAuth 2.0 / OIDC login (`/v1/auth/*`)
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { readHttpJson } from "./httpAuth.ts";
import {
  E2eeVaultError,
  E2eeVaultStore,
  type E2eeVaultOptions,
} from "./e2eeVault.ts";
import {
  DirectoryEtagRelayCache,
  RELAY_DEFAULT_TENANT_BYTES_PER_SEC,
  streamBinaryFileHttp,
  type BinaryStreamSource,
} from "./fileRelayFast.ts";
import {
  FastFileStreamError,
  createHostChunkBinaryStreamSource,
} from "./fastFileHostReader.ts";
import {
  PerIpConnectionTracker,
  SlidingWindowIpRateLimiter,
} from "./officialHardeningGuards.ts";
import {
  MediaOffloadError,
  MediaOffloadService,
  loadMediaOffloadConfig,
  type MediaOffloadConfig,
} from "./mediaOffload.ts";
import {
  OAuthAccountsService,
  loadOAuthConfig,
  type GoogleIdTokenVerifier,
  type OAuthConfig,
} from "./oauthAccounts.ts";
import {
  OAuthDeviceBridge,
  type OAuthDeviceBridgeOptions,
} from "./oauthDeviceBridge.ts";
import { OAuthStore } from "./oauthStore.ts";
import type { Store } from "./store.ts";
import { PrivacyTelemetryCollector } from "./privacyTelemetry.ts";
import { PrivacyTelemetryStore } from "./telemetryPersistence.ts";
import { SocialHandleDiscoveryService, type SocialHandleDiscoveryOptions } from "./socialHandleDiscovery.ts";
import {
  OPAQUE_TENANT_DENIAL_MESSAGE,
  PLANE_BOUNDARY_MANIFEST,
  TenantIsolationError,
  TenantOwnershipStore,
  assertControlPlaneCannotAccessE2eeKey,
  createDeviceTenantContext,
  isValidDeviceId,
  type DeviceBindProof,
  type TenantContext,
} from "./tenantIsolation.ts";

export interface DeviceBindAuthorizationRequest {
  readonly ctx: TenantContext;
  readonly deviceId: string;
  readonly req: IncomingMessage;
  readonly deviceToken?: string;
  readonly registeredDeviceExists: boolean;
}

export type DeviceBindAuthorizer = (
  input: DeviceBindAuthorizationRequest,
) => boolean | Promise<boolean>;

export interface OfficialServerOptions {
  readonly oss?: Partial<MediaOffloadConfig>;
  readonly oauth?: Partial<OAuthConfig>;
  readonly oauthFetch?: typeof fetch;
  readonly googleIdTokenVerifier?: GoogleIdTokenVerifier;
  readonly oauthJwksCacheTtlMs?: number;
  readonly oauthJwksFetchTimeoutMs?: number;
  readonly oauthDeviceBridge?: OAuthDeviceBridgeOptions;
  readonly authorizeDeviceBind?: DeviceBindAuthorizer;
  readonly requireDeviceBindProof?: boolean;
  readonly requireTelemetryAuth?: boolean;
  readonly telemetryRateLimitPerMin?: number;
  readonly telemetryRateWindowMs?: number;
  readonly maxConnectionsPerIp?: number;
  readonly socialDiscovery?: SocialHandleDiscoveryOptions;
  readonly e2eeVault?: E2eeVaultOptions;
  readonly dirCacheTtlMs?: number;
  readonly tenantMaxBytesPerSec?: number;
  readonly fastBinaryFileReader?: (params: {
    readonly deviceId: string;
    readonly path: string;
    readonly ctx: TenantContext;
  }) => Promise<BinaryStreamSource>;
  readonly now?: () => number;
}

export interface OfficialServerControllerDeps extends OfficialServerOptions {
  readonly db: DatabaseSync;
  readonly store?: Store;
  readonly getPublicUrl: (req?: IncomingMessage) => string;
  readonly getClientIp?: (req: IncomingMessage) => string;
  readonly authenticateLegacy: (req: IncomingMessage, url: URL) => Device | "admin" | null;
  readonly onDeviceEnrolled?: (device: Device) => Device;
  readonly callHost: <M extends RpcMethod>(
    to: string,
    method: M,
    params: RpcParams<M>,
    timeoutMs?: number,
  ) => Promise<RpcResult<M>>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function sendTypedError(res: ServerResponse, err: unknown): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.destroyed) res.destroy();
    return;
  }
  if (
    err instanceof TenantIsolationError ||
    err instanceof E2eeVaultError ||
    err instanceof MediaOffloadError ||
    err instanceof FastFileStreamError
  ) {
    sendJson(res, err.status, { error: { code: err.code, message: err.message } });
    return;
  }
  sendJson(res, 500, { error: { code: "internal", message: "internal server error" } });
}

export class OfficialServerController {
  readonly tenants: TenantOwnershipStore;
  readonly e2eeVault: E2eeVaultStore;
  readonly mediaOffload: MediaOffloadService;
  readonly telemetry: PrivacyTelemetryCollector;
  readonly oauthStore: OAuthStore;
  readonly oauth: OAuthAccountsService;
  readonly oauthDeviceBridge: OAuthDeviceBridge | null;
  readonly dirCache: DirectoryEtagRelayCache;
  readonly ipConnTracker: PerIpConnectionTracker;
  readonly socialDiscovery: SocialHandleDiscoveryService;

  private readonly authenticateLegacy: OfficialServerControllerDeps["authenticateLegacy"];
  private readonly getClientIp: (req: IncomingMessage) => string;
  private readonly callHost: OfficialServerControllerDeps["callHost"];
  private readonly authorizeDeviceBind?: DeviceBindAuthorizer;
  private readonly requireDeviceBindProof: boolean;
  private readonly requireTelemetryAuth: boolean;
  private readonly telemetryRateLimiter: SlidingWindowIpRateLimiter;
  private readonly fastBinaryFileReader?: OfficialServerOptions["fastBinaryFileReader"];
  private readonly tenantMaxBytesPerSec: number;
  private readonly now: () => number;

  constructor(deps: OfficialServerControllerDeps) {
    this.authenticateLegacy = deps.authenticateLegacy;
    this.getClientIp = deps.getClientIp ?? ((req) => req.socket?.remoteAddress ?? "?");
    this.callHost = deps.callHost;
    this.authorizeDeviceBind = deps.authorizeDeviceBind;
    const envStrictBind = process.env.RELAY_REQUIRE_DEVICE_BIND_PROOF?.trim().toLowerCase();
    this.requireDeviceBindProof =
      deps.requireDeviceBindProof ?? (envStrictBind === "1" || envStrictBind === "true");
    const envTelAuth = process.env.RELAY_TELEMETRY_REQUIRE_AUTH?.trim().toLowerCase();
    this.requireTelemetryAuth =
      deps.requireTelemetryAuth ?? (envTelAuth === "1" || envTelAuth === "true");
    this.telemetryRateLimiter = new SlidingWindowIpRateLimiter({
      limit: deps.telemetryRateLimitPerMin,
      windowMs: deps.telemetryRateWindowMs,
    });
    this.ipConnTracker = new PerIpConnectionTracker(deps.maxConnectionsPerIp ?? 0);
    this.fastBinaryFileReader = deps.fastBinaryFileReader;
    this.tenantMaxBytesPerSec = deps.tenantMaxBytesPerSec ?? RELAY_DEFAULT_TENANT_BYTES_PER_SEC;
    this.now = deps.now ?? (() => Date.now());

    const ossCfg: MediaOffloadConfig = { ...loadMediaOffloadConfig({}), ...deps.oss };
    const oauthCfg: OAuthConfig = { ...loadOAuthConfig({}), ...deps.oauth };

    this.tenants = new TenantOwnershipStore(deps.db);
    this.e2eeVault = new E2eeVaultStore(deps.db, {
      ossKeyPrefix: ossCfg.keyPrefix,
      ...deps.e2eeVault,
    });
    this.mediaOffload = new MediaOffloadService(ossCfg);
    this.telemetry = new PrivacyTelemetryCollector({
      store: new PrivacyTelemetryStore(deps.db, { now: this.now }),
    });
    this.oauthStore = new OAuthStore(deps.db);
    this.oauth = new OAuthAccountsService({
      store: this.oauthStore,
      config: oauthCfg,
      getPublicUrl: deps.getPublicUrl,
      fetchImpl: deps.oauthFetch,
      googleIdTokenVerifier: deps.googleIdTokenVerifier,
      jwksCacheTtlMs: deps.oauthJwksCacheTtlMs,
      jwksFetchTimeoutMs: deps.oauthJwksFetchTimeoutMs,
      now: this.now,
    });
    this.oauthDeviceBridge = deps.store
      ? new OAuthDeviceBridge({
          db: deps.db,
          store: deps.store,
          oauth: this.oauth,
          oauthStore: this.oauthStore,
          tenants: this.tenants,
          getPublicUrl: deps.getPublicUrl,
          onDeviceEnrolled: deps.onDeviceEnrolled,
          now: this.now,
          ...deps.oauthDeviceBridge,
        })
      : null;
    this.dirCache = new DirectoryEtagRelayCache({ ttlMs: deps.dirCacheTtlMs });
    this.socialDiscovery = new SocialHandleDiscoveryService(deps.db, {
      now: this.now,
      ...deps.socialDiscovery,
    });
  }

  /** Automatically binds a host paired with an OAuth-minted pair code to its owning tenant. */
  bindPairedDeviceForOAuthCode(
    createdBy: string | null | undefined,
    device: Device,
    token: string,
  ): boolean {
    return this.oauthDeviceBridge?.bindPairedDeviceForOAuthCode(createdBy, device, token) ?? false;
  }

  /** Resolves a strict control-plane `TenantContext` from either an OAuth Bearer session or a paired device token. */
  resolveTenantContext(req: IncomingMessage, url: URL): TenantContext | null {
    const oauthSession = this.oauth.authenticateRequest(req);
    if (oauthSession) return oauthSession.tenantContext;
    const legacy = this.authenticateLegacy(req, url);
    if (!legacy || legacy === "admin") return null;
    const boundTenant = this.tenants.getDeviceTenant(legacy.id);
    return createDeviceTenantContext(legacy, boundTenant);
  }

  /** Handles all `/v1/auth/*`, `/v1/security/boundary`, `/v1/tenant/*`, `/v1/e2ee/*`, `/v1/oss/*`, `/v1/telemetry/*`, and `/v1/files-fast/*` routes. */
  async handleHttp(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> {
    if (path.startsWith("/v1/auth/")) {
      if (this.oauthDeviceBridge && (await this.oauthDeviceBridge.handleHttp(req, res, path))) {
        return true;
      }
      return this.oauth.handleHttp(req, res, path, url);
    }

    if (req.method === "GET" && path === "/v1/security/boundary") {
      sendJson(res, 200, PLANE_BOUNDARY_MANIFEST);
      return true;
    }

    if (path.startsWith("/v1/telemetry/")) {
      return this.handleTelemetry(req, res, path, url);
    }

    if (path.startsWith("/v1/tenant/")) {
      return this.handleTenantDevices(req, res, path, url);
    }

    if (path.startsWith("/v1/e2ee/")) {
      return this.handleE2eeVault(req, res, path, url);
    }

    if (path.startsWith("/v1/oss/")) {
      return this.handleOssOffload(req, res, path, url);
    }

    if (path.startsWith("/v1/files-fast/")) {
      return this.handleFastFiles(req, res, path, url);
    }

    if (path.startsWith("/v1/social/handle/")) {
      const ctx = this.resolveTenantContext(req, url);
      if (!ctx) {
        sendJson(res, 401, { error: { code: "unauthorized", message: "authentication required" } });
        return true;
      }
      return this.socialDiscovery.handleHttp(req, res, path, url, ctx, this.getClientIp(req));
    }

    return false;
  }

  private async handleTelemetry(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<boolean> {
    if (req.method === "POST" && path === "/v1/telemetry/events") {
      if (this.requireTelemetryAuth) {
        const oauth = this.oauth.authenticateRequest(req);
        const legacy = oauth ? null : this.authenticateLegacy(req, url);
        if (!oauth && !legacy) {
          sendJson(res, 401, { error: { code: "unauthorized", message: "authentication required" } });
          return true;
        }
      }
      const gate = this.telemetryRateLimiter.consume(this.getClientIp(req), this.now());
      if (!gate.allowed) {
        res.writeHead(429, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Retry-After": String(gate.retryAfterSec),
          "X-Content-Type-Options": "nosniff",
        });
        res.end(JSON.stringify({ error: { code: "rate_limited", message: "too many telemetry requests; retry later" } }));
        return true;
      }
      const body = await readHttpJson(req, 64 * 1024);
      if (!body) {
        sendJson(res, 400, { error: { code: "invalid_payload", message: "JSON body with events array is required" } });
        return true;
      }
      const resBatch = this.telemetry.ingestBatch(body.events, this.now());
      if (!resBatch.ok) {
        sendJson(res, 400, { error: { code: resBatch.code, message: resBatch.message, ...(resBatch.index !== undefined ? { index: resBatch.index } : {}) } });
        return true;
      }
      sendJson(res, 202, { ok: true, accepted: resBatch.accepted });
      return true;
    }
    if (req.method === "GET" && path === "/v1/telemetry/stats") {
      if (this.requireTelemetryAuth) {
        const legacy = this.authenticateLegacy(req, url);
        if (legacy !== "admin") {
          sendJson(res, 403, { error: { code: "forbidden", message: "admin authentication required" } });
          return true;
        }
      }
      sendJson(res, 200, this.telemetry.stats());
      return true;
    }
    return false;
  }

  private async handleTenantDevices(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<boolean> {
    const ctx = this.resolveTenantContext(req, url);
    if (!ctx) {
      sendJson(res, 401, { error: { code: "unauthorized", message: "authentication required" } });
      return true;
    }
    try {
      if (req.method === "GET" && path === "/v1/tenant/devices") {
        sendJson(res, 200, { tenantId: ctx.tenantId, deviceIds: this.tenants.listTenantDeviceIds(ctx.tenantId) });
        return true;
      }
      if (req.method === "POST" && path === "/v1/tenant/devices/bind") {
        const body = await readHttpJson(req);
        const deviceId = typeof body?.deviceId === "string" ? body.deviceId.trim() : "";
        if (!isValidDeviceId(deviceId)) {
          throw new TenantIsolationError(400, "invalid_tenant", "invalid deviceId format");
        }
        const rawHeaderToken = req.headers["x-pocket-device-token"];
        const headerToken = typeof rawHeaderToken === "string" ? rawHeaderToken.trim() : "";
        const bodyToken = typeof body?.deviceToken === "string" ? body.deviceToken.trim() : "";
        const deviceToken = bodyToken || headerToken;
        const registeredDeviceExists = this.tenants.getRegisteredDeviceTokenHash(deviceId) !== null;

        let proof: DeviceBindProof | undefined;
        if (this.authorizeDeviceBind) {
          const allowed = await this.authorizeDeviceBind({
            ctx,
            deviceId,
            req,
            ...(deviceToken ? { deviceToken } : {}),
            registeredDeviceExists,
          });
          if (!allowed) {
            throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
          }
          proof = { kind: "authorizer_callback" };
        } else if (deviceToken) {
          proof = { kind: "device_token", token: deviceToken };
        } else if (ctx.principalKind === "device" && ctx.principalId === deviceId) {
          proof = { kind: "device_self" };
        } else if (!this.requireDeviceBindProof && !this.tenants.hasRegisteredDevices() && !registeredDeviceExists) {
          proof = { kind: "unregistered_synthetic_compat" };
        }

        const bound = this.tenants.bindDevice(ctx, deviceId, {
          nowMs: this.now(),
          proof,
          requireProof: this.requireDeviceBindProof,
        });
        sendJson(res, 200, bound);
        return true;
      }
      const m = /^\/v1\/tenant\/devices\/([^/]+)$/.exec(path);
      if (m && req.method === "DELETE") {
        const ok = this.tenants.unbindDevice(ctx, decodeURIComponent(m[1]!));
        if (!ok) {
          sendJson(res, 404, { error: { code: "not_found", message: OPAQUE_TENANT_DENIAL_MESSAGE } });
          return true;
        }
        sendJson(res, 200, { ok: true });
        return true;
      }
    } catch (err) {
      sendTypedError(res, err);
      return true;
    }
    return false;
  }

  private async handleE2eeVault(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<boolean> {
    const ctx = this.resolveTenantContext(req, url);
    if (!ctx) {
      sendJson(res, 401, { error: { code: "unauthorized", message: "authentication required" } });
      return true;
    }
    try {
      // Zero-knowledge boundary: control-plane / OAuth sessions can NEVER request or retrieve E2EE keys.
      if (path === "/v1/e2ee/keys" || path.startsWith("/v1/e2ee/keys/")) {
        assertControlPlaneCannotAccessE2eeKey(ctx);
      }
      if (req.method === "POST" && path === "/v1/e2ee/blobs") {
        const body = await readHttpJson(req, 4 * 1024 * 1024);
        if (!body) {
          sendJson(res, 400, { error: { code: "invalid_envelope", message: "valid JSON envelope body required" } });
          return true;
        }
        const stored = this.e2eeVault.putBlob(ctx, body, { nowMs: this.now() });
        sendJson(res, 201, stored);
        return true;
      }
      if (req.method === "GET" && path === "/v1/e2ee/usage") {
        sendJson(res, 200, this.e2eeVault.getTenantUsage(ctx));
        return true;
      }
      if (req.method === "GET" && path === "/v1/e2ee/search") {
        const token = url.searchParams.get("token") ?? "";
        const limit = Number(url.searchParams.get("limit") ?? "25");
        const blobs = this.e2eeVault.searchByBlindIndex(ctx, token, Number.isFinite(limit) ? limit : 25);
        sendJson(res, 200, { blobs });
        return true;
      }
      const m = /^\/v1\/e2ee\/blobs\/([^/]+)$/.exec(path);
      if (m) {
        const blobId = decodeURIComponent(m[1]!);
        if (req.method === "GET") {
          sendJson(res, 200, this.e2eeVault.getBlob(ctx, blobId));
          return true;
        }
        if (req.method === "DELETE") {
          this.e2eeVault.deleteBlob(ctx, blobId);
          sendJson(res, 200, { ok: true });
          return true;
        }
      }
    } catch (err) {
      sendTypedError(res, err);
      return true;
    }
    return false;
  }

  private async handleOssOffload(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<boolean> {
    if (req.method === "GET" && path === "/v1/oss/config") {
      sendJson(res, 200, this.mediaOffload.publicStatus());
      return true;
    }
    const ctx = this.resolveTenantContext(req, url);
    if (!ctx) {
      sendJson(res, 401, { error: { code: "unauthorized", message: "authentication required" } });
      return true;
    }
    try {
      if (req.method === "POST" && path === "/v1/oss/upload-token") {
        const body = await readHttpJson(req);
        if (!body) {
          sendJson(res, 400, { error: { code: "bad_request", message: "JSON body required" } });
          return true;
        }
        const grant = this.mediaOffload.issueUploadGrant(
          ctx,
          {
            category: typeof body.category === "string" ? body.category : undefined,
            filename: typeof body.filename === "string" ? body.filename : "",
            sizeBytes: typeof body.sizeBytes === "number" ? body.sizeBytes : -1,
            mimeType: typeof body.mimeType === "string" ? body.mimeType : undefined,
            visibility: body.visibility === "public_release" ? "public_release" : "e2ee_ciphertext",
            ciphertextSha256: typeof body.ciphertextSha256 === "string" ? body.ciphertextSha256 : undefined,
          },
          this.now(),
        );
        sendJson(res, 200, grant);
        return true;
      }
      if (req.method === "POST" && path === "/v1/oss/download-url") {
        const body = await readHttpJson(req);
        const objectKey = typeof body?.objectKey === "string" ? body.objectKey : "";
        const grant = this.mediaOffload.issuePrivateDownloadUrl(ctx, objectKey, {
          expectedBytes: typeof body?.expectedBytes === "number" ? body.expectedBytes : undefined,
          ciphertextSha256: typeof body?.ciphertextSha256 === "string" ? body.ciphertextSha256 : undefined,
          nowMs: this.now(),
        });
        sendJson(res, 200, grant);
        return true;
      }
    } catch (err) {
      sendTypedError(res, err);
      return true;
    }
    return false;
  }

  private async handleFastFiles(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<boolean> {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    const ctx = this.resolveTenantContext(req, url);
    if (!ctx) {
      sendJson(res, 401, { error: { code: "unauthorized", message: "authentication required" } });
      return true;
    }
    const deviceId = (url.searchParams.get("deviceId") ?? "").trim();
    const relPath = (url.searchParams.get("path") ?? "").trim();
    try {
      this.tenants.assertDeviceOwnedByTenant(ctx, deviceId);

      if (path === "/v1/files-fast/list") {
        const hidden = url.searchParams.get("hidden") === "1";
        const all = url.searchParams.get("all") === "1";
        const limitRaw = Number(url.searchParams.get("limit") ?? "");
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(2000, Math.floor(limitRaw)) : undefined;
        const flagsKey = `h=${hidden}|a=${all}|l=${limit ?? ""}`;
        const nowMs = this.now();
        let cached = this.dirCache.get(ctx, deviceId, relPath, flagsKey, nowMs);
        if (!cached) {
          const listed = await this.callHost(deviceId, "files.list", {
            path: relPath || undefined,
            hidden,
            all,
            ...(limit ? { limit } : {}),
          });
          cached = this.dirCache.put(ctx, deviceId, relPath, listed, { flagsKey, nowMs });
        }
        this.dirCache.writeCachedListingResponse(req, res, cached);
        return true;
      }

      if (path === "/v1/files-fast/stream") {
        if (!relPath || relPath.includes("..") || relPath.includes("\\")) {
          sendJson(res, 400, { error: { code: "bad_request", message: "invalid file path" } });
          return true;
        }
        const agent = (url.searchParams.get("agent") ?? "").trim() || undefined;
        const cwd = (url.searchParams.get("cwd") ?? "").trim() || undefined;
        const source = this.fastBinaryFileReader
          ? await this.fastBinaryFileReader({ deviceId, path: relPath, ctx })
          : await createHostChunkBinaryStreamSource(this.callHost, { deviceId, path: relPath, agent, cwd });
        await streamBinaryFileHttp(req, res, source, { maxBytesPerSec: this.tenantMaxBytesPerSec });
        return true;
      }
    } catch (err) {
      sendTypedError(res, err);
      return true;
    }
    return false;
  }
}
