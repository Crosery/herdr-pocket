/**
 * Official-Server Multi-Tenant Privacy Handle Discovery Service (Social Phase 1).
 *
 * Enables opt-in, privacy-preserving partner discovery inside the same official Relay without
 * exposing tenant IDs, emails, device lists, or hidden users:
 * - Strict canonical handle grammar (`3..32` chars `[a-z0-9][a-z0-9._-]`) + reserved-name guard.
 * - 3-tier visibility (`off` | `exact` | `directory`), defaulting to minimal exposure (`off`).
 * - Opaque `404 handle_not_found` for both nonexistent and `visibility="off"` handles (zero existence oracle).
 * - Exact-only lookup rejects wildcard/prefix enumeration; directory lists ONLY explicit `visibility="directory"` opt-ins.
 * - Sliding-window anti-enumeration rate limiter across BOTH caller tenant and source IP (`429 Retry-After`).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { readHttpJson } from "./httpAuth.ts";
import { SlidingWindowIpRateLimiter } from "./officialHardeningGuards.ts";
import type { TenantContext } from "./tenantIsolation.ts";

export type SocialHandleVisibility = "off" | "exact" | "directory";

export interface SocialHandlePublicCard {
  readonly handle: string;
  readonly visibility: SocialHandleVisibility;
  readonly identityId: string | null;
  readonly displayName: string;
  readonly bio: string;
  readonly specialties: readonly string[];
  readonly signPublicKey: string | null;
  readonly dhPublicKey: string | null;
  readonly fingerprint: string | null;
  readonly updatedAt: number;
}

export interface UpsertSocialHandleInput {
  readonly handle: string;
  readonly visibility?: SocialHandleVisibility;
  readonly identityId?: string | null;
  readonly displayName?: string;
  readonly bio?: string;
  readonly specialties?: readonly string[];
  readonly signPublicKey?: string | null;
  readonly dhPublicKey?: string | null;
  readonly fingerprint?: string | null;
}

export interface SocialHandleDiscoveryOptions {
  /** Max lookup/directory probes per window per tenant or IP (default 20/min). */
  readonly lookupLimitPerWindow?: number;
  /** Rate-limit sliding window duration in ms (default 60_000ms). */
  readonly lookupWindowMs?: number;
  /** Max handle claim/update/delete writes per window per tenant or IP (default 10/min). */
  readonly writeLimitPerWindow?: number;
  /** Write rate-limit sliding window duration in ms (default 60_000ms). */
  readonly writeWindowMs?: number;
  readonly now?: () => number;
}

export const SOCIAL_HANDLE_MIN_LEN = 3;
export const SOCIAL_HANDLE_MAX_LEN = 32;
export const SOCIAL_HANDLE_DEFAULT_LOOKUP_LIMIT = 20;
export const SOCIAL_HANDLE_DEFAULT_WRITE_LIMIT = 10;
export const SOCIAL_HANDLE_DEFAULT_WINDOW_MS = 60_000;
export const SOCIAL_DIRECTORY_MAX_LIMIT = 50;

const HANDLE_BODY_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const RESERVED_HANDLES = new Set([
  "admin",
  "administrator",
  "atmamis",
  "official",
  "pocket",
  "relay",
  "root",
  "security",
  "support",
  "system",
]);

export class SocialHandleError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = "SocialHandleError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

interface HandleRow {
  tenant_id: string;
  handle_norm: string;
  handle_display: string;
  visibility: string;
  identity_id: string | null;
  display_name: string;
  bio: string;
  specialties_json: string;
  sign_public_key: string | null;
  dh_public_key: string | null;
  fingerprint: string | null;
  updated_at: number;
}

/**
 * Normalizes a raw handle input (accepting `alice`, `@alice`, or `@alice@domain`) into a canonical
 * lowercase localpart. Rejects wildcards, path traversal, illegal punctuation, and reserved names.
 */
export function normalizeSocialHandle(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new SocialHandleError(400, "invalid_handle", "句柄必须为字符串");
  }
  let s = raw.trim().toLowerCase();
  if (s.startsWith("@")) s = s.slice(1);
  const atIdx = s.indexOf("@");
  if (atIdx >= 0) {
    s = s.slice(0, atIdx);
  }
  if (!HANDLE_BODY_RE.test(s) || s.includes("..")) {
    throw new SocialHandleError(
      400,
      "invalid_handle",
      `句柄需为 ${SOCIAL_HANDLE_MIN_LEN}-${SOCIAL_HANDLE_MAX_LEN} 位字母、数字或 ._-`,
    );
  }
  if (RESERVED_HANDLES.has(s)) {
    throw new SocialHandleError(400, "reserved_handle", "该句柄为系统保留名称");
  }
  return s;
}

export function parseSocialVisibility(raw: unknown, fallback: SocialHandleVisibility = "off"): SocialHandleVisibility {
  if (raw === undefined || raw === null) return fallback;
  if (raw === "off" || raw === "exact" || raw === "directory") return raw;
  throw new SocialHandleError(400, "invalid_visibility", "可见度仅支持 off / exact / directory");
}

function sanitizeOptionalText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n\0]+/g, " ").trim().slice(0, maxLen);
}

function sanitizeOptionalKey(raw: unknown, maxLen = 256): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

function sanitizeSpecialties(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = sanitizeOptionalText(item, 32);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

function rowToPublicCard(row: HandleRow): SocialHandlePublicCard {
  let specialties: string[] = [];
  try {
    const parsed = JSON.parse(row.specialties_json);
    if (Array.isArray(parsed)) {
      specialties = parsed.filter((x): x is string => typeof x === "string").slice(0, 8);
    }
  } catch {
    specialties = [];
  }
  const vis = row.visibility === "exact" || row.visibility === "directory" ? row.visibility : "off";
  return {
    handle: row.handle_norm,
    visibility: vis,
    identityId: row.identity_id,
    displayName: row.display_name,
    bio: row.bio,
    specialties,
    signPublicKey: row.sign_public_key,
    dhPublicKey: row.dh_public_key,
    fingerprint: row.fingerprint,
    updatedAt: row.updated_at,
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

export class SocialHandleDiscoveryService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly tenantLimiter: SlidingWindowIpRateLimiter;
  private readonly ipLimiter: SlidingWindowIpRateLimiter;
  private readonly writeTenantLimiter: SlidingWindowIpRateLimiter;
  private readonly writeIpLimiter: SlidingWindowIpRateLimiter;

  constructor(db: DatabaseSync, opts: SocialHandleDiscoveryOptions = {}) {
    this.db = db;
    this.now = opts.now ?? (() => Date.now());
    const limit = opts.lookupLimitPerWindow ?? SOCIAL_HANDLE_DEFAULT_LOOKUP_LIMIT;
    const windowMs = opts.lookupWindowMs ?? SOCIAL_HANDLE_DEFAULT_WINDOW_MS;
    const writeLimit = opts.writeLimitPerWindow ?? SOCIAL_HANDLE_DEFAULT_WRITE_LIMIT;
    const writeWindowMs = opts.writeWindowMs ?? SOCIAL_HANDLE_DEFAULT_WINDOW_MS;
    this.tenantLimiter = new SlidingWindowIpRateLimiter({ limit, windowMs });
    this.ipLimiter = new SlidingWindowIpRateLimiter({ limit, windowMs });
    this.writeTenantLimiter = new SlidingWindowIpRateLimiter({ limit: writeLimit, windowMs: writeWindowMs });
    this.writeIpLimiter = new SlidingWindowIpRateLimiter({ limit: writeLimit, windowMs: writeWindowMs });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS social_handle_directory (
        tenant_id TEXT PRIMARY KEY,
        handle_norm TEXT UNIQUE NOT NULL,
        handle_display TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'off',
        identity_id TEXT,
        display_name TEXT NOT NULL DEFAULT '',
        bio TEXT NOT NULL DEFAULT '',
        specialties_json TEXT NOT NULL DEFAULT '[]',
        sign_public_key TEXT,
        dh_public_key TEXT,
        fingerprint TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS social_handle_visibility_idx
        ON social_handle_directory (visibility, updated_at DESC);
    `);
  }

  private enforceLookupQuota(ctx: TenantContext, clientIp: string): void {
    const nowMs = this.now();
    const tenantGate = this.tenantLimiter.consume(`t:${ctx.tenantId}`, nowMs);
    if (!tenantGate.allowed) {
      throw new SocialHandleError(
        429,
        "rate_limited",
        "查询过于频繁，请稍后再试",
        tenantGate.retryAfterSec,
      );
    }
    const ipGate = this.ipLimiter.consume(`ip:${clientIp || "unknown"}`, nowMs);
    if (!ipGate.allowed) {
      throw new SocialHandleError(
        429,
        "rate_limited",
        "查询过于频繁，请稍后再试",
        ipGate.retryAfterSec,
      );
    }
  }

  /** Anti-enumeration write rate limiter applied before handle conflict checks (`409`) or mutations. */
  private enforceWriteQuota(ctx: TenantContext, clientIp: string): void {
    const nowMs = this.now();
    const tenantGate = this.writeTenantLimiter.consume(`t:${ctx.tenantId}`, nowMs);
    if (!tenantGate.allowed) {
      throw new SocialHandleError(
        429,
        "rate_limited",
        "修改或注册句柄过于频繁，请稍后再试",
        tenantGate.retryAfterSec,
      );
    }
    const ipGate = this.writeIpLimiter.consume(`ip:${clientIp || "unknown"}`, nowMs);
    if (!ipGate.allowed) {
      throw new SocialHandleError(
        429,
        "rate_limited",
        "修改或注册句柄过于频繁，请稍后再试",
        ipGate.retryAfterSec,
      );
    }
  }

  /** Returns the caller's own handle profile (regardless of visibility). */
  getOwnProfile(ctx: TenantContext): SocialHandlePublicCard | null {
    const row = this.db
      .prepare("SELECT * FROM social_handle_directory WHERE tenant_id = ?")
      .get(ctx.tenantId) as HandleRow | undefined;
    return row ? rowToPublicCard(row) : null;
  }

  /** Claims or updates the caller's privacy handle & visibility settings. */
  upsertProfile(ctx: TenantContext, input: UpsertSocialHandleInput, clientIp = "unknown"): SocialHandlePublicCard {
    this.enforceWriteQuota(ctx, clientIp);
    const existingOwn = this.db
      .prepare("SELECT * FROM social_handle_directory WHERE tenant_id = ?")
      .get(ctx.tenantId) as HandleRow | undefined;
    const handleNorm = normalizeSocialHandle(input.handle);
    const conflict = this.db
      .prepare("SELECT tenant_id FROM social_handle_directory WHERE handle_norm = ?")
      .get(handleNorm) as { tenant_id: string } | undefined;
    if (conflict && conflict.tenant_id !== ctx.tenantId) {
      throw new SocialHandleError(409, "handle_taken", "该句柄已被其他伙伴使用");
    }
    const prevVis: SocialHandleVisibility =
      existingOwn?.visibility === "exact" || existingOwn?.visibility === "directory"
        ? existingOwn.visibility
        : "off";
    const visibility = parseSocialVisibility(input.visibility, prevVis);
    const displayName = sanitizeOptionalText(input.displayName, 64) || existingOwn?.display_name || handleNorm;
    const bio =
      input.bio !== undefined ? sanitizeOptionalText(input.bio, 240) : (existingOwn?.bio ?? "");
    const specialties =
      input.specialties !== undefined
        ? sanitizeSpecialties(input.specialties)
        : existingOwn
          ? rowToPublicCard(existingOwn).specialties
          : [];
    const identityId =
      input.identityId !== undefined ? sanitizeOptionalKey(input.identityId, 128) : (existingOwn?.identity_id ?? null);
    const signPublicKey =
      input.signPublicKey !== undefined
        ? sanitizeOptionalKey(input.signPublicKey, 256)
        : (existingOwn?.sign_public_key ?? null);
    const dhPublicKey =
      input.dhPublicKey !== undefined
        ? sanitizeOptionalKey(input.dhPublicKey, 256)
        : (existingOwn?.dh_public_key ?? null);
    const fingerprint =
      input.fingerprint !== undefined
        ? sanitizeOptionalKey(input.fingerprint, 128)
        : (existingOwn?.fingerprint ?? null);
    const nowMs = this.now();
    this.db
      .prepare(
        `INSERT INTO social_handle_directory
           (tenant_id, handle_norm, handle_display, visibility, identity_id, display_name, bio, specialties_json, sign_public_key, dh_public_key, fingerprint, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET
           handle_norm = excluded.handle_norm,
           handle_display = excluded.handle_display,
           visibility = excluded.visibility,
           identity_id = excluded.identity_id,
           display_name = excluded.display_name,
           bio = excluded.bio,
           specialties_json = excluded.specialties_json,
           sign_public_key = excluded.sign_public_key,
           dh_public_key = excluded.dh_public_key,
           fingerprint = excluded.fingerprint,
           updated_at = excluded.updated_at`,
      )
      .run(
        ctx.tenantId,
        handleNorm,
        `@${handleNorm}`,
        visibility,
        identityId,
        displayName,
        bio,
        JSON.stringify(specialties),
        signPublicKey,
        dhPublicKey,
        fingerprint,
        nowMs,
      );
    const saved = this.db
      .prepare("SELECT * FROM social_handle_directory WHERE tenant_id = ?")
      .get(ctx.tenantId) as unknown as HandleRow;
    return rowToPublicCard(saved);
  }

  /** Removes the caller's handle profile from discovery. */
  deleteProfile(ctx: TenantContext, clientIp = "unknown"): boolean {
    this.enforceWriteQuota(ctx, clientIp);
    const res = this.db
      .prepare("DELETE FROM social_handle_directory WHERE tenant_id = ?")
      .run(ctx.tenantId);
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * Exact-match handle lookup with anti-enumeration rate limiting.
   * Returns `null` (rendered as opaque `404`) for both nonexistent handles and `visibility="off"`
   * profiles so callers cannot probe whether a hidden handle exists.
   */
  lookupExact(ctx: TenantContext, rawHandle: string, clientIp: string): SocialHandlePublicCard | null {
    this.enforceLookupQuota(ctx, clientIp);
    const handleNorm = normalizeSocialHandle(rawHandle);
    const row = this.db
      .prepare("SELECT * FROM social_handle_directory WHERE handle_norm = ?")
      .get(handleNorm) as HandleRow | undefined;
    if (!row) return null;
    if (row.visibility === "off" && row.tenant_id !== ctx.tenantId) return null;
    return rowToPublicCard(row);
  }

  /** Lists ONLY partners who explicitly opted into `visibility="directory"`, with anti-enumeration rate limiting. */
  listDirectory(
    ctx: TenantContext,
    opts: { query?: string; specialty?: string; limit?: number; clientIp: string },
  ): SocialHandlePublicCard[] {
    this.enforceLookupQuota(ctx, opts.clientIp);
    const safeLimit = Math.max(1, Math.min(SOCIAL_DIRECTORY_MAX_LIMIT, Math.floor(opts.limit ?? 20)));
    const rows = this.db
      .prepare(
        `SELECT * FROM social_handle_directory
         WHERE visibility = 'directory'
         ORDER BY updated_at DESC
         LIMIT 200`,
      )
      .all() as unknown as HandleRow[];
    const q = sanitizeOptionalText(opts.query, 64).toLowerCase();
    const spec = sanitizeOptionalText(opts.specialty, 32).toLowerCase();
    const out: SocialHandlePublicCard[] = [];
    for (const row of rows) {
      const card = rowToPublicCard(row);
      if (q) {
        const hay = `${card.handle} ${card.displayName} ${card.bio} ${card.specialties.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      if (spec && !card.specialties.some((s) => s.toLowerCase().includes(spec))) continue;
      out.push(card);
      if (out.length >= safeLimit) break;
    }
    return out;
  }

  /** HTTP route handler for `/v1/social/handle/*` (called by `OfficialServerController`). */
  async handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
    ctx: TenantContext,
    clientIp: string,
  ): Promise<boolean> {
    try {
      if (req.method === "GET" && path === "/v1/social/handle/me") {
        sendJson(res, 200, { profile: this.getOwnProfile(ctx) });
        return true;
      }
      if (req.method === "PUT" && path === "/v1/social/handle/profile") {
        const body = await readHttpJson(req, 16 * 1024);
        if (!body) {
          sendJson(res, 400, { error: { code: "bad_request", message: "JSON body required" } });
          return true;
        }
        const profile = this.upsertProfile(
          ctx,
          {
            handle: typeof body.handle === "string" ? body.handle : "",
            visibility: body.visibility as SocialHandleVisibility | undefined,
            identityId: typeof body.identityId === "string" ? body.identityId : undefined,
            displayName: typeof body.displayName === "string" ? body.displayName : undefined,
            bio: typeof body.bio === "string" ? body.bio : undefined,
            specialties: Array.isArray(body.specialties) ? body.specialties : undefined,
            signPublicKey: typeof body.signPublicKey === "string" ? body.signPublicKey : undefined,
            dhPublicKey: typeof body.dhPublicKey === "string" ? body.dhPublicKey : undefined,
            fingerprint: typeof body.fingerprint === "string" ? body.fingerprint : undefined,
          },
          clientIp,
        );
        sendJson(res, 200, { profile });
        return true;
      }
      if (req.method === "DELETE" && path === "/v1/social/handle/profile") {
        sendJson(res, 200, { ok: true, deleted: this.deleteProfile(ctx, clientIp) });
        return true;
      }
      if (req.method === "GET" && path === "/v1/social/handle/lookup") {
        const rawHandle = url.searchParams.get("handle") ?? "";
        const card = this.lookupExact(ctx, rawHandle, clientIp);
        if (!card) {
          sendJson(res, 404, { error: { code: "handle_not_found", message: "未找到对应伙伴句柄" } });
          return true;
        }
        sendJson(res, 200, { profile: card });
        return true;
      }
      if (req.method === "GET" && path === "/v1/social/handle/directory") {
        const limitRaw = Number(url.searchParams.get("limit") ?? "20");
        const profiles = this.listDirectory(ctx, {
          query: url.searchParams.get("q") ?? undefined,
          specialty: url.searchParams.get("specialty") ?? undefined,
          limit: Number.isFinite(limitRaw) ? limitRaw : 20,
          clientIp,
        });
        sendJson(res, 200, { profiles });
        return true;
      }
      return false;
    } catch (err) {
      if (err instanceof SocialHandleError) {
        sendJson(
          res,
          err.status,
          { error: { code: err.code, message: err.message } },
          err.retryAfterSec !== undefined ? { "Retry-After": String(err.retryAfterSec) } : undefined,
        );
        return true;
      }
      throw err;
    }
  }
}
