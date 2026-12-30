/**
 * Qiniu Personal OSS & S3-Compatible Object Storage + CDN Offload (Pure `node:crypto`).
 *
 * Designed for bandwidth-constrained official relays (e.g. 4C4G / 20 Mbps):
 * - Pure env-driven configuration (`RELAY_OSS_PROVIDER=none|qiniu|s3`), defaulting to `none`
 *   for zero impact on self-hosted relays.
 * - Strict Qiniu official `PutPolicy` URL-safe Base64 + HMAC-SHA1 upload token issuance and
 *   private-bucket time-limited download URL signing (`e=` + `token=`), plus pure-crypto S3
 *   SigV4 presigned PUT/GET URLs (zero third-party SDKs, AGPL-3.0 compatible).
 * - Tenant isolation: forces every private object key under `[prefix/]tenants/<tenantHash>/...`,
 *   blocking path traversal, forged foreign prefixes, oversized `fsizeLimit`, and disallowed MIME.
 * - Zero-knowledge content rule: private user objects MUST be client-encrypted ciphertext blobs
 *   (`application/octet-stream` + verified 64-hex `ciphertextSha256`) unless explicitly scoped to
 *   public signed release installers (`releases/<tag>/<asset>`).
 * - Per-tenant request rate limiting and hourly bandwidth quota protection against drain attacks.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  OPAQUE_TENANT_DENIAL_MESSAGE,
  TenantIsolationError,
  deriveTenantHash,
  type TenantContext,
} from "./tenantIsolation.ts";

export type OssProvider = "none" | "qiniu" | "s3";

export interface MediaOffloadConfig {
  readonly provider: OssProvider;
  readonly accessKey: string;
  readonly secretKey: string;
  readonly bucket: string;
  /** Legacy combined CDN origin (kept for backwards compatibility when `privateCdnOrigin` is unset). */
  readonly publicCdnOrigin: string;
  /** Dedicated private E2EE bucket CDN origin (signed downloads only; NEVER used for public release 302). */
  readonly privateCdnOrigin?: string;
  /** Explicit public Release CDN base URL (e.g. `https://releases.example.com/releases`); enables release 302. */
  readonly releasePublicBaseUrl?: string;
  /** Explicit release CDN 302 switch; defaults to false when `privateCdnOrigin` is used without `releasePublicBaseUrl`. */
  readonly releaseRedirectEnabled?: boolean;
  readonly uploadEndpoint: string;
  readonly s3Region: string;
  readonly privateDownloadTtlSec: number;
  readonly uploadTokenTtlSec: number;
  readonly keyPrefix: string;
  readonly maxUploadBytes: number;
  readonly tenantRateLimitPerMin: number;
  readonly tenantBandwidthBytesPerHour: number;
  readonly maxTrackedQuotaTenants?: number;
}

export const DEFAULT_OSS_PRIVATE_DOWNLOAD_TTL_SEC = 300;
export const MIN_OSS_DOWNLOAD_TTL_SEC = 30;
export const MAX_OSS_DOWNLOAD_TTL_SEC = 3_600;
export const DEFAULT_OSS_UPLOAD_TTL_SEC = 600;
export const DEFAULT_OSS_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const DEFAULT_OSS_TENANT_RATE_PER_MIN = 60;
export const DEFAULT_OSS_TENANT_BANDWIDTH_PER_HOUR = 256 * 1024 * 1024;
/** Upper bound on in-memory per-tenant quota buckets to prevent unbounded Map growth on 4 GiB hosts. */
export const DEFAULT_OSS_MAX_QUOTA_TENANTS = 4_096;
const QUOTA_RATE_WINDOW_MS = 60_000;
const QUOTA_BW_WINDOW_MS = 3_600_000;

const DEFAULT_QINIU_UPLOAD_ENDPOINT = "https://upload.qiniup.com";
const DEFAULT_S3_REGION = "ap-east-1";

export const OSS_E2EE_CIPHERTEXT_MIME = "application/octet-stream";
const ALLOWED_PUBLIC_MIME_TYPES = new Set<string>([
  "application/octet-stream",
  "application/vnd.android.package-archive",
  "application/x-apple-diskimage",
  "application/zip",
  "application/gzip",
  "text/plain",
  "application/json",
]);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SAFE_CATEGORY_RE = /^(?:e2ee|attachments|media|backups)$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const RELEASE_ASSET_RE = /^[A-Za-z0-9._-]{1,160}$/;

export class MediaOffloadError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "MediaOffloadError";
    this.status = status;
    this.code = code;
  }
}

type Env = Record<string, string | undefined>;

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizePrefix(raw: string | undefined): string {
  const clean = (raw ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!clean) return "";
  if (clean.includes("..") || clean.includes("\\") || !/^[A-Za-z0-9/_-]{1,64}$/.test(clean)) {
    return "";
  }
  return clean;
}

function sanitizeOrigin(raw: string | undefined): string {
  const clean = (raw ?? "").trim().replace(/\/+$/g, "");
  if (!clean) return "";
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/g, "")}`;
  } catch {
    return "";
  }
}

/** Loads Qiniu / S3 OSS offload configuration from environment variables (defaults to `none`). */
export function loadMediaOffloadConfig(env: Env): MediaOffloadConfig {
  const rawProvider = (env.RELAY_OSS_PROVIDER ?? "none").trim().toLowerCase();
  const provider: OssProvider = rawProvider === "qiniu" || rawProvider === "s3" ? rawProvider : "none";
  const accessKey = (env.RELAY_OSS_ACCESS_KEY ?? "").trim();
  const secretKey = (env.RELAY_OSS_SECRET_KEY ?? "").trim();
  const bucket = (env.RELAY_OSS_BUCKET ?? "").trim();
  const privateCdnOrigin = sanitizeOrigin(env.RELAY_OSS_PRIVATE_CDN_ORIGIN);
  const legacyPublicCdnOrigin = sanitizeOrigin(env.RELAY_OSS_PUBLIC_CDN_ORIGIN);
  const publicCdnOrigin = privateCdnOrigin || legacyPublicCdnOrigin;
  const releasePublicBaseUrl = sanitizeOrigin(env.RELAY_OSS_RELEASE_PUBLIC_BASE_URL);
  const rawReleaseRedirect = env.RELAY_OSS_RELEASE_REDIRECT_ENABLED?.trim().toLowerCase();
  const releaseRedirectEnabled =
    rawReleaseRedirect === "0" || rawReleaseRedirect === "false"
      ? false
      : rawReleaseRedirect === "1" || rawReleaseRedirect === "true"
        ? true
        : Boolean(releasePublicBaseUrl || (!privateCdnOrigin && legacyPublicCdnOrigin));
  const uploadEndpoint =
    sanitizeOrigin(env.RELAY_OSS_UPLOAD_ENDPOINT) ||
    (provider === "qiniu" ? DEFAULT_QINIU_UPLOAD_ENDPOINT : publicCdnOrigin);
  const s3Region = (env.RELAY_OSS_S3_REGION ?? DEFAULT_S3_REGION).trim() || DEFAULT_S3_REGION;
  const privateDownloadTtlSec = clampInt(
    env.RELAY_OSS_PRIVATE_DOWNLOAD_TTL_SEC,
    DEFAULT_OSS_PRIVATE_DOWNLOAD_TTL_SEC,
    MIN_OSS_DOWNLOAD_TTL_SEC,
    MAX_OSS_DOWNLOAD_TTL_SEC,
  );
  const uploadTokenTtlSec = clampInt(
    env.RELAY_OSS_UPLOAD_TTL_SEC,
    DEFAULT_OSS_UPLOAD_TTL_SEC,
    60,
    3_600,
  );
  const keyPrefix = sanitizePrefix(env.RELAY_OSS_KEY_PREFIX);
  const maxUploadBytes = clampInt(
    env.RELAY_OSS_MAX_UPLOAD_BYTES,
    DEFAULT_OSS_MAX_UPLOAD_BYTES,
    1024,
    256 * 1024 * 1024,
  );
  const tenantRateLimitPerMin = clampInt(
    env.RELAY_OSS_TENANT_RATE_PER_MIN,
    DEFAULT_OSS_TENANT_RATE_PER_MIN,
    1,
    1_000,
  );
  const tenantBandwidthBytesPerHour = clampInt(
    env.RELAY_OSS_TENANT_BANDWIDTH_BYTES_PER_HOUR,
    DEFAULT_OSS_TENANT_BANDWIDTH_PER_HOUR,
    64 * 1024,
    10 * 1024 * 1024 * 1024,
  );

  const maxTrackedQuotaTenants = clampInt(
    env.RELAY_OSS_MAX_QUOTA_TENANTS,
    DEFAULT_OSS_MAX_QUOTA_TENANTS,
    16,
    100_000,
  );

  return {
    provider,
    accessKey,
    secretKey,
    bucket,
    publicCdnOrigin,
    ...(privateCdnOrigin ? { privateCdnOrigin } : {}),
    ...(releasePublicBaseUrl ? { releasePublicBaseUrl } : {}),
    releaseRedirectEnabled,
    uploadEndpoint,
    s3Region,
    privateDownloadTtlSec,
    uploadTokenTtlSec,
    keyPrefix,
    maxUploadBytes,
    tenantRateLimitPerMin,
    tenantBandwidthBytesPerHour,
    maxTrackedQuotaTenants,
  };
}

/** Qiniu official `urlsafe_base64_encode`: replaces `+`->`-`, `/`->`_` while preserving `=` padding. */
export function toQiniuBase64Url(input: string | Uint8Array): string {
  const b64 = Buffer.from(input).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_");
}

export function fromQiniuBase64Url(encoded: string): Buffer {
  const std = encoded.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(std, "base64");
}

function encodeObjectKeyPath(objectKey: string): string {
  return objectKey.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

/** Builds a strictly tenant-isolated object key under `[prefix/]tenants/<tenantHash>/<category>/<name>`. */
export function buildTenantObjectKey(
  ctx: TenantContext,
  category: string,
  rawName: string,
  keyPrefix = "",
): string {
  const cat = category.trim().toLowerCase();
  if (!SAFE_CATEGORY_RE.test(cat)) {
    throw new MediaOffloadError(400, "invalid_category", "unsupported object category");
  }
  const name = rawName.trim();
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    throw new MediaOffloadError(400, "invalid_key", "malformed object name encoding");
  }
  if (
    !name ||
    name !== decoded ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\") ||
    /[\x00-\x1f]/.test(name) ||
    !SAFE_SEGMENT_RE.test(name)
  ) {
    throw new MediaOffloadError(400, "invalid_key", "object name contains illegal path or traversal characters");
  }
  const tenantHash = deriveTenantHash(ctx.tenantId);
  const base = keyPrefix ? `${keyPrefix}/tenants/${tenantHash}` : `tenants/${tenantHash}`;
  return `${base}/${cat}/${name}`;
}

/** Verifies an object key belongs strictly to `ctx.tenantId` and contains no traversal segments. */
export function assertTenantOwnsObjectKey(ctx: TenantContext, objectKey: string, keyPrefix = ""): string {
  const key = objectKey.trim();
  let decoded = key;
  try {
    decoded = decodeURIComponent(key);
  } catch {
    throw new MediaOffloadError(400, "invalid_key", "malformed objectKey");
  }
  if (
    !key ||
    key.startsWith("/") ||
    key.includes("\\") ||
    key.includes("..") ||
    decoded.includes("..") ||
    key.includes("//") ||
    /[\x00-\x1f]/.test(key)
  ) {
    throw new MediaOffloadError(400, "invalid_key", "objectKey contains illegal path or traversal characters");
  }
  const tenantHash = deriveTenantHash(ctx.tenantId);
  const expectedPrefix = keyPrefix ? `${keyPrefix}/tenants/${tenantHash}/` : `tenants/${tenantHash}/`;
  if (!key.startsWith(expectedPrefix) || key.length <= expectedPrefix.length) {
    throw new TenantIsolationError(403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE);
  }
  return key;
}

export interface QiniuPutPolicy {
  readonly scope: string;
  readonly deadline: number;
  readonly fsizeLimit: number;
  readonly mimeLimit: string;
  readonly insertOnly?: 0 | 1;
}

/** Issues a Qiniu official `PutPolicy` upload token using pure `node:crypto` HMAC-SHA1. */
export function createQiniuUploadToken(
  cfg: Pick<MediaOffloadConfig, "accessKey" | "secretKey" | "bucket">,
  policy: QiniuPutPolicy,
): { readonly uploadToken: string; readonly encodedPutPolicy: string; readonly policy: QiniuPutPolicy } {
  const encodedPutPolicy = toQiniuBase64Url(JSON.stringify(policy));
  const sig = createHmac("sha1", cfg.secretKey).update(encodedPutPolicy).digest();
  const encodedSign = toQiniuBase64Url(sig);
  return {
    uploadToken: `${cfg.accessKey}:${encodedSign}:${encodedPutPolicy}`,
    encodedPutPolicy,
    policy,
  };
}

/** Verifies a Qiniu upload token's HMAC-SHA1 signature and parses its `PutPolicy`. */
export function verifyQiniuUploadToken(
  uploadToken: string,
  cfg: Pick<MediaOffloadConfig, "accessKey" | "secretKey">,
  nowMs = Date.now(),
): { readonly ok: true; readonly policy: QiniuPutPolicy } | { readonly ok: false; readonly reason: string } {
  const parts = uploadToken.split(":");
  if (parts.length !== 3) return { ok: false, reason: "malformed_token" };
  const [ak, encodedSign, encodedPolicy] = parts;
  if (ak !== cfg.accessKey) return { ok: false, reason: "access_key_mismatch" };
  const expected = toQiniuBase64Url(createHmac("sha1", cfg.secretKey).update(encodedPolicy!).digest());
  const a = Buffer.from(encodedSign!, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "signature_mismatch" };
  try {
    const policy = JSON.parse(fromQiniuBase64Url(encodedPolicy!).toString("utf8")) as QiniuPutPolicy;
    if (typeof policy.deadline !== "number" || policy.deadline < Math.floor(nowMs / 1000)) {
      return { ok: false, reason: "expired" };
    }
    return { ok: true, policy };
  } catch {
    return { ok: false, reason: "invalid_policy_json" };
  }
}

/** Signs a Qiniu private-bucket time-limited CDN download URL (`?e=<unix>&token=<ak>:<sign>`). */
export function createQiniuPrivateDownloadUrl(
  cfg: Pick<MediaOffloadConfig, "accessKey" | "secretKey" | "publicCdnOrigin">,
  objectKey: string,
  ttlSec: number,
  nowMs = Date.now(),
  extraQuery?: Record<string, string>,
): { readonly url: string; readonly expiresAt: number } {
  const deadlineSec = Math.floor(nowMs / 1000) + ttlSec;
  const base = `${cfg.publicCdnOrigin}/${encodeObjectKeyPath(objectKey)}`;
  const qs = new URLSearchParams();
  if (extraQuery) {
    for (const [k, v] of Object.entries(extraQuery).sort(([a], [b]) => a.localeCompare(b))) {
      qs.set(k, v);
    }
  }
  qs.set("e", String(deadlineSec));
  const urlToSign = `${base}?${qs.toString()}`;
  const sig = toQiniuBase64Url(createHmac("sha1", cfg.secretKey).update(urlToSign).digest());
  return {
    url: `${urlToSign}&token=${encodeURIComponent(`${cfg.accessKey}:${sig}`)}`,
    expiresAt: deadlineSec * 1000,
  };
}

/** Verifies a Qiniu private download URL's expiration timestamp and HMAC-SHA1 signature. */
export function verifyQiniuPrivateDownloadUrl(
  signedUrl: string,
  cfg: Pick<MediaOffloadConfig, "accessKey" | "secretKey">,
  nowMs = Date.now(),
): { readonly ok: true; readonly expiresAt: number } | { readonly ok: false; readonly reason: string } {
  const marker = "&token=";
  const idx = signedUrl.lastIndexOf(marker);
  if (idx <= 0) return { ok: false, reason: "missing_token" };
  const urlWithoutToken = signedUrl.slice(0, idx);
  let rawToken: string;
  try {
    rawToken = decodeURIComponent(signedUrl.slice(idx + marker.length));
  } catch {
    return { ok: false, reason: "invalid_token_encoding" };
  }
  const colon = rawToken.indexOf(":");
  if (colon <= 0) return { ok: false, reason: "malformed_token" };
  const ak = rawToken.slice(0, colon);
  const providedSig = rawToken.slice(colon + 1);
  if (ak !== cfg.accessKey) return { ok: false, reason: "access_key_mismatch" };
  const expectedSig = toQiniuBase64Url(createHmac("sha1", cfg.secretKey).update(urlWithoutToken).digest());
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "signature_mismatch" };
  let parsed: URL;
  try {
    parsed = new URL(urlWithoutToken);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  const expSec = Number(parsed.searchParams.get("e"));
  if (!Number.isSafeInteger(expSec) || expSec < Math.floor(nowMs / 1000)) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true, expiresAt: expSec * 1000 };
}

function hmacSha256Raw(key: string | Uint8Array, msg: string): Buffer {
  return createHmac("sha256", key).update(msg, "utf8").digest();
}

/** Issues an AWS Signature Version 4 presigned S3 PUT/GET URL using pure `node:crypto`. */
export function createS3PresignedUrl(
  cfg: Pick<MediaOffloadConfig, "accessKey" | "secretKey" | "bucket" | "s3Region" | "uploadEndpoint" | "publicCdnOrigin">,
  params: {
    readonly method: "PUT" | "GET";
    readonly objectKey: string;
    readonly ttlSec: number;
    readonly nowMs?: number;
    readonly signedHeaders?: Readonly<Record<string, string>>;
  },
): { readonly url: string; readonly expiresAt: number } {
  const now = new Date(params.nowMs ?? Date.now());
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const origin = params.method === "PUT" ? cfg.uploadEndpoint : cfg.publicCdnOrigin || cfg.uploadEndpoint;
  const endpointUrl = new URL(origin);
  const canonicalUri = `/${encodeURIComponent(cfg.bucket)}/${encodeObjectKeyPath(params.objectKey)}`;
  const credentialScope = `${dateStamp}/${cfg.s3Region}/s3/aws4_request`;
  const headerMap = new Map<string, string>([["host", endpointUrl.host]]);
  if (params.signedHeaders) {
    for (const [k, v] of Object.entries(params.signedHeaders)) {
      const normK = k.trim().toLowerCase();
      const normV = v.trim();
      if (normK && normV) headerMap.set(normK, normV);
    }
  }
  const sortedHeaderKeys = [...headerMap.keys()].sort((a, b) => a.localeCompare(b));
  const signedHeadersStr = sortedHeaderKeys.join(";");
  const canonicalHeaders = `${sortedHeaderKeys.map((k) => `${k}:${headerMap.get(k)!}`).join("\n")}\n`;
  const queryEntries: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${cfg.accessKey}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(params.ttlSec)],
    ["X-Amz-SignedHeaders", signedHeadersStr],
  ];
  queryEntries.sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = queryEntries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersStr,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");
  const kDate = hmacSha256Raw(`AWS4${cfg.secretKey}`, dateStamp);
  const kRegion = hmacSha256Raw(kDate, cfg.s3Region);
  const kService = hmacSha256Raw(kRegion, "s3");
  const kSigning = hmacSha256Raw(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    url: `${endpointUrl.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`,
    expiresAt: now.getTime() + params.ttlSec * 1000,
  };
}

export interface UploadGrantRequest {
  readonly category?: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly mimeType?: string;
  readonly visibility?: "e2ee_ciphertext" | "public_release";
  readonly ciphertextSha256?: string;
}

export interface UploadGrantResponse {
  readonly provider: "qiniu" | "s3";
  readonly objectKey: string;
  readonly uploadUrl: string;
  readonly uploadToken?: string;
  readonly method: "POST" | "PUT";
  readonly requiredHeaders: Record<string, string>;
  readonly maxBytes: number;
  readonly expiresAt: number;
  readonly visibility: "e2ee_ciphertext" | "public_release";
}

export interface DownloadGrantResponse {
  readonly provider: "qiniu" | "s3";
  readonly objectKey: string;
  readonly downloadUrl: string;
  readonly expiresAt: number;
}

interface QuotaBucket {
  rateWindowStartMs: number;
  rateCount: number;
  bwWindowStartMs: number;
  bwBytes: number;
  lastSeenMs: number;
}

/** Stateful tenant-isolated OSS CDN offload service with rate limiting & bandwidth caps. */
export class MediaOffloadService {
  readonly config: MediaOffloadConfig;
  private readonly quotas = new Map<string, QuotaBucket>();
  private readonly maxTrackedQuotaTenants: number;

  constructor(config: MediaOffloadConfig) {
    this.config = config;
    const rawCap = config.maxTrackedQuotaTenants ?? DEFAULT_OSS_MAX_QUOTA_TENANTS;
    this.maxTrackedQuotaTenants = Number.isFinite(rawCap) && rawCap >= 1 ? Math.floor(rawCap) : DEFAULT_OSS_MAX_QUOTA_TENANTS;
  }

  private get privateDownloadOrigin(): string {
    return sanitizeOrigin(this.config.privateCdnOrigin) || sanitizeOrigin(this.config.publicCdnOrigin);
  }

  get enabled(): boolean {
    return (
      this.config.provider !== "none" &&
      Boolean(this.config.accessKey && this.config.secretKey && this.config.bucket && this.privateDownloadOrigin)
    );
  }

  /** Number of per-tenant quota buckets currently held in memory (strictly bounded). */
  get trackedQuotaTenantCount(): number {
    return this.quotas.size;
  }

  /** Public status metadata safe to expose to authenticated clients (never leaks keys/secrets). */
  publicStatus(): {
    readonly enabled: boolean;
    readonly provider: OssProvider;
    readonly maxUploadBytes: number;
    readonly privateDownloadTtlSec: number;
    readonly cdnOriginConfigured: boolean;
    readonly releaseCdnRedirectEnabled: boolean;
  } {
    const releaseCdnRedirectEnabled =
      this.config.releaseRedirectEnabled !== false &&
      Boolean(
        sanitizeOrigin(this.config.releasePublicBaseUrl) ||
          (this.enabled && !sanitizeOrigin(this.config.privateCdnOrigin) && sanitizeOrigin(this.config.publicCdnOrigin)),
      );
    return {
      enabled: this.enabled,
      provider: this.config.provider,
      maxUploadBytes: this.config.maxUploadBytes,
      privateDownloadTtlSec: this.config.privateDownloadTtlSec,
      cdnOriginConfigured: Boolean(this.privateDownloadOrigin),
      releaseCdnRedirectEnabled,
    };
  }

  private evictQuotaBucketsIfNeeded(nowMs: number): void {
    if (this.quotas.size < this.maxTrackedQuotaTenants) return;
    // First reclaim tenants whose rate and hourly bandwidth windows have both expired.
    for (const [tenantId, bucket] of this.quotas) {
      if (
        nowMs - bucket.bwWindowStartMs >= QUOTA_BW_WINDOW_MS &&
        nowMs - bucket.rateWindowStartMs >= QUOTA_RATE_WINDOW_MS
      ) {
        this.quotas.delete(tenantId);
      }
    }
    // If still at/above cap under sustained churn, evict least-recently-active buckets.
    while (this.quotas.size >= this.maxTrackedQuotaTenants) {
      const oldest = this.quotas.keys().next().value;
      if (oldest === undefined) break;
      this.quotas.delete(oldest);
    }
  }

  private consumeTenantQuota(ctx: TenantContext, plannedBytes: number, nowMs: number): void {
    const existing = this.quotas.get(ctx.tenantId);
    if (!existing) {
      this.evictQuotaBucketsIfNeeded(nowMs);
    }
    const b: QuotaBucket = existing ?? {
      rateWindowStartMs: nowMs,
      rateCount: 0,
      bwWindowStartMs: nowMs,
      bwBytes: 0,
      lastSeenMs: nowMs,
    };
    if (nowMs - b.rateWindowStartMs >= QUOTA_RATE_WINDOW_MS) {
      b.rateWindowStartMs = nowMs;
      b.rateCount = 0;
    }
    if (nowMs - b.bwWindowStartMs >= QUOTA_BW_WINDOW_MS) {
      b.bwWindowStartMs = nowMs;
      b.bwBytes = 0;
    }
    if (b.rateCount + 1 > this.config.tenantRateLimitPerMin) {
      throw new MediaOffloadError(429, "rate_limited", "OSS presign rate limit exceeded for tenant");
    }
    if (b.bwBytes + plannedBytes > this.config.tenantBandwidthBytesPerHour) {
      throw new MediaOffloadError(429, "bandwidth_quota_exceeded", "hourly OSS bandwidth quota exceeded for tenant");
    }
    b.rateCount += 1;
    b.bwBytes += plannedBytes;
    b.lastSeenMs = nowMs;
    // Refresh insertion order for O(1) LRU eviction.
    if (existing) this.quotas.delete(ctx.tenantId);
    this.quotas.set(ctx.tenantId, b);
  }

  /** Issues a scoped Qiniu PutPolicy token or S3 SigV4 presigned PUT URL for a tenant object. */
  issueUploadGrant(ctx: TenantContext, req: UploadGrantRequest, nowMs = Date.now()): UploadGrantResponse {
    if (!this.enabled) {
      throw new MediaOffloadError(503, "oss_disabled", "OSS offload is disabled on this relay");
    }
    const visibility = req.visibility ?? "e2ee_ciphertext";
    if (!Number.isInteger(req.sizeBytes) || req.sizeBytes <= 0 || req.sizeBytes > this.config.maxUploadBytes) {
      throw new MediaOffloadError(
        400,
        "fsize_limit_exceeded",
        `sizeBytes must be between 1 and ${this.config.maxUploadBytes}`,
      );
    }
    const mimeType = (req.mimeType ?? OSS_E2EE_CIPHERTEXT_MIME).trim().toLowerCase();
    if (visibility === "e2ee_ciphertext") {
      if (mimeType !== OSS_E2EE_CIPHERTEXT_MIME) {
        throw new MediaOffloadError(400, "invalid_mime", "E2EE ciphertext objects must use application/octet-stream");
      }
      if (!req.ciphertextSha256 || !SHA256_HEX_RE.test(req.ciphertextSha256)) {
        throw new MediaOffloadError(
          400,
          "missing_ciphertext_sha256",
          "E2EE ciphertext upload requires lowercase 64-hex ciphertextSha256",
        );
      }
    } else if (!ALLOWED_PUBLIC_MIME_TYPES.has(mimeType)) {
      throw new MediaOffloadError(400, "invalid_mime", `MIME type "${mimeType}" is not in the allowlist`);
    }

    const objectKey = buildTenantObjectKey(ctx, req.category ?? "e2ee", req.filename, this.config.keyPrefix);
    this.consumeTenantQuota(ctx, req.sizeBytes, nowMs);

    const requiredHeaders: Record<string, string> = {
      "Content-Type": mimeType,
      ...(req.ciphertextSha256 ? { "X-Pocket-E2ee-Sha256": req.ciphertextSha256 } : {}),
    };

    if (this.config.provider === "qiniu") {
      const deadline = Math.floor(nowMs / 1000) + this.config.uploadTokenTtlSec;
      const issued = createQiniuUploadToken(this.config, {
        scope: `${this.config.bucket}:${objectKey}`,
        deadline,
        fsizeLimit: req.sizeBytes,
        mimeLimit: mimeType,
        insertOnly: 1,
      });
      return {
        provider: "qiniu",
        objectKey,
        uploadUrl: this.config.uploadEndpoint,
        uploadToken: issued.uploadToken,
        method: "POST",
        requiredHeaders,
        maxBytes: req.sizeBytes,
        expiresAt: deadline * 1000,
        visibility,
      };
    }

    const presigned = createS3PresignedUrl(this.config, {
      method: "PUT",
      objectKey,
      ttlSec: this.config.uploadTokenTtlSec,
      nowMs,
      signedHeaders: {
        "content-length": String(req.sizeBytes),
        "content-type": mimeType,
      },
    });
    return {
      provider: "s3",
      objectKey,
      uploadUrl: presigned.url,
      method: "PUT",
      requiredHeaders: { ...requiredHeaders, "Content-Length": String(req.sizeBytes) },
      maxBytes: req.sizeBytes,
      expiresAt: presigned.expiresAt,
      visibility,
    };
  }

  /** Issues a time-limited private CDN download URL strictly scoped to `ctx.tenantId`. */
  issuePrivateDownloadUrl(
    ctx: TenantContext,
    objectKey: string,
    opts?: { readonly expectedBytes?: number; readonly ciphertextSha256?: string; readonly nowMs?: number },
  ): DownloadGrantResponse {
    if (!this.enabled) {
      throw new MediaOffloadError(503, "oss_disabled", "OSS offload is disabled on this relay");
    }
    const nowMs = opts?.nowMs ?? Date.now();
    const verifiedKey = assertTenantOwnsObjectKey(ctx, objectKey, this.config.keyPrefix);
    const quotaBytes = Math.max(4096, Math.min(this.config.maxUploadBytes, opts?.expectedBytes ?? 65_536));
    this.consumeTenantQuota(ctx, quotaBytes, nowMs);

    if (this.config.provider === "qiniu") {
      const extra =
        opts?.ciphertextSha256 && SHA256_HEX_RE.test(opts.ciphertextSha256)
          ? { "x-e2ee-sha256": opts.ciphertextSha256 }
          : undefined;
      const signed = createQiniuPrivateDownloadUrl(
        { ...this.config, publicCdnOrigin: this.privateDownloadOrigin },
        verifiedKey,
        this.config.privateDownloadTtlSec,
        nowMs,
        extra,
      );
      return {
        provider: "qiniu",
        objectKey: verifiedKey,
        downloadUrl: signed.url,
        expiresAt: signed.expiresAt,
      };
    }

    const presigned = createS3PresignedUrl(
      { ...this.config, publicCdnOrigin: this.privateDownloadOrigin },
      {
        method: "GET",
        objectKey: verifiedKey,
        ttlSec: this.config.privateDownloadTtlSec,
        nowMs,
      },
    );
    return {
      provider: "s3",
      objectKey: verifiedKey,
      downloadUrl: presigned.url,
      expiresAt: presigned.expiresAt,
    };
  }

  /**
   * Resolves a public CDN offload URL for official release installers (`releases/<tag>/<asset>`).
   * Never redirects to a private E2EE bucket (`RELAY_OSS_PRIVATE_CDN_ORIGIN`) unless an explicit
   * public release CDN bucket (`RELAY_OSS_RELEASE_PUBLIC_BASE_URL`) is configured and enabled.
   */
  resolvePublicReleaseCdnUrl(tag: string, asset: string): string | null {
    if (!RELEASE_TAG_RE.test(tag) || !RELEASE_ASSET_RE.test(asset) || asset.includes("..")) {
      return null;
    }
    if (this.config.releaseRedirectEnabled === false) return null;
    const explicitBase = sanitizeOrigin(this.config.releasePublicBaseUrl);
    if (explicitBase) {
      return `${explicitBase}/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`;
    }
    // Legacy compatibility only when no isolated private bucket origin is configured.
    if (!this.enabled || sanitizeOrigin(this.config.privateCdnOrigin) || !sanitizeOrigin(this.config.publicCdnOrigin)) {
      return null;
    }
    const prefix = this.config.keyPrefix ? `${this.config.keyPrefix}/` : "";
    return `${sanitizeOrigin(this.config.publicCdnOrigin)}/${prefix}releases/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`;
  }
}
